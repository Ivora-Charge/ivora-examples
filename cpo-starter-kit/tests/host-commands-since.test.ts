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

// SQD-212: a host user's "recent commands" are cut at each charger's start with a
// PostgREST `or=(and(station_id.eq.N,requested_at.gte.T),...)` filter built in
// lib/server/live/supabase.ts. Here the real supabase-js client builds the request,
// the exact query string is asserted, and the request is then answered by an in-process
// Postgres (PGlite) holding the real cpo_live_commands table, with PostgREST's filter
// grammar (eq, gte, or, and) translated to SQL, so the rows that come back are the rows
// the filter really lets through. Checkouts' rule (coalesce(session_started_at,
// created_at)) is tested in host-history-rpc.test.ts against the real report functions.

vi.mock("next/headers", () => ({
  cookies: async () => ({ getAll: () => [], set: () => undefined }),
  headers: async () => new Headers(),
}));

import { createSupabaseLiveStore } from "@/lib/server/live/supabase";

let pg: PGlite;
let operator: string;
let otherOperator: string;
const urls: URL[] = [];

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

async function answer(url: URL) {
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
  return rows.map((r) =>
    Object.fromEntries(
      Object.entries(r).map(([k, v]) => [
        k,
        v instanceof Date ? v.toISOString() : v,
      ]),
    ),
  );
}

async function insert(op: string, station: number, at: string) {
  const { rows } = await pg.query<{ id: string }>(
    `insert into cpo_live_commands(operator_id,request_id,station_id,action,mode,phase,requested_at)
     values ($1,gen_random_uuid(),$2,'reset','soft','accepted',$3) returning id`,
    [op, station, at],
  );
  return rows[0].id;
}

const T = (iso: string) => Date.parse(iso);
const ids: Record<string, string> = {};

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
  const op = async (name: string) =>
    (
      await pg.query<{ id: string }>(
        "insert into cpo_operators(name) values ($1) returning id",
        [name],
      )
    ).rows[0].id;
  operator = await op("Sample Operator");
  otherOperator = await op("Other Operator");
  // Charger 7 starts for the host on Oct 10, charger 8 on Oct 20; charger 9 is not theirs.
  ids.before7 = await insert(operator, 7, "2026-10-05T10:00:00Z");
  ids.after7 = await insert(operator, 7, "2026-10-12T10:00:00Z");
  ids.at7 = await insert(operator, 7, "2026-10-10T00:00:00Z");
  ids.before8 = await insert(operator, 8, "2026-10-12T10:00:00Z"); // after 7's start, before 8's
  ids.after8 = await insert(operator, 8, "2026-10-21T10:00:00Z");
  ids.other9 = await insert(operator, 9, "2026-10-25T10:00:00Z");
  ids.otherOperator7 = await insert(otherOperator, 7, "2026-10-25T10:00:00Z");
}, 30_000);

afterAll(async () => {
  await pg?.close();
});

beforeEach(() => {
  urls.length = 0;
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
      const url = new URL(new Request(input, init).url);
      urls.push(url);
      try {
        return Response.json(await answer(url));
      } catch (e) {
        // PostgREST answers a Postgres error as a 400 with the error's text.
        return Response.json(
          { code: "22P02", message: (e as Error).message },
          { status: 400 },
        );
      }
    }),
  );
});

type Options = Parameters<
  ReturnType<typeof createSupabaseLiveStore>["listCommands"]
>[1];
const list = async (o: Options) =>
  (await createSupabaseLiveStore().listCommands(operator, o)).map((c) => c.id);
const named = (...n: string[]) => n.map((k) => ids[k]).sort();

describe("a host user's recent commands, through PostgREST's filter", () => {
  it("sends one exact per-charger filter next to the operator's own", async () => {
    await list({
      since: { 7: T("2026-10-10T00:00:00Z"), 8: T("2026-10-20T00:00:00Z") },
    });
    const q = urls[0].searchParams;
    expect(q.get("operator_id")).toBe(`eq.${operator}`);
    expect(q.get("or")).toBe(
      "(and(station_id.eq.7,requested_at.gte.2026-10-10T00:00:00.000Z),and(station_id.eq.8,requested_at.gte.2026-10-20T00:00:00.000Z))",
    );
  });

  it("hides commands before a charger's start, shows those from it on, and never another charger's", async () => {
    const got = await list({
      since: { 7: T("2026-10-10T00:00:00Z"), 8: T("2026-10-20T00:00:00Z") },
    });
    // The start itself counts (>=); charger 8's Oct 12 command is before 8's own
    // start even though it is after charger 7's; charger 9 has no entry: hidden.
    expect(got.slice().sort()).toEqual(named("after7", "at7", "after8"));
    expect(got).not.toContain(ids.other9);
    expect(got).not.toContain(ids.otherOperator7);
  });

  it("narrows to one charger with a start, and an unlisted charger shows nothing", async () => {
    const since = { 7: T("2026-10-10T00:00:00Z") };
    expect((await list({ stationId: 7, since })).sort()).toEqual(
      named("after7", "at7"),
    );
    expect(await list({ stationId: 8, since })).toEqual([]);
  });

  it("keeps operator staff whole: no since, no filter", async () => {
    const got = await list({});
    expect(urls[0].searchParams.has("or")).toBe(false);
    expect(got.slice().sort()).toEqual(
      named("before7", "after7", "at7", "before8", "after8", "other9"),
    );
    expect(got).not.toContain(ids.otherOperator7);
  });

  it("fails closed for an empty start map or one with only unreadable times, without a request", async () => {
    expect(await list({ since: {} })).toEqual([]);
    expect(await list({ since: { 7: NaN } })).toEqual([]);
    expect(await list({ since: { 7: Infinity, 8: -Infinity } })).toEqual([]);
    expect(await list({ stationId: 7, since: {} })).toEqual([]);
    expect(urls).toHaveLength(0);
  });

  it("drops a charger whose start is unreadable and keeps the others' filter", async () => {
    const got = await list({ since: { 7: NaN, 8: T("2026-10-20T00:00:00Z") } });
    expect(urls[0].searchParams.get("or")).toBe(
      "(and(station_id.eq.8,requested_at.gte.2026-10-20T00:00:00.000Z))",
    );
    expect(got).toEqual([ids.after8]);
  });

  it("refuses a start outside the date range instead of sending an open filter", async () => {
    await expect(list({ since: { 7: 1e20 } })).rejects.toThrow();
    expect(urls).toHaveLength(0);
  });

  it("errors, not leaks, on a charger key that is not a number", async () => {
    // The filter text carries station_id.eq.NaN; Postgres refuses it as a bigint.
    await expect(
      list({
        since: { abc: T("2026-10-10T00:00:00Z") } as unknown as Record<
          number,
          number
        >,
      }),
    ).rejects.toThrow();
  });
});
