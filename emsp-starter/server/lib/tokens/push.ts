import "server-only";
import { ocpiRequest, type ClientOptions } from "@/lib/ocpi/client";
import { OcpiError } from "@/lib/ocpi/errors";
import { ourParty } from "@/lib/ocpi/identity";
import { hubParty, isHubPeer, trustedParties } from "@/lib/ocpi/parties";
import type { Peer, PeerStore } from "@/lib/ocpi/store";
import type { Token } from "@/lib/ocpi/token-objects";
import { decryptToken } from "@/lib/ocpi/tokens";
import { ocpiTimestamp, type Party } from "@/lib/ocpi/types";
import { isGuestRef } from "@/lib/guests/ref";
import { isDemo } from "@/lib/server/demo";
import { logText } from "@/lib/server/log-error";
import type { DriverToken, TokenStore } from "./store";

/**
 * Pushing our tokens to every CPO's Tokens Receiver (OCPI 2.2.1 section 12.2.2):
 *
 *   PUT   {receiver}/{country_code}/{party_id}/{token_uid}?type={type}   a new token
 *   PATCH {receiver}/{country_code}/{party_id}/{token_uid}?type={type}   changed fields
 *
 * Behind a hub the push is addressed (OCPI-to-* headers) either to the hub's own party,
 * with that party in the URL path too, or to each trusted party behind it (the hub's
 * token push mode, store.ts).
 *
 * Every registered peer with a tokens RECEIVER endpoint gets every change at once, in
 * parallel. The store owes each of them the new version in the same write as the
 * change (the outbox, store.ts), and a push that lands clears it. A peer that fails
 * (down, timed out, refused), or a change whose server died before pushing, stays
 * owed: the cron route and the admin retry send the token's current version with a
 * PUT, after 1, 2, 4 ... minutes, at most 6 hours apart, until it lands. A peer that
 * pulls our Tokens Sender with date_from catches up too. Demo mode pushes nothing.
 *
 * Pushes of one token may overlap (an unblock still being retried while a block goes
 * out) and land in any order. So after every push that lands, the token is read again:
 * if it changed meanwhile, its current version goes out too, and the last push to land
 * always carries the newest version.
 */
export type PushDeps = {
  tokens: TokenStore;
  peers: PeerStore;
  client?: ClientOptions;
  now?: () => Date;
  /**
   * Where a guest token owed through the outbox goes (lib/guests/token.ts,
   * guestPushTargets). Without it the retry job leaves guest tokens' pushes owed.
   */
  guestTargets?: GuestPushTargets;
};

/**
 * How a guest token is addressed, fixed on its charge (Amendment 1a): to a direct CPO's
 * own party ("direct"), to a roaming hub's own party ("hub"), or to the start's CPO
 * party behind a hub ("per_party").
 */
export type GuestPushRoute = "direct" | "hub" | "per_party";

/** Where a guest token goes: its start's peer alone, by the charge's stored route. */
export type GuestPushTarget = {
  peerId: string;
  route: GuestPushRoute;
  /** The start's CPO party. */
  party: Party;
};

/** The target of a guest token by its ID; null when it was never pushed. */
export type GuestPushTargets = (
  tokenId: string,
) => Promise<GuestPushTarget | null>;

export type PushOutcome = {
  peerId: string;
  label: string;
  ok: boolean;
  /**
   * Safe to show and store: method, host and path, and the peer's status. Never a
   * credential or the token's UID ("<uid>" stands for it).
   */
  error?: string;
};

/** A change to push: the whole token, or the fields that changed. */
export type TokenChange =
  { method: "PUT" } | { method: "PATCH"; fields: (keyof Token)[] };

/** For pushes from an admin action: a short wait, one retry, then the queue. */
const PUSH_CLIENT: ClientOptions = { timeoutMs: 10_000, retries: 1 };

/** Follow-up pushes of newer versions, after the first, before leaving it to the queue. */
const MAX_FOLLOW_UPS = 3;

/** True while the token may charge: active and not past its expiry. */
export function tokenValid(t: DriverToken, now = new Date()): boolean {
  return (
    t.status === "active" &&
    !(t.expiresAt && Date.parse(t.expiresAt) <= now.getTime())
  );
}

/** Our token as an OCPI 2.2.1 Token object. */
export function toOcpiToken(t: DriverToken, now = new Date()): Token {
  const token: Token = {
    country_code: t.countryCode,
    party_id: t.partyId,
    uid: t.uid,
    type: t.type,
    contract_id: t.contractId,
    issuer: t.issuer,
    group_id: t.groupId,
    valid: tokenValid(t, now),
    // A card made before RFID billing was enforced may hold another value: a CPO
    // still only ever sees NEVER for an RFID card (see RFID_WHITELIST).
    whitelist: t.type === "RFID" ? "NEVER" : t.whitelist,
    last_updated: ocpiTimestamp(new Date(t.lastUpdated)),
  };
  if (t.visualNumber) token.visual_number = t.visualNumber;
  if (t.language) token.language = t.language;
  return token;
}

/** The peer's tokens Receiver URL, if it has one. */
export function tokensReceiver(peer: Peer): string | undefined {
  return peer.endpoints.find(
    (e) => e.identifier === "tokens" && e.role === "RECEIVER",
  )?.url;
}

/** Registered peers with a tokens Receiver. */
export async function tokenReceivers(peers: PeerStore): Promise<Peer[]> {
  return (await peers.listPeers()).filter(
    (p) =>
      p.status === "registered" &&
      p.tokenCiphertext &&
      tokensReceiver(p) &&
      // A hub in per-party mode with no trusted party has nobody to send to; in hub
      // mode the push goes to the hub's own party, trusted parties or not.
      (!isHubPeer(p) ||
        (p.hubPushMode === "hub"
          ? hubParty(p) !== undefined
          : trustedParties(p).length > 0)),
  );
}

/**
 * Who a token goes to at this peer: its CPO party (a peer with only other roles gets
 * its first one); behind a hub, the hub's own HUB party (mode "hub": one request, the
 * hub distributes it) or every trusted party, one request each (mode "per_party").
 */
function recipients(peer: Peer): Party[] {
  if (isHubPeer(peer)) {
    if (peer.hubPushMode !== "hub") return trustedParties(peer);
    const hub = hubParty(peer);
    return hub ? [hub] : [];
  }
  const to = peer.roles.find((r) => r.role === "CPO") ?? peer.roles[0];
  return [{ countryCode: to.country_code, partyId: to.party_id }];
}

const errorText = (e: unknown) =>
  e instanceof OcpiError
    ? e.message.slice(0, 300)
    : e instanceof Error && "code" in e && e.code === "demo_mode"
      ? e.message
      : "unexpected error";

/** Sends one change of one token to one peer. Throws on failure. */
async function send(
  peer: Peer,
  t: DriverToken,
  change: TokenChange,
  deps: Pick<PushDeps, "client">,
  now: Date,
  to: Party[] = recipients(peer),
  // In hub mode the path names the hub's own party; otherwise the token's own.
  toHub: boolean = isHubPeer(peer) && peer.hubPushMode === "hub",
) {
  const url = tokensReceiver(peer)!;
  const full = toOcpiToken(t, now);
  const body =
    change.method === "PUT"
      ? full
      : Object.fromEntries(
          [...change.fields, "last_updated" as const].map((f) => [f, full[f]]),
        );
  // One request per recipient; the first failure fails the push and it is all retried.
  for (const party of to) {
    const at = toHub
      ? party
      : { countryCode: t.countryCode, partyId: t.partyId };
    await ocpiRequest(
      {
        method: change.method,
        url: `${url.replace(/\/+$/, "")}/${[at.countryCode, at.partyId, t.uid].map(encodeURIComponent).join("/")}`,
        query: { type: t.type },
        token: decryptToken(peer.tokenCiphertext!, peer.id),
        body,
        routing: { from: ourParty(), to: party },
        // The same PUT or PATCH again changes nothing: safe to repeat.
        retry: true,
        tokenUid: t.uid,
      },
      deps.client ?? PUSH_CLIENT,
    );
  }
}

async function pushTo(
  peer: Peer,
  t: DriverToken,
  change: TokenChange,
  deps: PushDeps,
  now: Date,
): Promise<PushOutcome> {
  let sent = t;
  try {
    await send(peer, sent, change, deps, now);
    for (let i = 0; i < MAX_FOLLOW_UPS; i++) {
      // Another change may have landed before this push did: send what is current now.
      const latest = await deps.tokens.getTokenById(t.id);
      if (
        !latest ||
        Date.parse(latest.lastUpdated) <= Date.parse(sent.lastUpdated)
      )
        break;
      sent = latest;
      await send(peer, sent, { method: "PUT" }, deps, now);
    }
    // Clears what the peer is owed only up to the version sent: a newer one stays queued.
    // Nor one owed in a later push generation: the hub's mode was switched meanwhile and
    // the switch owes the token again, to be sent the new way.
    await deps.tokens.pushSucceeded(
      peer.id,
      t.id,
      sent.lastUpdated,
      peer.pushGen,
    );
    return { peerId: peer.id, label: peer.label, ok: true };
  } catch (e) {
    const error = errorText(e);
    await deps.tokens.pushFailed({
      peerId: peer.id,
      tokenId: t.id,
      tokenLastUpdated: sent.lastUpdated,
      error,
      now: now.toISOString(),
    });
    // Name the error, not its details: they include peer data.
    console.error(
      `Token push to peer ${peer.id} failed, queued for retry: ${logText(e)}`,
    );
    return { peerId: peer.id, label: peer.label, ok: false, error };
  }
}

/**
 * Pushes a change of `t` to every peer with a tokens Receiver, at once. Never a guest
 * token: those go to one peer only, by pushTokenToPeer (lib/guests/token.ts).
 */
export async function pushToken(
  t: DriverToken,
  change: TokenChange,
  deps: PushDeps,
): Promise<PushOutcome[]> {
  if (isDemo() || isGuestRef(t.driverRef)) return [];
  const now = deps.now?.() ?? new Date();
  const peers = await tokenReceivers(deps.peers);
  return Promise.all(peers.map((p) => pushTo(p, t, change, deps, now)));
}

class GuestPushError extends Error {}

/** Whom a guest token goes to at `peer`, by its stored route; null: nobody there. */
function guestRecipients(
  peer: Peer,
  target: Pick<GuestPushTarget, "route" | "party">,
): { to: Party[]; toHub: boolean } | null {
  if (target.route === "hub") {
    const hub = isHubPeer(peer) ? hubParty(peer) : undefined;
    return hub ? { to: [hub], toHub: true } : null;
  }
  if (target.route === "per_party")
    return isHubPeer(peer) ? { to: [target.party], toHub: false } : null;
  const cpo = peer.roles.find((r) => r.role === "CPO") ?? peer.roles[0];
  return cpo
    ? {
        to: [{ countryCode: cpo.country_code, partyId: cpo.party_id }],
        toHub: false,
      }
    : null;
}

/** Whether a peer can take a push at all: registered, with our token and a Receiver. */
const reachable = (peer: Peer) =>
  peer.status === "registered" &&
  !!peer.tokenCiphertext &&
  !!tokensReceiver(peer);

/**
 * Sends one change of guest token `t` to its start's peer alone, addressed by the route
 * stored on its charge (never by the peer's current push mode), and waits. After it
 * lands the token is read again, and a newer version (the token ended meanwhile) goes
 * out too. A landed push clears what the peer is owed up to the version it carried.
 * With `queue` (every push after the start's own), a failure is recorded in the outbox
 * for the retry job; without it (the push before the start, which is never retried
 * later) a failure of that push is only returned, but a failed follow-up of a newer
 * version is recorded. Never another peer. Throws nothing.
 */
export async function pushGuestToken(
  peer: Peer,
  t: DriverToken,
  change: TokenChange,
  target: Pick<GuestPushTarget, "route" | "party">,
  deps: PushDeps,
  { queue }: { queue: boolean },
): Promise<PushOutcome> {
  const fail = (error: string): PushOutcome => ({
    peerId: peer.id,
    label: peer.label,
    ok: false,
    error,
  });
  if (isDemo()) return fail("demo mode");
  if (!isGuestRef(t.driverRef)) return fail("Not a guest token.");
  const now = deps.now?.() ?? new Date();
  const addr = guestRecipients(peer, target);
  let sent = t;
  try {
    if (!reachable(peer))
      throw new GuestPushError("The peer has no tokens Receiver to push to.");
    if (!addr)
      throw new GuestPushError("The peer has nobody to address the token to.");
    await send(peer, sent, change, deps, now, addr.to, addr.toHub);
    for (let i = 0; i < MAX_FOLLOW_UPS; i++) {
      const latest = await deps.tokens.getTokenById(t.id);
      if (
        !latest ||
        Date.parse(latest.lastUpdated) <= Date.parse(sent.lastUpdated)
      )
        break;
      sent = latest;
      await send(peer, sent, { method: "PUT" }, deps, now, addr.to, addr.toHub);
    }
    // Clears what the peer is owed up to the version sent (a newer one stays owed). No
    // generation check: a guest token goes by its stored route, whatever the mode.
    await deps.tokens.pushSucceeded(peer.id, t.id, sent.lastUpdated, null);
    return { peerId: peer.id, label: peer.label, ok: true };
  } catch (e) {
    const error = e instanceof GuestPushError ? e.message : errorText(e);
    // A follow-up (a newer version: the token ended while the push before the start
    // was under way) is a later push: it stays owed until it lands, like the end's own.
    if (queue || sent !== t)
      await deps.tokens.pushFailed({
        peerId: peer.id,
        tokenId: t.id,
        tokenLastUpdated: sent.lastUpdated,
        error,
        now: now.toISOString(),
      });
    console.error(`Guest token push to peer ${peer.id} failed: ${logText(e)}`);
    return fail(error);
  }
}

export type RetryReport = { sent: number; failed: number; dropped: number };

/**
 * Retries due pushes: each peer gets the token's current version with a PUT. A push
 * to a peer that is no longer registered, or no longer has a tokens Receiver, is
 * dropped: it pulls our tokens if it registers again. A guest token's push goes to its
 * start's peer alone, by the route stored on its charge (deps.guestTargets); one owed
 * to any other peer, or with no target, is dropped, never sent. One owed to its start's
 * peer while that peer is unregistered or has no Tokens Receiver stays owed (counted as
 * failed, retried with the backoff), and so does one whose target lookup fails.
 */
export async function retryPendingPushes(
  deps: PushDeps,
  { limit = 100 } = {},
): Promise<RetryReport> {
  const report: RetryReport = { sent: 0, failed: 0, dropped: 0 };
  if (isDemo()) return report;
  const now = deps.now?.() ?? new Date();
  const due = await deps.tokens.duePushes(now.toISOString(), limit);
  const all = await deps.peers.listPeers();
  const byId = new Map(all.map((p) => [p.id, p]));
  const receivers = new Map(
    (await tokenReceivers(deps.peers)).map((p) => [p.id, p]),
  );
  // Clears whatever version it was owed, in any push generation (null: no generation
  // check, so this works before the 202611250001 migration too).
  const drop = async (p: { peerId: string; tokenId: string }) => {
    await deps.tokens.pushSucceeded(
      p.peerId,
      p.tokenId,
      "9999-12-31T23:59:59.000Z",
      null,
    );
    report.dropped++;
  };
  for (const p of due) {
    const t = await deps.tokens.getTokenById(p.tokenId);
    if (t && isGuestRef(t.driverRef)) {
      // Left owed when this caller cannot tell where it goes.
      if (!deps.guestTargets) continue;
      let target: GuestPushTarget | null;
      try {
        target = await deps.guestTargets(t.id);
      } catch (e) {
        // Left owed; the other rows (account tokens too) still go out.
        console.error(`Guest token push target lookup failed: ${logText(e)}`);
        report.failed++;
        continue;
      }
      // Only a row with no target, or one naming another peer, is dropped.
      if (!target || target.peerId !== p.peerId) {
        await drop(p);
        continue;
      }
      const peer = byId.get(p.peerId);
      if (!peer || !reachable(peer)) {
        // The start's peer is unregistered or has lost its Tokens Receiver for now:
        // the token's end is still owed to it, so it waits with the usual backoff.
        await deps.tokens.pushFailed({
          peerId: p.peerId,
          tokenId: t.id,
          tokenLastUpdated: t.lastUpdated,
          error: "The peer is not registered or has no Tokens Receiver.",
          now: now.toISOString(),
        });
        report.failed++;
        continue;
      }
      // A guest token is never sent valid by a retry: the push before the start is
      // never retried (a valid token that lands after its start is no use, and must
      // not land at all), so only its end is. While the charge is open the row stays
      // owed, untouched, until the token ends and that newer version goes out.
      if (tokenValid(t, now)) continue;
      const outcome = await pushGuestToken(
        peer,
        t,
        { method: "PUT" },
        target,
        deps,
        { queue: true },
      );
      if (outcome.ok) report.sent++;
      else report.failed++;
      continue;
    }
    const peer = receivers.get(p.peerId);
    if (!peer || !t) {
      await drop(p);
      continue;
    }
    const outcome = await pushTo(peer, t, { method: "PUT" }, deps, now);
    if (outcome.ok) report.sent++;
    else report.failed++;
  }
  return report;
}
