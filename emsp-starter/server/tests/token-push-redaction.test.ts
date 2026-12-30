import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(
  "next/headers",
  async () => (await import("./support/request")).nextHeaders,
);

import { changeTokenAction } from "@/app/admin/tokens/actions";
import { setAccountStoreForTests } from "@/lib/accounts/registry";
import { MemoryAccountStore } from "@/lib/accounts/store";
import { setCommandStoreForTests } from "@/lib/commands/registry";
import { MemoryCommandStore } from "@/lib/commands/store";
import { setGuestStoreForTests } from "@/lib/guests/registry";
import { MemoryGuestStore } from "@/lib/guests/store";
import {
  createGuestCharge,
  endGuestToken,
  guestPushTargets,
  pushGuestTokenBeforeStart,
} from "@/lib/guests/token";
import { ocpiRequest } from "@/lib/ocpi/client";
import { redactUid } from "@/lib/ocpi/redact-uid";
import { setPeerStoreForTests } from "@/lib/ocpi/registry";
import { MemoryPeerStore, type Peer } from "@/lib/ocpi/store";
import { encryptToken } from "@/lib/ocpi/tokens";
import { resetAdminLimitForTests } from "@/lib/server/admin";
import { pushToken, retryPendingPushes } from "@/lib/tokens/push";
import { setTokenStoreForTests } from "@/lib/tokens/registry";
import { MemoryTokenStore } from "@/lib/tokens/store";
import {
  inProcessNetwork,
  installNetwork,
  LIVE_ENV,
  uninstallNetwork,
} from "./support/network";
import { resetRequest, signInWithSecret } from "./support/request";

/**
 * A driver's token UID never reaches a stored push error, a log or the push errors the
 * admin sees, on any push path, even when the peer repeats it in its answer.
 */
const UIDS = [
  ["letters and digits", "04A1B2C3D4E5F6"],
  ["all digits", "65301522901597970891"],
  ["lower case", "04a1b2c3d4e5f6aabbcc"],
] as const;

const saved = { ...process.env };
const NOW = new Date("2026-12-08T10:00:00Z");
const LATER = () => new Date(Date.now() + 7 * 3600_000);
const CPB = { countryCode: "BE", partyId: "CPB" };
const client = { retries: 0 };

let peers: MemoryPeerStore;
let tokens: MemoryTokenStore;
let guests: MemoryGuestStore;
let commands: MemoryCommandStore;
let logs: unknown[][];

/** The UID as a peer might write it back. */
const colons = (uid: string) => uid.match(/../g)!.join(":");

beforeEach(() => {
  Object.assign(process.env, LIVE_ENV);
  delete process.env.DEMO_MODE;
  process.env.ADMIN_SECRET = "s".repeat(32);
  peers = new MemoryPeerStore();
  tokens = new MemoryTokenStore(peers);
  guests = new MemoryGuestStore();
  commands = new MemoryCommandStore();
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
  setAccountStoreForTests(new MemoryAccountStore());
  // A hub that fails every request and repeats the path and the UID back.
  const net = inProcessNetwork({
    "hub.example.test": async (r) => {
      const path = new URL(r.url).pathname;
      const uid = decodeURIComponent(path.split("/").at(-1)!);
      return Response.json(
        {
          status_code: 3000,
          status_message: `No ${uid} ${uid.toLowerCase()} ${uid.toUpperCase()} ${colons(uid)} at ${path}`,
          timestamp: NOW.toISOString(),
        },
        { status: 503 },
      );
    },
  });
  installNetwork(net.transport);
  logs = [];
  for (const level of ["error", "warn", "info", "log"] as const)
    vi.spyOn(console, level).mockImplementation((...args) => {
      logs.push(args);
    });
  resetAdminLimitForTests();
  signInWithSecret();
});

afterEach(() => {
  uninstallNetwork();
  setPeerStoreForTests(undefined);
  setTokenStoreForTests(undefined);
  setGuestStoreForTests(undefined);
  setCommandStoreForTests(undefined);
  setAccountStoreForTests(undefined);
  resetRequest();
  process.env = { ...saved };
  vi.restoreAllMocks();
});

function hubPeer(mode: "hub" | "per_party"): Peer {
  const id = crypto.randomUUID();
  const peer = {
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
    hubParties: [{ ...CPB, status: "trusted", source: "admin" }],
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
  } as unknown as Peer;
  peers.peers.set(id, structuredClone(peer));
  return peer;
}

/** A direct CPO at the same failing host. */
function directPeer(): Peer {
  const peer = {
    ...hubPeer("hub"),
    hubParties: [],
    guestTokenPush: true,
    roles: [
      {
        role: "CPO",
        country_code: "BE",
        party_id: "CPB",
        business_details: { name: "Sample CPO" },
      },
    ],
  } as unknown as Peer;
  peers.peers.set(peer.id, structuredClone(peer));
  return peer;
}

const PEERS = {
  "direct CPO": directPeer,
  "hub (hub mode)": () => hubPeer("hub"),
  "hub (per party)": () => hubPeer("per_party"),
};

const accountToken = async (uid: string) =>
  (await tokens.insertToken({
    countryCode: "NL",
    partyId: "ABC",
    uid,
    type: "APP_USER",
    contractId: "NLABCC00000001",
    driverRef: "driver-1",
    visualNumber: null,
    groupId: "NLABCC00000001",
    issuer: "Sample",
    whitelist: "ALLOWED_OFFLINE",
    language: null,
    expiresAt: null,
    lastUpdated: NOW.toISOString(),
  }))!;

/** The error keeps method, host, module, HTTP and OCPI status; never the UID. */
function expectRedacted(
  error: string | undefined,
  uid: string,
  method = "PUT",
) {
  expect(error).toMatch(
    new RegExp(
      `^${method} hub\\.example\\.test/ocpi/2\\.2\\.1/tokens/[A-Z]{2}/[A-Z]{3}/<uid> failed with HTTP 503 and OCPI status 3000: No <uid> <uid> <uid> <uid> at /ocpi`,
    ),
  );
  expect(error).not.toContain(uid);
  expect(error!.toLowerCase()).not.toContain(uid.toLowerCase());
  expect(error).not.toContain(colons(uid));
}

function expectNotLogged(uid: string) {
  expect(logs.length).toBeGreaterThan(0);
  const text = logs.flat().map(String).join("\n").toLowerCase();
  expect(text).not.toContain(uid.toLowerCase());
}

const owed = () => [...tokens.pushes.values()].map((p) => p.lastError);

describe.each(UIDS)("a token UID of %s", (_, uid) => {
  describe.each(Object.entries(PEERS))("at a %s", (_name, makePeer) => {
    it("is not in an account token push's error, outbox record or log", async () => {
      makePeer();
      const t = await accountToken(uid);
      const [outcome] = await pushToken(
        t,
        { method: "PUT" },
        { tokens, peers, client },
      );
      expectRedacted(outcome.error, uid);
      expect(owed()).toHaveLength(1);
      expectRedacted(owed()[0], uid);

      // The retry job records its own failure over the first.
      for (const p of tokens.pushes.values()) p.lastError = "";
      expect(
        await retryPendingPushes({ tokens, peers, client, now: LATER }),
      ).toMatchObject({ failed: 1 });
      expectRedacted(owed()[0], uid);
      expectNotLogged(uid);
    });

    it("is not in a guest token push's error, outbox record or log", async () => {
      const peer = makePeer();
      const insert = tokens.insertToken.bind(tokens);
      vi.spyOn(tokens, "insertToken").mockImplementation((t) =>
        insert({ ...t, uid }),
      );
      const guest = await guests.createGuest({
        secretHash: "hash",
        clientHash: null,
        now: new Date().toISOString(),
      });
      const { command } = await commands.claim({
        type: "START_SESSION",
        driverRef: `guest:${guest.id}`,
        requestId: "req-000001",
        peerId: peer.id,
        toCountryCode: CPB.countryCode,
        toPartyId: CPB.partyId,
        locationId: "LOC1",
        evseUid: "LOC1-1",
        connectorId: null,
        sessionId: null,
        authorizationReference: crypto.randomUUID(),
        deadlineAt: new Date(Date.now() + 600_000).toISOString(),
      });
      const { token } = await createGuestCharge(
        { guestId: guest.id, commandId: command.id, peer },
        { tokens, guests },
      );
      expect(token.uid).toBe(uid);
      const deps = { tokens, guests, peers, commands, client };

      const before = await pushGuestTokenBeforeStart(
        { commandId: command.id },
        deps,
      );
      expectRedacted(before.outcome?.error, uid);

      await endGuestToken({ commandId: command.id }, deps);
      expect(owed()).toHaveLength(1);
      expectRedacted(owed()[0], uid);

      for (const p of tokens.pushes.values()) p.lastError = "";
      expect(
        await retryPendingPushes({
          tokens,
          peers,
          client,
          now: LATER,
          guestTargets: guestPushTargets({ guests, commands }),
        }),
      ).toMatchObject({ failed: 1 });
      expectRedacted(owed()[0], uid);
      expectNotLogged(uid);
    });
  });

  it("is not in the push errors the admin sees", async () => {
    // The admin looks tokens up in upper case, as we store them.
    const stored = uid.toUpperCase();
    directPeer();
    await accountToken(stored);
    const form = new FormData();
    form.set("uid", uid);
    form.set("type", "APP_USER");
    form.set("intent", "block");
    const state = await changeTokenAction({}, form);
    expect(state.pushes).toHaveLength(1);
    expectRedacted(state.pushes![0].error, stored, "PATCH");
    expectNotLogged(uid);
  });
});

describe("redaction", () => {
  const answer = (status: number, body: unknown) => async () =>
    Response.json(body, { status });
  const request = (uid: string, status: number, body: unknown) =>
    ocpiRequest(
      {
        method: "PUT",
        url: `https://hub.example.test/ocpi/2.2.1/tokens/NL/ABC/${uid}`,
        token: "t",
        tokenUid: uid,
      },
      { transport: answer(status, body), retries: 0 },
    ).catch((e: Error & { details: { request: string } }) => e);

  it("leaves the statuses alone when the UID is the same number", async () => {
    const e = (await request("2004", 404, {
      status_code: 2004,
      timestamp: NOW.toISOString(),
    })) as Error & { details: { request: string } };
    expect(e.message).toBe(
      "PUT hub.example.test/ocpi/2.2.1/tokens/NL/ABC/<uid> failed with OCPI status 2004 (HTTP 404)",
    );
    expect(e.details.request).toBe(
      "PUT hub.example.test/ocpi/2.2.1/tokens/NL/ABC/<uid>",
    );
  });

  it("redacts before the peer's message is shortened", async () => {
    const uid = "65301522901597970891";
    const e = (await request(uid, 400, {
      status_code: 2001,
      status_message: `${"x".repeat(190)} ${uid}`,
      timestamp: NOW.toISOString(),
    })) as Error;
    expect(e.message).not.toContain(uid.slice(0, 8));
  });

  it("covers the URL-encoded and hyphenated forms of a UID", () => {
    expect(redactUid("a/AB%23CD1/b AB#CD1", "AB#CD1")).toBe("a/<uid>/b <uid>");
    expect(redactUid("token 0a1b2c3d-4e5f", "0A1B2C3D4E5F")).toBe(
      "token <uid>",
    );
    expect(redactUid("unchanged", "")).toBe("unchanged");
  });
});
