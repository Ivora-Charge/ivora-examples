import "server-only";
import { formatMinor } from "@/lib/money";
import { sentenceName } from "../env";
import { isStickerCode } from "@/lib/sticker-codes";
import type { ChargerStore, ResolvedCode } from "../chargers/types";
import {
  idempotencyKey,
  IvoraError,
  type Bill,
  type BillProgress,
  type IvoraClient,
  type Operation,
  type Payment,
  type PaymentInput,
  type Quote,
  type Station,
  type Transaction,
} from "../ivora";
import {
  ensureFreeToken,
  isFreeSession,
  running,
  STARTABLE,
} from "../live/service";
import { trackTransaction } from "../live/active";
import { scanNewTransactions } from "../live/transactions";
import type { LiveStore } from "../live/types";
import { stripeView } from "../onboarding/stripe";
import { effectiveTariff } from "../pricing/service";
import { driverText } from "../pricing/tariff";
import type { PricingStore, TariffDefinition } from "../pricing/types";
import type { PayoutGate } from "../network/service";
import type { CheckoutHost } from "../network/types";
import { digest, type RateLimiter } from "../rate-limit";
import { RETURN_FALLBACK_MESSAGE, sessionReturnUrl } from "./return-url";
import {
  CheckoutError,
  HOLDS_CONNECTOR,
  UNSETTLED,
  type CheckoutChanges,
  type CheckoutErrorCode,
  type CheckoutKind,
  type CheckoutRecord,
  type CheckoutStore,
} from "./types";

// Driver checkout, shared by demo and live mode. Drivers are not staff: the sticker's
// code is the only thing they bring, so every check (charger, connector, price,
// private, Stripe) happens here on the server before Ivora is asked for anything. The
// money goes through Ivora Checkout to the operator's own Stripe account: the kit
// holds no Stripe keys and never sees a card. Ivora never finalizes or captures a bill
// by itself, so settlement (stop near the hold, finalize, capture, release) is here
// too. Logs carry codes and record IDs only.

export interface CheckoutDeps {
  store: CheckoutStore;
  ivora: IvoraClient;
  chargers: Pick<ChargerStore, "resolveCode">;
  pricing: Pick<PricingStore, "load">;
  /**
   * Where the operator's free charging token is kept (the Live view's store), and each
   * station's transaction high-water mark (lib/server/live/transactions.ts).
   */
  tokens: Pick<
    LiveStore,
    | "getFreeToken"
    | "putFreeToken"
    | "getTransactionMark"
    | "advanceTransactionMark"
    | "trackSession"
  >;
  limiter: RateLimiter;
  /**
   * The kit's own public https origin (PUBLIC_BASE_URL), where drivers come back after
   * Ivora's hosted checkout when it is a verified return domain. Null or absent: the
   * payment returns to Ivora's driver page, as before.
   */
  publicOrigin?: string | null;
  /** Keys the rate-limit digests, so sources and connectors are never stored plain. */
  secret: string;
  /** Short-lived reads shared by page views (see `cached`). */
  cache: Map<string, { until: number; value: unknown }>;
  /**
   * Network mode: whether a site's host can be paid (a paid checkout at a host's site
   * waits for the host's payout account), and the record of the host, its payout
   * account and fee version a checkout makes when it starts. getCheckout() always sets
   * it; absent only in tests of sites without hosts.
   */
  network?: {
    gate(operatorId: string, locationId: number | null): Promise<PayoutGate>;
    snapshot(
      operatorId: string,
      checkoutId: string,
      locationId: number,
    ): Promise<CheckoutHost | null>;
  };
  now?: () => number;
  /**
   * Demo mode only: a charger with no usable saved name is paid under the kit's brand
   * name (the caller's default). Absent (live mode, the default) such a paid checkout
   * is refused before any bill: drivers never pay the template brand or a placeholder.
   */
  brandFallback?: boolean;
}

/**
 * How long a driver has to pay. Tapping "Pay and charge" again within it reopens the
 * same payment page; after it the payment is released and the connector is free for
 * the next driver.
 */
export const PAYMENT_WINDOW_MINUTES = 15;
/** A paid checkout that never started is released this long after it was made. */
export const UNSTARTED_RELEASE_MINUTES = 30;
/**
 * A tap whose bill, payment or free start was never confirmed: after this the kit
 * closes it (no payment page was ever handed out, so no hold can exist).
 */
export const CREATING_STALE_MINUTES = 5;
/**
 * Ivora keeps a dispatched start's charging token 15 minutes and allows release 20
 * minutes after dispatch, when no session matched.
 */
export const START_RESERVED_MINUTES = 20;
/** A free start with no session after this frees the connector again. */
export const FREE_START_WAIT_MINUTES = 5;
/**
 * The kit stops a paid session once Ivora's estimate reaches this share of the hold,
 * so the final bill (which can't exceed the hold) is always covered. The rest is room
 * for the energy delivered between two checks (see the README: check every minute).
 */
export const HOLD_STOP_PERCENT = 90;
/**
 * A hold stop the charger ignored is sent once more after this, and the operator is
 * alerted in Live this long after the retry.
 */
export const HOLD_STOP_RETRY_MINUTES = 5;
/**
 * A running session whose energy hasn't changed for this long (a charger that lost
 * its StopTransaction, or a car left plugged in all night) is stopped once, settled
 * from what its bill says, frees the connector, and is shown to the operator in Live.
 */
export const STALLED_HOURS = 12;
/** Settlement that still fails after this goes to the operator (attention). */
const GIVE_UP_HOURS = 24;
/**
 * Live payments need the settlement sweep every minute: it stops paid sessions before
 * their cost reaches the hold when no page or webhook looks at them, and releases holds
 * that never started charging. A new paid checkout is refused while the sweep's last
 * finished pass is older than this (or it never ran).
 */
export const SWEEP_MAX_AGE_MINUTES = 5;
/**
 * A returning driver's sessions are shown on the sticker's page this long: longer than
 * STALLED_HOURS, so a driver whose session stalled still sees what happened to it.
 */
export const DRIVER_SESSION_HOURS = 24;
/** Ivora Checkout's authorization limits ($0.50 to $100), integer minor units. */
const HOLD_RANGE = { min: 50, max: 10_000 } as const;

/**
 * Checkout quotas. Per source, per source and connector (so one person can't block a
 * connector), and a total per operator. Without a trusted client address (see sourceOf)
 * a per-connector cap stands in for the per-source ones.
 */
export const CHECKOUT_LIMITS = {
  source: { quota: 10, periodSeconds: 600 },
  // Two taps an hour: with the 15-minute payment window, one person who never pays can
  // hold a connector for at most half an hour.
  sourceConnector: { quota: 2, periodSeconds: 3600 },
  connector: { quota: 20, periodSeconds: 3600 },
  operator: { quota: 300, periodSeconds: 3600 },
  /** Start and Stop on the driver session page, per checkout (its ID is public). */
  session: { quota: 20, periodSeconds: 600 },
} as const;

/** The example session the page prices with Ivora's quote: 20 kWh over an hour. */
export const EXAMPLE_SESSION = { energyKwh: 20, minutes: 60 } as const;

const now = (d: CheckoutDeps) => (d.now ?? Date.now)();
const minutes = (n: number) => n * 60_000;
const ageOf = (d: CheckoutDeps, iso: string) => now(d) - Date.parse(iso);

function log(what: string, e: unknown, record?: string) {
  if (e instanceof IvoraError)
    console.error(
      `cpo-starter-kit: checkout ${what} failed:`,
      `${e.code} (HTTP ${e.status}) ${e.requestId ?? ""} ${record ?? ""}`.trim(),
    );
}

/**
 * Reads several page views share: a charger's status for a few seconds, the Stripe
 * account for a minute, a tariff's hold and an example quote for 15 minutes. A public
 * page can't then spend the operator's Ivora rate limit, however often it is opened.
 * Errors are not kept.
 */
async function cached<T>(
  d: CheckoutDeps,
  key: string,
  ms: number,
  read: () => Promise<T>,
): Promise<T> {
  const hit = d.cache.get(key);
  if (hit && hit.until > now(d)) return hit.value as T;
  const value = await read();
  d.cache.set(key, { until: now(d) + ms, value });
  if (d.cache.size > 500)
    for (const [k, v] of d.cache) if (v.until <= now(d)) d.cache.delete(k);
  return value;
}

// ---- What a connector can do ----

/** Connector statuses a paid checkout may begin at: free, or a driver has plugged in. */
const READY = new Set(["Available", "Preparing"]);
const IN_USE = new Set([
  "Charging",
  "SuspendedEV",
  "SuspendedEVSE",
  "Finishing",
  "Occupied",
  "Reserved",
]);

export interface ConnectorState {
  /** As the charger reports it; null when unknown. */
  status: string | null;
  /** What stops a checkout, or null. */
  blocked: "offline" | "in_use" | "out_of_order" | null;
  maxPowerKw: number | null;
}

export function connectorState(
  station: Station,
  connectorId: number,
): ConnectorState {
  const c = station.connectors.find((x) => x.id === connectorId);
  const status = c?.status ?? null;
  return {
    status,
    blocked: !station.online
      ? "offline"
      : status && READY.has(status)
        ? null
        : status && IN_USE.has(status)
          ? "in_use"
          : "out_of_order",
    maxPowerKw: c?.max_power_w ? Math.round(c.max_power_w / 100) / 10 : null,
  };
}

function blockedError(
  blocked: NonNullable<ConnectorState["blocked"]>,
  status: string | null,
): CheckoutError {
  switch (blocked) {
    case "offline":
      return new CheckoutError(
        "offline",
        "This charger is offline right now, so it can't start. Use another charger, or try again in a few minutes. Nothing was charged.",
      );
    case "in_use":
      return new CheckoutError(
        "in_use",
        "This connector is in use. Wait until it is free, or use another one. Nothing was charged.",
      );
    case "out_of_order":
      return new CheckoutError(
        "out_of_order",
        `This connector can't charge right now${status ? ` (it reports "${status}")` : ""}. Use another one, or contact the operator. Nothing was charged.`,
      );
  }
}

const heldByOther = () =>
  new CheckoutError(
    "in_use",
    "Another driver is paying for or using this connector right now. Wait until it is free, or use another one. Nothing was charged.",
  );

const stripeNotReady = (operator: string, apiCode?: string) =>
  new CheckoutError(
    "stripe_not_ready",
    `${sentenceName(operator)} can't take card payments here yet. Nothing was charged. Please contact them, or use another way to start charging.`,
    apiCode,
  );

const paymentsNotSetUp = () =>
  new CheckoutError(
    "payments_not_set_up",
    "Payments are not set up yet at this charger. Nothing was charged. Please use another way to start charging, or ask the site operator.",
  );

/**
 * A host's site whose payout account is not ready (or, in live mode, host payments
 * that are not available yet): no card payment starts. Staff see why on the Hosts page.
 */
const hostNotReady = (operator: string) =>
  new CheckoutError(
    "host_not_ready",
    `Card payment isn't set up at this site yet, so it can't be paid for here. Nothing was charged. Please contact ${operator}.`,
  );

/** The payout check for a station's site; open when there is no network to ask. */
async function gateFor(
  d: CheckoutDeps,
  operatorId: string,
  station: Pick<Station, "location_id">,
): Promise<PayoutGate> {
  if (!d.network) return { ok: true, hostId: null };
  return d.network.gate(
    operatorId,
    typeof station.location_id === "number" ? station.location_id : null,
  );
}

function logGate(g: PayoutGate, record?: string) {
  if (!g.ok)
    console.warn("cpo-starter-kit: card payment off at a host's site", {
      host: g.hostId,
      reason: g.reason,
      ...(record ? { checkout: record } : {}),
    });
}

const notFree = () =>
  new CheckoutError(
    "not_free",
    "This connector isn't free to use any more: its price changed. Reload the page to see the price. Nothing was started.",
  );

// ---- The sticker, its connector and price ----

interface Resolved {
  found: ResolvedCode & { stationId: number; connectorId: number };
  def: TariffDefinition;
  tariffName: string;
  ivoraTariffId: number;
  operatorName: string;
  kind: CheckoutKind;
}

/**
 * The sticker, its connector and its price right now, or why it can't be used.
 * Private chargers and connectors with no tariff are closed before anything is asked
 * of Ivora. A free tariff (no charge at all) is a free session; anything else is paid.
 */
async function resolve(
  d: CheckoutDeps,
  rawCode: string,
  operatorName: string,
): Promise<
  | { ok: true; r: Resolved }
  | { ok: false; error: CheckoutError; found: ResolvedCode | null }
> {
  const code = rawCode.toUpperCase();
  const found = isStickerCode(code) ? await d.chargers.resolveCode(code) : null;
  const fail = (error: CheckoutError) => ({ ok: false as const, error, found });
  if (!found)
    return fail(
      new CheckoutError(
        "not_found",
        "This sticker code is not known here. Please contact the site operator.",
      ),
    );
  const name = found.operatorName ?? operatorName;
  if (!found.inService || found.stationId === null)
    return fail(
      new CheckoutError(
        "not_in_service",
        "This charger is not in service. Please use another one, or contact the site operator.",
      ),
    );
  if (found.connectorId === null)
    return fail(
      new CheckoutError(
        "no_price",
        `This connector is not set up for payment yet. Please contact ${name}.`,
      ),
    );
  const state = await d.pricing.load(found.operatorId);
  if (state.stations.find((s) => s.stationId === found.stationId)?.private)
    return fail(
      new CheckoutError(
        "private",
        "This is a private charger: it can't be started here. Staff and RFID card holders start it with their card.",
      ),
    );
  const e = effectiveTariff(state, found.stationId, found.connectorId);
  const def = e?.version.definition ?? null;
  if (!e || !def || e.version.ivoraTariffId === null)
    return fail(
      new CheckoutError(
        "no_price",
        `This connector has no price yet, so it can't be started here. Please contact ${name}.`,
      ),
    );
  const kind = def.kind === "free" ? "free" : "paid";
  // A paid checkout needs a real name for who the driver pays (the operator's saved
  // company name or OPERATOR_NAME), never the template brand or the placeholder. Only
  // demo mode falls back to the brand. Staff see this on the setup checklist too.
  if (kind === "paid" && !d.brandFallback && !found.operatorName) {
    console.error(
      "cpo-starter-kit: card payments are blocked: set your business name in Company details or OPERATOR_NAME, so drivers see who they pay",
    );
    return fail(paymentsNotSetUp());
  }
  return {
    ok: true,
    r: {
      found: found as Resolved["found"],
      def,
      tariffName: e.tariff.name,
      ivoraTariffId: e.version.ivoraTariffId,
      operatorName: name,
      kind,
    },
  };
}

/** The card hold of an Ivora tariff (its authorization_minor), or null if unusable. */
async function tariffHold(
  d: CheckoutDeps,
  tariffId: number,
): Promise<number | null> {
  const t = await cached(d, `tariff:${tariffId}`, minutes(15), () =>
    d.ivora.getTariff(tariffId),
  );
  const h = t.authorization_minor;
  return Number.isInteger(h) && h >= HOLD_RANGE.min && h <= HOLD_RANGE.max
    ? h
    : null;
}

/**
 * The bill's hold when it differs from the record's: the one Ivora authorizes and caps
 * the capture at, so the record follows it (for example a hold raised in Ivora).
 */
function billHold(
  bill: Pick<Bill, "hold_minor">,
  rec: CheckoutRecord,
): { holdMinor?: number } {
  const h = bill.hold_minor;
  if (h === rec.holdMinor) return {};
  if (!Number.isInteger(h) || h < HOLD_RANGE.min || h > HOLD_RANGE.max) {
    console.error(`cpo-starter-kit: checkout hold out of range ${rec.id}`);
    return {};
  }
  return { holdMinor: h };
}

// ---- The page ----

export interface QuoteLineView {
  label: string;
  amount: string;
}

export interface ChargePage {
  state: "unknown" | "not_in_service" | "open";
  code: string;
  /** paid: "Pay and charge"; free: "Start free session". Null when unknown. */
  kind: CheckoutKind | null;
  operatorName: string | null;
  chargerName: string | null;
  connectorNumber: number | null;
  /** Why the start button is off, or null when it is on. */
  closed: { code: CheckoutErrorCode; message: string } | null;
  /** This browser already has a waiting or running session on this connector. */
  mine: boolean;
  tariffName: string | null;
  /** The tariff's text for drivers (its price description). */
  priceText: string | null;
  /** The card hold, from the Ivora tariff (paid only). */
  hold: string | null;
  connector: ConnectorState | null;
  /** Ivora's quote of the example session under the connector's tariff (paid). */
  example: { lines: QuoteLineView[]; total: string } | null;
  /** Why the status, hold or quote could not be read, for the page. */
  readError: string | null;
}

const LINE_LABELS: Record<string, string> = {
  ENERGY: "Energy",
  FLAT: "Session fee",
  PARKING_TIME: "Idle fee",
  TIME: "Charging time",
};

function exampleView(q: Quote) {
  return {
    lines: q.lines.map((l) => ({
      label:
        l.type === "ENERGY"
          ? `${LINE_LABELS.ENERGY}, ${Number(l.quantity)} kWh`
          : (LINE_LABELS[l.type] ?? l.type),
      amount: formatMinor(l.amount_minor, q.currency),
    })),
    total: formatMinor(q.total_minor, q.currency),
  };
}

/** The checkout holding a connector right now, if any. */
async function holder(
  d: CheckoutDeps,
  operatorId: string,
  stationId: number,
  connectorId: number,
): Promise<CheckoutRecord | null> {
  return (
    (await d.store.listUnsettled({ stationId, limit: 20 })).find(
      (r) =>
        r.operatorId === operatorId &&
        r.connectorId === connectorId &&
        HOLDS_CONNECTOR.has(r.phase),
    ) ?? null
  );
}

/**
 * The public page behind a sticker: `/c/<code>`. `ownRequests` are the taps this
 * browser made (its cookie): their session doesn't count as someone else's.
 */
export async function loadChargePage(
  d: CheckoutDeps,
  rawCode: string,
  defaultOperatorName: string,
  ownRequests: string[] = [],
): Promise<ChargePage> {
  const code = rawCode.toUpperCase().slice(0, 16);
  const res = await resolve(d, code, defaultOperatorName);
  const base: ChargePage = {
    state: "open",
    code,
    kind: null,
    operatorName: null,
    chargerName: null,
    connectorNumber: null,
    closed: null,
    mine: false,
    tariffName: null,
    priceText: null,
    hold: null,
    connector: null,
    example: null,
    readError: null,
  };
  if (!res.ok) {
    const f = res.found;
    return {
      ...base,
      state:
        res.error.code === "not_found"
          ? "unknown"
          : res.error.code === "not_in_service"
            ? "not_in_service"
            : "open",
      operatorName: f ? (f.operatorName ?? defaultOperatorName) : null,
      chargerName: f?.chargerName ?? null,
      connectorNumber: f?.connectorNumber ?? null,
      closed: { code: res.error.code, message: res.error.message },
    };
  }
  const { found, def, operatorName, kind } = res.r;
  const view: ChargePage = {
    ...base,
    kind,
    operatorName,
    chargerName: found.chargerName,
    connectorNumber: found.connectorNumber,
    tariffName: res.r.tariffName,
    priceText: driverText(def),
  };
  const close = (e: CheckoutError) => {
    view.closed ??= { code: e.code, message: e.message };
  };
  const errors: string[] = [];
  const t = now(d);
  const paid = kind === "paid";
  const [station, account, quote, hold, held] = await Promise.allSettled([
    cached(d, `station:${found.stationId}`, 5_000, () =>
      d.ivora.getStation(found.stationId),
    ),
    paid
      ? cached(d, "account", 60_000, () => d.ivora.getPaymentAccount())
      : Promise.resolve(null),
    paid
      ? cached(
          d,
          `quote:${res.r.ivoraTariffId}:${Math.floor(t / 900_000)}`,
          900_000,
          () =>
            d.ivora.quoteTariff(res.r.ivoraTariffId, {
              start_at: new Date(Math.floor(t / 60_000) * 60_000).toISOString(),
              time_zone: def.timeZone,
              duration_minutes: EXAMPLE_SESSION.minutes,
              energy_kwh: EXAMPLE_SESSION.energyKwh,
              idle_minutes: 0,
            }),
        )
      : Promise.resolve(null),
    paid ? tariffHold(d, res.r.ivoraTariffId) : Promise.resolve(null),
    holder(d, found.operatorId, found.stationId, found.connectorId),
  ]);
  if (held.status === "fulfilled" && held.value) {
    const own = ownRequests.includes(held.value.requestId);
    view.mine = own;
    close(
      own
        ? new CheckoutError(
            "in_use",
            "You already have a session on this connector: see “Your session” above.",
          )
        : heldByOther(),
    );
  }
  if (station.status === "fulfilled") {
    view.connector = connectorState(station.value, found.connectorId);
    // A free start goes only to an Available connector (as staff remote starts do).
    if (
      !paid &&
      !view.connector.blocked &&
      !STARTABLE.has(view.connector.status ?? "")
    )
      view.connector.blocked = "in_use";
    if (view.connector.blocked)
      close(blockedError(view.connector.blocked, view.connector.status));
    if (paid) {
      try {
        const g = await gateFor(d, found.operatorId, station.value);
        if (!g.ok) close(hostNotReady(operatorName));
      } catch (e) {
        console.error("cpo-starter-kit: checkout payout check failed", {
          error: e instanceof Error ? e.name : "error",
        });
        close(
          new CheckoutError(
            "unavailable",
            "Card payment can't be checked right now. Try again in a minute. Nothing was charged.",
          ),
        );
      }
    }
  } else {
    log("status read", station.reason);
    errors.push("The charger's status can't be read right now.");
  }
  if (paid) {
    if (account.status === "fulfilled" && account.value) {
      if (stripeView(account.value).state !== "ready")
        close(stripeNotReady(operatorName));
    } else if (account.status === "rejected")
      log("account read", account.reason);
    if (hold.status === "fulfilled") {
      if (hold.value === null)
        close(
          new CheckoutError(
            "no_price",
            `This connector's price has no usable card hold, so it can't be paid for here. Please contact ${operatorName}.`,
          ),
        );
      else view.hold = formatMinor(hold.value, def.currency);
    } else {
      log("tariff read", hold.reason);
      errors.push("The card hold can't be read right now.");
    }
    if (quote.status === "fulfilled" && quote.value)
      view.example = exampleView(quote.value);
    else if (quote.status === "rejected") {
      log("quote", quote.reason);
      errors.push("The example price can't be shown right now.");
    }
  }
  view.readError = errors.length ? errors.join(" ") : null;
  return view;
}

// ---- Ivora's answers ----

/** A 4xx that says Ivora did nothing (not a timeout, a rate limit or "in progress"). */
function definite(e: IvoraError): boolean {
  return (
    e.status >= 400 &&
    e.status < 500 &&
    e.status !== 408 &&
    e.status !== 429 &&
    e.code !== "request_in_progress"
  );
}

/** What a refusal from Ivora means for the driver. */
function refusal(e: IvoraError, operator: string): CheckoutError {
  switch (e.code) {
    case "payment_account_required":
    case "payment_account_not_ready":
      return stripeNotReady(operator, e.code);
    case "station_offline":
      return new CheckoutError(
        "offline",
        blockedError("offline", null).message,
        e.code,
        e.requestId,
      );
    case "connector_occupied":
    case "transaction_active":
      return new CheckoutError(
        "in_use",
        blockedError("in_use", null).message,
        e.code,
        e.requestId,
      );
    case "tariff_archived":
    case "tariff_not_found":
      return new CheckoutError(
        "refused",
        "The price of this charger changed a moment ago. Reload the page to see the new price. Nothing was charged.",
        e.code,
        e.requestId,
      );
    default:
      return new CheckoutError(
        "refused",
        `The payment service refused this: ${e.message}. Nothing was charged. Reload the page to try again, or contact ${operator}.`,
        e.code,
        e.requestId,
      );
  }
}

const unconfirmed = (e: IvoraError, again: string) =>
  new CheckoutError(
    "unconfirmed",
    `The payment service didn't answer in time. Tap “${again}” again: it continues the same session, so nothing happens twice.`,
    e.code,
    e.requestId,
  );

type KeyAction =
  | "bill"
  | "payment"
  | "start"
  | "stop"
  | "hold-stop"
  | "hold-stop-retry"
  | "stall-stop"
  | "finalize"
  | "capture"
  | "release";
const keyFor = (id: string, action: KeyAction) =>
  idempotencyKey("checkout", id, action);

/**
 * The hosted checkout to send the driver to, from the payment's next_action: an https
 * URL (Stripe's redirect_to_url shape or a plain `url`). The demo client's stands in
 * with the kit's own /demo/checkout/ page. Anything else is refused, so a malformed
 * answer can never redirect a driver somewhere unexpected.
 */
export function checkoutUrl(
  p: Pick<Payment, "next_action">,
  mode: IvoraClient["mode"],
): string | null {
  const a = p.next_action;
  const nested = a?.redirect_to_url;
  const raw =
    (nested && typeof nested === "object"
      ? (nested as Record<string, unknown>).url
      : undefined) ??
    a?.url ??
    a?.checkout_url;
  if (typeof raw !== "string" || raw.length > 2048) return null;
  if (mode === "demo")
    return /^\/demo\/checkout\/[A-Za-z0-9_-]+$/.test(raw) ? raw : null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password
      ? u.href
      : null;
  } catch {
    return null;
  }
}

async function take(
  d: CheckoutDeps,
  name: keyof typeof CHECKOUT_LIMITS,
  subject: string,
  message = "Too many sessions were started here just now. Wait a few minutes and try again. Nothing was charged.",
) {
  const { quota, periodSeconds } = CHECKOUT_LIMITS[name];
  if (
    !(await d.limiter.take(
      `checkout-${name}:${digest(d.secret, subject)}`,
      quota,
      periodSeconds,
    ))
  )
    throw new CheckoutError("rate_limited", message);
}

/** Per source, per source and connector, a total per operator (see CHECKOUT_LIMITS). */
async function takeLimits(
  d: CheckoutDeps,
  found: Resolved["found"],
  source: string | null,
) {
  const connector = `${found.operatorId}:${found.connectorId}`;
  if (source !== null) {
    await take(d, "source", source);
    await take(d, "sourceConnector", `${source}|${connector}`);
  } else await take(d, "connector", connector);
  await take(d, "operator", found.operatorId);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Claims the connector for this tap. When another checkout holds it, that one is
 * settled first (it may have ended or expired), then the claim is tried once more.
 */
async function claimConnector(
  d: CheckoutDeps,
  n: Parameters<CheckoutStore["claim"]>[0],
): Promise<string> {
  for (let i = 0; i < 2; i++) {
    const c = await d.store.claim(n);
    if (c.busy === undefined) return c.id;
    const other = await d.store.get(n.operatorId, c.busy);
    if (i === 0 && other) await settleCheckout(d, other);
  }
  throw heldByOther();
}

const RETURN_DOMAINS_KEY = "return-domains";

/**
 * The payment's return_url, `<origin>/s/<checkout id>`, when the kit's public origin
 * is a verified return domain; null otherwise (the payment then returns to Ivora's
 * driver page). The domain list is read once a minute; a failed read (for example a
 * key without `stations:read`) also means "not verified".
 */
async function returnUrlFor(
  d: CheckoutDeps,
  checkoutId: string,
): Promise<string | null> {
  if (d.ivora.mode === "demo") return null;
  const url = sessionReturnUrl(d.publicOrigin, checkoutId);
  if (!url) return null;
  const host = new URL(url).hostname.toLowerCase();
  try {
    const domains = await cached(d, RETURN_DOMAINS_KEY, minutes(1), () =>
      d.ivora.listReturnDomains(),
    );
    return domains.some(
      (x) =>
        x.ready && x.status !== "disabled" && x.hostname.toLowerCase() === host,
    )
      ? url
      : null;
  } catch (e) {
    if (!(e instanceof IvoraError)) throw e;
    log("return domains", e);
    return null;
  }
}

const closedMessage = (rec: CheckoutRecord) =>
  `${rec.error ?? "This session did not go through."} Reload the page to start again.`;

/**
 * "Pay and charge": checks the connector and the Stripe account, claims the connector
 * (one waiting or running checkout per connector, before any hold), then creates a bill
 * (`POST /bills`, key cpo-checkout-<id>-bill) and a hosted payment with
 * either `return_url: <origin>/s/<id>` alone (a verified return domain) or
 * `return_surface: driver` with `return_reference: <reference>` (key
 * cpo-checkout-<id>-payment), and returns the URL to send the driver to. A double tap
 * or a retry after an uncertain answer continues the same checkout with the same keys:
 * one bill, one payment. Only a definite refusal fails it.
 */
export async function payAndCharge(
  d: CheckoutDeps,
  input: { code: string; requestId: string; source: string | null },
  defaultOperatorName: string,
): Promise<{ requestId: string; url: string; notice?: string }> {
  if (!UUID.test(input.requestId))
    throw new CheckoutError("invalid", "Reload the page and try again.");
  const requestId = input.requestId.toLowerCase();
  const res = await resolve(d, input.code, defaultOperatorName);
  if (!res.ok) throw res.error;
  const { found, def, operatorName } = res.r;
  if (res.r.kind === "free")
    throw new CheckoutError(
      "free",
      "Charging here is free: no payment is needed. Reload the page and tap “Start free session”.",
    );

  let rec = await d.store.getByRequest(found.operatorId, requestId);
  if (!rec) {
    if (!(await sweepIsRecent(d))) {
      console.error(
        `cpo-starter-kit: paid checkout refused: the settlement sweep (/api/cron/settle) has not run in the last ${SWEEP_MAX_AGE_MINUTES} minutes`,
      );
      throw new CheckoutError(
        "unavailable",
        `Card payment is paused at this charger right now. Try again later or contact ${operatorName}. Nothing was charged.`,
      );
    }
    await takeLimits(d, found, input.source);
    let hold: number | null;
    try {
      hold = await tariffHold(d, res.r.ivoraTariffId);
    } catch (e) {
      if (!(e instanceof IvoraError)) throw e;
      log("tariff read", e);
      throw new CheckoutError(
        "unavailable",
        "The price can't be checked right now. Try again in a minute. Nothing was charged.",
        e.code,
        e.requestId,
      );
    }
    if (hold === null)
      throw new CheckoutError(
        "no_price",
        `This connector's price has no usable card hold, so it can't be paid for here. Please contact ${operatorName}.`,
      );
    const id = await claimConnector(d, {
      operatorId: found.operatorId,
      requestId,
      kind: "paid",
      stickerCode: found.code,
      stationId: found.stationId,
      connectorId: found.connectorId,
      tariffId: res.r.ivoraTariffId,
      holdMinor: hold,
      currency: def.currency,
    });
    rec = (await d.store.get(found.operatorId, id))!;
  }
  if (rec.kind !== "paid" || rec.stickerCode !== found.code)
    throw new CheckoutError("invalid", "Reload the page and try again.");
  const id = rec.id;
  const record = async (changes: CheckoutChanges) => {
    await d.store.record(found.operatorId, id, changes);
    rec = (await d.store.get(found.operatorId, id))!;
  };
  const fail = async (e: CheckoutError) => {
    await record({
      phase: "failed",
      error: `${e.apiCode ? `${e.apiCode}: ` : ""}${e.message}`,
    });
    return e;
  };

  if (rec.phase === "open" && rec.checkoutUrl) {
    if (ageOf(d, rec.createdAt) > minutes(PAYMENT_WINDOW_MINUTES)) {
      // Frees the connector (the payment is released unless it was paid meanwhile).
      await settleCheckout(d, rec);
      throw new CheckoutError(
        "expired",
        "This payment page has expired. Reload the page to start again. Nothing was charged.",
      );
    }
    return { requestId, url: rec.checkoutUrl };
  }
  if (rec.phase !== "creating")
    throw new CheckoutError("refused", closedMessage(rec));

  // Before any bill: is the connector free, and can the operator take card payments?
  if (!rec.billId) {
    let station: Station;
    let ready: boolean;
    try {
      station = await d.ivora.getStation(found.stationId);
      ready = stripeView(await d.ivora.getPaymentAccount()).state === "ready";
    } catch (e) {
      if (!(e instanceof IvoraError)) throw e;
      log("check", e, id);
      throw new CheckoutError(
        "unavailable",
        "The charger can't be checked right now. Try again in a minute. Nothing was charged.",
        e.code,
        e.requestId,
      );
    }
    const state = connectorState(station, found.connectorId);
    if (state.blocked)
      throw await fail(blockedError(state.blocked, state.status));
    if (!ready) throw await fail(stripeNotReady(operatorName));
    // Network mode: a host's site takes card payments only while the host can be paid,
    // and the checkout records its host, payout account and fee version now, in one
    // database statement, before any bill. A failed read stops here (nothing was
    // asked of Ivora yet); the same tap tries again.
    let gate: PayoutGate;
    let snap: CheckoutHost | null = null;
    try {
      gate = await gateFor(d, found.operatorId, station);
      if (
        gate.ok &&
        gate.hostId !== null &&
        typeof station.location_id === "number"
      )
        snap = await d.network!.snapshot(
          found.operatorId,
          id,
          station.location_id,
        );
    } catch (e) {
      console.error("cpo-starter-kit: checkout payout check failed", {
        checkout: id,
        error: e instanceof Error ? e.name : "error",
      });
      throw new CheckoutError(
        "unavailable",
        "Card payment can't be checked right now. Try again in a minute. Nothing was charged.",
      );
    }
    logGate(gate, id);
    if (!gate.ok) throw await fail(hostNotReady(operatorName));
    // The snapshot must name the host just checked, with an account: a site moved to
    // another host in between (or an account removed) is refused, never paid to the
    // wrong account.
    if (
      gate.hostId !== null &&
      (!snap || snap.hostId !== gate.hostId || !snap.payoutAccountId)
    ) {
      console.warn("cpo-starter-kit: checkout host changed during the tap", {
        checkout: id,
      });
      throw await fail(hostNotReady(operatorName));
    }
  }

  if (!rec.billId) {
    let bill: Bill;
    try {
      bill = await d.ivora.createBill(
        {
          station_id: found.stationId,
          connector_id: found.connectorId,
          tariff_id: res.r.ivoraTariffId,
        },
        keyFor(id, "bill"),
      );
    } catch (e) {
      if (!(e instanceof IvoraError)) throw e;
      log("bill", e, id);
      if (definite(e)) throw await fail(refusal(e, operatorName));
      throw unconfirmed(e, "Pay and charge");
    }
    // The bill's hold is the one Ivora authorizes and caps the capture at: settlement
    // runs against it, whatever the tariff said when the page was read.
    await record({ billId: bill.id, ...billHold(bill, rec), error: null });
  }

  let payment: Payment;
  let notice: string | undefined;
  const driverSurface: PaymentInput = {
    bill_id: rec.billId!,
    return_surface: "driver",
    return_reference: rec.reference,
  };
  const key = keyFor(id, "payment");
  try {
    const returnUrl = await returnUrlFor(d, id);
    try {
      // With return_url, Ivora takes only the bill: it answers 422 to return_surface
      // or return_reference beside it.
      payment = await d.ivora.createPayment(
        returnUrl
          ? { bill_id: rec.billId!, return_url: returnUrl }
          : driverSurface,
        key,
      );
    } catch (e) {
      // The hostname is not (or no longer) verified. Ivora records nothing for that
      // answer, so the old flow takes over with the same key (a retry after an
      // uncertain answer then replays it). The operator is told how to fix it.
      if (
        !returnUrl ||
        !(e instanceof IvoraError) ||
        e.code !== "return_url_not_verified"
      )
        throw e;
      log("payment return url", e, id);
      d.cache.delete(RETURN_DOMAINS_KEY);
      notice = RETURN_FALLBACK_MESSAGE;
      console.error(`cpo-starter-kit: checkout ${RETURN_FALLBACK_MESSAGE}`);
      payment = await d.ivora.createPayment(driverSurface, key);
    }
  } catch (e) {
    if (!(e instanceof IvoraError)) throw e;
    log("payment", e, id);
    if (definite(e)) throw await fail(refusal(e, operatorName));
    throw unconfirmed(e, "Pay and charge");
  }
  const url = checkoutUrl(payment, d.ivora.mode);
  if (!url) {
    if (payment.status === "canceled")
      throw await fail(
        new CheckoutError(
          "expired",
          "This payment page has expired. Reload the page to start again. Nothing was charged.",
        ),
      );
    console.error(
      `cpo-starter-kit: checkout payment ${payment.status} without a checkout URL ${id}`,
    );
    throw new CheckoutError(
      "unconfirmed",
      `The payment service did not return a payment page (payment ${payment.status}). Tap “Pay and charge” again, or contact ${operatorName}.`,
    );
  }
  await record({
    paymentId: payment.id,
    checkoutUrl: url,
    phase: "open",
    error: null,
  });
  return { requestId, url, notice };
}

// ---- Free sessions ----

/** The start a free session sends: the operator's free token, never a paid tariff. */
async function sendFreeStart(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  token: string,
): Promise<Operation> {
  return d.ivora.sendCommand(
    rec.stationId,
    {
      action: "start",
      connector_id: rec.connectorId,
      token,
      token_type: "Central",
    },
    keyFor(rec.id, "start"),
  );
}

/** Charger answers that mean yes (as in the Live view). */
const ACCEPTED = new Set(["Accepted", "Scheduled"]);

/** A start the charger or Ivora refused (nothing will run). */
function startRefused(op: Operation): string | null {
  const status =
    typeof op.result?.charger_status === "string"
      ? op.result.charger_status
      : null;
  if (op.status === "rejected") return "Ivora refused the start.";
  if (op.status === "succeeded" && status && !ACCEPTED.has(status))
    return `The charger answered ${status.slice(0, 40)}.`;
  return null;
}

/**
 * "Start free session": only while the connector's tariff is free (checked again just
 * before the command, so a tariff that turned paid while the page was open never gets
 * a free start), only to an Available connector, with the operator's free charging
 * token. The connector is claimed like a paid checkout (one per connector), the start
 * carries key cpo-checkout-<id>-start, and an uncertain start stays open and stoppable.
 * The same tap within a minute repeats an unconfirmed start with the same key.
 */
export async function startFreeSession(
  d: CheckoutDeps,
  input: { code: string; requestId: string; source: string | null },
  defaultOperatorName: string,
): Promise<{ requestId: string }> {
  if (!UUID.test(input.requestId))
    throw new CheckoutError("invalid", "Reload the page and try again.");
  const requestId = input.requestId.toLowerCase();
  const first = await resolve(d, input.code, defaultOperatorName);
  if (!first.ok) throw first.error;
  if (first.r.kind !== "free") throw notFree();
  const { found, operatorName } = first.r;

  let rec = await d.store.getByRequest(found.operatorId, requestId);
  if (rec && (rec.kind !== "free" || rec.stickerCode !== found.code))
    throw new CheckoutError("invalid", "Reload the page and try again.");
  if (rec && rec.phase !== "creating") {
    if (
      rec.phase === "open" &&
      !rec.startOperationId &&
      ageOf(d, rec.createdAt) < 60_000
    ) {
      // Repeated below with the same key.
    } else if (rec.phase === "open") return { requestId };
    else throw new CheckoutError("refused", closedMessage(rec));
  }

  // Limits first: spam taps cost no Ivora read and no write.
  if (!rec) await takeLimits(d, found, input.source);

  let token: string | null;
  try {
    token = await ensureFreeToken(
      { store: d.tokens, ivora: d.ivora },
      found.operatorId,
    );
  } catch (e) {
    if (!(e instanceof IvoraError)) throw e;
    log("free token", e);
    throw new CheckoutError(
      "unavailable",
      "Free charging can't be started right now. Try again in a minute.",
      e.code,
      e.requestId,
    );
  }
  if (!token)
    throw new CheckoutError(
      "free_not_ready",
      `Free charging is turned off here right now. Please contact ${operatorName}.`,
    );

  if (!rec) {
    // The connector's own status decides (Available only): the transactions list
    // carries no connector and runs oldest first, so it can't tell what runs here.
    let station: Station;
    try {
      station = await d.ivora.getStation(found.stationId);
    } catch (e) {
      if (!(e instanceof IvoraError)) throw e;
      log("check", e);
      throw new CheckoutError(
        "unavailable",
        "The charger can't be checked right now. Try again in a minute.",
        e.code,
        e.requestId,
      );
    }
    const state = connectorState(station, found.connectorId);
    if (state.blocked) throw blockedError(state.blocked, state.status);
    if (!STARTABLE.has(state.status ?? ""))
      throw new CheckoutError(
        "in_use",
        `This connector reports “${state.status ?? "unknown"}”. A free session starts only on an Available connector: if your car is plugged in, unplug it, tap “Start free session”, then plug in.`,
      );
    const id = await claimConnector(d, {
      operatorId: found.operatorId,
      requestId,
      kind: "free",
      stickerCode: found.code,
      stationId: found.stationId,
      connectorId: found.connectorId,
      tariffId: first.r.ivoraTariffId,
      holdMinor: 0,
      currency: first.r.def.currency,
    });
    rec = (await d.store.get(found.operatorId, id))!;
    // Network mode: a free session at a host's site counts on the host's statement
    // (sessions and energy, no money). Recording it never blocks a free start.
    if (d.network && typeof station.location_id === "number")
      await d.network
        .snapshot(found.operatorId, id, station.location_id)
        .catch((e: unknown) => {
          console.error("cpo-starter-kit: free session host not recorded", {
            checkout: id,
            error: e instanceof Error ? e.name : "error",
          });
        });
  }
  const id = rec.id;

  // The price again, right before the command: free, and still the same tariff.
  const again = await resolve(d, input.code, defaultOperatorName);
  if (
    !again.ok ||
    again.r.kind !== "free" ||
    again.r.ivoraTariffId !== rec.tariffId
  ) {
    await d.store.record(found.operatorId, id, {
      phase: "failed",
      error: notFree().message,
    });
    throw notFree();
  }

  let op: Operation;
  try {
    op = await sendFreeStart(d, rec, token);
  } catch (e) {
    if (!(e instanceof IvoraError)) throw e;
    log("free start", e, id);
    if (definite(e)) {
      const err = refusal(e, operatorName);
      await d.store.record(found.operatorId, id, {
        phase: "failed",
        error: `${e.code}: ${err.message}`,
      });
      throw err;
    }
    // It may have reached the charger: open (and stoppable) until a session shows or
    // the wait passes.
    await d.store.record(found.operatorId, id, {
      phase: "open",
      startRequested: true,
      error:
        "The charger didn't confirm the start yet. If charging begins, you can stop it here.",
    });
    throw new CheckoutError(
      "unconfirmed",
      "The charger didn't confirm the start yet. Tap “Start free session” again within a minute (it repeats the same start, never a second one), or watch “Your session” above.",
      e.code,
      e.requestId,
    );
  }
  const refused = startRefused(op);
  await d.store.record(found.operatorId, id, {
    phase: refused ? "failed" : "open",
    startOperationId: op.id,
    startRequested: true,
    error: refused ? `${refused} Nothing was started.` : null,
  });
  if (refused)
    throw new CheckoutError("refused", `${refused} Nothing was started.`);
  return { requestId };
}

// ---- Settlement ----

const GIVE_UP_MS = GIVE_UP_HOURS * 3_600_000;

/** Ivora's estimate has reached HOLD_STOP_PERCENT of the hold. */
export const nearHold = (estimatedMinor: number, holdMinor: number) =>
  estimatedMinor * 100 >= holdMinor * HOLD_STOP_PERCENT;

/** Where a paid session's transaction ID is, once known. */
const transactionOf = (bill: Bill, rec: CheckoutRecord) =>
  bill.usage?.transaction_id ?? bill.transaction_id ?? rec.transactionId;

/**
 * Stops the session (key cpo-checkout-<id>-stop, the same for the driver's Stop and
 * the hold stop, so one stop is sent; the hold stop's one retry and the stop of a
 * stalled session have their own keys). An uncertain answer is tried again next time
 * with the same key.
 */
async function sendStop(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  transactionId: number,
  action: "stop" | "hold-stop-retry" | "stall-stop" = "stop",
): Promise<"sent" | "ended" | "uncertain"> {
  try {
    await d.ivora.sendCommand(
      rec.stationId,
      { action: "stop", transaction_id: transactionId },
      keyFor(rec.id, action),
    );
    return "sent";
  } catch (e) {
    if (!(e instanceof IvoraError)) throw e;
    log("stop", e, rec.id);
    return definite(e) ? "ended" : "uncertain";
  }
}

/** Releases the hold (key cpo-checkout-<id>-release). Nothing was charged. */
async function release(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  why: string,
): Promise<void> {
  const op = rec.operatorId;
  // A release tried again keeps the reason it was first made for.
  if (rec.phase === "releasing" && rec.error) why = rec.error;
  if (!rec.paymentId) {
    await d.store.record(op, rec.id, { phase: "released", error: why });
    return;
  }
  await d.store.record(op, rec.id, { phase: "releasing", error: why });
  let p: Payment;
  try {
    p = await d.ivora.releasePayment(rec.paymentId, keyFor(rec.id, "release"));
  } catch (e) {
    if (!(e instanceof IvoraError)) throw e;
    log("release", e, rec.id);
    // start_reserved: a dispatched start could still produce a session; try later.
    if (!definite(e) || e.code === "start_reserved") return;
    p = await d.ivora.getPayment(rec.paymentId);
  }
  await recordPayment(d, rec, p, why);
}

/** Records a payment that reached an end (released, or captured after all). */
async function recordPayment(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  p: Payment,
  why: string,
) {
  const op = rec.operatorId;
  if (p.status === "canceled")
    await d.store.record(op, rec.id, {
      phase: rec.phase === "settling" ? "settled" : "released",
      capturedMinor: 0,
      error: why,
    });
  else if (p.status === "captured" || p.status.startsWith("refund"))
    await d.store.record(op, rec.id, {
      phase: "settled",
      ...billHold(p, rec),
      capturedMinor: p.captured_minor ?? 0,
      error: null,
    });
  else if (ageOf(d, rec.createdAt) > GIVE_UP_MS)
    await d.store.record(op, rec.id, {
      phase: "attention",
      error: `The hold could not be settled automatically (payment ${p.status}). ${why}`,
    });
}

/**
 * The session ended: finalize the bill from its completed transaction (key
 * cpo-checkout-<id>-finalize; Ivora reads the usage itself), then capture exactly the
 * final amount (key cpo-checkout-<id>-capture). A zero bill, or one below Stripe's
 * 50-cent minimum, is released by the capture. A bill above the hold goes to the
 * operator (Ivora staff capture the hold; the rest is not charged). Uncertain answers
 * are repeated later with the same keys.
 */
async function finalizeAndCapture(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  bill: Bill,
): Promise<void> {
  const op = rec.operatorId;
  const stale = ageOf(d, rec.createdAt) > GIVE_UP_MS;
  const attention = (error: string) =>
    d.store.record(op, rec.id, { phase: "attention", error });
  if (bill.status !== "final") {
    const tx = transactionOf(bill, rec);
    if (!tx) {
      await release(d, rec, "No charging took place.");
      return;
    }
    await d.store.record(op, rec.id, { phase: "settling", transactionId: tx });
    rec = { ...rec, phase: "settling" };
    try {
      bill = await d.ivora.finalizeBill(
        rec.billId!,
        tx,
        keyFor(rec.id, "finalize"),
      );
    } catch (e) {
      if (!(e instanceof IvoraError)) throw e;
      log("finalize", e, rec.id);
      // The transaction may not be complete in the charging core yet: try later.
      if (stale)
        await attention(
          `The bill could not be finalized (${e.code}). Check it in Ivora.`,
        );
      return;
    }
  } else if (rec.phase !== "settling") {
    await d.store.record(op, rec.id, { phase: "settling" });
    rec = { ...rec, phase: "settling" };
  }
  const total = bill.total_minor;
  if (typeof total !== "number") return;
  await d.store.record(op, rec.id, { finalMinor: total });
  let p: Payment;
  try {
    p = await d.ivora.capturePayment(rec.paymentId!, keyFor(rec.id, "capture"));
  } catch (e) {
    if (!(e instanceof IvoraError)) throw e;
    log("capture", e, rec.id);
    if (e.code === "bill_exceeds_hold") {
      await attention(
        `The final bill (${formatMinor(total, rec.currency)}) is above the card hold (${formatMinor(rec.holdMinor, rec.currency)}). Ivora's staff capture the hold; the rest is not charged.`,
      );
      return;
    }
    if (!definite(e)) return;
    p = await d.ivora.getPayment(rec.paymentId!);
  }
  if (p.status === "captured" && (p.captured_minor ?? total) !== total)
    console.error(
      `cpo-starter-kit: checkout capture ${p.captured_minor} differs from the bill ${total} ${rec.id}`,
    );
  await recordPayment(
    d,
    rec,
    p,
    p.status === "canceled"
      ? "Nothing was charged: the final amount was below the card minimum. Your hold was released."
      : "",
  );
}

/** How long a payment read is shared while its bill awaits payment. */
const PAYMENT_READ_MS = 10_000;

/**
 * The payment of a checkout whose bill awaits payment. Reading it is what moves a
 * return_url payment's bill on to `authorized` (a bill read alone does not), and never
 * starts anything. `shared` reads it at most every PAYMENT_READ_MS (settlement runs on
 * every view and sweep); the session page's return reads it fresh and shares that.
 */
async function readPayment(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  shared: boolean,
): Promise<Payment> {
  const key = `payment:${rec.id}`;
  if (!shared) d.cache.delete(key);
  return cached(d, key, PAYMENT_READ_MS, () =>
    d.ivora.getPayment(rec.paymentId!),
  );
}

/** The bill again once its payment reads authorized; the same bill otherwise. */
async function withPaymentRead(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  bill: Bill,
  shared: boolean,
): Promise<Bill> {
  if (!rec.paymentId) return bill;
  const p = await readPayment(d, rec, shared);
  return p.status === "authorized" ? d.ivora.getBill(bill.id) : bill;
}

/**
 * A paid checkout: where its bill is, and what that means for the money. Returns the
 * bill it read, if any.
 */
async function settlePaid(
  d: CheckoutDeps,
  rec: CheckoutRecord,
): Promise<Bill | null> {
  const op = rec.operatorId;
  const age = ageOf(d, rec.createdAt);
  if (rec.phase === "creating") {
    // No payment page was handed out, so no hold exists: close it.
    if (age > minutes(CREATING_STALE_MINUTES))
      await d.store.record(op, rec.id, {
        phase: "released",
        error: "This checkout was not completed.",
      });
    return null;
  }
  if (!rec.billId || !rec.paymentId) return null;
  // A driver-return bill read also lets Ivora start an authorized payment once (the
  // documented driver-return rule).
  let bill = await d.ivora.getBill(rec.billId);
  // A return_url payment's bill shows awaiting_payment until someone reads the payment.
  // A paid driver who never reaches the session page (they scanned the sticker again,
  // or the redirect was refused) is not left to the payment window's release.
  if (bill.progress === "awaiting_payment" && rec.phase === "open")
    bill = await withPaymentRead(d, rec, bill, true);
  const hold = billHold(bill, rec);
  if (hold.holdMinor !== undefined) {
    await d.store.record(op, rec.id, hold);
    rec = { ...rec, holdMinor: hold.holdMinor };
  }
  await step(d, rec, bill);
  return bill;
}

/**
 * Notes the running session's energy, and says whether it has stayed the same for
 * STALLED_HOURS (a charger that lost its StopTransaction reports nothing more).
 */
async function stalled(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  energyWh: number | null | undefined,
): Promise<boolean> {
  const wh = energyWh ?? null;
  if (rec.meterAt === null || rec.meterWh !== wh) {
    await d.store.record(rec.operatorId, rec.id, { meterWh: wh });
    return false;
  }
  return now(d) - Date.parse(rec.meterAt) > STALLED_HOURS * 3_600_000;
}

const STALLED_NOTE = `The charger reported nothing for ${STALLED_HOURS} hours while the session still ran, so it was stopped.`;

/**
 * A paid session that stalled: settling at once (which frees the connector and is
 * recorded first, so this happens once), with an alert for Live. The stop is tried
 * once (key cpo-checkout-<id>-stall-stop), then the bill is finalized and captured as
 * it says; settlement keeps trying with the same keys until Ivora sees the session
 * end, and hands it to the operator (attention) after GIVE_UP_HOURS.
 */
async function stallPaid(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  bill: Bill,
  tx: number,
) {
  const marked = { ...rec, transactionId: tx };
  if (
    !(await d.store.record(rec.operatorId, rec.id, {
      phase: "settling",
      alert: "stalled",
      transactionId: tx,
      error: STALLED_NOTE,
    }))
  )
    return;
  console.error(`cpo-starter-kit: checkout stalled ${rec.id}`);
  rec = { ...marked, phase: "settling", alert: "stalled" };
  await sendStop(d, rec, tx, "stall-stop");
  return finalizeAndCapture(d, rec, bill);
}

/**
 * The kit stopped the session near the hold. If it still runs HOLD_STOP_RETRY_MINUTES
 * later, the stop is sent once more (key cpo-checkout-<id>-hold-stop-retry); if it
 * still runs that long after the retry, the operator is alerted in Live.
 */
async function holdStopFollowUp(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  tx: number,
) {
  const since = (iso: string) => now(d) - Date.parse(iso);
  const wait = minutes(HOLD_STOP_RETRY_MINUTES);
  if (!rec.stopRetriedAt) {
    if (since(rec.stopRequestedAt!) < wait) return;
    if ((await sendStop(d, rec, tx, "hold-stop-retry")) === "uncertain") return;
    await d.store.record(rec.operatorId, rec.id, { stopRetried: true });
    return;
  }
  if (rec.alert === null && since(rec.stopRetriedAt) >= wait) {
    console.error(
      `cpo-starter-kit: checkout still charging after its hold stop and a retry ${rec.id}`,
    );
    await d.store.record(rec.operatorId, rec.id, {
      alert: "hold_stop_ignored",
    });
  }
}

async function step(d: CheckoutDeps, rec: CheckoutRecord, bill: Bill) {
  const op = rec.operatorId;
  const age = ageOf(d, rec.createdAt);
  if (bill.status === "final") return finalizeAndCapture(d, rec, bill);
  const tx = transactionOf(bill, rec);
  const usage = bill.usage;
  const progress = bill.progress ?? null;
  if (rec.phase === "settling") return finalizeAndCapture(d, rec, bill);
  const ongoing =
    progress === "starting" ||
    progress === "waiting_for_vehicle" ||
    progress === "charging";
  if (rec.phase === "releasing" && ongoing) {
    // A start ran after all: the session is settled as usual.
    await d.store.record(op, rec.id, { phase: "open" });
    rec = (await d.store.get(op, rec.id)) ?? rec;
  }
  if (tx && tx !== rec.transactionId)
    await d.store.record(op, rec.id, { transactionId: tx });
  switch (progress) {
    case "awaiting_payment":
      if (rec.phase === "releasing" || age > minutes(PAYMENT_WINDOW_MINUTES))
        await release(d, rec, "The payment was not completed in time.");
      return;
    case "authorized":
      if (rec.phase === "releasing" || age > minutes(UNSTARTED_RELEASE_MINUTES))
        await release(d, rec, "Charging was not started.");
      return;
    case "starting":
    case "waiting_for_vehicle": {
      const dispatched =
        bill.start_operation?.created_at ?? rec.startRequestedAt;
      if (
        !tx &&
        dispatched &&
        now(d) - Date.parse(dispatched) > minutes(START_RESERVED_MINUTES)
      )
        await release(d, rec, "No car was plugged in in time.");
      return;
    }
    case "charging":
    case "start_failed":
      if (progress === "start_failed" && !tx) {
        // Ivora answers start_reserved until the start can't produce a session.
        await release(d, rec, "The charger did not start.");
        return;
      }
      if (usage && !usage.active) return finalizeAndCapture(d, rec, bill);
      if (!tx || !usage) return;
      if (await stalled(d, rec, usage.energy_wh))
        return stallPaid(d, rec, bill, tx);
      if (rec.stopRequestedAt) return holdStopFollowUp(d, rec, tx);
      if (
        typeof usage.estimated_minor === "number" &&
        nearHold(usage.estimated_minor, bill.hold_minor)
      ) {
        const r = await sendStop(d, rec, tx);
        if (r === "uncertain") return;
        await d.store.record(op, rec.id, {
          stopRequested: true,
          error: `Charging was stopped at ${formatMinor(usage.estimated_minor, rec.currency)}, near your card hold of ${formatMinor(bill.hold_minor, rec.currency)}.`,
        });
        try {
          await d.ivora.recordHoldStop(
            rec.billId!,
            keyFor(rec.id, "hold-stop"),
          );
        } catch (e) {
          if (!(e instanceof IvoraError)) throw e;
          log("hold stop alert", e, rec.id);
        }
      }
      return;
    case "ended":
      return finalizeAndCapture(d, rec, bill);
    case "canceled":
      if (tx) return finalizeAndCapture(d, rec, bill);
      await d.store.record(op, rec.id, {
        phase: "released",
        error: "The payment was canceled or expired.",
      });
      return;
    default:
      return;
  }
}

/** How long before its claim a free session's transaction may have started (clocks). */
const FREE_MATCH_SLACK_MS = 60_000;

/**
 * Free sessions' transactions at one station, found from the station's high-water
 * mark (see lib/server/live/transactions.ts): each new session is read in full and
 * given to the unsettled free checkout it belongs to (the free token, as the API
 * masks it; the checkout's connector; started at or after its claim). One scan for
 * every such checkout at the station, so none moves the mark past another's session.
 * A webhook's transaction ID is offered the same way.
 */
export async function findFreeTransactions(
  d: CheckoutDeps,
  stationId: number,
  o: { transactionId?: number } = {},
): Promise<void> {
  const waiting = (
    await d.store.listUnsettled({ stationId, limit: 50 })
  ).filter((r) => r.kind === "free" && !r.transactionId);
  if (!waiting.length) return;
  const tokens = new Map<string, string | null>();
  const tokenOf = async (operatorId: string) => {
    if (!tokens.has(operatorId))
      tokens.set(
        operatorId,
        (await d.tokens.getFreeToken(operatorId))?.idToken ?? null,
      );
    return tokens.get(operatorId)!;
  };
  const offer = async (t: Transaction) => {
    // The Live view's session list learns of the free session here too.
    await trackTransaction({ store: d.tokens }, t).catch(() => undefined);
    for (const r of waiting) {
      if (r.transactionId) continue;
      if (
        t.connector_id === r.connectorId &&
        t.started_at &&
        Date.parse(t.started_at) >=
          Date.parse(r.createdAt) - FREE_MATCH_SLACK_MS &&
        isFreeSession(t, await tokenOf(r.operatorId))
      ) {
        await d.store.record(r.operatorId, r.id, { transactionId: t.id });
        r.transactionId = t.id;
        return;
      }
    }
  };
  if (o.transactionId) {
    try {
      await offer(await d.ivora.getTransaction(o.transactionId));
    } catch (e) {
      if (!(e instanceof IvoraError && e.status === 404)) throw e;
    }
    if (waiting.every((r) => r.transactionId)) return;
  }
  await scanNewTransactions(
    { ivora: d.ivora, marks: d.tokens, now: d.now },
    stationId,
    {
      since:
        Math.min(...waiting.map((r) => Date.parse(r.createdAt))) -
        FREE_MATCH_SLACK_MS,
      offer,
    },
  );
}

/** The free session's transaction: found by findFreeTransactions, then read by ID. */
async function freeTransaction(
  d: CheckoutDeps,
  rec: CheckoutRecord,
): Promise<Transaction | null> {
  let id = rec.transactionId;
  if (!id) {
    await findFreeTransactions(d, rec.stationId);
    id = (await d.store.get(rec.operatorId, rec.id))?.transactionId ?? null;
  }
  if (!id) return null;
  try {
    return await d.ivora.getTransaction(id);
  } catch (e) {
    if (e instanceof IvoraError && e.status === 404) return null;
    throw e;
  }
}

/** A free session: its transaction, if any (returned), and whether it ended. */
async function settleFree(
  d: CheckoutDeps,
  rec: CheckoutRecord,
): Promise<Transaction | null> {
  const op = rec.operatorId;
  const age = ageOf(d, rec.createdAt);
  if (rec.phase === "creating") {
    if (age > minutes(CREATING_STALE_MINUTES))
      await d.store.record(op, rec.id, {
        phase: "released",
        error: "This session did not start.",
      });
    return null;
  }
  const t = await freeTransaction(d, rec);
  if (t) {
    await d.store.record(op, rec.id, {
      transactionId: t.id,
      ...(running(t) ? {} : { phase: "settled", error: null }),
    });
    // Stalled (see stallPaid): no money to settle, so it goes to the operator at once,
    // freeing the connector, and the stop is tried once.
    if (running(t) && (await stalled(d, rec, t.energy_wh))) {
      const marked = { ...rec, transactionId: t.id };
      if (
        await d.store.record(op, rec.id, {
          phase: "attention",
          alert: "stalled",
          error: STALLED_NOTE,
        })
      ) {
        console.error(`cpo-starter-kit: checkout stalled ${rec.id}`);
        await sendStop(d, marked, t.id, "stall-stop");
      }
    }
    return t;
  }
  if (rec.startOperationId && rec.phase === "open") {
    const refused = startRefused(
      await d.ivora.getOperation(rec.startOperationId),
    );
    if (refused) {
      await d.store.record(op, rec.id, {
        phase: "released",
        error: `${refused} Nothing was started.`,
      });
      return null;
    }
  }
  if (rec.transactionId || age > minutes(FREE_START_WAIT_MINUTES))
    await d.store.record(op, rec.id, {
      phase: rec.transactionId ? "settled" : "released",
      error: rec.transactionId ? null : "No session started on the charger.",
    });
  return null;
}

/**
 * Brings one checkout up to date with Ivora: closes stale taps, releases unused holds
 * (an expired payment page, a start that never ran, a refused or failed start), stops
 * a session whose cost nears its hold, and finalizes and captures an ended one. Safe to
 * run at any time and more than once at a time: every write carries a key from the
 * checkout and its action, and phases only move forward. A failed read leaves it for
 * the next run.
 */
export async function settleCheckout(
  d: CheckoutDeps,
  rec: CheckoutRecord,
): Promise<{ bill: Bill | null; tx: Transaction | null }> {
  const read = { bill: null as Bill | null, tx: null as Transaction | null };
  if (!UNSETTLED.has(rec.phase)) return read;
  try {
    if (rec.kind === "free") read.tx = await settleFree(d, rec);
    else read.bill = await settlePaid(d, rec);
  } catch (e) {
    if (!(e instanceof IvoraError)) throw e;
    log("settle", e, rec.id);
  }
  await d.store.record(rec.operatorId, rec.id, { checked: true });
  return read;
}

/**
 * The sweep starts no new checkout after this long, so it ends inside its route's
 * maxDuration (60 s): one checkout makes a few Ivora reads, each up to 20 s with 429
 * waits. Those left wait for the next sweep, least recently checked first.
 */
export const SETTLE_BUDGET_MS = 25_000;

/**
 * True in demo mode (no payments), and in live mode when the settlement sweep finished
 * a pass within SWEEP_MAX_AGE_MINUTES.
 */
export async function sweepIsRecent(d: CheckoutDeps): Promise<boolean> {
  if (d.store.mode !== "live") return true;
  const at = await d.store.lastSweptAt();
  const now = (d.now ?? Date.now)();
  return at !== null && now - Date.parse(at) <= minutes(SWEEP_MAX_AGE_MINUTES);
}

/**
 * Settles the checkouts still in progress, least recently checked first: the server's
 * regular sweep (/api/cron/settle) or, with a station, a webhook's cue (and the
 * transaction ID the event carries, if any). Returns how many were looked at. The
 * sweep (no station) records that it ran (`markSwept`), even when it stopped at its
 * budget: paid checkouts are refused when it has not run lately (sweepIsRecent).
 */
export async function settleOpenCheckouts(
  d: CheckoutDeps,
  o: {
    stationId?: number;
    transactionId?: number;
    limit?: number;
    budgetMs?: number;
  } = {},
): Promise<number> {
  const now = d.now ?? Date.now;
  const started = now();
  const budget = o.budgetMs ?? SETTLE_BUDGET_MS;
  if (o.stationId && o.transactionId) {
    try {
      await findFreeTransactions(d, o.stationId, {
        transactionId: o.transactionId,
      });
    } catch (e) {
      // Settlement below finds it from the station's mark instead.
      if (!(e instanceof IvoraError)) throw e;
      log("free session", e);
    }
  }
  const recs = await d.store.listUnsettled({
    stationId: o.stationId,
    limit: o.limit ?? 25,
  });
  let checked = 0;
  for (const r of recs) {
    if (checked > 0 && now() - started > budget) break;
    checked++;
    try {
      await settleCheckout(d, r);
    } catch (e) {
      console.error("cpo-starter-kit: settle failed:", {
        error: e instanceof Error ? e.name : "error",
        record: r.id,
      });
    }
  }
  if (o.stationId === undefined)
    try {
      await d.store.markSwept(new Date(now()).toISOString());
    } catch (e) {
      console.error(
        "cpo-starter-kit: recording the settlement sweep failed:",
        e instanceof Error ? e.name : "error",
      );
    }
  return checked;
}

// ---- What the operator sees in Live ----

/** How far back Live lists checkouts in attention. */
export const ALERT_DAYS = 14;

export interface CheckoutAlertView {
  /** The payment's return_reference: safe to show, and found again in the database. */
  reference: string;
  kind: CheckoutKind;
  stationId: number;
  connectorId: number;
  stickerCode: string;
  billId: string | null;
  createdAt: string;
  title: string;
  detail: string;
}

/**
 * Driver checkouts that need the operator, newest first: stalled sessions, a charger
 * that kept charging after the hold stop and its retry, and settlement that went to
 * attention (a bill above its hold, or one not settled within GIVE_UP_HOURS).
 */
export async function checkoutAlerts(
  d: CheckoutDeps,
  operatorId: string,
): Promise<CheckoutAlertView[]> {
  const recs = await d.store.listAlerts(operatorId, {
    days: ALERT_DAYS,
    limit: 20,
  });
  return recs.map((r) => {
    const hold = formatMinor(r.holdMinor, r.currency);
    const settling =
      r.phase === "attention"
        ? (r.error ?? "Settlement needs you.")
        : r.kind === "free"
          ? "Free session: nothing to settle."
          : `The kit keeps finalizing and capturing the bill (never more than the ${hold} hold).`;
    const [title, detail] =
      r.alert === "stalled"
        ? [
            "The charger never ended a session",
            `No energy reading for ${STALLED_HOURS} hours while the session still ran: the kit sent one stop and freed the connector for other drivers. Check the charger. ${r.phase === "attention" && r.kind === "paid" ? `${settling} If the session never ends in Ivora, settle the bill there before the ${hold} hold lapses (about 7 days).` : settling}`,
          ]
        : r.alert === "hold_stop_ignored"
          ? [
              "Still charging after the hold stop",
              `The kit stopped this paid session near its ${hold} card hold and sent the stop again, but the charger keeps charging. Stop it from the charger's page or on site; nothing above the hold is charged.`,
            ]
          : ["A driver payment needs you", settling];
    return {
      reference: r.reference,
      kind: r.kind,
      stationId: r.stationId,
      connectorId: r.connectorId,
      stickerCode: r.stickerCode,
      billId: r.billId,
      createdAt: r.createdAt,
      title,
      detail,
    };
  });
}

// ---- A driver back on the sticker's page ----

/** What each step of a paid session means for the driver. */
export const PROGRESS: Record<BillProgress, { label: string; detail: string }> =
  {
    awaiting_payment: {
      label: "Waiting for payment",
      detail: `The card hold is not confirmed yet. Finish paying on the payment page, or tap “Pay and charge” to open it again (within ${PAYMENT_WINDOW_MINUTES} minutes).`,
    },
    authorized: {
      label: "Paid, not started",
      detail:
        "Your card hold is in place, but the charger did not start by itself. Plug in and tap “Start charging”.",
    },
    starting: { label: "Starting", detail: "The charger is being started." },
    waiting_for_vehicle: {
      label: "Plug in your car",
      detail:
        "The charger is ready. Charging starts when your car is plugged in.",
    },
    charging: { label: "Charging", detail: "Your car is charging." },
    ended: {
      label: "Finished",
      detail: "This session has ended. Your final bill is being settled.",
    },
    start_failed: {
      label: "Didn't start",
      detail:
        "The charger did not confirm the start. If it doesn't start, your hold is released automatically.",
    },
    canceled: {
      label: "Canceled",
      detail:
        "The payment was canceled or expired before charging. Nothing was charged.",
    },
  };

export interface DriverSession {
  /** The tap's request ID (the browser's own). */
  requestId: string;
  kind: CheckoutKind;
  createdAt: string;
  label: string;
  detail: string;
  progress: BillProgress | null;
  energyKwh: string | null;
  estimate: string | null;
  /** The settled amounts (the demo receipt; live, Stripe emails the receipt). */
  receipt: { charged: string; released: string; hold: string } | null;
  /** A note, for example that the kit stopped charging near the hold. */
  note: string | null;
  canStart: boolean;
  canStop: boolean;
  /** Waiting for payment or running: the page refreshes. */
  live: boolean;
  /** The paid session's own page (`/s/<id>`), live mode only. */
  sessionPath?: string | null;
}

const kwh = (wh: number) => (Math.round(wh / 10) / 100).toFixed(2);

function sessionView(
  rec: CheckoutRecord,
  bill: Bill | null,
  tx: Transaction | null,
): DriverSession {
  const money = (m: number) => formatMinor(m, rec.currency);
  const base: DriverSession = {
    requestId: rec.requestId,
    kind: rec.kind,
    createdAt: rec.createdAt,
    label: "",
    detail: "",
    progress: null,
    energyKwh: null,
    estimate: null,
    receipt: null,
    note: null,
    canStart: false,
    canStop: false,
    live: false,
  };
  const energyWh = bill?.usage?.energy_wh ?? tx?.energy_wh ?? null;
  if (energyWh !== null && energyWh !== undefined)
    base.energyKwh = kwh(energyWh);
  switch (rec.phase) {
    case "failed":
      return {
        ...base,
        label: "Not started",
        detail: rec.error ?? "Nothing was charged.",
      };
    case "released":
      return {
        ...base,
        label: rec.kind === "free" ? "Didn't start" : "Not charged",
        detail:
          rec.kind === "free"
            ? (rec.error ?? "No session started.")
            : `${rec.error ? `${rec.error} ` : ""}Nothing was charged.${rec.paymentId ? ` Any card hold (${money(rec.holdMinor)}) was released.` : ""}`,
      };
    case "releasing":
      return {
        ...base,
        label: "Releasing your hold",
        detail: `${rec.error ? `${rec.error} ` : ""}Nothing will be charged. Your card hold of ${money(rec.holdMinor)} is being released.`,
      };
    case "settled":
      if (rec.kind === "free")
        return {
          ...base,
          label: "Finished",
          detail: "Your free session has ended. Nothing was charged.",
        };
      return {
        ...base,
        label: "Finished",
        detail:
          rec.capturedMinor === 0
            ? (rec.error ?? "Nothing was charged. Your hold was released.")
            : "Your card was charged for this session, and the rest of the hold was released.",
        receipt: {
          charged: money(rec.capturedMinor ?? 0),
          released: money(rec.holdMinor - (rec.capturedMinor ?? 0)),
          hold: money(rec.holdMinor),
        },
        note: rec.stopRequestedAt ? rec.error : null,
      };
    case "settling":
      if (rec.alert === "stalled")
        return {
          ...base,
          label: "Stopped",
          detail:
            `${rec.error ?? ""} Your final bill is being settled; you are never charged more than your card hold of ${money(rec.holdMinor)}.`.trim(),
          estimate: rec.finalMinor !== null ? money(rec.finalMinor) : null,
        };
      return {
        ...base,
        label: "Finished",
        detail: "Your session has ended. Your final bill is being settled.",
        estimate: rec.finalMinor !== null ? money(rec.finalMinor) : null,
        note: rec.stopRequestedAt ? rec.error : null,
      };
    case "attention":
      if (rec.kind === "free")
        return {
          ...base,
          label: "Stopped",
          detail: `${rec.error ?? "This session was stopped."} Nothing was charged.`,
        };
      return {
        ...base,
        label: "Finished",
        detail: `This session is being settled by the operator. You are never charged more than your card hold of ${money(rec.holdMinor)}.`,
      };
    case "creating":
      return {
        ...base,
        label: "Not confirmed",
        detail:
          rec.kind === "free"
            ? "The start was not confirmed. Tap “Start free session” to try again."
            : "The payment page was not opened. Tap “Pay and charge” to try again.",
      };
    case "open":
      break;
  }
  if (rec.kind === "free") {
    const active = tx ? running(tx) : false;
    return {
      ...base,
      label: active ? "Charging (free)" : "Starting (free)",
      detail: active
        ? "Your car is charging. This session is free."
        : (rec.error ??
          "The charger is ready. Plug in your car: charging starts when it is connected."),
      // An uncertain start stays stoppable (it may have reached the charger).
      canStop: active || !rec.startOperationId,
      live: true,
    };
  }
  const progress = bill?.progress ?? null;
  const p = progress
    ? PROGRESS[progress]
    : {
        label: "Waiting for payment",
        detail: PROGRESS.awaiting_payment.detail,
      };
  const usage = bill?.usage;
  const hold = bill?.hold_minor ?? rec.holdMinor;
  const charging = progress === "charging" && usage?.active === true;
  return {
    ...base,
    label: p.label,
    detail: p.detail,
    progress,
    estimate:
      typeof usage?.estimated_minor === "number"
        ? money(usage.estimated_minor)
        : null,
    note: rec.stopRequestedAt
      ? rec.error
      : charging
        ? `Charging stops by itself at about ${money(Math.floor((hold * HOLD_STOP_PERCENT) / 100))}, so your card hold of ${money(hold)} covers the session.`
        : null,
    canStart: progress === "authorized",
    canStop: charging,
    live: progress !== "canceled" && progress !== "start_failed",
  };
}

/** This browser's recent checkouts at this sticker (request IDs from its cookie). */
async function ownCheckouts(
  d: CheckoutDeps,
  operatorId: string,
  code: string,
  requestIds: string[],
): Promise<CheckoutRecord[]> {
  const out: CheckoutRecord[] = [];
  for (const id of requestIds.filter((x) => UUID.test(x)).slice(0, 3)) {
    const r = await d.store.getByRequest(operatorId, id);
    if (
      r &&
      r.stickerCode === code &&
      ageOf(d, r.createdAt) < DRIVER_SESSION_HOURS * 3_600_000
    )
      out.push(r);
  }
  return out;
}

/**
 * The returning driver's sessions at this sticker, newest first. Each read also
 * settles them (and reading a driver-return bill is what lets Ivora start the charger
 * once the hold is authorized: the documented driver-return rule).
 */
export async function driverSessions(
  d: CheckoutDeps,
  rawCode: string,
  requestIds: string[],
): Promise<DriverSession[]> {
  const code = rawCode.toUpperCase();
  if (!requestIds.length || !isStickerCode(code)) return [];
  const found = await d.chargers.resolveCode(code);
  if (!found) return [];
  const out: DriverSession[] = [];
  for (const first of await ownCheckouts(
    d,
    found.operatorId,
    code,
    requestIds,
  )) {
    // The bill or session settlement just read: no second read for the view.
    const { bill, tx } = await settleCheckout(d, first);
    const r = (await d.store.get(found.operatorId, first.id)) ?? first;
    out.push({
      ...sessionView(r, bill, tx),
      sessionPath:
        r.kind === "paid" && d.ivora.mode !== "demo" ? `/s/${r.id}` : null,
    });
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** This browser's own checkout at this sticker, or not_found. */
async function ownCheckout(
  d: CheckoutDeps,
  input: { code: string; requestId: string; requestIds: string[] },
) {
  const code = input.code.toUpperCase();
  const found = isStickerCode(code) ? await d.chargers.resolveCode(code) : null;
  if (!found || !input.requestIds.includes(input.requestId))
    throw new CheckoutError("not_found", "Reload the page and try again.");
  const [rec] = await ownCheckouts(d, found.operatorId, code, [
    input.requestId,
  ]);
  if (!rec)
    throw new CheckoutError("not_found", "Reload the page and try again.");
  return { found, rec };
}

/**
 * Starts a paid bill whose automatic start Ivora refused (`progress` authorized, for
 * example because the charger was offline when the driver came back). Only the browser
 * that made the checkout can ask (its request ID is in their cookie), and only to an
 * Available connector (as staff remote starts). The key is fixed per checkout, and
 * Ivora answers any later start of the bill with its one start operation, so the
 * charger is never started twice. A definite refusal releases the hold at once.
 */
export async function startPaidSession(
  d: CheckoutDeps,
  input: { code: string; requestId: string; requestIds: string[] },
  defaultOperatorName: string,
): Promise<void> {
  const { found, rec } = await ownCheckout(d, input);
  await beginPaid(d, rec, found.operatorName ?? defaultOperatorName);
}

/**
 * The start itself, for whoever may ask (the cookie's owner, or the driver session
 * page by its ID). Only a paid, open checkout with a bill.
 */
async function beginPaid(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  operator: string,
): Promise<void> {
  if (rec.kind !== "paid" || !rec.billId || rec.phase !== "open")
    throw new CheckoutError("not_found", "Reload the page and try again.");
  const releaseNow = async (why: string, e?: IvoraError) => {
    await release(d, rec, "The charger did not start.");
    // Ivora may still hold the release back (start_reserved): then say it is pending.
    const done =
      (await d.store.get(rec.operatorId, rec.id))?.phase === "released";
    return new CheckoutError(
      "refused",
      `${why} Your card hold ${done ? "was released" : "is being released"}, so nothing is charged. Reload the page to start again, or contact ${operator}.`,
      e?.code,
      e?.requestId,
    );
  };
  try {
    let bill = await d.ivora.getBill(rec.billId);
    if (bill.progress === "awaiting_payment")
      bill = await withPaymentRead(d, rec, bill, true);
    if (bill.progress !== "authorized")
      throw new CheckoutError(
        "invalid",
        bill.progress === "awaiting_payment"
          ? "Your payment isn't confirmed yet. Finish paying first."
          : "This session has already started or ended. Reload the page.",
      );
    const state = connectorState(
      await d.ivora.getStation(rec.stationId),
      rec.connectorId,
    );
    if (state.blocked === "offline")
      throw await releaseNow("The charger is offline, so it can't start.");
    if (!STARTABLE.has(state.status ?? ""))
      throw new CheckoutError(
        "in_use",
        `The connector reports “${state.status ?? "unknown"}”. Charging starts only on an Available connector: if your car is plugged in, unplug it, tap “Start charging”, then plug in. Your card hold stays in place for now and is released if charging doesn't start.`,
      );
    await d.ivora.startBill(rec.billId, keyFor(rec.id, "start"));
  } catch (e) {
    if (e instanceof CheckoutError) throw e;
    if (!(e instanceof IvoraError)) throw e;
    log("start", e, rec.id);
    if (definite(e))
      throw await releaseNow(
        `The charger did not start (${refusal(e, operator).message.split(". ")[0]}).`,
        e,
      );
    throw new CheckoutError(
      "unconfirmed",
      "The charger didn't confirm the start yet. Wait a moment and reload the page before trying again.",
      e.code,
      e.requestId,
    );
  }
  await d.store.record(rec.operatorId, rec.id, { startRequested: true });
}

/**
 * The driver's Stop, for their own running session (paid or free): one stop per
 * checkout (key cpo-checkout-<id>-stop), then the session is settled.
 */
export async function stopDriverSession(
  d: CheckoutDeps,
  input: { code: string; requestId: string; requestIds: string[] },
): Promise<void> {
  const { rec } = await ownCheckout(d, input);
  await stopCheckout(d, rec);
}

/**
 * The stop and the settlement behind both Stop buttons (the sticker page's and the
 * driver session page's): the one stop key, then finalize and capture as usual.
 */
async function stopCheckout(d: CheckoutDeps, rec: CheckoutRecord) {
  if (rec.phase !== "open")
    throw new CheckoutError("invalid", "This session is not running.");
  let tx: number | null = null;
  try {
    if (rec.kind === "paid" && rec.billId) {
      const bill = await d.ivora.getBill(rec.billId);
      if (bill.usage?.active) tx = transactionOf(bill, rec);
    } else {
      const t = await freeTransaction(d, rec);
      if (t && running(t)) tx = t.id;
    }
  } catch (e) {
    if (!(e instanceof IvoraError)) throw e;
    log("stop read", e, rec.id);
    throw new CheckoutError(
      "unavailable",
      "The session can't be read right now. Try again in a moment, or unplug your car.",
      e.code,
      e.requestId,
    );
  }
  if (!tx)
    throw new CheckoutError(
      "invalid",
      "No running session was found on the charger. If it is still charging, unplug your car.",
    );
  if ((await sendStop(d, rec, tx)) === "uncertain")
    throw new CheckoutError(
      "unconfirmed",
      "The charger didn't confirm the stop yet. Wait a moment and reload the page; you can also unplug your car.",
    );
  await settleCheckout(d, (await d.store.get(rec.operatorId, rec.id)) ?? rec);
}

// ---- The driver session page on the operator's own domain (return_url) ----

export type SessionStage =
  "starting" | "charging" | "stopping" | "finished" | "not_charged";

/** What the driver session page (`/s/<id>`) shows. */
export interface ReturnedSession {
  id: string;
  stage: SessionStage;
  label: string;
  detail: string;
  /** Where: the charger's name and connector, when the sticker still resolves. */
  place: string | null;
  energyKwh: string | null;
  /** The cost so far (or the final amount once known). */
  cost: string | null;
  /** Something the driver should read: the kit's own note, or why a step failed. */
  notice: string | null;
  canStart: boolean;
  canStop: boolean;
  /** Refresh the page: the session is not over. */
  live: boolean;
  /** From the final bill. */
  receipt: {
    energyKwh: string | null;
    total: string;
    charged: string;
    released: string;
    hold: string;
  } | null;
}

/** Payment statuses where the hold is not (yet) in place but may still arrive. */
const PAYING = new Set(["preparing", "pending"]);

/**
 * The driver came back from Ivora's hosted checkout. The return is not proof of
 * payment (anyone can open this address, with or without `canceled=1`), so only what
 * Ivora says counts. The bill is read first: once a start was recorded or the bill
 * moved past `authorized`, there is nothing to decide and the payment is not read (the
 * page refreshes every few seconds while charging). Otherwise the payment is read:
 * - `authorized`: the bill is started, once (a recorded start, the bill's own progress
 *   and the start's fixed Idempotency-Key each stop a refresh or a second tab from
 *   starting twice), even with `canceled=1` in the address. A bill read never starts
 *   the charger for return_url payments.
 * - `canceled=1` without a hold, or a payment that ended without one: it is released.
 * - still pending: nothing happens; the page waits.
 * Returns a notice for the driver when a step could not be done.
 */
async function processReturn(
  d: CheckoutDeps,
  rec: CheckoutRecord,
  canceled: boolean,
  operator: string,
): Promise<string | null> {
  const unstarted = (b: Bill) =>
    !rec.startRequestedAt &&
    (b.progress === "awaiting_payment" || b.progress === "authorized");
  let bill = await d.ivora.getBill(rec.billId!);
  if (!unstarted(bill)) return null;
  const payment = await readPayment(d, rec, false);
  if (payment.status === "captured" || payment.status.startsWith("refund"))
    return null;
  if (payment.status === "authorized") {
    // Reading the payment is what moves a return_url bill on to authorized.
    if (bill.progress === "awaiting_payment")
      bill = await d.ivora.getBill(rec.billId!);
    if (bill.progress !== "authorized" || rec.startRequestedAt) return null;
    try {
      await beginPaid(d, rec, operator);
    } catch (e) {
      if (!(e instanceof CheckoutError)) throw e;
      // Another tab started it a moment ago: the page shows the start.
      if (e.code === "invalid") return null;
      return e.message;
    }
    return null;
  }
  if (canceled || !PAYING.has(payment.status))
    await release(
      d,
      rec,
      canceled
        ? "You canceled the payment."
        : "The payment was not authorized.",
    );
  return null;
}

function stageOf(
  rec: CheckoutRecord,
  v: DriverSession,
  stopping: boolean,
): SessionStage {
  switch (rec.phase) {
    case "settled":
      return v.receipt ? "finished" : "not_charged";
    case "attention":
      return "finished";
    case "settling":
      return "stopping";
    case "open":
      if (v.progress === "charging")
        return stopping || rec.stopRequestedAt ? "stopping" : "charging";
      if (v.progress === "ended") return "stopping";
      if (v.progress === "canceled" || v.progress === "start_failed")
        return "not_charged";
      return "starting";
    default:
      return "not_charged";
  }
}

/**
 * The session page for a checkout ID: returns null for an unknown ID (and for a free
 * session, which has no payment to return from). Loading it is what handles the return
 * (see processReturn), then settles the checkout like every other view of it.
 */
export async function loadReturnedSession(
  d: CheckoutDeps,
  id: string,
  o: { canceled: boolean; stopping: boolean },
  defaultOperatorName: string,
): Promise<ReturnedSession | null> {
  if (!UUID.test(id)) return null;
  let rec = await d.store.getById(id.toLowerCase());
  if (!rec || rec.kind !== "paid") return null;
  const found = await d.chargers.resolveCode(rec.stickerCode);
  let notice: string | null = null;
  if (UNSETTLED.has(rec.phase) && rec.billId && rec.paymentId) {
    try {
      notice = await processReturn(
        d,
        rec,
        o.canceled,
        found?.operatorName ?? defaultOperatorName,
      );
    } catch (e) {
      if (!(e instanceof IvoraError)) throw e;
      log("return", e, rec.id);
      notice =
        "The payment service can't be reached right now. This page tries again in a few seconds; nothing is started or charged twice.";
    }
    rec = (await d.store.get(rec.operatorId, rec.id)) ?? rec;
  }
  const { bill, tx } = await settleCheckout(d, rec);
  rec = (await d.store.get(rec.operatorId, rec.id)) ?? rec;
  const v = sessionView(rec, bill, tx);
  const stage = stageOf(rec, v, o.stopping);
  const money = (m: number) => formatMinor(m, rec.currency);
  let receipt: ReturnedSession["receipt"] = null;
  if (v.receipt) {
    // The final bill is the receipt: its energy and total, and what was captured.
    let final: Bill | null = null;
    try {
      final = await d.ivora.getBill(rec.billId!);
    } catch (e) {
      if (!(e instanceof IvoraError)) throw e;
      log("receipt", e, rec.id);
    }
    const wh = final?.usage?.energy_wh;
    const total =
      final?.total_minor ?? rec.finalMinor ?? rec.capturedMinor ?? 0;
    receipt = {
      energyKwh: typeof wh === "number" ? kwh(wh) : null,
      total: money(total),
      ...v.receipt,
    };
  }
  return {
    id: rec.id,
    stage,
    label:
      stage === "stopping" && v.progress === "charging" ? "Stopping" : v.label,
    detail:
      stage === "stopping" && v.progress === "charging"
        ? "The stop was sent to the charger. Your final bill is settled when it confirms."
        : v.detail,
    place: found
      ? `${found.chargerName}, connector ${found.connectorNumber}`
      : null,
    energyKwh: v.energyKwh,
    cost: v.estimate,
    notice: notice ?? v.note,
    canStart: v.canStart && stage === "starting",
    canStop: v.canStop && stage === "charging",
    live: v.live && stage !== "finished" && stage !== "not_charged",
    receipt,
  };
}

/** Starts a paid session from its page (the ID is the capability). */
export async function startSessionById(
  d: CheckoutDeps,
  id: string,
  defaultOperatorName: string,
): Promise<void> {
  const rec = await sessionById(d, id);
  const found = await d.chargers.resolveCode(rec.stickerCode);
  await beginPaid(d, rec, found?.operatorName ?? defaultOperatorName);
}

/**
 * Stops a paid session from its page, through the same stop, finalize and capture as
 * the sticker page's Stop.
 */
export async function stopSessionById(
  d: CheckoutDeps,
  id: string,
): Promise<void> {
  await stopCheckout(d, await sessionById(d, id));
}

/** A paid checkout by its public ID, for the page's Start and Stop (rate-limited). */
async function sessionById(d: CheckoutDeps, id: string) {
  const rec = UUID.test(id) ? await d.store.getById(id.toLowerCase()) : null;
  if (!rec || rec.kind !== "paid")
    throw new CheckoutError("not_found", "Reload the page and try again.");
  await take(
    d,
    "session",
    rec.id,
    "Too many attempts on this session just now. Wait a few minutes and reload the page.",
  );
  return rec;
}
