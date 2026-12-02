import "server-only";
import type { CommandStore } from "@/lib/commands/store";
import { sameId } from "@/lib/ocpi/locations";
import type { LocationReferences } from "@/lib/ocpi/token-objects";
import { sameParty, type Party } from "@/lib/ocpi/types";
import type { PaymentStore } from "@/lib/payments/store";
import type { DriverToken } from "@/lib/tokens/store";
import { guestIdOf } from "./ref";
import type { GuestStore } from "./store";

/**
 * Real-time authorization for a guest token (README, "A gap to close first"; Amendment 1
 * section 1). **Fails closed**: a guest has no account standing to fall back on, so the
 * answer is NOT_ALLOWED unless every one of these holds:
 *
 * - the token is the token of a guest charge of the same guest;
 * - that charge's START_SESSION was sent to the peer and the CPO party asking, and is
 *   still open for a session: sent, accepted or succeeded, with no session linked yet,
 *   and sent within START_WINDOW_MS (the time a start waits for a session);
 * - its payment is held;
 * - when the CPO names a location (and EVSEs), it is the start's.
 *
 * Then it is ALLOWED with that start's own authorization_reference, so the session
 * links to the start and its hold. Remotely started charges are not normally asked
 * about at all (OCPI: a CPO does not ask for a START_SESSION's token); this answers a
 * CPO or hub that asks anyway. A token presented at a charger on its own (walk-up) has
 * no such start and gets NOT_ALLOWED. Any failure to read is NOT_ALLOWED too.
 */
export type GuestAuthDeps = {
  guests: GuestStore;
  commands: CommandStore;
  payments: PaymentStore;
};

export type GuestAuthAsk = {
  peerId: string;
  /** The CPO party asking (OCPI-from). */
  from: Party | undefined;
  location?: LocationReferences;
  now: Date;
};

/** How long after the start was sent a session may still begin under it. */
export const START_WINDOW_MS = 30 * 60_000;

const OPEN_FOR_SESSION = new Set(["sending", "accepted", "succeeded"]);

export type GuestAuthAnswer =
  | { allowed: true; authorizationReference: string }
  | { allowed: false };

const NO: GuestAuthAnswer = { allowed: false };

export async function guestAuthorization(
  token: DriverToken,
  ask: GuestAuthAsk,
  deps: GuestAuthDeps,
): Promise<GuestAuthAnswer> {
  const guestId = guestIdOf(token.driverRef);
  if (!guestId) return NO;
  const charge = await deps.guests.getChargeByToken(token.id);
  if (!charge || charge.guestId !== guestId || charge.tokenId !== token.id)
    return NO;
  const c = await deps.commands.get(charge.commandId);
  if (
    !c ||
    c.type !== "START_SESSION" ||
    c.driverRef !== token.driverRef ||
    c.peerId !== ask.peerId ||
    !OPEN_FOR_SESSION.has(c.status) ||
    c.sessionId !== null ||
    !c.authorizationReference ||
    !c.sentAt ||
    ask.now.getTime() - Date.parse(c.sentAt) > START_WINDOW_MS
  )
    return NO;
  if (
    !ask.from ||
    !sameParty(ask.from, { countryCode: c.toCountryCode, partyId: c.toPartyId })
  )
    return NO;
  if (ask.location) {
    if (!c.locationId || !sameId(ask.location.location_id, c.locationId))
      return NO;
    const evses = ask.location.evse_uids ?? [];
    if (
      evses.length > 0 &&
      (!c.evseUid || !evses.some((e) => sameId(e, c.evseUid!)))
    )
      return NO;
  }
  const p = await deps.payments.getByCommand(c.id);
  if (!p || p.status !== "held" || p.driverRef !== token.driverRef) return NO;
  return { allowed: true, authorizationReference: c.authorizationReference };
}
