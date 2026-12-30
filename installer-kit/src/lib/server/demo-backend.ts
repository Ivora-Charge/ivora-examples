import "server-only";
import { randomUUID } from "node:crypto";
import type { Backend, StationAddress, TransactionSnapshot } from "./backend";
import { HttpError } from "./errors";
import { stationName } from "../station-name";
import {
  DEMO_BOOT,
  DEMO_LOCATIONS,
  DEMO_METER_START_WH,
  demoMeterWh,
  demoState,
} from "../demo";
import type { ConfigKey } from "../types";

type DemoStation = {
  /** Like the API: p<project id>-<charger_id> on the project address, else the name. */
  name: string;
  charger_id: string | null;
  createdAt: string;
  connectors: number;
  config: Record<ConfigKey, string>;
  tx?: { id: string; connector: string; startedAt: string; endedAt?: string };
};

const g = globalThis as unknown as {
  __installerKitDemo?: Map<string, DemoStation>;
};
const stations = () => (g.__installerKitDemo ??= new Map());

/** A sample project ID: demo chargers never connect anywhere. */
const DEMO_PROJECT_ID = 9000;
const DEMO_BASE_URL = `wss://ocpp.demo.invalid/${DEMO_PROJECT_ID}/`;

/** Ivora's name for a station registered with charger_id. */
const demoApiName = (chargerId: string) => `p${DEMO_PROJECT_ID}-${chargerId}`;

/** The station's identity on the project address, as the API records it. */
const onProject = (chargerId: string) => ({
  name: demoApiName(chargerId),
  charger_id: chargerId,
});

/** Where a demo station connects, read from its record like the live backend. */
function addressOf(
  s: Pick<DemoStation, "name" | "charger_id">,
): StationAddress {
  return s.charger_id !== null
    ? {
        // The project address shape: the base to enter, and the full URL with the ID.
        name: stationName(s),
        connectionUrl: `${DEMO_BASE_URL}${encodeURIComponent(s.charger_id)}`,
        connectionBaseUrl: DEMO_BASE_URL,
        username: s.charger_id,
      }
    : {
        // The legacy global address shape, which needs the username.
        name: stationName(s),
        connectionUrl: `wss://ocpp.demo.invalid/sp1/${encodeURIComponent(s.name)}`,
        connectionBaseUrl: null,
        username: s.name,
      };
}

function station(id: string) {
  const s = stations().get(id);
  if (!s) throw new HttpError(404, "not_found", "Unknown demo station.");
  return s;
}

function snapshot(s: DemoStation, now = Date.now()): TransactionSnapshot {
  const tx = s.tx!;
  const end = tx.endedAt ? Date.parse(tx.endedAt) : now;
  return {
    transactionId: tx.id,
    connectorResourceId: tx.connector,
    idToken: "****TEST",
    active: !tx.endedAt,
    startedAt: tx.startedAt,
    endedAt: tx.endedAt ?? null,
    energyWh: demoMeterWh(end - Date.parse(tx.startedAt)) - DEMO_METER_START_WH,
  };
}

/**
 * The demo implementation of the backend. It simulates one charger per
 * station in memory and never sends a request anywhere: no charger commands,
 * no payments, no network.
 */
export const demoBackend: Backend = {
  demo: true,

  async listLocations() {
    return DEMO_LOCATIONS;
  },

  async createLocation() {
    return `demo-loc-${randomUUID().slice(0, 8)}`;
  },

  async createStation({ chargerId, name, connectors }) {
    const stationId = `demo-${randomUUID().slice(0, 8)}`;
    const s: DemoStation = {
      ...(chargerId !== undefined
        ? onProject(chargerId)
        : { name, charger_id: null }),
      createdAt: new Date().toISOString(),
      connectors,
      config: { HeartbeatInterval: "300", MeterValueSampleInterval: "60" },
    };
    stations().set(stationId, s);
    return { stationId, ...addressOf(s) };
  },

  async moveToProjectAddress(stationId, chargerId) {
    const s = station(stationId);
    if (demoState(s.createdAt) !== "waiting")
      throw new HttpError(
        409,
        "station_connected",
        "The charger has already connected under its name.",
      );
    Object.assign(s, onProject(chargerId));
    return addressOf(s);
  },

  async setPassword(stationId) {
    station(stationId);
  },

  async getStation(stationId) {
    const s = station(stationId);
    const state = demoState(s.createdAt);
    return {
      state,
      boot: state === "booted" ? DEMO_BOOT : null,
      connectors: Array.from({ length: s.connectors }, (_, i) => ({
        resourceId: `${stationId}-c${i + 1}`,
        number: i + 1,
        status: null,
      })),
    };
  },

  async startCharging(stationId, connector) {
    const s = station(stationId);
    if (demoState(s.createdAt) !== "booted")
      throw new HttpError(409, "station_offline", "The charger is offline.");
    s.tx = {
      id: `demo-tx-${randomUUID().slice(0, 8)}`,
      connector,
      startedAt: new Date().toISOString(),
    };
  },

  async findTransaction(stationId) {
    const s = station(stationId);
    return s.tx ? snapshot(s) : null;
  },

  async hasActiveTransaction(stationId, connector) {
    const tx = station(stationId).tx;
    return !!tx && !tx.endedAt && tx.connector === connector;
  },

  async getTransaction(transactionId) {
    for (const s of stations().values())
      if (s.tx?.id === transactionId) return snapshot(s);
    throw new HttpError(404, "not_found", "Unknown demo transaction.");
  },

  async stopCharging(stationId) {
    const s = station(stationId);
    if (s.tx && !s.tx.endedAt) s.tx.endedAt = new Date().toISOString();
  },

  async readConfiguration(stationId, keys) {
    const s = station(stationId);
    return Object.fromEntries(keys.map((k) => [k, s.config[k]])) as Record<
      ConfigKey,
      string
    >;
  },

  async changeConfiguration(stationId, configKey, value) {
    station(stationId).config[configKey] = value;
    return "Accepted";
  },
};
