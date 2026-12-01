import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockCpo, type MockCpo } from "@/lib/mock-cpo";
import { ocpiRequest, type ClientOptions } from "@/lib/ocpi/client";
import { OcpiUnauthorizedError } from "@/lib/ocpi/errors";
import {
  connectToCpo,
  HandshakeError,
  invitePeer,
  rotateCredentials,
} from "@/lib/ocpi/handshake";
import { acceptParty } from "@/lib/ocpi/hub";
import { MAX_CREDENTIALS_ROLES } from "@/lib/ocpi/schema";
import { setPeerStoreForTests } from "@/lib/ocpi/registry";
import {
  MemoryPeerStore,
  PartyClaimedError,
  type Peer,
  type PeerPatch,
  type PeerStore,
} from "@/lib/ocpi/store";
import { claimedParties, trustedParties } from "@/lib/ocpi/parties";
import { hashToken } from "@/lib/ocpi/tokens";
import {
  emspHandler,
  inProcessNetwork,
  installNetwork,
  uninstallNetwork,
  LIVE_ENV,
} from "./support/network";

// Two peers must never hold one party, even when their writes race past the read that
// checks it, and even when every later write fails (so a back-out could not run). The
// store refuses the second write as a whole, so none is needed.

const EMSP_VERSIONS = "https://emsp.example.test/ocpi/versions";
const TAKEN = { countryCode: "YY", partyId: "NEW" };

let store: MemoryPeerStore;
let cpo: MockCpo;
let net: ReturnType<typeof inProcessNetwork>;
const saved = { ...process.env };
const client: ClientOptions = { sleep: vi.fn(async () => {}) };

beforeEach(() => {
  Object.assign(process.env, LIVE_ENV);
  delete process.env.DEMO_MODE;
  store = new MemoryPeerStore();
  net = inProcessNetwork({
    "emsp.example.test": emspHandler,
    "mock-cpo.example.test": (r) => cpo.handle(r),
  });
  cpo = createMockCpo({ transport: net.transport });
  installNetwork(net.transport);
  setPeerStoreForTests(store);
});

afterEach(() => {
  uninstallNetwork();
  setPeerStoreForTests(undefined);
  process.env = { ...saved };
});

const cpoRole = (p: { countryCode: string; partyId: string }) => ({
  role: "CPO" as const,
  business_details: { name: "Other" },
  country_code: p.countryCode,
  party_id: p.partyId,
});

/** A direct CPO peer, registered, holding `party`. */
async function holder(party = TAKEN, label = "Holder") {
  const p = await store.createPeer({ label, direction: "outbound" });
  await store.updatePeer(p.id, {
    status: "registered",
    roles: [cpoRole(party)],
    tokenCiphertext: "v1:x",
    registeredAt: new Date().toISOString(),
  });
  return p;
}

/**
 * The registry the handshake uses, but `during` runs once before the first write that
 * `when` matches: the rival's claim lands between the check and the write. With
 * `afterwards: "fail"` every later write throws, as if the database went away.
 */
function racy(
  when: (patch: PeerPatch) => boolean,
  during: () => Promise<unknown>,
  afterwards: "work" | "fail" = "work",
) {
  let fired = false;
  const wrapped = Object.create(store) as PeerStore;
  wrapped.updatePeer = async (id, patch, ...rest) => {
    if (fired && afterwards === "fail") throw new Error("database down");
    if (!fired && when(patch)) {
      fired = true;
      await during();
    }
    return store.updatePeer(id, patch, ...rest);
  };
  setPeerStoreForTests(wrapped);
  return wrapped;
}

const holders = async (party: { countryCode: string; partyId: string }) =>
  (await store.listPeers()).filter((p) =>
    claimedParties(p).some(
      (c) => c.countryCode === party.countryCode && c.partyId === party.partyId,
    ),
  );

const activeTokens = (peerId: string) =>
  [...store.tokens.values()].filter((t) => !t.revokedAt && t.peerId === peerId);

describe("the store holds a party for one peer only", () => {
  it("refuses a write that gives a peer a party another registered peer holds, and writes nothing", async () => {
    const first = await holder();
    const second = await store.createPeer({
      label: "Second",
      direction: "inbound",
    });
    await expect(
      store.updatePeer(second.id, {
        status: "registered",
        roles: [cpoRole(TAKEN)],
      }),
    ).rejects.toBeInstanceOf(PartyClaimedError);
    expect(await store.getPeer(second.id)).toMatchObject({
      status: "pending",
      roles: [],
      rev: 0,
    });
    expect((await holders(TAKEN)).map((p) => p.id)).toEqual([first.id]);
  });

  it("frees the party when its holder is unregistered, and counts a hub's HUB role and trusted parties only", async () => {
    const first = await holder();
    await store.updatePeer(first.id, { status: "unregistered" });
    const hub = await store.createPeer({ label: "Hub", direction: "outbound" });
    await store.updatePeer(hub.id, {
      status: "registered",
      roles: [
        { ...cpoRole(TAKEN), role: "HUB" as const },
        cpoRole({ countryCode: "YY", partyId: "DEC" }),
      ],
      hubParties: [
        {
          ...TAKEN,
          countryCode: "YY",
          partyId: "OFR",
          status: "offered",
          source: "credentials",
        },
        {
          countryCode: "YY",
          partyId: "TRU",
          status: "trusted",
          source: "admin",
        },
      ],
    });
    // The CPO role a hub declares and an offered party are nobody's claim.
    const other = await store.createPeer({ label: "O", direction: "inbound" });
    for (const id of ["DEC", "OFR"])
      await store.updatePeer(other.id, {
        status: "registered",
        roles: [cpoRole({ countryCode: "YY", partyId: id })],
      });
    // Its own HUB party and its trusted party are held.
    const third = await store.createPeer({ label: "T", direction: "inbound" });
    for (const id of [TAKEN.partyId, "TRU"])
      await expect(
        store.updatePeer(third.id, {
          status: "registered",
          roles: [cpoRole({ countryCode: "YY", partyId: id })],
        }),
      ).rejects.toBeInstanceOf(PartyClaimedError);
  });
});

describe("hub accepts: no back-out is needed, so a failing one cannot leave two holders", () => {
  const hubWith = async (label: string, id: string) => {
    const hub = await store.createPeer({ label, direction: "outbound" });
    await store.updatePeer(hub.id, {
      status: "registered",
      roles: [
        {
          role: "HUB",
          business_details: { name: label },
          country_code: "ZZ",
          party_id: id,
        },
      ],
      tokenCiphertext: "v1:x",
    });
    return hub;
  };

  it("two hubs race to accept one party while every write after the first fails", async () => {
    const a = await hubWith("Hub A", "HBA");
    const b = await hubWith("Hub B", "HBB");
    const wrapped = racy(
      (patch) => !!patch.hubParties,
      () => acceptParty(a.id, TAKEN, { store }),
      "fail",
    );
    await expect(acceptParty(b.id, TAKEN, { store: wrapped })).rejects.toThrow(
      /already trusted through Hub A/,
    );
    expect(trustedParties((await store.getPeer(a.id))!)).toEqual([TAKEN]);
    expect(trustedParties((await store.getPeer(b.id))!)).toEqual([]);
    expect(await holders(TAKEN)).toHaveLength(1);
  });
});

describe("credentials POST", () => {
  it("refuses a party another peer took after the check, writes nothing and keeps Token A", async () => {
    const { peer, tokenA } = await invitePeer({ label: "CPO" }, { store });
    cpo.state.extraRoles.push(cpoRole(TAKEN));
    racy(
      (patch) => patch.status === "registered",
      () => holder(),
    );
    const err = await cpo.registerWith(EMSP_VERSIONS, tokenA).catch((e) => e);
    expect(err).toMatchObject({ httpStatus: 400, statusCode: 2000 });
    expect(await store.getPeer(peer.id)).toMatchObject({
      status: "pending",
      roles: [],
    });
    expect(await holders(TAKEN)).toHaveLength(1);
    // The invitation is as it was: Token A is the only active token and still works.
    expect(activeTokens(peer.id).map((t) => t.scope)).toEqual(["registration"]);
    expect(
      (
        await ocpiRequest(
          { url: EMSP_VERSIONS, token: tokenA },
          { transport: net.transport, retries: 0 },
        )
      ).statusCode,
    ).toBe(1000);
  });

  it("refuses a party another peer already holds, before any write", async () => {
    await holder({ countryCode: "ZZ", partyId: "MCK" });
    const { tokenA } = await invitePeer({ label: "CPO" }, { store });
    const err = await cpo.registerWith(EMSP_VERSIONS, tokenA).catch((e) => e);
    expect(err).toMatchObject({ httpStatus: 400, statusCode: 2000 });
  });

  it("takes credentials with exactly the most roles allowed, and refuses one more", async () => {
    const parties = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        cpoRole({
          countryCode: "YY",
          partyId: `R${i.toString(36).padStart(2, "0").toUpperCase()}`,
        }),
      );
    // The mock's own role is the first of its credentials.
    cpo.state.extraRoles.push(...parties(MAX_CREDENTIALS_ROLES - 1));
    const ok = await invitePeer({ label: "Fifty" }, { store });
    await cpo.registerWith(EMSP_VERSIONS, ok.tokenA);
    expect((await store.getPeer(ok.peer.id))!.roles).toHaveLength(
      MAX_CREDENTIALS_ROLES,
    );

    const cpo3 = createMockCpo({ transport: net.transport });
    cpo = cpo3;
    cpo3.state.extraRoles.push(
      ...parties(MAX_CREDENTIALS_ROLES).map((r) => ({
        ...r,
        party_id: `S${r.party_id.slice(1)}`,
      })),
    );
    const over = await invitePeer({ label: "Fifty-one" }, { store });
    const err = await cpo3
      .registerWith(EMSP_VERSIONS, over.tokenA)
      .catch((e) => e);
    expect(err).toMatchObject({ httpStatus: 400 });
    expect((await store.getPeer(over.peer.id))!.status).toBe("pending");
  });
});

describe("credentials PUT", () => {
  it("a PUT that loses the race keeps the peer's old token and roles", async () => {
    const invite = await invitePeer({ label: "CPO" }, { store });
    await cpo.registerWith(EMSP_VERSIONS, invite.tokenA);
    const oldC = cpo.state.emsp!.token;
    const before = (await store.getPeer(invite.peer.id))!;
    cpo.state.extraRoles.push(cpoRole(TAKEN));
    racy(
      (patch) => !!patch.roles,
      () => holder(),
    );
    const err = await cpo.updateCredentials().catch((e) => e);
    expect(err).toMatchObject({ httpStatus: 400, statusCode: 2000 });
    // Not locked out: its token still works, it is the only active one, and what we
    // stored of it is unchanged.
    expect(
      (
        await ocpiRequest(
          { url: EMSP_VERSIONS, token: oldC },
          { transport: net.transport, retries: 0 },
        )
      ).statusCode,
    ).toBe(1000);
    expect(activeTokens(invite.peer.id)).toHaveLength(1);
    expect(await store.findToken(hashToken(oldC))).not.toBeNull();
    const after = (await store.getPeer(invite.peer.id))!;
    expect(after.roles).toEqual(before.roles);
    expect(after.tokenCiphertext).toBe(before.tokenCiphertext);
    expect(await holders(TAKEN)).toHaveLength(1);
  });

  it("a PUT that wins keeps the old token only until it is answered, and the old one stops working", async () => {
    const invite = await invitePeer({ label: "CPO" }, { store });
    await cpo.registerWith(EMSP_VERSIONS, invite.tokenA);
    const oldC = cpo.state.emsp!.token;
    const updated = await cpo.updateCredentials();
    await expect(
      ocpiRequest(
        { url: EMSP_VERSIONS, token: oldC },
        { transport: net.transport, retries: 0 },
      ),
    ).rejects.toBeInstanceOf(OcpiUnauthorizedError);
    expect(activeTokens(invite.peer.id)).toHaveLength(1);
    expect(await store.findToken(hashToken(updated.token))).not.toBeNull();
  });

  it("refuses a PUT for a party another peer already holds, before any write", async () => {
    const invite = await invitePeer({ label: "CPO" }, { store });
    await cpo.registerWith(EMSP_VERSIONS, invite.tokenA);
    await holder();
    cpo.state.extraRoles.push(cpoRole(TAKEN));
    const err = await cpo.updateCredentials().catch((e) => e);
    expect(err).toMatchObject({ httpStatus: 400, statusCode: 2000 });
    expect(activeTokens(invite.peer.id)).toHaveLength(1);
  });
});

describe("rotation", () => {
  const connect = async () =>
    connectToCpo(
      {
        label: "Mock CPO",
        versionsUrl: cpo.urls.versions,
        tokenA: cpo.issueTokenA(),
      },
      { store, client },
    );

  it("refuses new roles another peer already holds, stores the new token and keeps the old roles", async () => {
    const peer = await connect();
    await holder();
    cpo.state.extraRoles.push(cpoRole(TAKEN));
    await expect(rotateCredentials(peer.id, { store, client })).rejects.toThrow(
      /new roles were refused/,
    );
    const after = (await store.getPeer(peer.id))!;
    expect(after.roles).toEqual(peer.roles);
    expect(after.tokenCiphertext).not.toBe(peer.tokenCiphertext);
    expect(await holders(TAKEN)).toHaveLength(1);
  });

  it("when a rival takes the party between the check and the write, the write is refused whole and the new token is still stored", async () => {
    const peer = await connect();
    cpo.state.extraRoles.push(cpoRole(TAKEN));
    const wrapped = racy(
      (patch) => !!patch.tokenCiphertext,
      () => holder(),
    );
    await expect(
      rotateCredentials(peer.id, { store: wrapped, client }),
    ).rejects.toThrow(/new roles were refused/);
    const after = (await store.getPeer(peer.id))!;
    expect(after.roles).toEqual(peer.roles);
    expect(after.tokenCiphertext).not.toBe(peer.tokenCiphertext);
    expect(after.status).toBe("registered");
    expect(await holders(TAKEN)).toHaveLength(1);
    // The CPO only knows the new token, and we hold it.
    expect(activeTokens(peer.id)).toHaveLength(1);
  });

  it("rotates normally when the roles are unchanged", async () => {
    const peer = await connect();
    const rotated = await rotateCredentials(peer.id, { store, client });
    expect(rotated.roles).toEqual(peer.roles);
    expect(rotated.tokenCiphertext).not.toBe(peer.tokenCiphertext);
  });
});

describe("registering at a CPO", () => {
  it("a party taken between the check and the write fails the registration and unregisters at the CPO", async () => {
    const wrapped = racy(
      (patch) => patch.status === "registered",
      () => holder({ countryCode: "ZZ", partyId: "MCK" }),
    );
    await expect(
      connectToCpo(
        {
          label: "Mock CPO",
          versionsUrl: cpo.urls.versions,
          tokenA: cpo.issueTokenA(),
        },
        { store: wrapped, client },
      ),
    ).rejects.toBeInstanceOf(HandshakeError);
    const peers = await store.listPeers();
    const mine = peers.find((p) => p.label === "Mock CPO")! as Peer;
    expect(mine.status).toBe("failed");
    expect(mine.roles).toEqual([]);
    expect(cpo.state.emsp).toBeUndefined();
  });
});
