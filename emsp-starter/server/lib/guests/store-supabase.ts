import "server-only";
import {
  ABSENT_CODES,
  DatabaseRequestError,
  eq,
  inList,
  supabaseRest,
  type SupabaseTransport,
} from "@/lib/server/supabase-rest";
import {
  LIMIT_MULTIPLE_DEFAULT,
  type Guest,
  type GuestBlock,
  type GuestEmailClaim,
  type GuestEmailOutcome,
  type GuestBlockKind,
  type GuestBlockReason,
  type GuestCharge,
  type GuestChargePatch,
  type GuestStartCounts,
  type GuestPushRoute,
  type GuestSettings,
  type GuestStore,
  type GuestTokenType,
  type NewGuestCharge,
  type RetentionReport,
  type SettlementMode,
} from "./store";

type GuestRow = {
  id: string;
  secret_hash: string | null;
  client_hash: string | null;
  created_at: string;
  last_seen_at: string;
  secret_cleared_at: string | null;
};

type ChargeRow = {
  command_id: string;
  guest_id: string;
  token_id: string;
  token_type: GuestTokenType;
  token_push_required: boolean;
  token_push_route: GuestPushRoute | null;
  token_push_at: string | null;
  token_pushed_at: string | null;
  email: string | null;
  email_sends: number;
  link_version: number;
  /** Absent before 202612050001. */
  link_off?: boolean;
  problem_reports?: number;
  price_shown: Record<string, unknown> | null;
  consent_at: string | null;
  card_step_id: string | null;
  card_step_ended_at: string | null;
  declines: number;
  fingerprint_hash: string | null;
  client_hash: string | null;
  end_reason: string | null;
  agreement_version: string | null;
  agreed_at: string | null;
  agreed_max_rest: number | string | null;
  created_at: string;
  updated_at: string;
};

type BlockRow = {
  id: string;
  kind: GuestBlockKind;
  subject: string;
  reason: GuestBlockReason;
  payment_id: string | null;
  actor: string;
  created_at: string;
  lifted_at: string | null;
};

type SettingsRow = {
  settlement_mode: SettlementMode | null;
  limit_multiple: number;
  rev: number | string;
  saved_at: string | null;
  saved_by: string | null;
};

/**
 * A list the minute sweep reads: none on a database without the guest migrations yet
 * (the cron job runs whether guest charging is on or not).
 */
async function absentIsNone<T>(read: () => Promise<T[]>): Promise<T[]> {
  try {
    return await read();
  } catch (e) {
    if (
      e instanceof DatabaseRequestError &&
      e.code !== null &&
      ABSENT_CODES.has(e.code)
    )
      return [];
    throw e;
  }
}

const iso = (v: string) => new Date(v).toISOString();
const isoOrNull = (v: string | null) => (v === null ? null : iso(v));

const guest = (r: GuestRow): Guest => ({
  id: r.id,
  secretHash: r.secret_hash,
  clientHash: r.client_hash,
  createdAt: iso(r.created_at),
  lastSeenAt: iso(r.last_seen_at),
  secretClearedAt: isoOrNull(r.secret_cleared_at),
});

const charge = (r: ChargeRow): GuestCharge => ({
  commandId: r.command_id,
  guestId: r.guest_id,
  tokenId: r.token_id,
  tokenType: r.token_type,
  tokenPushRequired: r.token_push_required,
  tokenPushRoute: r.token_push_route,
  tokenPushAt: isoOrNull(r.token_push_at),
  tokenPushedAt: isoOrNull(r.token_pushed_at),
  email: r.email,
  emailSends: r.email_sends,
  linkVersion: r.link_version,
  linkOff: r.link_off ?? false,
  problemReports: r.problem_reports ?? 0,
  priceShown: r.price_shown,
  consentAt: isoOrNull(r.consent_at),
  cardStepId: r.card_step_id,
  cardStepEndedAt: isoOrNull(r.card_step_ended_at),
  declines: r.declines,
  fingerprintHash: r.fingerprint_hash,
  clientHash: r.client_hash,
  endReason: r.end_reason,
  agreementVersion: r.agreement_version,
  agreedAt: isoOrNull(r.agreed_at),
  agreedMaxRest: r.agreed_max_rest === null ? null : Number(r.agreed_max_rest),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const block = (r: BlockRow): GuestBlock => ({
  id: r.id,
  kind: r.kind,
  subject: r.subject,
  reason: r.reason,
  paymentId: r.payment_id,
  actor: r.actor,
  createdAt: iso(r.created_at),
  liftedAt: isoOrNull(r.lifted_at),
});

const settings = (r: SettingsRow): GuestSettings => ({
  settlementMode: r.settlement_mode,
  limitMultiple: r.limit_multiple,
  rev: Number(r.rev),
  savedAt: isoOrNull(r.saved_at),
  savedBy: r.saved_by,
});

/**
 * Guests in Supabase Postgres, through the Data API as the service role. The tables are
 * service-only (10-30 rule); the browser never reaches them.
 */
export class SupabaseGuestStore implements GuestStore {
  private readonly rest: ReturnType<typeof supabaseRest>;

  constructor(
    url: string,
    serviceRoleKey: string,
    transport?: SupabaseTransport,
  ) {
    this.rest = supabaseRest(url, serviceRoleKey, transport);
  }

  async createGuest(input: {
    secretHash: string;
    clientHash: string | null;
    now: string;
  }) {
    const [row] = await this.rest<GuestRow[]>(
      "POST",
      "emsp_guests?select=*",
      {
        secret_hash: input.secretHash,
        client_hash: input.clientHash,
        created_at: input.now,
        last_seen_at: input.now,
      },
      "return=representation",
    );
    return guest(row);
  }

  async getGuest(id: string) {
    const [row] = await this.rest<GuestRow[]>(
      "GET",
      `emsp_guests?id=${eq(id.toLowerCase())}&select=*`,
    );
    return row ? guest(row) : null;
  }

  async findBySecretHash(secretHash: string) {
    const [row] = await this.rest<GuestRow[]>(
      "GET",
      `emsp_guests?secret_hash=${eq(secretHash)}&select=*`,
    );
    return row ? guest(row) : null;
  }

  async seen(id: string, now: string) {
    await this.rest(
      "PATCH",
      `emsp_guests?id=${eq(id)}`,
      { last_seen_at: now },
      "return=minimal",
    );
  }

  async countNewGuests(since: string, clientHash: string | null, max: number) {
    const after = `created_at=gte.${encodeURIComponent(since)}`;
    const total = await this.rest<unknown[]>(
      "GET",
      `emsp_guests?${after}&select=id&limit=${max}`,
    );
    const client = clientHash
      ? await this.rest<unknown[]>(
          "GET",
          `emsp_guests?client_hash=${eq(clientHash)}&${after}&select=id&limit=${max}`,
        )
      : [];
    return { total: total.length, client: client.length };
  }

  async insertCharge(c: NewGuestCharge, now: string) {
    const [row] = await this.rest<ChargeRow[]>(
      "POST",
      "emsp_guest_charges?on_conflict=command_id&select=*",
      {
        command_id: c.commandId,
        guest_id: c.guestId,
        token_id: c.tokenId,
        token_type: c.tokenType,
        token_push_required: c.tokenPushRequired,
        token_push_route: c.tokenPushRequired ? c.tokenPushRoute : null,
        email: c.email ?? null,
        price_shown: c.priceShown ?? null,
        consent_at: c.consentAt ?? null,
        client_hash: c.clientHash ?? null,
        agreement_version: c.agreementVersion ?? null,
        agreed_at: c.agreedAt ?? null,
        agreed_max_rest: c.agreedMaxRest ?? null,
        created_at: now,
        updated_at: now,
      },
      "resolution=ignore-duplicates,return=representation",
    );
    return row ? charge(row) : null;
  }

  async markTokenPushAttempt(commandId: string, now: string) {
    await this.rest(
      "PATCH",
      `emsp_guest_charges?command_id=${eq(commandId)}&token_push_required=is.true&token_push_at=is.null`,
      { token_push_at: now, updated_at: now },
      "return=minimal",
    );
  }

  async markTokenPushed(commandId: string, now: string) {
    await this.rest(
      "PATCH",
      `emsp_guest_charges?command_id=${eq(commandId)}&token_push_at=not.is.null`,
      { token_pushed_at: now, updated_at: now },
      "return=minimal",
    );
  }

  async getCharge(guestId: string, commandId: string) {
    const [row] = await this.rest<ChargeRow[]>(
      "GET",
      `emsp_guest_charges?command_id=${eq(commandId.toLowerCase())}&guest_id=${eq(guestId.toLowerCase())}&select=*`,
    );
    return row ? charge(row) : null;
  }

  async getChargeById(commandId: string) {
    const [row] = await this.rest<ChargeRow[]>(
      "GET",
      `emsp_guest_charges?command_id=${eq(commandId.toLowerCase())}&select=*`,
    );
    return row ? charge(row) : null;
  }

  async getChargeByToken(tokenId: string) {
    const [row] = await this.rest<ChargeRow[]>(
      "GET",
      `emsp_guest_charges?token_id=${eq(tokenId)}&select=*`,
    );
    return row ? charge(row) : null;
  }

  async listCharges(guestId: string, limit: number) {
    const rows = await this.rest<ChargeRow[]>(
      "GET",
      `emsp_guest_charges?guest_id=${eq(guestId)}&select=*&order=created_at.desc&limit=${limit}`,
    );
    return rows.map(charge);
  }

  async listChargesOfCard(fingerprintHash: string, limit: number) {
    const rows = await this.rest<ChargeRow[]>(
      "GET",
      `emsp_guest_charges?fingerprint_hash=${eq(fingerprintHash)}&select=*&order=created_at.desc&limit=${limit}`,
    );
    return rows.map(charge);
  }

  async updateCharge(
    commandId: string,
    patch: GuestChargePatch,
    now: string,
    opts: { ifCardStepOpen?: boolean } = {},
  ) {
    const body: Record<string, unknown> = { updated_at: now };
    if (patch.cardStepId !== undefined) body.card_step_id = patch.cardStepId;
    if (patch.cardStepEndedAt !== undefined)
      body.card_step_ended_at = patch.cardStepEndedAt;
    if (patch.endReason !== undefined) body.end_reason = patch.endReason;
    if (patch.fingerprintHash !== undefined)
      body.fingerprint_hash = patch.fingerprintHash;
    const open = opts.ifCardStepOpen ? "&card_step_ended_at=is.null" : "";
    const [row] = await this.rest<ChargeRow[]>(
      "PATCH",
      `emsp_guest_charges?command_id=${eq(commandId.toLowerCase())}${open}&select=*`,
      body,
      "return=representation",
    );
    return row ? charge(row) : null;
  }

  async listOpenCardSteps(limit: number) {
    const rows = await absentIsNone(() =>
      this.rest<ChargeRow[]>(
        "GET",
        `emsp_guest_charges?card_step_ended_at=is.null&select=*&order=created_at.asc&limit=${limit}`,
      ),
    );
    return rows.map(charge);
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
    const [r] = await this.rest<Record<string, number>[]>(
      "POST",
      "rpc/emsp_guest_start_counts",
      {
        p_now: input.now,
        p_guest_id: input.guestId,
        p_client_hash: input.clientHash,
        p_peer_id: input.peerId,
        p_location_id: input.locationId,
        p_evse_uid: input.evseUid,
        p_connector_id: input.connectorId,
      },
    );
    const n = (k: string) => Number(r?.[k] ?? 0);
    return {
      guestHour: n("guest_hour"),
      guestDay: n("guest_day"),
      clientHour: n("client_hour"),
      clientDay: n("client_day"),
      connectorUnpaidHour: n("connector_unpaid_hour"),
      totalHour: n("total_hour"),
      guestFailedDay: n("guest_failed_day"),
      clientFailedDay: n("client_failed_day"),
      declinesRecent: n("declines_recent"),
    };
  }

  async recordDecline(commandId: string, now: string) {
    const [r] = await this.rest<{ declines: number }[]>(
      "POST",
      "rpc/emsp_guest_record_decline",
      { p_command_id: commandId.toLowerCase(), p_now: now },
    );
    return r ? Number(r.declines) : null;
  }

  async blocked(subjects: { kind: GuestBlockKind; subject: string }[]) {
    for (const kind of ["card", "client", "guest"] as const) {
      const of = subjects.filter((s) => s.kind === kind).map((s) => s.subject);
      if (!of.length) continue;
      const rows = await this.rest<unknown[]>(
        "GET",
        `emsp_guest_blocks?kind=eq.${kind}&subject=${inList(of)}&lifted_at=is.null&select=id&limit=1`,
      );
      if (rows.length) return true;
    }
    return false;
  }

  async block(input: {
    kind: GuestBlockKind;
    subject: string;
    reason: GuestBlockReason;
    paymentId: string | null;
    actor: string;
  }) {
    const [r] = await this.rest<{ created: boolean }[]>(
      "POST",
      "rpc/emsp_guest_block",
      {
        p_kind: input.kind,
        p_subject: input.subject,
        p_reason: input.reason,
        p_payment_id: input.paymentId,
        p_actor: input.actor,
      },
    );
    return !!r?.created;
  }

  async listBlocks(limit: number) {
    const rows = await this.rest<BlockRow[]>(
      "GET",
      `emsp_guest_blocks?lifted_at=is.null&select=*&order=created_at.asc&limit=${limit}`,
    );
    return rows.map(block);
  }

  async listBlocksOfPayment(paymentId: string) {
    const rows = await this.rest<BlockRow[]>(
      "GET",
      `emsp_guest_blocks?payment_id=${eq(paymentId)}&lifted_at=is.null&select=*&order=created_at.asc`,
    );
    return rows.map(block);
  }

  async liftBlock(id: string, actor: string, now: string) {
    const [row] = await this.rest<BlockRow[]>(
      "PATCH",
      `emsp_guest_blocks?id=${eq(id)}&lifted_at=is.null&select=*`,
      { lifted_at: now, lifted_by: actor },
      "return=representation",
    );
    return row ? block(row) : null;
  }

  async setEmail(commandId: string, email: string, now: string) {
    const [row] = await this.rest<ChargeRow[]>(
      "PATCH",
      `emsp_guest_charges?command_id=${eq(commandId.toLowerCase())}&select=*`,
      { email, updated_at: now },
      "return=representation",
    );
    return row ? charge(row) : null;
  }

  async changeLink(
    commandId: string,
    expectedVersion: number,
    off: boolean,
    now: string,
  ) {
    const [row] = await this.rest<ChargeRow[]>(
      "PATCH",
      `emsp_guest_charges?command_id=${eq(commandId.toLowerCase())}&link_version=eq.${Math.floor(expectedVersion)}&select=*`,
      { link_version: expectedVersion + 1, link_off: off, updated_at: now },
      "return=representation",
    );
    return row ? charge(row) : null;
  }

  async claimEmail(q: GuestEmailClaim): Promise<GuestEmailOutcome> {
    const [r] = await this.rest<{ outcome: GuestEmailOutcome }[]>(
      "POST",
      "rpc/emsp_guest_claim_email",
      {
        p_command_id: q.commandId.toLowerCase(),
        p_kind: q.kind,
        p_address_hash: q.addressHash,
        p_now: q.now,
        p_per_charge: q.perCharge,
        p_per_address: q.perAddress,
        p_total: q.total,
      },
    );
    if (!r) throw new Error("Database request failed: emsp_guest_claim_email");
    return r.outcome;
  }

  async claimReport(commandId: string, max: number, now: string) {
    const [r] = await this.rest<{ claimed: boolean }[]>(
      "POST",
      "rpc/emsp_guest_claim_report",
      { p_command_id: commandId.toLowerCase(), p_max: max, p_now: now },
    );
    return !!r?.claimed;
  }

  async listChargesBetween(from: string, to: string, limit: number) {
    const rows = await this.rest<ChargeRow[]>(
      "GET",
      `emsp_guest_charges?created_at=gte.${encodeURIComponent(from)}&created_at=lt.${encodeURIComponent(to)}&select=*&order=created_at.desc&limit=${limit}`,
    );
    return rows.map(charge);
  }

  async listTokensToEnd(limit: number) {
    const rows = await absentIsNone(() =>
      this.rest<{ command_id: string }[]>(
        "POST",
        "rpc/emsp_guest_tokens_to_end",
        { p_limit: limit },
      ),
    );
    return rows.map((r) => r.command_id);
  }

  async getSettings() {
    const [row] = await this.rest<SettingsRow[]>(
      "GET",
      "emsp_guest_settings?select=*",
    );
    return row
      ? settings(row)
      : {
          settlementMode: null,
          limitMultiple: LIMIT_MULTIPLE_DEFAULT,
          rev: 0,
          savedAt: null,
          savedBy: null,
        };
  }

  async saveSettings(input: {
    rev: number;
    mode: SettlementMode;
    limitMultiple: number;
    actor: string;
  }) {
    const [row] = await this.rest<{ setting: SettingsRow }[]>(
      "POST",
      "rpc/emsp_guest_settings_save",
      {
        p_rev: input.rev,
        p_mode: input.mode,
        p_multiple: input.limitMultiple,
        p_actor: input.actor,
      },
    );
    return row ? settings(row.setting) : null;
  }

  async retention(now: string): Promise<RetentionReport | null> {
    let rows;
    try {
      rows = await this.rest<
        {
          ran: boolean;
          guests_deleted: number;
          secrets_cleared: number;
          emails_cleared: number;
          client_hashes_cleared: number;
          fingerprints_cleared: number;
        }[]
      >("POST", "rpc/emsp_guest_retention", { p_now: now });
    } catch (e) {
      // Before the migration there is nothing to keep or clear.
      if (
        e instanceof DatabaseRequestError &&
        e.code !== null &&
        ABSENT_CODES.has(e.code)
      )
        return null;
      throw e;
    }
    const [row] = rows;
    return {
      ran: row?.ran ?? false,
      guestsDeleted: row?.guests_deleted ?? 0,
      secretsCleared: row?.secrets_cleared ?? 0,
      emailsCleared: row?.emails_cleared ?? 0,
      clientHashesCleared: row?.client_hashes_cleared ?? 0,
      fingerprintsCleared: row?.fingerprints_cleared ?? 0,
    };
  }
}
