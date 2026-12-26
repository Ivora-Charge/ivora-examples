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
    in: (k: string, v: unknown[]) => (filters.push((r) => v.includes(r[k])), q),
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
import { createDemoStationSites } from "@/lib/server/hosts/station-sites";
import { HOST_ROLE } from "@/lib/roles";
import {
  createSupabaseHostStore,
  loadHostAccess,
} from "@/lib/server/hosts/supabase";
import {
  IvoraError,
  type Bill,
  type IvoraClient,
  type SessionListItem,
} from "@/lib/server/ivora";
import {
  afterSince,
  BILL_LEAD_MS,
  loadIvoraBills,
  loadIvoraSessions,
  loadReportsContext,
  loadSessions,
  reportFilter,
  sessionsCsv,
  type ReportQuery,
  type ReportsDeps,
} from "@/lib/server/reports";
import { loadStation, type LiveDeps } from "@/lib/server/live/service";
import { createSupabaseReportsStore } from "@/lib/server/reports/supabase";
import { narrow } from "@/lib/server/scope";
import type { Staff } from "@/lib/server/team/types";

const NOW = Date.parse("2026-10-21T15:30:00Z");
const OP = "op-1";
const HOST = "00000000-0000-4000-8000-0000000000a1";
// The kit's site keys: what each site's Ivora location carries as cpo_site_id, and
// what Ivora copies onto the sessions and bills that start there.
const KEY_10 = "00000000-0000-4000-8000-000000000010";
const KEY_20 = "00000000-0000-4000-8000-000000000020";
const KEY_OF: Record<number, string> = { 10: KEY_10, 20: KEY_20, 30: "other" };
const SITE_OF: Record<number, number> = { 7: 10, 8: 20, 9: 30 };
const carried = (station: number) => ({
  cpo_site_id: KEY_OF[SITE_OF[station]],
});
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
    location_metadata: carried(station),
  }) as unknown as SessionListItem;
const bill = (id: string, station: number, at: string): Bill =>
  ({
    id,
    station_id: station,
    created_at: at,
    status: "final",
    currency: "USD",
    total_minor: 500,
    location_metadata: carried(station),
  }) as unknown as Bill;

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
        { id: 10, name: "Site 10", time_zone: "UTC", metadata: carried(7) },
        { id: 20, name: "Site 20", time_zone: "UTC", metadata: carried(8) },
        { id: 30, name: "Site 30", time_zone: "UTC", metadata: carried(9) },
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
    db.tables.cpo_sites = [
      { operator_id: OP, location_id: 10, id: KEY_10 },
      { operator_id: OP, location_id: 20, id: KEY_20 },
      { operator_id: OP, location_id: 30, id: "other" },
      { operator_id: "op-2", location_id: 10, id: "another-operator" },
    ];
    const host = await loadHostAccess(fake as never, OP, HOST);
    expect(host?.siteIds.sort()).toEqual([10, 20]);
    // Only their own sites' keys, of their own operator.
    expect(host?.siteKeys).toEqual({ 10: KEY_10, 20: KEY_20 });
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
      // Every charger has been at its site from the start (station-moves.test.ts
      // covers the moves).
      stationSites: createDemoStationSites(),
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
      name === "cpo_host_report_totals" ? { checkouts: 0 } : [];
    const sessions = await loadSessions(d, reportFilter(me, c), 1, c.places);
    expect(sessions.ok).toBe(true);
    // A host user's lists go through the host functions only, with their host and
    // its sites in order.
    const report = db.rpcs.filter((x) => /^cpo_(host_)?report_/.test(x.name));
    expect(report.map((x) => x.name).sort()).toEqual([
      "cpo_host_report_checkouts",
      "cpo_host_report_totals",
    ]);
    for (const { args } of report) {
      expect(args.p_host_id).toBe(HOST);
      expect((args.p_location_ids as number[]).sort()).toEqual([10, 20]);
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
    const exported = db.rpcs.find(
      (x) => x.name === "cpo_host_report_checkouts",
    );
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
    expect(calls.bills[0].created_from).toBe(
      new Date(SINCE_8 - BILL_LEAD_MS).toISOString(),
    );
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
    const early = { ...c.query, toMs: SINCE_7 - BILL_LEAD_MS };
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
    // A charger without a start shows nothing.
    expect(afterSince(since, 8, "2026-10-12T00:00:00Z")).toBe(false);
  });
});

describe("what a charger without an assignment time shows a host user", () => {
  const filter = {
    operatorId: OP,
    stationIds: [7, 8],
    stationSince: { 7: SINCE_7 },
    host: { id: HOST, locationIds: [10] },
    fromMs: 0,
    toMs: NOW,
    stationId: null,
    status: "all" as const,
  };

  it("asks the report functions for none of its checkouts", async () => {
    db.rpc = (name) =>
      name === "cpo_host_report_totals" ? { checkouts: 0 } : [];
    const store = createSupabaseReportsStore(() => NOW);
    await store.totals(filter);
    await store.list(filter, { limit: 10 });
    expect(db.rpcs.map((x) => x.args.p_station_since)).toEqual([
      [new Date(SINCE_7).toISOString(), "infinity"],
      [new Date(SINCE_7).toISOString(), "infinity"],
    ]);
  });

  it("asks the database for nothing without a host or a site in order", async () => {
    const store = createSupabaseReportsStore(() => NOW);
    for (const host of [
      undefined,
      null,
      { id: HOST, locationIds: [] },
      { id: "", locationIds: [10] },
    ]) {
      expect(await store.list({ ...filter, host }, { limit: 10 })).toEqual([]);
      expect((await store.totals({ ...filter, host })).checkouts).toBe(0);
    }
    expect(db.rpcs).toEqual([]);
  });

  it("limits a host user's filter even when no start times were passed", () => {
    const staff = { role: HOST_ROLE, operatorId: OP } as Staff;
    const query = { fromMs: 0, toMs: NOW, stationId: null, status: "all" };
    const context = { query, stationIds: [7] } as unknown as Parameters<
      typeof reportFilter
    >[1];
    expect(reportFilter(staff, context).stationSince).toEqual({});
    // And to their host's sites in order: none were passed, so none.
    expect(reportFilter(staff, context).host).toEqual({
      id: "",
      locationIds: [],
    });
    expect(reportFilter({ ...staff, role: "owner" }, context).host).toBeNull();
    expect(
      reportFilter({ ...staff, role: "owner" }, context).stationSince,
    ).toBeNull();
  });
});

describe("bills are dated by their session's start", () => {
  it("leaves out a bill of a session that spans the reassignment", async () => {
    const reads: number[] = [];
    // Bill ID, bill created, session started. The assignment is Oct 10 00:00.
    const made: [string, string, string | null][] = [
      ["spans", "2026-10-10T01:00:00Z", "2026-10-09T23:00:00Z"],
      ["after", "2026-10-10T02:00:00Z", "2026-10-10T02:01:00Z"],
      ["tapped-before", "2026-10-09T23:59:00Z", "2026-10-10T00:01:00Z"],
      ["no-session", "2026-10-10T03:00:00Z", null],
      ["no-session-before", "2026-10-09T03:00:00Z", null],
      ["session-gone", "2026-10-11T00:00:00Z", "gone"],
    ];
    const asked: Row[] = [];
    const ivora = {
      listBills: async (q: Row) => {
        asked.push(q);
        return {
          data: made.map(([id, at, started], n) => ({
            ...bill(id, 7, at),
            transaction_id: started === null ? null : n,
          })),
          next_cursor: null,
        };
      },
      getTransaction: async (id: number) => {
        reads.push(id);
        if (made[id][2] === "gone")
          throw new IvoraError(404, "not_found", "Not found.");
        return { started_at: made[id][2] };
      },
    } as unknown as IvoraClient;
    const q = { fromMs: 0, toMs: NOW, stationId: null } as ReportQuery;
    const r = await loadIvoraBills({ ivora }, q, null, { 7: SINCE_7 });
    expect(r.ok && r.bills.map((b) => b.id)).toEqual([
      "after",
      "tapped-before",
      "no-session",
    ]);
    expect(asked[0].created_from).toBe(
      new Date(SINCE_7 - BILL_LEAD_MS).toISOString(),
    );
    // Operator staff: every bill, with no session read.
    reads.length = 0;
    const all = await loadIvoraBills({ ivora }, q, null, null);
    expect(all.ok && all.bills).toHaveLength(made.length);
    expect(reads).toEqual([]);
  });
});

describe("a charger's Live page for a newly assigned host", () => {
  const tx = (
    id: number,
    started: string,
    active = false,
    key: string | null = KEY_10,
  ) => ({
    id,
    station_id: 7,
    connector_id: 71,
    active,
    started_at: started,
    ended_at: active ? null : started,
    location_metadata: key ? { cpo_site_id: key } : {},
  });
  const fault = (id: string, openedAt: string, open: boolean) => ({
    id,
    station_id: 7,
    connector_id: null,
    open,
    error_code: "OtherError",
    opened_at: openedAt,
    cleared_at: open ? null : openedAt,
  });
  const ivora = {
    mode: "demo",
    getStation: async () => ({
      id: 7,
      name: "Charger 7",
      location_id: 10,
      online: true,
      connectors: [{ id: 71, number: 1, status: "Charging" }],
    }),
    listAllStations: async () => ({
      data: [{ id: 7, location_id: 10 }],
      truncated: false,
    }),
    listAllLocations: async () => ({
      data: [{ id: 10, name: "Site 10", metadata: { cpo_site_id: KEY_10 } }],
      truncated: false,
    }),
    listFaults: async () => [
      fault("new", "2026-10-11T00:00:00Z", false),
      fault("old-open", "2026-10-09T00:00:00Z", true),
      fault("old", "2026-10-09T00:00:00Z", false),
    ],
    listTransactions: async () => [
      // After the assignment, but not attributed to the host's site: one with no site
      // key (an RFID session before the key was written) and one with another site's.
      tx(5, "2026-10-13T00:00:00Z", false, null),
      tx(4, "2026-10-13T00:00:00Z", false, "another-site"),
      tx(3, "2026-10-12T00:00:00Z"),
      tx(2, "2026-10-09T00:00:00Z"),
      tx(1, "2026-10-09T00:00:00Z", true),
    ],
  } as unknown as IvoraClient;
  const d: LiveDeps = {
    ivora,
    store: {
      listCommands: async () => [],
      getStaffToken: async () => null,
      getFreeToken: async () => null,
    } as unknown as LiveDeps["store"],
    stationSites: createDemoStationSites(),
    now: () => NOW,
  };
  const view = async (staff: Staff) => {
    const r = await loadStation(d, staff, 7);
    if (!r.ok || !r.detail) throw new Error("no detail");
    return {
      sessions: r.detail.recent.map((x) => x.id).sort(),
      faults: r.detail.faults.map((f) => f.id),
    };
  };
  const base = {
    userId: "00000000-0000-4000-8000-0000000000h1",
    email: "someone@example.com",
    operatorId: OP,
    operatorName: "Sample Operator",
    demo: false,
  };
  const host: Staff = {
    ...base,
    role: HOST_ROLE,
    host: {
      id: HOST,
      name: "Sample Host",
      siteIds: [10],
      siteSince: { 10: new Date(SINCE_7).toISOString() },
      siteKeys: { 10: KEY_10 },
      permissions: NO_PERMISSIONS,
    },
  };

  it("leaves out sessions from before the assignment, running or ended, sessions of other sites and every cleared fault", async () => {
    // Session 1 is still running but started before the site was assigned to this
    // host (it was handed over mid-session): it stays hidden. The open fault is the
    // charger's state now. A cleared fault carries no site in Ivora, so none is shown,
    // whenever it opened.
    expect(await view(host)).toEqual({
      sessions: [3],
      faults: ["old-open"],
    });
  });

  it("shows nothing attributed while the host's site has no key", async () => {
    const noKey = { ...host, host: { ...host.host!, siteKeys: {} } };
    expect(await view(noKey)).toEqual({ sessions: [], faults: ["old-open"] });
  });

  it("keeps operator staff's history whole", async () => {
    expect(await view({ ...base, role: "owner" })).toEqual({
      sessions: [1, 2, 3, 4, 5],
      faults: ["new", "old-open", "old"],
    });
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
