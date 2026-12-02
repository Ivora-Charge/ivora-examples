import "server-only";
import { clientAddress } from "@/lib/server/rate-limit";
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
import { isUuid } from "./ref";
import { guestStore } from "./registry";
import {
  clientHash,
  guestCookie,
  hashGuestSecret,
  newGuestSecret,
} from "./secret";
import type { Guest, GuestCharge, GuestStore } from "./store";

/**
 * The guest principal's endpoints (this build; starting and paying come later):
 *
 *   POST /api/v1/guest                 -> 201 a new guest (200: the one this device has)
 *   GET  /api/v1/guest                 -> the guest of this device, or 401
 *   GET  /api/v1/guest/charges         -> this guest's charges, newest first
 *   GET  /api/v1/guest/charges/{id}    -> one of them; any other charge is a 404
 *
 * All answer 404 while GUEST_CHARGING is off.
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

export type GuestRouteDeps = { store?: GuestStore; now?: () => Date };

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

/** GET /api/v1/guest/charges/{id}: the guest's own charge, else 404. */
export function getGuestChargeRoute(
  request: Request,
  id: string,
  deps: GuestRouteDeps = {},
) {
  const store = deps.store ?? guestStore();
  return withGuest(
    request,
    async ({ guest }) => {
      const c = isUuid(id) ? await store.getCharge(guest.id, id) : null;
      return c
        ? guestJson(request, chargeView(c))
        : guestJson(request, { error: "Not found." }, 404);
    },
    { store },
  );
}
