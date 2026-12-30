import "server-only";
import { isDemo } from "../env";
import { serviceClient } from "../supabase";

// When each charger joined the site it is at now, as the kit first saw it there. Ivora
// can move a station to another location of the same project, so a host user's history
// on a charger starts no earlier than this (and no earlier than the site's assignment
// to their host; see stationSinceOf in ../scope.ts). The kit learns of a move at the
// next settlement sweep or webhook event about the charger (./station-watch.ts), or
// when a staff page next reads the station list, and records it then.

/** A charger as Ivora lists it now: its ID and site. */
export interface SeenStation {
  id: number;
  location_id?: number | null;
}

/** Where a charger is recorded, and since when (ms). */
export interface StationSite {
  locationId: number | null;
  sinceMs: number;
}

export interface StationSiteStore {
  readonly mode: "live" | "demo";
  /**
   * Records the chargers' sites as given and answers, per charger, the site recorded
   * and when the kit first saw the charger there. A charger not recorded before, or
   * recorded at another site, starts now. A charger the store could not record is
   * absent from the answer (and so has no history for a host user).
   */
  observe(
    operatorId: string,
    stations: SeenStation[],
  ): Promise<Record<number, StationSite>>;
}

const siteOf = (s: SeenStation) =>
  typeof s.location_id === "number" ? s.location_id : null;

/**
 * cpo_station_sites, written through cpo_observe_station_sites (service role only). The
 * times are the database's clock, like cpo_host_sites.assigned_at.
 */
export function createSupabaseStationSites(): StationSiteStore {
  return {
    mode: "live",
    async observe(operatorId, stations) {
      const list = stations.filter(
        (s) => Number.isSafeInteger(s.id) && s.id > 0,
      );
      if (!list.length) return {};
      const { data, error } = await serviceClient().rpc(
        "cpo_observe_station_sites",
        {
          p_operator_id: operatorId,
          p_station_ids: list.map((s) => s.id),
          p_location_ids: list.map(siteOf),
        },
      );
      if (error)
        // Not the message: it can quote values. The Postgres code is enough to debug.
        throw new Error(
          `Supabase request failed (${error.code ?? "unknown"}). Check the migrations and keys.`,
        );
      const out: Record<number, StationSite> = {};
      for (const r of data ?? []) {
        const sinceMs = Date.parse(r.first_seen_at);
        if (r.operator_id !== operatorId || !Number.isFinite(sinceMs)) continue;
        out[Number(r.station_id)] = {
          locationId: r.location_id === null ? null : Number(r.location_id),
          sinceMs,
        };
      }
      return out;
    },
  };
}

/**
 * Demo mode: sample chargers with sample history, kept in the visitor's own cookie.
 * Every charger counts as at its site from the start (as demo site assignments do), so
 * a demo host sees its sites' whole sample history and nothing is stored anywhere.
 */
export function createDemoStationSites(): StationSiteStore {
  return {
    mode: "demo",
    async observe(_operatorId, stations) {
      return Object.fromEntries(
        stations.map((s) => [s.id, { locationId: siteOf(s), sinceMs: 0 }]),
      );
    },
  };
}

/** The one place that picks the store. Demo mode never reaches Supabase. */
export function getStationSites(): StationSiteStore {
  return isDemo() ? createDemoStationSites() : createSupabaseStationSites();
}
