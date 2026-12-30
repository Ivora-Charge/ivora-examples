import "server-only";
import { stationName } from "../ivora/station-name";
import type { z } from "zod";
import { atLeast } from "@/lib/roles";
import { newStickerCode } from "@/lib/sticker-codes";
import { whToKwh } from "@/lib/units";
import {
  describeError,
  idempotencyKey,
  IvoraError,
  type IvoraClient,
  type Location,
  type Operation,
  type Station,
  type StationInput,
  type Transaction,
} from "../ivora";
import {
  ensureStaffToken,
  isStaffSession,
  type LiveDeps,
} from "../live/service";
import type { StationSiteStore } from "../hosts/station-sites";
import { narrow, observeStationSince, type SiteScope } from "../scope";
import type { Staff } from "../team/types";
import { addChargerInput, connectorNumber, editChargerInput } from "./input";
import { generatePassword } from "./password";
import {
  ChargerError,
  notAllowed,
  notFound,
  RUNNING_PHASES,
  testBusy,
  type ChargerRecord,
  type ChargerStore,
  type ConnectionTest,
  type RemoteTest,
} from "./types";

// Charger rules, shared by demo and live mode. Every function that changes something
// checks the signed-in staff member's role here, on the server (technicians and above
// add, test, edit and print; managers and owners remove), and the store checks it again
// in the same statement as the write. Every Ivora write sends an Idempotency-Key
// derived from our own charger record and action. Logs carry error codes and request
// IDs only, never the charger password.

export interface ChargerDeps {
  store: ChargerStore;
  ivora: IvoraClient;
  /** The Live view's store and client: the operator's staff token lives there. */
  live: LiveDeps;
  /** Where each charger's site is recorded, for host users' history (optional). */
  stationSites?: StationSiteStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** A last OCPP message older than this fails the heartbeat check (Ivora asks for 60 s). */
export const HEARTBEAT_FRESH_SECONDS = 300;
/** A test whose session the charger has not reported by then fails. */
const TEST_TIMEOUT_MS = 2 * 60_000;
/** How long an action waits for the charger to answer a command (one try a second). */
const OPERATION_POLLS = 8;

const nowOf = (d: ChargerDeps) => (d.now ?? Date.now)();
const sleepOf = (d: ChargerDeps) =>
  d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

/** external_reference of the station and of a site created with it. */
export const chargerReference = (id: string) => `cpo-charger-${id}`;
export const siteReference = (id: string) => `cpo-site-${id}`;

function requireTechnician(actor: Staff) {
  if (!atLeast(actor.role, "technician")) throw notAllowed();
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success)
    throw new ChargerError(
      "invalid",
      r.error.issues[0]?.message ?? "Check the form and try again.",
    );
  return r.data;
}

function logIvora(what: string, e: unknown) {
  if (e instanceof IvoraError)
    console.error(
      `cpo-starter-kit: ${what} failed:`,
      `${e.code} (HTTP ${e.status}) ${e.requestId ?? ""}`,
    );
}

/**
 * Answers that say something under this record may already exist in Ivora (a key
 * used before with another body, or our external_reference already taken): never a
 * reason to drop the record.
 */
const MAY_EXIST = new Set([
  "idempotency_key_reused",
  "external_reference_taken",
]);

/**
 * Gates Ivora checks for a key it has not seen before, ahead of the reference check:
 * on a record retried with a new key they may hide a station made earlier.
 */
const GATED = new Set([
  "payment_method_required",
  "billing_suspended",
  "self_serve_charger_cap",
]);

/** A create the API refused outright: nothing was made, so the record can go. */
function definitelyFailed(e: unknown): boolean {
  return (
    e instanceof IvoraError &&
    !MAY_EXIST.has(e.code) &&
    e.status >= 400 &&
    e.status < 500 &&
    e.status !== 408 &&
    e.status !== 429 &&
    e.code !== "request_in_progress"
  );
}

/** Waits briefly for a command, credentials change or edit to be answered. */
async function settle(d: ChargerDeps, op: Operation): Promise<Operation> {
  for (let i = 0; i < OPERATION_POLLS && op.status === "dispatching"; i++) {
    await sleepOf(d)(1000);
    op = await d.ivora.getOperation(op.id);
  }
  return op;
}

function rejection(op: Operation): { code: string; message: string } {
  const e = op.result?.error as { code?: unknown; message?: unknown } | null;
  return {
    code: typeof e?.code === "string" ? e.code : "rejected",
    message:
      typeof e?.message === "string" ? e.message : "The request was rejected",
  };
}

const chargerStatus = (op: Operation) =>
  typeof op.result?.charger_status === "string"
    ? op.result.charger_status
    : null;

// ---- Project address ----

/**
 * Ivora's own error code when project addresses (per-project charger URLs) are off
 * for the project. It is the only answer on which the kit registers by name instead.
 */
export const PROJECT_URLS_DISABLED = "project_urls_disabled";

/** Shown when the kit had to register a new charger by name. */
export const LEGACY_ADDRESS_NOTICE =
  "Project addresses are turned off for this Ivora project, so Ivora registered the charger on the legacy address under its name. On that address the charger must send the username as well as the password. Once project addresses are on, use “Move to the project address” on the charger page before the charger first connects.";

/**
 * Shown when the kit adopted a station an earlier version registered by name that
 * has never connected: the charger page offers the move.
 */
export const ADOPTED_LEGACY_NOTICE =
  "An earlier version of the kit had already registered this charger by name, so it is on the legacy address. On that address the charger must send the username as well as the password. Before the charger first connects, use “Move to the project address” on the charger page.";

/** Shown when the adopted by-name station has already connected: no move. */
export const ADOPTED_LEGACY_CONNECTED_NOTICE =
  "An earlier version of the kit had already registered this charger by name, so it is on the legacy address, where the charger must send the username as well as the password. It has already connected, so it stays on that address. To use the project address, remove it and add it again.";

/** Shown when a move to the project address is refused because they are off. */
const PROJECT_ADDRESSES_OFF =
  "Project addresses are turned off for this Ivora project, so the charger stays on the legacy address. Ask Ivora to turn them on, then try again.";

/** Shown when a move is asked for after the charger's first connection. */
const MOVE_AFTER_CONNECT =
  "This charger has already connected, so it stays on its current address. To use the project address, remove it and add it again.";

/**
 * The charger has never sent Ivora an OCPP message: no connection now, no protocol,
 * no last message and no boot values. Only then can its identity still change.
 */
export function neverConnected(s: Station): boolean {
  return !s.online && !s.protocol && !s.last_seen && !s.vendor && !s.model;
}

/**
 * Offered for a station registered by name (the legacy address, which needs the
 * username) that has never connected. After the first connection Ivora refuses it.
 */
export function canMoveToProjectAddress(s: Station | null): boolean {
  return Boolean(s && !s.charger_id && neverConnected(s));
}

/**
 * The notice for a station the kit adopted instead of creating: none on the project
 * address; on the legacy address, the move while it has never connected.
 */
function adoptedNotice(s: Station): string | null {
  if (s.charger_id) return null;
  return canMoveToProjectAddress(s)
    ? ADOPTED_LEGACY_NOTICE
    : ADOPTED_LEGACY_CONNECTED_NOTICE;
}

/** The charger's identity as the kit's record keeps it (3 to 36 characters). */
const RECORD_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,35}$/;
const identityOf = (s: Station) =>
  s.charger_id && RECORD_NAME.test(s.charger_id) ? s.charger_id : s.name;

// ---- Reading ----

export interface ConnectorView {
  id: number;
  number: number;
  status: string | null;
  maxPowerKw: number | null;
  code: string | null;
}

export interface ChargerView {
  /** For forms and links: the kit record ID, or `station-<id>` before the kit has one. */
  key: string;
  recordId: string | null;
  stationId: number | null;
  name: string;
  label: string;
  locationId: number | null;
  siteName: string | null;
  /** Added in the kit, but not (yet) registered in Ivora: "Finish adding". */
  pending: boolean;
  /** In the kit, but Ivora no longer has its station (deleted elsewhere). */
  missing: boolean;
  online: boolean;
  protocol: string | null;
  vendor: string | null;
  model: string | null;
  lastSeen: string | null;
  /** The full address the charger connects to. */
  connectionUrl: string | null;
  /**
   * The project address to enter on a charger that appends its own ID; null on the
   * legacy address (registered by name, or project addresses off).
   */
  connectionBaseUrl: string | null;
  username: string | null;
  /** Its station exists and was registered by name, so it must send the username. */
  registeredByName: boolean;
  /** Registered by name and never connected: it can move to the project address. */
  canMoveToProjectAddress: boolean;
  passwordSet: boolean;
  connectors: ConnectorView[];
  connectionTest: ConnectionTest | null;
  remoteTest: RemoteTest | null;
}

export type ChargersResult =
  | {
      ok: true;
      chargers: ChargerView[];
      sites: Location[];
      truncated: boolean;
    }
  | { ok: false; error: string };

function view(
  r: ChargerRecord | null,
  s: Station | null,
  sites: Map<number, string>,
  missing = false,
): ChargerView {
  const locationId = s?.location_id ?? r?.locationId ?? null;
  const codes = new Map((r?.codes ?? []).map((c) => [c.connectorNumber, c]));
  const connectors: ConnectorView[] = s
    ? s.connectors.map((c, i) => {
        const number = c.number ?? i + 1;
        return {
          id: c.id,
          number,
          status: c.status ?? null,
          maxPowerKw: c.max_power_w ? c.max_power_w / 1000 : null,
          code: codes.get(number)?.code ?? null,
        };
      })
    : [];
  return {
    key: r ? r.id : `station-${s!.id}`,
    recordId: r?.id ?? null,
    stationId: s?.id ?? r?.stationId ?? null,
    // On the project address Ivora's name is p<tenant>-<charger_id>; the charger
    // knows itself by its charger ID.
    name: s ? stationName(s) : r!.name,
    label: r?.label ?? (s ? stationName(s) : r!.name),
    locationId,
    siteName:
      (locationId !== null ? sites.get(locationId) : undefined) ??
      r?.newSite?.name ??
      null,
    pending: Boolean(r && !r.stationId),
    missing,
    online: s?.online ?? false,
    protocol: s?.protocol ?? null,
    vendor: s?.vendor ?? null,
    model: s?.model ?? null,
    lastSeen: s?.last_seen ?? null,
    connectionUrl: s?.connection_url ?? r?.connectionUrl ?? null,
    connectionBaseUrl: s?.connection_base_url ?? null,
    username: s?.username ?? (s ? stationName(s) : (r?.name ?? null)),
    registeredByName: Boolean(s && !s.charger_id),
    canMoveToProjectAddress: !missing && canMoveToProjectAddress(s),
    passwordSet: Boolean(r?.passwordSetAt),
    connectors,
    connectionTest: r?.connectionTest ?? null,
    remoteTest: r?.remoteTest ?? null,
  };
}

/**
 * Every charger: the stations in the Ivora project, joined with the kit's records.
 * Records the kit is still adding show as pending; stations removed from the kit stay
 * hidden (Ivora keeps a station with charging history).
 */
export async function loadChargers(
  deps: ChargerDeps,
  staff: Staff,
  o: { filter?: SiteScope | null } = {},
): Promise<ChargersResult> {
  // A host user sees only their host's sites (strictly); operator staff may filter.
  const { d, scope } = narrow(deps, staff, o.filter ?? null);
  let stations, locations, records;
  try {
    [stations, locations, records] = await Promise.all([
      d.ivora.listAllStations(),
      d.ivora.listAllLocations(),
      d.store.list(staff.operatorId),
    ]);
  } catch (e) {
    if (!(e instanceof IvoraError)) throw e;
    logIvora("chargers list", e);
    return { ok: false, error: describeError(e) };
  }
  // Records where the chargers are now, so a move between sites is known soon after it
  // happens (a host user's history starts there). Changes nothing this page shows.
  await observeStationSince(d, staff, stations.data);
  const sites = new Map(locations.data.map((l) => [l.id, l.name]));
  const listed = new Set(stations.data.map((s) => s.id));
  // In a scope, only the records of its chargers (and of chargers still being added
  // at its sites): a record whose station is outside it is not "missing", just not
  // this view's.
  const inView = (r: ChargerRecord) =>
    !scope ||
    (r.stationId ? listed.has(r.stationId) : scope.allows(r.locationId));
  const active = records.filter((r) => !r.removedAt && inView(r));
  const byStation = new Map(
    active.filter((r) => r.stationId).map((r) => [r.stationId!, r]),
  );
  const removed = new Set(
    records.filter((r) => r.removedAt && r.stationId).map((r) => r.stationId!),
  );
  const seen = new Set<number>();
  const chargers: ChargerView[] = [];
  for (const s of stations.data) {
    const r = byStation.get(s.id) ?? null;
    if (!r && removed.has(s.id)) continue;
    seen.add(s.id);
    chargers.push(view(r, s, sites));
  }
  // Records without a station yet, or whose station is gone from Ivora (unless the
  // list stopped early, when it may just not have been read).
  for (const r of active)
    if (!r.stationId) chargers.push(view(r, null, sites));
    else if (!seen.has(r.stationId) && !stations.truncated)
      chargers.push(view(r, null, sites, true));
  chargers.sort(
    (a, b) =>
      Number(b.pending) - Number(a.pending) || a.label.localeCompare(b.label),
  );
  return {
    ok: true,
    chargers,
    sites: [...locations.data].sort((a, b) => a.name.localeCompare(b.name)),
    truncated: stations.truncated || locations.truncated,
  };
}

/** One charger by its key (record ID or `station-<id>`), or null. */
export async function loadCharger(
  d: ChargerDeps,
  staff: Staff,
  key: string,
): Promise<
  | { ok: true; charger: ChargerView | null; sites: Location[] }
  | { ok: false; error: string }
> {
  const all = await loadChargers(d, staff);
  if (!all.ok) return all;
  return {
    ok: true,
    charger:
      all.chargers.find(
        (c) =>
          c.key === key ||
          (c.stationId !== null && key === `station-${c.stationId}`),
      ) ?? null,
    sites: all.sites,
  };
}

// ---- The kit's record ----

async function record(
  d: ChargerDeps,
  actor: Staff,
  id: string,
): Promise<ChargerRecord> {
  const r = (await d.store.list(actor.operatorId)).find(
    (x) => x.id === id && !x.removedAt,
  );
  if (!r) throw notFound();
  return r;
}

/**
 * The kit's record for a charger key. A station that is in Ivora but not yet in the
 * kit (added elsewhere) gets a record first, so tests, codes and edits have one.
 */
export async function ensureRecord(
  d: ChargerDeps,
  actor: Staff,
  key: string,
): Promise<ChargerRecord> {
  requireTechnician(actor);
  const m = /^station-(\d{1,15})$/.exec(key);
  if (!m) return record(d, actor, key);
  const stationId = Number(m[1]);
  const find = async () =>
    (await d.store.list(actor.operatorId)).find(
      (r) => r.stationId === stationId && !r.removedAt,
    );
  const existing = await find();
  if (existing) return existing;
  const s = await d.ivora.getStation(stationId);
  try {
    await d.store.create(actor, {
      name: identityOf(s),
      label: null,
      locationId: s.location_id ?? null,
      newSite: null,
      connectors: Math.min(8, Math.max(1, s.connectors.length)),
      stationId: s.id,
      connectionUrl: s.connection_url ?? null,
    });
  } catch (e) {
    // Someone else took it over at the same moment: use theirs.
    if (!(e instanceof ChargerError && e.code === "exists")) throw e;
  }
  const created = await find();
  if (!created) throw notFound();
  return created;
}

// ---- Adding a charger ----

export interface AddResult {
  charger: ChargerRecord;
  /** Shown once, to the person who added the charger. Never stored. */
  password: string | null;
  connectionUrl: string | null;
  /** The project address, for a charger that appends its own ID; null on the legacy address. */
  connectionBaseUrl: string | null;
  username: string | null;
  /** Something staff must know, for example that Ivora registered it by name. */
  notice: string | null;
}

/**
 * Registers the station with charger_id, so it gets the project address (which takes
 * a password alone). Only when Ivora answers with its own code that project addresses
 * are off does it register by name (the legacy address, which needs the username),
 * with a key of its own; any other refusal goes back unchanged. Never a guess.
 *
 * The charger_id create has its own key suffix ("create-cid"): a record left pending
 * by an earlier version of the kit used "create" with a name body, and Ivora refuses a
 * key reused with another body. On a retry the kit first looks for a station an
 * earlier attempt made; if a create still answers external_reference_taken, it adopts
 * that station instead of making another. Whether the station is on the legacy
 * address is read from the station itself.
 */
async function registerStation(
  d: ChargerDeps,
  r: ChargerRecord & { locationId: number },
  retry: boolean,
): Promise<{ station: Station; notice: string | null }> {
  if (retry) {
    // An earlier attempt (perhaps by an earlier version of the kit, by name under
    // another key) may have made the station: look before using the new key.
    let earlier: Station | null;
    try {
      earlier = await findEarlierStation(d, r);
    } catch (e) {
      if (!(e instanceof IvoraError)) throw e;
      // A failed lookup says nothing about the station: never drop the record.
      logIvora("charger lookup before create", e);
      throw new ChargerError(
        "unconfirmed",
        `${describeError(e)} The kit could not check whether an earlier attempt already registered this charger, so it stays unfinished. Try “Finish adding” again in a minute.`,
      );
    }
    if (earlier) return { station: earlier, notice: adoptedNotice(earlier) };
  }
  const base = {
    location_id: r.locationId,
    connectors: r.connectors,
    external_reference: chargerReference(r.id),
  };
  try {
    const station = await createOrAdopt(
      d,
      { ...base, charger_id: r.name },
      idempotencyKey("charger", r.id, "create-cid"),
    );
    // A station adopted here may be an earlier by-name one.
    return { station, notice: adoptedNotice(station) };
  } catch (e) {
    if (!(e instanceof IvoraError && e.code === PROJECT_URLS_DISABLED)) throw e;
    logIvora("charger create with charger_id", e);
  }
  const station = await createOrAdopt(
    d,
    { ...base, name: r.name },
    idempotencyKey("charger", r.id, "create-by-name"),
  );
  return {
    station,
    notice: station.charger_id ? null : LEGACY_ADDRESS_NOTICE,
  };
}

/**
 * The station an earlier create for this record made, if Ivora has one: first by our
 * external_reference, then by the record's name as a charger_id (an earlier
 * charger_id create, named p<project id>-<charger_id>), then by the record's name as
 * Ivora's name (an earlier by-name create). Ivora can commit a create whose reference
 * it never recorded (503 outcome_unknown), so the last two find what the first
 * cannot; charger_id comes before name so a committed project-address station wins
 * over an old unreferenced legacy one at the same site. A station found by charger_id
 * or name is adopted only if it is this record's: our external_reference, or no
 * reference at all and at this record's location.
 */
export async function findEarlierStation(
  d: ChargerDeps,
  r: ChargerRecord & { locationId: number },
): Promise<Station | null> {
  const ref = chargerReference(r.id);
  const [byRef] = await d.ivora.listStations({
    external_reference: ref,
    limit: 1,
  });
  if (byRef?.external_reference === ref) return byRef;
  const ours = (s: Station | undefined): s is Station =>
    Boolean(
      s &&
      (s.external_reference === ref ||
        (!s.external_reference && s.location_id === r.locationId)),
    );
  const [byChargerId] = await d.ivora.listStations({
    charger_id: r.name,
    limit: 1,
  });
  if (byChargerId?.charger_id === r.name && ours(byChargerId))
    return byChargerId;
  const [byName] = await d.ivora.listStations({ name: r.name, limit: 1 });
  if (byName?.name === r.name && !byName.charger_id && ours(byName))
    return byName;
  return null;
}

/**
 * Creates the station, or adopts the one Ivora already has under our
 * external_reference (409 external_reference_taken with details.resource_id), after
 * reading it back and checking its reference. Never a second station.
 */
async function createOrAdopt(
  d: ChargerDeps,
  input: StationInput,
  key: string,
): Promise<Station> {
  try {
    return await d.ivora.createStation(input, key);
  } catch (e) {
    if (!(e instanceof IvoraError && e.code === "external_reference_taken"))
      throw e;
    const id = e.details?.resource_id;
    const stationId =
      typeof id === "string" && /^\d{1,15}$/.test(id) ? Number(id) : id;
    if (typeof stationId !== "number" || !Number.isSafeInteger(stationId))
      throw e;
    logIvora("charger create (adopting the existing station)", e);
    // If the read fails, the original answer stands: it never drops the record.
    const station = await d.ivora.getStation(stationId).catch(() => null);
    if (station?.external_reference !== input.external_reference) throw e;
    return station;
  }
}

/**
 * Adds a charger: our record first, then (with keys derived from it) the site if it
 * is new, the station, and a random charger password. If a step fails with an
 * uncertain outcome the record stays pending, and "Finish adding" repeats the same
 * steps with the same keys, so nothing is created twice.
 */
export async function addCharger(
  d: ChargerDeps,
  actor: Staff,
  raw: Record<string, unknown>,
): Promise<AddResult> {
  requireTechnician(actor);
  const input = parse(addChargerInput, raw);
  const id = await d.store.create(actor, {
    name: input.name,
    label: input.label,
    locationId: input.locationId,
    newSite: input.newSite,
    connectors: input.connectors,
    stationId: null,
    connectionUrl: null,
  });
  return finishAdding(d, actor, id, { fresh: true });
}

export async function finishAdding(
  d: ChargerDeps,
  actor: Staff,
  id: string,
  /** fresh: the record was made in this same request, so no earlier create exists. */
  opts: { fresh?: boolean } = {},
): Promise<AddResult> {
  const retry = !opts.fresh;
  requireTechnician(actor);
  const r = await record(d, actor, id);
  if (r.locationId === null) {
    if (!r.newSite) throw new ChargerError("invalid", "Choose a site.");
    let location: Location;
    try {
      location = await d.ivora.createLocation(
        {
          name: r.newSite.name,
          address: r.newSite.address,
          city: r.newSite.city,
          postal_code: r.newSite.postalCode,
          country: r.newSite.country,
          external_reference: siteReference(r.id),
        },
        idempotencyKey("site", r.id, "create"),
      );
    } catch (e) {
      // Refused outright: nothing exists in Ivora under this record yet.
      if (definitelyFailed(e)) await d.store.remove(actor, r.id);
      throw e;
    }
    // newSite stays on the record: it notes that this record created the site.
    r.locationId = location.id;
    await d.store.update(actor, r.id, { locationId: r.locationId });
  }
  let notice: string | null = null;
  if (r.stationId === null) {
    let station: Station;
    try {
      const registered = await registerStation(
        d,
        { ...r, locationId: r.locationId },
        retry,
      );
      station = registered.station;
      notice = registered.notice;
    } catch (e) {
      // On a retried record a gate answer may hide a station an earlier create made.
      const gated = retry && e instanceof IvoraError && GATED.has(e.code);
      if (definitelyFailed(e) && !gated) {
        // Refused outright (for example the name is taken). With a site the kit
        // created for it, the record stays with that site's ID, so a retry reuses
        // the site instead of creating another. Otherwise nothing exists in Ivora
        // under this record: it goes, and the form can be sent again.
        if (r.newSite) {
          logIvora("charger create", e);
          throw new ChargerError(
            "not_ready",
            `${describeError(e)} The new site "${r.newSite.name}" was created in Ivora and stays on this unfinished charger, so trying again reuses it. If the name was the problem, remove this unfinished charger and add it again at that site.`,
          );
        }
        await d.store.remove(actor, r.id);
      }
      throw e;
    }
    r.stationId = station.id;
    r.connectionUrl = station.connection_url ?? null;
    await d.store.update(actor, r.id, {
      stationId: r.stationId,
      connectionUrl: r.connectionUrl,
    });
  }
  const password = r.passwordSetAt ? null : await setPassword(d, actor, r);
  const s = await d.ivora.getStation(r.stationId).catch(() => null);
  return {
    charger: await record(d, actor, r.id),
    password,
    ...connectionOf(s, r),
    notice,
  };
}

/** What the charger is configured with, from Ivora's station (or our record). */
function connectionOf(s: Station | null, r: ChargerRecord) {
  return {
    connectionUrl: s?.connection_url ?? r.connectionUrl,
    connectionBaseUrl: s?.connection_base_url ?? null,
    username: s?.username ?? (s ? stationName(s) : r.name),
  };
}

/** What to tell staff when Ivora would not set a password. */
function credentialsError(e: unknown): unknown {
  if (!(e instanceof IvoraError)) return e;
  if (e.code === "station_online")
    return new ChargerError(
      "busy",
      "This charger is connected over OCPP 1.6, so Ivora can't change its password while it is online. Disconnect it (or switch it off) and set a new password before it reconnects, or change the password in the charger's own settings first.",
    );
  if (e.status === 429) {
    const minutes = e.retryAfterSeconds
      ? Math.max(1, Math.ceil(e.retryAfterSeconds / 60))
      : null;
    return new ChargerError(
      "busy",
      `Ivora limits how often a charger's password can change.${minutes ? ` Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` : " Try again later."} (${e.code})`,
    );
  }
  return e;
}

/**
 * Sets a new random password on the station (`PUT /credentials`). An offline station
 * stores it for its next connection; a connected OCPP 2.x station receives it. The
 * password is returned once and never stored or logged.
 */
async function setPassword(
  d: ChargerDeps,
  actor: Staff,
  r: ChargerRecord,
): Promise<string> {
  const n = await d.store.nextSeq(actor, r.id, "credentials");
  const password = generatePassword();
  let op: Operation;
  try {
    op = await settle(
      d,
      await d.ivora.setCredentials(
        r.stationId!,
        password,
        idempotencyKey("credentials", r.id, `set-${n}`),
      ),
    );
  } catch (e) {
    logIvora("charger password", e);
    throw credentialsError(e);
  }
  if (op.status === "rejected") {
    const { code, message } = rejection(op);
    throw credentialsError(new IvoraError(409, code, message));
  }
  if (op.status !== "succeeded")
    throw new ChargerError(
      "unconfirmed",
      "Ivora has not confirmed the new password yet. Set a new password before the charger connects.",
    );
  await d.store.update(actor, r.id, {
    passwordSetAt: new Date(nowOf(d)).toISOString(),
  });
  return password;
}

/** A new charger password, for example before reconnecting a charger. */
export async function resetPassword(
  d: ChargerDeps,
  actor: Staff,
  key: string,
): Promise<AddResult> {
  const r = await ensureRecord(d, actor, key);
  if (!r.stationId)
    throw new ChargerError("not_ready", "Finish adding the charger first.");
  const password = await setPassword(d, actor, r);
  const s = await d.ivora.getStation(r.stationId).catch(() => null);
  return { charger: r, password, ...connectionOf(s, r), notice: null };
}

/**
 * Moves a charger registered by name to the project address: `PATCH` with charger_id
 * (its current name), which only works while the charger has never connected. The
 * password set earlier moves with it. Refused here, before any call, once the charger
 * has connected; Ivora checks the same rule again (409 station_connected).
 */
export async function moveToProjectAddress(
  d: ChargerDeps,
  actor: Staff,
  key: string,
): Promise<AddResult> {
  const r = await ensureRecord(d, actor, key);
  if (!r.stationId)
    throw new ChargerError("not_ready", "Finish adding the charger first.");
  const s = await d.ivora.getStation(r.stationId);
  if (s.charger_id)
    throw new ChargerError(
      "invalid",
      "This charger is already on the project address.",
    );
  if (!neverConnected(s))
    throw new ChargerError("not_ready", MOVE_AFTER_CONNECT);
  const moveError = (code: string, e: unknown) =>
    code === PROJECT_URLS_DISABLED
      ? new ChargerError("not_ready", PROJECT_ADDRESSES_OFF)
      : code === "station_connected"
        ? new ChargerError("not_ready", MOVE_AFTER_CONNECT)
        : e;
  const n = await d.store.nextSeq(actor, r.id, "edit");
  let op: Operation;
  try {
    op = await settle(
      d,
      await d.ivora.updateStation(
        r.stationId,
        { charger_id: s.name },
        idempotencyKey("charger", r.id, `address-${n}`),
      ),
    );
  } catch (e) {
    logIvora("charger move to project address", e);
    throw e instanceof IvoraError ? moveError(e.code, e) : e;
  }
  if (op.status === "rejected") {
    const { code, message } = rejection(op);
    throw moveError(code, new IvoraError(409, code, message));
  }
  if (op.status !== "succeeded")
    throw new ChargerError(
      "unconfirmed",
      "Ivora has not confirmed the move yet. Open the charger again in a minute to see its address.",
    );
  const after = await d.ivora.getStation(r.stationId).catch(() => null);
  if (after?.connection_url)
    await d.store.update(actor, r.id, { connectionUrl: after.connection_url });
  return {
    charger: await record(d, actor, r.id),
    password: null,
    ...connectionOf(after, r),
    notice: null,
  };
}

// ---- Tests ----

/**
 * The connection test: online, booted (it sent a BootNotification) and a recent
 * heartbeat. Reads only: nothing is sent to the charger.
 */
export async function testConnection(
  d: ChargerDeps,
  actor: Staff,
  key: string,
): Promise<ConnectionTest> {
  const r = await ensureRecord(d, actor, key);
  if (!r.stationId)
    throw new ChargerError("not_ready", "Finish adding the charger first.");
  const s = await d.ivora.getStation(r.stationId);
  const now = nowOf(d);
  const seen = s.last_seen ? Date.parse(s.last_seen) : NaN;
  const test: ConnectionTest = {
    at: new Date(now).toISOString(),
    online: s.online,
    booted: Boolean(s.vendor || s.model),
    heartbeat:
      s.online &&
      Number.isFinite(seen) &&
      now - seen <= HEARTBEAT_FRESH_SECONDS * 1000,
    lastSeen: s.last_seen ?? null,
    passed: false,
  };
  test.passed = test.online && test.booted && test.heartbeat;
  await d.store.update(actor, r.id, { connectionTest: test });
  return test;
}

const running = (t: RemoteTest | null) =>
  Boolean(t && RUNNING_PHASES.includes(t.phase));

const UNCERTAIN_START =
  "Ivora did not confirm the start, so the charger may have started. Check the test again: it finds the session if there is one, and you can stop it.";

/**
 * The remote test: starts a session on one connector with an operator command (no
 * payment), so the charger switches on. The caller must have confirmed that. It runs
 * only on an Available connector, and the test is claimed in the same database
 * statement that counts its attempt, so of two starts at once only one is sent.
 */
export async function startTest(
  d: ChargerDeps,
  actor: Staff,
  key: string,
  raw: { connector: unknown; confirmed: boolean },
): Promise<RemoteTest> {
  requireTechnician(actor);
  if (!raw.confirmed)
    throw new ChargerError(
      "invalid",
      "Tick the box to confirm: this starts the charger.",
    );
  const number = parse(connectorNumber, raw.connector);
  const r = await ensureRecord(d, actor, key);
  if (!r.stationId)
    throw new ChargerError("not_ready", "Finish adding the charger first.");
  if (running(r.remoteTest)) throw testBusy();
  const s = await d.ivora.getStation(r.stationId);
  if (!s.online)
    throw new ChargerError(
      "not_ready",
      "The charger is offline. Run the connection test once it is connected.",
    );
  const c = s.connectors.find((x, i) => (x.number ?? i + 1) === number);
  if (!c) throw new ChargerError("invalid", "Choose a connector.");
  // Never next to a driver: a connector in use, reserved or with a vehicle waiting
  // is not touched.
  if (c.status !== "Available")
    throw new ChargerError(
      "not_ready",
      `Connector ${number} is ${c.status ?? "in an unknown state"}, not Available. The test runs only on a free connector.`,
    );
  // The operator's staff token (the Live view's, created once if missing). It authorizes
  // no payment. Resolved before the claim, so a blocked token costs no attempt.
  const staffToken = await ensureStaffToken(d.live, actor.operatorId);
  const claimed: Omit<RemoteTest, "attempt"> = {
    phase: "starting",
    connectorNumber: number,
    connectorId: c.id,
    requestedAt: new Date(nowOf(d)).toISOString(),
    transactionId: null,
    operationId: null,
    energyWh: 0,
    finishedAt: null,
    error: null,
  };
  const attempt = await d.store.claimTest(actor, r.id, claimed);
  const test: RemoteTest = { ...claimed, attempt };
  let op: Operation | null = null;
  try {
    op = await d.ivora.sendCommand(
      r.stationId,
      {
        action: "start",
        connector_id: c.id,
        token: staffToken,
        token_type: "Central",
      },
      idempotencyKey("charger", r.id, `test-${attempt}-start`),
    );
  } catch (e) {
    logIvora("test start", e);
    // Only a definite refusal fails the test. A timeout, outcome_unknown or a
    // request still in progress may have reached the charger: the test stays
    // "starting", so checking finds the session (or times out) and Stop can stop it.
    if (definitelyFailed(e)) {
      test.phase = "failed";
      test.error = describeError(e);
    } else test.error = UNCERTAIN_START;
  }
  if (op) {
    try {
      op = await settle(d, op);
    } catch (e) {
      // Sent: checking reads the operation again.
      logIvora("test start", e);
    }
    applyAnswer(test, op, "start");
  }
  await d.store.update(actor, r.id, { remoteTest: test });
  return running(test) ? checkTest(d, actor, r.id) : test;
}

function applyAnswer(t: RemoteTest, op: Operation, what: "start" | "stop") {
  t.operationId = op.status === "dispatching" ? op.id : null;
  if (op.status === "rejected") {
    const { code, message } = rejection(op);
    t.phase = "failed";
    t.error = `Ivora refused the ${what} (${code}): ${message}.`;
    return;
  }
  const answer = chargerStatus(op);
  if (answer && answer !== "Accepted") {
    t.phase = "failed";
    t.error = `The charger answered ${answer} to the ${what}. ${what === "start" ? "Check the connector is free and the charger accepts remote starts." : "Stop the session at the charger."}`;
  }
}

/** Reads the test session's progress from Ivora and records it. */
export async function checkTest(
  d: ChargerDeps,
  actor: Staff,
  key: string,
): Promise<RemoteTest> {
  const r = await ensureRecord(d, actor, key);
  const t = r.remoteTest;
  if (!t || !running(t) || !r.stationId)
    throw new ChargerError("not_ready", "No test is running.");
  if (t.operationId) {
    const op = await d.ivora.getOperation(t.operationId);
    applyAnswer(t, op, t.phase === "stopping" ? "stop" : "start");
  }
  if (running(t)) {
    const stored = await d.live.store.getStaffToken(actor.operatorId);
    const tx = await findTestSession(
      d,
      r.stationId,
      t,
      stored?.idToken ?? null,
    );
    if (tx) {
      t.transactionId = tx.id;
      t.energyWh = tx.energy_wh ?? 0;
      if (t.phase === "starting") {
        t.phase = "charging";
        t.error = null;
      }
      // Started and stopped cleanly: the charger accepted the remote start and stop
      // and reported the session. Energy is 0 if no vehicle was plugged in.
      if (tx.active === false || (tx.active === null && tx.ended_at)) {
        t.phase = "passed";
        t.finishedAt = tx.ended_at ?? new Date(nowOf(d)).toISOString();
      }
    } else if (nowOf(d) - Date.parse(t.requestedAt) > TEST_TIMEOUT_MS) {
      t.phase = "failed";
      t.error =
        "The charger did not report a test session within 2 minutes. Check it accepts remote starts; if it did start, stop it at the charger.";
    }
  }
  await d.store.update(actor, r.id, { remoteTest: t });
  return t;
}

/**
 * The test's own session, and never a driver's: started with the operator's staff
 * token (as the API shows it, masked), on the test's connector, no earlier than the
 * test was requested.
 */
function isTestSession(
  x: Transaction,
  t: RemoteTest,
  staffToken: string | null,
): boolean {
  return (
    isStaffSession(x, staffToken) &&
    (x.connector_id == null || x.connector_id === t.connectorId) &&
    Date.parse(x.started_at ?? "") >= Date.parse(t.requestedAt)
  );
}

async function findTestSession(
  d: ChargerDeps,
  stationId: number,
  t: RemoteTest,
  staffToken: string | null,
): Promise<Transaction | null> {
  if (t.transactionId) {
    const tx = await d.ivora.getTransaction(t.transactionId);
    return isTestSession(tx, t, staffToken) ? tx : null;
  }
  const list = await d.ivora.listTransactions({
    station_id: stationId,
    limit: 10,
  });
  return list.find((x) => isTestSession(x, t, staffToken)) ?? null;
}

/** Stops the test session (`stop` command with its transaction), and only that. */
export async function stopTest(
  d: ChargerDeps,
  actor: Staff,
  key: string,
): Promise<RemoteTest> {
  let t = await checkTest(d, actor, key);
  const r = await ensureRecord(d, actor, key);
  if (!running(t)) return t;
  if (!t.transactionId)
    throw new ChargerError(
      "not_ready",
      "The charger has not reported the test session yet. Wait a moment and check again.",
    );
  if (t.phase !== "stopping") {
    try {
      const op = await settle(
        d,
        await d.ivora.sendCommand(
          r.stationId!,
          { action: "stop", transaction_id: t.transactionId },
          idempotencyKey("charger", r.id, `test-${t.attempt}-stop`),
        ),
      );
      t.phase = "stopping";
      applyAnswer(t, op, "stop");
    } catch (e) {
      logIvora("test stop", e);
      // Stays running: staff can try again (same key) or stop it at the charger.
      throw e;
    }
    await d.store.update(actor, r.id, { remoteTest: t });
  }
  t = await checkTest(d, actor, key);
  return t;
}

/** Energy of a test, for display. */
export const testEnergyKwh = (t: RemoteTest) => whToKwh(t.energyWh);

// ---- Editing and removing ----

/** Changes the kit's display name, and moves the station to another site in Ivora. */
export async function editCharger(
  d: ChargerDeps,
  actor: Staff,
  key: string,
  raw: Record<string, unknown>,
): Promise<void> {
  requireTechnician(actor);
  const input = parse(editChargerInput, raw);
  const r = await ensureRecord(d, actor, key);
  if (!r.stationId)
    throw new ChargerError("not_ready", "Finish adding the charger first.");
  if (input.locationId !== r.locationId) {
    const n = await d.store.nextSeq(actor, r.id, "edit");
    let op: Operation;
    try {
      op = await settle(
        d,
        await d.ivora.updateStation(
          r.stationId,
          { location_id: input.locationId },
          idempotencyKey("charger", r.id, `move-${n}`),
        ),
      );
    } catch (e) {
      logIvora("charger move", e);
      throw e;
    }
    if (op.status === "rejected") {
      const { code, message } = rejection(op);
      throw new IvoraError(409, code, message);
    }
    // Once Ivora confirms the move, the charger is at its new site: a host user there
    // starts here. Unconfirmed, the next read of the station list records it.
    if (op.status === "succeeded")
      await observeStationSince(d, actor, [
        { id: r.stationId, location_id: input.locationId },
      ]);
  }
  await d.store.update(actor, r.id, {
    label: input.label,
    locationId: input.locationId,
  });
}

export interface RemoveResult {
  /** Ivora deleted the station; false when it keeps it (charging history). */
  deletedInIvora: boolean;
}

/**
 * Removes a charger. Ivora deletes a station that never charged (disconnecting it
 * first if needed); one with charging history stays in Ivora, and the kit hides it.
 * Either way its sticker codes stop leading to it. Managers and owners only, except
 * for a charger the kit never registered in Ivora.
 */
export async function removeCharger(
  d: ChargerDeps,
  actor: Staff,
  key: string,
  confirmed: boolean,
): Promise<RemoveResult> {
  requireTechnician(actor);
  if (!confirmed)
    throw new ChargerError(
      "invalid",
      "Tick the box to confirm you want to remove this charger.",
    );
  const r = await ensureRecord(d, actor, key);
  if (r.stationId && !atLeast(actor.role, "manager"))
    throw notAllowed("remove chargers (managers and owners can)");
  let deletedInIvora = false;
  if (r.stationId) {
    try {
      await d.ivora.deleteStation(
        r.stationId,
        idempotencyKey("charger", r.id, "delete"),
      );
      deletedInIvora = true;
    } catch (e) {
      if (!(e instanceof IvoraError)) throw e;
      if (e.code === "transaction_active")
        throw new ChargerError(
          "busy",
          "A session is running on this charger. Stop it first, then remove the charger.",
        );
      if (e.code === "station_not_found") deletedInIvora = true;
      else if (e.code !== "station_has_history") {
        logIvora("charger delete", e);
        throw e;
      }
    }
  }
  await d.store.remove(actor, r.id);
  return { deletedInIvora };
}

// ---- Stickers ----

/** Gives every connector a stable sticker code (codes already given stay). */
export async function prepareStickers(
  d: ChargerDeps,
  actor: Staff,
  key: string,
): Promise<ChargerRecord> {
  let r = await ensureRecord(d, actor, key);
  if (!r.stationId)
    throw new ChargerError("not_ready", "Finish adding the charger first.");
  const s = await d.ivora.getStation(r.stationId);
  const wanted = s.connectors.map((c, i) => ({
    connectorNumber: c.number ?? i + 1,
    connectorId: c.id,
  }));
  if (!wanted.length)
    throw new ChargerError(
      "not_ready",
      "Ivora reports no connectors for this charger yet.",
    );
  // A drawn code may already be taken (very unlikely): draw again for those.
  for (let round = 0; round < 3; round++) {
    const have = new Set(r.codes.map((c) => c.connectorNumber));
    const missing = wanted.filter((w) => !have.has(w.connectorNumber));
    if (!missing.length) return r;
    await d.store.addCodes(
      actor,
      r.id,
      missing.map((w) => ({ ...w, code: newStickerCode() })),
    );
    r = await record(d, actor, r.id);
  }
  throw new ChargerError("busy", "Could not create sticker codes. Try again.");
}
