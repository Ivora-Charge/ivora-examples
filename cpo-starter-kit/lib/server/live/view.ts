import "server-only";
import { HOST_ROLE } from "@/lib/roles";
import type { SeenStation, StationSiteStore } from "../hosts/station-sites";
import type { IvoraClient } from "../ivora";
import {
  afterSince,
  atHostSite,
  hostSitesOf,
  observeStationSince,
  trackerIvora,
} from "../scope";
import type { Staff } from "../team/types";
import { endedSessions, syncActiveSessions, type ActiveSync } from "./active";
import type { LiveCommand, LiveStore, TrackedSession } from "./types";

// The one reader of the kit's own commands and tracked sessions for anything a
// signed-in user is shown: the Live page, a charger's page, the Overview counts, and
// the checks before a command. Pages and services never read those rows from the
// store themselves (tests/host-readers.test.ts fails if one does), so a re-list, a
// refresh or a retry can't drop a host user's filter.
//
// For a host user every read here is filtered twice:
//  1. by site: the row carries the key of one of their host's sites in order (a
//     command's `siteId`, recorded when it was sent; a session's `siteKey`, the copy of
//     the location's metadata Ivora put on it when it started);
//  2. by time: the row is dated at or after their start on that charger (the later of
//     the site's assignment to their host and the charger joining the site).
// A row without a key, with another site's key, on a charger without a start, or from
// before it, is not theirs. Running sessions are no exception: one that started before
// the host's start (their site was handed over mid-session) stays hidden.
// Operator staff have neither filter and read everything, as before.

export interface ViewDeps {
  store: LiveStore;
  /** As narrowed for the viewer (scope.ts `narrow`): a host user's is strict. */
  ivora: IvoraClient;
  stationSites?: StationSiteStore;
  now?: () => number;
}

export interface ViewSync extends ActiveSync {
  /**
   * Running sessions on these chargers that are not in the viewer's view (see above).
   * Never shown; a command that would end one is refused. Always empty for operator
   * staff.
   */
  hidden: TrackedSession[];
}

export interface LiveView {
  /** True for a host user: both filters apply. */
  readonly host: boolean;
  /** Recent commands, newest first. */
  commands(o: { stationId?: number; limit: number }): Promise<LiveCommand[]>;
  /**
   * One command by ID; null when it is not in the kit or, for a host user, was not
   * recorded at one of their sites. Not checked against the time window: callers that
   * act on it use `owns` once they have read the charger.
   */
  command(id: string): Promise<LiveCommand | null>;
  /** Whether a command is in the view: by site and by time. */
  owns(c: LiveCommand): boolean;
  /**
   * Brings the tracked sessions of these chargers up to date (the tracker reads all
   * of them: its table is shared by every viewer) and returns the running ones in the
   * view, with the rest in `hidden`.
   */
  sessions(stationIds: number[], o?: { fresh?: boolean }): Promise<ViewSync>;
  /** One page of a charger's ended sessions (the last day), newest first. */
  ended(
    stationId: number,
    o?: { before?: number; limit?: number },
  ): Promise<TrackedSession[]>;
}

/**
 * The view of `staff` over `stations`, the chargers the caller just read with
 * `d.ivora`. It records where those chargers are now (observeStationSince, for every
 * viewer) and, for a host user, reads their sites' keys from the client.
 *
 * A host user's view can't be made without their site keys: `d.ivora` must be the
 * client narrowed for them, which carries the keys; any other client is refused. A
 * charger not in `stations` has no start, so a host user reads nothing on it.
 */
export async function liveView(
  d: ViewDeps,
  staff: Staff,
  stations: SeenStation[],
): Promise<LiveView> {
  const host = staff.role === HOST_ROLE;
  const sites = await hostSitesOf(d.ivora);
  if (host && !sites)
    throw new Error("A host user's view needs the client narrowed to them");
  const observed = await observeStationSince(d, staff, stations);
  /** A host user's start per charger; null for operator staff only. */
  const since = host ? (observed ?? {}) : null;
  /** A host user's site keys; null for operator staff only. */
  const keys = sites ? [...new Set(sites.values())] : null;
  const ownsSession = (t: TrackedSession) =>
    atHostSite(sites, t.siteKey) && afterSince(since, t.stationId, t.startedAt);
  const owns = (c: LiveCommand) =>
    atHostSite(sites, c.siteId) &&
    afterSince(since, c.stationId, c.requestedAt);
  return {
    host,
    owns,
    async commands(o) {
      // One charger: its start is part of the query, so the limit counts only rows in
      // view. Many chargers: the site keys are (they cut before the limit), and the
      // start is applied to the rows read.
      const start =
        since && o.stationId !== undefined
          ? Object.fromEntries(
              Object.entries(since).filter(
                ([id]) => Number(id) === o.stationId,
              ),
            )
          : null;
      const rows = await d.store.listCommands(staff.operatorId, {
        ...o,
        sites: keys,
        since: start,
      });
      return rows.filter(owns);
    },
    async command(id) {
      const c = await d.store.getCommand(staff.operatorId, id);
      return c && atHostSite(sites, c.siteId) ? c : null;
    },
    async sessions(stationIds, o = {}) {
      const sync = await syncActiveSessions(
        { ...d, ivora: trackerIvora(d.ivora) },
        stationIds,
        o,
      );
      return {
        ...sync,
        sessions: sync.sessions.filter(ownsSession),
        hidden: sync.sessions.filter((t) => !ownsSession(t)),
      };
    },
    async ended(stationId, o = {}) {
      const sinceMs = since ? since[stationId] : null;
      if (sinceMs === undefined) return [];
      const rows = await endedSessions(d, stationId, {
        ...o,
        sites: keys,
        sinceMs,
      });
      return rows.filter(ownsSession);
    },
  };
}
