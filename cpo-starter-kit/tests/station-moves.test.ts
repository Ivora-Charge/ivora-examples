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
// The fake also keeps each location's metadata (a PATCH merges, as the API does) and
// copies it onto every session and bill when it starts, so the last part of this file
// tests attribution by the site key (`cpo_site_id`) each row carries.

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
import { IvoraError, type IvoraClient } from "@/lib/server/ivora";
import { loadLive, loadStation, type LiveDeps } from "@/lib/server/live";
import { createSupabaseLiveStore } from "@/lib/server/live/supabase";
import {
  loadReportsContext,
  reportFilter,
  type ReportsDeps,
} from "@/lib/server/reports";
import { createSupabaseReportsStore } from "@/lib/server/reports/supabase";
import {
  forStaff,
  observeStationSince,
  stationSinceOf,
} from "@/lib/server/scope";
import {
  assignSite,
  HostError,
  loadHosts,
  writeSiteKeys,
  type HostDeps,
} from "@/lib/server/hosts";
import { createSupabaseHostStore } from "@/lib/server/hosts/supabase";
import { SITE_KEY, writeSiteKey } from "@/lib/server/hosts/site-keys";
import { createLiveClient } from "@/lib/server/ivora/live";
import { serviceClient } from "@/lib/server/supabase";
import type { Staff } from "@/lib/server/team/types";

let pg: PGlite;
let operator: string;
let otherOperator: string;
let hostA: string;
let hostB: string;

// ---- PostgREST, answered from PGlite ----

/** The tables the stores read directly, with the column types of each (for casts). */
const TABLES = [
  "cpo_live_commands",
  "cpo_hosts",
  "cpo_host_sites",
  "cpo_active_sessions",
  "cpo_active_marks",
  "cpo_sites",
  "cpo_staff_tokens",
  "cpo_free_tokens",
];
const types: Record<string, Record<string, string>> = {};
async function typesOf(table: string) {
  if (!types[table]) {
    const { rows } = await pg.query<{ column_name: string; udt_name: string }>(
      "select column_name, udt_name from information_schema.columns where table_schema='public' and table_name=$1",
      [table],
    );
    types[table] = Object.fromEntries(
      rows.map((r) => [r.column_name, r.udt_name]),
    );
  }
  return types[table];
}
const OPS: Record<string, string> = { eq: "=", gte: ">=", gt: ">", lt: "<" };

/** `col.op.value` -> SQL with the value as a parameter; anything else is refused. */
function condition(
  text: string,
  params: unknown[],
  cols: Record<string, string>,
): string {
  const [, col, op, value] = /^([a-z_]+)\.([a-z]+)\.(.*)$/.exec(text) ?? [];
  if (!cols[col]) throw new Error(`unsupported: ${text}`);
  if (op === "is" && value === "null") return `${col} is null`;
  if (op === "in") {
    params.push(
      value
        .replace(/^\(|\)$/g, "")
        .split(",")
        .filter(Boolean),
    );
    return `${col} = any($${params.length}::${cols[col]}[])`;
  }
  if (!OPS[op]) throw new Error(`unsupported: ${text}`);
  params.push(value);
  return `${col} ${OPS[op]} $${params.length}::${cols[col]}`;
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

function logic(
  text: string,
  params: unknown[],
  cols: Record<string, string>,
): string {
  const m = /^(and|or)\((.*)\)$/.exec(text);
  if (!m) return condition(text, params, cols);
  return `(${topLevel(m[2])
    .map((p) => logic(p, params, cols))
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
    // A function that returns one value has one column, named like the function.
    const scalar =
      rows.length === 1 &&
      Object.keys(rows[0]).length === 1 &&
      rpc[1] in rows[0];
    return scalar ? rows[0][rpc[1]] : plain(rows);
  }
  const table = /\/rest\/v1\/([a-z_]+)$/.exec(url.pathname)?.[1] ?? "";
  if (!TABLES.includes(table) || request.method !== "GET")
    throw new Error(`unsupported: ${request.method} ${url.pathname}`);
  const cols = await typesOf(table);
  const params: unknown[] = [];
  const where: string[] = [];
  let order = "";
  for (const [k, v] of url.searchParams) {
    if (k === "or") where.push(logic(`or${v}`, params, cols));
    else if (k === "order") {
      const [, col, dir] = /^([a-z_]+)\.(asc|desc)/.exec(v) ?? [];
      if (!cols[col]) throw new Error(`unsupported order: ${v}`);
      order = `order by ${col} ${dir}`;
    } else if (cols[k]) where.push(condition(`${k}.${v}`, params, cols));
    else if (k !== "select" && k !== "limit")
      throw new Error(`unsupported: ${k}=${v}`);
  }
  const limit = Number(url.searchParams.get("limit") ?? 1000);
  const { rows } = await pg.query<Record<string, unknown>>(
    `select * from ${table} ${where.length ? `where ${where.join(" and ")}` : ""}
     ${order} limit ${limit}`,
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

/**
 * Each location's metadata in the fake Ivora, kept as the API keeps it: a PATCH merges
 * the pairs sent and leaves every other key (see mergeLocationMetadata below).
 */
const meta: Record<number, Record<string, string>> = {};
const SITES: Record<number, string> = {
  [SITE_A]: "Sample Site A",
  [SITE_B]: "Sample Site B",
};
/** Sites added by the site key tests below (assigned to no host until they say so). */
const SITE_C = 30;
const SITE_D = 40;
const SITE_E = 50;
const place = (id: number) => ({
  id,
  name: SITES[id],
  time_zone: "UTC",
  metadata: { ...(meta[id] ?? {}) },
});

/** Sessions and their bills in the fake Ivora, newest first. */
interface FakeSession {
  id: number;
  name: string;
  station_id: number;
  started_at: string;
  ended_at: string | null;
  active: boolean;
  location_metadata: Record<string, string>;
}
const sessions: FakeSession[] = [];
/**
 * A session starts on a charger now, however it was started (a driver's tap, an RFID
 * card, a roaming partner): Ivora copies the metadata of the charger's location onto
 * it and onto its bill, and never changes that copy.
 */
function charge(name: string, station: number, o: { active?: boolean } = {}) {
  const at = new Date().toISOString();
  const site = where[station];
  sessions.unshift({
    id: 5000 + sessions.length,
    name,
    station_id: station,
    started_at: at,
    ended_at: o.active ? null : at,
    active: Boolean(o.active),
    location_metadata: { ...(site === null ? {} : (meta[site] ?? {})) },
  });
}
const billOf = (s: FakeSession) => ({
  id: `bill-${s.name}`,
  station_id: s.station_id,
  connector_id: s.station_id * 10 + 1,
  tariff_id: 9401,
  hold_minor: 0,
  currency: "USD",
  status: "final" as const,
  total_minor: 100,
  transaction_id: s.id,
  created_at: s.started_at,
  finalized_at: s.started_at,
  usage: null,
  location_metadata: { ...s.location_metadata },
});
type Q = { station_id?: number };
const matching = (q: Q = {}) =>
  sessions.filter(
    (x) => q.station_id === undefined || x.station_id === q.station_id,
  );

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
    data: Object.keys(SITES).map((id) => place(Number(id))),
    truncated: false,
  }),
  getLocation: async (id: number) => place(id),
  // Like `PATCH /locations/{id}` with only `metadata`: a merge, key by key.
  mergeLocationMetadata: async (
    id: number,
    pairs: Record<string, string | null>,
  ) => {
    await tick();
    const next = { ...(meta[id] ?? {}) };
    for (const [k, v] of Object.entries(pairs))
      if (v === null || v === "") delete next[k];
      else next[k] = v;
    meta[id] = next;
    return place(id);
  },
  listFaults: async () => [],
  listTransactions: async (q?: Q) => matching(q),
  listSessions: async (q: Q) => ({ data: matching(q), next_cursor: null }),
  listBills: async (q: Q) => ({
    data: matching(q).map(billOf),
    next_cursor: null,
  }),
  getTransaction: async (id: number) => {
    const found = sessions.find((x) => x.id === id);
    if (!found) throw new IvoraError(404, "not_found", "Not found.");
    return found;
  },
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
  const { rows } = await pg.query<{
    location_id: number;
    assigned_at: Date;
    key: string | null;
  }>(
    `select hs.location_id, hs.assigned_at, s.id as key from cpo_host_sites hs
     left join cpo_sites s on s.operator_id = hs.operator_id and s.location_id = hs.location_id
     where hs.operator_id=$1 and hs.host_id=$2`,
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
      // As loadHostAccess reads them: the kit's key of each of the host's sites.
      siteKeys: Object.fromEntries(
        rows.filter((r) => r.key).map((r) => [Number(r.location_id), r.key!]),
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
  // What the kit records when each starts: the checkout its site and that site's host
  // (the real cpo_snapshot_checkout_host), the command the key of the site it was
  // sent at (as cpo_record_command_site does).
  const site = where[station];
  if (site !== null)
    await pg.query("select public.cpo_snapshot_checkout_host($1,$2,$3)", [
      op,
      checkout,
      site,
    ]);
  const command = (
    await pg.query<{ id: string }>(
      `insert into cpo_live_commands(operator_id,request_id,station_id,action,mode,phase,requested_at,site_id)
       values ($1,gen_random_uuid(),$2,'reset','soft','accepted',$3,
         (select id from cpo_sites where operator_id=$1 and location_id=$4)) returning id`,
      [op, station, at, site],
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
  // Both sites have their key, in the kit and on their Ivora location (as after an
  // assignment), next to a key another tool keeps there.
  for (const site of [SITE_A, SITE_B]) {
    const key = await one(
      "insert into cpo_sites(operator_id, location_id) values ($1,$2) returning id",
      [operator, site],
    );
    meta[site] = { cpo_site_id: key, other_tool: `kept-${site}` };
  }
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

  it("a trip that no sweep, event or page saw: the record stays, and host A still sees nothing of host B's stay", async () => {
    // With neither the sweep nor a webhook, the start stays the old one. What happened
    // at host B's site is still not host A's: each row records the site it was at.
    await recordStationSite(watch(), VIA_WEBHOOK);
    const first = (await record(VIA_WEBHOOK)).first_seen_at.getTime();
    await tick();
    where[VIA_WEBHOOK] = SITE_B;
    await activity("w-unseen", VIA_WEBHOOK);
    await tick();
    where[VIA_WEBHOOK] = SITE_A;
    expect((await record(VIA_WEBHOOK)).first_seen_at.getTime()).toBe(first);
    expect(await sees(await hostUser(hostA), VIA_WEBHOOK)).toEqual(NOTHING);
    expect(await sees(await hostUser(hostB), VIA_WEBHOOK)).toEqual(GONE);
    expect(await sees(owner(), VIA_WEBHOOK)).toEqual(all("w-unseen"));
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

// ---- Attribution by site key ----
//
// Ivora copies a location's metadata onto each session and bill when it starts. The
// fake above does the same (charge()), so what a host user sees below is decided by
// the key each row carries, whatever the kit knew about the charger at the time.

describe("attribution by the site key each row carries", () => {
  const KEYED = 31;
  const UNSEEN = 32;
  const AT_C = 33;
  const keyOf = async (site: number) =>
    (
      await pg.query<{ id: string }>(
        "select id from cpo_sites where operator_id=$1 and location_id=$2",
        [operator, site],
      )
    ).rows[0]?.id;
  const watch = (): StationWatchDeps => ({
    ivora,
    stationSites: createSupabaseStationSites(),
    operators: async () => [operator, otherOperator],
  });
  const hosts = (siteKeys: boolean): HostDeps => ({
    store: createSupabaseHostStore(),
    ivora,
    deleteLogin: null,
    siteKeys,
  });
  /** The sessions, bills and running list of one charger, through a staff's client. */
  async function rows(staff: Staff, station: number) {
    const c = forStaff({ ivora }, staff).ivora;
    const of = <T extends { station_id?: number | null }>(list: T[]) =>
      list.filter((x) => x.station_id === station);
    const name = (id: number | null | undefined) =>
      sessions.find((x) => x.id === id)?.name ?? String(id);
    const [listed, bills, txs] = await Promise.all([
      c.listSessions({}),
      c.listBills({}),
      c.listTransactions({}),
    ]);
    return {
      sessions: of(listed.data)
        .map((x) => name(x.id))
        .sort(),
      bills: of(bills.data)
        .map((b) => name(b.transaction_id))
        .sort(),
      transactions: of(txs)
        .map((x) => name(x.id))
        .sort(),
    };
  }
  const each = (...names: string[]) => ({
    sessions: [...names].sort(),
    bills: [...names].sort(),
    transactions: [...names].sort(),
  });
  const idOf = (name: string) => sessions.find((x) => x.name === name)!.id;

  beforeAll(async () => {
    // The owner is a real staff row: the functions that change sites check it.
    await pg.query("insert into auth.users(id, email) values ($1, $2)", [
      base.userId,
      base.email,
    ]);
    await pg.query(
      "insert into cpo_staff(operator_id, user_id, email, role) values ($1,$2,$3,'owner')",
      [operator, base.userId, base.email],
    );
    for (const [site, h] of [
      [SITE_A, hostA],
      [SITE_B, hostB],
    ] as const)
      await pg.query(
        "update cpo_host_sites set host_id=$3, assigned_at='2020-01-01T00:00:00Z' where operator_id=$1 and location_id=$2",
        [operator, site, h],
      );
    where[KEYED] = SITE_A;
    where[UNSEEN] = SITE_A;
    where[STAYS_AT_B] = SITE_B;
  });

  it("A -> B -> A, each move seen by the sweep: every session stays with the site it started at", async () => {
    await recordAllStationSites(watch());
    await tick();
    charge("k-a1", KEYED);
    await activity("k-a1", KEYED);
    where[KEYED] = SITE_B;
    await recordAllStationSites(watch());
    await tick();
    charge("k-b", KEYED);
    await activity("k-b", KEYED);
    // While the charger is at host B's site, B sees its own session only.
    expect(await rows(await hostUser(hostB), KEYED)).toEqual(each("k-b"));
    expect(await rows(await hostUser(hostA), KEYED)).toEqual(each());
    where[KEYED] = SITE_A;
    await recordAllStationSites(watch());
    await tick();
    charge("k-a2", KEYED);
    await activity("k-a2", KEYED);
    // Back at A: host A never gets B's session or bill, by the key they carry.
    const a = await hostUser(hostA);
    expect(await rows(a, KEYED)).toEqual(each("k-a1", "k-a2"));
    expect(await rows(await hostUser(hostB), KEYED)).toEqual(each());
    await expect(
      forStaff({ ivora }, a).ivora.getTransaction(idOf("k-b")),
    ).rejects.toMatchObject({ status: 403 });
    // The kit's own rows: the time window still applies on top (second guard).
    expect(await sees(a, KEYED)).toEqual(all("k-a2"));
    expect(await sees(await hostUser(hostB), KEYED)).toEqual(GONE);
  });

  it("A -> B -> A that no sweep, event or page saw: still nothing of B's stay for A", async () => {
    await recordStationSite(watch(), UNSEEN);
    await tick();
    charge("u-a1", UNSEEN);
    await activity("u-a1", UNSEEN);
    where[UNSEEN] = SITE_B;
    charge("u-b", UNSEEN);
    await activity("u-b", UNSEEN);
    where[UNSEEN] = SITE_A;
    charge("u-a2", UNSEEN);
    await activity("u-a2", UNSEEN);
    // The kit's record never changed, so the time window alone would show it all.
    const a = await hostUser(hostA);
    expect(await rows(a, UNSEEN)).toEqual(each("u-a1", "u-a2"));
    expect(await sees(a, UNSEEN)).toEqual(all("u-a1", "u-a2"));
    await expect(
      forStaff({ ivora }, a).ivora.getTransaction(idOf("u-b")),
    ).rejects.toMatchObject({ status: 403 });
    expect(await rows(await hostUser(hostB), UNSEEN)).toEqual(each());
    expect(await sees(await hostUser(hostB), UNSEEN)).toEqual(GONE);
  });

  it("leaves operator staff as before: every row, with or without a key", async () => {
    expect(await rows(owner(), KEYED)).toEqual(each("k-a1", "k-b", "k-a2"));
    expect(await rows(owner(), UNSEEN)).toEqual(each("u-a1", "u-b", "u-a2"));
    expect(await sees(owner(), KEYED)).toEqual(all("k-a1", "k-b", "k-a2"));
    // The operator's client is the project's own: nothing is filtered by key.
    expect(forStaff({ ivora }, owner()).ivora).toBe(ivora);
  });

  it("writes nothing to Ivora while the Site hosts module is off, and nothing on a page view", async () => {
    SITES[SITE_C] = "Sample Site C";
    meta[SITE_C] = { other_tool: "kept-30", billing_ref: "B-30" };
    where[AT_C] = SITE_C;
    const before = JSON.stringify(meta);
    expect(await assignSite(hosts(false), owner(), SITE_C, hostA)).toEqual({
      siteKey: "missing",
    });
    await expect(writeSiteKeys(hosts(false), owner())).rejects.toThrow(
      HostError,
    );
    // The Hosts page reads and reports; it writes nothing either.
    const page = await loadHosts(hosts(true), owner());
    if (!page.ok) throw new Error(page.error);
    expect(page.sites.find((x) => x.id === SITE_C)?.siteKey).toBe("missing");
    expect(page.sites.find((x) => x.id === SITE_A)?.siteKey).toBe("ok");
    expect(JSON.stringify(meta)).toBe(before);
    // A host user may not ask for the write.
    await expect(
      writeSiteKeys(hosts(true), await hostUser(hostA)),
    ).rejects.toThrow(HostError);
    expect(JSON.stringify(meta)).toBe(before);
  });

  it("hides RFID and roaming sessions at a site without a key, also after the key is written", async () => {
    await recordStationSite(watch(), AT_C);
    await tick();
    // Started by a card or a roaming partner, with no checkout in the kit: the
    // session carries what the location carried, which is no site key.
    charge("c-untagged", AT_C);
    expect(await rows(await hostUser(hostA), AT_C)).toEqual(each());
    // The owner asks for the missing keys on the Hosts page, with the module on.
    expect(await writeSiteKeys(hosts(true), owner())).toEqual({
      ok: 3,
      conflicts: 0,
      failed: 0,
    });
    const key = await keyOf(SITE_C);
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    // Merged: the kit's one pair, and every other key as it was.
    expect(meta[SITE_C]).toEqual({
      other_tool: "kept-30",
      billing_ref: "B-30",
      [SITE_KEY]: key,
    });
    expect(meta[SITE_A].other_tool).toBe("kept-10");
    charge("c-tagged", AT_C);
    // Ivora never changes a copy: the earlier session stays hidden.
    expect(await rows(await hostUser(hostA), AT_C)).toEqual(each("c-tagged"));
    expect(await rows(owner(), AT_C)).toEqual(each("c-untagged", "c-tagged"));
    // Asking again writes nothing.
    const before = JSON.stringify(meta);
    await writeSiteKeys(hosts(true), owner());
    expect(JSON.stringify(meta)).toBe(before);
  });

  it("assigning a site with the module on writes its key first, and only that key", async () => {
    SITES[SITE_D] = "Sample Site D";
    meta[SITE_D] = { other_tool: "kept-40" };
    expect(await assignSite(hosts(true), owner(), SITE_D, hostB)).toEqual({
      siteKey: "ok",
    });
    const key = await keyOf(SITE_D);
    expect(meta[SITE_D]).toEqual({ other_tool: "kept-40", [SITE_KEY]: key });
    // The key is the site's, not the host's: it stays when the site changes hands.
    await assignSite(hosts(true), owner(), SITE_D, hostA);
    await assignSite(hosts(true), owner(), SITE_D, null);
    expect(await keyOf(SITE_D)).toBe(key);
    expect(meta[SITE_D][SITE_KEY]).toBe(key);
    // Nothing in it names a host.
    expect(JSON.stringify(meta)).not.toMatch(/Sample Host|@/);
  });

  it("two writers at once: another tool's key survives, and two site keys end as one conflict", async () => {
    SITES[SITE_E] = "Sample Site E";
    meta[SITE_E] = { other_tool: "kept-50" };
    const mine = "11111111-1111-4111-8111-111111111111";
    const theirs = "22222222-2222-4222-8222-222222222222";
    // Another tool sets its own key while the kit writes: both are kept.
    const [state] = await Promise.all([
      writeSiteKey(ivora, SITE_E, mine, "t1"),
      ivora.mergeLocationMetadata(SITE_E, { billing_ref: "B-50" }, "other"),
    ]);
    expect(state).toBe("ok");
    expect(meta[SITE_E]).toEqual({
      other_tool: "kept-50",
      billing_ref: "B-50",
      [SITE_KEY]: mine,
    });
    // Two installations write different site keys at once. Ivora keeps one value per
    // key, so one of the two is left and nothing else is lost. The installation whose
    // key is not there finds a conflict the next time it reads (every host view reads
    // the locations first), and does not write again.
    delete meta[SITE_E][SITE_KEY];
    await Promise.all([
      writeSiteKey(ivora, SITE_E, mine, "t2"),
      writeSiteKey(ivora, SITE_E, theirs, "t2"),
    ]);
    const left = meta[SITE_E][SITE_KEY];
    expect([mine, theirs]).toContain(left);
    expect(meta[SITE_E]).toEqual({
      other_tool: "kept-50",
      billing_ref: "B-50",
      [SITE_KEY]: left,
    });
    const lost = left === mine ? theirs : mine;
    expect(await writeSiteKey(ivora, SITE_E, lost, "t3")).toBe("conflict");
    expect(await writeSiteKey(ivora, SITE_E, left, "t3")).toBe("ok");
    expect(meta[SITE_E][SITE_KEY]).toBe(left);
    // A location that carries another key is never written to.
    const before = JSON.stringify(meta);
    expect(await writeSiteKey(ivora, SITE_A, mine, "t3")).toBe("conflict");
    expect(JSON.stringify(meta)).toBe(before);
    delete SITES[SITE_E];
    delete meta[SITE_E];
  });

  it("the live client sends only the kit's pair, as a PATCH of the location", async () => {
    const calls: { method: string; url: string; body: unknown; key: string }[] =
      [];
    const client = createLiveClient({
      apiKey: "test-key",
      tenantId: "42",
      baseUrl: "https://api.example.test/v1",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const r = new Request(input, init);
        calls.push({
          method: r.method,
          url: r.url,
          body: r.method === "GET" ? null : await r.json(),
          key: r.headers.get("idempotency-key") ?? "",
        });
        return Response.json({
          id: SITE_A,
          name: "Sample Site A",
          metadata: { [SITE_KEY]: "k" },
        });
      }) as typeof fetch,
    });
    await client.mergeLocationMetadata(
      SITE_A,
      { [SITE_KEY]: "k" },
      "idem-key-1",
    );
    expect(calls).toEqual([
      {
        method: "PATCH",
        url: "https://api.example.test/v1/tenants/42/locations/10",
        body: { metadata: { [SITE_KEY]: "k" } },
        key: "idem-key-1",
      },
    ]);
  });

  it("a site whose location carries another key: hidden from its host, and staff are told", async () => {
    await recordAllStationSites(watch());
    await tick();
    charge("b-ok", STAYS_AT_B);
    await activity("b-ok", STAYS_AT_B);
    const b = await hostUser(hostB);
    expect(await rows(b, STAYS_AT_B)).toEqual(each("b-ok"));
    expect(await sees(b, STAYS_AT_B)).toEqual(all("b-ok"));
    // Someone changes the key on the Ivora location (another installation, or by hand).
    const kept = meta[SITE_B][SITE_KEY];
    meta[SITE_B][SITE_KEY] = "33333333-3333-4333-8333-333333333333";
    charge("b-other", STAYS_AT_B);
    expect(await rows(b, STAYS_AT_B)).toEqual(each());
    expect(await sees(b, STAYS_AT_B)).toEqual(NOTHING);
    // Staff see everything, and the Hosts page says which site is in conflict.
    expect(await rows(owner(), STAYS_AT_B)).toEqual(each("b-ok", "b-other"));
    const page = await loadHosts(hosts(true), owner());
    if (!page.ok) throw new Error(page.error);
    expect(page.sites.find((x) => x.id === SITE_B)?.siteKey).toBe("conflict");
    // The kit does not overwrite it.
    const before = JSON.stringify(meta);
    expect((await writeSiteKeys(hosts(true), owner())).conflicts).toBe(1);
    expect(JSON.stringify(meta)).toBe(before);
    // The same key on two locations (a copied location) is a conflict for both.
    meta[SITE_B][SITE_KEY] = meta[SITE_A][SITE_KEY];
    expect(await rows(await hostUser(hostA), KEYED)).toEqual(each());
    expect(await rows(b, STAYS_AT_B)).toEqual(each());
    meta[SITE_B][SITE_KEY] = kept;
    expect(await rows(b, STAYS_AT_B)).toEqual(each("b-ok"));
    expect(await rows(await hostUser(hostA), KEYED)).toEqual(
      each("k-a1", "k-a2"),
    );
  });

  it("records the site on a new command, and shows a host only commands of their sites", async () => {
    const store = createSupabaseLiveStore();
    const claim = async (name: string, at?: { siteId: number | null }) => {
      const { command } = await store.claim(
        owner(),
        {
          requestId: crypto.randomUUID(),
          stationId: STAYS_AT_B,
          action: "reset",
          connectorId: null,
          transactionId: null,
          mode: "soft",
          confirmedSessions: [],
        },
        at,
      );
      await store.record(operator, command.id, { phase: "accepted" });
      made[name] = { checkout: "", command: command.id };
      return command;
    };
    await tick();
    const here = await claim("c-here", { siteId: SITE_B });
    expect(here.siteId).toBe(await keyOf(SITE_B));
    // A command with no site recorded (an older row, or a site without a key).
    expect((await claim("c-nowhere")).siteId ?? null).toBeNull();
    // One recorded at another site, as after the charger moved here from it.
    const moved = await claim("c-elsewhere", { siteId: SITE_A });
    expect(moved.siteId).toBe(await keyOf(SITE_A));
    const b = await sees(await hostUser(hostB), STAYS_AT_B);
    expect(b.live).toEqual(["b-ok", "c-here"]);
    expect(b.station).toEqual(["b-ok", "c-here"]);
    const o = await sees(owner(), STAYS_AT_B);
    for (const name of ["b-ok", "c-here", "c-nowhere", "c-elsewhere"])
      expect(o.station).toContain(name);
  });

  it("a pending command being re-read: host A's Live page lists again with the same filter (A -> B -> A, no sweep)", async () => {
    const PENDING = 34;
    where[PENDING] = SITE_A;
    await recordStationSite(watch(), PENDING);
    await tick();
    // The charger's stay at host B's site, which no sweep, event or page saw.
    where[PENDING] = SITE_B;
    await activity("p-b", PENDING);
    // A command with no site recorded (an older row, or a site without a key).
    const raw = async (
      name: string,
      phase: string,
      operation: string | null,
    ) => {
      const { rows } = await pg.query<{ id: string }>(
        `insert into cpo_live_commands(operator_id,request_id,station_id,action,mode,phase,operation_id,site_id)
         values ($1,gen_random_uuid(),$2,'reset','soft',$3,$4,
           (select id from cpo_sites where operator_id=$1 and location_id=$5)) returning id`,
        [operator, PENDING, phase, operation, where[PENDING]],
      );
      made[name] = { checkout: "", command: rows[0].id };
    };
    where[PENDING] = null;
    await raw("p-nowhere", "accepted", null);
    // Back at host A's site, where host A sends a command the charger has not
    // answered yet: the page re-reads its operation and lists the commands again.
    where[PENDING] = SITE_A;
    await raw("p-a", "pending", "op-pending-a");
    let status = "dispatching";
    const asked: string[] = [];
    const d: LiveDeps = {
      ...live(),
      ivora: {
        ...ivora,
        getOperation: async (id: string) => {
          asked.push(id);
          return {
            id,
            status,
            result:
              status === "succeeded" ? { charger_status: "Accepted" } : null,
          };
        },
      } as unknown as IvoraClient,
      store: {
        ...live().store,
        record: createSupabaseLiveStore().record,
      } as LiveDeps["store"],
    };
    const shown = async (staff: Staff) => {
      const page = await loadLive(d, staff);
      if (!page.ok) throw new Error(page.error);
      const station = await loadStation(d, staff, PENDING);
      if (!station.ok) throw new Error(station.error);
      const of = (list: { id: string; phase: string }[]) =>
        list.map((c) => `${nameOf("command", c.id)}:${c.phase}`).sort();
      return {
        live: of(page.live.commands.filter((c) => c.stationId === PENDING)),
        station: station.detail ? of(station.detail.commands) : null,
      };
    };
    // The kit's record of the charger never changed, so the time window alone would
    // show host A everything. Only its own command is listed, before and after the
    // re-read, on both pages.
    const a = await hostUser(hostA);
    expect(await shown(a)).toEqual({
      live: ["p-a:pending"],
      station: ["p-a:pending"],
    });
    // The branch under test ran: the pending command's operation was read each time.
    expect(asked).toEqual(["op-pending-a", "op-pending-a"]);
    // Host B, whose site the charger left, has nothing.
    expect(await shown(await hostUser(hostB))).toEqual({
      live: [],
      station: null,
    });
    expect(asked).toHaveLength(2);
    // The answer arrives: it is recorded, and the list read after it is still A's.
    status = "succeeded";
    expect(await shown(a)).toEqual({
      live: ["p-a:accepted"],
      station: ["p-a:accepted"],
    });
    // Operator staff see all three, as before.
    expect((await shown(owner())).station).toEqual([
      "p-a:accepted",
      "p-b:accepted",
      "p-nowhere:accepted",
    ]);
  });

  it("a site handed to another host mid-session: the new host does not get the session still running", async () => {
    const HANDED = 35;
    where[HANDED] = SITE_A;
    await recordStationSite(watch(), HANDED);
    await tick();
    charge("h-running", HANDED, { active: true });
    const nameOfSession = (id: number) =>
      sessions.find((x) => x.id === id)?.name ?? String(id);
    const running = async (staff: Staff) => {
      const page = await loadLive(live(), staff);
      if (!page.ok) throw new Error(page.error);
      const station = await loadStation(live(), staff, HANDED);
      if (!station.ok) throw new Error(station.error);
      return {
        live: page.live.sessions
          .filter((x) => x.stationId === HANDED)
          .map((x) => nameOfSession(x.id))
          .sort(),
        station:
          station.detail?.recent.map((x) => nameOfSession(x.id)).sort() ?? null,
        charging: page.live.counts.charging,
      };
    };
    const assign = (hostId: string, at: string) =>
      pg.query(
        `update cpo_host_sites set host_id=$3, assigned_at=${at} where operator_id=$1 and location_id=$2`,
        [operator, SITE_A, hostId],
      );
    expect(await running(await hostUser(hostA))).toMatchObject({
      live: ["h-running"],
      station: ["h-running"],
    });
    await tick();
    // The operator hands site A to host B. The site keeps its key, so the session
    // carries the key of a site that is now host B's; only its start says whose it was.
    await assign(hostB, "now()");
    try {
      const b = await hostUser(hostB);
      expect(b.host!.siteKeys?.[SITE_A]).toBe(await keyOf(SITE_A));
      const before = await running(b);
      expect(before).toMatchObject({ live: [], station: [] });
      await tick();
      charge("h-new", HANDED, { active: true });
      const after = await running(b);
      expect(after).toMatchObject({ live: ["h-new"], station: ["h-new"] });
      // The count of sessions charging follows what is listed.
      expect(after.charging).toBe(before.charging + 1);
      // Host A no longer has the site at all; operator staff see both.
      expect(await running(await hostUser(hostA))).toMatchObject({
        live: [],
        station: null,
      });
      expect(await running(owner())).toMatchObject({
        live: ["h-new", "h-running"],
        station: ["h-new", "h-running"],
      });
    } finally {
      await assign(hostA, "'2020-01-01T00:00:00Z'");
      for (const s of sessions)
        if (s.station_id === HANDED) {
          s.active = false;
          s.ended_at = s.started_at;
        }
    }
  });

  it("records the site key of a tracked session, and closes the new objects to browser roles", async () => {
    await pg.query(
      "select public.cpo_track_session_at(9001, $1, 1, 1, 'x', now(), null, null, true, $2)",
      [STAYS_AT_B, "key-of-site"],
    );
    const { rows: tracked } = await pg.query<{ site_key: string | null }>(
      "select site_key from cpo_active_sessions where transaction_id = 9001",
    );
    expect(tracked[0].site_key).toBe("key-of-site");
    await pg.query(
      "delete from cpo_active_sessions where transaction_id = 9001",
    );
    for (const role of ["anon", "authenticated"]) {
      await pg.exec(`set role ${role}`);
      try {
        for (const sql of [
          "select * from cpo_sites",
          `select public.cpo_ensure_site('${operator}', '${base.userId}', 10)`,
          `select public.cpo_record_command_site('${operator}', gen_random_uuid(), 10)`,
          `select * from public.cpo_host_report_totals('${operator}', '${hostA}', '{10}', '{7}', array[now()], now(), now(), null, null)`,
        ])
          await expect(pg.query(sql)).rejects.toThrow(/permission denied/);
      } finally {
        await pg.exec("reset role");
      }
    }
    // Only an owner or manager gets a site its key.
    await expect(
      pg.query("select public.cpo_ensure_site($1, gen_random_uuid(), 10)", [
        operator,
      ]),
    ).rejects.toThrow(/cpo_not_allowed/);
  });
});
