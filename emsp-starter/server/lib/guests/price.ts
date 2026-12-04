import "server-only";
import {
  displayPrice,
  previewCost,
  primaryTariff,
  type DisplayPrice,
} from "@/lib/locations/pricing";
import { tariffsFor, tariffsOfLocation } from "@/lib/locations/search";
import type { LocationStore } from "@/lib/locations/store";
import { syncKey, syncPeer } from "@/lib/locations/sync";
import type { Location } from "@/lib/ocpi/locations";
import { isHubPeer } from "@/lib/ocpi/parties";
import type { Peer, PeerStore } from "@/lib/ocpi/store";
import type { Session } from "@/lib/ocpi/session-objects";
import type { Tariff } from "@/lib/ocpi/tariffs";
import { config } from "@/lib/server/config";
import { isDemo } from "@/lib/server/demo";
import { logText } from "@/lib/server/log-error";
import type { Connector, Evse } from "@/lib/ocpi/locations";
import type { GuestSettings, SettlementMode } from "./store";

/**
 * The price a guest agrees to before the card (design/guest-charging/README.md,
 * "Wording before the card", and decision 7): no guest start without a published price.
 *
 * - **Pulled right before the start.** Some roaming hubs push no tariffs and announce no
 *   change, so the stored tariff may be old. Before a guest's quote or start the server
 *   pulls the operator's tariffs (incremental, at most TARIFF_PULL_PAGES pages, each
 *   request bounded by TARIFF_PULL_TIMEOUT_MS), unless a pull of them finished without
 *   error within TARIFF_FRESH_MS. A pull that fails refuses the start: the price is not
 *   known to be current. A peer with no Tariffs Sender pushes its tariffs, and the
 *   stored ones are its latest.
 * - **One tariff**: the connector's primary tariff (lib/locations/pricing.ts), active
 *   now, in a currency HOLD_AMOUNTS takes.
 * - **Stored with the charge** (`price_shown`): the tariff itself, the price as shown
 *   (every element, all decimals), the hold, the mode and the limit, the location's time
 *   zone and the time. The estimate of a session's cost (the session limit, and the
 *   stop near the hold where the operator reports no running cost) is worked out from
 *   this, never from a tariff that changed later.
 */

/** A pull of the operator's tariffs this recent is used as it is. */
export const TARIFF_FRESH_MS = 5 * 60_000;
/** Each request of the pull before a guest start. */
export const TARIFF_PULL_TIMEOUT_MS = 8_000;
export const TARIFF_PULL_PAGES = 5;

export type PriceDeps = {
  peers: PeerStore;
  locations: LocationStore;
  now?: () => Date;
};

/**
 * True when the stored tariffs of `peer` for the location's party are current: pulled
 * within TARIFF_FRESH_MS, or pulled now. Demo mode and a peer without a Tariffs Sender:
 * the stored ones.
 */
export async function tariffsCurrent(
  peer: Peer | null,
  party: { countryCode: string; partyId: string },
  deps: PriceDeps,
): Promise<boolean> {
  if (!peer || isDemo()) return true;
  if (
    !peer.endpoints.some(
      (e) => e.identifier === "tariffs" && e.role === "SENDER",
    )
  )
    return true;
  const hub = isHubPeer(peer);
  const now = deps.now?.() ?? new Date();
  try {
    const state = await deps.locations.getSyncState(
      peer.id,
      syncKey("tariffs", hub ? party : undefined),
    );
    const last = state?.lastResult;
    if (
      last?.ok &&
      now.getTime() - Date.parse(last.finishedAt) <= TARIFF_FRESH_MS
    )
      return true;
    const r = await syncPeer(
      peer.id,
      "tariffs",
      {
        peers: deps.peers,
        locations: deps.locations,
        client: { timeoutMs: TARIFF_PULL_TIMEOUT_MS, retries: 0 },
        now: deps.now,
      },
      { maxPages: TARIFF_PULL_PAGES, ...(hub ? { party } : {}) },
    );
    return r.complete;
  } catch (e) {
    console.error(
      `Pulling tariffs of peer ${peer.id} before a guest start failed: ${logText(e)}`,
    );
    return false;
  }
}

/** What the guest is shown, and what is stored with the charge. */
export type GuestPrice = {
  tariff: Tariff;
  display: DisplayPrice;
  currency: string;
  holdAmount: number;
  mode: SettlementMode;
  limitMultiple: number;
  limitAmount: number;
  timeZone: string;
  /** When the price was read. */
  at: string;
};

export type PriceRefusal = {
  code: "no_price" | "currency" | "price_unconfirmed";
  message: string;
};

/**
 * The connector's price for a guest, or why there is none. `settings` must have a saved
 * mode (the caller checks).
 */
export async function guestPrice(
  input: {
    peer: Peer | null;
    peerId: string;
    location: Location;
    evse: Evse;
    connector: Connector;
    settings: GuestSettings & { settlementMode: SettlementMode };
  },
  deps: PriceDeps,
): Promise<GuestPrice | PriceRefusal> {
  const now = deps.now?.() ?? new Date();
  const { location } = input;
  if (
    !(await tariffsCurrent(
      input.peer,
      { countryCode: location.country_code, partyId: location.party_id },
      deps,
    ))
  )
    return {
      code: "price_unconfirmed",
      message:
        "The operator's current price could not be checked. Try again in a minute, or sign in instead.",
    };
  const stored = await deps.locations.getLocation({
    peerId: input.peerId,
    countryCode: location.country_code,
    partyId: location.party_id,
    id: location.id,
  });
  if (!stored)
    return {
      code: "no_price",
      message: "This charger has no published price.",
    };
  const tariffs = tariffsOfLocation(
    stored,
    await tariffsFor(deps.locations, [stored]),
  );
  // The connector as stored now, with its tariffs (the pull may have changed them).
  const connector =
    stored.location.evses
      ?.find((e) => e.uid === input.evse.uid)
      ?.connectors.find((c) => c.id === input.connector.id) ?? input.connector;
  const tariff = primaryTariff(connector.tariff_ids, tariffs, now);
  if (!tariff)
    return {
      code: "no_price",
      message:
        "This charger has no published price, so it cannot be charged without an account. Sign in instead.",
    };
  const holdAmount = config.holdAmounts[tariff.currency];
  if (!holdAmount)
    return {
      code: "currency",
      message: `This network takes no guest payments in ${tariff.currency}.`,
    };
  const multiple = input.settings.limitMultiple;
  return {
    tariff,
    display: displayPrice(tariff),
    currency: tariff.currency,
    holdAmount,
    mode: input.settings.settlementMode,
    limitMultiple: multiple,
    limitAmount: holdAmount * multiple,
    timeZone: location.time_zone,
    at: now.toISOString(),
  };
}

/** The stored form of a GuestPrice (emsp_guest_charges.price_shown). */
export function priceShown(p: GuestPrice): Record<string, unknown> {
  return {
    version: 1,
    at: p.at,
    tariff_id: p.tariff.id,
    currency: p.currency,
    hold_amount: p.holdAmount,
    settlement_mode: p.mode,
    limit_multiple: p.limitMultiple,
    limit_amount: p.limitAmount,
    time_zone: p.timeZone,
    components: p.display.components.map((c) => ({
      type: c.type,
      price_e4: c.priceE4,
      vat_included: c.vatIncluded,
      text: c.text,
      conditions: c.conditions,
    })),
    summary: p.display.summary,
    tariff: p.tariff,
  };
}

/** The tariff stored with a charge, when it is there. */
export function shownTariff(
  shown: Record<string, unknown> | null,
): { tariff: Tariff; timeZone: string } | null {
  const t = shown?.tariff as Tariff | undefined;
  if (!t || typeof t !== "object" || !Array.isArray(t.elements)) return null;
  const tz = typeof shown?.time_zone === "string" ? shown.time_zone : "UTC";
  return { tariff: t, timeZone: tz };
}

/**
 * This server's estimate of a running session's cost, in minor units of the tariff's
 * currency (including VAT where the tariff gives it): its energy so far and the time
 * since it started, at the price the guest was shown. Null without a stored tariff, or
 * in another currency than the session's.
 */
export function estimateCost(
  shown: Record<string, unknown> | null,
  session: Pick<Session, "start_date_time" | "kwh" | "currency">,
  now: Date,
): number | null {
  const held = shownTariff(shown);
  if (!held || held.tariff.currency !== session.currency) return null;
  const start = new Date(session.start_date_time);
  if (Number.isNaN(start.getTime())) return null;
  // At least a minute: the estimate spreads the energy over the charging time.
  const minutes = Math.max(1, (now.getTime() - start.getTime()) / 60_000);
  const p = previewCost(held.tariff, {
    start,
    energyKwh: Math.max(0, session.kwh || 0),
    chargingMinutes: minutes,
    timeZone: held.timeZone,
  });
  return p.totalInclVatMinor ?? p.totalExclVatMinor;
}
