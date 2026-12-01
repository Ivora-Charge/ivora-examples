import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listMigrations } from "../scripts/migrate.mjs";

// The party-claims trigger (202611270001_ocpi_party_claims) against a real Postgres,
// with two connections whose transactions overlap. The PGlite tests in
// ocpi-party-claims.test.ts and migrations.test.ts have one connection, so they can
// only interleave statements. Here the second writer really waits on the first one's
// uncommitted claim, then gets 23505 when the first commits.
//
// Runs only when TEST_DATABASE_URL points at a local throwaway server (CI starts a
// Postgres service container for it); skipped otherwise. It creates its own databases
// and drops them afterwards, and refuses any host but localhost.

const URL_ = process.env.TEST_DATABASE_URL;
const local = (() => {
  try {
    return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(
      new URL(URL_ ?? "").hostname,
    );
  } catch {
    return false;
  }
})();

const MIGRATIONS = new URL("../supabase/migrations/", import.meta.url);
const CLAIMS_MIGRATION = "202611270001_ocpi_party_claims.sql";

// Supabase's roles are cluster-wide, so they are created only when missing.
const STUB = `
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema if not exists auth;
create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema public to anon, authenticated, service_role;
grant usage on schema auth to authenticated, service_role;
grant execute on function auth.uid() to authenticated, service_role;
`;

type Sql = postgres.Sql;
type Tx = postgres.TransactionSql;

const quiet = { onnotice: () => undefined };

const role = (cc: string, pid: string, r = "CPO") => ({
  role: r,
  country_code: cc,
  party_id: pid,
  business_details: { name: "Test" },
});

describe.skipIf(!URL_ || !local)(
  "party claims, two connections (Postgres)",
  () => {
    const suffix = randomBytes(4).toString("hex");
    const raceDb = `emsp_claims_race_${suffix}`;
    const backfillDb = `emsp_claims_backfill_${suffix}`;
    let admin: Sql;
    let a: Sql;
    let b: Sql;

    const urlFor = (db: string) => {
      const u = new URL(URL_!);
      u.pathname = `/${db}`;
      return u.toString();
    };

    /**
     * Fails loudly unless `sql` is connected to `db` and sees the peers table. The first
     * CI run left an empty database behind without any error (see migrate below).
     */
    async function expectSchema(sql: Sql, db: string) {
      const [row] = await sql<{ db: string; peers: boolean }[]>`
        select current_database() as db,
               to_regclass('public.emsp_ocpi_peers') is not null as peers`;
      expect(row).toEqual({ db, peers: true });
    }

    // Each file runs as written, with its own begin; ... commit;, as in the SQL editor,
    // so each file commits before the next one runs. Not through stripTransaction: that
    // is for applyPending, which runs all pending files inside one transaction of its
    // own; here no transaction wraps them.
    async function migrate(db: string, { before }: { before?: string } = {}) {
      const sql = postgres(urlFor(db), { max: 1, ...quiet });
      try {
        await sql.unsafe(STUB);
        const applied: string[] = [];
        for (const file of await listMigrations(MIGRATIONS)) {
          if (before && file >= before) break;
          await sql.unsafe(await readFile(new URL(file, MIGRATIONS), "utf8"));
          applied.push(file);
        }
        expect(applied.length).toBeGreaterThan(0);
        if (before) expect(applied).not.toContain(before);
        else expect(applied).toContain(CLAIMS_MIGRATION);
        await expectSchema(sql, db);
      } finally {
        await sql.end();
      }
    }

    beforeAll(async () => {
      admin = postgres(URL_!, { max: 2, ...quiet });
      await admin.unsafe(`create database ${raceDb}`);
      await admin.unsafe(`create database ${backfillDb}`);
      await migrate(raceDb);
      a = postgres(urlFor(raceDb), { max: 1, ...quiet });
      b = postgres(urlFor(raceDb), { max: 1, ...quiet });
      await expectSchema(a, raceDb);
      await expectSchema(b, raceDb);
    }, 60_000);

    afterAll(async () => {
      await a?.end();
      await b?.end();
      if (admin) {
        await admin.unsafe(`drop database if exists ${raceDb} with (force)`);
        await admin.unsafe(
          `drop database if exists ${backfillDb} with (force)`,
        );
        await admin.end();
      }
    });

    async function newPeer(on: Sql, label: string) {
      const [{ id }] = await on<{ id: string }[]>`
      insert into public.emsp_ocpi_peers (label, direction)
      values (${label}, 'outbound') returning id`;
      return id;
    }

    /** The write that makes a peer a claimant: registered, with these roles. */
    const register = (
      tx: Sql | Tx,
      id: string,
      roles: unknown[],
      hubParties: unknown[] = [],
    ) => tx`
    update public.emsp_ocpi_peers
    set status = 'registered', registered_at = now(), token_ciphertext = 'v1:x',
        roles = ${tx.json(roles as never)}, hub_parties = ${tx.json(hubParties as never)}
    where id = ${id}`;

    const claimsOf = async (id: string) =>
      (
        await a<{ k: string }[]>`
        select country_code || '-' || party_id as k
        from public.emsp_ocpi_party_claims where peer_id = ${id} order by 1`
      ).map((r) => r.k);

    // rev is bigint, which postgres.js returns as a string; cast it so it compares as a number.
    const peerRow = async (id: string) =>
      (
        await a<{ status: string; roles: unknown[]; rev: number }[]>`
        select status, roles, rev::int as rev from public.emsp_ocpi_peers where id = ${id}`
      )[0];

    /**
     * `first` runs in a transaction on connection a and stays open. `second` then runs
     * on connection b: the test waits until the server shows b blocked on a lock (it is
     * waiting for a's uncommitted claim), and only then commits a. Resolves to the error
     * `second` failed with, or undefined if it succeeded.
     */
    /** Polls until a session of the race database waits on a lock; false after ~5 s. */
    async function lockWaiter(): Promise<boolean> {
      for (let i = 0; i < 100; i++) {
        const [{ n }] = await admin<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity
        where datname = ${raceDb} and wait_event_type = 'Lock'`;
        if (n > 0) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    }

    async function race(
      first: (tx: Tx) => Promise<unknown>,
      second: (tx: Tx) => Promise<unknown>,
    ): Promise<{ code?: string; waited: boolean }> {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let firstDone!: () => void;
      const written = new Promise<void>((r) => (firstDone = r));
      const winner = a.begin(async (tx) => {
        await first(tx);
        firstDone();
        await gate;
      });
      await written;
      const loser = b
        .begin(async (tx) => {
          await second(tx);
        })
        .then(
          () => ({ code: undefined as string | undefined }),
          (e: { code?: string }) => ({ code: e.code }),
        );
      let waited = false;
      try {
        waited = await lockWaiter();
      } finally {
        release();
      }
      await winner;
      return { ...(await loser), waited };
    }

    async function reset() {
      await a`delete from public.emsp_ocpi_peers`;
    }

    it("two hubs trusting one party: one claim wins, the other write gets 23505 and leaves nothing", async () => {
      await reset();
      const one = await newPeer(a, "Hub one");
      const two = await newPeer(a, "Hub two");
      const trusted = [
        { countryCode: "ZZ", partyId: "TST", status: "trusted" },
      ];
      const result = await race(
        (tx) => register(tx, one, [role("ZZ", "H01", "HUB")], trusted),
        (tx) => register(tx, two, [role("ZZ", "H02", "HUB")], trusted),
      );
      expect(result).toEqual({ code: "23505", waited: true });
      expect(await claimsOf(one)).toEqual(["ZZ-H01", "ZZ-TST"]);
      // The loser's whole write is gone, its own HUB party claim included.
      expect(await claimsOf(two)).toEqual([]);
      expect(await peerRow(two)).toMatchObject({
        status: "pending",
        roles: [],
        rev: 0,
      });
    });

    it("a hub and a direct CPO claiming one party: one wins, the other is refused", async () => {
      await reset();
      const hub = await newPeer(a, "Hub");
      const cpo = await newPeer(a, "Direct CPO");
      const result = await race(
        (tx) =>
          register(
            tx,
            hub,
            [role("ZZ", "HUB", "HUB")],
            [{ countryCode: "ZZ", partyId: "OWN", status: "trusted" }],
          ),
        (tx) => register(tx, cpo, [role("ZZ", "OWN")]),
      );
      expect(result).toEqual({ code: "23505", waited: true });
      expect(await claimsOf(hub)).toEqual(["ZZ-HUB", "ZZ-OWN"]);
      expect(await claimsOf(cpo)).toEqual([]);
      expect(await peerRow(cpo)).toMatchObject({
        status: "pending",
        roles: [],
      });
    });

    it("a credentials PUT racing a registration: the PUT is refused and the peer keeps its old roles and claims", async () => {
      await reset();
      const putter = await newPeer(a, "Registered CPO");
      const rival = await newPeer(a, "Rival CPO");
      await register(a, putter, [role("ZZ", "OLD")]);
      const before = await peerRow(putter);
      expect(await claimsOf(putter)).toEqual(["ZZ-OLD"]);
      const result = await race(
        (tx) => register(tx, rival, [role("ZZ", "NEW")]),
        // The PUT replaces the peer's roles with its old party plus the rival's.
        (tx) =>
          tx`update public.emsp_ocpi_peers
           set roles = ${tx.json([role("ZZ", "OLD"), role("ZZ", "NEW")] as never)}
           where id = ${putter}`,
      );
      expect(result).toEqual({ code: "23505", waited: true });
      expect(await claimsOf(rival)).toEqual(["ZZ-NEW"]);
      expect(await claimsOf(putter)).toEqual(["ZZ-OLD"]);
      expect(await peerRow(putter)).toEqual(before);
    });

    it("when the first claimant rolls back instead, the waiting write goes through", async () => {
      await reset();
      const one = await newPeer(a, "First");
      const two = await newPeer(a, "Second");
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let written!: () => void;
      const first = new Promise<void>((r) => (written = r));
      const abandoned = a
        .begin(async (tx) => {
          await register(tx, one, [role("ZZ", "RB")]);
          written();
          await gate;
          throw new Error("rollback");
        })
        .catch(() => undefined);
      await first;
      const second = b.begin((tx) => register(tx, two, [role("ZZ", "RB")]));
      let waited = false;
      try {
        waited = await lockWaiter();
      } finally {
        release();
      }
      await abandoned;
      await second;
      expect(waited).toBe(true);
      expect(await claimsOf(two)).toEqual(["ZZ-RB"]);
      expect(await claimsOf(one)).toEqual([]);
    });

    it("the backfill gives a party two registered peers hold to the earliest registered one", async () => {
      await migrate(backfillDb, { before: CLAIMS_MIGRATION });
      const sql = postgres(urlFor(backfillDb), { max: 1, ...quiet });
      try {
        await expectSchema(sql, backfillDb);
        const add = async (
          label: string,
          registeredAt: string,
          pid: string,
        ) => {
          const [{ id }] = await sql<{ id: string }[]>`
          insert into public.emsp_ocpi_peers
            (label, direction, status, registered_at, token_ciphertext, roles)
          values (${label}, 'outbound', 'registered', ${registeredAt}, 'v1:x',
                  ${sql.json([role("ZZ", "DUP"), role("ZZ", pid)] as never)})
          returning id`;
          return id;
        };
        // Inserted later but registered earlier: registration time decides, not row order.
        const later = await add("Later", "2026-11-02T00:00:00Z", "LAT");
        const earlier = await add("Earlier", "2026-11-01T00:00:00Z", "EAR");
        await sql.unsafe(
          await readFile(new URL(CLAIMS_MIGRATION, MIGRATIONS), "utf8"),
        );
        const claims = async (id: string) =>
          (
            await sql<{ k: string }[]>`
            select country_code || '-' || party_id as k
            from public.emsp_ocpi_party_claims where peer_id = ${id} order by 1`
          ).map((r) => r.k);
        expect(await claims(earlier)).toEqual(["ZZ-DUP", "ZZ-EAR"]);
        expect(await claims(later)).toEqual(["ZZ-LAT"]);
        // The later peer's next write that still holds the party is refused.
        await expect(
          sql`update public.emsp_ocpi_peers set roles = roles where id = ${later}`,
        ).rejects.toMatchObject({ code: "23505" });
      } finally {
        await sql.end();
      }
    }, 30_000);
  },
);
