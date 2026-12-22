import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

// SQD-236: a charger that moves between two hosts' sites. Ivora can move a station to
// another location of the same project, so a host user's history on a charger starts
// when the kit first saw the charger at their site (cpo_station_sites), or when the
// site was assigned to their host if that is later.
//
// Everything here runs on a real Postgres (PGlite) with the kit's real migrations. The
// real supabase-js client builds every request; the requests are answered from that
// database: an RPC by calling the function with named arguments, as PostgREST does, and
// the commands list by translating PostgREST's filter grammar to SQL (as in
// host-commands-since.test.ts). The services (loadReportsContext, loadLive,
// loadStation) and the stores (reports, live commands, station sites) are the real
// ones; only the Ivora client is a fake, whose station list says where the charger is.

vi.mock("next/headers", () => ({
  cookies: async () => ({ getAll: () => [], set: () => undefined }),
  headers: async () => new Headers(),
}));

import { NO_PERMISSIONS } from "@/lib/hosts";
import { HOST_ROLE } from "@/lib/roles";
import { createSupabaseStationSites } from "@/lib/server/hosts/station-sites";
import {
  recordAllStationSites,
  recordStationSite,
  type StationWatchDeps,
} from "@/lib/server/hosts/station-watch";
import type { IvoraClient } from "@/lib/server/ivora";
import { loadLive, loadStation, type LiveDeps } from "@/lib/server/live";
import { createSupabaseLiveStore } from "@/lib/server/live/supabase";
import {
  loadReportsContext,
  reportFilter,
  type ReportsDeps,
} from "@/lib/server/reports";
import { createSupabaseReportsStore } from "@/lib/server/reports/supabase";
import { observeStationSince, stationSinceOf } from "@/lib/server/scope";
import { serviceClient } from "@/lib/server/supabase";
import type { Staff } from "@/lib/server/team/types";

let pg: PGlite;
let operator: string;
let otherOperator: string;
let hostA: string;
let hostB: string;

// ---- PostgREST, answered from PGlite ----

const CASTS: Record<string, string> = {
  operator_id: "uuid",
  station_id: "bigint",
  requested_at: "timestamptz",
};
const OPS: Record<string, string> = { eq: "=", gte: ">=" };

/** `col.op.value` -> SQL with the value as a parameter; anything else is refused. */
function condition(text: string, params: unknown[]): string {
  const [, col, op, value] = /^([a-z_]+)\.([a-z]+)\.(.*)$/.exec(text) ?? [];
  if (!CASTS[col] || !OPS[op]) throw new Error(`unsupported: ${text}`);
  params.push(value);
  return `${col} ${OPS[op]} $${params.length}::${CASTS[col]}`;
}

/** Splits at commas outside parentheses. */
function topLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth--;
    else if (s[i] === "," && depth === 0) {
      out.push(s.slice(from, i));
      from = i + 1;
    }
  }
  out.push(s.slice(from));
  return out;
}

function logic(text: string, params: unknown[]): string {
  const m = /^(and|or)\((.*)\)$/.exec(text);
  if (!m) return condition(text, params);
  return `(${topLevel(m[2])
    .map((p) => logic(p, params))
    .join(m[1] === "and" ? " and " : " or ")})`;
}

/** As PostgREST sends values: timestamps as text, bigint as a JSON number. */
const plain = (rows: Record<string, unknown>[]) =>
  rows.map((r) =>
    Object.fromEntries(
      Object.entries(r).map(([k, v]) => [
        k,
        v instanceof Date
          ? v.toISOString()
          : typeof v === "bigint"
            ? Number(v)
            : v,
      ]),
    ),
  );

const SCALAR = new Set(["cpo_report_totals_at", "cpo_report_totals"]);

async function answer(request: Request): Promise<unknown> {
  const url = new URL(request.url);
  const rpc = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url.pathname);
  if (rpc) {
    const args = (await request.json()) as Record<string, unknown>;
    const keys = Object.keys(args);
    const { rows } = await pg.query<Record<string, unknown>>(
      `select * from public.${rpc[1]}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")})`,
      keys.map((k) => args[k]),
    );
    return SCALAR.has(rpc[1]) ? rows[0][rpc[1]] : plain(rows);
  }
  if (!url.pathname.endsWith("/rest/v1/cpo_live_commands"))
    throw new Error(`unsupported: ${url.pathname}`);
  const params: unknown[] = [];
  const where: string[] = [];
  for (const [k, v] of url.searchParams) {
    if (k === "or") where.push(logic(`or${v}`, params));
    else if (CASTS[k]) where.push(condition(`${k}.${v}`, params));
  }
  const limit = Number(url.searchParams.get("limit") ?? 1000);
  const { rows } = await pg.query<Record<string, unknown>>(
    `select * from cpo_live_commands ${where.length ? `where ${where.join(" and ")}` : ""}
     order by requested_at desc limit ${limit}`,
    params,
  );
  return plain(rows);
}

// ---- The network: one charger that moves, one that stays ----

const SITE_A = 10;
const SITE_B = 20;
const MOVING = 7;
const STAYS_AT_B = 8;
/** Where Ivora says each charger is now. */
const where: Record<number, number | null> = {
  [MOVING]: SITE_A,
  [STAYS_AT_B]: SITE_B,
};

const ivora = {
  mode: "demo",
  listAllStations: async () => ({
    data: Object.entries(where).map(([id, location_id]) => ({
      id: Number(id),
      name: `Charger ${id}`,
      location_id,
      online: true,
      connectors: [],
    })),
    truncated: false,
  }),
  getStation: async (id: number) => ({
    id,
    name: `Charger ${id}`,
    location_id: where[id],
    online: true,
    connectors: [],
  }),
  listAllLocations: async () => ({
    data: [
      { id: SITE_A, name: "Sample Site A", time_zone: "UTC" },
      { id: SITE_B, name: "Sample Site B", time_zone: "UTC" },
    ],
    truncated: false,
  }),
  listFaults: async () => [],
  listTransactions: async () => [],
} as unknown as IvoraClient;

const base = {
  userId: "00000000-0000-4000-8000-000000000001",
  email: "someone@example.com",
  operatorName: "Sample Operator",
  demo: false,
};
const owner = (): Staff => ({ ...base, operatorId: operator, role: "owner" });

/** A host user, with the site assignment times the database holds now. */
async function hostUser(hostId: string): Promise<Staff> {
  const { rows } = await pg.query<{ location_id: number; assigned_at: Date }>(
    "select location_id, assigned_at from cpo_host_sites where operator_id=$1 and host_id=$2",
    [operator, hostId],
  );
  return {
    ...base,
    operatorId: operator,
    role: HOST_ROLE,
    host: {
      id: hostId,
      name: "Sample Host",
      siteIds: rows.map((r) => Number(r.location_id)),
      siteSince: Object.fromEntries(
        rows.map((r) => [Number(r.location_id), r.assigned_at.toISOString()]),
      ),
      permissions: NO_PERMISSIONS,
    },
  };
}

const reports = (): ReportsDeps => ({
  ivora,
  company: { load: async () => Promise.reject(new Error("no profile")) },
  store: createSupabaseReportsStore(),
  stationSites: createSupabaseStationSites(),
  now: Date.now,
});

const live = (): LiveDeps => ({
  ivora,
  store: {
    // The real commands query; the tokens are not part of this.
    listCommands: createSupabaseLiveStore().listCommands,
    getStaffToken: async () => null,
    getFreeToken: async () => null,
    forgetRemovedStations: async () => undefined,
  } as unknown as LiveDeps["store"],
  stationSites: createSupabaseStationSites(),
});

/** Sample rows by name: a checkout (its captured amount) and a command (its ID). */
const made: Record<string, { checkout: string; command: string }> = {};

async function activity(
  name: string,
  station: number,
  at = new Date().toISOString(),
  op = operator,
) {
  const checkout = (
    await pg.query<{ id: string }>(
      `insert into cpo_checkouts(operator_id,request_id,kind,sticker_code,station_id,connector_id,tariff_id,hold_minor,currency,phase,created_at,captured_minor,final_minor)
       values ($1,gen_random_uuid(),'paid','ABCD2345',$2,$3,9401,10000,'USD','settled',$4,100,100) returning id`,
      [op, station, station * 10 + 1, at],
    )
  ).rows[0].id;
  const command = (
    await pg.query<{ id: string }>(
      `insert into cpo_live_commands(operator_id,request_id,station_id,action,mode,phase,requested_at)
       values ($1,gen_random_uuid(),$2,'reset','soft','accepted',$3) returning id`,
      [op, station, at],
    )
  ).rows[0].id;
  made[name] = { checkout, command };
}

/** Real time passes between the steps: the record's time is the database's clock. */
const tick = () => new Promise((r) => setTimeout(r, 25));

const nameOf = (kind: "checkout" | "command", id: string) =>
  Object.entries(made).find(([, v]) => v[kind] === id)?.[0] ?? id;

/**
 * What `staff` sees of the moving charger's history, through every path: the report
 * list and totals (the *_at functions), Live's recent commands, and the charger's own
 * page (listCommands with the per-charger start).
 */
async function sees(staff: Staff, charger = MOVING) {
  const d = reports();
  const c = await loadReportsContext(d, staff, new URLSearchParams());
  if (!c.ok) throw new Error(c.error);
  const filter = {
    ...reportFilter(staff, c.context),
    fromMs: Date.parse("2000-01-01T00:00:00Z"),
    toMs: Date.parse("2100-01-01T00:00:00Z"),
  };
  const rows = await d.store.list(filter, { limit: 100 });
  const totals = await d.store.totals(filter);
  const page = await loadLive(live(), staff);
  if (!page.ok) throw new Error(page.error);
  const station = await loadStation(live(), staff, charger);
  if (!station.ok) throw new Error(station.error);
  const names = (kind: "checkout" | "command", ids: string[]) =>
    ids.map((id) => nameOf(kind, id)).sort();
  const out = {
    checkouts: names(
      "checkout",
      rows.filter((r) => r.stationId === charger).map((r) => r.id),
    ),
    live: names(
      "command",
      page.live.commands
        .filter((x) => x.stationId === charger)
        .map((x) => x.id),
    ),
    station: station.detail
      ? names(
          "command",
          station.detail.commands.map((x) => x.id),
        )
      : null,
  };
  // The totals count exactly the rows listed (both chargers), never more.
  expect(totals.checkouts).toBe(rows.length);
  return out;
}

const all = (...names: string[]) => ({
  checkouts: [...names].sort(),
  live: [...names].sort(),
  station: [...names].sort(),
});
/** The charger is at their site, with no history yet. */
const NOTHING = all();
/** The charger is not at their site: no history, and its page answers 404. */
const GONE = { checkouts: [], live: [], station: null };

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
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  `);
  const dir = "supabase/migrations";
  for (const f of readdirSync(dir)
    .filter((x) => x.endsWith(".sql"))
    .sort())
    await pg.exec(readFileSync(`${dir}/${f}`, "utf8"));
  const one = async (sql: string, params: unknown[]) =>
    (await pg.query<{ id: string }>(sql, params)).rows[0].id;
  operator = await one(
    "insert into cpo_operators(name) values ('Sample Operator') returning id",
    [],
  );
  otherOperator = await one(
    "insert into cpo_operators(name) values ('Other Operator') returning id",
    [],
  );
  const host = (name: string) =>
    one(
      "insert into cpo_hosts(operator_id, name) values ($1, $2) returning id",
      [operator, name],
    );
  hostA = await host("Sample Host A");
  hostB = await host("Sample Host B");
  // Both sites were assigned long ago: only the charger's own moves matter below.
  for (const [site, h] of [
    [SITE_A, hostA],
    [SITE_B, hostB],
  ] as const)
    await pg.query(
      "insert into cpo_host_sites(operator_id, location_id, host_id, assigned_at) values ($1,$2,$3,'2020-01-01T00:00:00Z')",
      [operator, site, h],
    );
  // History from before the kit ever saw the charger anywhere.
  await activity("ancient", MOVING, "2021-06-01T10:00:00Z");
  await activity("unseen", MOVING);
  // Another operator's rows on the same station ID never show.
  await activity("foreign", MOVING, "2026-01-01T00:00:00Z", otherOperator);
  await tick();
}, 60_000);

afterAll(async () => {
  await pg?.close();
});

beforeEach(() => {
  Object.assign(process.env, {
    IVORA_API_KEY: "test-key",
    IVORA_TENANT_ID: "42",
    SUPABASE_URL: "https://supabase.example.test",
    SUPABASE_ANON_KEY: "test-anon-key",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      try {
        return Response.json(await answer(new Request(input, init)));
      } catch (e) {
        // PostgREST answers a Postgres error as a 400 with the error's text.
        return Response.json(
          { code: "P0001", message: (e as Error).message },
          { status: 400 },
        );
      }
    }),
  );
});

const record = async (station = MOVING, op = operator) =>
  (
    await pg.query<{ location_id: number | null; first_seen_at: Date }>(
      "select location_id, first_seen_at from cpo_station_sites where operator_id=$1 and station_id=$2",
      [op, station],
    )
  ).rows[0];

describe("a charger that moves between two hosts' sites", () => {
  it("shows a host nothing from before the kit first saw the charger at their site", async () => {
    const before = Date.now();
    expect(await record()).toBeUndefined();
    // No record yet: host A's start is now, not the site's assignment in 2020.
    expect(await sees(await hostUser(hostA))).toEqual(NOTHING);
    const r = await record();
    expect(Number(r.location_id)).toBe(SITE_A);
    expect(r.first_seen_at.getTime()).toBeGreaterThanOrEqual(before);
    // Whole milliseconds, so the server compares with exactly the stored time.
    const { rows } = await pg.query<{ whole: boolean }>(
      "select first_seen_at = date_trunc('milliseconds', first_seen_at) as whole from cpo_station_sites",
    );
    expect(rows.every((x) => x.whole)).toBe(true);
  });

  it("shows host A what happens from then on, and seeing it again keeps the start", async () => {
    const first = (await record()).first_seen_at.getTime();
    await tick();
    await activity("a1", MOVING);
    expect(await sees(await hostUser(hostA))).toEqual(all("a1"));
    expect((await record()).first_seen_at.getTime()).toBe(first);
    // Host B has nothing of a charger that is not at its site.
    expect(await sees(await hostUser(hostB))).toEqual(GONE);
  });

  it("keeps operator staff whole, with or without the host filter", async () => {
    const everything = all("ancient", "unseen", "a1");
    expect(await sees(owner())).toEqual(everything);
    // The operator's host filter limits the chargers, never the dates.
    const d = reports();
    const c = await loadReportsContext(d, owner(), new URLSearchParams(), {
      filter: { allows: (id) => id === SITE_A },
    });
    if (!c.ok) throw new Error(c.error);
    expect(c.context.stationIds).toEqual([MOVING]);
    expect(c.context.stationSince).toBeNull();
    const rows = await d.store.list(
      {
        ...reportFilter(owner(), c.context),
        fromMs: 0,
        toMs: Date.parse("2100-01-01T00:00:00Z"),
      },
      { limit: 100 },
    );
    expect(rows.map((r) => nameOf("checkout", r.id)).sort()).toEqual(
      everything.checkouts,
    );
  });

  it("moves to host B's site: B sees nothing from before, A nothing at all", async () => {
    await tick();
    where[MOVING] = SITE_B;
    // The charger left host A's site: A has no access to it, past or new.
    expect(await sees(await hostUser(hostA))).toEqual(GONE);
    // Something happens at B's site before the kit has seen the move. B's start is
    // when the kit first sees the charger there, so this stays out too (fail closed).
    await activity("unobserved", MOVING);
    await tick();
    expect(await sees(await hostUser(hostB))).toEqual(NOTHING);
    expect(Number((await record()).location_id)).toBe(SITE_B);
    await tick();
    await activity("b1", MOVING);
    expect(await sees(await hostUser(hostB))).toEqual(all("b1"));
    expect(await sees(await hostUser(hostA))).toEqual(GONE);
    expect(await sees(owner())).toEqual(
      all("ancient", "unseen", "a1", "unobserved", "b1"),
    );
  });

  it("moves back to host A's site: A starts again, without B's time or its own earlier one", async () => {
    await tick();
    where[MOVING] = SITE_A;
    const a = await hostUser(hostA);
    expect(await sees(a)).toEqual(NOTHING);
    expect(await sees(await hostUser(hostB))).toEqual(GONE);
    await tick();
    await activity("a2", MOVING);
    expect(await sees(a)).toEqual(all("a2"));
    expect(await sees(await hostUser(hostB))).toEqual(GONE);
    expect(await sees(owner())).toEqual(
      all("ancient", "unseen", "a1", "unobserved", "b1", "a2"),
    );
  });

  it("starts at the site's assignment when that is later than the charger's arrival", async () => {
    await tick();
    // The site goes to host B after the charger was already there.
    await pg.query(
      "update cpo_host_sites set host_id=$3, assigned_at=clock_timestamp() where operator_id=$1 and location_id=$2",
      [operator, SITE_A, hostB],
    );
    const b = await hostUser(hostB);
    expect(b.host?.siteIds.sort()).toEqual([SITE_A, SITE_B]);
    expect(await sees(b)).toEqual(NOTHING);
    await tick();
    await activity("b2", MOVING);
    expect(await sees(b)).toEqual(all("b2"));
    // Host A has no site left.
    expect(await sees(await hostUser(hostA))).toEqual(GONE);
  });

  it("records an operator's view too, so a move is known whoever looks first", async () => {
    await tick();
    where[STAYS_AT_B] = SITE_A;
    await activity("moved-8", STAYS_AT_B);
    await tick();
    const before = (await record(STAYS_AT_B)).first_seen_at.getTime();
    await sees(owner());
    const after = await record(STAYS_AT_B);
    expect(Number(after.location_id)).toBe(SITE_A);
    expect(after.first_seen_at.getTime()).toBeGreaterThan(before);
    // Another operator's record of the same station ID is its own.
    expect(await record(MOVING, otherOperator)).toBeUndefined();
  });
});

// The unobserved round trip: a charger goes from host A's site to host B's and back
// while nobody opens a page. Only the settlement sweep (recordAllStationSites) and
// webhook events (recordStationSite) see it at host B's; the stores are the real ones.
describe("a round trip nobody looked at", () => {
  const ROUND = 9;
  const VIA_WEBHOOK = 11;
  const watch = (): StationWatchDeps => ({
    ivora,
    stationSites: createSupabaseStationSites(),
    operators: async () => [operator, otherOperator],
  });

  beforeAll(async () => {
    // Site A is host A's again, long ago, as at the start of this file.
    await pg.query(
      "update cpo_host_sites set host_id=$3, assigned_at='2020-01-01T00:00:00Z' where operator_id=$1 and location_id=$2",
      [operator, SITE_A, hostA],
    );
    where[ROUND] = SITE_A;
    where[VIA_WEBHOOK] = SITE_A;
  });

  it("the sweep records every charger, for every operator, with no page read", async () => {
    await activity("r-before", ROUND);
    await tick();
    expect(await record(ROUND)).toBeUndefined();
    const before = Date.now();
    expect(await recordAllStationSites(watch())).toEqual({
      stations: Object.keys(where).length,
      truncated: false,
    });
    for (const op of [operator, otherOperator]) {
      const r = await record(ROUND, op);
      expect(Number(r.location_id)).toBe(SITE_A);
      expect(r.first_seen_at.getTime()).toBeGreaterThanOrEqual(before);
    }
    // A second run changes nothing for a charger that stayed.
    const first = (await record(ROUND)).first_seen_at.getTime();
    await tick();
    await recordAllStationSites(watch());
    expect((await record(ROUND)).first_seen_at.getTime()).toBe(first);
    await activity("r-a1", ROUND);
    expect(await sees(await hostUser(hostA), ROUND)).toEqual(all("r-a1"));
  });

  it("A -> B seen only by the sweep, then back to A: A sees nothing from B's stay", async () => {
    const atA = (await record(ROUND)).first_seen_at.getTime();
    await tick();
    where[ROUND] = SITE_B;
    // No page lists the charger while it is at host B's site; the sweep runs.
    await recordAllStationSites(watch());
    expect(Number((await record(ROUND)).location_id)).toBe(SITE_B);
    await tick();
    await activity("r-b1", ROUND);
    await tick();
    where[ROUND] = SITE_A;
    await recordAllStationSites(watch());
    const back = await record(ROUND);
    expect(Number(back.location_id)).toBe(SITE_A);
    expect(back.first_seen_at.getTime()).toBeGreaterThan(atA);
    // Host A's first look since before the trip: nothing of host B's stay, and
    // nothing of its own from before (the record keeps no history of sites).
    const a = await hostUser(hostA);
    expect(await sees(a, ROUND)).toEqual(NOTHING);
    await tick();
    await activity("r-a2", ROUND);
    expect(await sees(a, ROUND)).toEqual(all("r-a2"));
    expect(await sees(await hostUser(hostB), ROUND)).toEqual(GONE);
    expect(await sees(owner(), ROUND)).toEqual(
      all("r-before", "r-a1", "r-b1", "r-a2"),
    );
  });

  it("the mirror: B -> A -> B seen only by the sweep, B sees nothing from A's stay", async () => {
    await tick();
    where[ROUND] = SITE_B;
    await recordAllStationSites(watch());
    await tick();
    await activity("r-b2", ROUND);
    expect(await sees(await hostUser(hostB), ROUND)).toEqual(all("r-b2"));
    await tick();
    where[ROUND] = SITE_A;
    await recordAllStationSites(watch());
    await tick();
    await activity("r-a3", ROUND);
    await tick();
    where[ROUND] = SITE_B;
    await recordAllStationSites(watch());
    expect(await sees(await hostUser(hostB), ROUND)).toEqual(NOTHING);
    expect(await sees(await hostUser(hostA), ROUND)).toEqual(GONE);
  });

  it("the limit: a trip that no sweep, event or page saw leaves the record as it was", async () => {
    // What the sweep and the webhook close: with neither, the start stays the old one.
    await recordStationSite(watch(), VIA_WEBHOOK);
    const first = (await record(VIA_WEBHOOK)).first_seen_at.getTime();
    await tick();
    where[VIA_WEBHOOK] = SITE_B;
    await activity("w-unseen", VIA_WEBHOOK);
    await tick();
    where[VIA_WEBHOOK] = SITE_A;
    expect((await record(VIA_WEBHOOK)).first_seen_at.getTime()).toBe(first);
    expect(await sees(await hostUser(hostA), VIA_WEBHOOK)).toEqual(
      all("w-unseen"),
    );
  });

  it("a webhook event about the charger records its site, read fresh from Ivora", async () => {
    const atA = (await record(VIA_WEBHOOK)).first_seen_at.getTime();
    await tick();
    where[VIA_WEBHOOK] = SITE_B;
    // An event arrives while the charger is at host B's site (a session there).
    await recordStationSite(watch(), VIA_WEBHOOK);
    expect(Number((await record(VIA_WEBHOOK)).location_id)).toBe(SITE_B);
    expect(Number((await record(VIA_WEBHOOK, otherOperator)).location_id)).toBe(
      SITE_B,
    );
    // Only that charger: the other one's record is untouched.
    expect(Number((await record(ROUND)).location_id)).toBe(SITE_B);
    await tick();
    await activity("w-b1", VIA_WEBHOOK);
    await tick();
    where[VIA_WEBHOOK] = SITE_A;
    await recordStationSite(watch(), VIA_WEBHOOK);
    expect((await record(VIA_WEBHOOK)).first_seen_at.getTime()).toBeGreaterThan(
      atA,
    );
    expect(await sees(await hostUser(hostA), VIA_WEBHOOK)).toEqual(NOTHING);
  });

  it("leaves the record alone for a charger Ivora no longer has, or with no operator", async () => {
    const { IvoraError } = await import("@/lib/server/ivora");
    const gone = {
      ...watch(),
      ivora: {
        ...ivora,
        getStation: async () => {
          throw new IvoraError(404, "not_found", "Not found.");
        },
      } as unknown as IvoraClient,
    };
    const before = await record(VIA_WEBHOOK);
    await expect(recordStationSite(gone, VIA_WEBHOOK)).resolves.toBeUndefined();
    expect(await record(VIA_WEBHOOK)).toEqual(before);
    const read = vi.fn(ivora.listAllStations);
    expect(
      await recordAllStationSites({
        ...watch(),
        ivora: { ...ivora, listAllStations: read } as unknown as IvoraClient,
        operators: async () => [],
      }),
    ).toEqual({ stations: 0, truncated: false });
    expect(read).not.toHaveBeenCalled();
  });

  it("a record that can't be written is reported, after the other operators were tried", async () => {
    const stationSites = createSupabaseStationSites();
    const tried: string[] = [];
    const failing = {
      ...watch(),
      stationSites: {
        ...stationSites,
        observe: async (
          op: string,
          list: Parameters<typeof stationSites.observe>[1],
        ) => {
          tried.push(op);
          if (op === operator) throw new Error("no database");
          return stationSites.observe(op, list);
        },
      },
    };
    await expect(recordAllStationSites(failing)).rejects.toThrow("no database");
    expect(tried).toEqual([operator, otherOperator]);
  });
});

describe("a NULL start in the report functions", () => {
  const args = () => ({
    p_operator_id: operator,
    p_station_ids: [MOVING],
    p_from: "2000-01-01T00:00:00Z",
    p_to: "2100-01-01T00:00:00Z",
    p_station_id: null,
    p_status: "all",
  });
  const page = {
    p_limit: 100,
    p_offset: 0,
    p_after_created_at: null,
    p_after_id: null,
  };

  it("returns no rows and empty totals, where it used to mean no limit", async () => {
    const list = await serviceClient().rpc("cpo_report_checkouts_at", {
      ...args(),
      ...page,
      p_station_since: [null],
    });
    expect(list.error).toBeNull();
    expect(list.data).toEqual([]);
    const totals = await serviceClient().rpc("cpo_report_totals_at", {
      ...args(),
      p_station_since: [null],
    });
    expect(totals.error).toBeNull();
    expect(totals.data).toMatchObject({ checkouts: 0, currencies: [] });
  });

  it("still returns everything without a start array (operator staff)", async () => {
    const list = await serviceClient().rpc("cpo_report_checkouts_at", {
      ...args(),
      ...page,
    });
    expect(list.data).toHaveLength(7);
    const totals = await serviceClient().rpc("cpo_report_totals_at", args());
    expect(totals.data).toMatchObject({ checkouts: 7 });
  });

  it("cuts one charger at its start while another's NULL start hides it", async () => {
    const list = await serviceClient().rpc("cpo_report_checkouts_at", {
      ...args(),
      ...page,
      p_station_ids: [MOVING, STAYS_AT_B],
      p_station_since: ["2000-01-01T00:00:00Z", null],
    });
    expect(
      new Set(
        (list.data ?? []).map((r: { station_id: number }) => r.station_id),
      ),
    ).toEqual(new Set([MOVING]));
    // A start array of another length is still refused, not read as "no limit".
    const bad = await serviceClient().rpc("cpo_report_checkouts_at", {
      ...args(),
      ...page,
      p_station_since: [],
    });
    expect(bad.error?.message).toMatch(/cpo_invalid_station_since/);
  });
});

describe("cpo_observe_station_sites", () => {
  const observe = (stations: unknown, locations: unknown, op = operator) =>
    pg.query<{ station_id: number; location_id: number | null }>(
      "select * from cpo_observe_station_sites($1, $2::bigint[], $3::bigint[])",
      [op, stations, locations],
    );

  it("refuses arrays that are not parallel, and a missing operator or station", async () => {
    for (const [s, l] of [
      [[1, 2], [10]],
      [[1], [10, 20]],
      [[null], [10]],
      [null, [10]],
      [[1], null],
    ])
      await expect(observe(s, l)).rejects.toThrow(/cpo_invalid_station_sites/);
    await expect(
      pg.query(
        "select * from cpo_observe_station_sites(null, '{1}'::bigint[], '{10}'::bigint[])",
      ),
    ).rejects.toThrow(/cpo_invalid_station_sites/);
    expect((await observe([], [])).rows).toEqual([]);
  });

  it("records a charger without a site, and a later site as a move", async () => {
    const first = (await observe([901], [null])).rows;
    expect(first).toHaveLength(1);
    expect(first[0].location_id).toBeNull();
    const same = (await observe([901], [null])).rows;
    expect(same).toHaveLength(1);
    const moved = (await observe([901, 902], [10, 10])).rows;
    expect(moved.map((r) => Number(r.station_id)).sort()).toEqual([901, 902]);
    expect(moved.every((r) => Number(r.location_id) === 10)).toBe(true);
  });

  it("is closed to browser roles: the table and the function", async () => {
    for (const role of ["anon", "authenticated"]) {
      await pg.exec(`set role ${role}`);
      try {
        await expect(
          pg.query("select * from cpo_station_sites"),
        ).rejects.toThrow(/permission denied/);
        await expect(
          pg.query(
            "select * from cpo_observe_station_sites($1, '{1}'::bigint[], '{10}'::bigint[])",
            [operator],
          ),
        ).rejects.toThrow(/permission denied/);
      } finally {
        await pg.exec("reset role");
      }
    }
  });
});

describe("a host user's start when the record can't be used", () => {
  const stations = [{ id: 7, location_id: 10 }];
  const host: Staff = {
    ...base,
    operatorId: "00000000-0000-4000-8000-0000000000aa",
    role: HOST_ROLE,
    host: {
      id: "00000000-0000-4000-8000-0000000000bb",
      name: "Sample Host",
      siteIds: [10],
      siteSince: { 10: "2026-10-10T00:00:00.000Z" },
      permissions: NO_PERMISSIONS,
    },
  };
  const staff: Staff = { ...host, role: "manager", host: null };
  const ASSIGNED = Date.parse("2026-10-10T00:00:00.000Z");

  it("takes the later of the assignment and the charger's arrival", () => {
    const at = (sinceMs: number, locationId: number | null = 10) =>
      stationSinceOf(host, stations, { 7: { locationId, sinceMs } });
    expect(at(ASSIGNED - 1000)).toEqual({ 7: ASSIGNED });
    expect(at(ASSIGNED + 1000)).toEqual({ 7: ASSIGNED + 1000 });
    // Recorded at another site, at no site, or with an unreadable time: no history.
    expect(at(0, 20)).toEqual({});
    expect(at(0, null)).toEqual({});
    expect(at(NaN)).toEqual({});
    // No record, no assignment time, or a charger without a site: no history.
    expect(stationSinceOf(host, stations, {})).toEqual({});
    expect(
      stationSinceOf(
        { ...host, host: { ...host.host!, siteSince: {} } },
        stations,
        { 7: { locationId: 10, sinceMs: 0 } },
      ),
    ).toEqual({});
    expect(
      stationSinceOf(host, [{ id: 7, location_id: null }], {
        7: { locationId: null, sinceMs: 0 },
      }),
    ).toEqual({});
    expect(stationSinceOf(staff, stations, {})).toBeNull();
  });

  it("fails closed for a host user and changes nothing for operator staff", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = {
      stationSites: {
        mode: "live" as const,
        observe: async () => Promise.reject(new Error("database down")),
      },
    };
    expect(await observeStationSince(broken, host, stations)).toEqual({});
    expect(await observeStationSince({}, host, stations)).toEqual({});
    expect(await observeStationSince(broken, staff, stations)).toBeNull();
    expect(await observeStationSince({}, staff, stations)).toBeNull();
    log.mockRestore();
  });
});
