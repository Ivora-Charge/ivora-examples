import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// SQD-236: what a site host's users are shown is read through a small number of
// readers that apply the host's filters themselves, so a page, a refresh or a retry
// can't read the rows unfiltered:
//
//  - Ivora's sessions and bills: the strict client of lib/server/scope.ts (forStaff);
//  - the kit's commands and tracked sessions: lib/server/live/view.ts (liveView);
//  - the kit's checkouts: the reports store with a host user's filter (reportFilter),
//    and the statement of the host stored with each checkout.
//
// The first part of this file fails when any other module reads those rows itself.
// The second part tests liveView against a store that ignores every filter it is
// given: what reaches the caller is still only the host's own.

vi.mock("next/headers", () => ({
  cookies: async () => ({ getAll: () => [], set: () => undefined }),
  headers: async () => new Headers(),
}));

import { NO_PERMISSIONS, siteSavedText } from "@/lib/hosts";
import { HOST_ROLE } from "@/lib/roles";
import { createDemoStationSites } from "@/lib/server/hosts/station-sites";
import type { IvoraClient } from "@/lib/server/ivora";
import type { LiveCommand, LiveStore } from "@/lib/server/live/types";
import { liveView, type ViewDeps } from "@/lib/server/live/view";
import { forStaff } from "@/lib/server/scope";
import type { Staff } from "@/lib/server/team/types";

// ---- 1. Nothing else reads the rows ----

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

/** The code of a file without its comments (a comment may name a reader). */
const code = (path: string) =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

const FILES = [...sources("app"), ...sources("lib")].map((p) =>
  p.replaceAll("\\", "/"),
);

/** The files where `pattern` occurs in code. */
const users = (pattern: RegExp) =>
  FILES.filter((f) => pattern.test(code(f))).sort();

describe("the readers of what a host user is shown", () => {
  it("only the Live view, the session tracker, the webhook and the stores read commands and tracked sessions", () => {
    const reads =
      /\.\s*(listCommands|getCommand|listActiveSessions|listEndedSessions|getTrackedSession|findByOperation)\s*\(/;
    expect(users(reads)).toEqual([
      // The settlement sweep's card usage (operator-wide, no signed-in user) reuses a
      // tracked session instead of asking Ivora again.
      "lib/server/fleet/usage.ts",
      // The tracker fills the shared table; its results go through the view.
      "lib/server/live/active.ts",
      // The webhook: no signed-in user, nothing shown.
      "lib/server/live/events.ts",
      // The reader itself.
      "lib/server/live/view.ts",
    ]);
  });

  it("only the Live view runs the session tracker and reads ended sessions", () => {
    expect(
      users(/\b(syncActiveSessions|endedSessions|trackerIvora)\s*\(/),
    ).toEqual([
      "lib/server/live/active.ts",
      "lib/server/live/view.ts",
      "lib/server/scope.ts",
    ]);
  });

  it("only the stores name the tables and report functions, and only the index files make the stores", () => {
    expect(
      users(/from\("cpo_(live_commands|active_sessions|checkouts)"\)/),
    ).toEqual([
      "lib/server/checkout/supabase.ts",
      "lib/server/live/supabase.ts",
      "lib/server/reports/supabase.ts",
    ]);
    expect(users(/rpc\(\s*"cpo_(host_)?report_/)).toEqual([
      "lib/server/reports/supabase.ts",
    ]);
    expect(users(/rpc\(\s*"cpo_host_statement"/)).toEqual([
      "lib/server/network/supabase.ts",
    ]);
    expect(users(/\bcreateSupabaseLiveStore\s*\(/)).toEqual([
      "lib/server/fleet/index.ts",
      "lib/server/live/index.ts",
      "lib/server/live/supabase.ts",
    ]);
    expect(users(/\bcreateSupabaseReportsStore\s*\(/)).toEqual([
      "lib/server/reports/index.ts",
      "lib/server/reports/supabase.ts",
    ]);
  });

  it("no page, action or route reads a store's rows itself, except the change cue", () => {
    const direct = FILES.filter(
      (f) =>
        f.startsWith("app/") &&
        /\b(getLive|getReports)\(\)\s*\.\s*store\b/.test(code(f)),
    );
    // The cue is a digest of the operator's version: no row, time or site.
    expect(direct).toEqual(["app/api/live/changes/route.ts"]);
    expect(code("app/api/live/changes/route.ts")).toMatch(/createHash\(/);
  });

  it("the report filter of a host user always names their host, sites and starts", async () => {
    const { reportFilter } = await import("@/lib/server/reports/service");
    const f = reportFilter(
      { ...base, role: HOST_ROLE, host: hostOf({ 10: KEY_A }) },
      {
        query: { fromMs: 0, toMs: 1, stationId: null, status: "all" } as never,
        stationIds: null,
        stationSince: null,
        hostSites: null,
      },
    );
    // Nothing given: nothing matches (the store then asks for no rows).
    expect(f.stationIds).toEqual([]);
    expect(f.stationSince).toEqual({});
    expect(f.host).toEqual({ id: HOST, locationIds: [] });
  });
});

// ---- 2. The Live view against a store that filters nothing ----

const KEY_A = "11111111-1111-4111-8111-111111111111";
const KEY_B = "22222222-2222-4222-8222-222222222222";
const HOST = "00000000-0000-4000-8000-00000000000a";
const OP = "00000000-0000-4000-8000-0000000000aa";
const SINCE = Date.parse("2026-10-10T00:00:00Z");
const BEFORE = "2026-10-09T00:00:00Z";
const AFTER = "2026-10-11T00:00:00Z";

const base = {
  userId: "00000000-0000-4000-8000-0000000000b1",
  email: "someone@example.com",
  operatorId: OP,
  operatorName: "Sample Operator",
  demo: false,
};
const hostOf = (siteKeys: Record<number, string>) => ({
  id: HOST,
  name: "Sample Host",
  siteIds: [10],
  siteSince: { 10: new Date(SINCE).toISOString() },
  siteKeys,
  permissions: NO_PERMISSIONS,
});
const host: Staff = { ...base, role: HOST_ROLE, host: hostOf({ 10: KEY_A }) };
const owner: Staff = { ...base, role: "owner", host: null };

const command = (
  id: string,
  siteId: string | null,
  requestedAt: string,
  stationId = 7,
): LiveCommand => ({
  id,
  requestId: id,
  stationId,
  action: "reset",
  connectorId: null,
  transactionId: null,
  mode: "soft",
  phase: "accepted",
  operationId: null,
  chargerStatus: null,
  error: null,
  confirmedSessions: [],
  requestedBy: null,
  requestedAt,
  updatedAt: requestedAt,
  finishedAt: requestedAt,
  siteId,
});
const COMMANDS = [
  command("mine", KEY_A, AFTER),
  command("mine-before", KEY_A, BEFORE),
  command("other-site", KEY_B, AFTER),
  command("no-site", null, AFTER),
  command("other-charger", KEY_A, AFTER, 8),
];
const tx = (
  id: number,
  key: string | null,
  started: string,
  active: boolean,
) => ({
  id,
  station_id: 7,
  connector_id: 71,
  active,
  started_at: started,
  ended_at: active ? null : started,
  location_metadata: key ? { cpo_site_id: key } : {},
});

function deps() {
  const asked: unknown[] = [];
  const inner = {
    mode: "demo",
    listAllStations: async () => ({
      data: [{ id: 7, location_id: 10 }],
      truncated: false,
    }),
    listAllLocations: async () => ({
      data: [{ id: 10, name: "Site 10", metadata: { cpo_site_id: KEY_A } }],
      truncated: false,
    }),
    listTransactions: async () => [
      tx(6, KEY_A, AFTER, true),
      tx(5, KEY_A, BEFORE, true),
      tx(4, KEY_B, AFTER, true),
      tx(3, null, AFTER, true),
      tx(2, KEY_A, AFTER, false),
      tx(1, KEY_A, BEFORE, false),
      tx(0, KEY_B, AFTER, false),
    ],
  } as unknown as IvoraClient;
  // A store that ignores `sites` and `since`: every filter must hold without it.
  const store = {
    listCommands: async (_op: string, o: unknown) => {
      asked.push(o);
      return COMMANDS;
    },
    getCommand: async (_op: string, id: string) =>
      COMMANDS.find((c) => c.id === id) ?? null,
  } as unknown as LiveStore;
  const d: ViewDeps = {
    ivora: inner,
    store,
    stationSites: createDemoStationSites(),
  };
  return { d, asked };
}
const STATIONS = [{ id: 7, location_id: 10 }];
const ids = (list: { id: string }[]) => list.map((c) => c.id);

describe("liveView", () => {
  it("can't be made for a host user without the client that carries their site keys", async () => {
    const { d } = deps();
    await expect(liveView(d, host, STATIONS)).rejects.toThrow(/narrowed/);
    // The same dependencies, narrowed for them, work.
    await expect(
      liveView(forStaff(d, host), host, STATIONS),
    ).resolves.toMatchObject({ host: true });
  });

  it("asks for a host user's commands by their site keys every time, and drops what a store returns anyway", async () => {
    const { d, asked } = deps();
    const view = await liveView(forStaff(d, host), host, STATIONS);
    expect(ids(await view.commands({ limit: 15 }))).toEqual(["mine"]);
    // Read again (a refresh, a retry): the same query, the same answer.
    expect(ids(await view.commands({ limit: 15 }))).toEqual(["mine"]);
    expect(ids(await view.commands({ stationId: 7, limit: 10 }))).toEqual([
      "mine",
    ]);
    expect(asked).toEqual([
      { limit: 15, sites: [KEY_A], since: null },
      { limit: 15, sites: [KEY_A], since: null },
      { stationId: 7, limit: 10, sites: [KEY_A], since: { 7: SINCE } },
    ]);
  });

  it("shows a host user nothing while their site has no key, or its location carries another", async () => {
    const { d } = deps();
    const cases: Record<number, string>[] = [{}, { 10: KEY_B }];
    for (const keys of cases) {
      const staff = { ...host, host: hostOf(keys) };
      const view = await liveView(forStaff(d, staff), staff, STATIONS);
      expect(await view.commands({ limit: 15 })).toEqual([]);
      expect(await view.command("mine")).toBeNull();
      const sync = await view.sessions([7]);
      expect(sync.sessions).toEqual([]);
      expect(sync.hidden.map((t) => t.transactionId)).toEqual([6, 5, 4, 3]);
      expect(await view.ended(7)).toEqual([]);
    }
  });

  it("gives a host user one command by ID only when it was recorded at their site", async () => {
    const { d } = deps();
    const view = await liveView(forStaff(d, host), host, STATIONS);
    expect((await view.command("mine"))?.id).toBe("mine");
    expect(await view.command("other-site")).toBeNull();
    expect(await view.command("no-site")).toBeNull();
    expect(await view.command("unknown")).toBeNull();
    // By site and by time, once the charger is known.
    expect(COMMANDS.filter(view.owns).map((c) => c.id)).toEqual(["mine"]);
  });

  it("hides a running session that started before the host's start, like one of another site", async () => {
    const { d } = deps();
    const view = await liveView(forStaff(d, host), host, STATIONS);
    const sync = await view.sessions([7]);
    expect(sync.sessions.map((t) => t.transactionId)).toEqual([6]);
    // Still known to be running there, so a command that could end one is refused.
    expect(sync.hidden.map((t) => t.transactionId)).toEqual([5, 4, 3]);
    expect((await view.ended(7)).map((t) => t.transactionId)).toEqual([2]);
    // A charger the view was not made for has no start: nothing.
    expect(await view.ended(8)).toEqual([]);
  });

  it("leaves operator staff everything, with no filter in the query", async () => {
    const { d, asked } = deps();
    const view = await liveView(d, owner, STATIONS);
    expect(view.host).toBe(false);
    expect(ids(await view.commands({ limit: 15 }))).toEqual(ids(COMMANDS));
    expect(asked).toEqual([{ limit: 15, sites: null, since: null }]);
    expect((await view.command("no-site"))?.id).toBe("no-site");
    const sync = await view.sessions([7]);
    expect(sync.sessions.map((t) => t.transactionId)).toEqual([6, 5, 4, 3]);
    expect(sync.hidden).toEqual([]);
    expect((await view.ended(7)).map((t) => t.transactionId)).toEqual([
      2, 1, 0,
    ]);
  });
});

describe("what the Hosts page says after a site is assigned", () => {
  it("says the site was saved only when its key is in place, and what happened otherwise", () => {
    expect(siteSavedText(null)).toBe("Site saved.");
    expect(siteSavedText("ok")).toMatch(/^Site saved\./);
    for (const state of ["missing", "conflict"] as const) {
      expect(siteSavedText(state)).not.toMatch(/Site saved/);
      expect(siteSavedText(state)).toMatch(/^Site assigned, but/);
    }
    expect(siteSavedText("missing")).toMatch(/see no sessions/);
    expect(siteSavedText("conflict")).toMatch(/different site key/);
  });
});
