import "server-only";
import { randomUUID } from "node:crypto";
import type { CommandStatus } from "@/lib/commands/store";
import type { PaymentStatus } from "@/lib/payments/store";
import type { GuestPushRoute } from "@/lib/tokens/push";

/**
 * Guests, their charges and the guest charging setting (emsp_guests,
 * emsp_guest_charges, emsp_guest_settings; migration 202612020001).
 *
 * A guest is a principal the server makes, not an account: an ID, a hashed secret and
 * one charge row per START_SESSION. Every read of a charge for a guest names the guest
 * (`getCharge(guestId, commandId)`), so another guest's charge is simply not found: a 404.
 */
export type Guest = {
  id: string;
  /** SHA-256 of the secret (secret.ts). Null once retention cleared it. */
  secretHash: string | null;
  clientHash: string | null;
  createdAt: string;
  lastSeenAt: string;
  secretClearedAt: string | null;
};

/** AD_HOC_USER by default; APP_USER at a roaming hub that refuses AD_HOC_USER. */
export type GuestTokenType = "AD_HOC_USER" | "APP_USER";

/** How a guest token is pushed to its start's peer: fixed on the charge (push.ts). */
export type { GuestPushRoute };

export type GuestCharge = {
  /** The START_SESSION command: also the charge's ID. */
  commandId: string;
  guestId: string;
  /** The charge's own one-time token, made with the charge. */
  tokenId: string;
  tokenType: GuestTokenType;
  /** Whether the token is pushed to the peer before the start: fixed at the first step. */
  tokenPushRequired: boolean;
  /** How it is pushed; null when it is not. */
  tokenPushRoute: GuestPushRoute | null;
  /**
   * Set before the first attempt of the push before the start. From then on every
   * change of the token is owed to the start's peer, by tokenPushRoute.
   */
  tokenPushAt: string | null;
  /** When a push before the start was accepted. */
  tokenPushedAt: string | null;
  email: string | null;
  emailSends: number;
  linkVersion: number;
  /** "Turn the link off": no link works until the guest asks for a new one. */
  linkOff: boolean;
  /** Problems reported from this charge. */
  problemReports: number;
  priceShown: Record<string, unknown> | null;
  consentAt: string | null;
  cardStepId: string | null;
  cardStepEndedAt: string | null;
  declines: number;
  fingerprintHash: string | null;
  clientHash: string | null;
  endReason: string | null;
  agreementVersion: string | null;
  agreedAt: string | null;
  agreedMaxRest: number | null;
  createdAt: string;
  updatedAt: string;
};

export type NewGuestCharge = Pick<
  GuestCharge,
  | "commandId"
  | "guestId"
  | "tokenId"
  | "tokenType"
  | "tokenPushRequired"
  | "tokenPushRoute"
> &
  Partial<
    Pick<
      GuestCharge,
      | "email"
      | "priceShown"
      | "consentAt"
      | "clientHash"
      | "agreementVersion"
      | "agreedAt"
      | "agreedMaxRest"
    >
  >;

/** What the start and the card step change on a charge after it is made. */
export type GuestChargePatch = Partial<
  Pick<
    GuestCharge,
    "cardStepId" | "cardStepEndedAt" | "endReason" | "fingerprintHash"
  >
>;

/** The counts a guest start is checked against (emsp_guest_start_counts). */
export type GuestStartCounts = {
  guestHour: number;
  guestDay: number;
  clientHour: number;
  clientDay: number;
  /** Card steps at this connector that ended unpaid in the last hour. */
  connectorUnpaidHour: number;
  totalHour: number;
  /** The guest's card steps that ended declined or abandoned in the last day. */
  guestFailedDay: number;
  clientFailedDay: number;
  /** Declines across all guests in the last 15 minutes (the circuit breaker). */
  declinesRecent: number;
};

/** Why a subject is blocked from guest charging (emsp_guest_blocks.reason). */
export type GuestBlockReason =
  "admin" | "above_hold" | "rest_refused" | "dispute";
export type GuestBlockKind = "card" | "client" | "guest";

export type GuestBlock = {
  id: string;
  kind: GuestBlockKind;
  /** A keyed hash (card, client) or the guest's ID. */
  subject: string;
  reason: GuestBlockReason;
  paymentId: string | null;
  actor: string;
  createdAt: string;
  liftedAt: string | null;
};

/**
 * Whose count an email is claimed against (emsp_guest_claim_email): a link email, a
 * copy of the receipt, or one an admin sends.
 */
export type GuestEmailKind = "link" | "copy" | "support";

export type GuestEmailClaim = {
  commandId: string;
  kind: GuestEmailKind;
  /** The keyed hash of the address. */
  addressHash: string;
  now: string;
  /** For `link`: over the charge's life. Else in the last day. */
  perCharge: number;
  /** In the last day, within the kind. */
  perAddress: number;
  /** In the last hour, within the kind. */
  total: number;
};

export type GuestEmailOutcome =
  "ok" | "charge" | "address" | "total" | "not_found";

/** The end reasons of a card step that count as declined or abandoned. */
export const FAILED_STEP_REASONS = ["card_declined", "card_step_expired"];

/**
 * What the memory store reads of the other stores, for the counts and the token sweep
 * the database does with joins. Unset: those parts count nothing.
 */
export type MemoryGuestLinks = {
  command?: (id: string) =>
    | {
        status: CommandStatus;
        peerId: string;
        locationId: string | null;
        evseUid: string | null;
        connectorId: string | null;
      }
    | undefined;
  paymentStatus?: (commandId: string) => PaymentStatus | undefined;
  tokenActive?: (tokenId: string) => boolean;
};

/** Amendment 1, section 2. */
export const SETTLEMENT_MODES = [
  "stop_at_hold",
  "charge_rest",
  "cover_rest",
] as const;
export type SettlementMode = (typeof SETTLEMENT_MODES)[number];
export const isSettlementMode = (v: unknown): v is SettlementMode =>
  (SETTLEMENT_MODES as readonly unknown[]).includes(v);

/** The session limit's multiple of the hold: 2 to 5, default 3 (A2, A11). */
export const LIMIT_MULTIPLE_MIN = 2;
export const LIMIT_MULTIPLE_MAX = 5;
export const LIMIT_MULTIPLE_DEFAULT = 3;

export type GuestSettings = {
  /** Null until an admin saves one: guest charging is not on until then. */
  settlementMode: SettlementMode | null;
  limitMultiple: number;
  /** The compare-and-set token: raised by every save. */
  rev: number;
  savedAt: string | null;
  savedBy: string | null;
};

export type RetentionReport = {
  /** False when the pass ran less than 23 hours ago: it runs once a day. */
  ran: boolean;
  guestsDeleted: number;
  secretsCleared: number;
  emailsCleared: number;
  clientHashesCleared: number;
  fingerprintsCleared: number;
};

export interface GuestStore {
  createGuest(input: {
    secretHash: string;
    clientHash: string | null;
    now: string;
  }): Promise<Guest>;
  getGuest(id: string): Promise<Guest | null>;
  /** The guest whose secret hashes to `secretHash`; null for none (or a cleared one). */
  findBySecretHash(secretHash: string): Promise<Guest | null>;
  /** Records that the guest was seen (at most once an hour is enough). */
  seen(id: string, now: string): Promise<void>;
  /**
   * Guests made since `since`: in total, and by this client (0 without one). Each count
   * stops at `max`.
   */
  countNewGuests(
    since: string,
    clientHash: string | null,
    max: number,
  ): Promise<{ total: number; client: number }>;

  /** Null when the command has a charge already. */
  insertCharge(c: NewGuestCharge, now: string): Promise<GuestCharge | null>;
  /**
   * Records, before the first attempt, that the charge's token is about to be pushed to
   * its peer (the first time only; later calls keep it). From then on every change of
   * the token is owed to that peer.
   */
  markTokenPushAttempt(commandId: string, now: string): Promise<void>;
  /** Records that the charge's token was pushed to its peer before the start. */
  markTokenPushed(commandId: string, now: string): Promise<void>;
  /** The guest's own charge; null for another guest's (answer 404). */
  getCharge(guestId: string, commandId: string): Promise<GuestCharge | null>;
  /** A charge by its ID alone: for the server's own checks and link holders only. */
  getChargeById(commandId: string): Promise<GuestCharge | null>;
  getChargeByToken(tokenId: string): Promise<GuestCharge | null>;
  /** The guest's charges, newest first. */
  listCharges(guestId: string, limit: number): Promise<GuestCharge[]>;
  /**
   * The charges made with one card (by the keyed hash of its fingerprint), newest
   * first. A charge whose hash the retention pass has cleared is not among them.
   */
  listChargesOfCard(
    fingerprintHash: string,
    limit: number,
  ): Promise<GuestCharge[]>;
  /**
   * Changes a charge's card step fields. With `ifCardStepOpen`, only while its card step
   * has not ended. Null when nothing changed.
   */
  updateCharge(
    commandId: string,
    patch: GuestChargePatch,
    now: string,
    opts?: { ifCardStepOpen?: boolean },
  ): Promise<GuestCharge | null>;
  /** Charges whose card step has not ended, oldest first: for the minute sweep. */
  listOpenCardSteps(limit: number): Promise<GuestCharge[]>;
  /** The counts of emsp_guest_start_counts. */
  startCounts(input: {
    now: string;
    guestId: string;
    clientHash: string | null;
    peerId: string;
    locationId: string;
    evseUid: string | null;
    connectorId: string | null;
  }): Promise<GuestStartCounts>;
  /** Records one decline of a charge's card step; its declines so far, null if unknown. */
  recordDecline(commandId: string, now: string): Promise<number | null>;
  /** True when a block is in force for any of these subjects. */
  blocked(
    subjects: { kind: GuestBlockKind; subject: string }[],
  ): Promise<boolean>;
  /** Blocks a subject unless a block is in force already; true when this made it. */
  block(input: {
    kind: GuestBlockKind;
    subject: string;
    reason: GuestBlockReason;
    paymentId: string | null;
    actor: string;
  }): Promise<boolean>;
  /** The blocks in force, oldest first. */
  listBlocks(limit: number): Promise<GuestBlock[]>;
  /** The blocks in force that were made for this payment, oldest first. */
  listBlocksOfPayment(paymentId: string): Promise<GuestBlock[]>;
  /** Lifts a block in force; null when there is none with this ID. */
  liftBlock(id: string, actor: string, now: string): Promise<GuestBlock | null>;
  /** Saves the charge's email address (typed by its guest); null for no such charge. */
  setEmail(
    commandId: string,
    email: string,
    now: string,
  ): Promise<GuestCharge | null>;
  /**
   * Raises the charge's link version (every older link stops) and sets whether the link
   * is off, only while the version is still `expectedVersion`. Null otherwise.
   */
  changeLink(
    commandId: string,
    expectedVersion: number,
    off: boolean,
    now: string,
  ): Promise<GuestCharge | null>;
  /** Claims one email before it is sent: the caps, counted in one step. */
  claimEmail(claim: GuestEmailClaim): Promise<GuestEmailOutcome>;
  /** Counts one problem report against a charge; false once it has had `max`. */
  claimReport(commandId: string, max: number, now: string): Promise<boolean>;
  /** Charges made in [from, to), newest first. */
  listChargesBetween(
    from: string,
    to: string,
    limit: number,
  ): Promise<GuestCharge[]>;
  /** Charges whose token is still active though the charge is final (command IDs). */
  listTokensToEnd(limit: number): Promise<string[]>;

  getSettings(): Promise<GuestSettings>;
  /** Compare-and-set on `rev`, audited in the same write. Null when `rev` has moved. */
  saveSettings(input: {
    rev: number;
    mode: SettlementMode;
    limitMultiple: number;
    actor: string;
  }): Promise<GuestSettings | null>;

  /**
   * The retention pass (README, Retention), once a day: `ran: false` within 23 hours of
   * the last run. Null on a database without the guest tables yet (the 202612020001
   * migration not run): nothing to keep or clear.
   */
  retention(now: string): Promise<RetentionReport | null>;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ms = (iso: string) => Date.parse(iso);

export function validLimitMultiple(n: unknown): n is number {
  return (
    typeof n === "number" &&
    Number.isInteger(n) &&
    n >= LIMIT_MULTIPLE_MIN &&
    n <= LIMIT_MULTIPLE_MAX
  );
}

/**
 * Guests in memory: for demo mode (nothing persists) and for tests. Its retention pass
 * covers what it can see on its own (guests without charges, client hashes, card
 * fingerprints); the pass that reads payments and commands is the database's.
 */
export class MemoryGuestStore implements GuestStore {
  readonly guests = new Map<string, Guest>();
  readonly charges = new Map<string, GuestCharge>();
  settings: GuestSettings = {
    settlementMode: null,
    limitMultiple: LIMIT_MULTIPLE_DEFAULT,
    rev: 0,
    savedAt: null,
    savedBy: null,
  };
  /** When the retention pass last ran. */
  retentionRanAt: string | null = null;
  /** The audit rows saveSettings wrote, for tests. */
  readonly audits: { actor: string; from: unknown; to: unknown }[] = [];
  readonly blocks: (GuestBlock & { liftedBy: string | null })[] = [];
  readonly emailLog: {
    commandId: string;
    kind: GuestEmailKind;
    addressHash: string;
    at: string;
  }[] = [];
  readonly declineLog: { commandId: string; at: string }[] = [];
  links: MemoryGuestLinks = {};

  async createGuest(input: {
    secretHash: string;
    clientHash: string | null;
    now: string;
  }) {
    const g: Guest = {
      id: randomUUID(),
      secretHash: input.secretHash,
      clientHash: input.clientHash,
      createdAt: input.now,
      lastSeenAt: input.now,
      secretClearedAt: null,
    };
    this.guests.set(g.id, g);
    return structuredClone(g);
  }

  async getGuest(id: string) {
    const g = this.guests.get(id.toLowerCase());
    return g ? structuredClone(g) : null;
  }

  async findBySecretHash(secretHash: string) {
    for (const g of this.guests.values())
      if (g.secretHash !== null && g.secretHash === secretHash)
        return structuredClone(g);
    return null;
  }

  async seen(id: string, now: string) {
    const g = this.guests.get(id);
    if (g) g.lastSeenAt = now;
  }

  async countNewGuests(since: string, clientHash: string | null, max: number) {
    const recent = [...this.guests.values()].filter(
      (g) => ms(g.createdAt) >= ms(since),
    );
    return {
      total: Math.min(max, recent.length),
      client: clientHash
        ? Math.min(
            max,
            recent.filter((g) => g.clientHash === clientHash).length,
          )
        : 0,
    };
  }

  async insertCharge(c: NewGuestCharge, now: string) {
    if (this.charges.has(c.commandId)) return null;
    if (!this.guests.has(c.guestId)) throw new Error("No such guest.");
    for (const other of this.charges.values())
      if (other.tokenId === c.tokenId)
        throw new Error("The token belongs to another charge.");
    const charge: GuestCharge = {
      commandId: c.commandId,
      guestId: c.guestId,
      tokenId: c.tokenId,
      tokenType: c.tokenType,
      tokenPushRequired: c.tokenPushRequired,
      tokenPushRoute: c.tokenPushRequired ? c.tokenPushRoute : null,
      tokenPushAt: null,
      tokenPushedAt: null,
      email: c.email ?? null,
      emailSends: 0,
      linkVersion: 1,
      linkOff: false,
      problemReports: 0,
      priceShown: c.priceShown ?? null,
      consentAt: c.consentAt ?? null,
      cardStepId: null,
      cardStepEndedAt: null,
      declines: 0,
      fingerprintHash: null,
      clientHash: c.clientHash ?? null,
      endReason: null,
      agreementVersion: c.agreementVersion ?? null,
      agreedAt: c.agreedAt ?? null,
      agreedMaxRest: c.agreedMaxRest ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.charges.set(charge.commandId, charge);
    return structuredClone(charge);
  }

  async markTokenPushAttempt(commandId: string, now: string) {
    const c = this.charges.get(commandId);
    if (c && c.tokenPushRequired && c.tokenPushAt === null)
      Object.assign(c, { tokenPushAt: now, updatedAt: now });
  }

  async markTokenPushed(commandId: string, now: string) {
    const c = this.charges.get(commandId);
    if (c && c.tokenPushAt !== null)
      Object.assign(c, { tokenPushedAt: now, updatedAt: now });
  }

  async getCharge(guestId: string, commandId: string) {
    const c = this.charges.get(commandId.toLowerCase());
    return c && c.guestId === guestId.toLowerCase() ? structuredClone(c) : null;
  }

  async getChargeById(commandId: string) {
    const c = this.charges.get(commandId.toLowerCase());
    return c ? structuredClone(c) : null;
  }

  async getChargeByToken(tokenId: string) {
    for (const c of this.charges.values())
      if (c.tokenId === tokenId) return structuredClone(c);
    return null;
  }

  async listCharges(guestId: string, limit: number) {
    return [...this.charges.values()]
      .filter((c) => c.guestId === guestId)
      .sort((a, b) => ms(b.createdAt) - ms(a.createdAt))
      .slice(0, limit)
      .map((c) => structuredClone(c));
  }

  async listChargesOfCard(fingerprintHash: string, limit: number) {
    return [...this.charges.values()]
      .filter((c) => c.fingerprintHash === fingerprintHash)
      .sort((a, b) => ms(b.createdAt) - ms(a.createdAt))
      .slice(0, limit)
      .map((c) => structuredClone(c));
  }

  async updateCharge(
    commandId: string,
    patch: GuestChargePatch,
    now: string,
    opts: { ifCardStepOpen?: boolean } = {},
  ) {
    const c = this.charges.get(commandId.toLowerCase());
    if (!c) return null;
    if (opts.ifCardStepOpen && c.cardStepEndedAt !== null) return null;
    Object.assign(c, structuredClone(patch), { updatedAt: now });
    return structuredClone(c);
  }

  async listOpenCardSteps(limit: number) {
    return [...this.charges.values()]
      .filter((c) => c.cardStepEndedAt === null)
      .sort((a, b) => ms(a.createdAt) - ms(b.createdAt))
      .slice(0, limit)
      .map((c) => structuredClone(c));
  }

  async startCounts(input: {
    now: string;
    guestId: string;
    clientHash: string | null;
    peerId: string;
    locationId: string;
    evseUid: string | null;
    connectorId: string | null;
  }): Promise<GuestStartCounts> {
    const t = ms(input.now);
    const day = [...this.charges.values()].filter(
      (c) => ms(c.createdAt) >= t - DAY,
    );
    const hour = day.filter((c) => ms(c.createdAt) >= t - HOUR);
    const mine = (c: GuestCharge) => c.guestId === input.guestId;
    const client = (c: GuestCharge) =>
      input.clientHash !== null && c.clientHash === input.clientHash;
    const failed = (c: GuestCharge) =>
      c.endReason !== null && FAILED_STEP_REASONS.includes(c.endReason);
    return {
      guestHour: hour.filter(mine).length,
      guestDay: day.filter(mine).length,
      clientHour: hour.filter(client).length,
      clientDay: day.filter(client).length,
      connectorUnpaidHour: hour.filter((c) => {
        const x = this.links.command?.(c.commandId);
        return (
          !!x &&
          x.status === "hold_failed" &&
          x.peerId === input.peerId &&
          x.locationId === input.locationId &&
          x.evseUid === input.evseUid &&
          x.connectorId === input.connectorId
        );
      }).length,
      totalHour: hour.length,
      guestFailedDay: day.filter((c) => mine(c) && failed(c)).length,
      clientFailedDay: day.filter((c) => client(c) && failed(c)).length,
      declinesRecent: this.declineLog.filter((d) => ms(d.at) >= t - 15 * 60_000)
        .length,
    };
  }

  async recordDecline(commandId: string, now: string) {
    const c = this.charges.get(commandId.toLowerCase());
    if (!c) return null;
    c.declines++;
    c.updatedAt = now;
    this.declineLog.push({ commandId: c.commandId, at: now });
    return c.declines;
  }

  async blocked(subjects: { kind: GuestBlockKind; subject: string }[]) {
    return this.blocks.some(
      (b) =>
        b.liftedAt === null &&
        subjects.some((s) => s.kind === b.kind && s.subject === b.subject),
    );
  }

  async block(input: {
    kind: GuestBlockKind;
    subject: string;
    reason: GuestBlockReason;
    paymentId: string | null;
    actor: string;
  }) {
    if (await this.blocked([input])) return false;
    this.blocks.push({
      ...input,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      liftedAt: null,
      liftedBy: null,
    });
    return true;
  }

  async listBlocks(limit: number) {
    return this.blocks
      .filter((b) => b.liftedAt === null)
      .slice(0, limit)
      .map(({ liftedBy: _by, ...b }) => ({ ...b }));
  }

  async listBlocksOfPayment(paymentId: string) {
    return this.blocks
      .filter((b) => b.liftedAt === null && b.paymentId === paymentId)
      .map(({ liftedBy: _by, ...b }) => ({ ...b }));
  }

  async liftBlock(id: string, actor: string, now: string) {
    const b = this.blocks.find((x) => x.id === id && x.liftedAt === null);
    if (!b) return null;
    Object.assign(b, { liftedAt: now, liftedBy: actor });
    const { liftedBy: _by, ...rest } = b;
    return { ...rest };
  }

  async setEmail(commandId: string, email: string, now: string) {
    const c = this.charges.get(commandId.toLowerCase());
    if (!c) return null;
    Object.assign(c, { email, updatedAt: now });
    return structuredClone(c);
  }

  async changeLink(
    commandId: string,
    expectedVersion: number,
    off: boolean,
    now: string,
  ) {
    const c = this.charges.get(commandId.toLowerCase());
    if (!c || c.linkVersion !== expectedVersion) return null;
    Object.assign(c, {
      linkVersion: expectedVersion + 1,
      linkOff: off,
      updatedAt: now,
    });
    return structuredClone(c);
  }

  // No awaits before the writes: the checks and the claim are one step.
  async claimEmail(q: GuestEmailClaim): Promise<GuestEmailOutcome> {
    const c = this.charges.get(q.commandId.toLowerCase());
    if (!c) return "not_found";
    const t = ms(q.now);
    const day = this.emailLog.filter(
      (e) => e.kind === q.kind && ms(e.at) >= t - DAY,
    );
    const ofCharge =
      q.kind === "link"
        ? c.emailSends
        : day.filter((e) => e.commandId === c.commandId).length;
    if (ofCharge >= q.perCharge) return "charge";
    if (
      day.filter((e) => e.addressHash === q.addressHash).length >= q.perAddress
    )
      return "address";
    if (day.filter((e) => ms(e.at) >= t - HOUR).length >= q.total)
      return "total";
    this.emailLog.push({
      commandId: c.commandId,
      kind: q.kind,
      addressHash: q.addressHash,
      at: q.now,
    });
    if (q.kind === "link") c.emailSends++;
    return "ok";
  }

  async claimReport(commandId: string, max: number, now: string) {
    const c = this.charges.get(commandId.toLowerCase());
    if (!c || c.problemReports >= max) return false;
    c.problemReports++;
    c.updatedAt = now;
    return true;
  }

  async listChargesBetween(from: string, to: string, limit: number) {
    return [...this.charges.values()]
      .filter((c) => ms(c.createdAt) >= ms(from) && ms(c.createdAt) < ms(to))
      .sort((a, b) => ms(b.createdAt) - ms(a.createdAt))
      .slice(0, limit)
      .map((c) => structuredClone(c));
  }

  async listTokensToEnd(limit: number) {
    const finalCommand = [
      "succeeded",
      "failed",
      "not_supported",
      "timed_out",
      "hold_failed",
    ];
    return [...this.charges.values()]
      .filter((c) => {
        if (!this.links.tokenActive?.(c.tokenId)) return false;
        const p = this.links.paymentStatus?.(c.commandId);
        if (p !== undefined)
          return ["failed", "captured", "released", "expired"].includes(p);
        const x = this.links.command?.(c.commandId);
        return !!x && finalCommand.includes(x.status);
      })
      .sort((a, b) => ms(a.createdAt) - ms(b.createdAt))
      .slice(0, limit)
      .map((c) => c.commandId);
  }

  async getSettings() {
    return structuredClone(this.settings);
  }

  async saveSettings(input: {
    rev: number;
    mode: SettlementMode;
    limitMultiple: number;
    actor: string;
  }) {
    if (input.rev !== this.settings.rev) return null;
    if (
      !isSettlementMode(input.mode) ||
      !validLimitMultiple(input.limitMultiple)
    )
      throw new Error("Invalid guest charging setting.");
    const from = structuredClone(this.settings);
    this.settings = {
      settlementMode: input.mode,
      limitMultiple: input.limitMultiple,
      rev: from.rev + 1,
      savedAt: new Date().toISOString(),
      savedBy: input.actor,
    };
    this.audits.push({
      actor: input.actor,
      from: {
        settlement_mode: from.settlementMode,
        limit_multiple: from.limitMultiple,
      },
      to: {
        settlement_mode: input.mode,
        limit_multiple: input.limitMultiple,
      },
    });
    return structuredClone(this.settings);
  }

  async retention(now: string): Promise<RetentionReport> {
    const t = ms(now);
    if (this.retentionRanAt && ms(this.retentionRanAt) > t - 23 * HOUR)
      return {
        ran: false,
        guestsDeleted: 0,
        secretsCleared: 0,
        emailsCleared: 0,
        clientHashesCleared: 0,
        fingerprintsCleared: 0,
      };
    this.retentionRanAt = now;
    const report: RetentionReport = {
      ran: true,
      guestsDeleted: 0,
      secretsCleared: 0,
      emailsCleared: 0,
      clientHashesCleared: 0,
      fingerprintsCleared: 0,
    };
    for (const g of [...this.guests.values()]) {
      const charges = [...this.charges.values()].filter(
        (c) => c.guestId === g.id,
      );
      if (!charges.length && ms(g.createdAt) < t - 7 * DAY) {
        this.guests.delete(g.id);
        report.guestsDeleted++;
        continue;
      }
      if (g.clientHash && ms(g.createdAt) < t - 30 * DAY) {
        g.clientHash = null;
        report.clientHashesCleared++;
      }
    }
    for (const c of this.charges.values()) {
      if (c.clientHash && ms(c.createdAt) < t - 30 * DAY) {
        c.clientHash = null;
        report.clientHashesCleared++;
      }
      if (c.fingerprintHash && ms(c.createdAt) < t - 180 * DAY) {
        c.fingerprintHash = null;
        report.fingerprintsCleared++;
      }
    }
    return report;
  }
}
