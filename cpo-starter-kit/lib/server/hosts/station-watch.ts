import "server-only";
import { isDemo } from "../env";
import { getIvora, IvoraError, type IvoraClient } from "../ivora";
import { serviceClient } from "../supabase";
import { getStationSites, type StationSiteStore } from "./station-sites";

// Recording where chargers are without anyone opening a page. A staff page records the
// chargers it lists (observeStationSince in ../scope.ts), which alone would miss a
// charger that goes from host A's site to host B's and back while nobody looks: the
// record would still read "site A, since long ago" and host A would see what happened
// at host B's. So the settlement sweep records every charger on each run, and a webhook
// event about a charger records that charger before anything else is done with it.

export interface StationWatchDeps {
  ivora: Pick<IvoraClient, "listAllStations" | "getStation">;
  stationSites: StationSiteStore;
  /**
   * Every operator of the deployment. They share the one Ivora project, and a page
   * records the project's chargers for the operator of whoever reads it.
   */
  operators(): Promise<string[]>;
}

/**
 * Records, for every operator, the site of every charger Ivora lists now (the
 * settlement sweep, every run). Read-only towards Ivora. `deadline` (epoch ms) bounds
 * the read. Returns how many chargers were read; an operator whose record could not be
 * written makes it throw after the others were tried, so the sweep can log it.
 */
export async function recordAllStationSites(
  d: StationWatchDeps,
  o: { deadline?: number } = {},
): Promise<{ stations: number; truncated: boolean }> {
  const operators = await d.operators();
  if (!operators.length) return { stations: 0, truncated: false };
  const list = await d.ivora.listAllStations({ deadline: o.deadline });
  let failed: unknown = null;
  for (const operatorId of operators)
    try {
      await d.stationSites.observe(operatorId, list.data);
    } catch (e) {
      failed = e;
    }
  if (failed) throw failed;
  return { stations: list.data.length, truncated: list.truncated };
}

/**
 * Records the site one charger is at now, read fresh from Ivora (a webhook event is
 * only a cue). A charger Ivora no longer has is left as it is.
 */
export async function recordStationSite(
  d: StationWatchDeps,
  stationId: number,
): Promise<void> {
  const operators = await d.operators();
  if (!operators.length) return;
  let station;
  try {
    station = await d.ivora.getStation(stationId);
  } catch (e) {
    if (e instanceof IvoraError && e.status === 404) return;
    throw e;
  }
  let failed: unknown = null;
  for (const operatorId of operators)
    try {
      await d.stationSites.observe(operatorId, [station]);
    } catch (e) {
      failed = e;
    }
  if (failed) throw failed;
}

/** Live wiring. In demo mode nothing is stored and there is no operator to record. */
export function getStationWatch(): StationWatchDeps {
  return {
    ivora: getIvora(),
    stationSites: getStationSites(),
    async operators() {
      if (isDemo()) return [];
      const { data, error } = await serviceClient()
        .from("cpo_operators")
        .select("id");
      if (error)
        // Not the message: it can quote values. The Postgres code is enough to debug.
        throw new Error(
          `Supabase request failed (${error.code ?? "unknown"}). Check the migrations and keys.`,
        );
      return (data ?? []).map((r) => r.id);
    },
  };
}
