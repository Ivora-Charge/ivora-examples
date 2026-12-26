import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

// SQD-209: the host-history report arguments go through the real report functions,
// not a mocked RPC. The Supabase client's rpc() is replaced by one that calls the
// function in an in-process Postgres (PGlite) by argument name, as PostgREST does, so
// "infinity" inside a timestamptz[] and the session-start rule are checked for real.

let pg: PGlite;

vi.mock("@/lib/server/supabase", () => ({
  serviceClient: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      const keys = Object.keys(args);
      const sql = `select * from public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")})`;
      const { rows } = await pg.query<Record<string, unknown>>(
        sql,
        keys.map((k) => args[k]),
      );
      // PostgREST returns timestamps as text and a scalar function's value as is.
      const plain = rows.map((r) =>
        Object.fromEntries(
          Object.entries(r).map(([k, v]) => [
            k,
            v instanceof Date ? v.toISOString() : v,
          ]),
        ),
      );
      const scalar =
        name === "cpo_report_totals_at" || name === "cpo_host_report_totals";
      return {
        data: scalar ? (plain[0][name] ?? plain[0]) : plain,
        error: null,
      };
    },
  }),
}));

import { createSupabaseReportsStore } from "@/lib/server/reports/supabase";
import type { ReportFilter, ReportTotals } from "@/lib/server/reports/types";

const ASSIGNED = Date.parse("2026-10-10T00:00:00Z");
let operator: string;
let host: string;
/** The host's site: every checkout here records it and the host (cpo_checkout_hosts). */
const SITE = 10;

async function checkout(o: {
  station: number;
  tapped: string;
  started: string | null;
  captured: number;
}) {
  const { rows } = await pg.query<{ id: string }>(
    `insert into cpo_checkouts(operator_id,request_id,kind,sticker_code,station_id,connector_id,tariff_id,hold_minor,currency,phase,created_at,session_started_at,captured_minor,final_minor)
     values ($1,gen_random_uuid(),'paid','ABCD2345',$2,$3,9401,10000,'USD','settled',$4,$5,$6,$6) returning id`,
    [operator, o.station, o.station * 10 + 1, o.tapped, o.started, o.captured],
  );
  await pg.query(
    "insert into cpo_checkout_hosts(checkout_id,operator_id,location_id,host_id) values ($1,$2,$3,$4)",
    [rows[0].id, operator, SITE, host],
  );
}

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
  operator = (
    await pg.query<{ id: string }>(
      "insert into cpo_operators(name) values ('Sample Operator') returning id",
    )
  ).rows[0].id;
  host = (
    await pg.query<{ id: string }>(
      "insert into cpo_hosts(operator_id,name) values ($1,'Sample Host') returning id",
      [operator],
    )
  ).rows[0].id;
  // Charger 7 was assigned on Oct 10; charger 8 has no recorded assignment.
  const rows = [
    // Before the assignment: hidden.
    [7, "2026-10-05T10:00:00Z", "2026-10-05T10:01:00Z", 100],
    // Tapped before, session started after: shown.
    [7, "2026-10-09T23:58:00Z", "2026-10-10T00:02:00Z", 200],
    // Tapped and started before: hidden.
    [7, "2026-10-09T23:58:00Z", "2026-10-09T23:59:00Z", 400],
    // Details not read yet: counted by the tap, hidden.
    [7, "2026-10-09T23:59:00Z", null, 800],
    // After, details not read: shown.
    [7, "2026-10-12T10:00:00Z", null, 1600],
    [8, "2026-10-12T10:00:00Z", "2026-10-12T10:01:00Z", 3200],
  ] as const;
  for (const [station, tapped, started, captured] of rows)
    await checkout({ station, tapped, started, captured });
}, 30_000);

afterAll(async () => {
  await pg?.close();
});

const filter = (o: Partial<ReportFilter>): ReportFilter => ({
  operatorId: operator,
  stationIds: [7, 8],
  stationSince: { 7: ASSIGNED },
  host: { id: host, locationIds: [SITE] },
  fromMs: Date.parse("2026-10-01T00:00:00Z"),
  toMs: Date.parse("2026-11-01T00:00:00Z"),
  stationId: null,
  status: "all",
  ...o,
});
const captured = (t: ReportTotals) =>
  t.currencies.reduce((n, c) => n + c.capturedMinor, 0);

describe("host history through the real report functions", () => {
  const store = createSupabaseReportsStore(() => ASSIGNED);

  it('reads "infinity" in the start array as no history for that charger', async () => {
    // Charger 8 has no entry: the app sends "infinity", the database matches nothing.
    const t = await store.totals(filter({}));
    expect(t.checkouts).toBe(2);
    const rows = await store.list(filter({}), { limit: 50 });
    expect(rows.map((r) => r.stationId)).toEqual([7, 7]);
  });

  it("counts a host user's sessions from the session's start, not the tap", async () => {
    const rows = await store.list(filter({ stationIds: [7] }), { limit: 50 });
    expect(rows.map((r) => r.createdAt).sort()).toEqual([
      "2026-10-09T23:58:00.000Z", // tapped before, started after
      "2026-10-12T10:00:00.000Z",
    ]);
    const t = await store.totals(filter({ stationIds: [7] }));
    expect(t.checkouts).toBe(2);
    expect(captured(t)).toBe(200 + 1600);
  });

  it("keeps operator staff whole, and money moves only with the date filter", async () => {
    const whole = await store.totals(filter({ stationSince: null }));
    expect(whole.checkouts).toBe(6);
    expect(captured(whole)).toBe(100 + 200 + 400 + 800 + 1600 + 3200);
    // The period filter still moves by the tap.
    const later = await store.totals(
      filter({
        stationSince: null,
        fromMs: Date.parse("2026-10-12T00:00:00Z"),
      }),
    );
    expect(captured(later)).toBe(1600 + 3200);
  });
});
