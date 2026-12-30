import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { NO_PERMISSIONS } from "@/lib/hosts";
import { createDemoStationSites } from "@/lib/server/hosts/station-sites";
import type { Bill, IvoraClient, SessionListItem } from "@/lib/server/ivora";
import { matchesFilter, totalsOf } from "@/lib/server/reports/records";
import type { ReportsDeps } from "@/lib/server/reports/service";
import type { ReportCheckout, ReportFilter } from "@/lib/server/reports/types";
import type { Staff } from "@/lib/server/team/types";

// The Reports page and the CSV export route hand the host user's assignment times to
// every list they show (SQD-203): these run the real page and route, with the
// signed-in user and the data replaced.

const state = vi.hoisted(() => ({
  staff: null as unknown,
  deps: null as unknown,
}));
vi.mock("@/lib/server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/auth")>()),
  currentStaff: async () => state.staff,
  requireNetworkReader: async () => state.staff,
}));
vi.mock("@/lib/server/reports", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/reports")>()),
  getReports: () => state.deps,
}));

const { default: Page } = await import("@/app/(staff)/reports/page");
const { GET } = await import("@/app/(staff)/reports/export/route");

const SINCE = "2026-10-10T00:00:00.000Z";
const BEFORE = "2026-10-05T10:00:00Z";
const AFTER = "2026-10-12T10:00:00Z";
const hostUser: Staff = {
  userId: "00000000-0000-4000-8000-0000000000h1",
  email: "host-user@example.com",
  role: "host",
  operatorId: "op-1",
  operatorName: "Sample Operator",
  demo: true,
  host: {
    id: "host-1",
    name: "Sample Host",
    siteIds: [10],
    siteSince: { 10: SINCE },
    siteKeys: { 10: "site-key-10" },
    permissions: NO_PERMISSIONS,
  },
};

/** What Ivora copies onto a session or bill that starts at site 10. */
const AT_10 = { cpo_site_id: "site-key-10" };

const checkout = (reference: string, at: string): ReportCheckout => ({
  id: reference,
  reference,
  kind: "free",
  stationId: 7,
  connectorId: 71,
  phase: "settled",
  alert: null,
  createdAt: at,
  cursor: at,
  settledAt: at,
  transactionId: null,
  billId: null,
  holdMinor: 0,
  currency: "USD",
  finalMinor: null,
  capturedMinor: null,
  refundedMinor: null,
  refundCheckedAt: null,
  meterWh: null,
  sessionStartedAt: null,
  sessionEndedAt: null,
  energyWh: null,
  connectorNumber: null,
  stopReason: null,
  detailAt: null,
});

let filters: ReportFilter[] = [];

function deps(): ReportsDeps {
  const rows = [checkout("ck_after", AFTER), checkout("ck_before", BEFORE)];
  const matching = (f: ReportFilter) => (
    filters.push(f),
    rows.filter((c) => matchesFilter(c, f))
  );
  const ivora = {
    mode: "demo",
    listAllStations: async () => ({
      data: [{ id: 7, name: "Charger 7", location_id: 10 }],
      truncated: false,
    }),
    listAllLocations: async () => ({
      data: [
        {
          id: 10,
          name: "Site 10",
          time_zone: "UTC",
          metadata: { cpo_site_id: "site-key-10" },
        },
      ],
      truncated: false,
    }),
    listSessions: async () => ({
      data: [
        { id: 1, station_id: 7, started_at: AFTER, location_metadata: AT_10 },
        { id: 2, station_id: 7, started_at: BEFORE, location_metadata: AT_10 },
        // After the assignment, but with no site key and with another site's.
        { id: 3, station_id: 7, started_at: AFTER, location_metadata: {} },
        {
          id: 4,
          station_id: 7,
          started_at: AFTER,
          location_metadata: { cpo_site_id: "another-site" },
        },
      ] as SessionListItem[],
      next_cursor: null,
    }),
    listBills: async () => ({
      data: [
        ["bill_after", AFTER],
        ["bill_before", BEFORE],
        ["bill_no_key", AFTER],
      ].map(([id, at]) => ({
        id,
        station_id: 7,
        location_metadata: id === "bill_no_key" ? {} : AT_10,
        created_at: at,
        transaction_id: null,
        status: "open",
        currency: "USD",
        total_minor: null,
      })) as Bill[],
      next_cursor: null,
    }),
  } as unknown as IvoraClient;
  return {
    ivora,
    company: {
      load: async () => Promise.reject(new Error("no profile")),
    },
    // Every charger has been at its site from the start (station-moves.test.ts covers
    // the moves).
    stationSites: createDemoStationSites(),
    store: {
      mode: "demo",
      list: async (f: ReportFilter) => matching(f),
      totals: async (f: ReportFilter) => totalsOf(matching(f)),
    } as unknown as ReportsDeps["store"],
    now: Date.now,
  };
}

/** The first value of the prop `name` anywhere in an element tree. */
function findProp(node: unknown, name: string): unknown {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findProp(child, name);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const props = (node as ReactElement<Record<string, unknown>> | null)?.props;
  if (!props) return undefined;
  if (name in props) return props[name];
  return findProp(Object.values(props), name);
}

describe("a host user's assignment times reach the Reports page and export", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.DEMO_MODE = "true";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-10-21T15:30:00Z"));
    state.staff = hostUser;
    state.deps = deps();
    filters = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    process.env = { ...saved };
  });

  it("limits every list on the page", async () => {
    const shell = (await Page({
      searchParams: Promise.resolve({ period: "90d" }),
    })) as ReactElement<{ children: ReactElement }>;
    const content = shell.props.children;
    const tree = await (content.type as (p: unknown) => Promise<unknown>)(
      content.props,
    );
    const ids = (name: string, list: string) =>
      (findProp(tree, name) as Record<string, { id: unknown }[]>)[list].map(
        (x) => x.id,
      );
    expect(ids("ivoraSessions", "rows")).toEqual([1]);
    expect(ids("ivoraBills", "bills")).toEqual(["bill_after"]);
    expect(filters.length).toBeGreaterThan(0);
    for (const f of filters) {
      expect(f.stationSince).toEqual({ 7: Date.parse(SINCE) });
      // And their host with its sites in order, for the kit's own checkouts.
      expect(f.host).toEqual({ id: "host-1", locationIds: [10] });
    }
  });

  it("limits the CSV export", async () => {
    const res = await GET(
      new Request("http://localhost/reports/export?period=90d"),
    );
    expect(res.status).toBe(200);
    const csv = await res.text();
    expect(csv).toContain("ck_after");
    expect(csv).not.toContain("ck_before");
    for (const f of filters) {
      expect(f.stationSince).toEqual({ 7: Date.parse(SINCE) });
      // And their host with its sites in order, for the kit's own checkouts.
      expect(f.host).toEqual({ id: "host-1", locationIds: [10] });
    }
  });
});
