import { createI18n } from "../i18n/core";
import en from "../i18n/en.json";
import { ApiError, DEMO_STATUS } from "./api";
import type { CommandView, Receipt, StopCode } from "./charging";
import { DEMO_HOLD, type DemoCharging } from "./demo-charge";
import type {
  DemoCardAction,
  GuestCharges,
  GuestChargeView,
  GuestLink,
  GuestQuote,
  GuestReceipt,
  GuestSession,
  GuestShortfall,
  GuestStarted,
  SettlementMode,
} from "./guest";
import type { GuestStartInput } from "./guest-api";
import type { LocationDetail } from "./types";

/**
 * The offline demo's guest charging: the whole flow on the device, in the same shapes
 * as the server's guest API, with a labelled demo card step (Approve, Decline, Bank
 * check, Leave) in place of Stripe's page. Nothing is sent anywhere and no card is
 * charged. The charge itself is the offline demo's own (demo-charge.ts): approving
 * the card step starts it.
 *
 * Like the server, a card page lasts ten minutes, three declines close it, and one
 * guest has one open charge at a time.
 *
 * The settlement mode is Stop at the hold everywhere but at one sample place
 * (DEMO_REST_LOCATION), which shows Charge the rest: the agreement's box before the
 * card step, a session that may cost more than the hold, and a receipt with two
 * charges. Its session is stopped when the cost reaches the session limit.
 */
export const DEMO_CARD_PAGE_MS = 10 * 60_000;
export const DEMO_DECLINES = 3;
/** "Held, starting" is shown for this long before the charger "accepts". */
export const DEMO_STARTING_MS = 1500;
const DEMO_LIMIT_MULTIPLE = 3;
const DEMO_LIMIT = DEMO_HOLD * DEMO_LIMIT_MULTIPLE;
/** "Ring Road Services East" of the sample data: the place that shows Charge the rest. */
export const DEMO_REST_LOCATION =
  "WyJkZW1vLW1vY2stY3BvIiwiWloiLCJNQ0siLCJMT0MxMSJd";
export const DEMO_AGREEMENT_VERSION = "demo-1";
const DEMO_REST_DAYS = 7;

/** The mode a sample place shows. */
export const demoModeOf = (locationId: string): SettlementMode =>
  locationId === DEMO_REST_LOCATION ? "charge_rest" : "stop_at_hold";
const DEMO_LINK_TOKEN = "demo-link-token-0000000000000000000";
const REPORTS_PER_CHARGE = 3;

type G = {
  id: string;
  input: GuestStartInput;
  createdAt: number;
  declines: number;
  endReason: string | null;
  demoId: string | null;
  approvedAt: number | null;
  email: string | null;
  linkOff: boolean;
  linkVersion: number;
  reports: number;
  /** Charge the rest: this demo stopped the session at its limit. */
  limitStop: boolean;
};

/**
 * The demo's own lines are English, as a server's are (its wording and its agreement
 * are not translated): the app shows them as they come.
 */
const i18n = createI18n("en", en);
const { t } = i18n;

const iso = (ms: number) => new Date(ms).toISOString();

/** The short reference of a charge, shaped like the server's (`3F9A-2C71`). */
export function demoReference(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const v = h.toString(16).toUpperCase().padStart(8, "0");
  return `${v.slice(0, 4)}-${v.slice(4)}`;
}

export function createDemoGuest(
  locations: LocationDetail[],
  demo: DemoCharging,
  now: () => number = Date.now,
) {
  const charges: G[] = [];
  let seq = 0;

  const locationOf = (id: string) => {
    const l = locations.find((x) => x.id === id);
    if (!l) throw new ApiError("not_found", "Unknown location.");
    return l;
  };
  const get = (id: string) => {
    const g = charges.find((x) => x.id === id);
    if (!g) throw new ApiError("not_found", "No such charge.");
    return g;
  };
  const end = (g: G, reason: string) => {
    if (!g.endReason && g.demoId === null) g.endReason = reason;
  };
  /** A card page past its time ends, as the server's sweep ends it. */
  const age = (g: G) => {
    if (g.demoId === null && now() >= g.createdAt + DEMO_CARD_PAGE_MS)
      end(g, "card_step_expired");
  };

  const placeOf = (l: LocationDetail) => ({
    id: l.id,
    name: l.name,
    address: l.address,
    city: l.city,
  });

  const command = (g: G): CommandView | null =>
    g.demoId ? demo.charge(g.demoId).command : null;

  const rest = (g: G) => demoModeOf(g.input.locationId) === "charge_rest";

  /** Charge the rest: a session whose cost has reached the limit is stopped. */
  const atLimit = (g: G) => {
    if (!g.demoId || !rest(g)) return;
    const s = demo.session(g.demoId).session;
    if (s?.open && (s.cost?.amount ?? 0) >= DEMO_LIMIT) {
      demo.stop(g.demoId);
      g.limitStop = true;
    }
  };

  /**
   * The mode's part of a payment: both charges, their totals and a shortfall. In
   * Charge the rest the bill above the hold is "charged" once more at once, up to the
   * limit; anything above the limit is charged to nobody (`above_limit`).
   */
  function money(
    g: G,
    p: { capturedAmount: number; authorizedAmount: number },
    currency: string,
    cost: number | null,
  ): {
    totalCharged: number;
    totalRefunded: number;
    charges: GuestCharges;
    shortfall: GuestShortfall | null;
    stopCode: StopCode | undefined;
  } {
    const hold = {
      held: p.authorizedAmount,
      charged: p.capturedAmount,
      refunded: 0,
    };
    if (!rest(g) || cost === null || cost <= DEMO_HOLD)
      return {
        totalCharged: p.capturedAmount,
        totalRefunded: 0,
        charges: { hold, rest: null },
        shortfall: null,
        stopCode: undefined,
      };
    const amount = Math.min(cost, DEMO_LIMIT) - DEMO_HOLD;
    const unpaid = cost - DEMO_LIMIT;
    return {
      totalCharged: p.capturedAmount + amount,
      totalRefunded: 0,
      charges: {
        hold,
        rest: { amount, status: "succeeded", charged: amount, refunded: 0 },
      },
      shortfall:
        unpaid > 0
          ? {
              amount: unpaid,
              reason: "above_limit",
              text: t("guest.demoRest.aboveLimit", {
                amount: i18n.minor(unpaid, currency),
              }),
            }
          : null,
      stopCode: g.limitStop ? "session_limit_reached" : undefined,
    };
  }

  function view(g: G): GuestChargeView {
    age(g);
    atLimit(g);
    const started = g.demoId !== null;
    const starting =
      started &&
      g.approvedAt !== null &&
      now() - g.approvedAt < DEMO_STARTING_MS;
    const l = locationOf(g.input.locationId);
    const currency =
      l.evses
        .find((e) => e.uid === g.input.evseUid)
        ?.connectors.find((x) => x.id === g.input.connectorId)?.price
        ?.currency ?? "EUR";
    const pay = started ? demo.charge(g.demoId!).payment : null;
    return {
      id: g.id,
      createdAt: iso(g.createdAt),
      state: g.endReason
        ? "ended"
        : !started
          ? "card_step"
          : starting
            ? "starting"
            : "started",
      cardStepEndsAt: iso(g.createdAt + DEMO_CARD_PAGE_MS),
      declines: g.declines,
      endReason: g.endReason,
      hasEmail: g.email !== null,
      reference: demoReference(g.id),
      command: starting
        ? { ...command(g)!, status: "sending", pending: true }
        : command(g),
      payment: {
        status: pay ? pay.status : g.endReason ? "failed" : "pending",
        holdAmount: DEMO_HOLD,
        currency,
        settlementMode: demoModeOf(g.input.locationId),
        limitAmount: DEMO_LIMIT,
      },
    };
  }

  const open = () =>
    charges.find((g) => {
      age(g);
      if (g.endReason) return false;
      if (g.demoId === null) return true;
      return demo.session(g.demoId).session?.open !== false;
    });

  function linkOf(g: G): GuestLink {
    const held = g.demoId !== null;
    const origin = globalThis.location?.origin ?? "https://drive.example.com";
    return {
      link: !held
        ? { state: "no_hold", url: null, expiresAt: null }
        : g.linkOff
          ? { state: "off", url: null, expiresAt: null }
          : {
              state: "on",
              url: `${origin}/c/${g.id}#${DEMO_LINK_TOKEN}${g.linkVersion}`,
              expiresAt: iso(now() + 30 * 86_400_000),
            },
      hasEmail: g.email !== null,
      demo: true,
    };
  }

  const ready = <T>(fn: () => T): Promise<T> => {
    try {
      return Promise.resolve(fn());
    } catch (e) {
      return Promise.reject(e);
    }
  };

  /** The mode's part of a quote: in Charge the rest, its lines and the agreement. */
  function terms(
    locationId: string,
    currency: string,
  ): Pick<GuestQuote, "mode" | "wording" | "agreement"> {
    if (demoModeOf(locationId) !== "charge_rest")
      return {
        mode: "stop_at_hold",
        wording: { hold: "", ceiling: "", stop: "" },
        agreement: null,
      };
    const amount = i18n.minor(DEMO_HOLD, currency);
    const limit = i18n.minor(DEMO_LIMIT, currency);
    const days = i18n.number(DEMO_REST_DAYS);
    const bill = t("guest.demoRest.bill", { amount });
    return {
      mode: "charge_rest",
      wording: {
        hold: "",
        ceiling: bill,
        stop: "",
        bill,
        later: t("guest.demoRest.later", { amount, limit }),
        card: t("guest.demoRest.card", { days }),
      },
      agreement: {
        version: DEMO_AGREEMENT_VERSION,
        text: t("guest.demoRest.agreement", {
          network: DEMO_STATUS.name,
          amount,
          max: i18n.minor(DEMO_LIMIT - DEMO_HOLD, currency),
          days,
        }),
        maxRest: DEMO_LIMIT - DEMO_HOLD,
        days: DEMO_REST_DAYS,
        termsUrl: null,
      },
    };
  }

  return {
    ensure: () => Promise.resolve(),

    quote: (locationId: string, evseUid: string, connectorId: string) =>
      ready((): GuestQuote => {
        const l = locationOf(locationId);
        const evse = l.evses.find((e) => e.uid === evseUid);
        const connector = evse?.connectors.find((x) => x.id === connectorId);
        if (!evse || !connector)
          throw new ApiError(
            "invalid",
            "Choose the charger and its connector.",
          );
        if (!connector.price)
          throw new ApiError(
            "http_409",
            "No published price.",
            undefined,
            "no_price",
          );
        return {
          locationId,
          evseUid,
          connectorId,
          tariffId: "demo",
          currency: connector.price.currency,
          summary: "",
          minPrice: null,
          maxPrice: null,
          pricedAt: iso(now()),
          holdAmount: DEMO_HOLD,
          limitMultiple: DEMO_LIMIT_MULTIPLE,
          limitAmount: DEMO_LIMIT,
          cardPageMinutes: DEMO_CARD_PAGE_MS / 60_000,
          ...terms(locationId, connector.price.currency),
        };
      }),

    start: (input: GuestStartInput) =>
      ready((): GuestStarted => {
        const again = charges.find(
          (g) => g.input.requestId === input.requestId,
        );
        if (again) {
          const v = view(again);
          return {
            state: "replayed",
            charge: v,
            cardStep: v.state === "card_step" ? { kind: "demo" } : null,
          };
        }
        const busy = open();
        if (busy) return { state: "busy", charge: view(busy), cardStep: null };
        locationOf(input.locationId);
        // As the server: the mode the guest was shown must be the one in force, and
        // Charge the rest starts only with the agreement that was shown, ticked.
        const mode = demoModeOf(input.locationId);
        if (input.mode !== mode)
          throw new ApiError(
            "http_409",
            "The terms changed.",
            undefined,
            "settings_changed",
          );
        if (mode === "charge_rest") {
          if (input.agreement?.agreed !== true)
            throw new ApiError(
              "invalid",
              "Agree to the later charge first.",
              undefined,
              "agreement_required",
            );
          if (input.agreement.version !== DEMO_AGREEMENT_VERSION)
            throw new ApiError(
              "http_409",
              "The terms changed.",
              undefined,
              "settings_changed",
            );
        }
        const g: G = {
          id: `demo-guest-${now().toString(36)}-${++seq}`,
          input,
          createdAt: now(),
          declines: 0,
          endReason: null,
          demoId: null,
          approvedAt: null,
          email: input.email ?? null,
          linkOff: false,
          linkVersion: 1,
          reports: 0,
          limitStop: false,
        };
        charges.unshift(g);
        return {
          state: "created",
          charge: view(g),
          cardStep: { kind: "demo" },
        };
      }),

    charge: (id: string) => ready(() => view(get(id))),

    list: () =>
      ready(() => ({
        charges: charges.map((g) => ({
          id: g.id,
          createdAt: iso(g.createdAt),
          hasEmail: g.email !== null,
        })),
      })),

    confirm: (id: string) => ready(() => ({ charge: view(get(id)) })),

    cancel: (id: string) =>
      ready(() => {
        const g = get(id);
        end(g, "card_step_cancelled");
        return { charge: view(g) };
      }),

    card: (id: string, action: DemoCardAction) =>
      ready(() => {
        const g = get(id);
        age(g);
        if (g.demoId === null && !g.endReason) {
          if (action === "approve") {
            const res = demo.start({
              requestId: g.input.requestId,
              locationId: g.input.locationId,
              evseUid: g.input.evseUid,
              connectorId: g.input.connectorId,
            });
            g.demoId = res.command.id;
            g.approvedAt = now();
          } else if (action === "decline") {
            g.declines += 1;
            if (g.declines >= DEMO_DECLINES) end(g, "card_declined");
          }
        }
        return {
          charge: view(g),
          ...(action === "bank" ? { bank: true } : {}),
        };
      }),

    session: (id: string) =>
      ready((): GuestSession => {
        const g = get(id);
        const v = view(g);
        const s = g.demoId ? demo.session(g.demoId) : null;
        const running = v.state === "started" && s;
        const p = s?.payment ?? null;
        const m = p && money(g, p, p.currency, p.sessionCost);
        return {
          charge: v,
          via: "device",
          session: running ? s.session : null,
          live: running ? s.live : {},
          cost:
            running && s.session?.cost
              ? {
                  amount: s.session.cost.amount,
                  currency: s.session.currency,
                  reported: true,
                }
              : null,
          payment: p && {
            status: p.status,
            currency: p.currency,
            holdAmount: p.holdAmount,
            authorizedAmount: p.authorizedAmount,
            capturedAmount: p.capturedAmount,
            refundedAmount: p.refundedAmount,
            totalCharged: m!.totalCharged,
            totalRefunded: m!.totalRefunded,
            charges: m!.charges,
            shortfall: m!.shortfall,
            sessionCost: p.sessionCost,
            settlementMode: demoModeOf(g.input.locationId),
            limitAmount: DEMO_LIMIT,
            stopCode: m!.stopCode ?? p.stopCode,
            underReview: p.underReview,
            demo: true,
          },
          stop: {
            allowed: !!running && s.session?.open === true,
            requested: m?.stopCode ?? p?.stopCode ?? null,
          },
          receipt: !!running && s.session?.open === false,
          place: placeOf(locationOf(g.input.locationId)),
          demo: true,
        };
      }),

    stop: (id: string) =>
      ready(() => {
        const g = get(id);
        if (!g.demoId) throw new ApiError("not_found", "No session to stop.");
        return demo.stop(g.demoId);
      }),

    receipt: (id: string) =>
      ready((): GuestReceipt => {
        const g = get(id);
        if (!g.demoId)
          throw new ApiError("http_409", "Not ready.", undefined, "not_ready");
        let r: Receipt;
        try {
          r = demo.receipt(g.demoId);
        } catch {
          throw new ApiError("http_409", "Not ready.", undefined, "not_ready");
        }
        const m = money(
          g,
          { capturedAmount: r.charged, authorizedAmount: r.held },
          r.currency,
          r.sessionCost.amount,
        );
        return {
          ...r,
          // In Charge the rest only the part above the limit is charged to nobody.
          ...(rest(g)
            ? {
                shortfall: m.shortfall?.amount ?? null,
                shortfallReason: m.shortfall?.reason ?? null,
                shortfallText: m.shortfall?.text ?? null,
                stopCode: m.stopCode ?? r.stopCode,
              }
            : {}),
          reference: demoReference(g.id),
          settlementMode: demoModeOf(g.input.locationId),
          limitAmount: DEMO_LIMIT,
          charges: m.charges,
          totalCharged: m.totalCharged,
          totalRefunded: m.totalRefunded,
        };
      }),

    email: (id: string, email: string) =>
      ready(() => {
        get(id).email = email;
        return { saved: true, sent: false, demo: true };
      }),

    link: (id: string) => ready(() => linkOf(get(id))),

    changeLink: (id: string, action: "replace" | "off") =>
      ready(() => {
        const g = get(id);
        if (action === "off") g.linkOff = true;
        else {
          g.linkOff = false;
          g.linkVersion += 1;
        }
        return linkOf(g);
      }),

    report: (id: string, _report: unknown) =>
      ready(() => {
        const g = get(id);
        if (g.reports >= REPORTS_PER_CHARGE)
          throw new ApiError("rate_limited", "Three reports a charge.");
        g.reports += 1;
        return { id: `report-${g.id}-${g.reports}` };
      }),
  };
}

export type DemoGuest = ReturnType<typeof createDemoGuest>;
