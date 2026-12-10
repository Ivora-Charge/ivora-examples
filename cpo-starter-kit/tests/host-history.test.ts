import { beforeEach, describe, expect, it, vi } from "vitest";

// Network mode, live stores: a host user's report history starts when each site was
// assigned to their host, on every report view and the export (SQD-98), and fault
// emails go only to the hosts of the operator a charger belongs to now. Supabase is a
// small in-memory fake at the client boundary: no network, no real credentials.

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  rpcs: [] as { name: string; args: Row }[],
  rpc: (() => []) as (name: string, args: Row) => unknown,
}));

/** A query on one table: select, eq and is filters, awaited as { data, error }. */
function query(table: string) {
  const filters: ((r: Row) => boolean)[] = [];
  const rows = () =>
    (db.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
  const q = {
    select: () => q,
    eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), q),
    is: (k: string, v: unknown) => (
      filters.push((r) => (r[k] ?? null) === v),
      q
    ),
    maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
    then: (ok: (v: { data: Row[]; error: null }) => unknown) =>
      Promise.resolve({ data: rows(), error: null }).then(ok),
  };
  return q;
}

const fake = {
  from: query,
  rpc: async (name: string, args: Row) => {
    db.rpcs.push({ name, args });
    return { data: db.rpc(name, args), error: null };
  },
};

vi.mock("@/lib/server/supabase", () => ({
  serviceClient: () => fake,
  sessionClient: () => fake,
}));

import { NO_PERMISSIONS } from "@/lib/hosts";
import { HOST_ROLE } from "@/lib/roles";
import {
  createSupabaseHostStore,
  loadHostAccess,
} from "@/lib/server/hosts/supabase";
import type { Bill, IvoraClient, SessionListItem } from "@/lib/server/ivora";
import {
  afterSince,
  loadIvoraBills,
  loadIvoraSessions,
  loadReportsContext,
  loadSessions,
  reportFilter,
  sessionsCsv,
  type ReportsDeps,
} from "@/lib/server/reports";
import { createSupabaseReportsStore } from "@/lib/server/reports/supabase";
import { narrow } from "@/lib/server/scope";
import type { Staff } from "@/lib/server/team/types";

const NOW = Date.parse("2026-10-21T15:30:00Z");
const OP = "op-1";
const HOST = "host-1";
// Site 10 (charger 7) moved to the host on Oct 10; site 20 (charger 8) on Sep 1.
// Site 30 (charger 9) is another host's.
const SINCE_7 = Date.parse("2026-10-10T00:00:00Z");
const SINCE_8 = Date.parse("2026-09-01T00:00:00Z");

const session = (id: number, station: number, at: string): SessionListItem =>
  ({
    id,
    station_id: station,
    started_at: at,
    ended_at: at,
    active: false,
  }) as SessionListItem;
const bill = (id: string, station: number, at: string): Bill =>
  ({
    id,
    station_id: station,
    created_at: at,
    status: "final",
    currency: "USD",
    total_minor: 500,
  }) as Bill;

function fakeIvora() {
  const calls = { sessions: [] as Row[], bills: [] as Row[] };
  const client = {
    mode: "live",
    listAllStations: async () => ({
      data: [
        { id: 7, name: "Charger 7", location_id: 10 },
        { id: 8, name: "Charger 8", location_id: 20 },
        { id: 9, name: "Charger 9", location_id: 30 },
      ],
      truncated: false,
    }),
    listAllLocations: async () => ({
      data: [
        { id: 10, name: "Site 10", time_zone: "UTC" },
        { id: 20, name: "Site 20", time_zone: "UTC" },
        { id: 30, name: "Site 30", time_zone: "UTC" },
      ],
      truncated: false,
    }),
    listSessions: async (q: Row) => {
      calls.sessions.push(q);
      return {
        data: [
          session(1, 7, "2026-10-12T10:00:00Z"), // after the assignment
          session(2, 7, "2026-10-05T10:00:00Z"), // before: the previous host's
          session(3, 8, "2026-10-05T10:00:00Z"), // after charger 8's assignment
          session(4, 9, "2026-10-12T10:00:00Z"), // another host's charger
        ],
        next_cursor: null,
      };
    },
    listBills: async (q: Row) => {
      calls.bills.push(q);
      return {
        data: [
          bill("b1", 7, "2026-10-12T10:00:00Z"),
          bill("b2", 7, "2026-10-05T10:00:00Z"),
          bill("b3", 8, "2026-10-05T10:00:00Z"),
          bill("b4", 9, "2026-10-12T10:00:00Z"),
        ],
        next_cursor: null,
      };
    },
  } as unknown as IvoraClient;
  return { client, calls };
}

const params = (o: Record<string, string>) => ({
  get: (k: string) => o[k] ?? null,
});

beforeEach(() => {
  db.tables = {};
  db.rpcs = [];
  db.rpc = () => [];
});

describe("a host user's report history starts at each site's assignment", () => {
  /** The host user as the server builds them: their host read by loadHostAccess. */
  async function hostUser(): Promise<Staff> {
    db.tables.cpo_hosts = [
      {
        id: HOST,
        operator_id: OP,
        name: "Sample Host",
        archived_at: null,
        can_edit_prices: false,
        can_control: false,
        can_sessions: false,
        can_invite: false,
        fault_emails: false,
      },
    ];
    db.tables.cpo_host_sites = [
      {
        operator_id: OP,
        host_id: HOST,
        location_id: 10,
        assigned_at: new Date(SINCE_7).toISOString(),
      },
      {
        operator_id: OP,
        host_id: HOST,
        location_id: 20,
        assigned_at: new Date(SINCE_8).toISOString(),
      },
      {
        operator_id: OP,
        host_id: "host-2",
        location_id: 30,
        assigned_at: "2026-01-01T00:00:00Z",
      },
    ];
    const host = await loadHostAccess(fake as never, OP, HOST);
    expect(host?.siteIds.sort()).toEqual([10, 20]);
    expect(host?.permissions).toEqual(NO_PERMISSIONS);
    return {
      userId: "00000000-0000-4000-8000-0000000000h1",
      email: "host-user@example.com",
      role: HOST_ROLE,
      operatorId: OP,
      operatorName: "Sample Operator",
      demo: false,
      host,
    };
  }

  function deps(ivora: IvoraClient): ReportsDeps {
    return {
      ivora,
      company: { load: async () => Promise.reject(new Error("no profile")) },
      store: createSupabaseReportsStore(() => NOW),
      now: () => NOW,
    };
  }

  it("wires loadHostAccess's assignment times into every view and the export", async () => {
    const me = await hostUser();
    const { client, calls } = fakeIvora();
    // As the Reports page does: narrow first, then the context.
    const { d } = narrow(deps(client), me, null);
    const r = await loadReportsContext(d, me, params({ period: "90d" }));
    if (!r.ok) throw new Error(r.error);
    const c = r.context;
    expect(c.stationIds?.sort()).toEqual([7, 8]);
    expect(c.stationSince).toEqual({ 7: SINCE_7, 8: SINCE_8 });

    // Your sessions: the kit's report functions get the start of each charger.
    db.rpc = (name) =>
      name === "cpo_report_totals_at" ? { checkouts: 0 } : [];
    const sessions = await loadSessions(d, reportFilter(me, c), 1, c.places);
    expect(sessions.ok).toBe(true);
    const report = db.rpcs.filter((x) => x.name.startsWith("cpo_report_"));
    expect(report.map((x) => x.name).sort()).toEqual([
      "cpo_report_checkouts_at",
      "cpo_report_totals_at",
    ]);
    for (const { args } of report) {
      const ids = args.p_station_ids as number[];
      expect(
        (args.p_station_since as string[]).map((s) => Date.parse(s)),
      ).toEqual(ids.map((id) => (id === 7 ? SINCE_7 : SINCE_8)));
    }

    // The CSV export, as the export route builds its filter.
    db.rpcs = [];
    const csv = await sessionsCsv(d, reportFilter(me, c), c.places, {
      startedAt: NOW,
    });
    expect(csv.ok).toBe(true);
    if (csv.ok) await new Response(csv.body).text();
    const exported = db.rpcs.find((x) => x.name === "cpo_report_checkouts_at");
    expect(exported?.args.p_station_since).toHaveLength(2);

    // All sessions and Bills: Ivora's lists, cut per charger, read from the earliest.
    const all = await loadIvoraSessions(
      d,
      c.query,
      c.places,
      null,
      c.stationSince,
    );
    expect(all.ok && all.rows.map((x) => x.id)).toEqual([1, 3]);
    expect(calls.sessions[0].started_from).toBe(
      new Date(SINCE_8).toISOString(),
    );
    const bills = await loadIvoraBills(d, c.query, null, c.stationSince);
    expect(bills.ok && bills.bills.map((x) => x.id)).toEqual(["b1", "b3"]);
    expect(calls.bills[0].created_from).toBe(new Date(SINCE_8).toISOString());
  });

  it("starts a one-charger list at that charger's assignment, and skips Ivora when it is after the period", async () => {
    const me = await hostUser();
    const { client, calls } = fakeIvora();
    const { d } = narrow(deps(client), me, null);
    const r = await loadReportsContext(
      d,
      me,
      params({ period: "90d", station: "7" }),
    );
    if (!r.ok) throw new Error(r.error);
    const c = r.context;
    await loadIvoraSessions(d, c.query, c.places, null, c.stationSince);
    expect(calls.sessions[0].started_from).toBe(
      new Date(SINCE_7).toISOString(),
    );
    // A period that ended before the charger's site was the host's: nothing, no read.
    const early = { ...c.query, toMs: SINCE_7 - 1 };
    const none = await loadIvoraBills(d, early, null, c.stationSince);
    expect(none).toEqual({ ok: true, bills: [], next: null });
    expect(calls.bills).toHaveLength(0);
  });

  it("leaves operator staff's lists whole", async () => {
    const { client, calls } = fakeIvora();
    const owner: Staff = {
      userId: "00000000-0000-4000-8000-0000000000o1",
      email: "owner@example.com",
      role: "owner",
      operatorId: OP,
      operatorName: "Sample Operator",
      demo: false,
    };
    const r = await loadReportsContext(
      deps(client),
      owner,
      params({ period: "90d" }),
    );
    if (!r.ok) throw new Error(r.error);
    expect(r.context.stationSince).toBeNull();
    const all = await loadIvoraSessions(
      deps(client),
      r.context.query,
      r.context.places,
      null,
      r.context.stationSince,
    );
    expect(all.ok && all.rows.map((x) => x.id)).toEqual([1, 2, 3, 4]);
    expect(calls.sessions[0].started_from).toBe(
      new Date(r.context.query.fromMs).toISOString(),
    );
  });

  it("keeps a row only from its charger's start", () => {
    const since = { 7: SINCE_7 };
    expect(afterSince(null, 7, "2000-01-01T00:00:00Z")).toBe(true);
    expect(afterSince(since, 7, "2026-10-09T23:59:59Z")).toBe(false);
    expect(afterSince(since, 7, "2026-10-10T00:00:00Z")).toBe(true);
    expect(afterSince(since, 7, null)).toBe(false);
    // A charger without a start has no limit, as in the report functions.
    expect(afterSince(since, 8, "2000-01-01T00:00:00Z")).toBe(true);
  });
});

describe("fault-email recipients", () => {
  const recipient = (operator: string) => ({
    operator_id: operator,
    host_id: `${operator}-host`,
    host_name: "Sample Host",
    user_id: "00000000-0000-4000-8000-0000000000h1",
    email: `${operator}@example.com`,
  });
  beforeEach(() => {
    db.rpc = (name, args) =>
      name === "cpo_host_fault_recipients"
        ? [recipient(String(args.p_operator_id))]
        : [];
    db.tables.cpo_operators = [{ id: "op-old" }, { id: "op-new" }];
  });
  const asked = () =>
    db.rpcs
      .filter((x) => x.name === "cpo_host_fault_recipients")
      .map((x) => x.args.p_operator_id);

  it("ignores a removed charger record: only the operator that has the charger now", async () => {
    db.tables.cpo_chargers = [
      {
        station_id: 7,
        operator_id: "op-old",
        removed_at: "2026-09-01T00:00:00Z",
      },
      { station_id: 7, operator_id: "op-new", removed_at: null },
    ];
    const r = await createSupabaseHostStore().faultRecipients(10, 7);
    expect(asked()).toEqual(["op-new"]);
    expect(r.map((x) => x.email)).toEqual(["op-new@example.com"]);
  });

  it("falls back to every operator when the charger has only removed records", async () => {
    db.tables.cpo_chargers = [
      {
        station_id: 7,
        operator_id: "op-old",
        removed_at: "2026-09-01T00:00:00Z",
      },
    ];
    await createSupabaseHostStore().faultRecipients(10, 7);
    expect(asked()).toEqual(["op-old", "op-new"]);
  });
});
