import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { SupabaseGuestStore } from "@/lib/guests/store-supabase";
import { SupabaseDriverAppStore } from "@/lib/driver-app/store-supabase";
import { SupabaseSessionStore } from "@/lib/sessions/store-supabase";
import { hashGuestSecret, newGuestSecret } from "@/lib/guests/secret";
import { SupabasePaymentStore } from "@/lib/payments/store-supabase";
import { saveGuestSettings } from "@/lib/guests/settings";
import { SupabaseTokenStore } from "@/lib/tokens/store-supabase";
import type { NewDriverToken } from "@/lib/tokens/store";
import type { GuestPushRoute, NewGuestCharge } from "@/lib/guests/store";
import { SupabasePeerStore } from "@/lib/ocpi/store-supabase";
import { asRole, migratedDatabase } from "./support/pglite";
import { pgliteRest } from "./support/pglite-rest";

/**
 * The guest charging migration (202612020001) on PGlite: its rules, the push outbox
 * and Tokens Sender leaving guest tokens out, refunds kept apart per charge (N1), the
 * session's first reported cost, the retention pass, and the guest store over it.
 */
let db: PGlite;
let guests: SupabaseGuestStore;
let tokens: SupabaseTokenStore;

const PEER = "6c1f6f0e-0b7a-4a43-9a3e-6a0c1b2d3e41";
const HUB = "7d2a7a1f-1c8b-4b54-8b4f-7b1d2c3e4f52";

beforeAll(async () => {
  db = await migratedDatabase();
  const rest = pgliteRest(db);
  guests = new SupabaseGuestStore("https://db.example.test", "key", rest);
  tokens = new SupabaseTokenStore("https://db.example.test", "key", rest);
  // A registered peer with a tokens Receiver: the outbox owes it every account token.
  await db.query(
    `insert into public.emsp_ocpi_peers
       (id, label, direction, status, token_ciphertext, registered_at, endpoints)
     values ($1, 'CPO', 'outbound', 'registered', 'v1:x', now(), $2)`,
    [
      PEER,
      JSON.stringify([
        {
          identifier: "tokens",
          role: "RECEIVER",
          url: "https://cpo.example.test/ocpi/2.2.1/tokens",
        },
      ]),
    ],
  );
  await db.query(
    `insert into public.emsp_ocpi_peers
       (id, label, direction, status, token_ciphertext, registered_at, endpoints, roles)
     values ($1, 'Hub', 'outbound', 'registered', 'v1:y', now(), $2, $3)`,
    [
      HUB,
      JSON.stringify([
        {
          identifier: "tokens",
          role: "RECEIVER",
          url: "https://hub.example.test/ocpi/2.2.1/tokens",
        },
      ]),
      JSON.stringify([
        {
          role: "HUB",
          party_id: "HUB",
          country_code: "DE",
          business_details: { name: "Sample hub" },
        },
      ]),
    ],
  );
}, 60_000);
afterAll(async () => {
  await db?.close();
});

const token = (o: Partial<NewDriverToken> = {}): NewDriverToken => ({
  countryCode: "NL",
  partyId: "ABC",
  uid: randomUUID().replace(/-/g, "").toUpperCase(),
  type: "AD_HOC_USER",
  contractId:
    "NLABCC" + randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase(),
  driverRef: `guest:${randomUUID()}`,
  visualNumber: null,
  groupId: "NLABCC12345678",
  issuer: "Sample network",
  whitelist: "NEVER",
  language: null,
  expiresAt: null,
  lastUpdated: new Date().toISOString(),
  ...o,
});

async function owed(tokenId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    "select count(*)::int as n from public.emsp_token_pushes where token_id = $1",
    [tokenId],
  );
  return rows[0].n;
}

/** A guest start (command) and, optionally, its payment. */
async function guestStart(
  guestId: string,
  o: {
    status?: string;
    payment?: string | null;
    paymentUpdatedAt?: string;
    commandUpdatedAt?: string;
    review?: string | null;
    peer?: string;
  } = {},
): Promise<{ commandId: string; paymentId: string | null }> {
  const {
    rows: [c],
  } = await db.query<{ id: string }>(
    `insert into public.emsp_commands
       (type, driver_ref, request_id, peer_id, to_country_code, to_party_id,
        location_id, status, deadline_at, updated_at)
     values ('START_SESSION', $1, $2, $3, 'NL', 'CPO', 'LOC1', $4, now(), $5)
     returning id`,
    [
      `guest:${guestId}`,
      `req-${randomUUID()}`,
      o.peer ?? PEER,
      o.status ?? "succeeded",
      o.commandUpdatedAt ?? new Date().toISOString(),
    ],
  );
  let paymentId: string | null = null;
  if (o.payment !== null) {
    const {
      rows: [p],
    } = await db.query<{ id: string }>(
      `insert into public.emsp_payments
         (command_id, driver_ref, status, currency, hold_amount, authorized_amount,
          captured_amount, review, updated_at)
       values ($1, $2, $3, 'EUR', 2500, $4, $5, $6, $7) returning id`,
      [
        c.id,
        `guest:${guestId}`,
        o.payment ?? "captured",
        o.payment === "failed" ? 0 : 2500,
        o.payment === "captured" || o.payment === undefined ? 1800 : 0,
        o.review ?? null,
        o.paymentUpdatedAt ?? new Date().toISOString(),
      ],
    );
    paymentId = p.id;
  }
  return { commandId: c.id, paymentId };
}

/**
 * A guest charge with its own token, as the guest start's first step makes it: the
 * token first, then the charge with the push plan fixed on it.
 */
async function addCharge(
  c: Omit<
    NewGuestCharge,
    "tokenId" | "tokenType" | "tokenPushRequired" | "tokenPushRoute"
  >,
  when: string,
  plan: { push: boolean; route: GuestPushRoute | null } = {
    push: false,
    route: null,
  },
) {
  const t = await tokens.insertToken(
    token({ driverRef: `guest:${c.guestId}` }),
  );
  const charge = await guests.insertCharge(
    {
      ...c,
      tokenId: t!.id,
      tokenType: "AD_HOC_USER",
      tokenPushRequired: plan.push,
      tokenPushRoute: plan.route,
    },
    when,
  );
  return { charge, token: t! };
}

/** The retention pass, as if it had not run today. */
async function retention() {
  await db.query(
    "update public.emsp_guest_settings set retention_ran_at = null",
  );
  return guests.retention(new Date().toISOString());
}

describe("guest tokens in emsp_tokens", () => {
  it("accepts an AD_HOC_USER guest token, whitelist NEVER, and owes it to no peer", async () => {
    const t = await tokens.insertToken(token());
    expect(t).toMatchObject({ type: "AD_HOC_USER", whitelist: "NEVER" });
    expect(await owed(t!.id)).toBe(0);
    // A change of it is not owed either.
    const changed = await tokens.updateToken(
      t!.id,
      {
        status: "expired",
        lastUpdated: new Date(Date.now() + 1000).toISOString(),
      },
      t!.revision,
    );
    expect(changed?.status).toBe("expired");
    expect(await owed(t!.id)).toBe(0);
    // An account's token is owed to both receivers, as before.
    const app = await tokens.insertToken(
      token({
        type: "APP_USER",
        driverRef: randomUUID(),
        whitelist: "ALLOWED",
      }),
    );
    expect(await owed(app!.id)).toBe(2);
  });

  it("refuses AD_HOC_USER for an account, and any whitelist but NEVER for a guest", async () => {
    await expect(
      tokens.insertToken(token({ driverRef: randomUUID() })),
    ).rejects.toThrow();
    await expect(
      tokens.insertToken(token({ whitelist: "ALLOWED" })),
    ).rejects.toThrow();
    await expect(tokens.insertToken(token({ type: "RFID" }))).rejects.toThrow();
  });

  it("lets a guest hold several APP_USER tokens (a hub that refuses AD_HOC_USER), an account one", async () => {
    const guest = `guest:${randomUUID()}`;
    for (let i = 0; i < 2; i++)
      expect(
        await tokens.insertToken(token({ type: "APP_USER", driverRef: guest })),
      ).not.toBeNull();
    const driver = randomUUID();
    await tokens.insertToken(
      token({ type: "APP_USER", driverRef: driver, whitelist: "ALLOWED" }),
    );
    await expect(
      tokens.insertToken(
        token({ type: "APP_USER", driverRef: driver, whitelist: "ALLOWED" }),
      ),
    ).rejects.toThrow();
  });

  it("leaves guest tokens out of the Tokens Sender's pages and count", async () => {
    const from = new Date(Date.now() + 60_000).toISOString();
    const at = new Date(Date.now() + 120_000).toISOString();
    await tokens.insertToken(token({ lastUpdated: at }));
    await tokens.insertToken(
      token({
        type: "APP_USER",
        driverRef: `guest:${randomUUID()}`,
        lastUpdated: at,
      }),
    );
    const app = await tokens.insertToken(
      token({
        type: "APP_USER",
        driverRef: randomUUID(),
        whitelist: "ALLOWED",
        lastUpdated: at,
      }),
    );
    const page = await tokens.page({ dateFrom: from, offset: 0, limit: 100 });
    expect(page.tokens.map((t) => t.id)).toEqual([app!.id]);
    expect(page.total).toBe(1);
  });

  it("the hub push-mode catch-up owes the hub every account token and no guest token", async () => {
    const guestToken = await tokens.insertToken(token());
    const app = await tokens.insertToken(
      token({
        type: "APP_USER",
        driverRef: randomUUID(),
        whitelist: "ALLOWED",
      }),
    );
    const {
      rows: [peer],
    } = await db.query<{ rev: number }>(
      "select rev from public.emsp_ocpi_peers where id = $1",
      [HUB],
    );
    const { rows } = await asRole(db, "service_role", () =>
      db.query<{ owed: number }>(
        "select owed from public.emsp_ocpi_hub_set_push_mode($1, 'per_party', $2, now(), 'test')",
        [HUB, peer.rev],
      ),
    );
    expect(rows).toHaveLength(1);
    const {
      rows: [peer2],
    } = await db.query<{ rev: number }>(
      "select rev from public.emsp_ocpi_peers where id = $1",
      [HUB],
    );
    await asRole(db, "service_role", () =>
      db.query(
        "select * from public.emsp_ocpi_hub_set_push_mode($1, 'hub', $2, now(), 'test')",
        [HUB, peer2.rev],
      ),
    );
    const { rows: hubRows } = await db.query<{ token_id: string }>(
      "select token_id from public.emsp_token_pushes where peer_id = $1",
      [HUB],
    );
    const ids = hubRows.map((r) => r.token_id);
    expect(ids).toContain(app!.id);
    expect(ids).not.toContain(guestToken!.id);
    // The older catch-up skips them too.
    await db.query("delete from public.emsp_token_pushes where peer_id = $1", [
      HUB,
    ]);
    await asRole(db, "service_role", () =>
      db.query("select * from public.emsp_token_owe_active($1, now())", [HUB]),
    );
    const { rows: again } = await db.query<{ token_id: string }>(
      "select token_id from public.emsp_token_pushes where peer_id = $1",
      [HUB],
    );
    expect(again.map((r) => r.token_id)).not.toContain(guestToken!.id);
  });

  it("owes a guest token's changes to its charge's peer alone, once the push before the start began", async () => {
    const g = await guests.createGuest({
      secretHash: "p".repeat(43),
      clientHash: null,
      now: new Date().toISOString(),
    });
    const { commandId } = await guestStart(g.id, {
      payment: "held",
      status: "claimed",
      peer: HUB,
    });
    const { token: t } = await addCharge(
      { commandId, guestId: g.id },
      new Date().toISOString(),
      { push: true, route: "hub" },
    );
    const peersOwed = async () =>
      (
        await db.query<{ peer_id: string }>(
          "select peer_id from public.emsp_token_pushes where token_id = $1",
          [t.id],
        )
      ).rows.map((r) => r.peer_id);
    // Not pushed yet: a change is owed to nobody.
    let held = (await tokens.getTokenById(t.id))!;
    held = (await tokens.updateToken(
      t.id,
      {
        status: "active",
        lastUpdated: new Date(Date.now() + 1000).toISOString(),
      },
      held.revision,
    ))!;
    expect(await peersOwed()).toEqual([]);
    // The push before the start begins (and gets no answer): the end is owed to the hub.
    await guests.markTokenPushAttempt(commandId, new Date().toISOString());
    const ended = await tokens.updateToken(
      t.id,
      {
        status: "expired",
        lastUpdated: new Date(Date.now() + 2000).toISOString(),
      },
      held.revision,
    );
    expect(ended?.status).toBe("expired");
    expect(await peersOwed()).toEqual([HUB]);
    // The hub's mode switch neither owes it again nor elsewhere; nor the old catch-up.
    await db.query("delete from public.emsp_token_pushes where token_id = $1", [
      t.id,
    ]);
    for (const mode of ["per_party", "hub"]) {
      const {
        rows: [peer],
      } = await db.query<{ rev: number }>(
        "select rev from public.emsp_ocpi_peers where id = $1",
        [HUB],
      );
      await asRole(db, "service_role", () =>
        db.query(
          "select * from public.emsp_ocpi_hub_set_push_mode($1, $2, $3, now(), 'test')",
          [HUB, mode, peer.rev],
        ),
      );
    }
    await asRole(db, "service_role", () =>
      db.query("select * from public.emsp_token_owe_active($1, now())", [PEER]),
    );
    expect(await peersOwed()).toEqual([]);
  });

  it("keeps one APP_USER per account contract, leaving guest tokens out", async () => {
    const contractId = "NLABCC" + randomUUID().slice(0, 8).toUpperCase();
    await tokens.insertToken(
      token({
        type: "APP_USER",
        driverRef: randomUUID(),
        whitelist: "ALLOWED",
        contractId,
      }),
    );
    expect(
      await tokens.insertToken(
        token({
          type: "APP_USER",
          driverRef: `guest:${randomUUID()}`,
          contractId,
        }),
      ),
    ).not.toBeNull();
    await expect(
      tokens.insertToken(
        token({
          type: "APP_USER",
          driverRef: randomUUID(),
          whitelist: "ALLOWED",
          contractId,
        }),
      ),
    ).rejects.toThrow();
  });

  it("saves a peer's guest token settings by compare-and-set on its revision, audited", async () => {
    const store = new SupabasePeerStore(
      "https://db.example.test",
      "key",
      pgliteRest(db),
    );
    const before = (await store.getPeer(PEER))!;
    const saved = await store.setGuestTokenSettings({
      peerId: PEER,
      push: true,
      type: "APP_USER",
      ifRev: before.rev,
      actor: "admin",
    });
    expect(saved).toMatchObject({
      guestTokenPush: true,
      guestTokenType: "APP_USER",
      rev: before.rev + 1,
    });
    const { rows } = await db.query<{ actor: string; details: unknown }>(
      "select actor, details from public.emsp_audit_log where action = 'ocpi.peer.guest_token_set' and subject_id = $1",
      [PEER],
    );
    expect(rows).toEqual([
      {
        actor: "admin",
        details: {
          from: { guest_token_push: null, guest_token_type: "AD_HOC_USER" },
          to: { guest_token_push: true, guest_token_type: "APP_USER" },
        },
      },
    ]);
    // A stale revision writes nothing.
    expect(
      await store.setGuestTokenSettings({
        peerId: PEER,
        push: null,
        type: "AD_HOC_USER",
        ifRev: before.rev,
        actor: "admin",
      }),
    ).toBeNull();
    // Back to the defaults.
    expect(
      await store.setGuestTokenSettings({
        peerId: PEER,
        push: null,
        type: "AD_HOC_USER",
        ifRev: before.rev + 1,
        actor: "admin",
      }),
    ).toMatchObject({ guestTokenPush: null, guestTokenType: "AD_HOC_USER" });
    await expect(
      store.setGuestTokenSettings({
        peerId: PEER,
        push: null,
        type: "RFID" as never,
        ifRev: before.rev + 2,
        actor: "admin",
      }),
    ).rejects.toThrow();
    for (const role of ["anon", "authenticated"] as const)
      await expect(
        asRole(db, role, () =>
          db.query(
            "select * from public.emsp_ocpi_peer_set_guest_token($1, 0, null, 'AD_HOC_USER', 'x')",
            [PEER],
          ),
        ),
      ).rejects.toThrow();
  });

  it("gives a peer the guest token settings: by role, AD_HOC_USER", async () => {
    const { rows } = await db.query<{
      guest_token_push: boolean | null;
      guest_token_type: string;
    }>(
      "select guest_token_push, guest_token_type from public.emsp_ocpi_peers where id = $1",
      [HUB],
    );
    expect(rows[0]).toEqual({
      guest_token_push: null,
      guest_token_type: "AD_HOC_USER",
    });
    await expect(
      db.query(
        "update public.emsp_ocpi_peers set guest_token_type = 'RFID' where id = $1",
        [HUB],
      ),
    ).rejects.toThrow();
  });
});

describe("the guest charging setting", () => {
  it("starts unsaved, saves by compare-and-set with an audit row, and refuses a stale revision", async () => {
    const start = await guests.getSettings();
    expect(start).toMatchObject({
      settlementMode: null,
      limitMultiple: 3,
      rev: 0,
      savedAt: null,
    });
    const saved = await saveGuestSettings(
      { rev: 0, mode: "stop_at_hold", limitMultiple: 4, actor: "admin:a" },
      guests,
    );
    expect(saved).toMatchObject({
      ok: true,
      settings: { settlementMode: "stop_at_hold", limitMultiple: 4, rev: 1 },
    });
    expect(
      await saveGuestSettings(
        { rev: 0, mode: "cover_rest", limitMultiple: 3, actor: "admin:b" },
        guests,
      ),
    ).toEqual({ ok: false, error: "changed" });
    const { rows } = await db.query<{ actor: string; details: unknown }>(
      "select actor, details from public.emsp_audit_log where action = 'guest.settings_saved'",
    );
    expect(rows).toEqual([
      {
        actor: "admin:a",
        details: {
          from: { settlement_mode: null, limit_multiple: 3 },
          to: { settlement_mode: "stop_at_hold", limit_multiple: 4 },
          rev: 1,
        },
      },
    ]);
  });

  it("saves Charge the rest now that its second charge is built, and refuses a multiple outside 2 to 5", async () => {
    const before = await guests.getSettings();
    const saved = await saveGuestSettings(
      {
        rev: before.rev,
        mode: "charge_rest",
        limitMultiple: 3,
        actor: "admin:a",
      },
      guests,
    );
    expect(saved).toMatchObject({
      ok: true,
      settings: { settlementMode: "charge_rest", rev: before.rev + 1 },
    });
    // As it was, for the tests after this one.
    await db.query(
      "update public.emsp_guest_settings set settlement_mode = $1, limit_multiple = $2",
      [before.settlementMode, before.limitMultiple],
    );
    const { rev } = await guests.getSettings();
    for (const limitMultiple of [1, 6, 2.5])
      expect(
        await saveGuestSettings(
          { rev, mode: "cover_rest", limitMultiple, actor: "admin:a" },
          guests,
        ),
      ).toEqual({ ok: false, error: "invalid" });
    // The database refuses them too, and a second row.
    await expect(
      db.query("update public.emsp_guest_settings set limit_multiple = 6"),
    ).rejects.toThrow();
    await expect(
      db.query("insert into public.emsp_guest_settings (id) values (false)"),
    ).rejects.toThrow();
  });
});

describe("payments and refunds", () => {
  it("keeps a guest payment's mode and limit together, and account payments without them", async () => {
    const g = await guests.createGuest({
      secretHash: "a".repeat(43),
      clientHash: null,
      now: new Date().toISOString(),
    });
    const { paymentId } = await guestStart(g.id, { payment: "held" });
    await expect(
      db.query(
        "update public.emsp_payments set settlement_mode = 'cover_rest' where id = $1",
        [paymentId],
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        "update public.emsp_payments set settlement_mode = 'cover_rest', limit_amount = 2500 where id = $1",
        [paymentId],
      ),
    ).rejects.toThrow(); // not above the hold
    await db.query(
      "update public.emsp_payments set settlement_mode = 'cover_rest', limit_amount = 7500 where id = $1",
      [paymentId],
    );
    // A saved card only in Charge the rest.
    await expect(
      db.query(
        "update public.emsp_payments set stripe_customer_id = 'cus_X1' where id = $1",
        [paymentId],
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        "update public.emsp_payments set shortfall_reason = 'covered' where id = $1",
        [paymentId],
      ),
    ).rejects.toThrow(); // a reason needs an amount
    await db.query(
      "update public.emsp_payments set shortfall_reason = 'covered', shortfall_amount = 100, review = 'rest_not_charged' where id = $1",
      [paymentId],
    );
  });

  it("reserves and sums refunds per charge, so the second charge's never count against the hold (N1)", async () => {
    const g = await guests.createGuest({
      secretHash: "b".repeat(43),
      clientHash: null,
      now: new Date().toISOString(),
    });
    const { paymentId } = await guestStart(g.id, { payment: "captured" });
    // captured_amount 1800 on the hold; a second charge of 3000 that succeeded.
    await db.query(
      `insert into public.emsp_payment_rest_charges (payment_id, amount, currency, status)
       values ($1, 3000, 'EUR', 'succeeded')`,
      [paymentId],
    );
    const reserve = (request: string, amount: number, charge?: string) =>
      asRole(db, "service_role", () =>
        db.query<{ outcome: string; refund: { id: string } | null }>(
          charge
            ? "select * from public.emsp_payment_reserve_refund($1, $2, $3, 'r', 'admin:a', $4)"
            : "select * from public.emsp_payment_reserve_refund($1, $2, $3, 'r', 'admin:a')",
          charge
            ? [paymentId, request, amount, charge]
            : [paymentId, request, amount],
        ),
      ).then((r) => r.rows[0]);
    const settle = (id: string) =>
      asRole(db, "service_role", () =>
        db.query(
          "select * from public.emsp_payment_settle_refund($1, 'succeeded', null)",
          [id],
        ),
      );

    // The rest: up to 3000, apart from the hold.
    const rest = await reserve("request-1", 2500, "rest");
    expect(rest.outcome).toBe("created");
    expect((await reserve("request-2", 600, "rest")).outcome).toBe("exceeds");
    // The hold (the default charge, as today's calls): up to 1800, whatever the rest took.
    const hold = await reserve("request-1", 1800);
    expect(hold.outcome).toBe("created");
    expect((await reserve("request-3", 1)).outcome).toBe("exceeds");
    // The same request and charge again is a replay; per charge.
    expect((await reserve("request-1", 1800)).outcome).toBe("replayed");
    expect((await reserve("request-1", 2500, "rest")).outcome).toBe("replayed");

    await settle(rest.refund!.id);
    await settle(hold.refund!.id);
    const {
      rows: [p],
    } = await db.query<{ refunded_amount: string; captured_amount: string }>(
      "select refunded_amount, captured_amount from public.emsp_payments where id = $1",
      [paymentId],
    );
    expect(Number(p.refunded_amount)).toBe(1800);
    expect(Number(p.refunded_amount)).toBeLessThanOrEqual(
      Number(p.captured_amount),
    );
    const {
      rows: [r],
    } = await db.query<{ refunded_amount: string }>(
      "select refunded_amount from public.emsp_payment_rest_charges where payment_id = $1",
      [paymentId],
    );
    expect(Number(r.refunded_amount)).toBe(2500);
  });

  it("refuses a rest refund when there is no succeeded second charge", async () => {
    const g = await guests.createGuest({
      secretHash: "c".repeat(43),
      clientHash: null,
      now: new Date().toISOString(),
    });
    const { paymentId } = await guestStart(g.id, { payment: "captured" });
    const { rows } = await asRole(db, "service_role", () =>
      db.query<{ outcome: string }>(
        "select * from public.emsp_payment_reserve_refund($1, 'request-9', 1, 'r', 'admin:a', 'rest')",
        [paymentId],
      ),
    );
    expect(rows[0].outcome).toBe("exceeds");
  });
});

describe("a session's first reported cost", () => {
  const session = async (status: string, data: Record<string, unknown>) => {
    const {
      rows: [s],
    } = await db.query<{ id: string; cost_first_seen_at: string | null }>(
      `insert into public.emsp_sessions
         (peer_id, country_code, party_id, session_id, data, status, start_date_time,
          kwh_e4, currency, last_updated)
       values ($1, 'NL', 'CPO', $2, $3, $4, now(), 0, 'EUR', now())
       returning id, cost_first_seen_at`,
      [PEER, randomUUID().slice(0, 30), JSON.stringify(data), status],
    );
    return s;
  };
  const update = async (id: string, set: string) => {
    const {
      rows: [s],
    } = await db.query<{ cost_first_seen_at: string | null }>(
      `update public.emsp_sessions set ${set} where id = $1 returning cost_first_seen_at`,
      [id],
    );
    return s.cost_first_seen_at;
  };
  const COST = { total_cost: { excl_vat: 1.5 } };

  it("is set once by a running update that carries total_cost, and never cleared", async () => {
    const s = await session("ACTIVE", {});
    expect(s.cost_first_seen_at).toBeNull();
    const seen = await update(s.id, `data = '${JSON.stringify(COST)}'::jsonb`);
    expect(seen).not.toBeNull();
    expect(await update(s.id, `data = '{}'::jsonb`)).toEqual(seen);
    expect(await update(s.id, "cost_first_seen_at = null")).toEqual(seen);
  });

  it("is not set by the update that ends the session, nor on a session that arrives ended", async () => {
    const s = await session("ACTIVE", {});
    expect(
      await update(
        s.id,
        `status = 'COMPLETED', data = '${JSON.stringify(COST)}'::jsonb`,
      ),
    ).toBeNull();
    expect((await session("COMPLETED", COST)).cost_first_seen_at).toBeNull();
    expect((await session("ACTIVE", COST)).cost_first_seen_at).not.toBeNull();
  });
});

describe("retention", () => {
  const DAY = 86_400_000;
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

  it("deletes a guest that never had a hold after 7 days, with its charges, and keeps its start", async () => {
    const old = await guests.createGuest({
      secretHash: randomUUID().replace(/-/g, "").padEnd(43, "x"),
      clientHash: null,
      now: ago(8),
    });
    const { commandId } = await guestStart(old.id, {
      status: "hold_failed",
      payment: "failed",
    });
    await addCharge({ commandId, guestId: old.id }, ago(8));
    const fresh = await guests.createGuest({
      secretHash: randomUUID().replace(/-/g, "").padEnd(43, "y"),
      clientHash: null,
      now: ago(6),
    });
    const paid = await guests.createGuest({
      secretHash: randomUUID().replace(/-/g, "").padEnd(43, "z"),
      clientHash: null,
      now: ago(8),
    });
    const held = await guestStart(paid.id, { payment: "held" });
    await addCharge({ commandId: held.commandId, guestId: paid.id }, ago(8));
    const open = await guests.createGuest({
      secretHash: randomUUID().replace(/-/g, "").padEnd(43, "w"),
      clientHash: null,
      now: ago(8),
    });
    const claimed = await guestStart(open.id, {
      status: "claimed",
      payment: "pending",
    });
    await addCharge({ commandId: claimed.commandId, guestId: open.id }, ago(8));

    const report = await retention();
    expect(report!.guestsDeleted).toBeGreaterThanOrEqual(1);
    expect(await guests.getGuest(old.id)).toBeNull();
    expect(await guests.getChargeById(commandId)).toBeNull();
    // The start and its payment are records of money and chargers: kept.
    const { rows } = await db.query(
      "select 1 from public.emsp_commands where id = $1",
      [commandId],
    );
    expect(rows).toHaveLength(1);
    expect(await guests.getGuest(fresh.id)).not.toBeNull();
    expect(await guests.getGuest(paid.id)).not.toBeNull();
    expect(await guests.getGuest(open.id)).not.toBeNull();
  });

  it("clears the secret 30 days after the last charge settled, keeping the bare ID", async () => {
    const g = await guests.createGuest({
      secretHash: "s".repeat(43),
      clientHash: "c".repeat(43),
      now: ago(60),
    });
    const settled = await guestStart(g.id, {
      payment: "captured",
      paymentUpdatedAt: ago(31),
    });
    await addCharge(
      {
        commandId: settled.commandId,
        guestId: g.id,
        email: "driver@example.com",
        clientHash: "d".repeat(43),
      },
      ago(60),
    );
    const recent = await guests.createGuest({
      secretHash: "t".repeat(43),
      clientHash: null,
      now: ago(60),
    });
    const r = await guestStart(recent.id, {
      payment: "captured",
      paymentUpdatedAt: ago(10),
    });
    await addCharge(
      {
        commandId: r.commandId,
        guestId: recent.id,
        email: "other@example.com",
      },
      ago(60),
    );

    await retention();
    const after = await guests.getGuest(g.id);
    expect(after).toMatchObject({ secretHash: null, clientHash: null });
    expect(after!.secretClearedAt).not.toBeNull();
    expect(await guests.findBySecretHash("s".repeat(43))).toBeNull();
    const charge = await guests.getChargeById(settled.commandId);
    expect(charge).toMatchObject({ email: null, clientHash: null });
    // Settled 10 days ago: kept.
    expect((await guests.getGuest(recent.id))!.secretHash).toBe("t".repeat(43));
    expect((await guests.getChargeById(r.commandId))!.email).toBe(
      "other@example.com",
    );
  });

  it("keeps the email while the payment is under review, and clears a no-hold charge's after 7 days", async () => {
    const g = await guests.createGuest({
      secretHash: "u".repeat(43),
      clientHash: null,
      now: ago(60),
    });
    const review = await guestStart(g.id, {
      payment: "captured",
      paymentUpdatedAt: ago(40),
      review: "cdr_above_hold",
    });
    await addCharge(
      {
        commandId: review.commandId,
        guestId: g.id,
        email: "review@example.com",
      },
      ago(60),
    );
    const noHold = await guestStart(g.id, {
      status: "hold_failed",
      payment: "failed",
    });
    await addCharge(
      {
        commandId: noHold.commandId,
        guestId: g.id,
        email: "nohold@example.com",
      },
      ago(8),
    );
    await retention();
    expect((await guests.getChargeById(review.commandId))!.email).toBe(
      "review@example.com",
    );
    expect((await guests.getChargeById(noHold.commandId))!.email).toBeNull();
  });

  it("runs once a day, and keeps a guest whose token still owes a push", async () => {
    const g = await guests.createGuest({
      secretHash: randomUUID().replace(/-/g, "").padEnd(43, "q"),
      clientHash: null,
      now: ago(8),
    });
    const { commandId } = await guestStart(g.id, {
      status: "hold_failed",
      payment: "failed",
    });
    const { token: t } = await addCharge({ commandId, guestId: g.id }, ago(8), {
      push: true,
      route: "direct",
    });
    await db.query(
      `insert into public.emsp_token_pushes (peer_id, token_id, token_last_updated, next_attempt_at)
       values ($1, $2, now(), now())`,
      [PEER, t.id],
    );
    expect(await retention()).toMatchObject({ ran: true });
    expect(await guests.getGuest(g.id)).not.toBeNull();
    // Within 23 hours of that run: nothing, even with the push landed.
    await db.query("delete from public.emsp_token_pushes where token_id = $1", [
      t.id,
    ]);
    expect(await guests.retention(new Date().toISOString())).toEqual({
      ran: false,
      guestsDeleted: 0,
      secretsCleared: 0,
      emailsCleared: 0,
      clientHashesCleared: 0,
      fingerprintsCleared: 0,
    });
    expect(await guests.getGuest(g.id)).not.toBeNull();
    // A day later it runs again.
    expect(
      await guests.retention(
        new Date(Date.now() + 24 * 3600_000).toISOString(),
      ),
    ).toMatchObject({ ran: true });
    expect(await guests.getGuest(g.id)).toBeNull();
  });

  it("clears card fingerprint hashes after 180 days", async () => {
    const g = await guests.createGuest({
      secretHash: "v".repeat(43),
      clientHash: null,
      now: ago(200),
    });
    const s = await guestStart(g.id, { payment: "captured" });
    await addCharge({ commandId: s.commandId, guestId: g.id }, ago(181));
    await db.query(
      "update public.emsp_guest_charges set fingerprint_hash = $2 where command_id = $1",
      [s.commandId, "f".repeat(43)],
    );
    await retention();
    expect(
      (await guests.getChargeById(s.commandId))!.fingerprintHash,
    ).toBeNull();
  });
});

describe("the guest store over the Data API", () => {
  it("scopes a charge to its guest: another guest reads nothing", async () => {
    const a = await guests.createGuest({
      secretHash: "1".repeat(43),
      clientHash: null,
      now: new Date().toISOString(),
    });
    const b = await guests.createGuest({
      secretHash: "2".repeat(43),
      clientHash: null,
      now: new Date().toISOString(),
    });
    const { commandId } = await guestStart(a.id, { payment: "held" });
    await addCharge({ commandId, guestId: a.id }, new Date().toISOString());
    expect(await guests.getCharge(a.id, commandId)).not.toBeNull();
    expect(await guests.getCharge(b.id, commandId)).toBeNull();
    expect(await guests.listCharges(b.id, 20)).toEqual([]);
    expect(
      (await guests.listCharges(a.id, 20)).map((c) => c.commandId),
    ).toEqual([commandId]);
    // One charge per start.
    expect(
      (await addCharge({ commandId, guestId: b.id }, new Date().toISOString()))
        .charge,
    ).toBeNull();
  });

  it("makes a charge with its token and push plan, one token per charge, and finds the charge by it", async () => {
    const g = await guests.createGuest({
      secretHash: "3".repeat(43),
      clientHash: null,
      now: new Date().toISOString(),
    });
    const { commandId } = await guestStart(g.id, { payment: "held" });
    const { charge, token: t } = await addCharge(
      { commandId, guestId: g.id },
      new Date().toISOString(),
      { push: true, route: "per_party" },
    );
    expect(charge).toMatchObject({
      tokenId: t.id,
      tokenType: "AD_HOC_USER",
      tokenPushRequired: true,
      tokenPushRoute: "per_party",
      tokenPushAt: null,
      tokenPushedAt: null,
    });
    expect((await guests.getChargeByToken(t.id))?.commandId).toBe(commandId);
    // The pushed stamp needs the attempt first; the attempt is kept once set.
    await guests.markTokenPushed(commandId, new Date().toISOString());
    expect((await guests.getChargeById(commandId))!.tokenPushedAt).toBeNull();
    const first = new Date(Date.now() - 5000).toISOString();
    await guests.markTokenPushAttempt(commandId, first);
    await guests.markTokenPushAttempt(commandId, new Date().toISOString());
    await guests.markTokenPushed(commandId, new Date().toISOString());
    const after = (await guests.getChargeById(commandId))!;
    expect(after.tokenPushAt).toBe(first);
    expect(after.tokenPushedAt).not.toBeNull();
    // Another start may not take the same token; a charge needs one.
    const two = await guestStart(g.id, { payment: "held" });
    await expect(
      guests.insertCharge(
        {
          commandId: two.commandId,
          guestId: g.id,
          tokenId: t.id,
          tokenType: "AD_HOC_USER",
          tokenPushRequired: false,
          tokenPushRoute: null,
        },
        new Date().toISOString(),
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        `insert into public.emsp_guest_charges (command_id, guest_id, token_type, token_push_required)
         values ($1, $2, 'AD_HOC_USER', false)`,
        [two.commandId, g.id],
      ),
    ).rejects.toThrow();
    // A push needs its route; no route without a push; no attempt without a push.
    const other = await tokens.insertToken(
      token({ driverRef: `guest:${g.id}` }),
    );
    for (const [required, route, at] of [
      [true, null, null],
      [false, "direct", null],
      [false, null, "now()"],
    ] as const)
      await expect(
        db.query(
          `insert into public.emsp_guest_charges
             (command_id, guest_id, token_id, token_type, token_push_required, token_push_route, token_push_at)
           values ($1, $2, $3, 'AD_HOC_USER', $4, $5, ${at ?? "null"})`,
          [two.commandId, g.id, other!.id, required, route],
        ),
      ).rejects.toThrow();
  });

  it("counts new guests per client and in total", async () => {
    const since = new Date(Date.now() - 1000).toISOString();
    const hash = "h".repeat(43);
    for (let i = 0; i < 3; i++)
      await guests.createGuest({
        secretHash: randomUUID().replace(/-/g, "").padEnd(43, String(i)),
        clientHash: hash,
        now: new Date().toISOString(),
      });
    const counts = await guests.countNewGuests(since, hash, 200);
    expect(counts.client).toBe(3);
    expect(counts.total).toBeGreaterThanOrEqual(3);
  });

  it("is closed to the browser roles", async () => {
    for (const table of [
      "emsp_guests",
      "emsp_guest_charges",
      "emsp_guest_blocks",
      "emsp_guest_settings",
      "emsp_payment_rest_charges",
    ])
      for (const role of ["anon", "authenticated"] as const)
        await expect(
          asRole(db, role, () => db.query(`select * from public.${table}`)),
        ).rejects.toThrow();
    for (const role of ["anon", "authenticated"] as const)
      await expect(
        asRole(db, role, () =>
          db.query("select * from public.emsp_guest_retention(now())"),
        ),
      ).rejects.toThrow();
  });
});

describe("the guest start's functions (migration 202612040001)", () => {
  /** A guest start at a given connector, in `status`, with its charge and token. */
  async function startAt(
    guestId: string,
    o: {
      status?: string;
      payment?: string | null;
      location?: string;
      evse?: string | null;
      connector?: string | null;
      clientHash?: string | null;
      endReason?: string | null;
    } = {},
  ) {
    const {
      rows: [c],
    } = await db.query<{ id: string }>(
      `insert into public.emsp_commands
         (type, driver_ref, request_id, peer_id, to_country_code, to_party_id,
          location_id, evse_uid, connector_id, status, deadline_at)
       values ('START_SESSION', $1, $2, $3, 'NL', 'CPO', $4, $5, $6, $7, now())
       returning id`,
      [
        `guest:${guestId}`,
        `req-${randomUUID()}`,
        PEER,
        o.location ?? "LOC9",
        o.evse === undefined ? "LOC9-1" : o.evse,
        o.connector === undefined ? "1" : o.connector,
        o.status ?? "claimed",
      ],
    );
    const { charge, token: t } = await addCharge(
      {
        commandId: c.id,
        guestId,
        clientHash: o.clientHash ?? null,
      },
      new Date().toISOString(),
    );
    if (o.endReason)
      await guests.updateCharge(
        c.id,
        { endReason: o.endReason },
        new Date().toISOString(),
      );
    if (o.payment)
      await db.query(
        `insert into public.emsp_payments
           (command_id, driver_ref, status, currency, hold_amount, settlement_mode, limit_amount)
         values ($1, $2, $3, 'EUR', 2500, 'stop_at_hold', 7500)`,
        [c.id, `guest:${guestId}`, o.payment],
      );
    return { commandId: c.id, charge: charge!, token: t };
  }

  async function guestId() {
    return (
      await guests.createGuest({
        secretHash: hashGuestSecret(newGuestSecret()),
        clientHash: null,
        now: new Date().toISOString(),
      })
    ).id;
  }

  it("counts card steps per guest, client, connector (ended unpaid) and in total, and failed steps", async () => {
    const g = await guestId();
    const client = `client${randomUUID().replace(/-/g, "")}`;
    const before = await guests.startCounts({
      now: new Date().toISOString(),
      guestId: g,
      clientHash: client,
      peerId: PEER,
      locationId: "LOC9",
      evseUid: "LOC9-1",
      connectorId: "1",
    });
    expect(before).toMatchObject({
      guestHour: 0,
      guestDay: 0,
      clientHour: 0,
      clientDay: 0,
      guestFailedDay: 0,
      clientFailedDay: 0,
    });
    await startAt(g, { clientHash: client });
    await startAt(g, {
      status: "hold_failed",
      clientHash: client,
      endReason: "card_declined",
    });
    // Another connector, and a step that ended for another reason.
    await startAt(g, {
      status: "hold_failed",
      connector: "2",
      endReason: "card_step_cancelled",
    });
    const after = await guests.startCounts({
      now: new Date().toISOString(),
      guestId: g,
      clientHash: client,
      peerId: PEER,
      locationId: "LOC9",
      evseUid: "LOC9-1",
      connectorId: "1",
    });
    expect(after).toMatchObject({
      guestHour: 3,
      guestDay: 3,
      clientHour: 2,
      clientDay: 2,
      guestFailedDay: 1,
      clientFailedDay: 1,
    });
    expect(after.connectorUnpaidHour - before.connectorUnpaidHour).toBe(1);
    expect(after.totalHour - before.totalHour).toBe(3);
    // Without a client, no client counts.
    expect(
      (
        await guests.startCounts({
          now: new Date().toISOString(),
          guestId: g,
          clientHash: null,
          peerId: PEER,
          locationId: "LOC9",
          evseUid: "LOC9-1",
          connectorId: "1",
        })
      ).clientDay,
    ).toBe(0);
    // An hour later the hour's counts are clear, the day's are not.
    const later = await guests.startCounts({
      now: new Date(Date.now() + 2 * 3_600_000).toISOString(),
      guestId: g,
      clientHash: client,
      peerId: PEER,
      locationId: "LOC9",
      evseUid: "LOC9-1",
      connectorId: "1",
    });
    expect(later).toMatchObject({ guestHour: 0, guestDay: 3, clientDay: 2 });
  });

  it("records declines on the charge and for the circuit breaker, in one step", async () => {
    const g = await guestId();
    const { commandId } = await startAt(g);
    const now = new Date().toISOString();
    const count = async () =>
      (
        await guests.startCounts({
          now,
          guestId: g,
          clientHash: null,
          peerId: PEER,
          locationId: "LOC9",
          evseUid: null,
          connectorId: null,
        })
      ).declinesRecent;
    const before = await count();
    expect(await guests.recordDecline(commandId, now)).toBe(1);
    expect(await guests.recordDecline(commandId, now)).toBe(2);
    expect((await guests.getChargeById(commandId))!.declines).toBe(2);
    expect((await count()) - before).toBe(2);
    expect(await guests.recordDecline(randomUUID(), now)).toBeNull();
  });

  it("blocks a subject once while a block is in force; a lifted one may be blocked again", async () => {
    const subject = `card${randomUUID().replace(/-/g, "")}`;
    const block = () =>
      guests.block({
        kind: "card",
        subject,
        reason: "above_hold",
        paymentId: null,
        actor: "system",
      });
    expect(await guests.blocked([{ kind: "card", subject }])).toBe(false);
    expect(await block()).toBe(true);
    expect(await block()).toBe(false);
    expect(
      await guests.blocked([
        { kind: "client", subject },
        { kind: "card", subject },
      ]),
    ).toBe(true);
    // Another kind with the same subject is not blocked.
    expect(await guests.blocked([{ kind: "client", subject }])).toBe(false);
    await db.query(
      "update public.emsp_guest_blocks set lifted_at = now(), lifted_by = 'admin:a' where subject = $1",
      [subject],
    );
    expect(await guests.blocked([{ kind: "card", subject }])).toBe(false);
    expect(await block()).toBe(true);
  });

  it("lists active guest tokens whose charge is final, and open card steps", async () => {
    const g = await guestId();
    const failed = await startAt(g, {
      status: "hold_failed",
      payment: "failed",
    });
    const held = await startAt(g, { status: "succeeded", payment: "held" });
    const noPayment = await startAt(g, { status: "hold_failed" });
    const open = await startAt(g, { status: "claimed", payment: "pending" });
    const listed = await guests.listTokensToEnd(500);
    expect(listed).toEqual(
      expect.arrayContaining([failed.commandId, noPayment.commandId]),
    );
    expect(listed).not.toContain(held.commandId);
    expect(listed).not.toContain(open.commandId);
    // Once the token ends, it is not listed.
    await tokens.updateToken(
      failed.token.id,
      {
        status: "expired",
        lastUpdated: new Date(Date.now() + 1000).toISOString(),
      },
      failed.token.revision,
    );
    expect(await guests.listTokensToEnd(500)).not.toContain(failed.commandId);

    const steps = await guests.listOpenCardSteps(500);
    expect(steps.map((c) => c.commandId)).toContain(open.commandId);
    const now = new Date().toISOString();
    expect(
      await guests.updateCharge(
        open.commandId,
        { cardStepId: "cs_test_sample", fingerprintHash: "fpHashSample00001" },
        now,
      ),
    ).toMatchObject({
      cardStepId: "cs_test_sample",
      fingerprintHash: "fpHashSample00001",
    });
    expect(
      await guests.updateCharge(
        open.commandId,
        { cardStepEndedAt: now, endReason: "card_step_expired" },
        now,
        { ifCardStepOpen: true },
      ),
    ).toMatchObject({ endReason: "card_step_expired" });
    // Only once.
    expect(
      await guests.updateCharge(
        open.commandId,
        { endReason: "card_declined" },
        now,
        { ifCardStepOpen: true },
      ),
    ).toBeNull();
    expect(
      (await guests.listOpenCardSteps(500)).map((c) => c.commandId),
    ).not.toContain(open.commandId);
  });

  it("the payment store keeps a guest payment's mode, limit and shortfall reason, and lists held guest payments", async () => {
    const payments = new SupabasePaymentStore(
      "https://db.example.test",
      "key",
      pgliteRest(db),
    );
    const g = await guestId();
    const { commandId } = await startAt(g);
    const p = await payments.insert(
      {
        commandId,
        driverRef: `guest:${g}`,
        currency: "EUR",
        holdAmount: 2500,
        paymentMethodId: null,
        settlementMode: "cover_rest",
        limitAmount: 7500,
      },
      new Date().toISOString(),
    );
    expect(p).toMatchObject({
      settlementMode: "cover_rest",
      limitAmount: 7500,
      shortfallReason: null,
    });
    const held = await payments.transition(
      p!.id,
      ["pending"],
      { status: "held", authorizedAmount: 2500 },
      new Date().toISOString(),
    );
    expect((await payments.listHeldGuest(500)).map((x) => x.id)).toContain(
      held!.id,
    );
    const captured = await payments.transition(
      p!.id,
      ["held"],
      {
        status: "captured",
        capturedAmount: 2500,
        shortfallAmount: 500,
        shortfallReason: "covered",
      },
      new Date().toISOString(),
    );
    expect(captured).toMatchObject({
      shortfallAmount: 500,
      shortfallReason: "covered",
    });
    expect((await payments.listHeldGuest(500)).map((x) => x.id)).not.toContain(
      p!.id,
    );
  });

  it("is closed to the browser roles", async () => {
    for (const role of ["anon", "authenticated"] as const) {
      await expect(
        asRole(db, role, () =>
          db.query("select * from public.emsp_guest_declines"),
        ),
      ).rejects.toThrow();
      for (const sql of [
        "select * from public.emsp_guest_tokens_to_end(1)",
        `select * from public.emsp_guest_record_decline('${randomUUID()}', now())`,
        `select * from public.emsp_guest_block('card', 'subjectSample0001', 'admin', null, 'x')`,
        `select * from public.emsp_guest_start_counts(now(), '${randomUUID()}', null, '${PEER}', 'L', null, null)`,
      ])
        await expect(asRole(db, role, () => db.query(sql))).rejects.toThrow();
    }
  });
});

describe("after the start (migration 202612050001)", () => {
  const rest = () => pgliteRest(db);
  const payStore = () =>
    new SupabasePaymentStore("https://db.example.test", "key", rest());
  const at = (daysAgo: number) =>
    new Date(Date.now() - daysAgo * 86_400_000).toISOString();

  async function newGuestRow(createdDaysAgo = 60) {
    const g = await guests.createGuest({
      secretHash: hashGuestSecret(newGuestSecret()),
      clientHash: null,
      now: at(createdDaysAgo),
    });
    return g.id;
  }

  it("stamps settled_at when a payment enters a final status, and later writes leave it", async () => {
    const g = await newGuestRow();
    const { paymentId } = await guestStart(g, { payment: "held" });
    const store = payStore();
    expect((await store.get(paymentId!))!.settledAt).toBeNull();
    const settled = at(40);
    const done = await store.transition(
      paymentId!,
      ["held"],
      { status: "captured", capturedAmount: 1800 },
      settled,
    );
    expect(done!.settledAt).toBe(settled);
    // The sweep's hourly write, a review closed, a refund: none moves it.
    const later = await store.transition(
      paymentId!,
      ["captured"],
      { error: "looked up" },
      new Date().toISOString(),
    );
    expect(later!.settledAt).toBe(settled);
    expect(later!.updatedAt).not.toBe(settled);
  });

  it("retention counts 30 days from settlement though the sweep keeps writing the payment", async () => {
    // Two guests with a settled charge 40 and 20 days old, each also with a payment
    // the sweep wrote an hour ago (an unreviewed hold_unknown).
    const make = async (settledDaysAgo: number) => {
      const g = await newGuestRow();
      for (const payment of ["captured", "expired"]) {
        const { commandId, paymentId } = await guestStart(g, {
          payment,
          paymentUpdatedAt: at(settledDaysAgo),
          commandUpdatedAt: at(settledDaysAgo),
        });
        await addCharge({ commandId, guestId: g }, at(settledDaysAgo));
        if (payment === "expired")
          await db.query(
            "update public.emsp_payments set review = 'hold_unknown', updated_at = $2 where id = $1",
            [paymentId, at(1 / 24)],
          );
      }
      return g;
    };
    const old = await make(40);
    const recent = await make(20);
    await retention();
    expect((await guests.getGuest(old))!.secretClearedAt).not.toBeNull();
    expect((await guests.getGuest(recent))!.secretHash).not.toBeNull();
  });

  it("clears the email 30 days after settlement, not after the last write, and keeps it before", async () => {
    const make = async (settledDaysAgo: number) => {
      const g = await newGuestRow();
      const { commandId, paymentId } = await guestStart(g, {
        payment: "captured",
        paymentUpdatedAt: at(settledDaysAgo),
        commandUpdatedAt: at(settledDaysAgo),
      });
      await addCharge(
        { commandId, guestId: g, email: "driver@example.com" },
        at(settledDaysAgo),
      );
      await db.query(
        "update public.emsp_payments set updated_at = now() where id = $1",
        [paymentId],
      );
      return commandId;
    };
    const old = await make(31);
    const recent = await make(29);
    await retention();
    expect((await guests.getChargeById(old))!.email).toBeNull();
    expect((await guests.getChargeById(recent))!.email).toBe(
      "driver@example.com",
    );
  });

  async function chargeRow() {
    const g = await newGuestRow(0);
    const { commandId } = await guestStart(g, { payment: "held" });
    await addCharge({ commandId, guestId: g }, at(0));
    return commandId;
  }

  it("claims emails within the caps: per charge, per address a day, in total an hour", async () => {
    await db.query("delete from public.emsp_guest_emails");
    const a = await chargeRow();
    const b = await chargeRow();
    const claim = (
      commandId: string,
      address: string,
      o: Partial<{ kind: "link" | "copy"; total: number; now: string }> = {},
    ) =>
      guests.claimEmail({
        commandId,
        kind: o.kind ?? "link",
        addressHash: address.padEnd(20, "x"),
        now: o.now ?? new Date().toISOString(),
        perCharge: 2,
        perAddress: 3,
        total: o.total ?? 50,
      });
    expect(await claim(a, "one")).toBe("ok");
    expect(await claim(a, "one")).toBe("ok");
    expect(await claim(a, "two")).toBe("charge");
    expect((await guests.getChargeById(a))!.emailSends).toBe(2);
    expect(await claim(b, "one")).toBe("ok");
    expect(await claim(b, "one")).toBe("address");
    expect(await claim(b, "two", { total: 3 })).toBe("total");
    // Another kind is counted apart, per charge in the last day.
    expect(await claim(a, "one", { kind: "copy" })).toBe("ok");
    expect(await claim(a, "one", { kind: "copy" })).toBe("ok");
    expect(await claim(a, "one", { kind: "copy" })).toBe("charge");
    // The link emails of a charge are counted for good; the log only for a day.
    const nextWeek = at(-7);
    expect(await claim(a, "one", { now: nextWeek })).toBe("charge");
    expect(await claim(a, "one", { kind: "copy", now: nextWeek })).toBe("ok");
    expect(await claim(randomUUID(), "one")).toBe("not_found");
  });

  it("counts at most the reports a charge may have, and changes a link only at its version", async () => {
    const a = await chargeRow();
    const now = new Date().toISOString();
    for (let i = 0; i < 3; i++)
      expect(await guests.claimReport(a, 3, now)).toBe(true);
    expect(await guests.claimReport(a, 3, now)).toBe(false);
    expect((await guests.getChargeById(a))!.problemReports).toBe(3);
    expect(await guests.changeLink(a, 1, true, now)).toMatchObject({
      linkVersion: 2,
      linkOff: true,
    });
    expect(await guests.changeLink(a, 1, false, now)).toBeNull();
    expect(await guests.setEmail(a, "a@example.com", now)).toMatchObject({
      email: "a@example.com",
    });
    expect(
      (await guests.listChargesBetween(at(1), at(-1), 500)).map(
        (c) => c.commandId,
      ),
    ).toContain(a);
  });

  it("keeps a guest report's charge, and takes an account report as before", async () => {
    const a = await chargeRow();
    const store = new SupabaseDriverAppStore(
      "https://db.example.test",
      "key",
      rest(),
    );
    const base = {
      locationId: "loc",
      evseUid: null,
      category: "other" as const,
      message: "Broken",
      photoType: null,
      photoBase64: null,
    };
    const guest = await store.addReport(
      { ...base, driverRef: `guest:${randomUUID()}`, commandId: a },
      new Date().toISOString(),
    );
    const account = await store.addReport(
      { ...base, driverRef: randomUUID() },
      new Date().toISOString(),
    );
    const listed = await store.listReports({ limit: 100 });
    expect(listed.find((r) => r.id === guest.id)!.commandId).toBe(a);
    expect(listed.find((r) => r.id === account.id)!.commandId).toBeNull();
  });

  it("lists and lifts blocks", async () => {
    const subject = randomUUID().replace(/-/g, "");
    await guests.block({
      kind: "card",
      subject,
      reason: "admin",
      paymentId: null,
      actor: "admin:x",
    });
    const mine = (await guests.listBlocks(500)).find(
      (b) => b.subject === subject,
    )!;
    const now = new Date().toISOString();
    expect(await guests.liftBlock(mine.id, "admin:y", now)).toMatchObject({
      liftedAt: now,
    });
    expect(await guests.liftBlock(mine.id, "admin:y", now)).toBeNull();
    expect(await guests.blocked([{ kind: "card", subject }])).toBe(false);
  });

  it("reads guest payments, shortfalls and the running cost by operator; only the service role may", async () => {
    const g = await newGuestRow(0);
    const { commandId, paymentId } = await guestStart(g, { payment: "held" });
    const {
      rows: [cdr],
    } = await db.query<{ id: string }>(
      `insert into public.emsp_cdrs
         (peer_id, country_code, party_id, cdr_id, data, start_date_time, end_date_time,
          currency, total_energy_e4, total_cost_excl_vat_e4, last_updated, command_id, source)
       values ($1, 'NL', 'CPO', $2, '{}', now(), now(), 'EUR', 0, 0, now(), $3, 'push')
       returning id`,
      [PEER, `cdr-${randomUUID().slice(0, 20)}`, commandId],
    );
    await db.query(
      `update public.emsp_payments
       set settlement_mode = 'cover_rest', limit_amount = 7500, cdr_id = $2,
           shortfall_amount = 500, shortfall_reason = 'covered'
       where id = $1`,
      [paymentId, cdr.id],
    );
    await db.query(
      `insert into public.emsp_sessions
         (peer_id, country_code, party_id, session_id, data, start_date_time, status,
          kwh_e4, currency, last_updated)
       values ($1, 'NL', 'CPO', $2, '{"total_cost":{"excl_vat":1}}', now(), 'ACTIVE',
          0, 'EUR', now())`,
      [PEER, `s-${randomUUID().slice(0, 20)}`],
    );
    const store = payStore();
    const borne = await store.listGuest({
      since: at(1),
      borne: true,
      limit: 100,
    });
    expect(borne.map((p) => p.id)).toContain(paymentId);
    const range = { from: at(30), to: at(-1) };
    expect(await store.guestShortfalls(range)).toEqual([
      {
        peerId: PEER,
        day: new Date().toISOString().slice(0, 10),
        currency: "EUR",
        amount: 500,
      },
    ]);
    const sessions = new SupabaseSessionStore(
      "https://db.example.test",
      "key",
      rest(),
    );
    expect(await sessions.costReporting(at(30))).toContainEqual(
      expect.objectContaining({
        peerId: PEER,
        countryCode: "NL",
        partyId: "CPO",
      }),
    );
    for (const call of [
      "select * from public.emsp_guest_emails",
      "select * from public.emsp_guest_shortfalls(now(), now(), null)",
      "select * from public.emsp_session_cost_reports(now())",
      `select * from public.emsp_guest_claim_report('${commandId}', 3, now())`,
    ])
      for (const role of ["anon", "authenticated"] as const)
        await expect(asRole(db, role, () => db.query(call))).rejects.toThrow(
          /permission denied/,
        );
  });
});
