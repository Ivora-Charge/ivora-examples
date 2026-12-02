import "server-only";
import { randomUUID } from "node:crypto";
import { brand } from "@/brand";
import type { CommandStore } from "@/lib/commands/store";
import { ourParty } from "@/lib/ocpi/identity";
import { isHubPeer, trustedParties } from "@/lib/ocpi/parties";
import type { Peer } from "@/lib/ocpi/store";
import { sameParty, type Party } from "@/lib/ocpi/types";
import { isDemo } from "@/lib/server/demo";
import { newContractId } from "@/lib/tokens/contract-id";
import {
  pushGuestToken,
  tokenValid,
  type GuestPushRoute,
  type GuestPushTargets,
  type PushDeps,
  type PushOutcome,
} from "@/lib/tokens/push";
import type { DriverToken, TokenStore } from "@/lib/tokens/store";
import { guestRef } from "./ref";
import type {
  GuestCharge,
  GuestStore,
  GuestTokenType,
  NewGuestCharge,
} from "./store";

/**
 * The guest token (decision 4, Amendment 1 section 1, and Amendment 1a):
 *
 * - Each guest charge gets its own token, made with the charge: a random UID, contract
 *   ID and group ID, `whitelist: NEVER`, valid only while its charge is open. Nothing in
 *   it comes from the guest.
 * - Its type is the peer's `guestTokenType`: AD_HOC_USER by default, APP_USER at a
 *   roaming hub that refuses AD_HOC_USER. The type used is recorded on the charge.
 * - **Push before the start**, per peer (`guestTokenPush`; by default on for a roaming
 *   hub, which may answer an unknown token with 404 / OCPI 2004, and off for a direct
 *   CPO). Whether it is pushed, and how it is addressed, are fixed on the charge when it
 *   is made: a later change of the peer's settings applies to later charges only. The
 *   push goes to that peer alone and the start waits for it; a push that fails ends the
 *   start (the start itself is a later build). It is never queued for a later retry.
 *   Demo mode pushes nothing and goes on as if it had landed.
 * - **The end of a charge**: the token is expired, and once a push before the start was
 *   begun (`tokenPushAt`), every change of the token is owed to the start's peer through
 *   the token push outbox (the database trigger), by the stored route, and retried until
 *   it lands, also when the push before the start got no answer. It is never owed to
 *   any other peer and never listed by the Tokens Sender.
 * - Real-time authorization answers for it fail closed (authorize.ts): NOT_ALLOWED,
 *   except during its own open start with a held payment.
 */

/** How long a guest token may live at most: the 24-hour session limit and some slack. */
export const GUEST_TOKEN_TTL_MS = 26 * 60 * 60 * 1000;

/** What a peer needs of a guest token, read at a charge's first step. */
export type GuestTokenPlan = {
  type: GuestTokenType;
  push: boolean;
  /** How the push is addressed; null when there is none. */
  route: GuestPushRoute | null;
};

export function guestTokenPlan(
  peer: Pick<
    Peer,
    "roles" | "hubPushMode" | "guestTokenPush" | "guestTokenType"
  >,
): GuestTokenPlan {
  const hub = isHubPeer(peer);
  const push = peer.guestTokenPush ?? hub;
  return {
    type: peer.guestTokenType === "APP_USER" ? "APP_USER" : "AD_HOC_USER",
    push,
    route: !push
      ? null
      : !hub
        ? "direct"
        : peer.hubPushMode === "hub"
          ? "hub"
          : "per_party",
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

/** Closes a token that never reached anyone (no charge has it). */
async function closeUnused(t: DriverToken, deps: IssueDeps, now: Date) {
  await deps.tokens.updateToken(
    t.id,
    {
      status: "expired",
      lastUpdated: new Date(
        Math.max(now.getTime(), Date.parse(t.lastUpdated) + 1000),
      ).toISOString(),
    },
    t.revision,
  );
}

/**
 * Makes guest charge `commandId` (the guest start's first step, after its command) with
 * its one-time token for the peer it starts at, and fixes on it the token's type and
 * whether and how the token is pushed before the start (guestTokenPlan). A command that
 * has a charge already gets that one back: never two tokens for one charge.
 */
export async function createGuestCharge(
  input: Omit<
    NewGuestCharge,
    "tokenId" | "tokenType" | "tokenPushRequired" | "tokenPushRoute"
  > & { peer: Peer },
  deps: IssueDeps,
): Promise<{ charge: GuestCharge; token: DriverToken }> {
  const existing = async () => {
    const held = await deps.guests.getCharge(input.guestId, input.commandId);
    if (!held) throw new Error("No such guest charge.");
    const token = await deps.tokens.getTokenById(held.tokenId);
    if (!token) throw new Error("The guest charge's token is missing.");
    return { charge: held, token };
  };
  if (await deps.guests.getCharge(input.guestId, input.commandId))
    return existing();
  const { peer, ...fields } = input;
  const now = deps.now?.() ?? new Date();
  const plan = guestTokenPlan(peer);
  const party = ourParty();
  let token: DriverToken | null = null;
  for (let i = 0; i < 3 && !token; i++) {
    // New and random on every try: two charges of one guest are never linked.
    const contractId = newContractId(party);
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
  }
  if (!token) throw new Error("Could not make a guest token.");
  let charge: GuestCharge | null;
  try {
    charge = await deps.guests.insertCharge(
      {
        ...fields,
        tokenId: token.id,
        tokenType: plan.type,
        tokenPushRequired: plan.push,
        tokenPushRoute: plan.route,
      },
      now.toISOString(),
    );
  } catch (e) {
    await closeUnused(token, deps, now).catch(() => {});
    throw e;
  }
  if (!charge) {
    // Another request made the charge first: use its token, and close ours.
    await closeUnused(token, deps, now);
    return existing();
  }
  return { charge, token };
}

export type GuestPushDeps = Omit<PushDeps, "tokens" | "guestTargets"> & {
  tokens: TokenStore;
  guests: GuestStore;
  commands: CommandStore;
};

/**
 * The push before the start (Amendment 1a, section 1): pushes the charge's token, valid
 * and NEVER, to the start's peer alone, as fixed on the charge, and waits for the
 * answer. The peer and the CPO party are the charge's start command's own (never the
 * caller's): a caller that names them must name the same ones, or nothing is sent.
 * Records that a push is about to be made before the first attempt, so the token's end
 * is owed to that peer from then on. `ok: true` with `pushed: false` when the charge
 * needs no push, and in demo mode. The start sends START_SESSION only after `ok`; a
 * failure is not retried later.
 */
export async function pushGuestTokenBeforeStart(
  input: { commandId: string; peer?: Peer; party?: Party },
  deps: GuestPushDeps,
): Promise<{ ok: boolean; pushed: boolean; outcome?: PushOutcome }> {
  const charge = await deps.guests.getChargeById(input.commandId);
  if (!charge) return { ok: false, pushed: false };
  if (!charge.tokenPushRequired || !charge.tokenPushRoute)
    return { ok: true, pushed: false };
  if (isDemo()) return { ok: true, pushed: false };
  const command = await deps.commands.get(charge.commandId);
  const peer = command ? await deps.peers.getPeer(command.peerId) : null;
  if (!command || !peer) return { ok: false, pushed: false };
  const party: Party = {
    countryCode: command.toCountryCode,
    partyId: command.toPartyId,
  };
  const refuse = (error: string) => ({
    ok: false,
    pushed: false,
    outcome: { peerId: peer.id, label: peer.label, ok: false, error },
  });
  if (
    (input.peer && input.peer.id !== peer.id) ||
    (input.party && !sameParty(input.party, party))
  )
    return refuse("The peer or party is not the start's.");
  // A valid token goes to a party behind a hub only while that party is trusted.
  if (
    charge.tokenPushRoute === "per_party" &&
    !trustedParties(peer).some((p) => sameParty(p, party))
  )
    return refuse("The start's party is not trusted at the peer.");
  const now = deps.now?.() ?? new Date();
  await deps.guests.markTokenPushAttempt(input.commandId, now.toISOString());
  const token = await deps.tokens.getTokenById(charge.tokenId);
  // Ended already (cancelled, expired): nothing valid goes out.
  if (!token || !tokenValid(token, now))
    return refuse("The guest token has ended.");
  const outcome = await pushGuestToken(
    peer,
    token,
    { method: "PUT" },
    { route: charge.tokenPushRoute, party },
    deps,
    { queue: false },
  );
  if (outcome.ok)
    await deps.guests.markTokenPushed(
      input.commandId,
      (deps.now?.() ?? new Date()).toISOString(),
    );
  return { ok: outcome.ok, pushed: outcome.ok, outcome };
}

/**
 * Where a guest token owed through the outbox goes: its charge's start's peer, by the
 * route stored on the charge, once a push before the start was begun. For the retry
 * job (PushDeps.guestTargets) and endGuestToken.
 */
export function guestPushTargets(deps: {
  guests: GuestStore;
  commands: CommandStore;
}): GuestPushTargets {
  return async (tokenId) => {
    const charge = await deps.guests.getChargeByToken(tokenId);
    if (!charge?.tokenPushRoute || !charge.tokenPushAt) return null;
    const c = await deps.commands.get(charge.commandId);
    if (!c) return null;
    return {
      peerId: c.peerId,
      route: charge.tokenPushRoute,
      party: { countryCode: c.toCountryCode, partyId: c.toPartyId },
    };
  };
}

/**
 * Ends a guest charge's token (Amendment 1a, section 2): expired from now on, and, when
 * a push before the start was begun, owed to the start's peer as no longer valid (the
 * outbox, in the same write) and pushed there at once; a push that fails stays owed and
 * the retry job sends it until it lands. A guest token is never made valid again.
 */
export async function endGuestToken(
  input: { commandId: string },
  deps: IssueDeps & Omit<PushDeps, "tokens"> & { commands: CommandStore },
): Promise<DriverToken | null> {
  const charge = await deps.guests.getChargeById(input.commandId);
  if (!charge) return null;
  const now = deps.now?.() ?? new Date();
  let ended: DriverToken | null = null;
  for (let i = 0; i < 3 && !ended; i++) {
    const held = await deps.tokens.getTokenById(charge.tokenId);
    if (!held) return null;
    if (held.status !== "active") {
      ended = held;
      break;
    }
    ended = await deps.tokens.updateToken(
      held.id,
      {
        status: "expired",
        lastUpdated: new Date(
          Math.max(now.getTime(), Date.parse(held.lastUpdated) + 1000),
        ).toISOString(),
      },
      held.revision,
    );
  }
  if (!ended) return null;
  if (isDemo()) return ended;
  const targets =
    deps.guestTargets ??
    guestPushTargets({ guests: deps.guests, commands: deps.commands });
  const target = await targets(ended.id);
  if (!target) return ended;
  const peer = await deps.peers.getPeer(target.peerId);
  if (peer)
    await pushGuestToken(peer, ended, { method: "PUT" }, target, deps, {
      queue: true,
    });
  return ended;
}
