import "server-only";
import { body } from "@/lib/accounts/api";
import { paymentDeps } from "@/lib/payments/registry";
import { clientAddress, rateLimit } from "@/lib/server/rate-limit";
import {
  changeRefused,
  countWrongSecret,
  guestFailed,
  guestJson,
  guestOf,
  guestRoutesOn,
  notFound,
  withGuest,
} from "./api";
import { guestRef } from "./ref";
import { withCharge } from "./access";
import { chargeReference } from "./after";
import { guestStore } from "./registry";
import {
  clientHash,
  guestCookie,
  hashGuestSecret,
  newGuestSecret,
} from "./secret";
import {
  cancelCardStep,
  confirmFromReturn,
  demoCardStep,
  guestChargeView,
  guestDeps,
  quoteGuestCharge,
  refreshDemoCardStep,
  startGuestCharge,
  type DemoAction,
  type GuestStartDeps,
} from "./start";
import type { Guest, GuestCharge, GuestStore } from "./store";

/**
 * The guest endpoints of the guest and its start (those after the start are in
 * after-routes.ts):
 *
 *   POST /api/v1/guest                 -> 201 a new guest (200: the one this device has)
 *   GET  /api/v1/guest                 -> the guest of this device, or 401
 *   GET  /api/v1/guest/quote           -> the price, hold and terms before the card
 *   GET  /api/v1/guest/charges         -> this guest's charges, newest first
 *   POST /api/v1/guest/charges         -> the first step of a start: the card step
 *   GET  /api/v1/guest/charges/{id}    -> one of them; any other charge is a 404
 *   POST /api/v1/guest/charges/{id}/card-step/confirm  -> after the return from Stripe
 *   POST /api/v1/guest/charges/{id}/card-step/cancel   -> ends the card step
 *   POST /api/v1/guest/charges/{id}/card-step/demo     -> demo mode's card step
 *
 * All answer 404 while GUEST_CHARGING is off, and every guest charge route also while
 * no settlement mode is saved.
 */

/** New guests allowed in an hour: per client, and in total. */
export const NEW_GUESTS_PER_CLIENT = 10;
export const NEW_GUESTS_TOTAL = 200;
const HOUR = 60 * 60_000;

/** Charges listed for a guest. */
export const GUEST_CHARGES_LIMIT = 20;

const guestView = (g: Guest) => ({ id: g.id, createdAt: g.createdAt });

const chargeView = (c: GuestCharge) => ({
  id: c.commandId,
  createdAt: c.createdAt,
  hasEmail: c.email !== null,
});

export type GuestRouteDeps = {
  store?: GuestStore;
  now?: () => Date;
  /** The start's deps; default the registries' (with `store` as the guest store). */
  start?: GuestStartDeps;
};

/**
 * The start's deps. `actor`: the audit log's actor for what the guest does itself,
 * `guest:<id>` (README "Same strictness as accounts").
 */
export const startDeps = (
  deps: GuestRouteDeps,
  actor = "guest",
): GuestStartDeps => {
  const d =
    deps.start ??
    guestDeps({
      ...paymentDeps(actor),
      ...(deps.store ? { guests: deps.store } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
  return { ...d, actor };
};

/** GET /api/v1/guest */
export function getGuestRoute(request: Request, deps: GuestRouteDeps = {}) {
  return withGuest(
    request,
    async ({ guest }) => guestJson(request, guestView(guest)),
    { store: deps.store },
  );
}

/**
 * POST /api/v1/guest. A browser (it sends an Origin) gets its secret only in an
 * HttpOnly cookie, never in the body; a phone (no Origin) gets it in the body, once,
 * to keep in the keychain or keystore. A device that already has a guest gets that one.
 */
export async function createGuestRoute(
  request: Request,
  deps: GuestRouteDeps = {},
) {
  if (!guestRoutesOn()) return notFound(request);
  const store = deps.store ?? guestStore();
  const now = deps.now?.() ?? new Date();
  try {
    const held = await guestOf(request, store, now);
    if (held && held !== "wrong") {
      const refused = changeRefused(request, held.source);
      if (refused) return refused;
      return guestJson(request, guestView(held.guest));
    }
    if (held === "wrong") {
      // An old or wrong secret: counted, then a new guest as for a device with none.
      const wait = countWrongSecret(request);
      if (wait !== null)
        return guestJson(request, { error: "Too many tries." }, 429, {
          "Retry-After": String(wait),
        });
    }
    const refused = changeRefused(request, null);
    if (refused) return refused;

    const address = clientAddress(request.headers);
    const client = address ? clientHash(address) : null;
    const counts = await store.countNewGuests(
      new Date(now.getTime() - HOUR).toISOString(),
      client,
      NEW_GUESTS_TOTAL,
    );
    if (
      counts.total >= NEW_GUESTS_TOTAL ||
      (client !== null && counts.client >= NEW_GUESTS_PER_CLIENT)
    )
      return guestJson(
        request,
        { error: "Too many new guests right now. Try again later." },
        429,
        { "Retry-After": "600" },
      );

    const secret = newGuestSecret();
    const guest = await store.createGuest({
      secretHash: hashGuestSecret(secret),
      clientHash: client,
      now: now.toISOString(),
    });
    const browser = request.headers.get("origin") !== null;
    return browser
      ? guestJson(request, guestView(guest), 201, {
          "Set-Cookie": guestCookie(secret),
        })
      : guestJson(request, { ...guestView(guest), secret }, 201);
  } catch (e) {
    return guestFailed(request, "create", e);
  }
}

/** GET /api/v1/guest/charges */
export function listGuestChargesRoute(
  request: Request,
  deps: GuestRouteDeps = {},
) {
  const store = deps.store ?? guestStore();
  return withGuest(
    request,
    async ({ guest }) =>
      guestJson(request, {
        charges: (await store.listCharges(guest.id, GUEST_CHARGES_LIMIT)).map(
          chargeView,
        ),
      }),
    { store },
  );
}

/**
 * GET /api/v1/guest/charges/{id}: the guest's own charge, or the one charge of a link;
 * else 404. A link holder is not told about the email.
 */
export function getGuestChargeRoute(
  request: Request,
  id: string,
  deps: GuestRouteDeps = {},
) {
  const store = deps.store ?? guestStore();
  return withCharge(
    request,
    id,
    {
      link: true,
      deps: (actor) => startDeps({ ...deps, store }, actor),
    },
    async ({ charge, via, deps: d }) => {
      if (via === "device") await refreshDemoCardStep(charge, d);
      const fresh = (await d.guests.getChargeById(charge.commandId)) ?? charge;
      const { hasEmail, ...view } = await guestChargeView(fresh, d);
      return guestJson(request, {
        ...view,
        reference: chargeReference(fresh.commandId),
        ...(via === "device" ? { hasEmail } : {}),
      });
    },
  );
}

/** Quotes read per client and in total, per minute. */
export const QUOTES_PER_CLIENT = 60;
export const QUOTES_TOTAL = 1_000;
const quoteHolder = globalThis as unknown as {
  __emspGuestQuotes?: {
    client: ReturnType<typeof rateLimit>;
    total: ReturnType<typeof rateLimit>;
  };
};
const quoteLimits = () =>
  (quoteHolder.__emspGuestQuotes ??= {
    client: rateLimit({ limit: QUOTES_PER_CLIENT, windowMs: 60_000 }),
    total: rateLimit({ limit: QUOTES_TOTAL, windowMs: 60_000 }),
  });

export function resetGuestQuoteLimitsForTests() {
  quoteLimits().client.reset();
  quoteLimits().total.reset();
}

/**
 * GET /api/v1/guest/quote?locationId&evseUid&connectorId: what the guest is shown
 * before the card. Needs no guest. At most 60 a minute per client, 1,000 in total.
 */
export async function quoteRoute(request: Request, deps: GuestRouteDeps = {}) {
  if (!guestRoutesOn()) return notFound(request);
  try {
    const address = clientAddress(request.headers);
    const limits = quoteLimits();
    const wait =
      (address ? limits.client.check(address) : null) ??
      limits.total.check("all");
    if (wait !== null)
      return guestJson(request, { error: "Too many requests." }, 429, {
        "Retry-After": String(wait),
      });
    const q = new URL(request.url).searchParams;
    const r = await quoteGuestCharge(
      {
        locationId: q.get("locationId") ?? "",
        evseUid: q.get("evseUid") ?? "",
        connectorId: q.get("connectorId") ?? "",
      },
      startDeps(deps),
    );
    return r.ok
      ? guestJson(request, r.quote)
      : guestJson(request, { error: r.message, code: r.code }, r.status);
  } catch (e) {
    return guestFailed(request, "quote", e);
  }
}

/**
 * POST /api/v1/guest/charges { requestId, locationId, evseUid, connectorId, email?,
 * mode, limitMultiple, agreement? }: the first step of a start (`agreement`, in Charge
 * the rest: `{ version, agreed: true }`, the box the guest ticked). A browser (it sends an Origin) gets
 * Stripe's hosted Checkout page; a phone gets the PaymentSheet's client secret; demo
 * mode a labelled demo card step. 201 when made, 200 for a replay of the same request
 * ID, 409 `busy` with the guest's open charge.
 */
export function startChargeRoute(request: Request, deps: GuestRouteDeps = {}) {
  const store = deps.store ?? guestStore();
  return withGuest(
    request,
    async ({ guest }) => {
      const input = await body(request);
      if (!input)
        return guestJson(request, { error: "Send a JSON object." }, 400);
      const address = clientAddress(request.headers);
      const r = await startGuestCharge(
        {
          guestId: guest.id,
          requestId: String(input.requestId ?? ""),
          locationId: String(input.locationId ?? ""),
          evseUid: String(input.evseUid ?? ""),
          connectorId: String(input.connectorId ?? ""),
          email: input.email,
          shown: { mode: input.mode, limitMultiple: input.limitMultiple },
          agreement: input.agreement,
          kind: request.headers.get("origin") !== null ? "checkout" : "sheet",
          clientHash: address ? clientHash(address) : null,
        },
        startDeps({ ...deps, store }, guestRef(guest.id)),
      );
      if (!r.ok)
        return guestJson(request, { error: r.message, code: r.code }, r.status);
      return guestJson(
        request,
        { state: r.state, charge: r.charge, cardStep: r.cardStep },
        r.state === "created" ? 201 : r.state === "busy" ? 409 : 200,
      );
    },
    { change: true, store },
  );
}

type Action = "confirm" | "cancel" | "demo";

/** POST /api/v1/guest/charges/{id}/card-step/{confirm,cancel,demo}. */
export function cardStepRoute(
  request: Request,
  id: string,
  action: Action,
  deps: GuestRouteDeps = {},
) {
  const store = deps.store ?? guestStore();
  return withGuest(
    request,
    async ({ guest }) => {
      const d = startDeps({ ...deps, store }, guestRef(guest.id));
      let r;
      if (action === "confirm") r = await confirmFromReturn(guest.id, id, d);
      else if (action === "cancel") r = await cancelCardStep(guest.id, id, d);
      else {
        const input = await body(request);
        const what = input?.action;
        if (
          typeof what !== "string" ||
          !["approve", "decline", "bank", "leave"].includes(what)
        )
          return guestJson(
            request,
            { error: "Choose approve, decline, bank or leave." },
            400,
          );
        r = await demoCardStep(guest.id, id, what as DemoAction, d);
      }
      if (!r.ok)
        return guestJson(request, { error: r.message, code: r.code }, r.status);
      const { ok: _ok, ...rest } = r;
      void _ok;
      return guestJson(request, rest);
    },
    { change: true, store },
  );
}
