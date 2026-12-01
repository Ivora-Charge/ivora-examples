import "server-only";
import {
  CONNECTOR_TYPES,
  connectorPhases,
  connectorPowerW,
  EVSE_STATUSES,
  FACILITIES,
  PARKING_RESTRICTIONS,
  type Connector,
  type ConnectorType,
  type Evse,
  type EvseStatus,
  type Facility,
  type Location,
  type ParkingRestriction,
} from "@/lib/ocpi/locations";
import type { Tariff } from "@/lib/ocpi/tariffs";
import {
  displayPrice,
  isFreeTariff,
  primaryTariff,
  type DisplayComponent,
  type DisplayPrice,
  type PriceMoment,
} from "./pricing";
import {
  normaliseId,
  searchText,
  type CandidateFilter,
  type LocationStore,
  type ObjectKey,
  type StoredLocation,
} from "./store";

/**
 * The location search behind the app's API. The store narrows the candidates (peer,
 * published, bounding box, words, ID), nearest first, up to SEARCH_LIMITS.candidates;
 * this file applies the exact filters, sorts,
 * pages and shapes the results. Locations of peers that are not registered, unpublished
 * locations and REMOVED EVSEs never appear.
 */

export const SEARCH_LIMITS = {
  defaultRadiusM: 5_000,
  maxRadiusM: 50_000,
  defaultLimit: 20,
  maxLimit: 100,
  maxOffset: 10_000,
  /** The most candidates read from the store per search: Supabase's default Max rows. */
  candidates: 1_000,
} as const;

export type SearchQuery = {
  near?: { lat: number; lng: number; radiusM: number };
  /** Words that must all appear in searchText(). */
  text?: string;
  /** An EVSE ID, for example NL*ABC*E12345 (separators and case ignored). */
  evseId?: string;
  /** A charger's printed reference, EVSE uid or location ID. */
  chargerId?: string;
  /** At least one EVSE in one of these statuses. */
  status?: EvseStatus[];
  minPowerKw?: number;
  maxPowerKw?: number;
  /** At least one connector of one of these standards. */
  connectors?: ConnectorType[];
  /** The location has every one of these facilities. */
  facilities?: Facility[];
  /** An EVSE with every one of these parking restrictions (for example DISABLED). */
  parking?: ParkingRestriction[];
  /** An EVSE with none of these parking restrictions (for example CUSTOMERS). */
  excludeParking?: ParkingRestriction[];
  price?: "free" | "paid";
  /**
   * `place`: the API answers with places, locations of one operator at one spot
   * grouped into one item (see places.ts). Absent: one item per location, as before.
   */
  group?: "place";
  limit: number;
  offset: number;
};

export class SearchQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SearchQueryError";
  }
}

function list<T extends string>(
  q: URLSearchParams,
  name: string,
  values: readonly T[],
  caseInsensitive = true,
): T[] | undefined {
  const raw = q.getAll(name).flatMap((v) => v.split(","));
  const items = raw.map((v) => v.trim()).filter(Boolean);
  if (!items.length) return undefined;
  return items.map((v) => {
    const found = values.find((x) =>
      caseInsensitive ? x.toUpperCase() === v.toUpperCase() : x === v,
    );
    if (!found) throw new SearchQueryError(`${name} has an unknown value`);
    return found;
  });
}

function number(
  q: URLSearchParams,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const v = q.get(name)?.trim();
  if (!v) return undefined;
  const n = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
  if (!(n >= min && n <= max))
    throw new SearchQueryError(
      `${name} must be a number from ${min} to ${max}`,
    );
  return n;
}

function text(q: URLSearchParams, name: string, max: number) {
  const v = q.get(name)?.trim();
  if (!v) return undefined;
  if (v.length > max || /[\x00-\x1f\x7f]/.test(v))
    throw new SearchQueryError(`${name} must be at most ${max} characters`);
  return v;
}

/** Reads the API's query string. Throws SearchQueryError with a message for the caller. */
export function parseSearchQuery(q: URLSearchParams): SearchQuery {
  const lat = number(q, "lat", -90, 90);
  const lng = number(q, "lng", -180, 180);
  if ((lat === undefined) !== (lng === undefined))
    throw new SearchQueryError("lat and lng go together");
  const radiusM = number(q, "radius_m", 1, SEARCH_LIMITS.maxRadiusM);
  if (radiusM !== undefined && lat === undefined)
    throw new SearchQueryError("radius_m needs lat and lng");
  const price = q.get("price")?.trim().toLowerCase() || undefined;
  if (price && price !== "free" && price !== "paid")
    throw new SearchQueryError("price must be free or paid");
  const group = q.get("group")?.trim().toLowerCase() || undefined;
  if (group && group !== "place")
    throw new SearchQueryError("group must be place");
  const query: SearchQuery = {
    group: group as SearchQuery["group"],
    text: text(q, "q", 100),
    evseId: text(q, "evse_id", 48),
    chargerId: text(q, "charger_id", 36),
    status: list(q, "status", EVSE_STATUSES),
    minPowerKw: number(q, "min_power_kw", 0, 10_000),
    maxPowerKw: number(q, "max_power_kw", 0, 10_000),
    connectors: list(q, "connector", CONNECTOR_TYPES),
    facilities: list(q, "facility", FACILITIES),
    parking: list(q, "parking", PARKING_RESTRICTIONS),
    excludeParking: list(q, "exclude_parking", PARKING_RESTRICTIONS),
    price: price as SearchQuery["price"],
    limit:
      number(q, "limit", 1, SEARCH_LIMITS.maxLimit) ??
      SEARCH_LIMITS.defaultLimit,
    offset: number(q, "offset", 0, SEARCH_LIMITS.maxOffset) ?? 0,
  };
  if (!Number.isInteger(query.limit) || !Number.isInteger(query.offset))
    throw new SearchQueryError("limit and offset must be whole numbers");
  if (lat !== undefined && lng !== undefined)
    query.near = {
      lat,
      lng,
      radiusM: radiusM ?? SEARCH_LIMITS.defaultRadiusM,
    };
  for (const k of Object.keys(query) as (keyof SearchQuery)[])
    if (query[k] === undefined) delete query[k];
  return query;
}

/** Great-circle distance in metres. */
export function distanceM(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const R = 6_371_000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A box around a point that holds every point within `radiusM`. */
export function boundingBox(lat: number, lng: number, radiusM: number) {
  const dLat = radiusM / 111_320;
  const minLat = Math.max(-90, lat - dLat);
  const maxLat = Math.min(90, lat + dLat);
  const cos = Math.cos((lat * Math.PI) / 180);
  const dLng = cos > 0.01 ? radiusM / (111_320 * cos) : 360;
  if (
    dLng >= 180 ||
    lng - dLng < -180 ||
    lng + dLng > 180 ||
    maxLat >= 89 ||
    minLat <= -89
  )
    return { minLat, maxLat };
  return { minLat, maxLat, minLng: lng - dLng, maxLng: lng + dLng };
}

/** Words of a text query, lower case, letters and digits only. */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0)
    .slice(0, 8);
}

/** The app's ID for a location: opaque, unique across peers. */
export function locationAppId(k: ObjectKey): string {
  return Buffer.from(
    JSON.stringify([k.peerId, k.countryCode, k.partyId, k.id]),
  ).toString("base64url");
}

export function parseLocationAppId(id: string): ObjectKey | undefined {
  if (!/^[A-Za-z0-9_-]{1,400}$/.test(id)) return undefined;
  try {
    const v = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
    if (
      Array.isArray(v) &&
      v.length === 4 &&
      v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 64)
    )
      return { peerId: v[0], countryCode: v[1], partyId: v[2], id: v[3] };
  } catch {}
  return undefined;
}

export const coords = (l: Location) => ({
  lat: Number(l.coordinates.latitude),
  lng: Number(l.coordinates.longitude),
});

export const visibleEvses = (l: Location) =>
  (l.evses ?? []).filter((e) => e.status !== "REMOVED");

function connectorMatches(
  c: Connector,
  q: SearchQuery,
  tariffs: Tariff[],
  now: Date,
): boolean {
  const kw = connectorPowerW(c) / 1000;
  if (q.minPowerKw !== undefined && kw < q.minPowerKw) return false;
  if (q.maxPowerKw !== undefined && kw > q.maxPowerKw) return false;
  if (q.connectors && !q.connectors.includes(c.standard)) return false;
  if (q.price) {
    const t = primaryTariff(c.tariff_ids, tariffs, now);
    // No known tariff: neither free nor paid.
    if (!t || isFreeTariff(t) !== (q.price === "free")) return false;
  }
  return true;
}

function evseMatches(
  e: Evse,
  q: SearchQuery,
  tariffs: Tariff[],
  now: Date,
): boolean {
  if (q.status && !q.status.includes(e.status)) return false;
  const restrictions = e.parking_restrictions ?? [];
  if (q.parking?.some((p) => !restrictions.includes(p))) return false;
  if (q.excludeParking?.some((p) => restrictions.includes(p))) return false;
  if (q.evseId && normaliseId(e.evse_id ?? "") !== normaliseId(q.evseId))
    return false;
  return e.connectors.some((c) => connectorMatches(c, q, tariffs, now));
}

export function chargerMatches(l: Location, e: Evse, id: string): boolean {
  const n = normaliseId(id);
  return [l.id, e.uid, e.evse_id, e.physical_reference].some(
    (v) => v !== undefined && normaliseId(v) === n,
  );
}

export type LocationSummary = {
  id: string;
  name: string;
  address: string;
  postal_code?: string;
  /** OCPI `state`: state or province, when the CPO sent one. Display only. */
  state?: string;
  city: string;
  country: string;
  coordinates: { lat: number; lng: number };
  /** From the search point, when the search had one. */
  distance_m?: number;
  operator?: string;
  facilities: Facility[];
  parking_type?: Location["parking_type"];
  time_zone: string;
  opening_times?: Location["opening_times"];
  /** OCPI: charging goes on outside the opening times. Absent when the CPO says nothing. */
  charging_when_closed?: boolean;
  evse_count: number;
  available_count: number;
  /** How many EVSEs are in each status, so an app can tell "in use" from "out of order". */
  status_counts: Partial<Record<EvseStatus, number>>;
  /** EVSEs matching the search filters. */
  matching_evse_count: number;
  max_power_kw: number;
  connector_standards: ConnectorType[];
  /**
   * From the cheapest-looking connector tariff; null when no tariff is known. `lead`
   * is its main price component (energy first), for apps that format prices in the
   * driver's own language; absent when free. `others` are the other dimensions that
   * cost something (the first rate of each kind), so a list can say "plus fees"; absent
   * when there are none. `minimum` is set when the tariff has a min_price: a session
   * can cost more than its rates add up to, which a list should say too. A max_price is
   * not an extra charge (it only caps the total), so it is left out on purpose.
   */
  price: {
    free: boolean;
    summary: string;
    currency: string;
    lead?: LeadPrice;
    others?: OtherPrice[];
    minimum?: true;
  } | null;
  last_updated: string;
};

export type LeadPrice = Pick<
  DisplayComponent,
  "type" | "unit" | "priceE4" | "vatIncluded"
>;

/** A paid dimension besides the lead, and whether the tariff puts a condition on it. */
export type OtherPrice = LeadPrice & { conditional: boolean };

/** The component a list shows first: energy, else the first one that costs something. */
function leadPrice(p: DisplayPrice): LeadPrice | undefined {
  const paid = p.components.filter((c) => c.priceE4 > 0);
  const c = paid.find((x) => x.type === "ENERGY") ?? paid[0];
  return c
    ? {
        type: c.type,
        unit: c.unit,
        priceE4: c.priceE4,
        vatIncluded: c.vatIncluded,
      }
    : undefined;
}

/** The paid dimensions other than the lead's, the first rate of each. */
function otherPrices(p: DisplayPrice, lead: LeadPrice): OtherPrice[] {
  const seen = new Set<string>([lead.type]);
  const others: OtherPrice[] = [];
  for (const c of p.components) {
    if (c.priceE4 <= 0 || seen.has(c.type)) continue;
    seen.add(c.type);
    others.push({
      type: c.type,
      unit: c.unit,
      priceE4: c.priceE4,
      vatIncluded: c.vatIncluded,
      conditional: c.conditions.length > 0,
    });
  }
  return others;
}

export type ConnectorDetail = {
  id: string;
  standard: ConnectorType;
  format: Connector["format"];
  power_type: Connector["power_type"];
  max_power_kw: number;
  price: DisplayPrice | null;
  terms_and_conditions?: string;
};

export type EvseDetail = {
  uid: string;
  evse_id?: string;
  status: EvseStatus;
  physical_reference?: string;
  floor_level?: string;
  capabilities: NonNullable<Evse["capabilities"]>;
  parking_restrictions: ParkingRestriction[];
  directions?: Evse["directions"];
  connectors: ConnectorDetail[];
};

export type LocationDetail = LocationSummary & {
  directions?: Location["directions"];
  evses: EvseDetail[];
};

export const kw = (w: number) => Math.round(w / 100) / 10;

/** A session starting at a connector: the location's clock and the connector's limits. */
export function priceMoment(
  c: Connector,
  at: Date,
  timeZone: string,
): PriceMoment {
  const moment: PriceMoment = { at, timeZone };
  const w = connectorPowerW(c);
  if (w > 0) moment.maxPowerKw = w / 1000;
  // max_amperage is per phase; OCPI min_current and max_current are the sum over
  // all phases, so a three-phase 32 A connector can draw up to 96 A.
  if (c.max_amperage > 0)
    moment.maxCurrentA = c.max_amperage * connectorPhases(c);
  return moment;
}

export function priceOf(
  c: Connector,
  tariffs: Tariff[],
  now: Date,
  timeZone: string,
): DisplayPrice | null {
  const t = primaryTariff(c.tariff_ids, tariffs, now);
  return t ? displayPrice(t, priceMoment(c, now, timeZone)) : null;
}

export function summarise(
  s: StoredLocation,
  tariffs: Tariff[],
  matching: number,
  now: Date,
  from?: { lat: number; lng: number },
): LocationSummary {
  const l = s.location;
  const evses = visibleEvses(l);
  const connectors = evses.flatMap((e) => e.connectors);
  const prices = connectors
    .map((c) => primaryTariff(c.tariff_ids, tariffs, now))
    .filter((t): t is Tariff => !!t);
  const free = prices.find(isFreeTariff);
  const shown = free ?? prices[0];
  const display = shown ? displayPrice(shown) : undefined;
  const lead = display && !display.free ? leadPrice(display) : undefined;
  const others = display && lead ? otherPrices(display, lead) : [];
  const summary: LocationSummary = {
    id: locationAppId({
      peerId: s.peerId,
      countryCode: l.country_code,
      partyId: l.party_id,
      id: l.id,
    }),
    name: l.name ?? l.address,
    address: l.address,
    city: l.city,
    country: l.country,
    coordinates: coords(l),
    facilities: l.facilities ?? [],
    time_zone: l.time_zone,
    evse_count: evses.length,
    available_count: evses.filter((e) => e.status === "AVAILABLE").length,
    status_counts: evses.reduce<Partial<Record<EvseStatus, number>>>(
      (n, e) => ({ ...n, [e.status]: (n[e.status] ?? 0) + 1 }),
      {},
    ),
    matching_evse_count: matching,
    max_power_kw: kw(Math.max(0, ...connectors.map(connectorPowerW))),
    connector_standards: [...new Set(connectors.map((c) => c.standard))],
    price: display
      ? {
          free: display.free,
          summary: display.summary,
          currency: display.currency,
          ...(lead ? { lead } : {}),
          ...(others.length ? { others } : {}),
          ...(shown?.min_price && shown.min_price.excl_vat > 0
            ? { minimum: true as const }
            : {}),
        }
      : null,
    last_updated: l.last_updated,
  };
  if (l.postal_code) summary.postal_code = l.postal_code;
  if (l.state) summary.state = l.state;
  if (from) summary.distance_m = Math.round(distanceM(from, coords(l)));
  if (l.operator) summary.operator = l.operator.name;
  if (l.parking_type) summary.parking_type = l.parking_type;
  if (l.opening_times) summary.opening_times = l.opening_times;
  if (l.charging_when_closed !== undefined)
    summary.charging_when_closed = l.charging_when_closed;
  return summary;
}

export function locationDetail(
  s: StoredLocation,
  tariffs: Tariff[],
  now = new Date(),
): LocationDetail {
  const l = s.location;
  const evses = visibleEvses(l);
  const detail: LocationDetail = {
    ...summarise(s, tariffs, evses.length, now),
    evses: evses.map((e) => {
      const d: EvseDetail = {
        uid: e.uid,
        status: e.status,
        capabilities: e.capabilities ?? [],
        parking_restrictions: e.parking_restrictions ?? [],
        connectors: e.connectors.map((c) => {
          const cd: ConnectorDetail = {
            id: c.id,
            standard: c.standard,
            format: c.format,
            power_type: c.power_type,
            max_power_kw: kw(connectorPowerW(c)),
            price: priceOf(c, tariffs, now, l.time_zone),
          };
          if (c.terms_and_conditions)
            cd.terms_and_conditions = c.terms_and_conditions;
          return cd;
        }),
      };
      if (e.evse_id) d.evse_id = e.evse_id;
      if (e.physical_reference) d.physical_reference = e.physical_reference;
      if (e.floor_level) d.floor_level = e.floor_level;
      if (e.directions) d.directions = e.directions;
      return d;
    }),
  };
  if (l.directions) detail.directions = l.directions;
  return detail;
}

/** The tariffs a set of locations refer to, by peer. */
export async function tariffsFor(
  store: LocationStore,
  locations: StoredLocation[],
): Promise<Map<string, Tariff[]>> {
  const ids = new Map<string, Set<string>>();
  for (const s of locations)
    for (const e of s.location.evses ?? [])
      for (const c of e.connectors)
        for (const t of c.tariff_ids ?? []) {
          if (!ids.has(s.peerId)) ids.set(s.peerId, new Set());
          ids.get(s.peerId)!.add(t);
        }
  const out = new Map<string, Tariff[]>();
  for (const [peerId, set] of ids)
    out.set(
      peerId,
      (await store.findTariffs(peerId, [...set])).map((t) => t.tariff),
    );
  return out;
}

/**
 * A location's tariffs: those of the same peer and the same party. Tariff IDs are
 * unique only per country_code and party_id, so another party's tariff with the same
 * ID is a different tariff.
 */
export function tariffsOfLocation(
  s: StoredLocation,
  byPeer: Map<string, Tariff[]>,
): Tariff[] {
  return (byPeer.get(s.peerId) ?? []).filter(
    (t) =>
      t.country_code === s.location.country_code &&
      t.party_id === s.location.party_id,
  );
}

export type SearchResult = {
  items: LocationSummary[];
  /** Matches among the candidates read (at most SEARCH_LIMITS.candidates). */
  total: number;
  limit: number;
  offset: number;
};

/** Whether an EVSE passes the search's EVSE and connector filters. */
export function evseMatchesQuery(
  l: Location,
  e: Evse,
  q: SearchQuery,
  tariffs: Tariff[],
  now: Date,
): boolean {
  return (
    evseMatches(e, q, tariffs, now) &&
    (!q.chargerId || chargerMatches(l, e, q.chargerId))
  );
}

/**
 * One location against the search: how many EVSEs pass the EVSE filters, its distance
 * from the search point, and whether it is a hit (in the radius, matching the words and
 * facilities, with at least one matching EVSE).
 */
export function assess(
  s: StoredLocation,
  q: SearchQuery,
  tariffs: Tariff[],
  now: Date,
): { matching: number; distance?: number; hit: boolean } {
  const l = s.location;
  const distance = q.near ? distanceM(q.near, coords(l)) : undefined;
  const matching = visibleEvses(l).filter((e) =>
    evseMatchesQuery(l, e, q, tariffs, now),
  ).length;
  const inRadius = !q.near || distance! <= q.near.radiusM;
  const wordsHold =
    !q.text || words(q.text).every((w) => searchText(l).includes(w));
  const facilitiesHold = !q.facilities?.some(
    (f) => !(l.facilities ?? []).includes(f),
  );
  return {
    matching,
    distance,
    hit: inRadius && wordsHold && facilitiesHold && matching > 0,
  };
}

/**
 * The store's candidates for a search, and their tariffs.
 */
export async function candidatesFor(
  store: LocationStore,
  peerIds: string[],
  q: SearchQuery,
) {
  const filter: CandidateFilter = {
    peerIds,
    limit: SEARCH_LIMITS.candidates,
  };
  if (q.near) {
    filter.bbox = boundingBox(q.near.lat, q.near.lng, q.near.radiusM);
    filter.near = { lat: q.near.lat, lng: q.near.lng };
  }
  if (q.text) filter.words = words(q.text);
  const id = q.evseId ?? q.chargerId;
  if (id) filter.id = normaliseId(id);
  const candidates = peerIds.length ? await store.findLocations(filter) : [];
  return { candidates, byPeer: await tariffsFor(store, candidates) };
}

export async function searchLocations(
  store: LocationStore,
  peerIds: string[],
  q: SearchQuery,
  now = new Date(),
): Promise<SearchResult> {
  const { candidates, byPeer } = await candidatesFor(store, peerIds, q);

  const hits: { s: StoredLocation; matching: number; distance?: number }[] = [];
  for (const s of candidates) {
    if (!s.location.publish || !peerIds.includes(s.peerId)) continue;
    const a = assess(s, q, tariffsOfLocation(s, byPeer), now);
    if (a.hit) hits.push({ s, matching: a.matching, distance: a.distance });
  }
  hits.sort((a, b) =>
    a.distance !== undefined && b.distance !== undefined
      ? a.distance - b.distance
      : (a.s.location.name ?? a.s.location.address).localeCompare(
          b.s.location.name ?? b.s.location.address,
        ),
  );
  return {
    items: hits
      .slice(q.offset, q.offset + q.limit)
      .map((h) =>
        summarise(h.s, tariffsOfLocation(h.s, byPeer), h.matching, now, q.near),
      ),
    total: hits.length,
    limit: q.limit,
    offset: q.offset,
  };
}
