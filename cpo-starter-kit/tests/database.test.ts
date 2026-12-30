import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { totalsOf } from "@/lib/server/reports/records";
import {
  toReportCheckout,
  toReportTotals,
} from "@/lib/server/reports/supabase";

// The migrations run in an in-process Postgres (PGlite) with the Supabase roles,
// default privileges and auth.uid() stubbed, so RLS and grants are tested without a
// real project.

const MIGRATIONS = "supabase/migrations";
const migrations = () =>
  readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => readFileSync(`${MIGRATIONS}/${f}`, "utf8"));

const OWNER_A = "10000000-0000-4000-8000-00000000000a";
const TECH_A = "10000000-0000-4000-8000-00000000000b";
const OWNER_B = "10000000-0000-4000-8000-00000000000c";
const OUTSIDER = "10000000-0000-4000-8000-00000000000d";
const HASH = (c: string) => c.repeat(64);

let pg: PGlite;
let operatorA: string;
let operatorB: string;

async function as<T>(
  role: "anon" | "authenticated" | "service_role",
  userId: string | null,
  run: () => Promise<T>,
): Promise<T> {
  await pg.query("select set_config('request.jwt.claim.sub',$1,false)", [
    userId ?? "",
  ]);
  await pg.exec(`set role ${role}`);
  try {
    return await run();
  } finally {
    await pg.exec("reset role");
  }
}

const TABLES = [
  "cpo_operators",
  "cpo_staff",
  "cpo_invites",
  "cpo_rate_limits",
  "cpo_company_profiles",
  "cpo_chargers",
  "cpo_sticker_codes",
  "cpo_live_commands",
  "cpo_ivora_events",
  "cpo_staff_tokens",
  "cpo_tariffs",
  "cpo_tariff_versions",
  "cpo_station_pricing",
  "cpo_connector_tariffs",
  "cpo_checkouts",
  "cpo_free_tokens",
  "cpo_transaction_marks",
  "cpo_active_sessions",
  "cpo_active_marks",
  "cpo_card_sessions",
  "cpo_card_marks",
  "cpo_settlement_sweeps",
  "cpo_host_fee_plans",
  "cpo_host_payout_accounts",
  "cpo_checkout_hosts",
  "cpo_operator_modules",
  "cpo_module_notices",
] as const;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    create schema auth;
    create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to anon, authenticated, service_role;
    grant execute on function auth.uid() to anon, authenticated, service_role;
    -- Supabase grants browser roles everything on new public tables, sequences and
    -- functions (and Postgres grants PUBLIC EXECUTE on every function).
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  `);
  for (const sql of migrations()) await pg.exec(sql);
  await pg.query(
    "insert into auth.users(id,email) values ($1,'owner-a@example.com'),($2,'tech-a@example.com'),($3,'owner-b@example.com'),($4,'outsider@example.com')",
    [OWNER_A, TECH_A, OWNER_B, OUTSIDER],
  );
  operatorA = (
    await as("service_role", null, () =>
      pg.query<{ id: string }>(
        "select cpo_bootstrap_owner($1,'Owner-A@example.com','Sample Operator A') as id",
        [OWNER_A],
      ),
    )
  ).rows[0].id;
  // A second operator in the same database, for isolation tests.
  operatorB = (
    await pg.query<{ id: string }>(
      "insert into cpo_operators(name) values ('Sample Operator B') returning id",
    )
  ).rows[0].id;
  await pg.query(
    "insert into cpo_staff(operator_id,user_id,email,role) values ($1,$2,'tech-a@example.com','technician'),($3,$4,'owner-b@example.com','owner')",
    [operatorA, TECH_A, operatorB, OWNER_B],
  );
}, 30_000);

afterAll(async () => {
  await pg?.close();
});

describe("row level security", () => {
  it("is enabled on every public table", async () => {
    const { rows } = await pg.query<{
      relname: string;
      relrowsecurity: boolean;
    }>(
      "select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r'",
    );
    expect(rows.length).toBeGreaterThanOrEqual(TABLES.length);
    expect(rows.filter((r) => !r.relrowsecurity)).toEqual([]);
  });

  it("lets a staff member read only their own operator and team", async () => {
    await as("authenticated", TECH_A, async () => {
      const ops = await pg.query<{ id: string; name: string }>(
        "select id, name from cpo_operators",
      );
      expect(ops.rows).toEqual([{ id: operatorA, name: "Sample Operator A" }]);
      const staff = await pg.query<{ email: string; role: string }>(
        "select email, role from cpo_staff order by email",
      );
      expect(staff.rows).toEqual([
        { email: "owner-a@example.com", role: "owner" },
        { email: "tech-a@example.com", role: "technician" },
      ]);
    });
    await as("authenticated", OWNER_B, async () => {
      const staff = await pg.query<{ email: string }>(
        "select email from cpo_staff",
      );
      expect(staff.rows).toEqual([{ email: "owner-b@example.com" }]);
    });
  });

  it("shows a signed-in user who is not staff nothing", async () => {
    await as("authenticated", OUTSIDER, async () => {
      expect((await pg.query("select id from cpo_operators")).rows).toEqual([]);
      expect(
        (await pg.query("select operator_id from cpo_staff")).rows,
      ).toEqual([]);
    });
  });

  it("gives anon nothing at all, despite permissive default privileges", async () => {
    await as("anon", null, async () => {
      for (const t of TABLES)
        await expect(pg.query(`select * from ${t}`)).rejects.toThrow(
          /permission denied/,
        );
    });
  });

  it("keeps invites and rate limits server-only, and staff read-only", async () => {
    await as("authenticated", OWNER_A, async () => {
      for (const t of ["cpo_invites", "cpo_rate_limits"])
        await expect(pg.query(`select * from ${t}`)).rejects.toThrow(
          /permission denied/,
        );
      // Owners included: role changes go through the server, never the Data API.
      await expect(
        pg.query("update cpo_staff set role='owner' where user_id=$1", [
          TECH_A,
        ]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        pg.query(
          "insert into cpo_staff(operator_id,user_id,email,role) values ($1,$2,'x@example.com','owner')",
          [operatorA, OUTSIDER],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(pg.query("delete from cpo_staff")).rejects.toThrow(
        /permission denied/,
      );
      await expect(
        pg.query("update cpo_operators set name='x'"),
      ).rejects.toThrow(/permission denied/);
    });
  });

  it("does not let browser roles run the server functions", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, OUTSIDER, async () => {
        for (const q of [
          `select cpo_bootstrap_owner('${OUTSIDER}','x@example.com','X')`,
          `select cpo_accept_invite('${HASH("a")}','${OUTSIDER}','x@example.com')`,
          `select cpo_create_invite('${operatorA}','x@example.com','owner','${HASH("a")}',null,now())`,
          "select cpo_take_rate_limit('k',100,60)",
          `select cpo_set_staff_role('${operatorA}','${OWNER_A}','owner','${TECH_A}','technician','owner')`,
          `select cpo_remove_staff('${operatorA}','${OWNER_A}','owner','${TECH_A}','technician')`,
          `select cpo_lock_checked_roles('${operatorA}','${OWNER_A}','owner','${TECH_A}','technician')`,
          `select cpo_save_company('${operatorA}','${OWNER_A}','X','x@example.com',null,null,'UTC','USD')`,
          `select cpo_save_brand('${operatorA}','${OWNER_A}','#000000')`,
          `select cpo_record_branding('${operatorA}','${OWNER_A}',null,null,false)`,
          `select cpo_lock_onboarding_actor('${operatorA}','${OWNER_A}')`,
          `select cpo_lock_charger_actor('${operatorA}','${OWNER_A}',false)`,
          `select cpo_create_charger('${operatorA}','${OWNER_A}','X-1-ABC',null,1,null,1,null,null)`,
          `select cpo_update_charger('${operatorA}','${OWNER_A}','${OWNER_A}','{}')`,
          `select cpo_next_charger_seq('${operatorA}','${OWNER_A}','${OWNER_A}','edit')`,
          `select cpo_claim_charger_test('${operatorA}','${OWNER_A}','${OWNER_A}','{}')`,
          `select cpo_add_sticker_codes('${operatorA}','${OWNER_A}','${OWNER_A}','[]')`,
          `select cpo_remove_charger('${operatorA}','${OWNER_A}','${OWNER_A}')`,
          `select cpo_claim_live_command('${operatorA}','${OWNER_A}','${OWNER_A}',1,'reset',null,null,'soft','{}')`,
          `select cpo_record_live_command('${operatorA}','${OWNER_A}','{}')`,
          "select cpo_record_ivora_event('evt_x','webhook.test',null)",
          `select cpo_claim_checkout('${operatorA}','${OWNER_A}','paid','ABCD2345',1,11,1,2500,'USD')`,
          `select cpo_record_checkout('${operatorA}','${OWNER_A}','{}')`,
          `select cpo_next_tariff_attempt('${operatorA}','${OWNER_A}','${OWNER_A}',1)`,
          `select * from cpo_report_checkouts('${operatorA}',now()-interval '1 day',now(),null,'all',50,0,null,null)`,
          `select cpo_report_totals('${operatorA}',now()-interval '1 day',now(),null,'all')`,
          `select cpo_record_checkout_details('${operatorA}','${OWNER_A}',now(),now(),1,1,'Local')`,
          `select cpo_record_checkout_payment('${operatorA}','${OWNER_A}',0,0)`,
          `select * from cpo_report_payments_due(1)`,
          "select cpo_mark_settlement_sweep(now())",
        ])
          await expect(pg.query(q)).rejects.toThrow(/permission denied/);
      });
  });

  it("leaves browser roles only the two functions the RLS policies need", async () => {
    const { rows } = await pg.query<{ fn: string; role: string }>(`
      select p.proname as fn, r.role from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        cross join (values ('anon'), ('authenticated')) r(role)
        where n.nspname = 'public' and has_function_privilege(r.role, p.oid, 'execute')
        order by 1, 2`);
    expect(rows).toEqual([
      { fn: "cpo_my_host_id", role: "authenticated" },
      { fn: "cpo_my_operator_ids", role: "authenticated" },
    ]);
  });
});

describe("role changes and removals", () => {
  const setRole = (
    actor: string,
    actorRole: string,
    user: string,
    expected: string,
    to: string,
  ) =>
    as("service_role", null, () =>
      pg.query("select cpo_set_staff_role($1,$2,$3,$4,$5,$6)", [
        operatorA,
        actor,
        actorRole,
        user,
        expected,
        to,
      ]),
    );
  const remove = (
    actor: string,
    actorRole: string,
    user: string,
    expected: string,
  ) =>
    as("service_role", null, () =>
      pg.query("select cpo_remove_staff($1,$2,$3,$4,$5)", [
        operatorA,
        actor,
        actorRole,
        user,
        expected,
      ]),
    );
  const roleOf = async (user: string) =>
    (
      await pg.query<{ role: string }>(
        "select role from cpo_staff where user_id=$1",
        [user],
      )
    ).rows[0]?.role;

  it("applies a change only while the checked roles still hold", async () => {
    await setRole(OWNER_A, "owner", TECH_A, "technician", "viewer");
    expect(await roleOf(TECH_A)).toBe("viewer");
    // Stale target role: the server checked "technician", it is "viewer" now.
    await expect(
      setRole(OWNER_A, "owner", TECH_A, "technician", "manager"),
    ).rejects.toThrow(/cpo_changed_meanwhile/);
    await expect(
      remove(OWNER_A, "owner", TECH_A, "technician"),
    ).rejects.toThrow(/cpo_changed_meanwhile/);
    // Stale actor role, and an actor from another operator.
    await expect(
      setRole(OWNER_A, "manager", TECH_A, "viewer", "technician"),
    ).rejects.toThrow(/cpo_changed_meanwhile/);
    await expect(
      setRole(OWNER_B, "owner", TECH_A, "viewer", "technician"),
    ).rejects.toThrow(/cpo_changed_meanwhile/);
    expect(await roleOf(TECH_A)).toBe("viewer");
    await setRole(OWNER_A, "owner", TECH_A, "viewer", "technician");
  });

  it("does not let a manager demote or remove someone promoted to owner meanwhile", async () => {
    await pg.query("update cpo_staff set role='manager' where user_id=$1", [
      TECH_A,
    ]);
    await pg.query(
      "insert into cpo_staff(operator_id,user_id,email,role) values ($1,$2,'outsider@example.com','technician')",
      [operatorA, OUTSIDER],
    );
    try {
      // The manager's page showed OUTSIDER as a technician; an owner promotes them.
      await setRole(OWNER_A, "owner", OUTSIDER, "technician", "owner");
      await expect(
        setRole(TECH_A, "manager", OUTSIDER, "technician", "viewer"),
      ).rejects.toThrow(/cpo_changed_meanwhile/);
      await expect(
        remove(TECH_A, "manager", OUTSIDER, "technician"),
      ).rejects.toThrow(/cpo_changed_meanwhile/);
      expect(await roleOf(OUTSIDER)).toBe("owner");
    } finally {
      await pg.query("delete from cpo_staff where user_id=$1", [OUTSIDER]);
      await pg.query(
        "update cpo_staff set role='technician' where user_id=$1",
        [TECH_A],
      );
    }
  });

  it("still refuses to demote the last owner", async () => {
    await expect(
      setRole(OWNER_A, "owner", OWNER_A, "owner", "manager"),
    ).rejects.toThrow(/cpo_last_owner/);
  });

  it("revokes pending invites the person may no longer send", async () => {
    await pg.query("update cpo_staff set role='manager' where user_id=$1", [
      TECH_A,
    ]);
    const invite = (email: string, role: string, hash: string) =>
      as("service_role", null, () =>
        pg.query(
          "select cpo_create_invite($1,$2,$3,$4,$5,now() + interval '1 day')",
          [operatorA, email, role, hash, TECH_A],
        ),
      );
    const pending = async () =>
      (
        await pg.query<{ email: string }>(
          "select email from cpo_invites where invited_by=$1 and accepted_at is null and revoked_at is null order by email",
          [TECH_A],
        )
      ).rows.map((r) => r.email);
    await invite("by-manager-1@example.com", "viewer", HASH("6"));
    await invite("by-manager-2@example.com", "technician", HASH("7"));
    await setRole(OWNER_A, "owner", TECH_A, "manager", "viewer");
    expect(await pending()).toEqual([]);

    await pg.query("update cpo_staff set role='manager' where user_id=$1", [
      TECH_A,
    ]);
    await invite("by-manager-3@example.com", "viewer", HASH("8"));
    await remove(OWNER_A, "owner", TECH_A, "manager");
    expect(await pending()).toEqual([]);
    await pg.query(
      "insert into cpo_staff(operator_id,user_id,email,role) values ($1,$2,'tech-a@example.com','technician')",
      [operatorA, TECH_A],
    );
  });
});

describe("owners", () => {
  it("creates the first owner once; later setups are refused", async () => {
    await as("service_role", null, async () => {
      await expect(
        pg.query(
          "select cpo_bootstrap_owner($1,'outsider@example.com','Another')",
          [OUTSIDER],
        ),
      ).rejects.toThrow(/cpo_setup_done/);
    });
  });

  it("never removes or demotes the last owner", async () => {
    await expect(
      pg.query("update cpo_staff set role='manager' where user_id=$1", [
        OWNER_A,
      ]),
    ).rejects.toThrow(/cpo_last_owner/);
    await expect(
      pg.query("delete from cpo_staff where user_id=$1", [OWNER_A]),
    ).rejects.toThrow(/cpo_last_owner/);
    // Deleting the login cascades to the staff row, so it is refused too.
    await expect(
      pg.query("delete from auth.users where id=$1", [OWNER_A]),
    ).rejects.toThrow(/cpo_last_owner/);

    // With a second owner, either may step down, but not both.
    await pg.query("update cpo_staff set role='owner' where user_id=$1", [
      TECH_A,
    ]);
    await pg.query("update cpo_staff set role='manager' where user_id=$1", [
      OWNER_A,
    ]);
    await expect(
      pg.query("update cpo_staff set role='viewer' where user_id=$1", [TECH_A]),
    ).rejects.toThrow(/cpo_last_owner/);
    // Restore for the other tests.
    await pg.query("update cpo_staff set role='owner' where user_id=$1", [
      OWNER_A,
    ]);
    await pg.query("update cpo_staff set role='technician' where user_id=$1", [
      TECH_A,
    ]);
  });

  it("lets a whole operator be deleted with its staff", async () => {
    const op = (
      await pg.query<{ id: string }>(
        "insert into cpo_operators(name) values ('Sample Temp') returning id",
      )
    ).rows[0].id;
    await pg.query(
      "insert into cpo_staff(operator_id,user_id,email,role) values ($1,$2,'outsider@example.com','owner')",
      [op, OUTSIDER],
    );
    await pg.query("delete from cpo_operators where id=$1", [op]);
    expect(
      (await pg.query("select 1 from cpo_staff where user_id=$1", [OUTSIDER]))
        .rows,
    ).toEqual([]);
  });
});

describe("invites", () => {
  const create = (email: string, hash: string, expires = "1 day") =>
    as("service_role", null, () =>
      pg.query<{ id: string }>(
        `select cpo_create_invite($1,$2,'viewer',$3,$4,now() + interval '${expires}') as id`,
        [operatorA, email, hash, OWNER_A],
      ),
    );
  const accept = (hash: string, user: string, email: string) =>
    as("service_role", null, () =>
      pg.query("select cpo_accept_invite($1,$2,$3)", [hash, user, email]),
    );

  it("is single use and bound to the invited email", async () => {
    await create("outsider@example.com", HASH("1"));
    await expect(
      accept(HASH("1"), OUTSIDER, "someone-else@example.com"),
    ).rejects.toThrow(/cpo_invite_invalid/);
    await accept(HASH("1"), OUTSIDER, "Outsider@example.com");
    await expect(
      accept(HASH("1"), OUTSIDER, "outsider@example.com"),
    ).rejects.toThrow(/cpo_invite_invalid/);
    const { rows } = await pg.query<{ role: string }>(
      "select role from cpo_staff where user_id=$1",
      [OUTSIDER],
    );
    expect(rows).toEqual([{ role: "viewer" }]);
    await pg.query("delete from cpo_staff where user_id=$1", [OUTSIDER]);
  });

  it("refuses expired invites and replaces a pending one for the same email", async () => {
    await create("late@example.com", HASH("2"), "-1 minute");
    await expect(
      accept(HASH("2"), OUTSIDER, "late@example.com"),
    ).rejects.toThrow(/cpo_invite_invalid/);
    await create("again@example.com", HASH("3"));
    await create("again@example.com", HASH("4"));
    await expect(
      accept(HASH("3"), OUTSIDER, "again@example.com"),
    ).rejects.toThrow(/cpo_invite_invalid/);
    const pending = await pg.query(
      "select 1 from cpo_invites where email='again@example.com' and accepted_at is null and revoked_at is null",
    );
    expect(pending.rows).toHaveLength(1);
  });

  it("refuses to invite someone already on the team", async () => {
    await expect(create("tech-a@example.com", HASH("5"))).rejects.toThrow(
      /cpo_already_staff/,
    );
  });
});

describe("rate limits", () => {
  it("allows the quota once across concurrent callers and resets after the window", async () => {
    await as("service_role", null, async () => {
      const take = () =>
        pg.query<{ ok: boolean }>(
          "select cpo_take_rate_limit('test-digest',1,60) as ok",
        );
      const r = await Promise.all([take(), take(), take()]);
      expect(r.filter((x) => x.rows[0].ok)).toHaveLength(1);
      await pg.exec(
        "update cpo_rate_limits set resets_at = now() - interval '1 second'",
      );
      expect((await take()).rows[0].ok).toBe(true);
    });
  });

  it("purges long-expired windows as it goes", async () => {
    await as("service_role", null, async () => {
      await pg.exec(
        "insert into cpo_rate_limits values ('old-digest', 1, now() - interval '2 hours')",
      );
      await pg.query("select cpo_take_rate_limit('other-digest',1,60)");
      expect(
        (await pg.query("select 1 from cpo_rate_limits where key='old-digest'"))
          .rows,
      ).toEqual([]);
    });
  });
});

describe("company profile", () => {
  const HEX = "a".repeat(64);
  const save = (actor: string, operator = operatorA, name = "Sample Co A") =>
    as("service_role", null, () =>
      pg.query(
        "select cpo_save_company($1,$2,$3,'Help@Example.com','https://example.com/help',null,'Europe/Berlin','EUR')",
        [operator, actor, name],
      ),
    );
  const profile = async () =>
    (
      await pg.query<{
        name: string;
        support_email: string;
        primary_color: string | null;
        branding_hash: string | null;
        branding_syncs: number;
        logo_uploads: number;
        logo_url: string | null;
      }>("select * from cpo_company_profiles where operator_id=$1", [operatorA])
    ).rows[0];

  it("lets owners and managers save, and refuses everyone else", async () => {
    await save(OWNER_A);
    expect(await profile()).toMatchObject({
      name: "Sample Co A",
      support_email: "help@example.com",
      branding_syncs: 0,
    });
    await expect(save(TECH_A)).rejects.toThrow(/cpo_not_allowed/);
    // An owner of another operator can't write this one.
    await expect(save(OWNER_B)).rejects.toThrow(/cpo_not_allowed/);
    await expect(save(OUTSIDER)).rejects.toThrow(/cpo_not_allowed/);
    await pg.query("update cpo_staff set role='manager' where user_id=$1", [
      TECH_A,
    ]);
    try {
      await save(TECH_A, operatorA, "By Manager");
      expect((await profile()).name).toBe("By Manager");
    } finally {
      await pg.query(
        "update cpo_staff set role='technician' where user_id=$1",
        [TECH_A],
      );
    }
  });

  it("saves the brand colour and records what Ivora shows", async () => {
    const brand = (actor: string, color: string | null) =>
      as("service_role", null, () =>
        pg.query("select cpo_save_brand($1,$2,$3)", [operatorA, actor, color]),
      );
    const record = (hash: string | null, url: string | null, logo: boolean) =>
      as("service_role", null, () =>
        pg.query("select cpo_record_branding($1,$2,$3,$4,$5)", [
          operatorA,
          OWNER_A,
          hash,
          url,
          logo,
        ]),
      );
    await brand(OWNER_A, "#1D3FA8");
    expect((await profile()).primary_color).toBe("#1d3fa8");
    await expect(brand(TECH_A, "#000000")).rejects.toThrow(/cpo_not_allowed/);
    await expect(brand(OWNER_A, "red")).rejects.toThrow(/check constraint/);
    await record(HEX, null, false);
    await record(null, "https://api.example.test/logo.png", true);
    expect(await profile()).toMatchObject({
      branding_hash: HEX,
      branding_syncs: 1,
      logo_uploads: 1,
      logo_url: "https://api.example.test/logo.png",
    });
    await expect(
      as("service_role", null, () =>
        pg.query("select cpo_record_branding($1,$2,null,null,false)", [
          operatorB,
          OWNER_B,
        ]),
      ),
    ).rejects.toThrow(/cpo_no_company/);
  });

  it("refuses plain-http support links and bad currencies", async () => {
    await expect(
      pg.query(
        "update cpo_company_profiles set support_url='http://example.com' where operator_id=$1",
        [operatorA],
      ),
    ).rejects.toThrow(/check constraint/);
    await expect(
      pg.query(
        "update cpo_company_profiles set currency='usd' where operator_id=$1",
        [operatorA],
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it("is not readable or writable from the browser, even by an owner", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, OWNER_A, async () => {
        await expect(
          pg.query("select * from cpo_company_profiles"),
        ).rejects.toThrow(/permission denied/);
        await expect(
          pg.query("update cpo_company_profiles set name='x'"),
        ).rejects.toThrow(/permission denied/);
      });
  });
});

describe("chargers", () => {
  const svc = <T>(sql: string, params: unknown[]) =>
    as("service_role", null, () => pg.query<T>(sql, params));
  const create = (
    actor: string,
    name: string,
    station: number | null = null,
    operator = operatorA,
  ) =>
    svc<{ id: string }>(
      "select cpo_create_charger($1,$2,$3,null,5,null,2,$4,null) as id",
      [operator, actor, name, station],
    ).then((r) => r.rows[0].id);
  const update = (actor: string, id: string, changes: object) =>
    svc("select cpo_update_charger($1,$2,$3,$4)", [
      operatorA,
      actor,
      id,
      JSON.stringify(changes),
    ]);
  const remove = (actor: string, id: string) =>
    svc("select cpo_remove_charger($1,$2,$3)", [operatorA, actor, id]);
  const row = async (id: string) =>
    (
      await pg.query<{
        station_id: number | null;
        label: string | null;
        remote_test: unknown;
        removed_at: string | null;
      }>("select * from cpo_chargers where id=$1", [id])
    ).rows[0];

  it("lets technicians and above add and update, and refuses everyone else", async () => {
    const id = await create(TECH_A, "DB-TECH-01");
    await update(TECH_A, id, {
      station_id: 101,
      label: "Bay 1",
      remote_test: { phase: "passed" },
    });
    expect(await row(id)).toMatchObject({
      station_id: 101,
      label: "Bay 1",
      remote_test: { phase: "passed" },
    });
    // A JSON null clears; keys left out stay.
    await update(OWNER_A, id, { label: null });
    expect(await row(id)).toMatchObject({ label: null, station_id: 101 });
    await expect(create(OWNER_B, "DB-B-01")).rejects.toThrow(/cpo_not_allowed/);
    await expect(create(OUTSIDER, "DB-X-01")).rejects.toThrow(
      /cpo_not_allowed/,
    );
    await expect(update(OWNER_B, id, { label: "x" })).rejects.toThrow(
      /cpo_not_allowed/,
    );
    await pg.query("update cpo_staff set role='viewer' where user_id=$1", [
      TECH_A,
    ]);
    try {
      await expect(create(TECH_A, "DB-VIEW-01")).rejects.toThrow(
        /cpo_not_allowed/,
      );
    } finally {
      await pg.query(
        "update cpo_staff set role='technician' where user_id=$1",
        [TECH_A],
      );
    }
    await expect(create(TECH_A, "bad name")).rejects.toThrow(
      /check constraint/,
    );
  });

  it("keeps one active record per station and counts keys atomically", async () => {
    await create(TECH_A, "DB-ONE-01", 202);
    await expect(create(TECH_A, "DB-ONE-02", 202)).rejects.toThrow(
      /cpo_charger_exists/,
    );
    const id = await create(TECH_A, "DB-SEQ-01");
    const next = () =>
      svc<{ n: number }>(
        "select cpo_next_charger_seq($1,$2,$3,'credentials') as n",
        [operatorA, TECH_A, id],
      ).then((r) => r.rows[0].n);
    const all = await Promise.all([next(), next(), next()]);
    expect(all.sort()).toEqual([1, 2, 3]);
    await expect(
      svc("select cpo_next_charger_seq($1,$2,$3,'test')", [
        operatorA,
        TECH_A,
        id,
      ]),
    ).rejects.toThrow(/cpo_invalid/);
    await expect(
      svc("select cpo_next_charger_seq($1,$2,$3,'other')", [
        operatorA,
        TECH_A,
        id,
      ]),
    ).rejects.toThrow(/cpo_invalid/);
  });

  it("claims the remote test once until it has finished", async () => {
    const id = await create(TECH_A, "DB-TEST-01", 303);
    const claim = (actor: string, phase = "starting") =>
      svc<{ n: number }>("select cpo_claim_charger_test($1,$2,$3,$4) as n", [
        operatorA,
        actor,
        id,
        JSON.stringify({ phase, connectorNumber: 1, attempt: 99 }),
      ]).then((r) => r.rows[0].n);
    expect(await claim(TECH_A)).toBe(1);
    // The attempt is the database's count, not the caller's.
    expect(await row(id)).toMatchObject({
      remote_test: { phase: "starting", attempt: 1 },
    });
    for (const phase of ["starting", "charging", "stopping"]) {
      await update(TECH_A, id, { remote_test: { phase, attempt: 1 } });
      await expect(claim(TECH_A)).rejects.toThrow(/cpo_charger_busy/);
    }
    await update(TECH_A, id, { remote_test: { phase: "failed", attempt: 1 } });
    expect(await claim(OWNER_A)).toBe(2);
    await update(TECH_A, id, { remote_test: { phase: "passed", attempt: 2 } });
    await pg.query("update cpo_staff set role='viewer' where user_id=$1", [
      TECH_A,
    ]);
    try {
      await expect(claim(TECH_A)).rejects.toThrow(/cpo_not_allowed/);
    } finally {
      await pg.query(
        "update cpo_staff set role='technician' where user_id=$1",
        [TECH_A],
      );
    }
    await expect(claim(OWNER_B)).rejects.toThrow(/cpo_not_allowed/);
    await remove(OWNER_A, id);
    await expect(claim(OWNER_A)).rejects.toThrow(/cpo_charger_not_found/);
  });

  it("lets only managers remove a registered charger, and keeps its codes", async () => {
    const pending = await create(TECH_A, "DB-PEND-01");
    // Never registered in Ivora: the technician may discard it.
    await remove(TECH_A, pending);
    expect((await row(pending)).removed_at).not.toBeNull();
    await expect(update(TECH_A, pending, { label: "x" })).rejects.toThrow(
      /cpo_charger_not_found/,
    );

    const id = await create(TECH_A, "DB-REG-01", 303);
    await svc("select cpo_add_sticker_codes($1,$2,$3,$4)", [
      operatorA,
      TECH_A,
      id,
      JSON.stringify([
        { code: "ABCD2345", connector_number: 1, connector_id: 9 },
        { code: "ABCD2346", connector_number: 1, connector_id: 9 },
        { code: "ABCD2347", connector_number: 2, connector_id: null },
      ]),
    ]);
    const codes = await pg.query<{ code: string }>(
      "select code from cpo_sticker_codes where charger_id=$1 order by code",
      [id],
    );
    // One code per connector: the second for connector 1 is skipped.
    expect(codes.rows.map((r) => r.code)).toEqual(["ABCD2345", "ABCD2347"]);
    await expect(
      svc("select cpo_add_sticker_codes($1,$2,$3,$4)", [
        operatorA,
        TECH_A,
        id,
        JSON.stringify([
          { code: "abc", connector_number: 3, connector_id: null },
        ]),
      ]),
    ).rejects.toThrow(/check constraint/);
    await expect(remove(TECH_A, id)).rejects.toThrow(/cpo_not_allowed/);
    await remove(OWNER_A, id);
    expect((await row(id)).removed_at).not.toBeNull();
    expect(
      (
        await pg.query("select 1 from cpo_sticker_codes where charger_id=$1", [
          id,
        ])
      ).rows,
    ).toHaveLength(2);
    // The station can be taken over again by a new record.
    await create(TECH_A, "DB-REG-01", 303);
  });

  it("is not readable or writable from the browser, even by an owner", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, OWNER_A, async () => {
        for (const t of ["cpo_chargers", "cpo_sticker_codes"]) {
          await expect(pg.query(`select * from ${t}`)).rejects.toThrow(
            /permission denied/,
          );
          await expect(pg.query(`delete from ${t}`)).rejects.toThrow(
            /permission denied/,
          );
        }
      });
  });
});

describe("live commands", () => {
  const svc = <T>(sql: string, params: unknown[]) =>
    as("service_role", null, () => pg.query<T>(sql, params));
  let n = 0;
  const rid = () => `30000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const claim = (
    actor: string,
    o: {
      request?: string;
      station?: number;
      action?: string;
      connector?: number | null;
      transaction?: number | null;
      mode?: string | null;
      sessions?: number[];
      operator?: string;
    } = {},
  ) =>
    svc<{ r: { id: string; created: boolean } }>(
      "select cpo_claim_live_command($1,$2,$3,$4,$5,$6,$7,$8,$9) as r",
      [
        o.operator ?? operatorA,
        actor,
        o.request ?? rid(),
        o.station ?? 501,
        o.action ?? "reset",
        o.connector ?? null,
        o.transaction ?? null,
        o.mode === undefined ? "soft" : o.mode,
        o.sessions ?? [],
      ],
    ).then((r) => r.rows[0].r);
  const record = (id: string, changes: object) =>
    svc<{ ok: boolean }>("select cpo_record_live_command($1,$2,$3) as ok", [
      operatorA,
      id,
      JSON.stringify(changes),
    ]).then((r) => r.rows[0].ok);
  const row = async (id: string) =>
    (
      await pg.query<{
        phase: string;
        operation_id: string | null;
        error: string | null;
        finished_at: string | null;
        confirmed_sessions: number[];
        requested_by: string;
      }>("select * from cpo_live_commands where id=$1", [id])
    ).rows[0];

  it("lets technicians and above claim a command, and refuses everyone else", async () => {
    const c = await claim(TECH_A, { station: 500, sessions: [91, 92] });
    expect(c.created).toBe(true);
    expect(await row(c.id)).toMatchObject({
      phase: "pending",
      confirmed_sessions: [91, 92],
      requested_by: TECH_A,
    });
    await record(c.id, { phase: "accepted" });
    await expect(claim(OWNER_B, { station: 500 })).rejects.toThrow(
      /cpo_not_allowed/,
    );
    await expect(claim(OUTSIDER, { station: 500 })).rejects.toThrow(
      /cpo_not_allowed/,
    );
    await pg.query("update cpo_staff set role='viewer' where user_id=$1", [
      TECH_A,
    ]);
    try {
      await expect(claim(TECH_A, { station: 500 })).rejects.toThrow(
        /cpo_not_allowed/,
      );
    } finally {
      await pg.query(
        "update cpo_staff set role='technician' where user_id=$1",
        [TECH_A],
      );
    }
    // Each action needs its own target.
    await expect(
      claim(TECH_A, { station: 500, action: "start", mode: null }),
    ).rejects.toThrow(/check constraint/);
    await expect(
      claim(TECH_A, { station: 500, action: "explode" }),
    ).rejects.toThrow(/check constraint/);
  });

  it("makes one command per tap and keeps one pending per charger", async () => {
    const request = rid();
    const first = await claim(TECH_A, { request, station: 502 });
    // The same tap again returns the same command, not a new one.
    expect(await claim(OWNER_A, { request, station: 502 })).toEqual({
      id: first.id,
      created: false,
    });
    // ... but not for a different command.
    await expect(
      claim(TECH_A, { request, station: 502, mode: "hard" }),
    ).rejects.toThrow(/cpo_invalid/);
    // Another tap on the same charger waits until the first is answered.
    await expect(claim(OWNER_A, { station: 502 })).rejects.toThrow(
      /cpo_command_busy/,
    );
    expect((await claim(OWNER_A, { station: 503 })).created).toBe(true);
    expect(await record(first.id, { phase: "failed", error: "x" })).toBe(true);
    expect((await claim(OWNER_A, { station: 502 })).created).toBe(true);
    const all = await pg.query(
      "select 1 from cpo_live_commands where station_id=502",
    );
    expect(all.rows).toHaveLength(2);
  });

  it("records answers only while pending, and never reopens a final command", async () => {
    const c = await claim(TECH_A, { station: 504 });
    expect(await record(c.id, { operation_id: "op_1" })).toBe(true);
    expect(await row(c.id)).toMatchObject({
      phase: "pending",
      operation_id: "op_1",
      finished_at: null,
    });
    expect(await record(c.id, { phase: "accepted", error: null })).toBe(true);
    expect((await row(c.id)).finished_at).not.toBeNull();
    // A late or repeated report changes nothing.
    expect(await record(c.id, { phase: "failed", error: "late" })).toBe(false);
    expect(await record(c.id, { phase: "pending" })).toBe(false);
    expect(await row(c.id)).toMatchObject({ phase: "accepted", error: null });
    await expect(record(c.id, { phase: "done" })).rejects.toThrow(
      /cpo_invalid/,
    );
    // Another operator's ID changes nothing either.
    const other = await svc<{ ok: boolean }>(
      "select cpo_record_live_command($1,$2,$3) as ok",
      [operatorB, c.id, JSON.stringify({ phase: "failed" })],
    );
    expect(other.rows[0].ok).toBe(false);
  });

  it("closes a command left pending for 15 minutes as unknown, never resending it", async () => {
    const c = await claim(TECH_A, { station: 505 });
    await pg.query(
      "update cpo_live_commands set requested_at = now() - interval '16 minutes' where id=$1",
      [c.id],
    );
    expect((await claim(TECH_A, { station: 505 })).created).toBe(true);
    expect(await row(c.id)).toMatchObject({ phase: "unknown" });
    expect((await row(c.id)).error).toMatch(/within 15 minutes/);
  });

  it("stores each webhook event once and purges old ones", async () => {
    const put = (id: string) =>
      svc<{ fresh: boolean }>(
        "select cpo_record_ivora_event($1,'station.connected',7) as fresh",
        [id],
      ).then((r) => r.rows[0].fresh);
    expect(await put("evt_1")).toBe(true);
    expect(await put("evt_1")).toBe(false);
    await pg.query(
      "update cpo_ivora_events set received_at = now() - interval '8 days' where id='evt_1'",
    );
    expect(await put("evt_2")).toBe(true);
    const left = await pg.query<{ id: string }>(
      "select id from cpo_ivora_events order by id",
    );
    expect(left.rows.map((r) => r.id)).toEqual(["evt_2"]);
  });

  it("is not readable or writable from the browser, even by an owner", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, OWNER_A, async () => {
        for (const t of [
          "cpo_live_commands",
          "cpo_ivora_events",
          "cpo_staff_tokens",
        ]) {
          await expect(pg.query(`select * from ${t}`)).rejects.toThrow(
            /permission denied/,
          );
          await expect(pg.query(`delete from ${t}`)).rejects.toThrow(
            /permission denied/,
          );
        }
      });
  });
});

describe("pricing", () => {
  const DEF = JSON.stringify({ kind: "paid", currency: "USD" });
  const call = <T = unknown>(sql: string, params: unknown[]) =>
    as("service_role", null, () =>
      pg.query<T & Record<string, unknown>>(sql, params),
    );
  const create = (actor: string, operator = operatorA, name = "Standard") =>
    call<{ id: string }>("select cpo_create_tariff($1,$2,$3,$4::jsonb) as id", [
      operator,
      actor,
      name,
      DEF,
    ]).then((r) => r.rows[0].id);
  const revision = async (id: string) =>
    (
      await pg.query<{ revision: number }>(
        "select revision from cpo_tariffs where id=$1",
        [id],
      )
    ).rows[0]?.revision ?? 0;
  /** A new version from an editor loaded now, or at `expected`. */
  const addVersion = async (
    actor: string,
    id: string,
    operator = operatorA,
    expected?: number,
  ) =>
    call<{ v: number }>(
      "select cpo_add_tariff_version($1,$2,$3,$4,'Standard',$5::jsonb) as v",
      [operator, actor, id, expected ?? (await revision(id)), DEF],
    ).then((r) => r.rows[0].v);
  const drop = (id: string, version: number) =>
    call("select cpo_drop_tariff_version($1,$2,$3,$4)", [
      operatorA,
      OWNER_A,
      id,
      version,
    ]);
  const record = (
    id: string,
    version: number,
    ivoraId: number,
    actor = OWNER_A,
  ) =>
    call("select cpo_record_tariff_version($1,$2,$3,$4,$5)", [
      operatorA,
      actor,
      id,
      version,
      ivoraId,
    ]);
  const versions = async (id: string) =>
    (
      await pg.query<{
        version: number;
        ivora_tariff_id: string | null;
        archived_at: string | null;
      }>(
        "select version, ivora_tariff_id, archived_at from cpo_tariff_versions where tariff_id=$1 order by version",
        [id],
      )
    ).rows.map((r) => [
      r.version,
      r.ivora_tariff_id === null ? null : Number(r.ivora_tariff_id),
      Boolean(r.archived_at),
    ]);
  const stationRevision = async (operator = operatorA) =>
    (
      await pg.query<{ revision: number }>(
        "select revision from cpo_station_pricing where operator_id=$1 and station_id=9101",
        [operator],
      )
    ).rows[0]?.revision ?? 0;
  /** A station save from a form loaded now, or at `expected`. */
  const setStation = async (
    actor: string,
    tariff: string | null,
    priv: boolean,
    connectors: unknown[] = [],
    operator = operatorA,
    expected?: number,
  ) =>
    call("select cpo_set_station_pricing($1,$2,9101,$3,$4,$5,$6::jsonb)", [
      operator,
      actor,
      expected ?? (await stationRevision(operator)),
      tariff,
      priv,
      JSON.stringify(connectors),
    ]);

  it("lets owners and managers create tariffs, and refuses everyone else", async () => {
    const id = await create(OWNER_A);
    expect(await versions(id)).toEqual([[1, null, false]]);
    await expect(create(TECH_A)).rejects.toThrow(/cpo_not_allowed/);
    await expect(create(OWNER_B)).rejects.toThrow(/cpo_not_allowed/);
    await expect(create(OUTSIDER)).rejects.toThrow(/cpo_not_allowed/);
    await expect(record(id, 1, 500, TECH_A)).rejects.toThrow(/cpo_not_allowed/);
    await pg.query("update cpo_staff set role='manager' where user_id=$1", [
      TECH_A,
    ]);
    try {
      await record(id, 1, 500, TECH_A);
    } finally {
      await pg.query(
        "update cpo_staff set role='technician' where user_id=$1",
        [TECH_A],
      );
    }
    expect(await versions(id)).toEqual([[1, 500, false]]);
  });

  it("adds versions one at a time and never gives a version a second Ivora tariff", async () => {
    const id = await create(OWNER_A);
    // Version 1 is unconfirmed: another save is refused until it is.
    await expect(addVersion(OWNER_A, id)).rejects.toThrow(/cpo_tariff_busy/);
    await record(id, 1, 600);
    await record(id, 1, 600); // repeating it is harmless
    await expect(record(id, 1, 601)).rejects.toThrow(/cpo_tariff_not_found/);
    expect(await addVersion(OWNER_A, id)).toBe(2);
    await expect(addVersion(OWNER_A, id)).rejects.toThrow(/cpo_tariff_busy/);
    await record(id, 2, 602);
    await call("select cpo_record_tariff_archived($1,$2,$3,1)", [
      operatorA,
      OWNER_A,
      id,
    ]);
    expect(await versions(id)).toEqual([
      [1, 600, true],
      [2, 602, false],
    ]);
    // Another operator's owner can't add to it.
    await expect(addVersion(OWNER_B, id, operatorB)).rejects.toThrow(
      /cpo_tariff_not_found/,
    );
  });

  it("refuses a version from an editor loaded before another change", async () => {
    const id = await create(OWNER_A);
    await record(id, 1, 650);
    const opened = await revision(id);
    expect(await addVersion(OWNER_A, id, operatorA, opened)).toBe(2);
    await record(id, 2, 651);
    // The second editor, loaded at the same revision, is refused.
    await expect(addVersion(OWNER_A, id, operatorA, opened)).rejects.toThrow(
      /cpo_tariff_changed/,
    );
    expect((await versions(id)).map((v) => v[0])).toEqual([1, 2]);
    // A dropped version moves the revision too: the editor showed it.
    const before = await revision(id);
    expect(await addVersion(OWNER_A, id)).toBe(3);
    await drop(id, 3);
    await expect(
      addVersion(OWNER_A, id, operatorA, before + 1),
    ).rejects.toThrow(/cpo_tariff_changed/);
  });

  it("records when each create attempt started", async () => {
    const id = await create(OWNER_A);
    const at = async () =>
      (
        await pg.query<{ t: Date }>(
          "select attempted_at as t from cpo_tariff_versions where tariff_id=$1 and version=1",
          [id],
        )
      ).rows[0].t.getTime();
    await pg.query(
      "update cpo_tariff_versions set attempted_at = now() - interval '1 hour' where tariff_id=$1",
      [id],
    );
    const before = await at();
    await call("select cpo_next_tariff_attempt($1,$2,$3,1)", [
      operatorA,
      OWNER_A,
      id,
    ]);
    expect((await at()) - before).toBeGreaterThan(59 * 60_000);
  });

  it("never reuses a version number, and counts create attempts", async () => {
    const id = await create(OWNER_A);
    await record(id, 1, 660);
    expect(await addVersion(OWNER_A, id)).toBe(2);
    await drop(id, 2);
    // Number 2 is gone for good: its key and reference are never sent again.
    expect(await addVersion(OWNER_A, id)).toBe(3);
    const attempt = () =>
      call<{ a: number }>("select cpo_next_tariff_attempt($1,$2,$3,3) as a", [
        operatorA,
        OWNER_A,
        id,
      ]).then((r) => r.rows[0].a);
    expect(await attempt()).toBe(2);
    expect(await attempt()).toBe(3);
    await expect(
      call("select cpo_next_tariff_attempt($1,$2,$3,3)", [
        operatorA,
        TECH_A,
        id,
      ]),
    ).rejects.toThrow(/cpo_not_allowed/);
    await record(id, 3, 661);
    // A confirmed version takes no more attempts.
    await expect(attempt()).rejects.toThrow(/cpo_tariff_not_found/);
    expect(await versions(id)).toEqual([
      [1, 660, false],
      [3, 661, false],
    ]);
  });

  it("drops only unconfirmed versions, and a tariff left with none", async () => {
    const id = await create(OWNER_A);
    await drop(id, 1);
    expect(
      (await pg.query("select 1 from cpo_tariffs where id=$1", [id])).rows,
    ).toEqual([]);
    const kept = await create(OWNER_A);
    await record(kept, 1, 700);
    await drop(kept, 1);
    expect(await versions(kept)).toEqual([[1, 700, false]]);
  });

  it("assigns only confirmed tariffs of the same operator, in one statement", async () => {
    const live = await create(OWNER_A);
    await record(live, 1, 800);
    const pending = await create(OWNER_A);
    await expect(setStation(OWNER_A, pending, false)).rejects.toThrow(
      /cpo_tariff_not_ready/,
    );
    await expect(
      setStation(OWNER_A, live, false, [
        { connector_id: 91012, tariff_id: pending },
      ]),
    ).rejects.toThrow(/cpo_tariff_not_ready/);
    await expect(setStation(TECH_A, live, false)).rejects.toThrow(
      /cpo_not_allowed/,
    );
    // Operator B can't point its station at operator A's tariff.
    await expect(
      setStation(OWNER_B, live, false, [], operatorB),
    ).rejects.toThrow(/cpo_tariff_not_ready/);
    await setStation(OWNER_A, live, true, [
      { connector_id: 91012, tariff_id: live },
    ]);
    const rows = async () => ({
      station: (
        await pg.query(
          "select tariff_id, private from cpo_station_pricing where operator_id=$1",
          [operatorA],
        )
      ).rows,
      connectors: (
        await pg.query<{ connector_id: string; tariff_id: string }>(
          "select connector_id, tariff_id from cpo_connector_tariffs where operator_id=$1",
          [operatorA],
        )
      ).rows.map((r) => ({ ...r, connector_id: Number(r.connector_id) })),
    });
    expect(await rows()).toEqual({
      station: [{ tariff_id: live, private: true }],
      connectors: [{ connector_id: 91012, tariff_id: live }],
    });
    // The whole station is replaced: no tariff, not private, no overrides. The row
    // stays, so its revision only grows.
    await setStation(OWNER_A, null, false);
    expect(await rows()).toEqual({
      station: [{ tariff_id: null, private: false }],
      connectors: [],
    });
    // A tariff in use can't be deleted from under a station.
    await setStation(OWNER_A, live, false);
    await expect(
      pg.query("delete from cpo_tariffs where id=$1", [live]),
    ).rejects.toThrow(/foreign key/);
  });

  it("refuses a station save from a form loaded before another change", async () => {
    await pg.query("delete from cpo_station_pricing where operator_id=$1", [
      operatorA,
    ]);
    const live = await create(OWNER_A);
    await record(live, 1, 900);
    // Two forms opened before the station had pricing: the first save wins.
    await setStation(OWNER_A, live, true, [], operatorA, 0);
    await expect(
      setStation(OWNER_A, live, false, [], operatorA, 0),
    ).rejects.toThrow(/cpo_station_changed/);
    const opened = await stationRevision();
    expect(opened).toBe(1);
    await setStation(OWNER_A, live, true, [], operatorA, opened);
    // The stale form would make the charger public again: refused.
    await expect(
      setStation(OWNER_A, live, false, [], operatorA, opened),
    ).rejects.toThrow(/cpo_station_changed/);
    const r = await pg.query<{ private: boolean; revision: number }>(
      "select private, revision from cpo_station_pricing where operator_id=$1",
      [operatorA],
    );
    expect(r.rows).toEqual([{ private: true, revision: 2 }]);
  });

  it("is not readable or writable from the browser, even by an owner", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, OWNER_A, async () => {
        for (const t of [
          "cpo_tariffs",
          "cpo_tariff_versions",
          "cpo_station_pricing",
          "cpo_connector_tariffs",
        ]) {
          await expect(pg.query(`select * from ${t}`)).rejects.toThrow(
            /permission denied/,
          );
          await expect(pg.query(`delete from ${t}`)).rejects.toThrow(
            /permission denied/,
          );
        }
        await expect(
          pg.query("select cpo_create_tariff($1,$2,'x','{}'::jsonb)", [
            operatorA,
            OWNER_A,
          ]),
        ).rejects.toThrow(/permission denied/);
      });
  });
});

describe("driver checkouts", () => {
  const call = <T = unknown>(sql: string, params: unknown[]) =>
    as("service_role", null, () =>
      pg.query<T & Record<string, unknown>>(sql, params),
    );
  const REQ = "20000000-0000-4000-8000-000000000001";
  let r = 100;
  const nextReq = () =>
    `20000000-0000-4000-8000-${String(++r).padStart(12, "0")}`;
  const claim = (
    request = REQ,
    o: {
      code?: string;
      connector?: number;
      operator?: string;
      kind?: string;
      hold?: number;
    } = {},
  ) =>
    call<{ r: { id?: string; created?: boolean; busy?: string } }>(
      "select cpo_claim_checkout($1,$2,$3,$4,9101,$5,9401,$6,'USD') as r",
      [
        o.operator ?? operatorA,
        request,
        o.kind ?? "paid",
        o.code ?? "ABCD2345",
        o.connector ?? 91011,
        o.hold ?? 2500,
      ],
    ).then((x) => x.rows[0].r);
  const record = (id: string, changes: object, operator = operatorA) =>
    call<{ ok: boolean }>("select cpo_record_checkout($1,$2,$3::jsonb) as ok", [
      operator,
      id,
      JSON.stringify(changes),
    ]).then((x) => x.rows[0].ok);
  const row = async (id: string) =>
    (
      await pg.query<{
        phase: string;
        reference: string;
        bill_id: string | null;
        payment_id: string | null;
        checkout_url: string | null;
        start_requested_at: string | null;
        stop_requested_at: string | null;
        transaction_id: number | null;
        final_minor: number | null;
        captured_minor: number | null;
        settled_at: string | null;
        error: string | null;
      }>(
        "select phase, reference, bill_id, payment_id, checkout_url, start_requested_at, stop_requested_at, transaction_id, final_minor, captured_minor, settled_at, error from cpo_checkouts where id=$1",
        [id],
      )
    ).rows[0];
  const BILL = `bill_${"a".repeat(32)}`;
  /** Ends a checkout so the connector is free for the next test. */
  const close = (id: string) => record(id, { phase: "failed" });

  it("makes one checkout per tap, for the same sticker, kind and tariff only", async () => {
    const first = await claim();
    expect(first.created).toBe(true);
    // A double tap or a retry after an uncertain answer: the same checkout.
    expect(await claim()).toEqual({ id: first.id, created: false });
    // The same request ID for another connector, sticker or kind is refused.
    await expect(claim(REQ, { connector: 91012 })).rejects.toThrow(
      /cpo_invalid/,
    );
    await expect(claim(REQ, { code: "WXYZ2345" })).rejects.toThrow(
      /cpo_invalid/,
    );
    // The hold is not compared: the bill's may have replaced the tariff's.
    expect(await claim(REQ, { hold: 4000 })).toEqual({
      id: first.id,
      created: false,
    });
    // Another operator's request IDs are its own.
    const b = await claim(REQ, { operator: operatorB });
    expect(b.created).toBe(true);
    await expect(
      claim(nextReq(), { code: "abcd2345", connector: 91019 }),
    ).rejects.toThrow(/check/);
    // The return_reference is its own random value.
    expect((await row(first.id!)).reference).toMatch(/^ck_[0-9a-f]{32}$/);
    await close(first.id!);
    await close(b.id!);
  });

  it("holds a connector for one waiting or running checkout, before any hold is placed", async () => {
    const first = await claim(nextReq());
    expect(first.created).toBe(true);
    // A second driver at the same connector gets the first one back, nothing inserted.
    expect(await claim(nextReq())).toEqual({ busy: first.id });
    expect(await claim(nextReq(), { kind: "free", hold: 0 })).toEqual({
      busy: first.id,
    });
    // Another connector, or another operator's, is free.
    const other = await claim(nextReq(), { connector: 91012 });
    expect(other.created).toBe(true);
    // Open still holds it; settling, releasing or any end frees it.
    await record(first.id!, { phase: "open", bill_id: BILL, payment_id: "p1" });
    expect((await claim(nextReq())).busy).toBe(first.id);
    await record(first.id!, { phase: "settling" });
    const next = await claim(nextReq());
    expect(next.created).toBe(true);
    for (const id of [other.id!, next.id!]) await close(id);
  });

  it("only moves a checkout forward, and never changes a recorded ID", async () => {
    const { id } = (await claim(nextReq())) as { id: string };
    expect(await record(id, { bill_id: BILL })).toBe(true);
    await expect(
      record(id, { bill_id: `bill_${"b".repeat(32)}` }),
    ).rejects.toThrow(/cpo_invalid/);
    // The same bill again is fine (a retry).
    expect(await record(id, { bill_id: BILL, payment_id: "pay_1" })).toBe(true);
    await expect(record(id, { payment_id: "pay_2" })).rejects.toThrow(
      /cpo_invalid/,
    );
    await expect(
      record(id, { checkout_url: "http://checkout.example.com/x" }),
    ).rejects.toThrow(/check/);
    expect(await record(id, { phase: "settled" })).toBe(false);
    expect(
      await record(id, {
        checkout_url: "https://checkout.example.com/x",
        phase: "open",
      }),
    ).toBe(true);
    expect(await record(id, { phase: "creating" })).toBe(false);
    expect(
      await record(id, {
        phase: "settling",
        transaction_id: 5,
        final_minor: 361,
      }),
    ).toBe(true);
    await expect(record(id, { transaction_id: 6 })).rejects.toThrow(
      /cpo_invalid/,
    );
    // Settling never goes back to releasing or open.
    expect(await record(id, { phase: "releasing" })).toBe(false);
    // A capture above the hold is refused outright.
    await expect(record(id, { captured_minor: 2600 })).rejects.toThrow(/check/);
    expect(
      await record(id, {
        phase: "settled",
        captured_minor: 361,
        stop_requested: true,
      }),
    ).toBe(true);
    expect(await record(id, { phase: "attention" })).toBe(false);
    expect(await row(id)).toMatchObject({
      phase: "settled",
      bill_id: BILL,
      payment_id: "pay_1",
      transaction_id: 5,
      final_minor: 361,
      captured_minor: 361,
    });
    expect((await row(id)).settled_at).not.toBeNull();
    expect((await row(id)).stop_requested_at).not.toBeNull();
    // Another operator can't touch it.
    expect(await record(id, { error: "x" }, operatorB)).toBe(false);
  });

  it("follows the bill's hold while unsettled, and notes the meter, retries and alerts", async () => {
    const { id } = (await claim(nextReq())) as { id: string };
    const extra = async () =>
      (
        await pg.query<{
          hold_minor: number;
          meter_wh: number | null;
          meter_at: string | null;
          stop_retried_at: string | null;
          alert: string | null;
        }>(
          "select hold_minor, meter_wh, extract(epoch from meter_at)::bigint::text as meter_at, stop_retried_at, alert from cpo_checkouts where id=$1",
          [id],
        )
      ).rows[0];
    // The bill holds $40.00 where the tariff said $25.00: the record follows it.
    expect(await record(id, { bill_id: BILL, hold_minor: 4000 })).toBe(true);
    expect((await extra()).hold_minor).toBe(4000);
    await expect(record(id, { hold_minor: 20 })).rejects.toThrow(/check/);
    // meter_at moves only when the energy changes.
    expect(await record(id, { phase: "open", meter_wh: 1000 })).toBe(true);
    await pg.query(
      "update cpo_checkouts set meter_at = '2026-01-01T00:00:00Z' where id=$1",
      [id],
    );
    await record(id, { meter_wh: 1000 });
    const old = String(Date.parse("2026-01-01T00:00:00Z") / 1000);
    expect((await extra()).meter_at).toBe(old);
    await record(id, { meter_wh: 1200 });
    expect(await extra()).toMatchObject({ meter_wh: 1200 });
    expect((await extra()).meter_at).not.toBe(old);
    await expect(record(id, { alert: "other" })).rejects.toThrow(/check/);
    expect(
      await record(id, { stop_retried: true, alert: "hold_stop_ignored" }),
    ).toBe(true);
    expect(await extra()).toMatchObject({
      alert: "hold_stop_ignored",
      stop_retried_at: expect.anything(),
    });
    // A capture up to the bill's hold is fine; once settled, the hold stays.
    expect(
      await record(id, {
        phase: "settling",
        alert: "stalled",
        transaction_id: 7,
      }),
    ).toBe(true);
    expect(await record(id, { phase: "settled", captured_minor: 3000 })).toBe(
      true,
    );
    expect(await record(id, { hold_minor: 2500 })).toBe(true);
    expect(await extra()).toMatchObject({ hold_minor: 4000, alert: "stalled" });
  });

  it("takes a connector back only if no one else holds it (a late start after releasing)", async () => {
    const a = (await claim(nextReq())) as { id: string };
    await record(a.id, { phase: "open", bill_id: BILL, payment_id: "pa" });
    await record(a.id, { phase: "releasing" });
    const b = (await claim(nextReq())) as { id: string };
    expect(b.id).toBeTruthy();
    // The released one's start ran after all, but b holds the connector now.
    expect(await record(a.id, { phase: "open" })).toBe(true);
    expect((await row(a.id)).phase).toBe("releasing");
    await close(b.id);
    await record(a.id, { phase: "open" });
    expect((await row(a.id)).phase).toBe("open");
    await record(a.id, { phase: "released" });
  });

  it("keeps free sessions free: no hold, and paid ones within Ivora Checkout's limits", async () => {
    // (Each on its own connector: the claim checks the connector first.)
    await expect(
      claim(nextReq(), { kind: "free", hold: 2500, connector: 91021 }),
    ).rejects.toThrow(/check/);
    await expect(
      claim(nextReq(), { hold: 20, connector: 91022 }),
    ).rejects.toThrow(/check/);
    await expect(
      claim(nextReq(), { kind: "gift", hold: 0, connector: 91023 }),
    ).rejects.toThrow(/check/);
    const free = (await claim(nextReq(), { kind: "free", hold: 0 })) as {
      id: string;
    };
    expect(free.id).toBeTruthy();
    await close(free.id);
  });

  it("is not readable or writable from the browser", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, OWNER_A, async () => {
        await expect(pg.query("select * from cpo_checkouts")).rejects.toThrow(
          /permission denied/,
        );
        await expect(pg.query("select * from cpo_free_tokens")).rejects.toThrow(
          /permission denied/,
        );
        await expect(
          pg.query(
            "insert into cpo_checkouts(operator_id, request_id, sticker_code, station_id, connector_id, tariff_id, hold_minor, currency) values ($1,$2,'ABCD2345',1,1,1,2500,'USD')",
            [operatorA, REQ],
          ),
        ).rejects.toThrow(/permission denied/);
      });
  });
});

describe("reports", () => {
  const call = <T = unknown>(sql: string, params: unknown[]) =>
    as("service_role", null, () =>
      pg.query<T & Record<string, unknown>>(sql, params),
    );
  let r = 0;
  /** A checkout written directly (the table's own checks still apply). */
  async function insert(o: Record<string, unknown>) {
    const row: Record<string, unknown> = {
      operator_id: operatorB,
      request_id: `30000000-0000-4000-8000-${String(++r).padStart(12, "0")}`,
      kind: "paid",
      sticker_code: "ABCD2345",
      station_id: 9101,
      connector_id: 9000 + r,
      tariff_id: 9401,
      hold_minor: 2500,
      currency: "USD",
      phase: "settled",
      created_at: "2025-10-10T12:00:00Z",
      ...o,
    };
    const cols = Object.keys(row);
    const { rows } = await pg.query<{ id: string }>(
      `insert into cpo_checkouts (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")}) returning id`,
      Object.values(row),
    );
    return rows[0].id;
  }
  const FROM = "2025-10-01T00:00:00Z";
  const TO = "2025-11-01T00:00:00Z";
  const totals = (status = "all", station: number | null = null) =>
    call<{ t: unknown }>("select cpo_report_totals($1,$2,$3,$4,$5) as t", [
      operatorB,
      FROM,
      TO,
      station,
      status,
    ]).then((x) => toReportTotals(x.rows[0].t));
  const list = (
    o: {
      status?: string;
      limit?: number;
      offset?: number;
      after?: [string, string];
    } = {},
  ) =>
    call<Record<string, unknown>>(
      "select * from cpo_report_checkouts($1,$2,$3,null,$4,$5,$6,$7,$8)",
      [
        operatorB,
        FROM,
        TO,
        o.status ?? "all",
        o.limit ?? 50,
        o.offset ?? 0,
        o.after?.[0] ?? null,
        o.after?.[1] ?? null,
      ],
    ).then((x) => x.rows);

  const ids: Record<string, string> = {};
  beforeAll(async () => {
    // $12.40 captured, $3.00 of it refunded.
    ids.refunded = await insert({
      transaction_id: 1,
      final_minor: 1240,
      captured_minor: 1240,
      refunded_minor: 300,
      created_at: "2025-10-10T12:00:00Z",
    });
    // A $0.30 bill under Stripe's minimum: released, nothing captured.
    ids.small = await insert({
      transaction_id: 2,
      final_minor: 30,
      captured_minor: 0,
      created_at: "2025-10-11T12:00:00Z",
    });
    // A $27.40 bill above the $25 hold: needs the operator, nothing captured by the kit.
    ids.above = await insert({
      phase: "attention",
      transaction_id: 3,
      final_minor: 2740,
      created_at: "2025-10-12T12:00:00Z",
    });
    ids.free = await insert({
      kind: "free",
      hold_minor: 0,
      transaction_id: 4,
      created_at: "2025-10-13T12:00:00Z",
    });
    ids.open = await insert({
      phase: "open",
      created_at: "2025-10-14T12:00:00Z",
    });
    ids.eur = await insert({
      currency: "EUR",
      transaction_id: 5,
      final_minor: 500,
      captured_minor: 500,
      station_id: 9102,
      created_at: "2025-10-15T12:00:00Z",
    });
    // Outside the period, and another operator's.
    await insert({ created_at: "2025-11-01T00:00:00Z", captured_minor: 999 });
    await insert({ operator_id: operatorA, captured_minor: 999 });
  });

  it("totals collected money as captured minus refunded, never the bill", async () => {
    const t = await totals();
    expect(t).toMatchObject({
      checkouts: 6,
      paid: 5,
      free: 1,
      withSession: 5,
      byStatus: { in_progress: 1, charged: 2, no_charge: 2, attention: 1 },
      refundsUnchecked: 2,
    });
    expect(t.currencies).toEqual([
      {
        currency: "EUR",
        charged: 1,
        billedMinor: 500,
        capturedMinor: 500,
        refundedMinor: 0,
      },
      {
        currency: "USD",
        charged: 1,
        billedMinor: 1240 + 30 + 2740,
        capturedMinor: 1240,
        refundedMinor: 300,
      },
    ]);
    expect((await totals("refunded")).checkouts).toBe(1);
    expect((await totals("all", 9102)).checkouts).toBe(1);
  });

  it("agrees with the demo store's rules on the same records", async () => {
    for (const status of [
      "all",
      "in_progress",
      "charged",
      "refunded",
      "no_charge",
      "attention",
    ]) {
      const rows = (await list({ status, limit: 500 })).map((x) =>
        toReportCheckout(x as never),
      );
      expect(totalsOf(rows)).toEqual(await totals(status));
    }
  });

  it("lists newest first, by offset or after a row, at most 500", async () => {
    const all = await list();
    expect(all.map((x) => x.id)).toEqual([
      ids.eur,
      ids.open,
      ids.free,
      ids.above,
      ids.small,
      ids.refunded,
    ]);
    expect((await list({ limit: 2, offset: 2 })).map((x) => x.id)).toEqual([
      ids.free,
      ids.above,
    ]);
    const third = all[2] as { created_at: string; id: string };
    const after = await list({
      limit: 2,
      after: [new Date(third.created_at).toISOString(), third.id],
    });
    expect(after.map((x) => x.id)).toEqual([ids.above, ids.small]);
    expect((await list({ status: "attention" })).map((x) => x.id)).toEqual([
      ids.above,
    ]);
  });

  it("keeps an ended session's details once, and notes every check", async () => {
    const record = (ended: string | null, wh: number) =>
      call<{ ok: boolean }>(
        "select cpo_record_checkout_details($1,$2,'2025-10-10T12:01:00Z',$3,$4,2,'Local') as ok",
        [operatorB, ids.small, ended, wh],
      ).then((x) => x.rows[0].ok);
    const row = async () =>
      (
        await pg.query<{
          energy_wh: number | null;
          detail_at: string | null;
          detail_checked_at: string | null;
        }>(
          "select energy_wh, detail_at, detail_checked_at from cpo_checkouts where id=$1",
          [ids.small],
        )
      ).rows[0];
    // Still running: nothing kept, but the check is noted.
    expect(await record(null, 100)).toBe(true);
    expect(await row()).toMatchObject({ energy_wh: null, detail_at: null });
    expect((await row()).detail_checked_at).not.toBeNull();
    expect(await record("2025-10-10T13:00:00Z", 860)).toBe(true);
    expect((await row()).energy_wh).toBe(860);
    // Once kept, never overwritten.
    await record("2025-10-10T14:00:00Z", 999);
    expect((await row()).energy_wh).toBe(860);
    // Another operator's call changes nothing.
    expect(
      (
        await call<{ ok: boolean }>(
          "select cpo_record_checkout_details($1,$2,now(),now(),1,1,'x') as ok",
          [operatorA, ids.small],
        )
      ).rows[0].ok,
    ).toBe(false);
  });

  const payment = (
    id: string,
    captured: number,
    refunded: number,
    op = operatorB,
  ) =>
    call<{ ok: boolean }>(
      "select cpo_record_checkout_payment($1,$2,$3,$4) as ok",
      [op, id, captured, refunded],
    ).then((x) => x.rows[0].ok);
  const money = async (id: string) =>
    (
      await pg.query<{
        captured_minor: number | null;
        refunded_minor: number | null;
      }>(
        "select captured_minor, refunded_minor from cpo_checkouts where id=$1",
        [id],
      )
    ).rows[0];

  it("records refunds only on charged paid checkouts, capped at the capture", async () => {
    expect(await payment(ids.refunded, 1240, 5000)).toBe(true);
    expect(await money(ids.refunded)).toEqual({
      captured_minor: 1240,
      refunded_minor: 1240,
    });
    // A refund that failed in the end: the payment says 0 again.
    expect(await payment(ids.refunded, 1240, 0)).toBe(true);
    expect((await money(ids.refunded)).refunded_minor).toBe(0);
    // Settlement's own capture is never overwritten by what the payment says.
    expect(await payment(ids.refunded, 9999, 300)).toBe(true);
    expect(await money(ids.refunded)).toEqual({
      captured_minor: 1240,
      refunded_minor: 300,
    });
    for (const id of [ids.small, ids.free, ids.open])
      expect(await payment(id, 10, 10)).toBe(false);
    expect(await payment(ids.eur, 500, 10, operatorA)).toBe(false);
    await expect(payment(ids.eur, 500, -1)).rejects.toThrow(/cpo_invalid/);
    await expect(payment(ids.eur, -1, 0)).rejects.toThrow(/cpo_invalid/);
  });

  it("counts the hold as collected once Ivora's staff capture a bill above it", async () => {
    // Not captured yet: noted, nothing recorded.
    expect(await payment(ids.above, 0, 0)).toBe(true);
    expect(await money(ids.above)).toEqual({
      captured_minor: null,
      refunded_minor: null,
    });
    // Captured: kept, capped at the hold, and the row counts as charged.
    expect(await payment(ids.above, 2740, 0)).toBe(true);
    expect(await money(ids.above)).toEqual({
      captured_minor: 2500,
      refunded_minor: 0,
    });
    const t = await totals();
    expect(t.byStatus).toMatchObject({ charged: 3, attention: 0 });
    expect(t.currencies.find((c) => c.currency === "USD")).toMatchObject({
      charged: 2,
      capturedMinor: 1240 + 2500,
    });
    // Back as it was, for the other tests.
    await pg.query(
      "update cpo_checkouts set captured_minor=null, refunded_minor=null, refund_checked_at=null where id=$1",
      [ids.above],
    );
  });

  it("lists the payments due: charged ones and needs-you ones not yet captured, once a day", async () => {
    await pg.query(
      "update cpo_checkouts set payment_id='pay_' || left(id::text, 8), settled_at=now() - interval '1 hour', refund_checked_at=null where operator_id=$1",
      [operatorB],
    );
    const due = async () =>
      (
        await call<{ id: string }>(
          "select id from cpo_report_payments_due(50)",
          [],
        )
      ).rows.map((x) => x.id);
    const first = await due();
    for (const id of [ids.refunded, ids.eur, ids.above])
      expect(first).toContain(id);
    for (const id of [ids.small, ids.free, ids.open])
      expect(first).not.toContain(id);
    // Read today: not due again until tomorrow.
    await payment(ids.refunded, 1240, 300);
    expect(await due()).not.toContain(ids.refunded);
    // Settled more than 90 days ago: no longer read.
    await pg.query(
      "update cpo_checkouts set settled_at=now() - interval '91 days' where id=$1",
      [ids.eur],
    );
    expect(await due()).not.toContain(ids.eur);
    for (const role of ["anon", "authenticated"] as const)
      await as(role, OWNER_B, async () => {
        await expect(
          pg.query("select * from cpo_report_payments_due(10)"),
        ).rejects.toThrow(/permission denied/);
      });
  });

  it("pages after the full timestamp: rows in the same millisecond are never skipped", async () => {
    const made: string[] = [];
    for (let i = 1; i <= 6; i++)
      made.push(await insert({ created_at: `2025-12-01T00:00:00.12300${i}Z` }));
    const page = (after: [string, string] | null) =>
      call<{ id: string; cursor: string }>(
        "select id, to_json(created_at) #>> '{}' as cursor from cpo_report_checkouts($1,'2025-12-01T00:00:00Z','2025-12-02T00:00:00Z',null,'all',2,0,$2,$3)",
        [operatorB, after?.[0] ?? null, after?.[1] ?? null],
      ).then((x) => x.rows);
    const seen: string[] = [];
    let after: [string, string] | null = null;
    for (;;) {
      const rows = await page(after);
      seen.push(...rows.map((x) => x.id));
      if (rows.length < 2) break;
      const last = rows.at(-1)!;
      // The cursor keeps the microseconds, as PostgREST returns it.
      expect(last.cursor).toMatch(/\.12300\d/);
      after = [last.cursor, last.id];
    }
    expect(seen).toEqual([...made].reverse());
  });
});

describe("transaction marks", () => {
  const mark = async (station: number) =>
    (
      await pg.query<{ last_transaction_id: string }>(
        "select last_transaction_id from cpo_transaction_marks where station_id=$1",
        [station],
      )
    ).rows[0]?.last_transaction_id;
  const advance = (station: number, id: number) =>
    pg.query("select public.cpo_advance_transaction_mark($1, $2)", [
      station,
      id,
    ]);

  it("only moves up", async () => {
    await as("service_role", null, async () => {
      await advance(9103, 1200);
      expect(String(await mark(9103))).toBe("1200");
      await advance(9103, 900);
      expect(String(await mark(9103))).toBe("1200");
      await advance(9103, 1201);
      expect(String(await mark(9103))).toBe("1201");
      await expect(advance(0, 1)).rejects.toThrow(/cpo_invalid/);
      await expect(advance(9103, -1)).rejects.toThrow(/cpo_invalid/);
    });
  });

  it("is not readable or writable from the browser", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, OWNER_A, async () => {
        await expect(
          pg.query("select * from cpo_transaction_marks"),
        ).rejects.toThrow(/permission denied/);
        await expect(advance(9103, 5000)).rejects.toThrow(/permission denied/);
      });
  });
});

describe("settlement sweeps", () => {
  const sweptAt = async () =>
    (
      await pg.query<{ swept_at: Date }>(
        "select swept_at from cpo_settlement_sweeps",
      )
    ).rows.map((r) => r.swept_at.toISOString());
  const mark = (at: string | null) =>
    pg.query("select public.cpo_mark_settlement_sweep($1)", [at]);

  it("keeps one row that only moves forward", async () => {
    await as("service_role", null, async () => {
      expect(await sweptAt()).toEqual([]);
      await mark("2026-11-13T10:00:00.000Z");
      await mark("2026-11-13T10:01:00.000Z");
      // An older pass that finished last.
      await mark("2026-11-13T09:59:00.000Z");
      expect(await sweptAt()).toEqual(["2026-11-13T10:01:00.000Z"]);
      await expect(mark(null)).rejects.toThrow(/cpo_invalid/);
      // The server writes only through the function.
      await expect(
        pg.query("update cpo_settlement_sweeps set swept_at = now()"),
      ).rejects.toThrow(/permission denied/);
    });
  });

  it("is not readable or writable from the browser", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, OWNER_A, async () => {
        await expect(
          pg.query("select * from cpo_settlement_sweeps"),
        ).rejects.toThrow(/permission denied/);
        await expect(mark("2026-11-13T10:00:00.000Z")).rejects.toThrow(
          /permission denied/,
        );
      });
  });
});

describe("tracked sessions", () => {
  const track = (id: number, active: boolean, energy: number | null = null) =>
    pg.query(
      "select public.cpo_track_session($1, 9103, 91031, 1, '****ABCD', now(), null, $2, $3)",
      [id, energy, active],
    );
  const row = async (id: number) =>
    (
      await pg.query<{ active: boolean; energy_wh: string | null }>(
        "select active, energy_wh from cpo_active_sessions where transaction_id=$1",
        [id],
      )
    ).rows[0];

  it("records a session once, keeps the highest energy, and an ended session stays ended", async () => {
    await as("service_role", null, async () => {
      await track(5001, true, 3);
      await track(5001, true, 9);
      await track(5001, true, 4);
      expect(await row(5001)).toMatchObject({ active: true });
      expect(Number((await row(5001)).energy_wh)).toBe(9);
      await track(5001, false, 10);
      // A late report of it as running changes nothing.
      await track(5001, true, 11);
      expect(await row(5001)).toMatchObject({ active: false });
      expect(Number((await row(5001)).energy_wh)).toBe(10);
      await expect(track(0, true)).rejects.toThrow(/cpo_invalid/);
    });
  });

  it("purges sessions that ended over a day ago", async () => {
    await as("service_role", null, async () => {
      await track(5002, false);
      await pg.query(
        "update cpo_active_sessions set updated_at = now() - interval '2 days' where transaction_id=5002",
      );
      await track(5003, true);
      expect(await row(5002)).toBeUndefined();
      expect(await row(5003)).toMatchObject({ active: true });
    });
  });

  it("moves the tracker mark only up", async () => {
    await as("service_role", null, async () => {
      const mark = async () =>
        String(
          (
            await pg.query<{ last_transaction_id: string }>(
              "select last_transaction_id from cpo_active_marks where station_id=9104",
            )
          ).rows[0]?.last_transaction_id,
        );
      await pg.query("select public.cpo_advance_active_mark(9104, 700)");
      await pg.query("select public.cpo_advance_active_mark(9104, 300)");
      expect(await mark()).toBe("700");
      await expect(
        pg.query("select public.cpo_advance_active_mark(0, 1)"),
      ).rejects.toThrow(/cpo_invalid/);
    });
  });

  it("stamps scanned_at only when a scan reached the end, and keeps the mark", async () => {
    await as("service_role", null, async () => {
      const get = async () =>
        (
          await pg.query<{ last_transaction_id: string; scanned: boolean }>(
            "select last_transaction_id::text, scanned_at is not null as scanned from cpo_active_marks where station_id=9105",
          )
        ).rows[0];
      await pg.query("select public.cpo_advance_active_mark(9105, 40)");
      expect(await get()).toMatchObject({ scanned: false });
      await pg.query("select public.cpo_advance_active_mark(9105, 0, true)");
      expect(await get()).toMatchObject({
        last_transaction_id: "40",
        scanned: true,
      });
    });
  });

  it("saves a seed's search progress, keeping the narrower bounds of two searches", async () => {
    await as("service_role", null, async () => {
      const get = async () =>
        (
          await pg.query<{ lo: string; hi: string | null; mark: string }>(
            "select seed_lo::text as lo, seed_hi::text as hi, last_transaction_id::text as mark from cpo_active_marks where station_id=9106",
          )
        ).rows[0];
      await pg.query("select public.cpo_save_active_seed(9106, 2000, null)");
      expect(await get()).toEqual({ lo: "2000", hi: null, mark: "0" });
      await pg.query("select public.cpo_save_active_seed(9106, 4000, 8000)");
      // An older search's wider bounds don't undo it.
      await pg.query("select public.cpo_save_active_seed(9106, 2000, 16000)");
      expect(await get()).toMatchObject({ lo: "4000", hi: "8000" });
      await pg.query("select public.cpo_save_active_seed(9106, 6000, 8000)");
      expect(await get()).toMatchObject({ lo: "6000", hi: "8000" });
      // Sessions came in after hi was probed: search up from lo again.
      await pg.query("select public.cpo_save_active_seed(9106, 9000, null)");
      expect(await get()).toMatchObject({ lo: "9000", hi: null });
      // The mark and scanned_at are untouched by it, and the mark still moves up.
      await pg.query("select public.cpo_advance_active_mark(9106, 8500)");
      expect(await get()).toMatchObject({ mark: "8500" });
      await expect(
        pg.query("select public.cpo_save_active_seed(9106, -1, null)"),
      ).rejects.toThrow(/cpo_invalid/);
    });
  });

  it("stores what the table can't hold as unknown instead of failing", async () => {
    await as("service_role", null, async () => {
      await pg.query(
        "select public.cpo_track_session(5010, 9103, 0, 1, $1, null, null, -5, true)",
        ["x".repeat(41)],
      );
      expect(
        (
          await pg.query(
            "select connector_id, id_token, energy_wh from cpo_active_sessions where transaction_id=5010",
          )
        ).rows[0],
      ).toEqual({ connector_id: null, id_token: null, energy_wh: null });
    });
  });

  it("moves changed_at only when the energy grows or the session ends", async () => {
    await as("service_role", null, async () => {
      const changed = async () =>
        (
          await pg.query<{ changed_at: Date }>(
            "select changed_at from cpo_active_sessions where transaction_id=5011",
          )
        ).rows[0].changed_at.getTime();
      await track(5011, true, 100);
      await pg.query(
        "update cpo_active_sessions set changed_at = now() - interval '13 hours' where transaction_id=5011",
      );
      const old = await changed();
      await track(5011, true, 100);
      await track(5011, true, null);
      expect(await changed()).toBe(old);
      await track(5011, true, 101);
      expect(await changed()).toBeGreaterThan(old);
    });
  });

  it("forgets one session, and the sessions and marks of removed stations", async () => {
    await as("service_role", null, async () => {
      await track(5012, true);
      await pg.query("select public.cpo_forget_session(5012)");
      expect(await row(5012)).toBeUndefined();
      await track(5013, true);
      await pg.query(
        "select public.cpo_track_session(5014, 9106, null, null, null, null, null, null, true)",
      );
      await pg.query("select public.cpo_advance_active_mark(9106, 7)");
      await pg.query("select public.cpo_forget_removed_stations($1)", [
        [9103, 9104, 9105],
      ]);
      expect(await row(5013)).toMatchObject({ active: true });
      expect(await row(5014)).toBeUndefined();
      expect(
        (await pg.query("select 1 from cpo_active_marks where station_id=9106"))
          .rows,
      ).toEqual([]);
      await expect(
        pg.query("select public.cpo_forget_removed_stations(null)"),
      ).rejects.toThrow(/cpo_invalid/);
    });
  });

  it("is not readable or writable from the browser", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, OWNER_A, async () => {
        await expect(
          pg.query("select * from cpo_active_sessions"),
        ).rejects.toThrow(/permission denied/);
        await expect(
          pg.query("select * from cpo_active_marks"),
        ).rejects.toThrow(/permission denied/);
        await expect(track(5004, true)).rejects.toThrow(/permission denied/);
        await expect(
          pg.query("select public.cpo_advance_active_mark(9104, 1)"),
        ).rejects.toThrow(/permission denied/);
        await expect(
          pg.query("select public.cpo_forget_session(5001)"),
        ).rejects.toThrow(/permission denied/);
        await expect(
          pg.query("select public.cpo_forget_removed_stations('{}')"),
        ).rejects.toThrow(/permission denied/);
      });
  });
});

describe("card sessions", () => {
  const record = (
    id: number,
    key: string,
    o: {
      active?: boolean;
      energy?: number | null;
      started?: string;
      connector?: number | null;
    } = {},
  ) =>
    pg.query(
      "select public.cpo_record_card_session($1, 9101, $2, $3, $4::timestamptz, null, $5, $6)",
      [
        id,
        o.connector === undefined ? 1 : o.connector,
        key,
        o.started ?? new Date().toISOString(),
        o.energy === undefined ? 1000 : o.energy,
        o.active ?? false,
      ],
    );
  const row = async (id: number) =>
    (
      await pg.query<{
        active: boolean;
        energy_wh: string | null;
        token_key: string;
        connector_number: number | null;
      }>(
        "select active, energy_wh, token_key, connector_number from cpo_card_sessions where transaction_id=$1",
        [id],
      )
    ).rows[0];
  const usage = async (since = "-1 day") =>
    (
      await pg.query<{
        token_key: string;
        sessions: string;
        running: string;
        energy_wh: string;
      }>(
        `select * from public.cpo_card_usage(now() + interval '${since}', now() + interval '1 minute') order by token_key`,
      )
    ).rows.map((r) => ({
      key: r.token_key,
      sessions: Number(r.sessions),
      running: Number(r.running),
      energyWh: Number(r.energy_wh),
    }));

  it("records a session once, keeps the highest energy, and an ended session stays ended", async () => {
    await as("service_role", null, async () => {
      await record(7001, "d4e5", { active: true, energy: 3000 });
      await record(7001, "D4E5", { active: true, energy: 9000 });
      await record(7001, "D4E5", { active: true, energy: 4000 });
      expect(await row(7001)).toMatchObject({
        active: true,
        token_key: "D4E5",
      });
      expect(Number((await row(7001)).energy_wh)).toBe(9000);
      await record(7001, "D4E5", { active: false, energy: 10_000 });
      // A late report of it as running changes nothing.
      await record(7001, "D4E5", { active: true, energy: 11_000 });
      expect(await row(7001)).toMatchObject({ active: false });
      expect(Number((await row(7001)).energy_wh)).toBe(10_000);
    });
  });

  it("refuses rows it can't key, and stores values it can't hold as unknown", async () => {
    await as("service_role", null, async () => {
      for (const [id, key] of [
        [0, "D4E5"],
        [7002, ""],
        [7002, "12345"],
        // Ivora masks a token of 4 characters or fewer as a bare ****: no key.
        [7002, "AB"],
      ] as const)
        await expect(record(id, key)).rejects.toThrow(/cpo_invalid/);
      await record(7003, "AB12", { energy: -5, connector: 0 });
      expect(await row(7003)).toMatchObject({
        energy_wh: null,
        connector_number: null,
        token_key: "AB12",
      });
    });
  });

  it("puts off a running session whose re-read failed, with a growing backoff, until a read works", async () => {
    await as("service_role", null, async () => {
      await record(7004, "0004", { active: true });
      const state = async () =>
        (
          await pg.query<{ failures: number; wait: number }>(
            "select read_failures as failures, round(extract(epoch from checked_at - now()) / 60)::int as wait from cpo_card_sessions where transaction_id = 7004",
          )
        ).rows[0];
      await pg.query("select public.cpo_defer_card_session(7004)");
      expect(await state()).toEqual({ failures: 1, wait: 2 });
      await pg.query("select public.cpo_defer_card_session(7004)");
      expect(await state()).toEqual({ failures: 2, wait: 4 });
      for (let i = 0; i < 12; i++)
        await pg.query("select public.cpo_defer_card_session(7004)");
      expect(await state()).toEqual({ failures: 14, wait: 360 });
      // A read that works starts again from no failures.
      await record(7004, "0004", { active: true });
      expect(await state()).toEqual({ failures: 0, wait: 0 });
      // An ended session is left as it is.
      await record(7004, "0004", { active: false });
      await pg.query("select public.cpo_defer_card_session(7004)");
      expect(await state()).toEqual({ failures: 0, wait: 0 });
    });
  });

  it("totals sessions and energy per key in the period, without the kit's own checkouts", async () => {
    await as("service_role", null, async () => {
      await pg.query("delete from cpo_card_sessions");
      await record(7101, "0001", { energy: 12_000 });
      await record(7102, "0001", { energy: 8_000, active: true });
      await record(7103, "0001", {
        energy: 50_000,
        started: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      });
      await record(7104, "0002", { energy: 5_000 });
      await record(7105, "0002", { energy: 7_000 });
    });
    // A driver checkout's session ended in the same 4 characters: never a card's.
    await pg.query(
      "insert into cpo_checkouts(operator_id, request_id, reference, sticker_code, station_id, connector_id, tariff_id, hold_minor, currency, phase, transaction_id) values ($1, gen_random_uuid(), $2, 'ABCD2345', 9101, 91011, 9401, 2500, 'USD', 'settled', 7105)",
      [operatorA, `ck_${"e".repeat(32)}`],
    );
    await as("service_role", null, async () => {
      expect(await usage()).toEqual([
        { key: "0001", sessions: 2, running: 1, energyWh: 20_000 },
        { key: "0002", sessions: 1, running: 0, energyWh: 5_000 },
      ]);
      expect((await usage("-7 days"))[0]).toMatchObject({ sessions: 3 });
      const list = await pg.query<{ transaction_id: string }>(
        "select transaction_id from public.cpo_card_session_list('0002', now() - interval '1 day', now() + interval '1 minute', 50)",
      );
      expect(list.rows.map((r) => Number(r.transaction_id))).toEqual([7104]);
      const capped = await pg.query(
        "select * from public.cpo_card_session_list('0001', now() - interval '7 days', now() + interval '1 minute', 1)",
      );
      expect(capped.rows).toHaveLength(1);
    });
  });

  it("purges sessions that started over 400 days ago, and forgets one Ivora no longer has", async () => {
    await as("service_role", null, async () => {
      await record(7201, "0003", {
        started: new Date(Date.now() - 401 * 86_400_000).toISOString(),
      });
      await record(7202, "0003");
      expect(await row(7201)).toBeUndefined();
      await pg.query("select public.cpo_forget_card_session(7202)");
      expect(await row(7202)).toBeUndefined();
    });
  });

  it("moves the card mark only up, and stamps a scan that reached the end", async () => {
    await as("service_role", null, async () => {
      const mark = async () =>
        (
          await pg.query<{
            last_transaction_id: string;
            scanned_at: string | null;
          }>(
            "select last_transaction_id, scanned_at from cpo_card_marks where station_id=9107",
          )
        ).rows[0];
      await pg.query("select public.cpo_advance_card_mark(9107, 700)");
      await pg.query("select public.cpo_advance_card_mark(9107, 300)");
      expect(Number((await mark()).last_transaction_id)).toBe(700);
      expect((await mark()).scanned_at).toBeNull();
      await pg.query("select public.cpo_advance_card_mark(9107, 700, true)");
      expect((await mark()).scanned_at).not.toBeNull();
      await expect(
        pg.query("select public.cpo_advance_card_mark(0, 1)"),
      ).rejects.toThrow(/cpo_invalid/);
    });
  });

  it("is not readable or writable from the browser", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, OWNER_A, async () => {
        for (const q of [
          "select * from cpo_card_sessions",
          "select * from cpo_card_marks",
          "select public.cpo_record_card_session(1, 1, 1, 'ABCD', now(), null, 1, false)",
          "select public.cpo_forget_card_session(1)",
          "select public.cpo_defer_card_session(1)",
          "select public.cpo_advance_card_mark(9107, 1)",
          "select * from public.cpo_card_usage(now() - interval '1 day', now())",
          "select * from public.cpo_card_session_list('ABCD', now() - interval '1 day', now(), 5)",
        ])
          await expect(pg.query(q)).rejects.toThrow(/permission denied/);
      });
  });
});

describe("network mode: hosts", () => {
  const HOST_A1 = "10000000-0000-4000-8000-0000000000e1";
  const HOST_A2 = "10000000-0000-4000-8000-0000000000e2";
  const HOST_B1 = "10000000-0000-4000-8000-0000000000e3";
  const svc = <T>(sql: string, params: unknown[] = []) =>
    as("service_role", null, () =>
      pg.query<T & Record<string, unknown>>(sql, params),
    );
  /** Token hashes no other test uses. */
  const H = (k: string) => `9${"0".repeat(62)}${k}`;
  const fail = (p: Promise<unknown>, what: RegExp = /cpo_not_allowed/) =>
    expect(p).rejects.toThrow(what);
  let hostA: string;
  let hostB: string;
  let hostOtherOp: string;
  const SWITCHES = {
    prices: false,
    control: false,
    sessions: false,
    invite: false,
    faults: false,
  };
  /** cpo_save_host as owner A; unnamed switches stay off. */
  const saveHost = (
    id: string | null,
    name: string,
    on: Partial<typeof SWITCHES> = {},
    actor = OWNER_A,
    operator = operatorA,
  ) => {
    const s = { ...SWITCHES, ...on };
    return svc<{ id: string }>(
      "select cpo_save_host($1,$2,$3,$4,null,null,null,$5,$6,$7,$8,$9) as id",
      [
        operator,
        actor,
        id,
        name,
        s.prices,
        s.control,
        s.sessions,
        s.invite,
        s.faults,
      ],
    ).then((r) => r.rows[0].id);
  };
  const assign = (site: number, host: string | null, actor = OWNER_A) =>
    svc("select cpo_assign_site($1,$2,$3,$4)", [operatorA, actor, site, host]);
  let n = 0;
  const rid = () => `40000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const hostClaim = (
    actor: string,
    site: number | null,
    station: number,
    action = "reset",
  ) =>
    svc<{ r: { id: string } }>(
      "select cpo_claim_host_command($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as r",
      [
        operatorA,
        actor,
        site,
        rid(),
        station,
        action,
        action === "start" || action === "unlock" ? station * 10 + 1 : null,
        action === "stop" ? 1 : null,
        action === "reset" ? "soft" : null,
        [],
      ],
    ).then((r) => r.rows[0].r);
  const hostPrice = (actor: string, site: number | null, station: number) =>
    svc("select cpo_set_host_station_pricing($1,$2,$3,$4,$5,null,true,'[]')", [
      operatorA,
      actor,
      site,
      station,
      // The station's current revision (0 before its first save).
      0,
    ]);

  beforeAll(async () => {
    await pg.query(
      "insert into auth.users(id,email) values ($1,'host-a1@example.com'),($2,'host-a2@example.com'),($3,'host-b1@example.com')",
      [HOST_A1, HOST_A2, HOST_B1],
    );
    hostA = await saveHost(null, "Sample Host A");
    hostB = await saveHost(null, "Sample Host B");
    hostOtherOp = await saveHost(
      null,
      "Sample Host of B",
      {},
      OWNER_B,
      operatorB,
    );
    await assign(701, hostA);
    await assign(711, hostA);
    await assign(702, hostB);
    // 703 is the operator's own site.
    await pg.query(
      "insert into cpo_staff(operator_id,user_id,email,role,host_id) values ($1,$2,'host-a1@example.com','host',$3),($1,$4,'host-b1@example.com','host',$5)",
      [operatorA, HOST_A1, hostA, HOST_B1, hostB],
    );
  });

  it("keeps every switch off for a new host, and only owners and managers manage hosts", async () => {
    const { rows } = await pg.query<Record<string, boolean>>(
      "select can_edit_prices, can_control, can_sessions, can_invite, fault_emails from cpo_hosts where id=$1",
      [hostA],
    );
    expect(Object.values(rows[0])).toEqual([false, false, false, false, false]);
    await fail(saveHost(null, "Nope", {}, TECH_A));
    await fail(saveHost(null, "Nope", {}, HOST_A1));
    await fail(saveHost(hostA, "Renamed", { prices: true }, HOST_A1));
    await fail(assign(703, hostA, TECH_A));
    await fail(assign(703, hostA, HOST_A1));
    // Another operator's host can't be given this operator's sites.
    await fail(assign(703, hostOtherOp), /cpo_host_not_found/);
  });

  it("ties a host user to exactly one host of the same operator", async () => {
    await expect(
      pg.query(
        "insert into cpo_staff(operator_id,user_id,email,role) values ($1,$2,'host-a2@example.com','host')",
        [operatorA, HOST_A2],
      ),
    ).rejects.toThrow(/cpo_staff_host_link/);
    await expect(
      pg.query(
        "insert into cpo_staff(operator_id,user_id,email,role,host_id) values ($1,$2,'host-a2@example.com','viewer',$3)",
        [operatorA, HOST_A2, hostA],
      ),
    ).rejects.toThrow(/cpo_staff_host_link/);
    await expect(
      pg.query(
        "insert into cpo_staff(operator_id,user_id,email,role,host_id) values ($1,$2,'host-a2@example.com','host',$3)",
        [operatorA, HOST_A2, hostOtherOp],
      ),
    ).rejects.toThrow(/cpo_staff_host_fk/);
    // The old invite function can't make a host invite (no host).
    await fail(
      svc(
        `select cpo_create_invite($1,'x@example.com','host','${H("c")}',null,now()+interval '1 day')`,
        [operatorA],
      ),
      /cpo_invites_host_link/,
    );
  });

  it("lets a host user read only their own host, its sites and its users (RLS)", async () => {
    await as("authenticated", HOST_A1, async () => {
      const hosts = await pg.query<{ id: string }>("select id from cpo_hosts");
      expect(hosts.rows.map((r) => r.id)).toEqual([hostA]);
      const sites = await pg.query<{ location_id: string }>(
        "select location_id from cpo_host_sites order by location_id",
      );
      expect(sites.rows.map((r) => Number(r.location_id))).toEqual([701, 711]);
      const staff = await pg.query<{ email: string }>(
        "select email from cpo_staff order by email",
      );
      expect(staff.rows.map((r) => r.email)).toEqual(["host-a1@example.com"]);
    });
    // Operator staff see every host, site and user of their operator.
    await as("authenticated", TECH_A, async () => {
      const hosts = await pg.query("select id from cpo_hosts");
      expect(hosts.rows).toHaveLength(2);
      const sites = await pg.query("select location_id from cpo_host_sites");
      expect(sites.rows).toHaveLength(3);
      const staff = await pg.query<{ role: string }>(
        "select role from cpo_staff where role='host'",
      );
      expect(staff.rows).toHaveLength(2);
    });
    // Another operator and outsiders see none of them.
    for (const user of [OWNER_B, OUTSIDER])
      await as("authenticated", user, async () => {
        const hosts = await pg.query<{ id: string }>(
          "select id from cpo_hosts",
        );
        expect(hosts.rows.map((r) => r.id)).not.toContain(hostA);
        const sites = await pg.query(
          "select 1 from cpo_host_sites where operator_id=$1",
          [operatorA],
        );
        expect(sites.rows).toEqual([]);
      });
  });

  it("is not writable from the browser, and anon reads nothing", async () => {
    for (const user of [OWNER_A, HOST_A1])
      await as("authenticated", user, async () => {
        for (const q of [
          `update cpo_hosts set can_edit_prices=true where id='${hostA}'`,
          `insert into cpo_hosts(operator_id,name) values ('${operatorA}','X')`,
          `insert into cpo_host_sites(operator_id,location_id,host_id) values ('${operatorA}',703,'${hostA}')`,
          `delete from cpo_host_sites where host_id='${hostA}'`,
          `update cpo_staff set host_id='${hostB}' where user_id='${HOST_A1}'`,
          "select created_by from cpo_hosts",
        ])
          await expect(pg.query(q)).rejects.toThrow(/permission denied/);
      });
    await as("anon", null, async () => {
      await expect(pg.query("select id from cpo_hosts")).rejects.toThrow(
        /permission denied/,
      );
      await expect(
        pg.query("select location_id from cpo_host_sites"),
      ).rejects.toThrow(/permission denied/);
    });
  });

  it("does not let browser roles run the host functions", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, HOST_A1, async () => {
        for (const q of [
          `select cpo_save_host('${operatorA}','${HOST_A1}',null,'X',null,null,null,true,true,true,true,true)`,
          `select * from cpo_archive_host('${operatorA}','${HOST_A1}','${hostA}')`,
          `select cpo_assign_site('${operatorA}','${HOST_A1}',703,'${hostA}')`,
          `select cpo_create_host_invite('${operatorA}','${HOST_A1}','${hostA}','x@example.com','${H("d")}',now())`,
          `select cpo_claim_host_command('${operatorA}','${HOST_A1}',701,'${HOST_A1}',7010,'reset',null,null,'soft','{}')`,
          `select cpo_set_host_station_pricing('${operatorA}','${HOST_A1}',701,7010,0,null,true,'[]')`,
          `select cpo_lock_host_actor('${operatorA}','${HOST_A1}','control',701)`,
          `select cpo_lock_host_admin('${operatorA}','${OWNER_A}')`,
          `select cpo_put_live_command('${operatorA}','${HOST_A1}','${HOST_A1}',7010,'reset',null,null,'soft','{}')`,
          `select cpo_put_station_pricing('${operatorA}','${HOST_A1}',7010,0,null,true,'[]')`,
          `select * from cpo_report_checkouts_at('${operatorA}','{7010}',now()-interval '1 day',now(),null,'all',50,0,null,null)`,
          `select cpo_report_totals_at('${operatorA}','{7010}',now()-interval '1 day',now(),null,'all')`,
          `select * from cpo_host_fault_recipients('${operatorA}',701)`,
        ])
          await expect(pg.query(q)).rejects.toThrow(/permission denied/);
      });
  });

  it("refuses every host write with every switch off", async () => {
    for (const action of ["reset", "unlock", "start", "stop"])
      await fail(hostClaim(HOST_A1, 701, 7010, action));
    await fail(hostPrice(HOST_A1, 701, 7010));
    await fail(
      svc(
        `select cpo_create_host_invite($1,$2,$3,'x@example.com','${H("e")}',now()+interval '1 day')`,
        [operatorA, HOST_A1, hostA],
      ),
    );
    const { rows } = await pg.query(
      "select 1 from cpo_live_commands where requested_by=$1",
      [HOST_A1],
    );
    expect(rows).toEqual([]);
  });

  it("allows a switched-on command only on the host's own sites, and only that switch's actions", async () => {
    await saveHost(hostA, "Sample Host A", { control: true });
    const c = await hostClaim(HOST_A1, 701, 7010, "reset");
    expect(c.id).toBeTruthy();
    await hostClaim(HOST_A1, 711, 7110, "unlock");
    // Start and stop need the other switch.
    await fail(hostClaim(HOST_A1, 701, 7011, "start"));
    // Another host's site, the operator's own, no site: refused.
    await fail(hostClaim(HOST_A1, 702, 7020));
    await fail(hostClaim(HOST_A1, 703, 7030));
    await fail(hostClaim(HOST_A1, null, 7040));
    // Not through the staff claim either, and staff can't use the host claim.
    await fail(
      svc(
        "select cpo_claim_live_command($1,$2,$3,7012,'reset',null,null,'soft','{}')",
        [operatorA, HOST_A1, rid()],
      ),
    );
    await fail(hostClaim(TECH_A, 701, 7013));
    // Host B (all off) can't act on host A's site either.
    await fail(hostClaim(HOST_B1, 701, 7014));
    // Switched off again: refused at once.
    await saveHost(hostA, "Sample Host A");
    await fail(hostClaim(HOST_A1, 701, 7015));
  });

  it("sets prices only with the switch, on the host's own sites", async () => {
    await saveHost(hostA, "Sample Host A", { prices: true });
    await hostPrice(HOST_A1, 701, 7016);
    const { rows } = await pg.query<{ private: boolean; updated_by: string }>(
      "select private, updated_by from cpo_station_pricing where station_id=7016",
    );
    expect(rows).toEqual([{ private: true, updated_by: HOST_A1 }]);
    await fail(hostPrice(HOST_A1, 702, 7017));
    await fail(hostPrice(HOST_A1, null, 7018));
    await fail(
      svc("select cpo_set_station_pricing($1,$2,7019,0,null,true,'[]')", [
        operatorA,
        HOST_A1,
      ]),
    );
    // Owners and managers keep the staff save.
    await svc("select cpo_set_station_pricing($1,$2,7019,0,null,true,'[]')", [
      operatorA,
      OWNER_A,
    ]);
    await saveHost(hostA, "Sample Host A");
    await fail(hostPrice(HOST_A1, 701, 7020));
  });

  it("invites host users for their own host only; the invite carries the host into the team", async () => {
    await saveHost(hostA, "Sample Host A", { invite: true });
    const invite = (actor: string, host: string, email: string, h: string) =>
      svc<{ id: string }>(
        `select cpo_create_host_invite($1,$2,$3,$4,'${H(h)}',now()+interval '1 day') as id`,
        [operatorA, actor, host, email],
      );
    await fail(invite(HOST_A1, hostB, "b-colleague@example.com", "1"));
    await fail(invite(TECH_A, hostA, "t@example.com", "2"));
    await invite(HOST_A1, hostA, "host-a2@example.com", "3");
    await invite(OWNER_A, hostB, "b-new@example.com", "4");
    const { rows } = await pg.query<{
      email: string;
      role: string;
      host_id: string;
    }>(
      "select email, role, host_id from cpo_invites where email in ('host-a2@example.com','b-new@example.com') order by email",
    );
    expect(rows).toEqual([
      { email: "b-new@example.com", role: "host", host_id: hostB },
      { email: "host-a2@example.com", role: "host", host_id: hostA },
    ]);
    await svc(
      `select cpo_accept_invite('${H("3")}',$1,'host-a2@example.com')`,
      [HOST_A2],
    );
    const staff = await pg.query<{ role: string; host_id: string }>(
      "select role, host_id from cpo_staff where user_id=$1",
      [HOST_A2],
    );
    expect(staff.rows).toEqual([{ role: "host", host_id: hostA }]);
    // Switching invites off revokes what its users sent and is still pending.
    await invite(HOST_A1, hostA, "late@example.com", "5");
    await saveHost(hostA, "Sample Host A");
    const late = await pg.query<{ revoked_at: string | null }>(
      "select revoked_at from cpo_invites where email='late@example.com'",
    );
    expect(late.rows[0].revoked_at).not.toBeNull();
  });

  it("gives a host user one generic refusal for anyone outside their host, and leaves them untouched", async () => {
    /** Two-digit token hashes no other test uses. */
    const H2 = (k: string) => `9${"1".repeat(61)}${k}`;
    await saveHost(hostA, "Sample Host A", { invite: true });
    const invite = (actor: string, host: string, email: string, h: string) =>
      svc<{ id: string }>(
        `select cpo_create_host_invite($1,$2,$3,$4,'${H2(h)}',now()+interval '1 day') as id`,
        [operatorA, actor, host, email],
      );
    // An owner's pending staff invite and host B's pending invite.
    await svc(
      `select cpo_create_invite($1,'pending-staff@example.com','viewer','${H2("a1")}',$2,now()+interval '1 day')`,
      [operatorA, OWNER_A],
    );
    await invite(OWNER_A, hostB, "pending-b@example.com", "a2");
    const pending = () =>
      pg
        .query<{ email: string; host_id: string | null }>(
          "select email, host_id from cpo_invites where operator_id=$1 and accepted_at is null and revoked_at is null and email in ('pending-staff@example.com','pending-b@example.com') order by email",
          [operatorA],
        )
        .then((r) => r.rows);
    const team = () =>
      pg
        .query<{ email: string; role: string; host_id: string | null }>(
          "select email, role, host_id from cpo_staff where operator_id=$1 order by email",
          [operatorA],
        )
        .then((r) => r.rows);
    const pendingBefore = await pending();
    expect(pendingBefore).toEqual([
      { email: "pending-b@example.com", host_id: hostB },
      { email: "pending-staff@example.com", host_id: null },
    ]);
    const teamBefore = await team();
    const errors: string[] = [];
    for (const [i, email] of [
      "pending-staff@example.com", // owner's pending invite
      "pending-b@example.com", // host B's pending invite
      "tech-a@example.com", // operator member
      "owner-a@example.com", // operator member (owner)
      "host-b1@example.com", // host B member
    ].entries())
      errors.push(
        await invite(HOST_A1, hostA, email, `b${i}`).then(
          () => "invited",
          (e: Error) => e.message,
        ),
      );
    // The same words every time: nothing shows which case it was.
    expect(new Set(errors)).toEqual(new Set(["cpo_invite_refused"]));
    expect(await pending()).toEqual(pendingBefore);
    expect(await team()).toEqual(teamBefore);
    const made = await pg.query(
      "select 1 from cpo_invites where invited_by=$1 and email in ('pending-staff@example.com','pending-b@example.com','tech-a@example.com','owner-a@example.com','host-b1@example.com')",
      [HOST_A1],
    );
    expect(made.rows).toEqual([]);
    // Their own host's pending invite is still theirs to replace.
    const first = await invite(HOST_A1, hostA, "own@example.com", "c1");
    const second = await invite(HOST_A1, hostA, "own@example.com", "c2");
    const own = await pg.query<{ id: string; revoked: boolean }>(
      "select id, revoked_at is not null as revoked from cpo_invites where email='own@example.com'",
    );
    expect(own.rows).toEqual(
      expect.arrayContaining([
        { id: first.rows[0].id, revoked: true },
        { id: second.rows[0].id, revoked: false },
      ]),
    );
    // Operator staff are unchanged: an owner's host invite still replaces any pending one.
    await invite(OWNER_A, hostA, "pending-b@example.com", "c3");
    const moved = await pg.query<{ host_id: string }>(
      "select host_id from cpo_invites where email='pending-b@example.com' and accepted_at is null and revoked_at is null",
    );
    expect(moved.rows).toEqual([{ host_id: hostA }]);
    // Clean up for the tests below.
    await pg.query(
      "update cpo_invites set revoked_at=now() where email in ('pending-staff@example.com','pending-b@example.com','own@example.com') and revoked_at is null",
    );
    await saveHost(hostA, "Sample Host A");
  });

  it("limits report figures to the given chargers", async () => {
    for (const [station, minor] of [
      [7010, 1000],
      [7020, 2000],
      [7030, 2400],
    ])
      await pg.query(
        `insert into cpo_checkouts(operator_id,request_id,kind,sticker_code,station_id,connector_id,tariff_id,hold_minor,currency,phase,created_at,captured_minor,final_minor)
         values ($1,$2,'paid','ABCD2345',$3,$4,9401,2500,'USD','settled','2025-10-10T12:00:00Z',$5,$5)`,
        [operatorA, rid(), station, station * 10 + 1, minor],
      );
    const totals = (ids: number[]) =>
      svc<{
        t: { checkouts: number; currencies: { captured_minor: number }[] };
      }>(
        "select cpo_report_totals_at($1,$2,'2025-10-01','2025-11-01',null,'all') as t",
        [operatorA, ids],
      ).then((r) => r.rows[0].t);
    expect(await totals([7010])).toMatchObject({
      checkouts: 1,
      currencies: [{ captured_minor: 1000 }],
    });
    expect((await totals([])).checkouts).toBe(0);
    const list = await svc<{ station_id: string }>(
      "select station_id from cpo_report_checkouts_at($1,$2,'2025-10-01','2025-11-01',null,'all',50,0,null,null)",
      [operatorA, [7010, 7020]],
    );
    expect(list.rows.map((r) => Number(r.station_id)).sort()).toEqual([
      7010, 7020,
    ]);
    // A station filter outside the given chargers finds nothing.
    const outside = await svc(
      "select * from cpo_report_checkouts_at($1,$2,'2025-10-01','2025-11-01',7030,'all',50,0,null,null)",
      [operatorA, [7010]],
    );
    expect(outside.rows).toEqual([]);
  });

  it("emails fault news only to users of a site's host with fault emails on", async () => {
    const recipients = (site: number, operator = operatorA) =>
      svc<{ email: string }>(
        "select email from cpo_host_fault_recipients($1,$2)",
        [operator, site],
      ).then((r) => r.rows.map((x) => x.email));
    expect(await recipients(701)).toEqual([]);
    await saveHost(hostA, "Sample Host A", { faults: true });
    expect(await recipients(701)).toEqual([
      "host-a1@example.com",
      "host-a2@example.com",
    ]);
    expect(await recipients(702)).toEqual([]);
    expect(await recipients(703)).toEqual([]);
  });

  it("lists fault recipients only for the asked operator, even when a location ID repeats", async () => {
    // Another operator's host at a site with the same location ID, fault emails on.
    await pg.query("update cpo_hosts set fault_emails=true where id=$1", [
      hostOtherOp,
    ]);
    await pg.query(
      "insert into cpo_host_sites(operator_id,location_id,host_id) values ($1,701,$2)",
      [operatorB, hostOtherOp],
    );
    await pg.query(
      "insert into auth.users(id,email) values ('10000000-0000-4000-8000-0000000000b1','other-op@example.com')",
    );
    await pg.query(
      "insert into cpo_staff(operator_id,user_id,email,role,host_id) values ($1,'10000000-0000-4000-8000-0000000000b1','other-op@example.com','host',$2)",
      [operatorB, hostOtherOp],
    );
    const recipients = (operator: string) =>
      svc<{ email: string }>(
        "select email from cpo_host_fault_recipients($1,701)",
        [operator],
      ).then((r) => r.rows.map((x) => x.email));
    expect(await recipients(operatorB)).toEqual(["other-op@example.com"]);
    expect(await recipients(operatorA)).not.toContain("other-op@example.com");
    await pg.query("delete from cpo_staff where email='other-op@example.com'");
    await pg.query("delete from cpo_host_sites where operator_id=$1", [
      operatorB,
    ]);
  });

  it("trims a host invite's email as well as lowercasing it", async () => {
    await svc(
      `select cpo_create_host_invite($1,$2,$3,'  Padded@Example.com ','${H("7")}',now()+interval '1 day')`,
      [operatorA, OWNER_A, hostA],
    );
    const { rows } = await pg.query<{ email: string }>(
      "select email from cpo_invites where token_hash=$1",
      [H("7")],
    );
    expect(rows).toEqual([{ email: "padded@example.com" }]);
    // A second invite with different padding replaces it rather than duplicating.
    await svc(
      `select cpo_create_host_invite($1,$2,$3,'PADDED@example.com ','${H("8")}',now()+interval '1 day')`,
      [operatorA, OWNER_A, hostA],
    );
    const live = await pg.query(
      "select 1 from cpo_invites where email='padded@example.com' and revoked_at is null",
    );
    expect(live.rows).toHaveLength(1);
  });

  it("starts a host user's report history at the site's assignment, per charger", async () => {
    const rows: [number, string][] = [
      [7010, "2025-09-05T12:00:00Z"],
      [7010, "2025-09-20T12:00:00Z"],
      [7020, "2025-09-05T12:00:00Z"],
    ];
    for (const [station, at] of rows)
      await pg.query(
        `insert into cpo_checkouts(operator_id,request_id,kind,sticker_code,station_id,connector_id,tariff_id,hold_minor,currency,phase,created_at,captured_minor,final_minor)
         values ($1,$2,'paid','ABCD2345',$3,$4,9401,2500,'USD','settled',$5,500,500)`,
        [operatorA, rid(), station, station * 10 + 1, at],
      );
    const since = ["2025-09-10T00:00:00Z", null];
    const list = await svc<{ station_id: string; created_at: Date }>(
      "select station_id, created_at from cpo_report_checkouts_at($1,$2,'2025-09-01','2025-10-01',null,'all',50,0,null,null,$3) order by created_at",
      [operatorA, [7010, 7020], since],
    );
    // 7010 starts at Sep 10 (the Sep 5 one is hidden); 7020's start is NULL, which
    // shows none of it (it meant "no limit" before migration 202612220001).
    expect(list.rows.map((r) => Number(r.station_id))).toEqual([7010]);
    const totals = await svc<{ t: { checkouts: number } }>(
      "select cpo_report_totals_at($1,$2,'2025-09-01','2025-10-01',null,'all',$3) as t",
      [operatorA, [7010, 7020], since],
    );
    expect(totals.rows[0].t.checkouts).toBe(1);
    // "infinity" (what the app sends for a charger with no start) matches nothing.
    const none = await svc<{ t: { checkouts: number } }>(
      "select cpo_report_totals_at($1,$2,'2025-09-01','2025-10-01',null,'all',$3) as t",
      [operatorA, [7010, 7020], ["2025-09-10T00:00:00Z", "infinity"]],
    );
    expect(none.rows[0].t.checkouts).toBe(1);
    // Without the argument nothing is limited.
    const all = await svc<{ t: { checkouts: number } }>(
      "select cpo_report_totals_at($1,$2,'2025-09-01','2025-10-01',null,'all') as t",
      [operatorA, [7010, 7020]],
    );
    expect(all.rows[0].t.checkouts).toBe(3);
  });

  it("refuses report start times that are not parallel to the chargers", async () => {
    const range = "'2025-09-01','2025-10-01',null,'all'";
    for (const since of [
      ["2025-09-10T00:00:00Z"],
      ["2025-09-10T00:00:00Z", null, null],
      [],
    ]) {
      await fail(
        svc(
          `select * from cpo_report_checkouts_at($1,$2,${range},50,0,null,null,$3)`,
          [operatorA, [7010, 7020], since],
        ),
        /cpo_invalid_station_since/,
      );
      await fail(
        svc(`select cpo_report_totals_at($1,$2,${range},$3)`, [
          operatorA,
          [7010, 7020],
          since,
        ]),
        /cpo_invalid_station_since/,
      );
    }
    // No chargers and no start times is a valid, empty report.
    const empty = await svc<{ t: { checkouts: number } }>(
      `select cpo_report_totals_at($1,'{}',${range},'{}') as t`,
      [operatorA],
    );
    expect(empty.rows[0].t.checkouts).toBe(0);
  });

  it("keeps a site's assignment time when the same host is saved again", async () => {
    const at = () =>
      pg
        .query<{ assigned_at: Date; assigned_by: string }>(
          "select assigned_at, assigned_by from cpo_host_sites where operator_id=$1 and location_id=798",
          [operatorA],
        )
        .then((r) => r.rows[0]);
    await assign(798, hostA);
    await pg.query(
      "update cpo_host_sites set assigned_at='2025-01-02T03:04:05Z' where operator_id=$1 and location_id=798",
      [operatorA],
    );
    const first = await at();
    // Saved again with the same host: the assignment time stays.
    await assign(798, hostA);
    expect(await at()).toEqual(first);
    // A different host starts a new assignment.
    await assign(798, hostB);
    const moved = await at();
    expect(moved.assigned_at.getTime()).toBeGreaterThan(
      first.assigned_at.getTime(),
    );
    await assign(798, null);
  });

  it("ends a removed host user's access at once", async () => {
    await svc("select cpo_remove_staff($1,$2,'owner',$3,'host')", [
      operatorA,
      OWNER_A,
      HOST_A2,
    ]);
    await as("authenticated", HOST_A2, async () => {
      expect((await pg.query("select 1 from cpo_hosts")).rows).toEqual([]);
      expect((await pg.query("select 1 from cpo_staff")).rows).toEqual([]);
    });
  });

  it("ends a host's access at once when it is archived, and gives its sites back", async () => {
    await saveHost(hostB, "Sample Host B", { control: true });
    await hostClaim(HOST_B1, 702, 7021);
    const removed = await svc<{ id: string }>(
      "select id from cpo_archive_host($1,$2,$3) as id",
      [operatorA, OWNER_A, hostB],
    );
    expect(removed.rows.map((r) => r.id)).toEqual([HOST_B1]);
    expect(
      (await pg.query("select 1 from cpo_host_sites where host_id=$1", [hostB]))
        .rows,
    ).toEqual([]);
    expect(
      (
        await pg.query(
          "select 1 from cpo_invites where host_id=$1 and revoked_at is null and accepted_at is null",
          [hostB],
        )
      ).rows,
    ).toEqual([]);
    await fail(hostClaim(HOST_B1, 702, 7022));
    await as("authenticated", HOST_B1, async () => {
      expect((await pg.query("select 1 from cpo_hosts")).rows).toEqual([]);
      expect((await pg.query("select 1 from cpo_operators")).rows).toEqual([]);
    });
    // An archived host can't be changed, given sites or invited to.
    await fail(saveHost(hostB, "Back"), /cpo_host_not_found/);
    await fail(assign(702, hostB), /cpo_host_not_found/);
    await fail(
      svc(
        `select cpo_create_host_invite($1,$2,$3,'again@example.com','${H("6")}',now()+interval '1 day')`,
        [operatorA, OWNER_A, hostB],
      ),
      /cpo_host_not_found/,
    );
    await fail(
      svc("select * from cpo_archive_host($1,$2,$3)", [
        operatorA,
        OWNER_A,
        hostB,
      ]),
      /cpo_host_not_found/,
    );
  });

  it("treats a host user of an archived host as on no team, even if their row is still there", async () => {
    await pg.query("update cpo_hosts set archived_at=now() where id=$1", [
      hostA,
    ]);
    try {
      await as("authenticated", HOST_A1, async () => {
        expect((await pg.query("select 1 from cpo_operators")).rows).toEqual(
          [],
        );
        expect((await pg.query("select 1 from cpo_host_sites")).rows).toEqual(
          [],
        );
      });
      await fail(hostPrice(HOST_A1, 701, 7023));
    } finally {
      await pg.query("update cpo_hosts set archived_at=null where id=$1", [
        hostA,
      ]);
    }
  });

  it("can run the hosts migration again without errors or lost data", async () => {
    const count = () =>
      pg
        .query<{ n: number }>(
          "select (select count(*) from cpo_hosts)::int + (select count(*) from cpo_host_sites)::int + (select count(*) from cpo_staff where host_id is not null)::int as n",
        )
        .then((r) => r.rows[0].n);
    const before = await count();
    await pg.exec(readFileSync(`${MIGRATIONS}/202611160001_hosts.sql`, "utf8"));
    expect(await count()).toBe(before);
    // The policies are back in place.
    await as("authenticated", HOST_A1, async () => {
      const hosts = await pg.query<{ id: string }>("select id from cpo_hosts");
      expect(hosts.rows.map((r) => r.id)).toEqual([hostA]);
    });
  });
});

describe("network mode: host fees, payout accounts and checkout snapshots", () => {
  const HOST_USER = "10000000-0000-4000-8000-0000000000f1";
  const svc = <T>(sql: string, params: unknown[] = []) =>
    as("service_role", null, () =>
      pg.query<T & Record<string, unknown>>(sql, params),
    );
  const NEW = [
    "cpo_host_fee_plans",
    "cpo_host_payout_accounts",
    "cpo_checkout_hosts",
  ];
  let host: string;
  let other: string;
  let r = 900;
  const nextReq = () =>
    `21000000-0000-4000-8000-${String(++r).padStart(12, "0")}`;
  const claim = (connector: number) =>
    svc<{ r: { id: string } }>(
      "select cpo_claim_checkout($1,$2,'paid','ABCD2345',9101,$3,9401,2500,'USD') as r",
      [operatorA, nextReq(), connector],
    ).then((x) => x.rows[0].r.id);
  const setFee = (
    actor: string,
    hostId: string,
    mode = "percent",
    bps = 1000,
    kwh = 0,
    monthly = 0,
  ) =>
    svc<{ p: { id: string; effective_from: string } }>(
      "select to_jsonb(cpo_set_host_fee_plan($1,$2,$3,$4,$5,$6,$7,'USD')) as p",
      [operatorA, actor, hostId, mode, bps, kwh, monthly],
    ).then((x) => x.rows[0].p);
  const snapshot = (checkout: string, site: number, operator = operatorA) =>
    svc<{
      host_id: string;
      payout_account_id: string | null;
      fee_plan_id: string | null;
    }>("select * from cpo_snapshot_checkout_host($1,$2,$3)", [
      operator,
      checkout,
      site,
    ]).then((x) => x.rows);

  beforeAll(async () => {
    host = (
      await svc<{ id: string }>(
        "select cpo_save_host($1,$2,null,'Fee Host',null,null,null,false,false,false,false,false) as id",
        [operatorA, OWNER_A],
      )
    ).rows[0].id;
    other = (
      await svc<{ id: string }>(
        "select cpo_save_host($1,$2,null,'Other Fee Host',null,null,null,false,false,false,false,false) as id",
        [operatorA, OWNER_A],
      )
    ).rows[0].id;
    await svc("select cpo_assign_site($1,$2,801,$3)", [
      operatorA,
      OWNER_A,
      host,
    ]);
    await pg.query(
      "insert into auth.users(id,email) values ($1,'fee-host@example.com')",
      [HOST_USER],
    );
    await pg.query(
      "insert into cpo_staff(operator_id,user_id,email,role,host_id) values ($1,$2,'fee-host@example.com','host',$3)",
      [operatorA, HOST_USER, host],
    );
  });

  it("keeps the new tables closed to the browser roles", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await as(role, role === "anon" ? null : OWNER_A, async () => {
        for (const t of NEW)
          await expect(pg.query(`select * from ${t}`)).rejects.toThrow(
            /permission denied/,
          );
      });
    for (const f of [
      "cpo_set_host_fee_plan(null,null,null,null,null,null,null,null)",
      "cpo_snapshot_checkout_host(null,null,null)",
      "cpo_host_statement(null,null,null,null,null)",
      "cpo_site_payout(null,null)",
    ])
      await as("authenticated", OWNER_A, () =>
        expect(pg.query(`select ${f}`)).rejects.toThrow(/permission denied/),
      );
  });

  it("only owners and managers set a fee, for an active host of their operator", async () => {
    await expect(setFee(TECH_A, host)).rejects.toThrow(/cpo_not_allowed/);
    await expect(setFee(HOST_USER, host)).rejects.toThrow(/cpo_not_allowed/);
    await expect(
      setFee(OWNER_A, "10000000-0000-4000-8000-0000000000ff"),
    ).rejects.toThrow(/cpo_host_not_found/);
    // Out-of-range terms are refused by the table itself.
    await expect(setFee(OWNER_A, host, "percent", 10_001)).rejects.toThrow();
    await expect(setFee(OWNER_A, host, "flat")).rejects.toThrow();
  });

  it("makes each change a new version, strictly after the last one", async () => {
    const a = await setFee(OWNER_A, host, "percent", 1000);
    const b = await setFee(OWNER_A, host, "per_kwh", 0, 5, 1500);
    expect(Date.parse(b.effective_from)).toBeGreaterThan(
      Date.parse(a.effective_from),
    );
    const { rows } = await pg.query<{ n: number }>(
      "select count(*)::int as n from cpo_host_fee_plans where host_id=$1",
      [host],
    );
    expect(rows[0].n).toBe(2);
  });

  it("records the host, payout account and fee at the start, once", async () => {
    await pg.query(
      "insert into cpo_host_payout_accounts(operator_id,host_id,stripe_account_id,status) values ($1,$2,'acct_sampleHostA','ready')",
      [operatorA, host],
    );
    const latest = (
      await pg.query<{ id: string }>(
        "select id from cpo_host_fee_plans where host_id=$1 order by effective_from desc limit 1",
        [host],
      )
    ).rows[0].id;
    const id = await claim(80101);
    const [first] = await snapshot(id, 801);
    expect(first).toMatchObject({
      host_id: host,
      payout_account_id: "acct_sampleHostA",
      fee_plan_id: latest,
    });
    // Later changes (site moved, new account, new fee) never change the record.
    await svc("select cpo_assign_site($1,$2,801,$3)", [
      operatorA,
      OWNER_A,
      other,
    ]);
    await pg.query(
      "update cpo_host_payout_accounts set stripe_account_id='acct_sampleOther' where host_id=$1",
      [host],
    );
    await setFee(OWNER_A, host, "percent", 2000);
    expect(await snapshot(id, 801)).toEqual([first]);
    await svc("select cpo_assign_site($1,$2,801,$3)", [
      operatorA,
      OWNER_A,
      host,
    ]);
  });

  it("tells the anonymous driver's checkout a site's host and payout status (service role)", async () => {
    const read = (site: number, operator = operatorA) =>
      svc<{ host_id: string; status: string }>(
        "select * from cpo_site_payout($1,$2)",
        [operator, site],
      ).then((x) => x.rows);
    expect(await read(801)).toEqual([{ host_id: host, status: "ready" }]);
    // A host with no payout account row reads as not connected.
    await svc("select cpo_assign_site($1,$2,802,$3)", [
      operatorA,
      OWNER_A,
      other,
    ]);
    expect(await read(802)).toEqual([{ host_id: other, status: "none" }]);
    // No host, or another operator's view of the same site: no row.
    expect(await read(899)).toEqual([]);
    expect(await read(801, operatorB)).toEqual([]);
    // The anon role (a driver's browser) can't call it at all.
    await as("anon", null, () =>
      expect(
        pg.query("select * from cpo_site_payout(null,null)"),
      ).rejects.toThrow(/permission denied/),
    );
  });

  it("records nothing at a site with no host, or for another operator's checkout", async () => {
    const id = await claim(80102);
    expect(await snapshot(id, 899)).toEqual([]);
    await expect(snapshot(id, 801, operatorB)).rejects.toThrow(/cpo_not_found/);
  });

  it("reads a host's statement by the host recorded at the start", async () => {
    const id = await claim(80103);
    await snapshot(id, 801);
    // The site then moves to another host: the session stays on the first host's.
    await svc("select cpo_assign_site($1,$2,801,$3)", [
      operatorA,
      OWNER_A,
      other,
    ]);
    const read = (h: string) =>
      svc<{ checkout: { id: string }; mode: string | null }>(
        "select * from cpo_host_statement($1,$2,now() - interval '1 day',now() + interval '1 day',100)",
        [operatorA, h],
      ).then((x) => x.rows);
    const rows = await read(host);
    expect(rows.map((x) => x.checkout.id)).toContain(id);
    expect(rows.every((x) => x.mode !== null)).toBe(true);
    expect((await read(other)).map((x) => x.checkout.id)).not.toContain(id);
    const fees = await svc<{ checkout_id: string; host_id: string }>(
      "select * from cpo_checkout_host_fees($1,$2)",
      [operatorA, [id]],
    );
    expect(fees.rows).toEqual([
      expect.objectContaining({ checkout_id: id, host_id: host }),
    ]);
    // Another operator reads none of it.
    expect(
      (
        await svc("select * from cpo_checkout_host_fees($1,$2)", [
          operatorB,
          [id],
        ])
      ).rows,
    ).toEqual([]);
  });
});

describe("module switches", () => {
  const MANAGER_A = "10000000-0000-4000-8000-0000000fa001";
  const svc = <T>(sql: string, params: unknown[] = []) =>
    as("service_role", null, () =>
      pg.query<T & Record<string, unknown>>(sql, params),
    );
  const set = (
    actor: string,
    operator: string,
    module: string,
    enabled: boolean | null,
    rev: number,
  ) =>
    svc<{ rev: number }>("select cpo_set_module($1,$2,$3,$4,$5) as rev", [
      actor,
      operator,
      module,
      enabled,
      rev,
    ]).then((r) => r.rows[0].rev);
  const row = async (operator: string, module: string) =>
    (
      await pg.query<{ enabled: boolean; rev: number; source: string }>(
        "select enabled, rev, source from cpo_operator_modules where operator_id=$1 and module=$2",
        [operator, module],
      )
    ).rows[0];

  it("is closed to the browser roles: no table or function access", async () => {
    await as("authenticated", OWNER_A, async () => {
      await expect(
        pg.query("select * from cpo_operator_modules"),
      ).rejects.toThrow(/permission denied/);
      await expect(
        pg.query(
          "insert into cpo_operator_modules(operator_id,module,enabled) values ($1,'fleet',true)",
          [operatorA],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        pg.query("select cpo_set_module($1,$2,'fleet',true,0)", [
          OWNER_A,
          operatorA,
        ]),
      ).rejects.toThrow(/permission denied/);
    });
    await as("anon", null, async () => {
      await expect(
        pg.query("select cpo_set_module($1,$2,'fleet',true,0)", [
          OWNER_A,
          operatorA,
        ]),
      ).rejects.toThrow(/permission denied/);
    });
    const { rows } = await pg.query<{ role: string; ok: boolean }>(
      `select r.role, has_function_privilege(r.role, 'public.cpo_set_module(uuid,uuid,text,boolean,integer)', 'execute') as ok
         from (values ('anon'),('authenticated'),('service_role')) r(role)`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.role, r.ok]))).toEqual({
      anon: false,
      authenticated: false,
      service_role: true,
    });
  });

  it("lets only an owner of that operator change a switch", async () => {
    await pg.query(
      "insert into auth.users(id,email) values ($1,'manager-a@example.com')",
      [MANAGER_A],
    );
    await pg.query(
      "insert into cpo_staff(operator_id,user_id,email,role) values ($1,$2,'manager-a@example.com','manager')",
      [operatorA, MANAGER_A],
    );
    const refused = /cpo_not_allowed/;
    await expect(set(MANAGER_A, operatorA, "fleet", true, 0)).rejects.toThrow(
      refused,
    );
    await expect(set(TECH_A, operatorA, "fleet", true, 0)).rejects.toThrow(
      refused,
    );
    // An owner of another operator, a stranger, and a null actor.
    await expect(set(OWNER_B, operatorA, "fleet", true, 0)).rejects.toThrow(
      refused,
    );
    await expect(set(OUTSIDER, operatorA, "fleet", true, 0)).rejects.toThrow(
      refused,
    );
    await expect(
      svc("select cpo_set_module(null,$1,'fleet',true,0)", [operatorA]),
    ).rejects.toThrow(refused);
    expect(await row(operatorA, "fleet")).toBeUndefined();
    // The owner of operator A cannot change operator B's switches either.
    await expect(set(OWNER_A, operatorB, "fleet", true, 0)).rejects.toThrow(
      refused,
    );
  });

  it("sets, changes and clears a switch, counting revisions", async () => {
    expect(await set(OWNER_A, operatorA, "firmware", true, 0)).toBe(1);
    expect(await row(operatorA, "firmware")).toEqual({
      enabled: true,
      rev: 1,
      source: "owner",
    });
    expect(await set(OWNER_A, operatorA, "firmware", false, 1)).toBe(2);
    expect((await row(operatorA, "firmware")).enabled).toBe(false);
    expect(await set(OWNER_A, operatorA, "firmware", null, 2)).toBe(0);
    expect(await row(operatorA, "firmware")).toBeUndefined();
    // Clearing a switch that has no row is a no-op for revision 0.
    expect(await set(OWNER_A, operatorA, "firmware", null, 0)).toBe(0);
  });

  it("refuses a stale revision instead of overwriting", async () => {
    await set(OWNER_A, operatorA, "promotions", true, 0);
    const stale = /cpo_stale/;
    // Someone else created it in between (the page saw "no row").
    await expect(
      set(OWNER_A, operatorA, "promotions", false, 0),
    ).rejects.toThrow(stale);
    // A past revision, and one from the future.
    await set(OWNER_A, operatorA, "promotions", false, 1);
    await expect(
      set(OWNER_A, operatorA, "promotions", true, 1),
    ).rejects.toThrow(stale);
    await expect(
      set(OWNER_A, operatorA, "promotions", true, 9),
    ).rejects.toThrow(stale);
    // Clearing needs the current revision too, and a missing one is refused.
    await expect(
      set(OWNER_A, operatorA, "promotions", null, 1),
    ).rejects.toThrow(stale);
    await expect(
      svc("select cpo_set_module($1,$2,'promotions',true,null)", [
        OWNER_A,
        operatorA,
      ]),
    ).rejects.toThrow(stale);
    expect((await row(operatorA, "promotions")).rev).toBe(2);
    await set(OWNER_A, operatorA, "promotions", null, 2);
  });

  it("refuses a module that does not exist, in the function and the table", async () => {
    await expect(set(OWNER_A, operatorA, "rewards", true, 0)).rejects.toThrow(
      /cpo_invalid_module/,
    );
    await expect(
      pg.query(
        "insert into cpo_operator_modules(operator_id,module,enabled) values ($1,'rewards',true)",
        [operatorA],
      ),
    ).rejects.toThrow(/check/);
  });

  it("keeps each operator's switches apart and drops them with the operator", async () => {
    await set(OWNER_B, operatorB, "roaming", true, 0);
    expect(await row(operatorA, "roaming")).toBeUndefined();
    expect((await row(operatorB, "roaming")).enabled).toBe(true);
    await pg.query("delete from cpo_operator_modules where operator_id=$1", [
      operatorB,
    ]);
  });

  it("seeds an upgrade: what is on today stays on, nothing new turns on", async () => {
    const old = new PGlite();
    try {
      await old.exec(`
        create role anon; create role authenticated; create role service_role bypassrls;
        grant usage on schema public to anon, authenticated, service_role;
        create schema auth;
        create table auth.users(id uuid primary key, email text);
        create function auth.uid() returns uuid language sql stable as
          $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
        grant usage on schema auth to anon, authenticated, service_role;
        grant execute on function auth.uid() to anon, authenticated, service_role;
      `);
      const all = readdirSync(MIGRATIONS)
        .filter((f) => f.endsWith(".sql"))
        .sort();
      const mine = all.find((f) => f.endsWith("_modules.sql"))!;
      // A deployment as it was before: every earlier migration, with two operators.
      for (const f of all.filter((f) => f < mine))
        await old.exec(readFileSync(`${MIGRATIONS}/${f}`, "utf8"));
      const ops = (
        await old.query<{ id: string }>(
          "insert into cpo_operators(name) values ('One'), ('Two') returning id",
        )
      ).rows.map((r) => r.id);
      await old.exec(readFileSync(`${MIGRATIONS}/${mine}`, "utf8"));
      const { rows } = await old.query<{
        operator_id: string;
        module: string;
        enabled: boolean;
        source: string;
        rev: number;
      }>(
        "select operator_id, module, enabled, source, rev from cpo_operator_modules order by operator_id, module",
      );
      for (const op of ops)
        expect(
          rows.filter((r) => r.operator_id === op).map((r) => r.module),
        ).toEqual(["network", "remote_commands", "roaming", "status_emails"]);
      expect(rows).toHaveLength(8);
      expect(
        rows.every((r) => r.enabled && r.source === "upgrade" && r.rev === 1),
      ).toBe(true);
      // Never seeded: Fleet (the environment decides), payouts and firmware.
      expect(rows.map((r) => r.module)).not.toContain("fleet");
      expect(rows.map((r) => r.module)).not.toContain("host_payouts");
      expect(rows.map((r) => r.module)).not.toContain("firmware");
      // Running the migration again changes nothing.
      await old.exec(readFileSync(`${MIGRATIONS}/${mine}`, "utf8"));
      expect(
        (await old.query("select 1 from cpo_operator_modules")).rows,
      ).toHaveLength(8);
    } finally {
      await old.close();
    }
  }, 30_000);

  it("seeds nothing on a fresh database and starts the first owner with every switch off", async () => {
    const fresh = new PGlite();
    try {
      await fresh.exec(`
        create role anon; create role authenticated; create role service_role bypassrls;
        create schema auth;
        create table auth.users(id uuid primary key, email text);
        create function auth.uid() returns uuid language sql stable as
          $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      `);
      for (const sql of migrations()) await fresh.exec(sql);
      expect(
        (await fresh.query("select 1 from cpo_operator_modules")).rows,
      ).toEqual([]);
    } finally {
      await fresh.close();
    }
  }, 30_000);
});

describe("module notices", () => {
  const MANAGER_N = "10000000-0000-4000-8000-0000000fb001";
  const svc = <T>(sql: string, params: unknown[] = []) =>
    as("service_role", null, () =>
      pg.query<T & Record<string, unknown>>(sql, params),
    );
  const ack = (actor: string | null, operator: string, module: string) =>
    svc<{ at: string }>("select cpo_acknowledge_module($1,$2,$3) as at", [
      actor,
      operator,
      module,
    ]).then((r) => r.rows[0].at);
  const notices = async (operator: string) =>
    (
      await pg.query<{ module: string; acknowledged_by: string | null }>(
        "select module, acknowledged_by from cpo_module_notices where operator_id=$1",
        [operator],
      )
    ).rows;

  beforeAll(async () => {
    await pg.query(
      "insert into auth.users(id,email) values ($1,'manager-n@example.com')",
      [MANAGER_N],
    );
    await pg.query(
      "insert into cpo_staff(operator_id,user_id,email,role) values ($1,$2,'manager-n@example.com','manager')",
      [operatorA, MANAGER_N],
    );
  });

  it("is closed to the browser roles: no table or function access", async () => {
    for (const r of ["anon", "authenticated"] as const)
      await as(r, OWNER_A, async () => {
        await expect(
          pg.query("select * from cpo_module_notices"),
        ).rejects.toThrow(/permission denied/);
        await expect(
          pg.query("select cpo_acknowledge_module($1,$2,'network')", [
            OWNER_A,
            operatorA,
          ]),
        ).rejects.toThrow(/permission denied/);
      });
    const { rows } = await pg.query<{ role: string; ok: boolean }>(
      `select r.role, has_function_privilege(r.role, 'public.cpo_acknowledge_module(uuid,uuid,text)', 'execute') as ok
         from (values ('anon'),('authenticated'),('service_role')) r(role)`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.role, r.ok]))).toEqual({
      anon: false,
      authenticated: false,
      service_role: true,
    });
  });

  it("lets only an owner or manager of that operator acknowledge", async () => {
    const refused = /cpo_not_allowed/;
    for (const actor of [TECH_A, OWNER_B, OUTSIDER, null])
      await expect(ack(actor, operatorA, "network")).rejects.toThrow(refused);
    // The owner of operator A cannot acknowledge for operator B.
    await expect(ack(OWNER_A, operatorB, "network")).rejects.toThrow(refused);
    expect(await notices(operatorA)).toEqual([]);
    expect(await notices(operatorB)).toEqual([]);
  });

  it("refuses a module without a notice, in the function and the table", async () => {
    for (const m of ["fleet", "rewards"])
      await expect(ack(MANAGER_N, operatorA, m)).rejects.toThrow(
        /cpo_invalid_module/,
      );
    await expect(
      pg.query(
        "insert into cpo_module_notices(operator_id,module) values ($1,'fleet')",
        [operatorA],
      ),
    ).rejects.toThrow(/check/);
  });

  it("keeps who and when, the first acknowledgement only, per operator", async () => {
    const at = await ack(MANAGER_N, operatorA, "network");
    expect(at).toBeTruthy();
    expect(await notices(operatorA)).toEqual([
      { module: "network", acknowledged_by: MANAGER_N },
    ]);
    // A later one (an owner) keeps the first, and returns its time.
    expect(await ack(OWNER_A, operatorA, "network")).toEqual(at);
    expect(await notices(operatorA)).toEqual([
      { module: "network", acknowledged_by: MANAGER_N },
    ]);
    // Operator B has acknowledged nothing.
    expect(await notices(operatorB)).toEqual([]);
    await ack(OWNER_B, operatorB, "network");
    expect(await notices(operatorB)).toEqual([
      { module: "network", acknowledged_by: OWNER_B },
    ]);
    await pg.query("delete from cpo_module_notices");
  });

  it("seeds no acknowledgement: an operator seeded on by the upgrade has none", async () => {
    const old = new PGlite();
    try {
      await old.exec(`
        create role anon; create role authenticated; create role service_role bypassrls;
        grant usage on schema public to anon, authenticated, service_role;
        create schema auth;
        create table auth.users(id uuid primary key, email text);
        create function auth.uid() returns uuid language sql stable as
          $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
        grant usage on schema auth to anon, authenticated, service_role;
        grant execute on function auth.uid() to anon, authenticated, service_role;
      `);
      const all = readdirSync(MIGRATIONS)
        .filter((f) => f.endsWith(".sql"))
        .sort();
      const modules = all.find((f) => f.endsWith("_modules.sql"))!;
      for (const f of all.filter((f) => f < modules))
        await old.exec(readFileSync(`${MIGRATIONS}/${f}`, "utf8"));
      await old.query("insert into cpo_operators(name) values ('One')");
      for (const f of all.filter((f) => f >= modules))
        await old.exec(readFileSync(`${MIGRATIONS}/${f}`, "utf8"));
      expect(
        (
          await old.query(
            "select 1 from cpo_operator_modules where module='network' and enabled and source='upgrade'",
          )
        ).rows,
      ).toHaveLength(1);
      expect(
        (await old.query("select 1 from cpo_module_notices")).rows,
      ).toEqual([]);
    } finally {
      await old.close();
    }
  }, 30_000);
});
