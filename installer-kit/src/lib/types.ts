export type SiteInput = {
  name: string;
  address: string;
  city: string;
  state: string;
  postalCode: string;
  /** ISO 3166-1 alpha-3, as the Ivora locations API expects. */
  country: string;
};

export type Site = SiteInput & {
  id: string;
  /** Ivora location resource ID (demo: a demo-* ID). */
  locationId: string;
  /** ISO 4217 code of the location, when the API or the demo gives one. */
  currency?: string;
};

/** An Ivora location the installer can pick instead of creating a new site. */
export type LocationOption = {
  locationId: string;
  name: string;
  address: string;
  /** ISO 4217 code when the location carries one. */
  currency?: string;
};

export type ConnectionState = "waiting" | "connected" | "booted" | "offline";

export type Connector = {
  /** Connector resource ID from the stations API (commands take it). */
  resourceId: string;
  /** OCPP 1.6 connector number on the station. */
  number: number;
  /** Stable sticker code, assigned once and never derived from an ID. */
  code?: string;
  /** OCPP status from the last refresh, when the API reports one. */
  status?: string | null;
};

export type BootInfo = {
  vendor: string | null;
  model: string | null;
  firmware: string | null;
};

export type TestPhase =
  "starting" | "charging" | "stopping" | "done" | "failed";

export type TestRun = {
  /** Increments per test, so each test has its own idempotency keys. */
  attempt: number;
  phase: TestPhase;
  connectorNumber: number;
  requestedAt: string;
  transactionId?: string;
  startedAt?: string;
  finishedAt?: string;
  energyWh: number;
  passed?: boolean;
  /** Error code when the test failed (API code or a local one). */
  errorCode?: string;
};

/**
 * Sessions started with the INSTALLER-TEST token are commissioning tests,
 * not customer sessions. Every record that shows one uses this label.
 */
export const TEST_SESSION_LABEL = "Test session (not billed)";

export type ConfigKey = "HeartbeatInterval" | "MeterValueSampleInterval";

export type ConfigReadback = {
  readAt: string;
  values: Record<ConfigKey, string | null>;
};

export type Charger = {
  id: string;
  siteId: string;
  /** The charger's own ID (its OCPP identity), as entered in the wizard. */
  name: string;
  stationId: string;
  /** The full OCPP URL the charger connects to. */
  connectionUrl: string;
  /**
   * The project address to enter on a charger that appends its own ID (Ivora's
   * connection_base_url); null on the legacy address.
   */
  connectionBaseUrl?: string | null;
  /**
   * Registered by name because Ivora answered project_urls_disabled: the legacy
   * address, which needs the username as well as the password.
   */
  registeredByName?: boolean;
  /** Basic auth username the charger sends: its charger ID, else its name. */
  username: string;
  createdAt: string;
  demo: boolean;
  /** Masked after first display; the plain password is never stored. */
  passwordMasked: string;
  /** False when the last password change could not be confirmed. */
  passwordSet: boolean;
  state: ConnectionState;
  /** When the station was last seen connecting or booting. */
  lastChangeAt: string;
  boot?: BootInfo;
  connectors: Connector[];
  test?: TestRun;
  config?: ConfigReadback;
  /** Minor units of `tariffCurrency` per kWh (cents for USD). */
  tariffMinorPerKwh?: number;
  /** ISO 4217 code of the price; unset on a record that predates it means the default. */
  tariffCurrency?: string;
  /** Set by "Mark in service"; no test session can start after it. */
  inServiceAt?: string;
  /** Counters that make idempotency keys unique per record and action. */
  seq: { credentials: number; test: number; config: number; address?: number };
};
