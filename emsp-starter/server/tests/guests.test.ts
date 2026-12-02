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
import { resetGuestLimitsForTests } from "@/lib/guests/api";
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
import { guestChargingOn, saveGuestSettings } from "@/lib/guests/settings";
import { MemoryGuestStore } from "@/lib/guests/store";
import {
  endGuestToken,
  guestTokenPlan,
  issueGuestToken,
  pushGuestTokenBeforeStart,
} from "@/lib/guests/token";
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
  setWhitelist,
  TokenError,
  unblockToken,
} from "@/lib/tokens/manage";
import { pushToken } from "@/lib/tokens/push";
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
  setPeerStoreForTests(peers);
  setTokenStoreForTests(tokens);
  setGuestStoreForTests(guests);
  setCommandStoreForTests(commands);
  setPaymentStoreForTests(payments);
  setAccountStoreForTests(new MemoryAccountStore());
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
  } = {},
) {
  const now = new Date();
  const ref = guestRef(guestId);
  const { command } = await commands.claim({
    type: "START_SESSION",
    driverRef: ref,
    requestId: `req-${crypto.randomUUID()}`,
    peerId: peer.id,
    toCountryCode: cpo.party.countryCode,
    toPartyId: cpo.party.partyId,
    locationId: o.locationId ?? "LOC1",
    evseUid: o.evseUid ?? "LOC1-1",
    connectorId: null,
    sessionId: null,
    authorizationReference: crypto.randomUUID(),
    deadlineAt: new Date(now.getTime() + 600_000).toISOString(),
  });
  await guests.insertCharge(
    { commandId: command.id, guestId },
    now.toISOString(),
  );
  const token = await issueGuestToken(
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

describe("the guest token", () => {
  it("is AD_HOC_USER by default, pushed before the start at a roaming hub only, per-peer choices win", () => {
    const hub = { roles: [{ role: "HUB" }] } as unknown as Peer;
    const direct = { roles: [{ role: "CPO" }] } as unknown as Peer;
    expect(guestTokenPlan(direct)).toEqual({
      type: "AD_HOC_USER",
      push: false,
    });
    expect(guestTokenPlan(hub)).toEqual({ type: "AD_HOC_USER", push: true });
    expect(
      guestTokenPlan({
        ...hub,
        guestTokenPush: false,
        guestTokenType: "APP_USER",
      }),
    ).toEqual({ type: "APP_USER", push: false });
    expect(guestTokenPlan({ ...direct, guestTokenPush: true })).toEqual({
      type: "AD_HOC_USER",
      push: true,
    });
  });

  it("is one random NEVER token per charge, recorded with its type, owed to no peer and listed nowhere", async () => {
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
    expect(token.expiresAt).not.toBeNull();
    expect(await guests.getChargeById(command.id)).toMatchObject({
      tokenId: token.id,
      tokenType: "AD_HOC_USER",
    });
    // Asked again for the same charge: the same token.
    const again = await issueGuestToken(
      { guestId: guest.id, commandId: command.id, peer },
      { tokens, guests },
    );
    expect(again.id).toBe(token.id);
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

  it("is APP_USER at a peer that refuses AD_HOC_USER, one per charge", async () => {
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

  it("is pushed before the start to that one peer only when it needs it, and pushed invalid at the end", async () => {
    const peer = await connect();
    const { guest } = await newGuest();
    const { command, token } = await guestStart(peer, guest.id);
    const tokenCalls = () =>
      cpo.state.requests.filter((r) => r.path.startsWith("/ocpi/2.2.1/tokens"));
    // A direct CPO: no push.
    expect(
      await pushGuestTokenBeforeStart(
        { commandId: command.id, token, peer, party: cpo.party },
        { peers, guests, client: { retries: 0 } },
      ),
    ).toEqual({ ok: true, pushed: false });
    expect(tokenCalls()).toEqual([]);
    // Switched on for this peer: a PUT with NEVER, awaited, recorded on the charge.
    const on = { ...peer, guestTokenPush: true };
    const pushed = await pushGuestTokenBeforeStart(
      { commandId: command.id, token, peer: on, party: cpo.party },
      { peers, guests, client: { retries: 0 } },
    );
    expect(pushed).toMatchObject({ ok: true, pushed: true });
    expect(tokenCalls().map((r) => r.method)).toEqual(["PUT"]);
    const held = [...cpo.state.tokens.values()].find(
      (t) => t.uid === token.uid,
    );
    expect(held).toMatchObject({ type: "AD_HOC_USER", whitelist: "NEVER" });
    expect(
      (await guests.getChargeById(command.id))!.tokenPushedAt,
    ).not.toBeNull();
    // Still nothing in the outbox.
    expect(tokens.pushes.size).toBe(0);
    // The charge ends: expired, and the peer told valid: false.
    const ended = await endGuestToken(
      { commandId: command.id, peer: on, party: cpo.party },
      { tokens, guests, peers, client: { retries: 0 } },
    );
    expect(ended?.status).toBe("expired");
    expect(tokenCalls().map((r) => r.method)).toEqual(["PUT", "PATCH"]);
    expect(tokens.pushes.size).toBe(0);
  });

  it("behind a hub that pushes per party, goes to the start's party only, and never to the outbox", async () => {
    const { guest } = await newGuest();
    const peer = await connect();
    const { command, token } = await guestStart(peer, guest.id);
    const id = crypto.randomUUID();
    const hub: Peer = {
      ...peer,
      id,
      roles: [
        {
          role: "HUB",
          country_code: "DE",
          party_id: "HUB",
          business_details: { name: "Sample hub" },
        },
      ],
      hubParties: [
        {
          countryCode: "NL",
          partyId: "CPA",
          status: "trusted",
          source: "admin",
        },
        {
          countryCode: "BE",
          partyId: "CPB",
          status: "trusted",
          source: "admin",
        },
      ] as Peer["hubParties"],
      hubPushMode: "per_party",
      endpoints: [
        {
          identifier: "tokens",
          role: "RECEIVER",
          url: "https://hub.example.test/ocpi/2.2.1/tokens",
        },
      ],
      tokenCiphertext: encryptToken("hub-token-value", id),
    };
    const sent: { method: string; url: string; to: string | null }[] = [];
    const transport = async (url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      sent.push({
        method: init?.method ?? "GET",
        url,
        to: `${h.get("OCPI-to-country-code")}-${h.get("OCPI-to-party-id")}`,
      });
      return Response.json({
        status_code: 1000,
        timestamp: new Date().toISOString(),
      });
    };
    // On by default for a hub.
    const res = await pushGuestTokenBeforeStart(
      {
        commandId: command.id,
        token,
        peer: hub,
        party: { countryCode: "BE", partyId: "CPB" },
      },
      { peers, guests, client: { retries: 0, transport } },
    );
    expect(res).toMatchObject({ ok: true, pushed: true });
    expect(sent).toEqual([
      {
        method: "PUT",
        url: expect.stringMatching(
          new RegExp(`/tokens/NL/ABC/${token.uid}\\?type=AD_HOC_USER$`),
        ),
        to: "BE-CPB",
      },
    ]);
    expect(tokens.pushes.size).toBe(0);
    // A party the hub does not have trusted gets nothing, and the start may not go.
    const none = await pushGuestTokenBeforeStart(
      {
        commandId: command.id,
        token,
        peer: hub,
        party: { countryCode: "FR", partyId: "XXX" },
      },
      { peers, guests, client: { retries: 0, transport } },
    );
    expect(none.ok).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it("a failed push before the start is reported, so the start can end", async () => {
    const peer = await connect();
    const { guest } = await newGuest();
    const { command, token } = await guestStart(peer, guest.id);
    const res = await pushGuestTokenBeforeStart(
      {
        commandId: command.id,
        token,
        peer: { ...peer, guestTokenPush: true },
        party: cpo.party,
      },
      {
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
    expect(guests.guests.size).toBe(1);
    // And guest charging is not on until a mode is saved, whatever the variable says.
    expect(await guestChargingOn(guests)).toBe(false);
    process.env.GUEST_CHARGING = "on";
    expect(await guestChargingOn(guests)).toBe(false);
    await saveGuestSettings(
      { rev: 0, mode: "stop_at_hold", limitMultiple: 3, actor: "admin:a" },
      guests,
    );
    expect(await guestChargingOn(guests)).toBe(true);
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
