"use server";

import {
  connectToCpo,
  HandshakeError,
  invitePeer,
  rotateCredentials,
  unregisterPeer,
} from "@/lib/ocpi/handshake";
import {
  explainMessage,
  explainStatus,
  type TokenContext,
} from "@/lib/admin/errors";
import { DEMO_PEER_ID, locationStore } from "@/lib/locations/registry";
import type { SyncKey, SyncModule, SyncState } from "@/lib/locations/store";
import {
  pullTargets,
  syncKey,
  syncPeer,
  SyncError,
  type SyncReport,
} from "@/lib/locations/sync";
import {
  acceptParty,
  dismissRefusal,
  offerFromHub,
  removeParty,
  setHubPushMode,
} from "@/lib/ocpi/hub";
import { isCpoParty, isHubPeer, trustedParties } from "@/lib/ocpi/parties";
import { MIGRATION_PENDING, NO_TRUSTED_PARTY } from "./peer-view";
import { peerStore } from "@/lib/ocpi/registry";
import type {
  HubParty,
  HubPushMode,
  HubRefusal,
  Peer,
  PeerStore,
} from "@/lib/ocpi/store";
import { refusalListFull } from "@/lib/ocpi/store";
import {
  guestPushChoice,
  saveGuestTokenSettings,
  type GuestPushChoice,
  type GuestTokenTypeChoice,
} from "@/lib/guests/peer-settings";
import { logText } from "@/lib/server/log-error";
import { assertLive, isDemo } from "@/lib/server/demo";
import { ABSENT_CODES, DatabaseRequestError } from "@/lib/server/supabase-rest";
import { databaseCheck } from "@/lib/setup/database";
import { tokenStore } from "@/lib/tokens/registry";
import { asAdmin as gate, field } from "@/lib/server/admin-action";

/** The last pull of one module from a peer. */
export type ModuleSync = {
  /** The module; behind a hub 'module@CC-PID' of the party pulled. */
  module: SyncKey;
  /** When the last pull ended, ok or not; null: never pulled. */
  lastPullAt: string | null;
  lastFullSyncAt: string | null;
  ok: boolean | null;
  items: number;
  invalid: number;
  /** Failed pulls in a row, when the last one failed. */
  failures?: number;
  /** The request ID of the last failed pull's request, to give the CPO. */
  requestId?: string;
  /** A pull is running, or stopped part way (the next pull resumes it). */
  running: boolean;
  error?: string;
  code?: string;
  nextStep?: string;
};

/** A peer as the admin web shows it: no token, no ciphertext. */
export type PeerSummary = {
  id: string;
  label: string;
  direction: Peer["direction"];
  status: Peer["status"];
  versionsUrl: string | null;
  parties: string[];
  /** A roaming hub: the parties behind it and whether the operator trusts them. */
  hub?: {
    parties: HubParty[];
    pushMode: HubPushMode;
    /** The hub's version details have a hubclientinfo Sender: it publishes a list of parties. */
    listsParties: boolean;
    /**
     * Parties not trusted behind the hub whose pushes were refused, seen most recently
     * first (lib/ocpi/refusals.ts). Only in the peer list; a party trusted since is left
     * out. Empty when the 202611240002 migration is not applied yet.
     */
    refused?: HubRefusal[];
    /**
     * The refused list holds its maximum of parties, all seen in the last 24 hours, so
     * new refused parties are dropped until a row is accepted or dismissed.
     */
    refusedFull?: boolean;
  };
  modules: string[];
  registeredAt: string | null;
  /** The peer's revision: the compare-and-set token of a settings save. */
  rev: number;
  /** How a guest charge's one-time token reaches this peer (lib/guests/peer-settings.ts). */
  guestToken: { push: GuestPushChoice; type: GuestTokenTypeChoice };
  /** Per module this server pulls; only in the peer list. */
  sync?: ModuleSync[];
  demo?: boolean;
};

const SYNC_MODULES: SyncModule[] = ["locations", "tariffs", "sessions", "cdrs"];

function moduleSync(module: SyncKey, s: SyncState | null): ModuleSync {
  const r = s?.lastResult ?? null;
  const failed = r && !r.ok;
  const help = failed
    ? (explainStatus(r.statusCode, r.httpStatus, "permanent") ??
      explainMessage(r.error ?? "", "permanent"))
    : null;
  return {
    module,
    lastPullAt: r?.finishedAt ?? null,
    lastFullSyncAt: s?.lastFullSyncAt ?? null,
    ok: r ? r.ok : null,
    items: r?.items ?? 0,
    invalid: r?.invalid ?? 0,
    running: Boolean(s?.run),
    ...(failed && { failures: r.failures ?? 1 }),
    ...(failed && r.requestId && { requestId: r.requestId }),
    ...(failed && {
      error: r.error ?? "The pull failed.",
      code: help!.code,
      nextStep: help!.nextStep,
    }),
  };
}

/** The demo's built-in mock CPO: never pulled over the network. */
const DEMO_PEER: PeerSummary = {
  id: DEMO_PEER_ID,
  label: "Mock CPO (demo, built in)",
  direction: "outbound",
  status: "registered",
  versionsUrl: null,
  parties: ["CPO ZZ-MCK (Mock CPO)"],
  modules: ["cdrs", "locations", "sessions", "tariffs"],
  registeredAt: null,
  rev: 0,
  guestToken: { push: "follow", type: "AD_HOC_USER" },
  demo: true,
};

export type ActionState = {
  ok?: boolean;
  message?: string;
  code?: string;
  nextStep?: string;
  peer?: PeerSummary;
  peers?: PeerSummary[];
  /** Shown once, right after an invitation. Only its hash is stored. */
  tokenA?: string;
  versionsUrl?: string;
  /** When the Token A stops working. */
  expiresAt?: string;
};

function summary(p: Peer): PeerSummary {
  return {
    id: p.id,
    label: p.label,
    direction: p.direction,
    status: p.status,
    versionsUrl: p.versionsUrl,
    // A hub's own CPO roles are only offers (see the hub's party list).
    parties: p.roles.map(
      (r) =>
        `${r.role} ${r.country_code}-${r.party_id} (${r.business_details.name})${isHubPeer(p) && r.role === "CPO" ? " declared by the hub, not trusted" : ""}`,
    ),
    ...(isHubPeer(p) && {
      hub: {
        parties: p.hubParties,
        pushMode: p.hubPushMode,
        listsParties: p.endpoints.some(
          (e) => e.identifier === "hubclientinfo" && e.role === "SENDER",
        ),
      },
    }),
    modules: [...new Set(p.endpoints.map((e) => e.identifier))].sort(),
    registeredAt: p.registeredAt,
    rev: p.rev,
    guestToken: {
      push: guestPushChoice(p),
      type: p.guestTokenType ?? "AD_HOC_USER",
    },
  };
}

/** Runs `fn` only for an admin; handshake and pull errors carry their own text. */
function asAdmin(
  form: FormData,
  fn: () => Promise<ActionState>,
  token: TokenContext = "permanent",
): Promise<ActionState> {
  return gate(form, fn, {
    shown: (e) => e instanceof HandshakeError || e instanceof SyncError,
    fallback: "Something went wrong. Check the peer list before trying again.",
    what: "peer",
    token,
  });
}

/** We register at a CPO, from its versions URL and the Token A it gave us. */
export async function connectPeerAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  return asAdmin(
    form,
    async () => {
      const peer = await connectToCpo(
        {
          label: field(form, "label"),
          versionsUrl: field(form, "versionsUrl"),
          tokenA: field(form, "tokenA"),
        },
        { store: peerStore(), actor: "admin" },
      );
      return {
        ok: true,
        message: `Registered at ${peer.label}.`,
        peer: summary(peer),
      };
    },
    "one-time",
  );
}

/** A CPO will register with us: issue its Token A. */
export async function invitePeerAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  return asAdmin(form, async () => {
    const { peer, tokenA, versionsUrl, expiresAt } = await invitePeer(
      { label: field(form, "label") },
      { store: peerStore(), actor: "admin" },
    );
    return {
      ok: true,
      message: `Invitation for ${peer.label} created. Send the CPO this versions URL and Token A over a secure channel. The token is shown only once and works until ${expiresAt}.`,
      peer: summary(peer),
      tokenA,
      versionsUrl,
      expiresAt,
    };
  });
}

/** Rotate tokens with, or unregister from, a peer. */
export async function managePeerAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  return asAdmin(form, async () => {
    const id = field(form, "peerId").trim();
    if (!/^[0-9a-f-]{36}$/i.test(id))
      return { ok: false, message: "Peer ID must be a UUID." };
    const deps = { store: peerStore(), actor: "admin" };
    if (field(form, "intent") === "rotate") {
      const peer = await rotateCredentials(id, deps);
      return {
        ok: true,
        message: `Tokens rotated with ${peer.label}.`,
        peer: summary(peer),
      };
    }
    if (field(form, "intent") === "unregister") {
      const peer = await unregisterPeer(id, deps);
      return {
        ok: true,
        message: `Unregistered ${peer.label}.`,
        peer: summary(peer),
      };
    }
    return { ok: false, message: "Unknown action." };
  });
}

/**
 * A hub's refused parties that are still not trusted. A read that fails (the table is
 * not there before its migration) shows none rather than failing the peer list.
 */
async function refusedOf(
  store: PeerStore,
  p: Peer,
): Promise<{ refused: HubRefusal[]; full: boolean }> {
  if (!isHubPeer(p)) return { refused: [], full: false };
  try {
    const rows = await store.listRefusals(p.id);
    // Full is read from every row the hub holds, also one trusted since.
    return {
      refused: rows.filter((r) => !isCpoParty(p, r)),
      full: refusalListFull(rows, Date.now()),
    };
  } catch (e) {
    if (!(
      e instanceof DatabaseRequestError &&
      e.code !== null &&
      ABSENT_CODES.has(e.code)
    ))
      console.error(
        `Reading the refused pushes of peer ${p.id} failed: ${logText(e)}`,
      );
    return { refused: [], full: false };
  }
}

/** Every peer, with the last pull and its error per module, for the admin. */
export async function listPeersAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  return asAdmin(form, async () => {
    const locations = locationStore();
    const store = peerStore();
    const peers: PeerSummary[] = await Promise.all(
      (await store.listPeers()).map(async (p) => {
        const s = summary(p);
        if (s.hub) {
          const { refused, full } = await refusedOf(store, p);
          s.hub.refused = refused;
          if (full) s.hub.refusedFull = true;
        }
        return {
          ...s,
          sync: await Promise.all(
            SYNC_MODULES.flatMap((m) =>
              pullTargets(p).map(async (party) => {
                const key = syncKey(m, party);
                return moduleSync(key, await locations.getSyncState(p.id, key));
              }),
            ),
          ),
        };
      }),
    );
    if (isDemo()) peers.unshift(DEMO_PEER);
    const failing = peers.filter((p) => p.sync?.some((m) => m.ok === false));
    return {
      ok: true,
      peers,
      message: `${peers.length} peer(s)${failing.length ? `; ${failing.length} with a failed pull (see below)` : ""}.`,
    };
  });
}

const describeSync = (r: SyncReport) =>
  `${r.module}${r.party ? ` of ${r.party.countryCode}-${r.party.partyId}` : ""}: ${r.items} stored${r.invalid ? `, ${r.invalid} invalid skipped` : ""}${r.removed ? `, ${r.removed} removed` : ""}${r.complete ? "" : " (more pages left: pull again to continue)"}`;

/**
 * Pulls a registered peer's tariffs, then its locations: changes since the last pull,
 * or everything with intent "full".
 */
export async function syncPeerAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  return asAdmin(form, async () => {
    const id = field(form, "peerId").trim();
    if (!/^[0-9a-f-]{36}$/i.test(id))
      return { ok: false, message: "Peer ID must be a UUID." };
    assertLive("pull locations and tariffs from a CPO");
    const mode = field(form, "intent") === "full" ? "full" : "auto";
    const deps = { peers: peerStore(), locations: locationStore() };
    const peer = await deps.peers.getPeer(id);
    if (!peer) return { ok: false, message: "No such peer." };
    const reports: SyncReport[] = [];
    if (isHubPeer(peer) && !trustedParties(peer).length)
      return {
        ok: false,
        message: `No party behind ${peer.label} is trusted yet, so there is nothing to pull from.`,
        code: NO_TRUSTED_PARTY,
        nextStep:
          "Accept a party your hub contact gave you, in the form below, then pull again.",
      };
    for (const module of ["tariffs", "locations"] as const)
      if (
        peer.endpoints.some(
          (e) => e.identifier === module && e.role === "SENDER",
        )
      )
        for (const party of pullTargets(peer))
          reports.push(await syncPeer(id, module, deps, { mode, party }));
    if (!reports.length)
      return {
        ok: false,
        message: `${peer.label} has no locations or tariffs Sender endpoint.`,
      };
    return {
      ok: true,
      message: `Pulled from ${peer.label}. ${reports.map(describeSync).join("; ")}.`,
    };
  });
}

/** The caches a hub party filled: dropped when the operator stops trusting it. */
async function purgeParty(
  peerId: string,
  party: { countryCode: string; partyId: string },
) {
  const store = locationStore();
  const until = new Date(Date.now() + 60_000).toISOString();
  await store.pruneLocations(peerId, until, party);
  await store.pruneTariffs(peerId, until, party);
}

/**
 * The answer when a save fails because the database lacks a migration: the files
 * Setup's database check names as pending, and where to read more.
 */
async function pendingMigration(): Promise<ActionState> {
  const pending = await databaseCheck({ fresh: true })
    .then((c) => c.pending)
    .catch(() => []);
  return {
    ok: false,
    message: `The Send tokens setting cannot be saved yet: a database migration is pending${pending.length ? ` (${pending.join(", ")})` : ""}.`,
    code: MIGRATION_PENDING,
    nextStep:
      "Apply the pending migration (Setup, stop 2, shows which one), then choose again.",
  };
}

/**
 * The CPO parties behind a roaming hub: accept one (a new one, or one the hub offered),
 * stop trusting one, or read the hub's client list for parties to offer; or set how
 * tokens are pushed to the hub (`push_mode`). Until a party is accepted we pull nothing
 * from it, send it no command and accept nothing from it. Token pushes go to trusted
 * parties only in per-party mode; in hub mode the hub decides who receives them.
 */
export async function hubPartyAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  return asAdmin(form, async () => {
    const id = field(form, "peerId").trim();
    if (!/^[0-9a-f-]{36}$/i.test(id))
      return { ok: false, message: "Peer ID must be a UUID." };
    const deps = { store: peerStore(), actor: "admin" };
    const intent = field(form, "intent");
    if (intent === "push_mode") {
      const mode = field(form, "mode") as HubPushMode;
      let saved: Awaited<ReturnType<typeof setHubPushMode>>;
      try {
        saved = await setHubPushMode(id, mode, deps);
      } catch (e) {
        if (
          e instanceof DatabaseRequestError &&
          e.code !== null &&
          ABSENT_CODES.has(e.code)
        )
          return pendingMigration();
        throw e;
      }
      const { peer, owed, changed } = saved;
      return {
        ok: true,
        message: !changed
          ? `${peer.label} already pushes this way.`
          : mode === "hub"
            ? `Tokens now go to ${peer.label}'s own party, in one push; the hub decides who receives them. ${owed} token(s), blocked ones too, queued so the hub gets each one's current state once.`
            : `Tokens now go to each trusted party behind ${peer.label}, one push each.`,
        peer: summary(peer),
      };
    }
    if (intent === "offer") {
      const { peer, offered } = await offerFromHub(id, deps);
      return {
        ok: true,
        message: `${offered} new party(ies) offered by ${peer.label}. Accept the ones you trust.`,
        peer: summary(peer),
      };
    }
    const party = {
      countryCode: field(form, "countryCode"),
      partyId: field(form, "partyId"),
    };
    if (intent === "accept") {
      const peer = await acceptParty(
        id,
        { ...party, name: field(form, "name") },
        deps,
      );
      return {
        ok: true,
        message: `${party.countryCode.toUpperCase()}-${party.partyId.toUpperCase()} is trusted through ${peer.label}.`,
        peer: summary(peer),
      };
    }
    if (intent === "dismiss") {
      let done: Awaited<ReturnType<typeof dismissRefusal>>;
      try {
        done = await dismissRefusal(id, party, deps);
      } catch (e) {
        if (
          e instanceof DatabaseRequestError &&
          e.code !== null &&
          ABSENT_CODES.has(e.code)
        )
          return pendingMigration();
        throw e;
      }
      const { peer, dismissed } = done;
      const name = `${party.countryCode.toUpperCase()}-${party.partyId.toUpperCase()}`;
      return {
        ok: true,
        message: dismissed
          ? `Dismissed the refused pushes of ${name} at ${peer.label}. It is still not trusted; a new refused push lists it again.`
          : `${name} is not in the refused list of ${peer.label} (already dismissed, or accepted). Nothing changed.`,
        peer: summary(peer),
      };
    }
    if (intent === "remove") {
      const peer = await removeParty(id, party, {
        ...deps,
        purge: purgeParty,
      });
      return {
        ok: true,
        message: `Removed ${party.countryCode.toUpperCase()}-${party.partyId.toUpperCase()} from ${peer.label}.`,
        peer: summary(peer),
      };
    }
    return { ok: false, message: "Unknown action." };
  });
}

/**
 * Saves a peer's two guest token settings (Amendment 1a, section 4): whether a guest
 * charge's one-time token is pushed to the peer before the start, and its type. A
 * compare-and-set on the revision the page showed (`rev`), audited with the old and new
 * values. A change applies to later guest charges only.
 */
export async function guestTokenAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  return asAdmin(form, async () => {
    const id = field(form, "peerId").trim();
    if (!/^[0-9a-f-]{36}$/i.test(id))
      return { ok: false, message: "Peer ID must be a UUID." };
    let saved: Awaited<ReturnType<typeof saveGuestTokenSettings>>;
    try {
      saved = await saveGuestTokenSettings(
        {
          peerId: id,
          rev: Number(field(form, "rev")),
          push: field(form, "push"),
          type: field(form, "type"),
        },
        { store: peerStore(), actor: "admin" },
      );
    } catch (e) {
      if (
        e instanceof DatabaseRequestError &&
        e.code !== null &&
        ABSENT_CODES.has(e.code)
      ) {
        const pending = await databaseCheck({ fresh: true })
          .then((c) => c.pending)
          .catch(() => []);
        return {
          ok: false,
          message: `The guest token settings cannot be saved yet: a database migration is pending${pending.length ? ` (${pending.join(", ")})` : ""}.`,
          code: MIGRATION_PENDING,
          nextStep:
            "Apply the pending migration (Setup, stop 2, shows which one), then save again.",
        };
      }
      throw e;
    }
    if (!saved.ok)
      return {
        ok: false,
        message:
          saved.error === "changed"
            ? "The peer changed since this page read it. Nothing was saved; look again and save."
            : "Choose a push setting and a token type.",
      };
    return {
      ok: true,
      message: `Guest token settings saved for ${saved.peer.label}. They apply to guest charges made from now on.`,
      peer: summary(saved.peer),
    };
  });
}
