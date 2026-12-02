import "server-only";
import {
  ABSENT_CODES,
  DatabaseRequestError,
  eq,
  supabaseRest,
  type SupabaseTransport,
} from "@/lib/server/supabase-rest";
import {
  LIMIT_MULTIPLE_DEFAULT,
  type Guest,
  type GuestCharge,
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

type SettingsRow = {
  settlement_mode: SettlementMode | null;
  limit_multiple: number;
  rev: number | string;
  saved_at: string | null;
  saved_by: string | null;
};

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
