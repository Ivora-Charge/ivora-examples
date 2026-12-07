import { ApiError } from "./api";
import type { CommandView, Receipt } from "./charging";
import { DEMO_HOLD, type DemoCharging } from "./demo-charge";
import type {
  DemoCardAction,
  GuestChargeView,
  GuestLink,
  GuestQuote,
  GuestReceipt,
  GuestSession,
  GuestStarted,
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
 */
export const DEMO_CARD_PAGE_MS = 10 * 60_000;
export const DEMO_DECLINES = 3;
/** "Held, starting" is shown for this long before the charger "accepts". */
export const DEMO_STARTING_MS = 1500;
const DEMO_LIMIT_MULTIPLE = 3;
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
};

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

  function view(g: G): GuestChargeView {
    age(g);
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
        settlementMode: "stop_at_hold",
        limitAmount: DEMO_HOLD * DEMO_LIMIT_MULTIPLE,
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
          mode: "stop_at_hold",
          limitMultiple: DEMO_LIMIT_MULTIPLE,
          limitAmount: DEMO_HOLD * DEMO_LIMIT_MULTIPLE,
          wording: { hold: "", ceiling: "", stop: "" },
          cardPageMinutes: DEMO_CARD_PAGE_MS / 60_000,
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
            sessionCost: p.sessionCost,
            settlementMode: "stop_at_hold",
            limitAmount: DEMO_HOLD * DEMO_LIMIT_MULTIPLE,
            stopCode: p.stopCode,
            underReview: p.underReview,
            demo: true,
          },
          stop: {
            allowed: !!running && s.session?.open === true,
            requested: p?.stopCode ?? null,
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
        return {
          ...r,
          reference: demoReference(g.id),
          settlementMode: "stop_at_hold",
          limitAmount: DEMO_HOLD * DEMO_LIMIT_MULTIPLE,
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
