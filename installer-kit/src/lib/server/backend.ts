import "server-only";
import type {
  BootInfo,
  ConfigKey,
  ConnectionState,
  LocationOption,
  Site,
} from "../types";

export type StationSnapshot = {
  state: ConnectionState;
  boot: BootInfo | null;
  connectors: {
    resourceId: string;
    number: number;
    /** OCPP connector status when the API reports one. */
    status: string | null;
  }[];
};

/** Where a charger connects, as Ivora reports it. */
export type StationAddress = {
  /**
   * The name to show: the charger ID, else the name (stationName). Ivora's own name
   * for a station on the project address is p<project id>-<charger_id>.
   */
  name: string;
  /** The full OCPP URL. */
  connectionUrl: string;
  /** The project address for a charger that appends its own ID; null on the legacy address. */
  connectionBaseUrl: string | null;
  /** The Basic authentication username: the charger ID, else the name. */
  username: string;
};

export type TransactionSnapshot = {
  transactionId: string;
  active: boolean;
  startedAt: string | null;
  endedAt: string | null;
  energyWh: number;
  connectorResourceId: string | null;
  /** The API's masked token value (last four characters), if any. */
  idToken: string | null;
};

/**
 * Everything the installer kit asks of a charging backend. The live
 * implementation calls the Ivora API; the demo one simulates a charger and
 * never touches the network. `key` arguments are idempotency keys derived
 * from our own record and action.
 */
export interface Backend {
  readonly demo: boolean;
  listLocations(): Promise<LocationOption[]>;
  createLocation(site: Site, key: string): Promise<string>;
  /**
   * Registers a station with exactly one of chargerId (the project address, which
   * takes a password alone) or name (the legacy address, which needs the username).
   */
  createStation(
    input: {
      key: string;
      reference: string;
      locationId: string;
      connectors: number;
    } & (
      { chargerId: string; name?: never } | { name: string; chargerId?: never }
    ),
  ): Promise<StationAddress & { stationId: string }>;
  /**
   * Moves a station registered by name to the project address under chargerId, only
   * before its first connection (409 station_connected afterwards). The password
   * set earlier moves with it.
   */
  moveToProjectAddress(
    stationId: string,
    chargerId: string,
    key: string,
  ): Promise<StationAddress>;
  setPassword(stationId: string, password: string, key: string): Promise<void>;
  getStation(stationId: string): Promise<StationSnapshot>;
  startCharging(
    stationId: string,
    connectorResourceId: string,
    key: string,
  ): Promise<void>;
  /**
   * The newest session that this kit's test token started on the connector at
   * or after `since`. A session from any other token is never returned.
   */
  findTransaction(
    stationId: string,
    connectorResourceId: string,
    since: string,
  ): Promise<TransactionSnapshot | null>;
  /** Whether any session, whoever started it, is active on the connector. */
  hasActiveTransaction(
    stationId: string,
    connectorResourceId: string,
  ): Promise<boolean>;
  getTransaction(transactionId: string): Promise<TransactionSnapshot>;
  stopCharging(
    stationId: string,
    transactionId: string,
    key: string,
  ): Promise<void>;
  /** Ask the charger for its configuration, then read the recorded values. */
  readConfiguration(
    stationId: string,
    keys: ConfigKey[],
    key: string,
  ): Promise<Record<ConfigKey, string | null>>;
  /** Change one standard OCPP 1.6 key; returns the charger's answer. */
  changeConfiguration(
    stationId: string,
    configKey: ConfigKey,
    value: string,
    key: string,
  ): Promise<string>;
}
