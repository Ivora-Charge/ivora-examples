import "server-only";
import { createHash } from "node:crypto";
import {
  connectorPowerW,
  type ConnectorType,
  type EvseStatus,
  type Facility,
  type Evse,
  type Location,
} from "@/lib/ocpi/locations";
import { isOpenAt } from "./hours";
import {
  assess,
  candidatesFor,
  coords,
  distanceM,
  evseMatchesQuery,
  kw,
  locationAppId,
  priceOf,
  SEARCH_LIMITS,
  summarise,
  tariffsFor,
  tariffsOfLocation,
  visibleEvses,
  type LocationSummary,
  type SearchQuery,
} from "./search";
import type { Tariff } from "@/lib/ocpi/tariffs";
import type { LocationStore, StoredLocation } from "./store";

/**
 * Places: locations of one operator at one spot, grouped into one item for the app's
 * list and map (`GET /api/v1/locations?group=place`). A roaming hub can send one OCPI
 * Location per EVSE, all at one address; a driver sees one place.
 *
 * Two locations are one place when they have the same peer, the same country_code and
 * party_id and the same operator name, and either their coordinates are within
 * PLACE_RADIUS_M of each other or they have the same normalised address, postal code
 * and city. Grouping is transitive (a chain of close locations is one place). Never
 * across parties or operators; the names of the members may differ.
 */

export const PLACE_RADIUS_M = 25;

/** Lower case, accents and punctuation removed, spaces collapsed. */
const plain = (s: string | undefined) =>
  (s ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** The same address, postal code and city, however they are spelled. Empty without an address. */
export function addressKey(l: Location): string {
  const address = plain(l.address);
  if (!address) return "";
  return [address, plain(l.postal_code).replace(/ /g, ""), plain(l.city)].join(
    "|",
  );
}

const operatorKey = (l: Location) => plain(l.operator?.name);

const partyKey = (s: StoredLocation) =>
  [
    s.peerId,
    s.location.country_code.toUpperCase(),
    s.location.party_id.toUpperCase(),
    operatorKey(s.location),
  ].join("\n");

const memberKey = (s: StoredLocation) =>
  JSON.stringify([
    s.peerId,
    s.location.country_code.toUpperCase(),
    s.location.party_id.toUpperCase(),
    s.location.id,
  ]);

/** Groups locations into places. Members of each place are in location ID order. */
export function groupLocations(list: StoredLocation[]): StoredLocation[][] {
  const buckets = new Map<string, StoredLocation[]>();
  for (const s of list) {
    const k = partyKey(s);
    buckets.set(k, [...(buckets.get(k) ?? []), s]);
  }
  const groups: StoredLocation[][] = [];
  for (const members of buckets.values()) {
    const parent = members.map((_, i) => i);
    const find = (i: number): number =>
      parent[i] === i ? i : (parent[i] = find(parent[i]));
    const keys = members.map((m) => addressKey(m.location));
    const at = members.map((m) => coords(m.location));
    for (let i = 0; i < members.length; i++)
      for (let j = i + 1; j < members.length; j++) {
        if (find(i) === find(j)) continue;
        if (
          (keys[i] && keys[i] === keys[j]) ||
          distanceM(at[i], at[j]) <= PLACE_RADIUS_M
        )
          parent[find(j)] = find(i);
      }
    const byRoot = new Map<number, StoredLocation[]>();
    members.forEach((m, i) =>
      byRoot.set(find(i), [...(byRoot.get(find(i)) ?? []), m]),
    );
    groups.push(...byRoot.values());
  }
  const byId = (a: StoredLocation, b: StoredLocation) =>
    a.location.id.localeCompare(b.location.id, "en", { numeric: true });
  return groups.map((g) => [...g].sort(byId));
}

/** The most common value; ties go to the smallest by `localeCompare`. */
function commonest(values: string[]): string {
  const n = new Map<string, number>();
  for (const v of values) n.set(v, (n.get(v) ?? 0) + 1);
  return [...n.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  )[0][0];
}

/**
 * A place's ID: `pl_` and a hash of the peer, the party, the operator and the sorted
 * location IDs of its members. Places partition locations, so two places never share an
 * ID, and it does not depend on coordinates (no cell edges). It is the same in every
 * search and page that lists the same members, and changes when a member is added or
 * removed. It is not a location ID: the location endpoints do not accept it; use a
 * member's `locationId`.
 */
export function placeId(members: StoredLocation[]): string {
  const first = members[0];
  const l = first.location;
  const ids = members.map((m) => m.location.id).sort();
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        first.peerId,
        l.country_code.toUpperCase(),
        l.party_id.toUpperCase(),
        operatorKey(l),
        ids,
      ]),
    )
    .digest("base64url")
    .slice(0, 22);
  return `pl_${hash}`;
}

export type PlaceEvse = {
  uid: string;
  evse_id?: string;
  /** What is printed on the charger. Often absent. */
  physical_reference?: string;
  floor_level?: string;
  directions?: Evse["directions"];
  status: EvseStatus;
  /**
   * Position in the operator's order, from 1 across the whole place: the members in
   * location ID order, each one's EVSEs as its CPO lists them. An app may number
   * chargers without a physical_reference from it ("Charger 3"); it is not a label
   * the operator uses.
   */
  order: number;
  /** Passes the search's EVSE and connector filters. */
  matches: boolean;
  max_power_kw: number;
  connector_standards: ConnectorType[];
  /** The one-line price of the EVSE's cheapest-looking connector; absent when unknown. */
  price_summary?: string;
};

/** One OCPI Location of the place. Starts address it: locationId with an evse uid. */
export type PlaceMember = {
  locationId: string;
  name: string;
  evse_count: number;
  matching_evse_count: number;
  time_zone: string;
  opening_times?: Location["opening_times"];
  charging_when_closed?: boolean;
  evses: PlaceEvse[];
};

export type PlaceSummary = Omit<LocationSummary, "price"> & {
  /** `from`: the members' prices differ, and this is the lowest (`summary` says "from ..."). */
  price: (NonNullable<LocationSummary["price"]> & { from?: true }) | null;
  /** Always true: tells a place from a location. `id` is the place ID. */
  place: true;
  member_count: number;
  /** True when any member is open now; false when every member is closed; absent when unknown. */
  open_now?: boolean;
  members: PlaceMember[];
};

/**
 * The place's price. The members' prices are compared only within one currency: when
 * the members price in different currencies the place has no price (null), and each
 * EVSE's `price_summary` says its own. Otherwise the lowest (a free one first), with
 * `from` and "from ..." when a member differs or has no known price.
 */
function mergedPrice(parts: LocationSummary[]): PlaceSummary["price"] {
  const priced = parts.filter((p) => p.price);
  if (!priced.length) return null;
  if (new Set(priced.map((p) => p.price!.currency)).size > 1) return null;
  const free = priced.find((p) => p.price!.free);
  const cheapest =
    free ??
    [...priced].sort(
      (a, b) =>
        (a.price!.lead?.priceE4 ?? Infinity) -
        (b.price!.lead?.priceE4 ?? Infinity),
    )[0];
  const same = priced.every(
    (p) => p.price!.summary === cheapest.price!.summary,
  );
  const base = cheapest.price!;
  if (same && priced.length === parts.length) return { ...base };
  // Some member differs, or has no known price: "from" the lowest.
  return {
    ...base,
    summary: base.free ? base.summary : `from ${base.summary}`,
    from: true,
  };
}

function placeOf(
  members: StoredLocation[],
  byPeer: Map<string, Tariff[]>,
  matchingOf: (s: StoredLocation) => number,
  q: SearchQuery,
  now: Date,
): PlaceSummary {
  const parts = members.map((s) =>
    summarise(s, tariffsOfLocation(s, byPeer), matchingOf(s), now, q.near),
  );
  const addresses = members.map((m) => m.location.address);
  const address = commonest(addresses);
  const rep = members.find((m) => m.location.address === address)!;
  const names = members.map((m) => m.location.name ?? m.location.address);
  // The commonest member name; a tie reads as the address.
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  const top = Math.max(...counts.values());
  const leaders = [...counts].filter(([, n]) => n === top).map(([n]) => n);
  const name = leaders.length === 1 ? leaders[0] : address;

  const status_counts: PlaceSummary["status_counts"] = {};
  for (const p of parts)
    for (const [k, n] of Object.entries(p.status_counts))
      status_counts[k as EvseStatus] =
        (status_counts[k as EvseStatus] ?? 0) + (n ?? 0);
  const distances = parts
    .map((p) => p.distance_m)
    .filter((d): d is number => d !== undefined);
  const open = members.map((m) =>
    isOpenAt(m.location.opening_times, m.location.time_zone, now),
  );
  const hours = members.map((m) => JSON.stringify(m.location.opening_times));

  let order = 0;
  const memberItems: PlaceMember[] = members.map((s, i) => {
    const l = s.location;
    const tariffs = tariffsOfLocation(s, byPeer);
    const item: PlaceMember = {
      locationId: parts[i].id,
      name: names[i],
      evse_count: parts[i].evse_count,
      matching_evse_count: parts[i].matching_evse_count,
      time_zone: l.time_zone,
      evses: visibleEvses(l).map((e) => {
        const connectors = e.connectors;
        const price = connectors
          .map((c) => priceOf(c, tariffs, now, l.time_zone))
          .find((p) => p);
        const d: PlaceEvse = {
          uid: e.uid,
          status: e.status,
          order: ++order,
          matches: evseMatchesQuery(l, e, q, tariffs, now),
          max_power_kw: kw(Math.max(0, ...connectors.map(connectorPowerW))),
          connector_standards: [...new Set(connectors.map((c) => c.standard))],
        };
        if (e.evse_id) d.evse_id = e.evse_id;
        if (e.physical_reference) d.physical_reference = e.physical_reference;
        if (e.floor_level) d.floor_level = e.floor_level;
        if (e.directions) d.directions = e.directions;
        if (price) d.price_summary = price.summary;
        return d;
      }),
    };
    if (l.opening_times) item.opening_times = l.opening_times;
    if (l.charging_when_closed !== undefined)
      item.charging_when_closed = l.charging_when_closed;
    return item;
  });

  const place: PlaceSummary = {
    id: placeId(members),
    place: true,
    member_count: members.length,
    name,
    address,
    city: rep.location.city,
    country: rep.location.country,
    coordinates: {
      lat:
        members.reduce((n, m) => n + coords(m.location).lat, 0) /
        members.length,
      lng:
        members.reduce((n, m) => n + coords(m.location).lng, 0) /
        members.length,
    },
    facilities: [...new Set(parts.flatMap((p) => p.facilities))] as Facility[],
    time_zone: rep.location.time_zone,
    evse_count: parts.reduce((n, p) => n + p.evse_count, 0),
    available_count: parts.reduce((n, p) => n + p.available_count, 0),
    status_counts,
    matching_evse_count: parts.reduce((n, p) => n + p.matching_evse_count, 0),
    max_power_kw: Math.max(...parts.map((p) => p.max_power_kw)),
    connector_standards: [
      ...new Set(parts.flatMap((p) => p.connector_standards)),
    ],
    price: mergedPrice(parts),
    last_updated: parts
      .map((p) => p.last_updated)
      .sort()
      .at(-1)!,
    members: memberItems,
  };
  if (rep.location.postal_code) place.postal_code = rep.location.postal_code;
  if (rep.location.state) place.state = rep.location.state;
  if (distances.length) place.distance_m = Math.min(...distances);
  if (rep.location.operator) place.operator = rep.location.operator.name;
  if (rep.location.parking_type) place.parking_type = rep.location.parking_type;
  // One set of hours for the place when every member has the same.
  if (rep.location.opening_times && hours.every((h) => h === hours[0])) {
    place.opening_times = rep.location.opening_times;
    if (rep.location.charging_when_closed !== undefined)
      place.charging_when_closed = rep.location.charging_when_closed;
  }
  if (open.includes(true)) place.open_now = true;
  else if (open.every((o) => o === false)) place.open_now = false;
  return place;
}

/** Whether a place is a favourite: favourites stay per location, any member's counts. */
export const placeIsStarred = (
  place: Pick<PlaceSummary, "members">,
  starredLocationIds: Iterable<string>,
): boolean => {
  const starred = new Set(starredLocationIds);
  return place.members.some((m) => starred.has(m.locationId));
};

export type PlaceSearchResult = {
  /** Places, nearest first (by their nearest member), or by name without a point. */
  items: PlaceSummary[];
  /** Places that match, among the candidates read. */
  total: number;
  /** EVSEs that match, in all those places: "2 places · 17 chargers". */
  total_chargers: number;
  limit: number;
  offset: number;
  grouped: "place";
};

/** The search behind `group=place`: filters per EVSE, counts and pages places. */
export async function searchPlaces(
  store: LocationStore,
  peerIds: string[],
  q: SearchQuery,
  now = new Date(),
): Promise<PlaceSearchResult> {
  const { candidates, byPeer } = await candidatesFor(store, peerIds, q);
  const shown = (s: StoredLocation) =>
    s.location.publish &&
    peerIds.includes(s.peerId) &&
    visibleEvses(s.location).length > 0;
  const usable = candidates.filter(shown);
  const hit = new Set<string>();
  for (const s of usable)
    if (assess(s, q, tariffsOfLocation(s, byPeer), now).hit)
      hit.add(memberKey(s));

  // Words and IDs narrow the store's candidates to the members that match them; a
  // place needs its other members too. One more read, bounded: the hits' peers, in a
  // box around every hit widened by SIBLING_MARGIN_M, nearest to the search point
  // first, at most SEARCH_LIMITS.candidates. It runs before grouping and paging, so
  // every page groups the same pool: no place is listed twice, and total counts
  // places once.
  let pool = usable;
  let tariffs = byPeer;
  const hits = usable.filter((s) => hit.has(memberKey(s)));
  if ((q.text || q.evseId || q.chargerId) && hits.length) {
    const points = hits.map((s) => coords(s.location));
    const found = await store.findLocations({
      peerIds: [...new Set(hits.map((s) => s.peerId))],
      bbox: boxAroundAll(points, SIBLING_MARGIN_M),
      near: q.near
        ? { lat: q.near.lat, lng: q.near.lng }
        : {
            lat: points.reduce((n, c) => n + c.lat, 0) / points.length,
            lng: points.reduce((n, c) => n + c.lng, 0) / points.length,
          },
      limit: SEARCH_LIMITS.candidates,
    });
    const seen = new Set(usable.map(memberKey));
    pool = [
      ...usable,
      ...found.filter((s) =>
        shown(s) && !seen.has(memberKey(s))
          ? (seen.add(memberKey(s)), true)
          : false,
      ),
    ];
    tariffs = await tariffsFor(store, pool);
  }

  const matching = (s: StoredLocation) =>
    visibleEvses(s.location).filter((e) =>
      evseMatchesQuery(s.location, e, q, tariffsOfLocation(s, tariffs), now),
    ).length;
  const places = groupLocations(pool)
    .filter((g) => g.some((s) => hit.has(memberKey(s))))
    .map((members) => ({
      members,
      id: placeId(members),
      distance: q.near
        ? Math.min(
            ...members.map((s) => distanceM(q.near!, coords(s.location))),
          )
        : undefined,
      name: members[0].location.name ?? members[0].location.address,
      matching: members.map(matching),
    }));
  places.sort(
    (a, b) =>
      (a.distance !== undefined && b.distance !== undefined
        ? a.distance - b.distance
        : 0) ||
      a.name.localeCompare(b.name) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const page = places.slice(q.offset, q.offset + q.limit);
  return {
    items: page.map((p) => {
      const n = new Map(p.members.map((s, i) => [memberKey(s), p.matching[i]]));
      return placeOf(
        p.members,
        tariffs,
        (s) => n.get(memberKey(s)) ?? 0,
        q,
        now,
      );
    }),
    total: places.length,
    total_chargers: places.reduce(
      (n, p) => n + p.matching.reduce((m, k) => m + k, 0),
      0,
    ),
    limit: q.limit,
    offset: q.offset,
    grouped: "place",
  };
}

/**
 * How far beyond the outermost hit the members its search words or ID missed are
 * looked for. A place whose unmatched members chain further out than this lists the
 * members found within it.
 */
export const SIBLING_MARGIN_M = 500;

/** A box holding every point, widened by `marginM` on each side. */
function boxAroundAll(points: { lat: number; lng: number }[], marginM: number) {
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const dLat = marginM / 111_320;
  // Longitude degrees are shortest at the latitude farthest from the equator.
  const widest = Math.max(Math.abs(minLat), Math.abs(maxLat));
  const cos = Math.cos((Math.min(widest + dLat, 89) * Math.PI) / 180);
  const dLng = marginM / (111_320 * Math.max(0.01, cos));
  const box = {
    minLat: Math.max(-90, minLat - dLat),
    maxLat: Math.min(90, maxLat + dLat),
  };
  const minLng = Math.min(...lngs) - dLng;
  const maxLng = Math.max(...lngs) + dLng;
  // Across the antimeridian, or near a pole: latitudes only, as boundingBox() does.
  if (minLng < -180 || maxLng > 180 || box.maxLat >= 89 || box.minLat <= -89)
    return box;
  return { ...box, minLng, maxLng };
}
