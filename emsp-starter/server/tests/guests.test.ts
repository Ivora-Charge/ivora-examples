import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearUserCacheForTests } from "@/lib/accounts/api";
import type { AuthProvider } from "@/lib/accounts/auth";
import {
  setAccountStoreForTests,
  setAuthProviderForTests,
} from "@/lib/accounts/registry";
import { MemoryAccountStore } from "@/lib/accounts/store";
import { CommandError, startSession } from "@/lib/commands/manage";
import { setCommandStoreForTests } from "@/lib/commands/registry";
import { MemoryCommandStore, type Command } from "@/lib/commands/store";
import { MemoryDriverAppStore } from "@/lib/driver-app/store";
import {
  countWrongSecret,
  guestPreflight,
  resetGuestLimitsForTests,
  WRONG_SECRETS_BEFORE_CEILING,
  WRONG_SECRETS_PER_CLIENT,
  WRONG_SECRETS_TOTAL,
} from "@/lib/guests/api";
import { publicStatus } from "@/lib/server/status";
import { START_WINDOW_MS } from "@/lib/guests/authorize";
import {
  LINK_TOKEN,
  linkExpiresAt,
  linkLive,
  linkToken,
  linkTokenOf,
  linkTokenValid,
  linkUrl,
} from "@/lib/guests/link";
import { guestIdOf, guestRef, isGuestRef } from "@/lib/guests/ref";
import { setGuestStoreForTests } from "@/lib/guests/registry";
import {
  createGuestRoute,
  getGuestChargeRoute,
  getGuestRoute,
  listGuestChargesRoute,
  NEW_GUESTS_PER_CLIENT,
} from "@/lib/guests/routes";
import {
  clientHash,
  guestCookie,
  guestSecretOf,
  hashGuestSecret,
  newGuestSecret,
} from "@/lib/guests/secret";
import {
  cachedGuestChargingOn,
  guestChargingOn,
  resetGuestChargingCache,
  saveGuestSettings,
} from "@/lib/guests/settings";
import { MemoryGuestStore } from "@/lib/guests/store";
import {
  createGuestCharge,
  endGuestToken,
  guestPushTargets,
  guestTokenPlan,
  pushGuestTokenBeforeStart,
} from "@/lib/guests/token";
import { guestAuthorization } from "@/lib/guests/authorize";
import { saveGuestTokenSettings } from "@/lib/guests/peer-settings";
import { createMockCpo, type MockCpo } from "@/lib/mock-cpo";
import { connectToCpo } from "@/lib/ocpi/handshake";
import { setPeerStoreForTests } from "@/lib/ocpi/registry";
import { MemoryPeerStore, type Peer } from "@/lib/ocpi/store";
import { encryptToken } from "@/lib/ocpi/tokens";
import { placeHold } from "@/lib/payments/hold";
import type { PaymentDeps } from "@/lib/payments/registry";
import { setPaymentStoreForTests } from "@/lib/payments/registry";
import { sendReceipt } from "@/lib/payments/settle";
import { MemoryPaymentStore } from "@/lib/payments/store";
import { notifyDriver } from "@/lib/push/notify";
import { driverStanding } from "@/lib/tokens/authorize";
import {
  blockToken,
  createAppToken,
  expireTokens,
  setWhitelist,
  TokenError,
  unblockToken,
} from "@/lib/tokens/manage";
import { pushToken, retryPendingPushes } from "@/lib/tokens/push";
import { setTokenStoreForTests } from "@/lib/tokens/registry";
import { MemoryTokenStore } from "@/lib/tokens/store";
import {
  emspHandler,
  inProcessNetwork,
  installNetwork,
  LIVE_ENV,
  uninstallNetwork,
} from "./support/network";

/**
 * Guest charging, build 2 (foundations): the guest principal and its secret, links,
 * the one-time guest token, real-time authorization failing closed for it, every
 * account lookup refusing a guest, and the guest routes.
 */
const saved = { ...process.env };
const NOW = new Date("2026-12-02T10:00:00Z");

let peers: MemoryPeerStore;
let tokens: MemoryTokenStore;
let guests: MemoryGuestStore;
let commands: MemoryCommandStore;
let payments: MemoryPaymentStore;
let cpo: MockCpo;
let net: ReturnType<typeof inProcessNetwork>;

beforeEach(() => {
  Object.assign(process.env, LIVE_ENV);
  delete process.env.DEMO_MODE;
  delete process.env.APP_ORIGINS;
  delete process.env.TRUSTED_PROXY_HEADER;
  process.env.GUEST_CHARGING = "on";
  peers = new MemoryPeerStore();
  tokens = new MemoryTokenStore(peers);
  guests = new MemoryGuestStore();
  commands = new MemoryCommandStore();
  payments = new MemoryPaymentStore();
  // The database trigger's guest rule: a guest token is owed to its charge's start's
  // peer once the push before the start began.
  tokens.guestPushPeer = (tokenId) => {
    const c = [...guests.charges.values()].find((x) => x.tokenId === tokenId);
    return c?.tokenPushAt
      ? (commands.commands.get(c.commandId)?.peerId ?? null)
      : null;
  };
  setPeerStoreForTests(peers);
  setTokenStoreForTests(tokens);
  setGuestStoreForTests(guests);
  setCommandStoreForTests(commands);
  setPaymentStoreForTests(payments);
  setAccountStoreForTests(new MemoryAccountStore());
  resetGuestChargingCache();
  resetGuestLimitsForTests();
  net = inProcessNetwork({
    "emsp.example.test": emspHandler,
    "mock-cpo.example.test": (r) => cpo.handle(r),
  });
  cpo = createMockCpo({ transport: net.transport });
  installNetwork(net.transport);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  uninstallNetwork();
  setPeerStoreForTests(undefined);
  setTokenStoreForTests(undefined);
  setGuestStoreForTests(undefined);
  setCommandStoreForTests(undefined);
  setPaymentStoreForTests(undefined);
  setAccountStoreForTests(undefined);
  setAuthProviderForTests(undefined);
  process.env = { ...saved };
  vi.restoreAllMocks();
});

const connect = () =>
  connectToCpo(
    {
      label: "Mock CPO",
      versionsUrl: cpo.urls.versions,
      tokenA: cpo.issueTokenA(),
    },
    { store: peers, client: { retries: 0 } },
  );

async function newGuest() {
  const secret = newGuestSecret();
  const guest = await guests.createGuest({
    secretHash: hashGuestSecret(secret),
    clientHash: null,
    now: new Date().toISOString(),
  });
  return { guest, secret };
}

/**
 * A guest start at the mock CPO with its charge and token, in `status`, its payment in
 * `payment` (null: none).
 */
async function guestStart(
  peer: Peer,
  guestId: string,
  o: {
    status?: Command["status"];
    payment?: "pending" | "held" | "captured" | "released" | null;
    sentAgoMs?: number;
    locationId?: string;
    evseUid?: string;
    party?: { countryCode: string; partyId: string };
  } = {},
) {
  const now = new Date();
  const ref = guestRef(guestId);
  const { command } = await commands.claim({
    type: "START_SESSION",
    driverRef: ref,
    requestId: `req-${crypto.randomUUID()}`,
    peerId: peer.id,
    toCountryCode: (o.party ?? cpo.party).countryCode,
    toPartyId: (o.party ?? cpo.party).partyId,
    locationId: o.locationId ?? "LOC1",
    evseUid: o.evseUid ?? "LOC1-1",
    connectorId: null,
    sessionId: null,
    authorizationReference: crypto.randomUUID(),
    deadlineAt: new Date(now.getTime() + 600_000).toISOString(),
  });
  const { token } = await createGuestCharge(
    { guestId, commandId: command.id, peer },
    { tokens, guests },
  );
  const status = o.status ?? "sending";
  let c = command;
  if (status !== "claimed") {
    const sentAt = new Date(
      now.getTime() - (o.sentAgoMs ?? 1000),
    ).toISOString();
    c = (await commands.transition(
      command.id,
      ["claimed"],
      { status: "sending", sentAt },
      now.toISOString(),
    ))!;
    if (status !== "sending")
      c = (await commands.transition(
        command.id,
        ["sending"],
        { status },
        now.toISOString(),
      ))!;
  }
  if (o.payment !== null) {
    const p = await payments.insert(
      {
        commandId: command.id,
        driverRef: ref,
        currency: "EUR",
        holdAmount: 2500,
        paymentMethodId: null,
      },
      now.toISOString(),
    );
    const target = o.payment ?? "held";
    if (target !== "pending") {
      await payments.transition(
        p!.id,
        ["pending"],
        { status: "held", authorizedAmount: 2500 },
        now.toISOString(),
      );
      if (target !== "held")
        await payments.transition(
          p!.id,
          ["held"],
          { status: target },
          now.toISOString(),
        );
    }
  }
  return { command: c, token };
}

describe("guest references", () => {
  it("tells a guest from an account by the reference alone, and fails closed on a malformed one", () => {
    const id = crypto.randomUUID();
    expect(guestRef(id)).toBe(`guest:${id}`);
    expect(isGuestRef(`guest:${id}`)).toBe(true);
    expect(guestIdOf(`guest:${id}`)).toBe(id);
    expect(isGuestRef("guest:not-a-uuid")).toBe(true);
    expect(guestIdOf("guest:not-a-uuid")).toBeNull();
    expect(isGuestRef(id)).toBe(false);
    expect(isGuestRef(null)).toBe(false);
    expect(() => guestRef("x")).toThrow();
  });
});

describe("the guest secret and its cookie", () => {
  it("is 256 random bits, stored only as its SHA-256", () => {
    const a = newGuestSecret();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newGuestSecret()).not.toBe(a);
    expect(hashGuestSecret(a)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hashGuestSecret(a)).not.toBe(a);
  });

  it("is an HttpOnly, SameSite=Lax cookie on the guest path, __Secure- over HTTPS only", () => {
    const s = newGuestSecret();
    expect(guestCookie(s)).toBe(
      `__Secure-emsp_guest=${s}; Path=/api/v1/guest; Max-Age=2592000; HttpOnly; SameSite=Lax; Secure`,
    );
    process.env.PUBLIC_BASE_URL = "http://localhost:3000";
    expect(guestCookie(s)).toBe(
      `emsp_guest=${s}; Path=/api/v1/guest; Max-Age=2592000; HttpOnly; SameSite=Lax`,
    );
  });

  it("is read from Authorization: Guest, else the cookie; anything else is a wrong secret", () => {
    const s = newGuestSecret();
    const req = (h: Record<string, string>) =>
      new Request("https://emsp.example.test/api/v1/guest", { headers: h });
    expect(guestSecretOf(req({ Authorization: `Guest ${s}` }))).toEqual({
      secret: s,
      source: "header",
    });
    expect(
      guestSecretOf(req({ Cookie: `a=b; __Secure-emsp_guest=${s}` })),
    ).toEqual({ secret: s, source: "cookie" });
    expect(guestSecretOf(req({}))).toBeUndefined();
    expect(guestSecretOf(req({ Authorization: "Bearer abc" }))).toBeUndefined();
    expect(guestSecretOf(req({ Authorization: "Guest short" }))).toBeNull();
    expect(guestSecretOf(req({ Authorization: "Guest" }))).toBeNull();
    // A charge link's scheme is not a guest secret: never counted as a wrong one.
    expect(
      guestSecretOf(req({ Authorization: `Guest-Link ${"a".repeat(43)}` })),
    ).toBeUndefined();
    expect(guestSecretOf(req({ Authorization: "GuestX abc" }))).toBeUndefined();
    expect(guestSecretOf(req({ Cookie: "__Secure-emsp_guest=x" }))).toBeNull();
  });

  it("stores client addresses only as keyed hashes", () => {
    const h = clientHash("203.0.113.7");
    expect(h).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h).not.toContain("203");
    expect(clientHash("203.0.113.7")).toBe(h);
    process.env.OCPI_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString(
      "base64",
    );
    expect(clientHash("203.0.113.7")).not.toBe(h);
  });
});

describe("charge links", () => {
  const charge = "0b5c1f7e-2d3a-4e5f-9a8b-7c6d5e4f3a21";

  it("is an HMAC of the charge and its version, in the fragment; turning it off ends it", () => {
    const t = linkToken(charge, 1)!;
    expect(t).toMatch(LINK_TOKEN);
    expect(linkTokenValid(charge, 1, t)).toBe(true);
    expect(linkTokenValid(charge.toUpperCase(), 1, t)).toBe(true);
    // Version 2 (Turn the link off) ends version 1's link.
    expect(linkTokenValid(charge, 2, t)).toBe(false);
    expect(linkTokenValid("1b5c1f7e-2d3a-4e5f-9a8b-7c6d5e4f3a21", 1, t)).toBe(
      false,
    );
    expect(linkUrl("https://drive.example.com", charge, 1)).toBe(
      `https://drive.example.com/c/${charge}#${t}`,
    );
    expect(linkUrl(undefined, charge, 1)).toBeNull();
    // Changing the key ends every link.
    process.env.OCPI_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString(
      "base64",
    );
    expect(linkTokenValid(charge, 1, t)).toBe(false);
    // No key, no links.
    delete process.env.OCPI_TOKEN_ENCRYPTION_KEY;
    expect(linkToken(charge, 1)).toBeNull();
    expect(linkTokenValid(charge, 1, t)).toBe(false);
  });

  it("reads Authorization: Guest-Link", () => {
    const t = linkToken(charge, 1)!;
    const req = (v: string) =>
      new Request("https://emsp.example.test/x", {
        headers: { Authorization: v },
      });
    expect(linkTokenOf(req(`Guest-Link ${t}`))).toBe(t);
    expect(linkTokenOf(req("Guest-Link nope"))).toBeNull();
    expect(linkTokenOf(req(`Guest ${t}`))).toBeUndefined();
  });

  it("ends 30 days after settlement, never over 90 days from the start, and lasts through a review", () => {
    const startedAt = "2026-12-01T10:00:00.000Z";
    expect(
      linkExpiresAt({
        startedAt,
        settledAt: "2026-12-01T12:00:00.000Z",
        underReview: false,
      }),
    ).toBe("2026-12-31T12:00:00.000Z");
    expect(
      linkExpiresAt({
        startedAt,
        settledAt: "2027-02-20T12:00:00.000Z",
        underReview: false,
      }),
    ).toBe("2027-03-01T10:00:00.000Z");
    expect(
      linkExpiresAt({ startedAt, settledAt: null, underReview: false }),
    ).toBe("2027-03-01T10:00:00.000Z");
    expect(
      linkExpiresAt({ startedAt, settledAt: null, underReview: true }),
    ).toBeNull();
    expect(
      linkLive(
        { startedAt, settledAt: null, underReview: false },
        new Date("2027-03-02T00:00:00Z"),
      ),
    ).toBe(false);
  });
});

/** A roaming hub peer in the store, with a tokens Receiver reached by `transport`. */
function hubPeer(mode: "hub" | "per_party" = "per_party"): Peer {
  const id = crypto.randomUUID();
  const hub: Peer = {
    id,
    label: "Sample hub",
    direction: "outbound",
    status: "registered",
    versionsUrl: "https://hub.example.test/ocpi/versions",
    roles: [
      {
        role: "HUB",
        country_code: "DE",
        party_id: "HUB",
        business_details: { name: "Sample hub" },
      },
    ],
    hubParties: [
      { countryCode: "NL", partyId: "CPA", status: "trusted", source: "admin" },
      { countryCode: "BE", partyId: "CPB", status: "trusted", source: "admin" },
    ] as Peer["hubParties"],
    hubPushMode: mode,
    pushGen: 0,
    endpoints: [
      {
        identifier: "tokens",
        role: "RECEIVER",
        url: "https://hub.example.test/ocpi/2.2.1/tokens",
      },
    ],
    tokenCiphertext: encryptToken("hub-token-value", id),
    rev: 0,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    registeredAt: NOW.toISOString(),
  } as Peer;
  peers.peers.set(id, structuredClone(hub));
  return hub;
}

/** A transport that records each request and answers as `answer` says. */
function recorder(answer: () => Response | Promise<Response> = ok) {
  const sent: {
    method: string;
    url: string;
    to: string;
    body: Record<string, unknown> | null;
  }[] = [];
  const transport = async (url: string, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    sent.push({
      method: init?.method ?? "GET",
      url,
      to: `${h.get("OCPI-to-country-code")}-${h.get("OCPI-to-party-id")}`,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return answer();
  };
  return { sent, transport };
}
function ok() {
  return Response.json({
    status_code: 1000,
    timestamp: new Date().toISOString(),
  });
}
const CPB = { countryCode: "BE", partyId: "CPB" };

describe("the guest token", () => {
  it("is AD_HOC_USER by default, pushed before the start at a roaming hub only, per-peer choices win", () => {
    const hub = {
      roles: [{ role: "HUB" }],
      hubPushMode: "per_party",
    } as unknown as Peer;
    const direct = { roles: [{ role: "CPO" }] } as unknown as Peer;
    expect(guestTokenPlan(direct)).toEqual({
      type: "AD_HOC_USER",
      push: false,
      route: null,
    });
    expect(guestTokenPlan(hub)).toEqual({
      type: "AD_HOC_USER",
      push: true,
      route: "per_party",
    });
    expect(guestTokenPlan({ ...hub, hubPushMode: "hub" })).toEqual({
      type: "AD_HOC_USER",
      push: true,
      route: "hub",
    });
    expect(
      guestTokenPlan({
        ...hub,
        guestTokenPush: false,
        guestTokenType: "APP_USER",
      }),
    ).toEqual({ type: "APP_USER", push: false, route: null });
    expect(guestTokenPlan({ ...direct, guestTokenPush: true })).toEqual({
      type: "AD_HOC_USER",
      push: true,
      route: "direct",
    });
  });

  it("is one random NEVER token per charge, made with it, with the plan fixed on it, owed to no peer and listed nowhere", async () => {
    const peer = await connect();
    const { guest } = await newGuest();
    const { command, token } = await guestStart(peer, guest.id);
    expect(token).toMatchObject({
      type: "AD_HOC_USER",
      whitelist: "NEVER",
      driverRef: `guest:${guest.id}`,
      status: "active",
      language: null,
      visualNumber: null,
    });
    expect(token.uid).toMatch(/^[0-9A-F]{32}$/);
    expect(token.groupId).toBe(token.contractId);
    expect(token.expiresAt).not.toBeNull();
    expect(await guests.getChargeById(command.id)).toMatchObject({
      tokenId: token.id,
      tokenType: "AD_HOC_USER",
      tokenPushRequired: false,
      tokenPushRoute: null,
      tokenPushAt: null,
      tokenPushedAt: null,
    });
    // Asked again for the same charge: the same token, and no second one.
    const again = await createGuestCharge(
      { guestId: guest.id, commandId: command.id, peer },
      { tokens, guests },
    );
    expect(again.token.id).toBe(token.id);
    expect(tokens.tokens.size).toBe(1);
    // A second charge: a new uid, contract ID and group ID.
    const two = await guestStart(peer, (await newGuest()).guest.id);
    expect(two.token.uid).not.toBe(token.uid);
    expect(two.token.contractId).not.toBe(token.contractId);
    // Not owed to the peer, not pushed, not in the Tokens Sender.
    expect(tokens.pushes.size).toBe(0);
    expect(
      await pushToken(token, { method: "PUT" }, { tokens, peers }),
    ).toEqual([]);
    expect((await tokens.page({ offset: 0, limit: 100 })).tokens).toEqual([]);
    expect(
      cpo.state.requests.filter((r) => r.path.startsWith("/ocpi/2.2.1/tokens")),
    ).toEqual([]);
  });

  it("is APP_USER at a peer that refuses AD_HOC_USER: two of them for one guest", async () => {
    const peer = await connect();
    peers.peers.get(peer.id)!.guestTokenType = "APP_USER";
    const p = (await peers.getPeer(peer.id))!;
    const { guest } = await newGuest();
    const one = await guestStart(p, guest.id, {
      payment: "captured",
      status: "succeeded",
    });
    const two = await guestStart(p, guest.id);
    expect(one.token.type).toBe("APP_USER");
    expect(two.token.type).toBe("APP_USER");
    expect(two.token.id).not.toBe(one.token.id);
    expect((await guests.getChargeById(two.command.id))!.tokenType).toBe(
      "APP_USER",
    );
  });

  it("uses the push fixed on the charge, not the peer's setting changed since", async () => {
    const peer = await connect();
    const tokenCalls = () =>
      cpo.state.requests.filter((r) => r.path.startsWith("/ocpi/2.2.1/tokens"));
    // Made while the direct CPO is not pushed to; switched on afterwards.
    const { command } = await guestStart(peer, (await newGuest()).guest.id);
    peers.peers.get(peer.id)!.guestTokenPush = true;
    const on = (await peers.getPeer(peer.id))!;
    expect(
      await pushGuestTokenBeforeStart(
        { commandId: command.id, peer: on, party: cpo.party },
        { tokens, peers, guests, commands, client: { retries: 0 } },
      ),
    ).toEqual({ ok: true, pushed: false });
    expect(tokenCalls()).toEqual([]);
    // Made while on; switched off afterwards: it is still pushed.
    const later = await guestStart(on, (await newGuest()).guest.id);
    peers.peers.get(peer.id)!.guestTokenPush = false;
    const off = (await peers.getPeer(peer.id))!;
    expect(
      await pushGuestTokenBeforeStart(
        { commandId: later.command.id, peer: off, party: cpo.party },
        { tokens, peers, guests, commands, client: { retries: 0 } },
      ),
    ).toMatchObject({ ok: true, pushed: true });
    expect(tokenCalls().map((r) => r.method)).toEqual(["PUT"]);
  });

  it("direct peer set to push: pushed with NEVER and awaited; at the end pushed invalid to that peer, owed until it lands", async () => {
    const peer = await connect();
    peers.peers.get(peer.id)!.guestTokenPush = true;
    const on = (await peers.getPeer(peer.id))!;
    const { guest } = await newGuest();
    const { command, token } = await guestStart(on, guest.id);
    expect(await guests.getChargeById(command.id)).toMatchObject({
      tokenPushRequired: true,
      tokenPushRoute: "direct",
    });
    const tokenCalls = () =>
      cpo.state.requests.filter((r) => r.path.startsWith("/ocpi/2.2.1/tokens"));
    const pushed = await pushGuestTokenBeforeStart(
      { commandId: command.id, peer: on, party: cpo.party },
      { tokens, peers, guests, commands, client: { retries: 0 } },
    );
    expect(pushed).toMatchObject({ ok: true, pushed: true });
    expect(tokenCalls().map((r) => r.method)).toEqual(["PUT"]);
    const held = () =>
      [...cpo.state.tokens.values()].find((t) => t.uid === token.uid);
    expect(held()).toMatchObject({
      type: "AD_HOC_USER",
      whitelist: "NEVER",
      valid: true,
    });
    const charge = (await guests.getChargeById(command.id))!;
    expect(charge.tokenPushAt).not.toBeNull();
    expect(charge.tokenPushedAt).not.toBeNull();
    // The push before the start is never queued.
    expect(tokens.pushes.size).toBe(0);
    // The charge ends: expired, the peer told valid: false, nothing left owed.
    const ended = await endGuestToken(
      { commandId: command.id },
      { tokens, guests, peers, commands, client: { retries: 0 } },
    );
    expect(ended?.status).toBe("expired");
    expect(tokenCalls().map((r) => r.method)).toEqual(["PUT", "PUT"]);
    expect(held()).toMatchObject({ valid: false });
    expect(tokens.pushes.size).toBe(0);
  });

  it("the invalid push is owed when the push before the start got no answer, and retried to that peer only until it lands", async () => {
    const hub = hubPeer("per_party");
    const { guest } = await newGuest();
    const { command, token } = await guestStart(hub, guest.id, {
      party: CPB,
    });
    const down = recorder(() => new Response("down", { status: 503 }));
    const res = await pushGuestTokenBeforeStart(
      { commandId: command.id, peer: hub, party: CPB },
      {
        tokens,
        commands,
        peers,
        guests,
        client: { retries: 0, transport: down.transport },
      },
    );
    expect(res.ok).toBe(false);
    const charge = (await guests.getChargeById(command.id))!;
    expect(charge.tokenPushAt).not.toBeNull();
    expect(charge.tokenPushedAt).toBeNull();
    // Not queued by the failure itself.
    expect(tokens.pushes.size).toBe(0);
    // The start ends: the invalid push fails too, and stays owed to the hub alone.
    await endGuestToken(
      { commandId: command.id },
      {
        tokens,
        guests,
        peers,
        commands,
        client: { retries: 0, transport: down.transport },
      },
    );
    expect([...tokens.pushes.values()]).toEqual([
      expect.objectContaining({
        peerId: hub.id,
        tokenId: token.id,
        attempts: 1,
      }),
    ]);
    // A caller that cannot tell where it goes leaves it owed.
    const later = () => new Date(Date.now() + 7 * 3600_000);
    expect(
      await retryPendingPushes({
        tokens,
        peers,
        now: later,
        client: { retries: 0, transport: down.transport },
      }),
    ).toEqual({ sent: 0, failed: 0, dropped: 0 });
    expect(tokens.pushes.size).toBe(1);
    // The retry job sends it to the hub, addressed to the start's party, and clears it.
    const up = recorder();
    const r = await retryPendingPushes({
      tokens,
      peers,
      now: later,
      client: { retries: 0, transport: up.transport },
      guestTargets: guestPushTargets({ guests, commands }),
    });
    expect(r).toEqual({ sent: 1, failed: 0, dropped: 0 });
    expect(up.sent).toEqual([
      expect.objectContaining({
        method: "PUT",
        url: expect.stringMatching(
          new RegExp(`/tokens/NL/ABC/${token.uid}\\?type=AD_HOC_USER$`),
        ),
        to: "BE-CPB",
        body: expect.objectContaining({ valid: false, whitelist: "NEVER" }),
      }),
    ]);
    expect(tokens.pushes.size).toBe(0);
  });

  it("behind a hub in hub mode: addressed to the hub's own party, and kept that way after a mode switch, which owes it nothing", async () => {
    const hub = hubPeer("hub");
    const { guest } = await newGuest();
    const { command, token } = await guestStart(hub, guest.id, {
      party: CPB,
    });
    expect((await guests.getChargeById(command.id))!.tokenPushRoute).toBe(
      "hub",
    );
    const rec = recorder();
    expect(
      await pushGuestTokenBeforeStart(
        { commandId: command.id, peer: hub, party: CPB },
        {
          tokens,
          commands,
          peers,
          guests,
          client: { retries: 0, transport: rec.transport },
        },
      ),
    ).toMatchObject({ ok: true, pushed: true });
    expect(rec.sent).toEqual([
      expect.objectContaining({
        method: "PUT",
        url: expect.stringMatching(
          new RegExp(`/tokens/DE/HUB/${token.uid}\\?type=AD_HOC_USER$`),
        ),
        to: "DE-HUB",
      }),
    ]);
    // The hub is switched to per party, then back to hub: the catch-up owes no guest token.
    const one = await peers.setHubPushMode({
      peerId: hub.id,
      mode: "per_party",
      ifRev: 0,
      now: NOW.toISOString(),
      actor: "test",
    });
    expect(one).not.toBeNull();
    const back = await peers.setHubPushMode({
      peerId: hub.id,
      mode: "hub",
      ifRev: one!.peer.rev,
      now: NOW.toISOString(),
      actor: "test",
    });
    expect(back!.owed).toBe(0);
    expect(tokens.pushes.size).toBe(0);
    await peers.setHubPushMode({
      peerId: hub.id,
      mode: "per_party",
      ifRev: back!.peer.rev,
      now: NOW.toISOString(),
      actor: "test",
    });
    // The end, with the hub now per party: still to the hub's own party, as stored.
    const end = recorder();
    await endGuestToken(
      { commandId: command.id },
      {
        tokens,
        guests,
        peers,
        commands,
        client: { retries: 0, transport: end.transport },
      },
    );
    expect(end.sent).toEqual([
      expect.objectContaining({
        url: expect.stringMatching(new RegExp(`/tokens/DE/HUB/${token.uid}`)),
        to: "DE-HUB",
        body: expect.objectContaining({ valid: false }),
      }),
    ]);
    expect(tokens.pushes.size).toBe(0);
  });

  it("an admin's block and the expiry sweep owe a pushed guest token to its peer alone; an unpushed one to nobody", async () => {
    const other = await connect();
    const hub = hubPeer("per_party");
    const rec = recorder();
    const client = { retries: 0, transport: rec.transport };
    // Pushed before its start.
    const a = await guestStart(hub, (await newGuest()).guest.id, {
      party: CPB,
    });
    await pushGuestTokenBeforeStart(
      { commandId: a.command.id, peer: hub, party: CPB },
      { tokens, peers, guests, commands, client },
    );
    // Never pushed (a direct CPO).
    const b = await guestStart(other, (await newGuest()).guest.id);
    // An admin blocks both: the general push sends neither anywhere.
    for (const t of [a.token, b.token])
      expect(
        (
          await blockToken(t.uid, t.type, {
            tokens,
            peers,
            actor: "test",
            client,
          })
        ).pushes,
      ).toEqual([]);
    expect(
      [...tokens.pushes.values()].map((p) => [p.peerId, p.tokenId]),
    ).toEqual([[hub.id, a.token.id]]);
    // The retry sends it to the hub only, blocked (valid: false).
    rec.sent.length = 0;
    const later = () => new Date(Date.now() + 7 * 3600_000);
    expect(
      await retryPendingPushes({
        tokens,
        peers,
        client,
        now: later,
        guestTargets: guestPushTargets({ guests, commands }),
      }),
    ).toEqual({ sent: 1, failed: 0, dropped: 0 });
    expect(rec.sent).toEqual([
      expect.objectContaining({
        to: "BE-CPB",
        body: expect.objectContaining({ valid: false }),
      }),
    ]);
    expect(
      cpo.state.requests.filter((r) => r.path.startsWith("/ocpi/2.2.1/tokens")),
    ).toEqual([]);

    // The expiry sweep: a pushed guest token past its expiry.
    const c = await guestStart(hub, (await newGuest()).guest.id, {
      party: CPB,
    });
    await pushGuestTokenBeforeStart(
      { commandId: c.command.id, peer: hub, party: CPB },
      { tokens, peers, guests, commands, client },
    );
    const d = await guestStart(other, (await newGuest()).guest.id);
    const past = () => new Date(Date.now() + 27 * 3600_000);
    expect(
      await expireTokens({ tokens, peers, actor: "cron", now: past }),
    ).toBe(2);
    expect(
      [...tokens.pushes.values()].map((p) => [p.peerId, p.tokenId]),
    ).toEqual([[hub.id, c.token.id]]);
    expect(tokens.tokens.get(d.token.id)!.status).toBe("expired");
  });

  it("an owed guest push naming a peer other than its start's is dropped, never sent", async () => {
    const other = await connect();
    const hub = hubPeer("per_party");
    const { command, token } = await guestStart(
      hub,
      (await newGuest()).guest.id,
      {
        party: CPB,
      },
    );
    await guests.markTokenPushAttempt(command.id, NOW.toISOString());
    await tokens.pushFailed({
      peerId: other.id,
      tokenId: token.id,
      tokenLastUpdated: token.lastUpdated,
      error: "x",
      now: NOW.toISOString(),
    });
    const rec = recorder();
    const r = await retryPendingPushes({
      tokens,
      peers,
      now: () => new Date(NOW.getTime() + 3600_000),
      client: { retries: 0, transport: rec.transport },
      guestTargets: guestPushTargets({ guests, commands }),
    });
    expect(r).toEqual({ sent: 0, failed: 0, dropped: 1 });
    expect(rec.sent).toEqual([]);
    expect(
      cpo.state.requests.filter((x) => x.path.startsWith("/ocpi/2.2.1/tokens")),
    ).toEqual([]);
  });

  it("an owed guest push stays owed while its start's peer is unregistered or has no Tokens Receiver, and lands once it is back", async () => {
    const hub = hubPeer("per_party");
    const { command, token } = await guestStart(
      hub,
      (await newGuest()).guest.id,
      { party: CPB },
    );
    await guests.markTokenPushAttempt(command.id, NOW.toISOString());
    await tokens.pushFailed({
      peerId: hub.id,
      tokenId: token.id,
      tokenLastUpdated: token.lastUpdated,
      error: "x",
      now: NOW.toISOString(),
    });
    const rec = recorder();
    const deps = (at: number) => ({
      tokens,
      peers,
      now: () => new Date(NOW.getTime() + at * 3600_000),
      client: { retries: 0, transport: rec.transport },
      guestTargets: guestPushTargets({ guests, commands }),
    });
    // Unregistered: kept, counted as failed, its next attempt pushed back.
    peers.peers.get(hub.id)!.status = "unregistered" as Peer["status"];
    expect(await retryPendingPushes(deps(1))).toEqual({
      sent: 0,
      failed: 1,
      dropped: 0,
    });
    expect([...tokens.pushes.values()]).toEqual([
      expect.objectContaining({ peerId: hub.id, attempts: 2 }),
    ]);
    // Registered again but with no Tokens Receiver: still kept.
    peers.peers.get(hub.id)!.status = "registered";
    peers.peers.get(hub.id)!.endpoints = [];
    expect(await retryPendingPushes(deps(3))).toEqual({
      sent: 0,
      failed: 1,
      dropped: 0,
    });
    expect(tokens.pushes.size).toBe(1);
    expect(rec.sent).toEqual([]);
    // The Receiver is back, but the charge is still open: a retry never sends a valid
    // guest token (G3), and the row stays owed.
    peers.peers.get(hub.id)!.endpoints = hub.endpoints;
    expect(await retryPendingPushes(deps(8))).toEqual({
      sent: 0,
      failed: 0,
      dropped: 0,
    });
    expect(rec.sent).toEqual([]);
    expect(tokens.pushes.size).toBe(1);
    // The charge ends: its token's end lands at the start's party, invalid, and clears it.
    const held = (await tokens.getTokenById(token.id))!;
    await tokens.updateToken(
      held.id,
      {
        status: "expired",
        lastUpdated: new Date(
          Date.parse(held.lastUpdated) + 1000,
        ).toISOString(),
      },
      held.revision,
    );
    expect(await retryPendingPushes(deps(10))).toEqual({
      sent: 1,
      failed: 0,
      dropped: 0,
    });
    expect(rec.sent).toEqual([
      expect.objectContaining({
        method: "PUT",
        to: "BE-CPB",
        body: expect.objectContaining({ valid: false }),
      }),
    ]);
    expect(tokens.pushes.size).toBe(0);
  });

  it("a guest target lookup that fails leaves that row owed, and the account retries still run", async () => {
    await connect();
    // An account token, owed to the direct CPO only (made before the hub is known).
    const account = (await tokens.insertToken({
      countryCode: "NL",
      partyId: "ABC",
      uid: "SAMPLE0001",
      type: "RFID",
      contractId: "NL-ABC-C00000001-0",
      driverRef: "user:00000000-0000-4000-8000-0000000000a1",
      visualNumber: null,
      groupId: "NL-ABC-C00000001-0",
      issuer: "Sample eMSP",
      whitelist: "ALLOWED",
      language: null,
      expiresAt: null,
      lastUpdated: NOW.toISOString(),
    }))!;
    const hub = hubPeer("per_party");
    const { command, token } = await guestStart(
      hub,
      (await newGuest()).guest.id,
      { party: CPB },
    );
    await guests.markTokenPushAttempt(command.id, NOW.toISOString());
    await tokens.pushFailed({
      peerId: hub.id,
      tokenId: token.id,
      tokenLastUpdated: token.lastUpdated,
      error: "x",
      now: NOW.toISOString(),
    });
    expect(tokens.pushes.size).toBe(2);
    const r = await retryPendingPushes({
      tokens,
      peers,
      now: () => new Date(NOW.getTime() + 3600_000),
      client: { retries: 0 },
      guestTargets: async () => {
        throw new Error("database down");
      },
    });
    expect(r).toEqual({ sent: 1, failed: 1, dropped: 0 });
    expect(
      cpo.state.requests.filter(
        (x) => x.method === "PUT" && x.path.includes(`/${account.uid}`),
      ),
    ).toHaveLength(1);
    expect([...tokens.pushes.values()]).toEqual([
      expect.objectContaining({ peerId: hub.id, tokenId: token.id }),
    ]);
  });

  it("the push before the start goes to its command's peer and party, and refuses a caller naming others", async () => {
    const hub = hubPeer("per_party");
    const other = hubPeer("per_party");
    const { command, token } = await guestStart(
      hub,
      (await newGuest()).guest.id,
      { party: CPB },
    );
    const rec = recorder();
    const deps = {
      tokens,
      commands,
      peers,
      guests,
      client: { retries: 0, transport: rec.transport },
    };
    // Another peer, or another (trusted) party at the same peer: nothing sent.
    expect(
      await pushGuestTokenBeforeStart(
        { commandId: command.id, peer: other, party: CPB },
        deps,
      ),
    ).toMatchObject({ ok: false, pushed: false });
    expect(
      await pushGuestTokenBeforeStart(
        {
          commandId: command.id,
          peer: hub,
          party: { countryCode: "NL", partyId: "CPA" },
        },
        deps,
      ),
    ).toMatchObject({ ok: false, pushed: false });
    expect(rec.sent).toEqual([]);
    expect((await guests.getChargeById(command.id))!.tokenPushAt).toBeNull();
    // Named by its command alone: the start's peer and party.
    expect(
      await pushGuestTokenBeforeStart({ commandId: command.id }, deps),
    ).toMatchObject({ ok: true, pushed: true });
    expect(rec.sent).toEqual([
      expect.objectContaining({
        method: "PUT",
        url: expect.stringContaining(`/tokens/NL/ABC/${token.uid}?`),
        to: "BE-CPB",
      }),
    ]);
  });

  it("behind a hub that pushes per party, goes to the start's party only; an untrusted party gets nothing", async () => {
    const hub = hubPeer("per_party");
    const { guest } = await newGuest();
    const { command, token } = await guestStart(hub, guest.id, { party: CPB });
    const rec = recorder();
    const res = await pushGuestTokenBeforeStart(
      { commandId: command.id, peer: hub, party: CPB },
      {
        tokens,
        commands,
        peers,
        guests,
        client: { retries: 0, transport: rec.transport },
      },
    );
    expect(res).toMatchObject({ ok: true, pushed: true });
    expect(rec.sent).toEqual([
      expect.objectContaining({
        method: "PUT",
        url: expect.stringMatching(
          new RegExp(`/tokens/NL/ABC/${token.uid}\\?type=AD_HOC_USER$`),
        ),
        to: "BE-CPB",
        body: expect.objectContaining({ valid: true, whitelist: "NEVER" }),
      }),
    ]);
    expect(tokens.pushes.size).toBe(0);
    const other = await guestStart(hub, (await newGuest()).guest.id, {
      party: { countryCode: "FR", partyId: "XXX" },
    });
    const none = await pushGuestTokenBeforeStart(
      {
        commandId: other.command.id,
        peer: hub,
        party: { countryCode: "FR", partyId: "XXX" },
      },
      {
        tokens,
        commands,
        peers,
        guests,
        client: { retries: 0, transport: rec.transport },
      },
    );
    expect(none.ok).toBe(false);
    expect(rec.sent).toHaveLength(1);
  });

  it("a charge that ends while its push before the start is under way: the newer version follows, owed until it lands", async () => {
    const hub = hubPeer("per_party");
    const { command, token } = await guestStart(
      hub,
      (await newGuest()).guest.id,
      { party: CPB },
    );
    let calls = 0;
    const rec = recorder(async () => {
      calls++;
      if (calls === 1) {
        // The charge ends meanwhile, and its own invalid push lands at once.
        const held = tokens.tokens.get(token.id)!;
        const ended = (await tokens.updateToken(
          token.id,
          {
            status: "expired",
            lastUpdated: new Date(
              Date.parse(held.lastUpdated) + 1000,
            ).toISOString(),
          },
          held.revision,
        ))!;
        await tokens.pushSucceeded(hub.id, token.id, ended.lastUpdated, null);
        return ok();
      }
      return new Response("down", { status: 503 });
    });
    const res = await pushGuestTokenBeforeStart(
      { commandId: command.id, peer: hub, party: CPB },
      {
        tokens,
        commands,
        peers,
        guests,
        client: { retries: 0, transport: rec.transport },
      },
    );
    expect(res.ok).toBe(false);
    // The valid PUT, then the ended version, which failed: owed to the hub.
    expect(rec.sent.map((r) => r.body?.valid)).toEqual([true, false]);
    expect([...tokens.pushes.values()]).toEqual([
      expect.objectContaining({
        peerId: hub.id,
        tokenId: token.id,
        tokenLastUpdated: tokens.tokens.get(token.id)!.lastUpdated,
        attempts: 1,
      }),
    ]);
  });

  it("sends nothing valid for a token that has ended, and nothing in demo mode, where the start goes on", async () => {
    const hub = hubPeer("per_party");
    const rec = recorder();
    const client = { retries: 0, transport: rec.transport };
    const a = await guestStart(hub, (await newGuest()).guest.id, {
      party: CPB,
    });
    await endGuestToken(
      { commandId: a.command.id },
      { tokens, guests, peers, commands, client },
    );
    expect(
      (
        await pushGuestTokenBeforeStart(
          { commandId: a.command.id, peer: hub, party: CPB },
          { tokens, peers, guests, commands, client },
        )
      ).ok,
    ).toBe(false);
    expect(rec.sent).toEqual([]);
    const b = await guestStart(hub, (await newGuest()).guest.id, {
      party: CPB,
    });
    process.env.DEMO_MODE = "true";
    expect(
      await pushGuestTokenBeforeStart(
        { commandId: b.command.id, peer: hub, party: CPB },
        { tokens, peers, guests, commands, client },
      ),
    ).toEqual({ ok: true, pushed: false });
    expect(rec.sent).toEqual([]);
  });

  it("a failed push before the start is reported, so the start can end", async () => {
    const peer = await connect();
    peers.peers.get(peer.id)!.guestTokenPush = true;
    const on = (await peers.getPeer(peer.id))!;
    const { command } = await guestStart(on, (await newGuest()).guest.id);
    const res = await pushGuestTokenBeforeStart(
      { commandId: command.id, peer: on, party: cpo.party },
      {
        tokens,
        commands,
        peers,
        guests,
        client: {
          retries: 0,
          transport: async () => new Response("down", { status: 503 }),
        },
      },
    );
    expect(res.ok).toBe(false);
    expect((await guests.getChargeById(command.id))!.tokenPushedAt).toBeNull();
  });

  it("the two peer settings are saved by compare-and-set on the peer's revision, audited old and new", async () => {
    const peer = await connect();
    const rev = (await peers.getPeer(peer.id))!.rev;
    expect(
      await saveGuestTokenSettings(
        { peerId: peer.id, rev, push: "maybe", type: "APP_USER" },
        { store: peers, actor: "admin" },
      ),
    ).toEqual({ ok: false, error: "invalid" });
    const saved = await saveGuestTokenSettings(
      { peerId: peer.id, rev, push: "push", type: "APP_USER" },
      { store: peers, actor: "admin" },
    );
    expect(saved).toMatchObject({
      ok: true,
      peer: { guestTokenPush: true, guestTokenType: "APP_USER", rev: rev + 1 },
    });
    expect(
      peers.auditLog.find((e) => e.action === "ocpi.peer.guest_token_set"),
    ).toMatchObject({
      actor: "admin",
      subjectId: peer.id,
      details: {
        from: { guest_token_push: null, guest_token_type: "AD_HOC_USER" },
        to: { guest_token_push: true, guest_token_type: "APP_USER" },
      },
    });
    // The old revision again: refused, nothing written.
    expect(
      await saveGuestTokenSettings(
        { peerId: peer.id, rev, push: "follow", type: "AD_HOC_USER" },
        { store: peers, actor: "admin" },
      ),
    ).toEqual({ ok: false, error: "changed" });
    expect((await peers.getPeer(peer.id))!.guestTokenPush).toBe(true);
    // Back to following the kind of peer.
    expect(
      await saveGuestTokenSettings(
        { peerId: peer.id, rev: rev + 1, push: "follow", type: "AD_HOC_USER" },
        { store: peers, actor: "admin" },
      ),
    ).toMatchObject({ ok: true, peer: { guestTokenPush: null } });
  });
});

describe("real-time authorization of a guest token: fails closed", () => {
  const ask = (
    uid: string,
    type: "AD_HOC_USER" | "APP_USER",
    location?: object,
  ) => cpo.authorize(uid, { type, location: location as never });

  it("remote start: ALLOWED only during its own open start with a held payment, with that start's reference", async () => {
    const peer = await connect();
    const { guest } = await newGuest();
    const { command, token } = await guestStart(peer, guest.id);
    const info = await ask(token.uid, "AD_HOC_USER", {
      location_id: "LOC1",
      evse_uids: ["LOC1-1"],
    });
    expect(info).toMatchObject({
      allowed: "ALLOWED",
      authorization_reference: command.authorizationReference,
      token: { uid: token.uid, type: "AD_HOC_USER", whitelist: "NEVER" },
    });
    // Accepted and succeeded (not plugged in yet) too, without a location.
    await commands.transition(
      command.id,
      ["sending"],
      { status: "accepted" },
      NOW.toISOString(),
    );
    expect((await ask(token.uid, "AD_HOC_USER")).allowed).toBe("ALLOWED");
    await commands.transition(
      command.id,
      ["accepted"],
      { status: "succeeded" },
      NOW.toISOString(),
    );
    expect((await ask(token.uid, "AD_HOC_USER")).allowed).toBe("ALLOWED");
    expect(
      peers.auditLog.find((e) => e.action === "token.authorize")?.details,
    ).toMatchObject({ guest: true, allowed: "ALLOWED" });
  });

  it("walk-up: a guest token presented at a charger with no open start is NOT_ALLOWED", async () => {
    const peer = await connect();
    // The card step still open: claimed, payment pending.
    const pending = await guestStart(peer, (await newGuest()).guest.id, {
      status: "claimed",
      payment: "pending",
    });
    expect((await ask(pending.token.uid, "AD_HOC_USER")).allowed).toBe(
      "NOT_ALLOWED",
    );
    // Its own start is open, but at another charger.
    const open = await guestStart(peer, (await newGuest()).guest.id);
    expect(
      (await ask(open.token.uid, "AD_HOC_USER", { location_id: "LOC9" }))
        .allowed,
    ).toBe("NOT_ALLOWED");
    expect(
      (
        await ask(open.token.uid, "AD_HOC_USER", {
          location_id: "LOC1",
          evse_uids: ["LOC1-9"],
        })
      ).allowed,
    ).toBe("NOT_ALLOWED");
    const info = await ask(pending.token.uid, "AD_HOC_USER");
    expect(info.authorization_reference).toBeUndefined();
    expect(info.info?.text).toBeTruthy();
  });

  it("is NOT_ALLOWED once the start ends, a session is linked, or its time is up", async () => {
    const peer = await connect();
    // One open start per guest: each start here has a guest of its own.
    const fresh = async () => (await newGuest()).guest.id;
    const captured = await guestStart(peer, await fresh(), {
      status: "succeeded",
      payment: "captured",
    });
    expect((await ask(captured.token.uid, "AD_HOC_USER")).allowed).toBe(
      "NOT_ALLOWED",
    );
    const failed = await guestStart(peer, await fresh(), { status: "failed" });
    expect((await ask(failed.token.uid, "AD_HOC_USER")).allowed).toBe(
      "NOT_ALLOWED",
    );
    const noPayment = await guestStart(peer, await fresh(), { payment: null });
    expect((await ask(noPayment.token.uid, "AD_HOC_USER")).allowed).toBe(
      "NOT_ALLOWED",
    );
    const late = await guestStart(peer, await fresh(), {
      sentAgoMs: START_WINDOW_MS + 1000,
    });
    expect((await ask(late.token.uid, "AD_HOC_USER")).allowed).toBe(
      "NOT_ALLOWED",
    );
    const linked = await guestStart(peer, await fresh());
    await commands.linkSession(
      linked.command.id,
      "SESSION-1",
      NOW.toISOString(),
    );
    expect((await ask(linked.token.uid, "AD_HOC_USER")).allowed).toBe(
      "NOT_ALLOWED",
    );
  });

  it("an APP_USER guest token (a hub's fallback) never gets an account's standing", async () => {
    const peer = await connect();
    peers.peers.get(peer.id)!.guestTokenType = "APP_USER";
    const p = (await peers.getPeer(peer.id))!;
    const { guest } = await newGuest();
    const { token } = await guestStart(p, guest.id, {
      status: "claimed",
      payment: "pending",
    });
    expect(token.type).toBe("APP_USER");
    expect((await ask(token.uid, "APP_USER")).allowed).toBe("NOT_ALLOWED");
    expect(await driverStanding(token)).toBe("not_allowed");
  });

  it("an APP_USER guest token is ALLOWED during its own held start, like an AD_HOC_USER one", async () => {
    const peer = await connect();
    peers.peers.get(peer.id)!.guestTokenType = "APP_USER";
    const p = (await peers.getPeer(peer.id))!;
    const { command, token } = await guestStart(p, (await newGuest()).guest.id);
    expect(token.type).toBe("APP_USER");
    expect(await ask(token.uid, "APP_USER")).toMatchObject({
      allowed: "ALLOWED",
      authorization_reference: command.authorizationReference,
    });
  });

  it("is NOT_ALLOWED during the push before the start, and to another peer or another party", async () => {
    const peer = await connect();
    // Held, but START_SESSION not sent yet (the push is under way): claimed.
    const during = await guestStart(peer, (await newGuest()).guest.id, {
      status: "claimed",
    });
    expect((await ask(during.token.uid, "AD_HOC_USER")).allowed).toBe(
      "NOT_ALLOWED",
    );
    const open = await guestStart(peer, (await newGuest()).guest.id);
    const deps = { guests, commands, payments };
    const at = { peerId: peer.id, from: cpo.party, now: new Date() };
    expect(await guestAuthorization(open.token, at, deps)).toMatchObject({
      allowed: true,
    });
    // Another peer asks.
    expect(
      await guestAuthorization(
        open.token,
        { ...at, peerId: crypto.randomUUID() },
        deps,
      ),
    ).toEqual({ allowed: false });
    // Another party behind the same peer asks, or none is named.
    expect(
      await guestAuthorization(
        open.token,
        { ...at, from: { countryCode: "FR", partyId: "XXX" } },
        deps,
      ),
    ).toEqual({ allowed: false });
    expect(
      await guestAuthorization(open.token, { ...at, from: undefined }, deps),
    ).toEqual({ allowed: false });
  });

  it("is NOT_ALLOWED when its charge cannot be read, and BLOCKED when blocked", async () => {
    const peer = await connect();
    const { guest } = await newGuest();
    const { token } = await guestStart(peer, guest.id);
    vi.spyOn(guests, "getChargeByToken").mockRejectedValueOnce(
      new Error("database down"),
    );
    expect((await ask(token.uid, "AD_HOC_USER")).allowed).toBe("NOT_ALLOWED");
    await blockToken(token.uid, "AD_HOC_USER", {
      tokens,
      peers,
      actor: "test",
    });
    expect((await ask(token.uid, "AD_HOC_USER")).allowed).toBe("BLOCKED");
  });

  it("an AD_HOC_USER token we did not issue is unknown (2004, 404)", async () => {
    await connect();
    await expect(
      ask("0123456789ABCDEF0123456789ABCDEF", "AD_HOC_USER"),
    ).rejects.toMatchObject({ statusCode: 2004, httpStatus: 404 });
  });
});

describe("every account lookup refuses a guest", () => {
  it("driverStanding, the account store, the start, the hold, push and receipts", async () => {
    const ref = guestRef(crypto.randomUUID());
    expect(
      await driverStanding({ driverRef: ref, type: "APP_USER" } as never),
    ).toBe("not_allowed");
    expect(await new MemoryAccountStore().getDriver(ref)).toBeNull();
    await expect(
      startSession(
        { driverRef: ref, requestId: "request-1", locationId: "x" },
        {} as never,
      ),
    ).rejects.toMatchObject({
      httpStatus: 403,
    } satisfies Partial<CommandError>);
    const accounts = new MemoryAccountStore();
    const getDriver = vi.spyOn(accounts, "getDriver");
    expect(
      await placeHold(
        { driverRef: ref } as Command,
        {
          accounts,
        } as unknown as PaymentDeps,
      ),
    ).toMatchObject({ ok: false, code: "error" });
    expect(getDriver).not.toHaveBeenCalled();
    const store = new MemoryDriverAppStore();
    const list = vi.spyOn(store, "listPushTokens");
    expect(
      await notifyDriver(
        ref,
        "charging_done",
        () => ({}),
        {},
        {
          store,
          sender: { send: vi.fn() } as never,
        },
      ),
    ).toBe(0);
    expect(list).not.toHaveBeenCalled();
    const mailer = { name: "test", send: vi.fn() };
    await sendReceipt(
      { driverRef: ref, id: "p" } as never,
      {} as never,
      { mailer, accounts } as never,
    );
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it("no app token or card for a guest, and a guest token is never opened up", async () => {
    const deps = { tokens, peers, actor: "test" };
    const ref = guestRef(crypto.randomUUID());
    await expect(
      createAppToken({ driverRef: ref }, deps),
    ).rejects.toBeInstanceOf(TokenError);
    const peer = await connect();
    const { guest } = await newGuest();
    const { token } = await guestStart(peer, guest.id);
    await expect(
      setWhitelist(token.uid, "AD_HOC_USER", "ALWAYS", deps),
    ).rejects.toBeInstanceOf(TokenError);
    await blockToken(token.uid, "AD_HOC_USER", deps);
    await expect(
      unblockToken(token.uid, "AD_HOC_USER", deps),
    ).rejects.toBeInstanceOf(TokenError);
  });
});

/** Every route file under app/api/v1, as a path relative to it. */
function routeFiles(dir = join(__dirname, "../app/api/v1")): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return routeFiles(p);
    return name === "route.ts" ? [p] : [];
  });
}

/**
 * Routes that are public (no driver), or that sign a driver in: they take no identity,
 * so a guest's credentials mean nothing there either.
 */
const PUBLIC = new Set([
  "status/route.ts",
  "locations/route.ts",
  "locations/[id]/route.ts",
  "locations/[id]/price-preview/route.ts",
  "auth/code/route.ts",
  "auth/verify/route.ts",
  "auth/refresh/route.ts",
  // Signs out the Bearer session it is sent, if any: a guest's secret is none.
  "auth/sign-out/route.ts",
]);

describe("every account route refuses a guest", () => {
  it("answers 401 to a guest's secret, as a header or as the cookie", async () => {
    const { guest, secret } = await newGuest();
    // Supabase Auth knows no such access token: a guest's secret sent as Bearer is none.
    const getUser = vi.fn(async () => null);
    setAuthProviderForTests({ getUser } as unknown as AuthProvider);
    clearUserCacheForTests();
    const base = join(__dirname, "../app/api/v1");
    const files = routeFiles()
      .map((f) => relative(base, f))
      .filter((f) => !f.startsWith("guest/") && !PUBLIC.has(f));
    expect(files.length).toBeGreaterThan(15);
    const id = crypto.randomUUID();
    const checked: string[] = [];
    for (const file of files) {
      const mod = (await import(join(base, file))) as Record<
        string,
        (r: Request, ctx: unknown) => Promise<Response>
      >;
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        if (typeof mod[method] !== "function") continue;
        for (const headers of <Record<string, string>[]>[
          { Authorization: `Guest ${secret}` },
          { Authorization: `Bearer ${secret}` },
          { Cookie: `__Secure-emsp_guest=${secret}` },
        ]) {
          const url = `https://emsp.example.test/api/v1/${file.replace(/\/?route\.ts$/, "").replace(/\[[a-zA-Z]+\]/g, id)}`;
          const res = await mod[method](
            new Request(url, {
              method,
              headers: { ...headers, "Content-Type": "application/json" },
              body: method === "GET" ? undefined : "{}",
            }),
            {
              params: Promise.resolve({ id, locationId: id }),
            },
          );
          expect([401, 404], `${method} ${file}`).toContain(res.status);
          if (res.status === 404)
            expect(await res.text()).not.toContain(guest.id);
        }
        checked.push(`${method} ${file}`);
      }
    }
    // The charges, cards, history, payments and account routes are among them.
    expect(checked).toEqual(
      expect.arrayContaining([
        "POST charges/route.ts",
        "GET charges/[id]/route.ts",
        "GET cards/route.ts",
        "GET history/route.ts",
        "GET payments/route.ts",
        "GET me/route.ts",
      ]),
    );
  }, 30_000);
});

describe("the guest routes", () => {
  const url = "https://emsp.example.test/api/v1/guest";
  const req = (
    method: string,
    headers: Record<string, string> = {},
    path = "",
  ) =>
    new Request(url + path, {
      method,
      headers,
      body: method === "POST" ? "{}" : undefined,
    });

  it("are all 404 while GUEST_CHARGING is off (the default)", async () => {
    delete process.env.GUEST_CHARGING;
    const { secret } = await newGuest();
    const auth = { Authorization: `Guest ${secret}` };
    expect((await createGuestRoute(req("POST"))).status).toBe(404);
    expect((await getGuestRoute(req("GET", auth))).status).toBe(404);
    expect((await listGuestChargesRoute(req("GET", auth))).status).toBe(404);
    expect(
      (await getGuestChargeRoute(req("GET", auth), crypto.randomUUID())).status,
    ).toBe(404);
    // The CORS preflight too.
    const pre = guestPreflight(
      new Request("https://emsp.example.test/api/v1/guest", {
        method: "OPTIONS",
        headers: { Origin: "https://app.example.test" },
      }),
      "GET, POST",
    );
    expect(pre.status).toBe(404);
    expect(pre.headers.get("Access-Control-Allow-Methods")).toBeNull();
    expect(guests.guests.size).toBe(1);
    // And guest charging is not on until a mode is saved, whatever the variable says.
    expect(await guestChargingOn(guests)).toBe(false);
    expect(await publicStatus(async () => true)).toMatchObject({
      mode: "live",
      guest_charging: false,
    });
    process.env.GUEST_CHARGING = "on";
    expect(await guestChargingOn(guests)).toBe(false);
    expect(
      guestPreflight(
        new Request("https://emsp.example.test/api/v1/guest", {
          method: "OPTIONS",
        }),
        "GET, POST",
      ).status,
    ).toBe(204);
    await saveGuestSettings(
      { rev: 0, mode: "stop_at_hold", limitMultiple: 3, actor: "admin:a" },
      guests,
    );
    expect(await guestChargingOn(guests)).toBe(true);
    // The status says only that it is on.
    const status = await publicStatus(async () => true);
    expect(status.guest_charging).toBe(true);
    expect(JSON.stringify(status)).not.toContain("stop_at_hold");
    expect((await publicStatus(async () => false)).guest_charging).toBe(false);
  });

  it("the status route reads whether guest charging is on at most once every 30 seconds", async () => {
    let reads = 0;
    let on = false;
    const read = async () => {
      reads++;
      return on;
    };
    let t = 1_000_000;
    const now = () => t;
    // Concurrent callers share one read.
    expect(
      await Promise.all([
        cachedGuestChargingOn(read, now),
        cachedGuestChargingOn(read, now),
      ]),
    ).toEqual([false, false]);
    expect(reads).toBe(1);
    on = true;
    t += 29_000;
    expect(await cachedGuestChargingOn(read, now)).toBe(false);
    expect(reads).toBe(1);
    t += 1_000;
    expect(await cachedGuestChargingOn(read, now)).toBe(true);
    expect(reads).toBe(2);
    // A failed read is off, and kept as briefly.
    t += 30_000;
    expect(
      await cachedGuestChargingOn(async () => {
        throw new Error("down");
      }, now),
    ).toBe(false);
    // A save on this instance shows at once.
    expect(await cachedGuestChargingOn(read, now)).toBe(false);
    await saveGuestSettings(
      { rev: 0, mode: "stop_at_hold", limitMultiple: 3, actor: "admin:a" },
      guests,
    );
    expect(await cachedGuestChargingOn(read, now)).toBe(true);
    // With GUEST_CHARGING unset there is no read at all.
    delete process.env.GUEST_CHARGING;
    const before = reads;
    resetGuestChargingCache();
    expect(await cachedGuestChargingOn(read, now)).toBe(false);
    expect(reads).toBe(before);
  });

  it("a phone gets its secret once in the body; a browser only in an HttpOnly cookie", async () => {
    const phone = await createGuestRoute(req("POST"));
    expect(phone.status).toBe(201);
    const body = (await phone.json()) as { id: string; secret: string };
    expect(body.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(phone.headers.get("set-cookie")).toBeNull();
    // Read back with the header.
    const me = await getGuestRoute(
      req("GET", { Authorization: `Guest ${body.secret}` }),
    );
    expect(await me.json()).toMatchObject({ id: body.id });
    // The same device asks again: the same guest.
    const again = await createGuestRoute(
      req("POST", { Authorization: `Guest ${body.secret}` }),
    );
    expect(again.status).toBe(200);
    expect(guests.guests.size).toBe(1);

    process.env.APP_ORIGINS = "https://drive.example.com";
    const browser = await createGuestRoute(
      req("POST", {
        Origin: "https://drive.example.com",
        "Content-Type": "application/json",
      }),
    );
    expect(browser.status).toBe(201);
    const text = await browser.text();
    const cookie = browser.headers.get("set-cookie")!;
    const secret = /^__Secure-emsp_guest=([^;]+);/.exec(cookie)![1];
    expect(text).not.toContain(secret);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Path=/api/v1/guest");
    expect(browser.headers.get("access-control-allow-origin")).toBe(
      "https://drive.example.com",
    );
    expect(browser.headers.get("access-control-allow-credentials")).toBe(
      "true",
    );
    const read = await getGuestRoute(
      req("GET", { Cookie: `__Secure-emsp_guest=${secret}` }),
    );
    expect(read.status).toBe(200);
  });

  it("refuses a change from a site that is not the app's, without JSON, or by cookie with no Origin", async () => {
    process.env.APP_ORIGINS = "https://drive.example.com";
    expect(
      (
        await createGuestRoute(
          req("POST", {
            Origin: "https://evil.example.net",
            "Content-Type": "application/json",
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await createGuestRoute(
          req("POST", {
            Origin: "https://drive.example.com",
            "Content-Type": "text/plain",
          }),
        )
      ).status,
    ).toBe(415);
    const { secret } = await newGuest();
    expect(
      (
        await createGuestRoute(
          req("POST", { Cookie: `__Secure-emsp_guest=${secret}` }),
        )
      ).status,
    ).toBe(403);
    // CORS gives an unknown site nothing.
    const res = await getGuestRoute(
      req("GET", {
        Origin: "https://evil.example.net",
        Authorization: `Guest ${secret}`,
      }),
    );
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(guests.guests.size).toBe(1);
  });

  it("limits new guests per client, and wrong secrets (failures only)", async () => {
    process.env.TRUSTED_PROXY_HEADER = "x-test-client";
    const from = { "x-test-client": "198.51.100.4" };
    for (let i = 0; i < NEW_GUESTS_PER_CLIENT; i++)
      expect((await createGuestRoute(req("POST", from))).status).toBe(201);
    expect((await createGuestRoute(req("POST", from))).status).toBe(429);
    expect(
      (await createGuestRoute(req("POST", { "x-test-client": "198.51.100.5" })))
        .status,
    ).toBe(201);
    // Stored as a keyed hash, never the address.
    expect(
      [...guests.guests.values()].some((g) => g.clientHash?.includes("198")),
    ).toBe(false);

    const { secret } = await newGuest();
    const wrong = { ...from, Authorization: `Guest ${"A".repeat(43)}` };
    for (let i = 0; i < 20; i++)
      expect((await getGuestRoute(req("GET", wrong))).status).toBe(401);
    expect((await getGuestRoute(req("GET", wrong))).status).toBe(429);
    // A right one is always accepted.
    expect(
      (
        await getGuestRoute(
          req("GET", { ...from, Authorization: `Guest ${secret}` }),
        )
      ).status,
    ).toBe(200);
  });

  it("counts wrong secrets per client: one client cannot use up the total for everyone", () => {
    process.env.TRUSTED_PROXY_HEADER = "x-test-client";
    const from = (ip: string) =>
      new Request("https://emsp.example.test/api/v1/guest", {
        headers: { "x-test-client": ip },
      });
    // One client, far over its own limit: refused, and only its first 20 count.
    const one = from("198.51.100.7");
    for (let i = 0; i < WRONG_SECRETS_PER_CLIENT; i++)
      expect(countWrongSecret(one)).toBeNull();
    for (let i = 0; i < 1000; i++) expect(countWrongSecret(one)).not.toBeNull();
    expect(countWrongSecret(from("198.51.100.8"))).toBeNull();
    // Many clients reach the total: a client that never failed still gets its first
    // few, then the ceiling applies to it too.
    const many = WRONG_SECRETS_TOTAL / WRONG_SECRETS_PER_CLIENT;
    for (let c = 0; c < many; c++)
      for (let i = 0; i < WRONG_SECRETS_PER_CLIENT; i++)
        countWrongSecret(from(`203.0.113.${c}`));
    const fresh = from("192.0.2.1");
    for (let i = 0; i < WRONG_SECRETS_BEFORE_CEILING; i++)
      expect(countWrongSecret(fresh)).toBeNull();
    expect(countWrongSecret(fresh)).not.toBeNull();
    // Without a trusted address, only the total applies.
    delete process.env.TRUSTED_PROXY_HEADER;
    expect(countWrongSecret(from("192.0.2.2"))).not.toBeNull();
  });

  it("a second guest gets 404 on the first guest's charge, and does not see it listed", async () => {
    const peer = await connect();
    const first = await newGuest();
    const second = await newGuest();
    const { command } = await guestStart(peer, first.guest.id);
    const as = (secret: string) => ({ Authorization: `Guest ${secret}` });

    const own = await getGuestChargeRoute(
      req("GET", as(first.secret)),
      command.id,
    );
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ id: command.id });
    const other = await getGuestChargeRoute(
      req("GET", as(second.secret)),
      command.id,
    );
    expect(other.status).toBe(404);
    expect(await other.text()).not.toContain(command.id);
    expect(
      await (await listGuestChargesRoute(req("GET", as(second.secret)))).json(),
    ).toEqual({ charges: [] });
    expect(
      (
        (await (
          await listGuestChargesRoute(req("GET", as(first.secret)))
        ).json()) as { charges: { id: string }[] }
      ).charges.map((c) => c.id),
    ).toEqual([command.id]);
    // Not a UUID, or no secret at all.
    expect(
      (await getGuestChargeRoute(req("GET", as(first.secret)), "x")).status,
    ).toBe(404);
    expect((await getGuestChargeRoute(req("GET"), command.id)).status).toBe(
      401,
    );
    // A guest's secret is not an account's either way round: the account route says 401.
    const account = (await import("@/app/api/v1/charges/[id]/route")).GET;
    expect(
      (
        await account(
          new Request(
            `https://emsp.example.test/api/v1/charges/${command.id}`,
            {
              headers: as(first.secret),
            },
          ),
          { params: Promise.resolve({ id: command.id }) },
        )
      ).status,
    ).toBe(401);
  });
});
