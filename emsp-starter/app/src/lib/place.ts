import { normaliseId } from "./search";
import type { LocationSummary, PlaceMember } from "./types";

/**
 * Places, as the grouped search lists them (server README, "Places"). A place's own ID
 * changes whenever a member joins or leaves a search, so nothing here stores it or
 * sends it anywhere: favourites, starts and links use the members' location IDs and
 * EVSE uids. The place's ID is only a list key within one response.
 */

/** The location IDs of a place's members; a plain location is its own only member. */
export function memberIds(item: Pick<LocationSummary, "id" | "members">) {
  return item.members?.length
    ? item.members.map((m) => m.locationId)
    : [item.id];
}

/**
 * What marks a place as the selected one: its first member's location ID. The place's
 * own ID changes between searches, so a selection is not kept by it.
 */
export const selectionKey = (item: Pick<LocationSummary, "id" | "members">) =>
  memberIds(item)[0];

/**
 * The route to a place's page: its first member's location ID and the others. A
 * reloaded or shared link then still opens the place, because every ID in it is a
 * location's.
 */
export function placeRoute(item: Pick<LocationSummary, "id" | "members">): {
  id: string;
  also?: string;
} {
  const [id, ...rest] = memberIds(item);
  return rest.length ? { id, also: rest.join(",") } : { id };
}

/** The location IDs a route names: the `id` first, then the comma-separated `also`. */
export function routeIds(id: string, also?: string): string[] {
  return [id, ...(also ? also.split(",").filter(Boolean) : [])].filter(
    (v, i, all) => all.indexOf(v) === i,
  );
}

/**
 * How many chargers sit before a location's own in the place, in the operator's order
 * (members as the search listed them, each one's chargers as its CPO lists them).
 */
export function chargersBefore(
  members: { locationId: string; evses: unknown[] }[],
  locationId: string,
): number {
  let n = 0;
  for (const m of members) {
    if (m.locationId === locationId) return n;
    n += m.evses.length;
  }
  return 0;
}

/**
 * What tells a charger apart in a list: the operator's own reference when it has one;
 * else its place in the operator's order, which is the app's own count and never
 * written like a reference ("Charger 2" is ours, "A2" is theirs).
 */
export type Charger = {
  locationId: string;
  uid: string;
  evseId?: string;
  reference?: string;
  floor?: string;
  /** From 1 in the operator's order. */
  ordinal: number;
};

/** The ends of an EVSE ID: what its chargers share, then what tells it apart. */
export function evseIdParts(
  id: string,
  siblings: string[] = [],
): { head: string; tail: string } {
  const others = siblings.filter((s) => s !== id);
  let shared = 0;
  if (others.length) {
    // The longest start every other ID shares with this one.
    shared = Math.min(
      ...others.map((o) => {
        let n = 0;
        while (n < id.length && n < o.length && id[n] === o[n]) n++;
        return n;
      }),
    );
  } else shared = Math.max(0, id.length - 4);
  // Never nothing to emphasise: at least the last character.
  const at = Math.min(shared, Math.max(0, id.length - 1));
  return { head: id.slice(0, at), tail: id.slice(at) };
}

/**
 * An EVSE ID as a screen reader should say it: each part spelled out, the separators
 * as pauses ("ZZ*MCK*E31" reads "Z Z, M C K, E 3 1", not "Z Z star M C K star E 31").
 */
export const spokenEvseId = (id: string) =>
  id
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.split("").join(" "))
    .join(", ");

/**
 * Whether a typed or scanned code names this EVSE: a driver compares it with the ID on
 * the charger, so separators and case do not matter.
 */
export const sameEvseId = (a: string, b: string) =>
  normaliseId(a) === normaliseId(b);

/** The chargers of loaded members, flat, in the operator's order. */
export function chargersOf(
  members: {
    locationId: string;
    evses: {
      uid: string;
      evse_id?: string;
      physical_reference?: string;
      floor_level?: string;
    }[];
  }[],
): Charger[] {
  let n = 0;
  return members.flatMap((m) =>
    m.evses.map((e) => ({
      locationId: m.locationId,
      uid: e.uid,
      evseId: e.evse_id,
      reference: e.physical_reference,
      floor: e.floor_level,
      ordinal: ++n,
    })),
  );
}

/**
 * A place's charger count as its pin's badge, or none for a single charger and for a
 * plain location (a server that does not group).
 */
export const badgeCount = (
  item: Pick<LocationSummary, "evse_count" | "place">,
) => (item.place && item.evse_count > 1 ? item.evse_count : 0);

export type { PlaceMember };
