import { memberIds } from "./place";
import type { LocationSummary } from "./types";

/**
 * Places the driver has just seen in a list, so a charger page can show its name at
 * once while the rest loads. In memory only, and by a member's location ID, never the
 * place's own ID (it changes when a member joins or leaves a search).
 */
const seen = new Map<string, LocationSummary>();

export function remember(places: LocationSummary[]) {
  for (const p of places) seen.set(memberIds(p)[0], p);
  if (seen.size > 500) seen.clear();
}

export const recall = (locationId: string) => seen.get(locationId);
