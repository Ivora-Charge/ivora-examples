import "server-only";
import { randomUUID } from "node:crypto";
import { brand } from "@/brand";
import { ourParty } from "@/lib/ocpi/identity";
import { isHubPeer } from "@/lib/ocpi/parties";
import type { Peer } from "@/lib/ocpi/store";
import type { Party } from "@/lib/ocpi/types";
import { newContractId } from "@/lib/tokens/contract-id";
import {
  pushTokenToPeer,
  type PushDeps,
  type PushOutcome,
} from "@/lib/tokens/push";
import type { DriverToken, TokenStore } from "@/lib/tokens/store";
import { guestRef } from "./ref";
import type { GuestStore, GuestTokenType } from "./store";

/**
 * The guest token (decision 4, Amendment 1 section 1, and the owner's Amendment 1a):
 *
 * - Each guest charge gets its own token: a random UID, `whitelist: NEVER`, valid only
 *   while its charge is open. Nothing in it comes from the guest.
 * - Its type is the peer's `guestTokenType`: AD_HOC_USER by default, APP_USER at a
 *   roaming hub that refuses AD_HOC_USER. The type used is recorded on the charge.
 * - It is sent inside START_SESSION. It is never queued for the push to every peer
 *   (the outbox skips guest tokens) and never listed by the Tokens Sender.
 * - **Push before start**, per peer (`guestTokenPush`; by default on for a roaming hub,
 *   which may answer an unknown token with 404 / OCPI 2004, and off for a direct CPO):
 *   the token is pushed to that peer only, with NEVER, and the start waits for the push
 *   to land; a push that fails ends the start (the start itself is a later build). When
 *   the charge ends, a pushed token is pushed again as no longer valid.
 * - Real-time authorization answers for it fail closed (authorize.ts): NOT_ALLOWED,
 *   except during its own open start with a held payment.
 */

/** How long a guest token may live at most: the 24-hour session limit and some slack. */
export const GUEST_TOKEN_TTL_MS = 26 * 60 * 60 * 1000;

/** What a peer needs of a guest token. */
export type GuestTokenPlan = { type: GuestTokenType; push: boolean };

export function guestTokenPlan(
  peer: Pick<Peer, "roles" | "guestTokenPush" | "guestTokenType">,
): GuestTokenPlan {
  return {
    type: peer.guestTokenType === "APP_USER" ? "APP_USER" : "AD_HOC_USER",
    push: peer.guestTokenPush ?? isHubPeer(peer),
  };
}

/** A guest token's UID: a version 4 UUID without its hyphens, upper case (32 characters). */
export function newGuestTokenUid(): string {
  return randomUUID().replace(/-/g, "").toUpperCase();
}

export type IssueDeps = {
  tokens: TokenStore;
  guests: GuestStore;
  now?: () => Date;
};

/**
 * Makes the one-time token of guest charge `commandId` (made by the guest's start) for
 * the peer it starts at, and records it and its type on the charge. A charge that has a
 * token already gets that one back: never two tokens for one charge.
 */
export async function issueGuestToken(
  input: { guestId: string; commandId: string; peer: Peer },
  deps: IssueDeps,
): Promise<DriverToken> {
  const charge = await deps.guests.getCharge(input.guestId, input.commandId);
  if (!charge) throw new Error("No such guest charge.");
  if (charge.tokenId) {
    const held = await deps.tokens.getTokenById(charge.tokenId);
    if (!held) throw new Error("The guest charge's token is missing.");
    return held;
  }
  const now = deps.now?.() ?? new Date();
  const plan = guestTokenPlan(input.peer);
  const party = ourParty();
  const contractId = newContractId(party);
  let token: DriverToken | null = null;
  for (let i = 0; i < 3 && !token; i++)
    token = await deps.tokens.insertToken({
      countryCode: party.countryCode,
      partyId: party.partyId,
      uid: newGuestTokenUid(),
      type: plan.type,
      contractId,
      driverRef: guestRef(input.guestId),
      visualNumber: null,
      groupId: contractId,
      issuer: brand.name,
      whitelist: "NEVER",
      language: null,
      expiresAt: new Date(now.getTime() + GUEST_TOKEN_TTL_MS).toISOString(),
      lastUpdated: now.toISOString(),
    });
  if (!token) throw new Error("Could not make a guest token.");
  const set = await deps.guests.setChargeToken(
    input.commandId,
    token.id,
    plan.type,
    now.toISOString(),
  );
  if (!set) {
    // Another request gave the charge its token first: use that one, and close ours.
    const winner = await deps.guests.getCharge(input.guestId, input.commandId);
    const held = winner?.tokenId
      ? await deps.tokens.getTokenById(winner.tokenId)
      : null;
    await deps.tokens.updateToken(
      token.id,
      { status: "expired", lastUpdated: now.toISOString() },
      token.revision,
    );
    if (!held) throw new Error("The guest charge's token is missing.");
    return held;
  }
  return token;
}

/**
 * Pushes a guest token to the one peer its start is at, when that peer needs it before
 * the start (guestTokenPlan), and waits for the answer: behind a hub that pushes per
 * party, to the start's CPO party only (`party`). `ok: true` with `pushed: false` when
 * the peer does not need it. The start sends START_SESSION only after `ok`.
 */
export async function pushGuestTokenBeforeStart(
  input: { commandId: string; token: DriverToken; peer: Peer; party: Party },
  deps: Omit<PushDeps, "tokens"> & { guests: GuestStore },
): Promise<{ ok: boolean; pushed: boolean; outcome?: PushOutcome }> {
  if (!guestTokenPlan(input.peer).push) return { ok: true, pushed: false };
  const outcome = await pushTokenToPeer(
    input.peer,
    input.token,
    { method: "PUT" },
    deps,
    input.party,
  );
  if (outcome.ok)
    await deps.guests.markTokenPushed(
      input.commandId,
      (deps.now?.() ?? new Date()).toISOString(),
    );
  return { ok: outcome.ok, pushed: outcome.ok, outcome };
}

/**
 * Ends a guest charge's token: expired from now on, and, when it was pushed to the
 * peer before the start, pushed there again as no longer valid (best effort: a CPO
 * that misses it still gets NOT_ALLOWED from real-time authorization).
 */
export async function endGuestToken(
  input: { commandId: string; peer: Peer | null; party?: Party },
  deps: IssueDeps &
    Omit<PushDeps, "tokens" | "peers"> &
    Pick<PushDeps, "peers">,
): Promise<DriverToken | null> {
  const charge = await deps.guests.getChargeById(input.commandId);
  if (!charge?.tokenId) return null;
  const now = deps.now?.() ?? new Date();
  for (let i = 0; i < 3; i++) {
    const held = await deps.tokens.getTokenById(charge.tokenId);
    if (!held) return null;
    if (held.status !== "active") return held;
    const last = new Date(
      Math.max(now.getTime(), Date.parse(held.lastUpdated) + 1000),
    ).toISOString();
    const ended = await deps.tokens.updateToken(
      held.id,
      { status: "expired", lastUpdated: last },
      held.revision,
    );
    if (!ended) continue;
    if (charge.tokenPushedAt && input.peer)
      await pushTokenToPeer(
        input.peer,
        ended,
        { method: "PATCH", fields: ["valid"] },
        deps,
        input.party,
      );
    return ended;
  }
  return null;
}
