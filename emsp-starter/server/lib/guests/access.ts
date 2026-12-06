import "server-only";
import {
  changeRefused,
  countWrongSecret,
  guestFailed,
  guestJson,
  guestRoutesOn,
  notFound,
  withGuest,
} from "./api";
import { holdPlaced, linkTiming } from "./charge-link";
import type { GuestStartDeps } from "./deps";
import { linkLive, linkTokenOf, linkTokenValid } from "./link";
import { guestRef, isUuid } from "./ref";
import type { GuestCharge } from "./store";

/**
 * Who may read or change one guest charge (README, "Who may do what"):
 *
 * - the guest, on its device (its secret), for its own charges;
 * - where the route says so, the holder of that charge's link
 *   (`Authorization: Guest-Link <token>`): view, stop and receipt of that one charge,
 *   and nothing else (decision 9).
 *
 * Anything else is a 404: another guest's charge, a token of another charge, of an older
 * link version or of a charge whose link is off. A right link past its time answers 410
 * `link_expired`. Wrong link tokens are counted like wrong secrets, failures only.
 */
export type ChargeCaller = {
  charge: GuestCharge;
  via: "device" | "link";
  /** The audit log's actor: `guest:<id>` or `guest-link:<charge>`. */
  actor: string;
  deps: GuestStartDeps;
};

const noSuchCharge = (request: Request) =>
  guestJson(request, { error: "Not found." }, 404);

export async function withCharge(
  request: Request,
  id: string,
  opts: {
    /** A link holder may use this route. */
    link: boolean;
    /** The request changes something, so the origin rule applies. */
    change?: boolean;
    /** The deps for an actor. */
    deps: (actor: string) => GuestStartDeps;
  },
  fn: (caller: ChargeCaller) => Promise<Response>,
): Promise<Response> {
  if (!guestRoutesOn()) return notFound(request);
  const token = linkTokenOf(request);
  if (!opts.link || token === undefined) {
    const store = opts.deps("guest").guests;
    return withGuest(
      request,
      async ({ guest }) => {
        const charge = isUuid(id) ? await store.getCharge(guest.id, id) : null;
        if (!charge) return noSuchCharge(request);
        const actor = guestRef(guest.id);
        return fn({ charge, via: "device", actor, deps: opts.deps(actor) });
      },
      { change: opts.change, store },
    );
  }
  try {
    const actor = isUuid(id) ? `guest-link:${id.toLowerCase()}` : "guest-link";
    const deps = opts.deps(actor);
    const charge = isUuid(id) ? await deps.guests.getChargeById(id) : null;
    if (
      !charge ||
      token === null ||
      !linkTokenValid(charge.commandId, charge.linkVersion, token)
    ) {
      const wait = countWrongSecret(request);
      return wait === null
        ? noSuchCharge(request)
        : guestJson(request, { error: "Too many tries." }, 429, {
            "Retry-After": String(wait),
          });
    }
    const p = await deps.payments.getByCommand(charge.commandId);
    if (charge.linkOff || !holdPlaced(p)) return noSuchCharge(request);
    if (!linkLive(linkTiming(charge, p), deps.now?.() ?? new Date()))
      return guestJson(
        request,
        { error: "This link has expired.", code: "link_expired" },
        410,
      );
    if (opts.change) {
      // The token is sent by the page itself, never by the browser on its own.
      const refused = changeRefused(request, "header");
      if (refused) return refused;
    }
    return await fn({ charge, via: "link", actor, deps });
  } catch (e) {
    return guestFailed(request, "link request", e);
  }
}
