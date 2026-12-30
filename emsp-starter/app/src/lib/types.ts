/**
 * The shapes of the server's app API (see the server README, "Locations and tariffs"
 * and "Driver accounts and sign-in"). The app shares no code with the server, so they
 * are written out here; the offline demo data in `src/demo/locations.json` is made by
 * the server's own code, and a server test keeps it current.
 */
export type Mode = "demo" | "live";

export type EvseStatus =
  | "AVAILABLE"
  | "BLOCKED"
  | "CHARGING"
  | "INOPERATIVE"
  | "OUTOFORDER"
  | "PLANNED"
  | "REMOVED"
  | "RESERVED"
  | "UNKNOWN";

export type ConnectorStandard = string;

export type RegularHours = {
  weekday: number;
  period_begin: string;
  period_end: string;
};

export type OpeningTimes = {
  twentyfourseven: boolean;
  regular_hours?: RegularHours[];
  exceptional_openings?: { period_begin: string; period_end: string }[];
  exceptional_closings?: { period_begin: string; period_end: string }[];
};

export type DisplayText = { language: string; text: string };

export type PriceUnit = "kWh" | "hour" | "session";
export type PriceType = "ENERGY" | "TIME" | "PARKING_TIME" | "FLAT";

export type LeadPrice = {
  type: PriceType;
  unit: PriceUnit;
  /** Ten-thousandths of the currency's major unit: 4235 is €0.4235. */
  priceE4: number;
  vatIncluded: boolean;
};

export type DisplayComponent = LeadPrice & {
  /** The server's English text, for example "€0.35 per kWh". */
  text: string;
  /** When it applies, in English, for example ["Mon–Fri", "08:00–20:00"]. */
  conditions: string[];
  /**
   * Only on a rate in `now.others` that is added to what applies now later in the
   * session: from when, in English, for example ["after 45 min"]. Older servers do not
   * send it.
   */
  later?: string[];
};

/** What a driver who starts a session at the moment of the request is told. */
export type PriceNow = {
  /** The rate that applies per dimension, with its own conditions, if it has any. */
  components: DisplayComponent[];
  /**
   * Rates that price a dimension instead of the one in `components` when the car
   * charges at a power or current they name; each with its condition. Older servers
   * do not send it.
   */
  tiers?: DisplayComponent[];
  /** The other rates, each with when it applies; those with `later` are added later. */
  others: DisplayComponent[];
  /** The operator lists several rates of one kind without saying when each applies. */
  unexplained: boolean;
};

export type DisplayPrice = {
  tariffId: string;
  currency: string;
  free: boolean;
  components: DisplayComponent[];
  /** Older servers do not send it. */
  now?: PriceNow;
  minPrice?: string;
  maxPrice?: string;
  altText?: string;
  summary: string;
};

/** One charger of a place, as the grouped search lists it (see the server README, "Places"). */
export type PlaceEvse = {
  uid: string;
  evse_id?: string;
  /** What is printed on the charger. Often absent. */
  physical_reference?: string;
  floor_level?: string;
  status: EvseStatus;
  /** Position from 1 in the operator's order across the place's members. */
  order: number;
  max_power_kw: number;
  connector_standards: ConnectorStandard[];
  price_summary?: string;
};

/** One OCPI Location of a place. A start addresses it: `locationId` with an EVSE `uid`. */
export type PlaceMember = {
  locationId: string;
  name: string;
  evse_count: number;
  evses: PlaceEvse[];
};

export type LocationSummary = {
  /**
   * A location's ID; for a place (`place: true`) the place's ID, which changes when a
   * member joins or leaves a search. Use it only as a key within one response; never
   * store it or send it to the server.
   */
  id: string;
  /** Present on a place of the grouped search (`group=place`). */
  place?: true;
  member_count?: number;
  members?: PlaceMember[];
  /**
   * A place whose members keep different hours: open when any member is, absent when
   * unknown. A place with one set of hours says it in `opening_times`.
   */
  open_now?: boolean;
  name: string;
  address: string;
  postal_code?: string;
  /** State or province, when the CPO sent one. Older servers do not send it. */
  state?: string;
  city: string;
  country: string;
  coordinates: { lat: number; lng: number };
  distance_m?: number;
  operator?: string;
  facilities: string[];
  parking_type?: string;
  time_zone: string;
  opening_times?: OpeningTimes;
  /**
   * OCPI: charging goes on outside the opening times. Absent when the CPO says
   * nothing; older servers send it only on the location itself.
   */
  charging_when_closed?: boolean;
  evse_count: number;
  available_count: number;
  /** EVSEs per status; older servers may not send it. */
  status_counts?: Partial<Record<EvseStatus, number>>;
  matching_evse_count: number;
  max_power_kw: number;
  connector_standards: ConnectorStandard[];
  price: {
    free: boolean;
    summary: string;
    currency?: string;
    /** The members' prices differ and this is the lowest. */
    from?: true;
    lead?: LeadPrice;
    /**
     * The other dimensions that cost something, the first rate of each; `conditional`
     * when the tariff limits it to certain times or conditions. Older servers do not
     * send it.
     */
    others?: (LeadPrice & { conditional: boolean })[];
    /** The tariff has a minimum charge: a session can cost more than its rates add up to. */
    minimum?: true;
  } | null;
  last_updated: string;
};

export type ConnectorDetail = {
  id: string;
  standard: ConnectorStandard;
  format: "SOCKET" | "CABLE";
  power_type: string;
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
  capabilities: string[];
  parking_restrictions: string[];
  directions?: DisplayText[];
  connectors: ConnectorDetail[];
};

export type LocationDetail = LocationSummary & {
  directions?: DisplayText[];
  evses: EvseDetail[];
};

export type SearchResult = {
  mode: Mode;
  items: LocationSummary[];
  total: number;
  /** Grouped search: the matching chargers in those places. */
  total_chargers?: number;
  limit: number;
  offset: number;
};

export type AuthSession = {
  accessToken: string;
  refreshToken: string;
  /** When the access token expires, ISO 8601. */
  expiresAt: string;
};

export type Driver = {
  id: string;
  email: string;
  status: string;
  hasCard: boolean;
  mode: Mode;
};
