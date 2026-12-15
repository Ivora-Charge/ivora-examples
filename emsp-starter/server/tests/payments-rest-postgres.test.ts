import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import {
  cdrForSession,
  sampleCdrToken,
  sampleLocations,
  sampleSessions,
} from "@/lib/mock-cpo/sample-data";
import { hashGuestSecret, newGuestSecret } from "@/lib/guests/secret";
import { SupabaseGuestStore } from "@/lib/guests/store-supabase";
import type { PaymentDeps } from "@/lib/payments/registry";
import { finishRest, recordLateSuccess } from "@/lib/payments/rest";
import { PaymentError, refundCharges } from "@/lib/payments/settle";
import type { PaymentIntent } from "@/lib/payments/stripe";
import { handleEvent } from "@/lib/payments/webhook";
import {
  MemoryPaymentStore,
  type Payment,
  type PaymentPatch,
  type PaymentStore,
} from "@/lib/payments/store";
import { SupabasePaymentStore } from "@/lib/payments/store-supabase";
import { MemorySessionStore, type SessionStore } from "@/lib/sessions/store";
import { SupabaseSessionStore } from "@/lib/sessions/store-supabase";
import { MIGRATIONS } from "@/lib/setup/migrations";
import { SupabaseTokenStore } from "@/lib/tokens/store-supabase";
import { gated, transitionOf } from "./support/gate";
import { applyMigrations, asRole, migratedDatabase } from "./support/pglite";
import { pgliteRest } from "./support/pglite-rest";

/**
 * The second charge of Charge the rest in Postgres (PGlite), through the store the
 * server uses: the reserved row (one per payment), the refund functions that reserve
 * and sum per charge (Amendment 1, N1), the words migration 202612070001 adds, and
 * reconciliation with a second charge. Nothing leaves the process.
 */
const PEER = "8b0f0b5e-3c47-4c1e-9d55-4f1f0f8d2b11";
const NOW = "2026-12-07T10:00:00.000Z";
const URL_ = "https://db.example.test";
const KEY = "test-service-role-key";
const MIGRATION = "202612070001_guest_second_charge.sql";
const saved = { ...process.env };

let db: PGlite;
let payments: SupabasePaymentStore;
let sessions: SupabaseSessionStore;

beforeAll(async () => {
  db = await migratedDatabase();
  payments = new SupabasePaymentStore(URL_, KEY, pgliteRest(db));
  sessions = new SupabaseSessionStore(URL_, KEY, pgliteRest(db));
  await db.query(
    "insert into public.emsp_ocpi_peers (id, label, direction) values ($1, 'CPO', 'outbound')",
    [PEER],
  );
}, 60_000);
afterAll(async () => {
  await db?.close();
});
beforeEach(() => {
  // Demo mode: a refund settles with no Stripe call (lib/payments/settle.ts).
  process.env.DEMO_MODE = "on";
});
afterEach(() => {
  process.env = { ...saved };
});

/** A guest's START_SESSION command row. */
async function command(): Promise<{ id: string; driverRef: string }> {
  const driverRef = `guest:${crypto.randomUUID()}`;
  const {
    rows: [row],
  } = await db.query<{ id: string }>(
    `insert into public.emsp_commands (type, driver_ref, request_id, peer_id, to_country_code,
       to_party_id, location_id, authorization_reference, deadline_at)
     values ('START_SESSION', $1, $2, $3, 'ZZ', 'MCK', 'LOC1', $4, now()) returning id`,
    [driverRef, `req-${crypto.randomUUID()}`, PEER, crypto.randomUUID()],
  );
  return { id: row.id, driverRef };
}

let n = 0;
/** A Charge the rest payment, captured at its €25.00 hold from a €40.00 bill. */
async function captured(store: PaymentStore = payments): Promise<Payment> {
  const c =
    store === payments
      ? await command()
      : { id: crypto.randomUUID(), driverRef: `guest:${crypto.randomUUID()}` };
  const p = (await store.insert(
    {
      commandId: c.id,
      driverRef: c.driverRef,
      currency: "EUR",
      holdAmount: 2500,
      paymentMethodId: null,
      settlementMode: "charge_rest",
      limitAmount: 7500,
    },
    NOW,
  ))!;
  return (await store.transition(
    p.id,
    ["pending"],
    {
      status: "captured",
      authorizedAmount: 2500,
      capturedAmount: 2500,
      paymentIntentId: `pi_Hold${++n}`,
      paymentMethodId: `pm_Card${n}`,
      stripeCustomerId: `cus_Guest${n}`,
      restDeadline: "2026-12-14T10:00:00.000Z",
      cdrCurrency: "EUR",
      cdrAmount: 4000,
    },
    NOW,
  ))!;
}

/** The payment with its second charge of €15.00 paid. */
async function twoCharges(store: PaymentStore = payments) {
  const p = await captured(store);
  const { rest } = await store.reserveRest(
    { paymentId: p.id, amount: 1500, currency: "EUR" },
    NOW,
  );
  const paid = (await store.updateRest(
    rest.id,
    ["pending"],
    { status: "succeeded", paymentIntentId: `pi_Rest${n}` },
    NOW,
  ))!;
  return { p, rest: paid };
}

const deps = (store: PaymentStore = payments): PaymentDeps =>
  ({
    payments: store,
    peers: { audit: async () => undefined },
    stripe: null,
    mailer: null,
    actor: "admin:test",
  }) as unknown as PaymentDeps;

let rid = 0;
const refund = (p: Payment, amount: number, store: PaymentStore = payments) =>
  refundCharges(
    {
      paymentId: p.id,
      amount,
      requestId: `refund-pg-${String(++rid).padStart(4, "0")}`,
      reason: "The operator corrected the bill",
    },
    deps(store),
  );

/** What the database holds as refunded, per charge, with what each charge took. */
async function refunded(p: Payment) {
  const {
    rows: [row],
  } = await db.query<{
    hold: string;
    captured: string;
    rest: string;
    amount: string;
  }>(
    `select p.refunded_amount as hold, p.captured_amount as captured,
       r.refunded_amount as rest, r.amount
     from public.emsp_payments p
     join public.emsp_payment_rest_charges r on r.payment_id = p.id where p.id = $1`,
    [p.id],
  );
  const out = {
    hold: Number(row.hold),
    rest: Number(row.rest),
  };
  // The check constraints' own rule, read back: refunded <= charged, per charge.
  expect(out.hold).toBeLessThanOrEqual(Number(row.captured));
  expect(out.rest).toBeLessThanOrEqual(Number(row.amount));
  return out;
}

describe("the reserved row: one second charge per payment", () => {
  it("is made once however many ask at once, and everyone gets that row", async () => {
    const p = await captured();
    const all = await Promise.all(
      [1500, 1500, 900, 1500].map((amount) =>
        payments.reserveRest({ paymentId: p.id, amount, currency: "EUR" }, NOW),
      ),
    );
    expect(all.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(all.map((r) => r.rest.id)).size).toBe(1);
    const { rows } = await db.query(
      "select amount, status from public.emsp_payment_rest_charges where payment_id = $1",
      [p.id],
    );
    expect(rows).toHaveLength(1);
    expect(await payments.getRest(p.id)).toMatchObject({
      paymentId: p.id,
      amount: all.find((r) => r.created)!.rest.amount,
      currency: "EUR",
      status: "pending",
      paymentIntentId: null,
      failureCode: null,
      canceledAt: null,
      refundedAmount: 0,
      disputedAt: null,
    });
    // The table refuses a second row for the payment, whoever writes it.
    await expect(
      db.query(
        "insert into public.emsp_payment_rest_charges (payment_id, amount, currency) values ($1, 100, 'EUR')",
        [p.id],
      ),
    ).rejects.toThrow(/unique|duplicate/i);
  });

  it("changes by compare-and-swap on its status, and its PaymentIntent is found again", async () => {
    const p = await captured();
    const { rest } = await payments.reserveRest(
      { paymentId: p.id, amount: 1500, currency: "EUR" },
      NOW,
    );
    const [a, b] = await Promise.all([
      payments.updateRest(
        rest.id,
        ["pending"],
        {
          status: "failed",
          failureCode: "card_declined",
          paymentIntentId: "pi_RestCas1",
        },
        NOW,
      ),
      payments.updateRest(rest.id, ["pending"], { status: "succeeded" }, NOW),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    const now = (await payments.getRest(p.id))!;
    if (now.status === "failed") {
      expect(await payments.getRestByIntent("pi_RestCas1")).toMatchObject({
        id: rest.id,
      });
      // The cancel is confirmed once.
      const cancels = await Promise.all([
        payments.updateRest(rest.id, ["failed"], { canceledAt: NOW }, NOW, {
          ifUncanceled: true,
        }),
        payments.updateRest(rest.id, ["failed"], { canceledAt: NOW }, NOW, {
          ifUncanceled: true,
        }),
      ]);
      expect(cancels.filter(Boolean)).toHaveLength(1);
    }
    expect(await payments.getRestByIntent("pi_Nobody")).toBeNull();
    expect(await payments.listRests([p.id, crypto.randomUUID()])).toHaveLength(
      1,
    );
  });

  it("lists what the sweep still has to do: pending rows, failed ones with an unconfirmed cancel, and saved cards not deleted", async () => {
    await db.exec(
      "delete from public.emsp_payment_refunds; delete from public.emsp_payment_rest_charges; delete from public.emsp_payments;",
    );
    const make = async (
      patch: Parameters<PaymentStore["updateRest"]>[2] | null,
      at: string,
    ) => {
      const p = await captured();
      const { rest } = await payments.reserveRest(
        { paymentId: p.id, amount: 1500, currency: "EUR" },
        at,
      );
      if (patch) await payments.updateRest(rest.id, ["pending"], patch, at);
      return { p, rest };
    };
    const pending = await make(null, "2026-12-07T10:00:03.000Z");
    const uncancelled = await make(
      {
        status: "failed",
        failureCode: "card_declined",
        paymentIntentId: "pi_RestOpen1",
      },
      "2026-12-07T10:00:01.000Z",
    );
    await make({ status: "succeeded", paymentIntentId: "pi_RestOpen2" }, NOW);
    await make({ status: "failed", failureCode: "rest_too_late" }, NOW);
    const cancelled = await make(
      {
        status: "failed",
        failureCode: "card_declined",
        paymentIntentId: "pi_RestOpen3",
      },
      NOW,
    );
    await payments.updateRest(
      cancelled.rest.id,
      ["failed"],
      { canceledAt: NOW },
      NOW,
    );
    // The one changed longest ago first.
    expect((await payments.listRestOpen(10)).map((r) => r.id)).toEqual([
      uncancelled.rest.id,
      pending.rest.id,
    ]);
    expect((await payments.listRestOpen(1)).map((r) => r.id)).toEqual([
      uncancelled.rest.id,
    ]);

    // Saved cards: every payment above has one; a deleted one drops out, once.
    expect(await payments.listSavedCards(10)).toHaveLength(5);
    const [first, second] = await Promise.all([
      payments.transition(
        pending.p.id,
        ["captured"],
        { cardDeletedAt: NOW },
        NOW,
        {
          ifCardKept: true,
        },
      ),
      payments.transition(
        pending.p.id,
        ["captured"],
        { cardDeletedAt: NOW },
        NOW,
        {
          ifCardKept: true,
        },
      ),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    const left = await payments.listSavedCards(10);
    expect(left).toHaveLength(4);
    expect(left.map((p) => p.id)).not.toContain(pending.p.id);
    expect((await payments.get(pending.p.id))!).toMatchObject({
      stripeCustomerId: pending.p.stripeCustomerId,
      restDeadline: "2026-12-14T10:00:00.000Z",
      cardDeletedAt: NOW,
      holdDisputedAt: null,
    });
  });

  it("a payment's shortfall is written once: the compare-and-swap on its reason", async () => {
    const p = await captured();
    const write = () =>
      payments.transition(
        p.id,
        ["captured"],
        {
          shortfallAmount: 1500,
          shortfallReason: "rest_too_late",
          review: "rest_not_charged",
        },
        NOW,
        { ifShortfallReason: null },
      );
    const both = await Promise.all([write(), write()]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(
      await payments.transition(
        p.id,
        ["captured"],
        { shortfallAmount: null, shortfallReason: null },
        NOW,
        {
          ifShortfallReason: "rest_too_late",
        },
      ),
    ).toMatchObject({ shortfallReason: null });
  });

  it("is for the service role only, and is never deleted", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await expect(
        asRole(db, role, () =>
          db.query("select * from public.emsp_payment_rest_charges"),
        ),
      ).rejects.toThrow(/permission denied/);
    await expect(
      asRole(db, "service_role", () =>
        db.query("delete from public.emsp_payment_rest_charges"),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("N1: the refund functions reserve and sum per charge", () => {
  const reserve = (
    p: Payment,
    requestId: string,
    amount: number,
    charge?: "hold" | "rest",
  ) =>
    payments.reserveRefund({
      paymentId: p.id,
      requestId,
      amount,
      reason: "Test refund",
      actor: "admin:test",
      charge,
    });

  it("a refund larger than the second charge is refused against that charge alone, and never counts against the hold", async () => {
    const { p } = await twoCharges();
    expect((await reserve(p, "refund-0001", 1501, "rest")).outcome).toBe(
      "exceeds",
    );
    const rest = await reserve(p, "refund-0002", 1500, "rest");
    expect(rest).toMatchObject({
      outcome: "created",
      refund: { charge: "rest", amount: 1500, status: "pending" },
    });
    // The second charge is used up; the hold's €25.00 is untouched by it.
    expect((await reserve(p, "refund-0003", 1, "rest")).outcome).toBe(
      "exceeds",
    );
    expect((await reserve(p, "refund-0004", 2501)).outcome).toBe("exceeds");
    const hold = await reserve(p, "refund-0005", 2500);
    expect(hold).toMatchObject({
      outcome: "created",
      refund: { charge: "hold", amount: 2500 },
    });
    expect((await reserve(p, "refund-0006", 1)).outcome).toBe("exceeds");

    await payments.settleRefund(rest.refund!.id, "succeeded", "re_Rest1");
    expect(await refunded(p)).toEqual({ hold: 0, rest: 1500 });
    await payments.settleRefund(hold.refund!.id, "succeeded", "re_Hold1");
    expect(await refunded(p)).toEqual({ hold: 2500, rest: 1500 });
    // Stripe fails the second charge's refund later: only that charge gets it back.
    await payments.settleRefund(rest.refund!.id, "failed", null);
    expect(await refunded(p)).toEqual({ hold: 2500, rest: 0 });
    expect((await reserve(p, "refund-0007", 1500, "rest")).outcome).toBe(
      "created",
    );
    expect((await reserve(p, "refund-0008", 1)).outcome).toBe("exceeds");
  });

  it("two refunds of the second charge at once never reserve more than it took", async () => {
    const { p } = await twoCharges();
    const both = await Promise.all([
      reserve(p, "refund-0011", 1000, "rest"),
      reserve(p, "refund-0012", 1000, "rest"),
      reserve(p, "refund-0013", 1000, "rest"),
    ]);
    expect(both.filter((r) => r.outcome === "created")).toHaveLength(1);
    expect(both.filter((r) => r.outcome === "exceeds")).toHaveLength(2);
  });

  it("one request ID makes one row per charge, and each replays its own", async () => {
    const { p } = await twoCharges();
    const a = await reserve(p, "refund-0021", 700, "rest");
    const b = await reserve(p, "refund-0021", 300, "hold");
    expect([a.outcome, b.outcome]).toEqual(["created", "created"]);
    expect(await reserve(p, "refund-0021", 1, "rest")).toMatchObject({
      outcome: "replayed",
      refund: { id: a.refund!.id, charge: "rest", amount: 700 },
    });
    // With no charge named, it is the hold's, as before this build.
    expect(await reserve(p, "refund-0021", 1)).toMatchObject({
      outcome: "replayed",
      refund: { id: b.refund!.id, charge: "hold", amount: 300 },
    });
    await expect(
      db.query(
        "select * from public.emsp_payment_reserve_refund($1, 'refund-0022', 1, '', 'a', 'both')",
        [p.id],
      ),
    ).rejects.toThrow(/charge must be hold or rest/);
  });

  it("a second charge that is not paid has nothing to refund", async () => {
    const p = await captured();
    expect((await reserve(p, "refund-0031", 1, "rest")).outcome).toBe(
      "exceeds",
    );
    const { rest } = await payments.reserveRest(
      { paymentId: p.id, amount: 1500, currency: "EUR" },
      NOW,
    );
    expect((await reserve(p, "refund-0032", 1, "rest")).outcome).toBe(
      "exceeds",
    );
    await payments.updateRest(
      rest.id,
      ["pending"],
      { status: "failed", failureCode: "card_declined" },
      NOW,
    );
    expect((await reserve(p, "refund-0033", 1, "rest")).outcome).toBe(
      "exceeds",
    );
    // The hold's capture is refundable as ever.
    expect((await reserve(p, "refund-0034", 2500)).outcome).toBe("created");
  });

  it("a refund that spans both charges: the second charge in full, then the hold, each summed on its own", async () => {
    const { p } = await twoCharges();
    const { refunds } = await refund(p, 2000);
    expect(refunds.map((r) => [r.charge, r.amount, r.status])).toEqual([
      ["rest", 1500, "succeeded"],
      ["hold", 500, "succeeded"],
    ]);
    expect(await refunded(p)).toEqual({ hold: 500, rest: 1500 });
    // €20.00 is left, on the hold's charge: one cent more is refused, the rest goes.
    await expect(refund(p, 2001)).rejects.toThrow(PaymentError);
    await refund(p, 2000);
    expect(await refunded(p)).toEqual({ hold: 2500, rest: 1500 });
    await expect(refund(p, 1)).rejects.toThrow(
      "That is more than what is left to refund.",
    );
  });

  it("a refund while one charge is disputed takes only from the other", async () => {
    const { p, rest } = await twoCharges();
    // The hold's charge is disputed: only the second charge's €15.00 is offered.
    await payments.transition(p.id, ["captured"], { holdDisputedAt: NOW }, NOW);
    await expect(refund(p, 1501)).rejects.toThrow(
      /The first charge is disputed/,
    );
    expect(await refunded(p)).toEqual({ hold: 0, rest: 0 });
    const a = await refund(p, 1000);
    expect(a.refunds.map((r) => [r.charge, r.amount])).toEqual([
      ["rest", 1000],
    ]);
    expect(await refunded(p)).toEqual({ hold: 0, rest: 1000 });

    // The other way round, on another payment.
    const other = await twoCharges();
    await payments.updateRest(
      other.rest.id,
      ["succeeded"],
      { disputedAt: NOW },
      NOW,
    );
    await expect(refund(other.p, 2501)).rejects.toThrow(
      /The second charge is disputed/,
    );
    const b = await refund(other.p, 2500);
    expect(b.refunds.map((r) => [r.charge, r.amount])).toEqual([
      ["hold", 2500],
    ]);
    expect(await refunded(other.p)).toEqual({ hold: 2500, rest: 0 });
    expect(rest.id).not.toBe(other.rest.id);
  });

  it("the check constraints refuse a refunded amount above what a charge took, whoever writes it", async () => {
    const { p } = await twoCharges();
    await expect(
      db.query(
        "update public.emsp_payments set refunded_amount = captured_amount + 1 where id = $1",
        [p.id],
      ),
    ).rejects.toThrow(/check constraint/);
    await expect(
      db.query(
        "update public.emsp_payment_rest_charges set refunded_amount = amount + 1 where payment_id = $1",
        [p.id],
      ),
    ).rejects.toThrow(/check constraint/);
    // Many refunds, some failing: the sums never pass either charge.
    for (const amount of [900, 900, 900, 900, 400]) {
      const done = await refund(p, amount).catch((e) => e);
      if (done instanceof Error) expect(done).toBeInstanceOf(PaymentError);
      await refunded(p);
    }
    expect(await refunded(p)).toEqual({ hold: 2500, rest: 1500 });
  });

  it("the memory store reserves and sums the same way", async () => {
    const mem = new MemoryPaymentStore();
    const { p } = await twoCharges(mem);
    const a = await refund(p, 2000, mem);
    expect(a.refunds.map((r) => [r.charge, r.amount, r.status])).toEqual([
      ["rest", 1500, "succeeded"],
      ["hold", 500, "succeeded"],
    ]);
    expect((await mem.get(p.id))!.refundedAmount).toBe(500);
    expect((await mem.getRest(p.id))!.refundedAmount).toBe(1500);
    await expect(refund(p, 2001, mem)).rejects.toThrow(PaymentError);
    await refund(p, 2000, mem);
    expect((await mem.get(p.id))!.refundedAmount).toBe(2500);
  });
});

describe("migration 202612070001", () => {
  it("is listed for Setup with a probe that turns true with it", () => {
    expect(MIGRATIONS.at(-1)).toMatchObject({
      file: MIGRATION,
      probe: { rpc: "emsp_payment_rest_reconciliation" },
    });
  });

  it(
    "adds the review rest_late_success and the shortfall reason rest_skipped_dispute, and nothing else",
    { timeout: 60_000 },
    async () => {
      const old = await migratedDatabase({ before: MIGRATION });
      try {
        const store = new SupabasePaymentStore(URL_, KEY, pgliteRest(old));
        await old.query(
          "insert into public.emsp_ocpi_peers (id, label, direction) values ($1, 'CPO', 'outbound')",
          [PEER],
        );
        const {
          rows: [c],
        } = await old.query<{ id: string }>(
          `insert into public.emsp_commands (type, driver_ref, request_id, peer_id, to_country_code,
             to_party_id, location_id, authorization_reference, deadline_at)
           values ('START_SESSION', 'guest:6b1c4c1e-8c47-4f5e-9d55-0f1f0f8d2b11', 'req-migration-1', $1,
             'ZZ', 'MCK', 'LOC1', $2, now()) returning id`,
          [PEER, crypto.randomUUID()],
        );
        const p = (await store.insert(
          {
            commandId: c.id,
            driverRef: "guest:6b1c4c1e-8c47-4f5e-9d55-0f1f0f8d2b11",
            currency: "EUR",
            holdAmount: 2500,
            paymentMethodId: null,
            settlementMode: "charge_rest",
            limitAmount: 7500,
          },
          NOW,
        ))!;
        const set = (patch: Parameters<PaymentStore["transition"]>[2]) =>
          store.transition(p.id, ["pending"], patch, NOW);
        // Before: the database refuses both words (and the write with them).
        await expect(set({ review: "rest_late_success" })).rejects.toThrow();
        await expect(
          set({
            shortfallAmount: 1500,
            shortfallReason: "rest_skipped_dispute",
          }),
        ).rejects.toThrow();
        // What the earlier builds wrote still goes in.
        expect(await set({ review: "rest_not_charged" })).toMatchObject({
          review: "rest_not_charged",
        });
        // Second charges are stored already, and reconciled without them.
        expect(await store.reconcileCdrs({ from: NOW, to: NOW })).toEqual([]);

        await applyMigrations(old);
        expect(await set({ review: "rest_late_success" })).toMatchObject({
          review: "rest_late_success",
        });
        expect(
          await set({
            shortfallAmount: 1500,
            shortfallReason: "rest_skipped_dispute",
          }),
        ).toMatchObject({ shortfallReason: "rest_skipped_dispute" });
        await expect(
          old.query(
            "update public.emsp_payments set review = 'rest_anything' where id = $1",
            [p.id],
          ),
        ).rejects.toThrow(/check constraint/);
        await expect(
          old.query(
            "update public.emsp_payments set shortfall_reason = 'rest_anything' where id = $1",
            [p.id],
          ),
        ).rejects.toThrow(/check constraint/);
      } finally {
        await old.close();
      }
    },
  );

  it("its new function is for the service role only", async () => {
    for (const role of ["anon", "authenticated"] as const)
      await expect(
        asRole(db, role, () =>
          db.query(
            "select * from public.emsp_payment_rest_reconciliation(now() - interval '1 day', now(), null)",
          ),
        ),
      ).rejects.toThrow(/permission denied/);
  });
});

describe("reconciliation with a second charge", () => {
  const q = { from: "2026-09-29T00:00:00Z", to: "2026-10-03T00:00:00Z" };
  const CPO = { countryCode: "ZZ", partyId: "MCK" };
  const EMSP = { countryCode: "NL", partyId: "DMO" };

  /**
   * Three CDRs of €40.00 on €25.00 holds: one whose second charge of €15.00 was paid
   * (and €4.00 of it refunded), one whose second charge failed, one with none yet.
   */
  async function fill(s: SessionStore, store: PaymentStore, ids: string[]) {
    const [location] = sampleLocations(CPO, 3);
    const [s1] = sampleSessions(CPO, EMSP);
    for (const [i, commandId] of ids.entries()) {
      const session = { ...s1, id: `R${i}`, location_id: location.id };
      await s.insertSession(
        PEER,
        {
          session,
          fieldTimes: {},
          driverRef: `guest-ref-${i}`,
          commandId,
          completedAt: NOW,
        },
        NOW,
      );
      const cdr = (await s.insertCdr(
        PEER,
        {
          cdr: cdrForSession(session, location, {
            id: `RCDR-${i}`,
            cdr_token: sampleCdrToken(EMSP),
          }),
          driverRef: `guest-ref-${i}`,
          commandId,
          source: "push",
        },
        NOW,
      ))!;
      const p = (await store.insert(
        {
          commandId,
          driverRef: `guest:${crypto.randomUUID()}`,
          currency: "EUR",
          holdAmount: 2500,
          paymentMethodId: null,
          settlementMode: "charge_rest",
          limitAmount: 7500,
        },
        NOW,
      ))!;
      await store.transition(
        p.id,
        ["pending"],
        {
          status: "captured",
          authorizedAmount: 2500,
          capturedAmount: 2500,
          cdrId: cdr.id,
          cdrCurrency: "EUR",
          cdrAmount: 4000,
        },
        NOW,
      );
      if (i === 2) continue;
      const { rest } = await store.reserveRest(
        { paymentId: p.id, amount: 1500, currency: "EUR" },
        NOW,
      );
      await store.updateRest(
        rest.id,
        ["pending"],
        i === 0
          ? { status: "succeeded" }
          : { status: "failed", failureCode: "card_declined" },
        NOW,
      );
      if (i === 0) {
        const r = await store.reserveRefund({
          paymentId: p.id,
          requestId: "refund-0001",
          amount: 400,
          reason: "Test refund",
          actor: "admin:test",
          charge: "rest",
        });
        await store.settleRefund(r.refund!.id, "succeeded", null);
      }
    }
  }

  it(
    "a payment whose two charges add up to its bill is no mismatch, and the second charges are summed apart",
    { timeout: 30_000 },
    async () => {
      const ids = [
        (await command()).id,
        (await command()).id,
        (await command()).id,
      ];
      await fill(sessions, payments, ids);
      const rows = await payments.reconcileCdrs({ ...q, peerId: PEER });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        cdrsPaid: 3,
        cdrAmount: 12000,
        // The first charges only, as before.
        capturedAmount: 7500,
        refundedAmount: 0,
        restAmount: 1500,
        restRefundedAmount: 400,
        // The refused second charge and the missing one leave €15.00 uncollected each.
        amountMismatches: 2,
      });
      const mismatched = await Promise.all(
        rows[0].amountMismatchIds.map(
          async (id) => (await payments.get(id))!.commandId,
        ),
      );
      expect(mismatched.sort()).toEqual([ids[1], ids[2]].sort());

      // The memory store gives the same figures.
      const memSessions = new MemorySessionStore();
      const mem = new MemoryPaymentStore(() => memSessions.cdrs.values());
      await fill(memSessions, mem, ids);
      const [m] = await mem.reconcileCdrs({ ...q, peerId: PEER });
      const { amountMismatchIds: _a, ...db1 } = rows[0];
      const { amountMismatchIds: _b, ...mem1 } = m;
      expect(mem1).toEqual(db1);
    },
  );
});

/**
 * Two callers on one second charge, through the store the server uses and Postgres's
 * own compare-and-set (the filters of one PATCH). PGlite has one connection, so two
 * callers interleave between requests: the gates put them in the orders that matter.
 */
describe("two callers at once on one second charge (Postgres)", () => {
  type Entry = {
    action: string;
    subjectId: string | null;
    details?: Record<string, unknown>;
    /** When it was written, as the store dates it (the clock of a block's row). */
    at?: string;
  };

  /** What both callers share: the audit log, and the card blocks in the database. */
  function shared() {
    const log: Entry[] = [];
    const guestStore = new SupabaseGuestStore(URL_, KEY, pgliteRest(db));
    // A card fingerprint hash of this test's own.
    const subject = `fp${crypto.randomUUID().replaceAll("-", "")}`;
    const block = vi.fn((input: Parameters<typeof guestStore.block>[0]) =>
      guestStore.block(input),
    );
    const of = (store: PaymentStore): PaymentDeps =>
      ({
        payments: store,
        peers: {
          audit: async (e: Entry) => {
            log.push({ at: new Date().toISOString(), ...e });
          },
          listAudit: async (id: string, limit: number, action?: string) =>
            log
              .filter(
                (e) =>
                  e.subjectId === id &&
                  (action === undefined || e.action === action),
              )
              .slice(0, limit),
        },
        guests: {
          getChargeById: async () => ({ fingerprintHash: subject }),
          block,
          listBlocksOfPayment: (id: string) =>
            guestStore.listBlocksOfPayment(id),
          listChargesOfCard: (hash: string, limit: number) =>
            guestStore.listChargesOfCard(hash, limit),
          liftBlock: (id: string, actor: string, now: string) =>
            guestStore.liftBlock(id, actor, now),
        },
        sessions: { findCdrsByCommand: async () => [] },
        stripe: null,
        mailer: null,
        actor: "cron",
        now: () => new Date(NOW),
      }) as unknown as PaymentDeps;
    const caller = () => {
      const gate = gated<PaymentStore>(payments);
      return { gate, deps: of(gate.store) };
    };
    const audited = (action: string) => log.filter((e) => e.action === action);
    const blocksInForce = async () =>
      Number(
        (
          await db.query<{ n: string }>(
            `select count(*) as n from public.emsp_guest_blocks
             where kind = 'card' and subject = $1 and lifted_at is null`,
            [subject],
          )
        ).rows[0].n,
      );
    return {
      of,
      caller,
      audited,
      block,
      blocksInForce,
      guestStore,
      subject,
      log,
    };
  }

  /**
   * Stripe's word that a second charge this server had ended as not paid was paid
   * after all, taken whole by another caller: the row, then a pass over the payment.
   */
  async function paidLate(p: Payment, deps: PaymentDeps) {
    const row = (await payments.getRest(p.id))!;
    expect(
      await recordLateSuccess(
        p,
        row,
        { id: `pi_Late${++n}` } as PaymentIntent,
        deps,
        "webhook",
      ),
    ).toBe(true);
    await finishRest(p, deps);
  }

  const failureWrite = (reason: string) =>
    transitionOf<PaymentPatch>((patch) => patch.shortfallReason === reason);

  /** A payment whose second charge the bank declined, with the payment's write lost. */
  async function refusedUnwritten() {
    const p = await captured();
    const { rest } = await payments.reserveRest(
      { paymentId: p.id, amount: 1500, currency: "EUR" },
      NOW,
    );
    await payments.updateRest(
      rest.id,
      ["pending"],
      { status: "failed", failureCode: "generic_decline" },
      NOW,
    );
    return p;
  }

  it("writeFailure: both read before either writes; one writes, audits and blocks", async () => {
    const p = await refusedUnwritten();
    const s = shared();
    const a = s.caller();
    const b = s.caller();
    const stopA = a.gate.stopBefore(failureWrite("rest_refused"));
    const stopB = b.gate.stopBefore(failureWrite("rest_refused"));
    const both = Promise.all([finishRest(p, a.deps), finishRest(p, b.deps)]);
    await Promise.all([stopA.reached, stopB.reached]);
    expect((await payments.get(p.id))!.shortfallReason).toBeNull();
    stopA.release();
    stopB.release();
    await both;

    expect(await payments.get(p.id)).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
    });
    expect(s.audited("payment.rest_failed")).toHaveLength(1);
    expect(s.block).toHaveBeenCalledTimes(1);
    expect(await s.blocksInForce()).toBe(1);
    expect(s.audited("guest.card_blocked")).toHaveLength(1);
    expect(s.audited("payment.card_deleted")).toHaveLength(1);
  });

  it("writeFailure: five passes at once with no gates; one writes, audits and blocks", async () => {
    const p = await refusedUnwritten();
    const s = shared();
    await Promise.all(
      Array.from({ length: 5 }, () => finishRest(p, s.of(payments))),
    );
    expect(await payments.get(p.id)).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
    });
    expect(s.audited("payment.rest_failed")).toHaveLength(1);
    expect(await s.blocksInForce()).toBe(1);
    expect(s.audited("guest.card_blocked")).toHaveLength(1);
    expect(s.audited("payment.card_deleted")).toHaveLength(1);
  });

  it("writeFailure: the caller that ended the row stops before the payment's write, a whole pass runs, and it then writes nothing (the OPEN guard)", async () => {
    // Disputed before its second charge was sent: the pass ends the row unsent.
    const p0 = await captured();
    const p = (await payments.transition(
      p0.id,
      ["captured"],
      { holdDisputedAt: NOW, review: "dispute" },
      NOW,
    ))!;
    await payments.reserveRest(
      { paymentId: p.id, amount: 1500, currency: "EUR" },
      NOW,
    );
    const s = shared();
    const a = s.caller();
    const stop = a.gate.stopAfter(
      (method, args) =>
        method === "updateRest" &&
        (args[2] as { status?: string }).status === "failed",
    );
    const first = finishRest(p, a.deps);
    await stop.reached;
    expect((await payments.get(p.id))!.shortfallReason).toBeNull();
    const after = await finishRest(p, s.of(payments));
    expect(after).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_skipped_dispute",
      review: "dispute",
    });
    expect(s.audited("payment.rest_failed")).toHaveLength(1);
    stop.release();
    await first;

    expect(s.audited("payment.rest_failed")).toHaveLength(1);
    expect(await payments.get(p.id)).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_skipped_dispute",
      review: "dispute",
    });
    // A dispute's own skip blocks nobody here (the dispute's event does that).
    expect(s.block).not.toHaveBeenCalled();
  });

  it("writeLateSuccess: both read the unpaid shortfall before either takes it back; one writes and audits", async () => {
    const { p } = await twoCharges();
    const unpaid = (await payments.transition(
      p.id,
      ["captured"],
      {
        shortfallAmount: 1500,
        shortfallReason: "rest_too_late",
        review: "rest_not_charged",
      },
      NOW,
    ))!;
    const s = shared();
    const a = s.caller();
    const b = s.caller();
    const lateWrite = transitionOf<PaymentPatch>(
      (patch) => patch.review === "rest_late_success",
    );
    const stopA = a.gate.stopBefore(lateWrite);
    const stopB = b.gate.stopBefore(lateWrite);
    const both = Promise.all([
      finishRest(unpaid, a.deps),
      finishRest(unpaid, b.deps),
    ]);
    await Promise.all([stopA.reached, stopB.reached]);
    stopA.release();
    stopB.release();
    await both;

    expect(await payments.get(p.id)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
      reviewedAt: null,
    });
    expect(s.audited("payment.rest_late_success")).toHaveLength(1);
    expect(s.block).not.toHaveBeenCalled();
  });

  it("SQD-202: a late success between writeFailure's two reads of the row is in the audit log once", async () => {
    // Ended at the deadline as not paid, with the payment's write of that lost.
    const p = await captured();
    const { rest } = await payments.reserveRest(
      { paymentId: p.id, amount: 1500, currency: "EUR" },
      NOW,
    );
    await payments.updateRest(
      rest.id,
      ["pending"],
      { status: "failed", failureCode: "rest_too_late" },
      NOW,
    );
    const s = shared();
    const a = s.caller();
    // The row was read as failed; the pass stops before it writes the failure.
    const stop = a.gate.stopBefore(failureWrite("rest_too_late"));
    const pass = finishRest(p, a.deps);
    await stop.reached;
    await paidLate(p, s.of(payments));
    expect(s.audited("payment.rest_late_success")).toHaveLength(1);
    stop.release();
    await pass;

    // The pass wrote its failure over the late success, and took it back.
    expect(s.audited("payment.rest_failed")).toHaveLength(1);
    expect(await payments.getRest(p.id)).toMatchObject({ status: "succeeded" });
    expect(await payments.get(p.id)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
      reviewedAt: null,
    });
    expect(s.audited("payment.rest_late_success")).toHaveLength(1);
    expect(s.block).not.toHaveBeenCalled();
  });

  it("SQD-202: a late success just before the block: the block is made and lifted by the same pass", async () => {
    const p = await refusedUnwritten();
    const s = shared();
    const base = s.of(payments);
    const gate = gated(base.guests!);
    const stop = gate.stopBefore((method) => method === "block");
    const pass = finishRest(p, { ...base, guests: gate.store });
    await stop.reached;
    expect(await s.blocksInForce()).toBe(0);
    // The money arrives, and is recorded whole. No block is there for it to lift.
    await paidLate(p, s.of(payments));
    stop.release();
    await pass;

    expect(s.block).toHaveBeenCalledTimes(1);
    expect(await s.blocksInForce()).toBe(0);
    const { rows } = await db.query<{ reason: string; lifted_by: string }>(
      `select reason, lifted_by from public.emsp_guest_blocks
       where payment_id = $1`,
      [p.id],
    );
    expect(rows).toEqual([{ reason: "rest_refused", lifted_by: "cron" }]);
    expect(
      s
        .audited("guest.unblocked")
        .filter((e) => e.details?.reason === "rest_late_success"),
    ).toHaveLength(1);
    expect(await payments.get(p.id)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
    });
  });

  it("SQD-202: a late success after the card was blocked lifts that payment's block, and no other", async () => {
    const p = await refusedUnwritten();
    const s = shared();
    await finishRest(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(1);
    // Blocks that are not this refusal's: an admin's with this payment named, and
    // another payment's refused second charge.
    const other = await refusedUnwritten();
    const admin = `fp${crypto.randomUUID().replaceAll("-", "")}`;
    const theirs = `fp${crypto.randomUUID().replaceAll("-", "")}`;
    await s.guestStore.block({
      kind: "card",
      subject: admin,
      reason: "admin",
      paymentId: p.id,
      actor: "admin:test",
    });
    await s.guestStore.block({
      kind: "card",
      subject: theirs,
      reason: "rest_refused",
      paymentId: other.id,
      actor: "cron",
    });
    expect(
      (await s.guestStore.listBlocksOfPayment(p.id)).map((b) => b.subject),
    ).toEqual([s.subject, admin]);

    await paidLate(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(0);
    expect(
      (await s.guestStore.listBlocksOfPayment(p.id)).map((b) => b.subject),
    ).toEqual([admin]);
    expect(await s.guestStore.listBlocksOfPayment(other.id)).toMatchObject([
      { subject: theirs, reason: "rest_refused", liftedAt: null },
    ]);
    expect(await s.guestStore.blocked([{ kind: "card", subject: admin }])).toBe(
      true,
    );
    // A later pass lifts nothing more and blocks nobody again.
    await finishRest(p, s.of(payments));
    expect(s.block).toHaveBeenCalledTimes(1);
    expect(s.audited("guest.unblocked")).toHaveLength(1);
  });

  /** The guest charge of a payment's command, made with the card `subject`. */
  async function chargeOnCard(
    p: Payment,
    subject: string,
    guestStore: SupabaseGuestStore,
  ) {
    const guestId = p.driverRef.slice("guest:".length);
    await db.query(
      "insert into public.emsp_guests (id, secret_hash) values ($1, $2)",
      [guestId, hashGuestSecret(newGuestSecret())],
    );
    const hex = crypto.randomUUID().replaceAll("-", "").toUpperCase();
    const token = await new SupabaseTokenStore(
      URL_,
      KEY,
      pgliteRest(db),
    ).insertToken({
      countryCode: "NL",
      partyId: "ABC",
      uid: hex,
      type: "AD_HOC_USER",
      contractId: `NLABCC${hex.slice(0, 8)}`,
      driverRef: p.driverRef,
      visualNumber: null,
      groupId: "NLABCC12345678",
      issuer: "Sample network",
      whitelist: "NEVER",
      language: null,
      expiresAt: null,
      lastUpdated: NOW,
    });
    await guestStore.insertCharge(
      {
        commandId: p.commandId,
        guestId,
        tokenId: token!.id,
        tokenType: "AD_HOC_USER",
        tokenPushRequired: false,
        tokenPushRoute: null,
      },
      NOW,
    );
    expect(
      await guestStore.updateCharge(
        p.commandId,
        { fingerprintHash: subject },
        NOW,
      ),
    ).toMatchObject({ fingerprintHash: subject });
  }

  it("SQD-202: a late success does not lift the card's only block while another payment of the card has a refused second charge that is not paid", async () => {
    const p = await refusedUnwritten();
    const s = shared();
    await chargeOnCard(p, s.subject, s.guestStore);
    await finishRest(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(1);
    // Another payment of the same card is refused while that block is in force: the
    // card is blocked already, so it adds no block of its own.
    const q = await refusedUnwritten();
    await chargeOnCard(q, s.subject, s.guestStore);
    await finishRest(q, s.of(payments));
    expect(await payments.get(q.id)).toMatchObject({
      shortfallReason: "rest_refused",
    });
    expect(await s.blocksInForce()).toBe(1);
    expect(await s.guestStore.listBlocksOfPayment(q.id)).toEqual([]);
    expect(
      (await s.guestStore.listChargesOfCard(s.subject, 10)).map(
        (c) => c.commandId,
      ),
    ).toEqual(expect.arrayContaining([p.commandId, q.commandId]));

    await paidLate(p, s.of(payments));
    expect(await payments.get(p.id)).toMatchObject({
      shortfallReason: null,
      review: "rest_late_success",
    });
    // The block stays, and the log says why, once.
    expect(await s.blocksInForce()).toBe(1);
    await finishRest(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(1);
    expect(s.audited("guest.unblocked")).toEqual([]);
    expect(s.audited("guest.block_kept")).toMatchObject([
      {
        subjectId: p.id,
        details: { why: "other_refusal", other_payment_id: q.id },
      },
    ]);

    // Once the other charge is paid as well, nothing asks for the block any more.
    await paidLate(q, s.of(payments));
    await finishRest(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(0);
    expect(s.audited("guest.unblocked")).toHaveLength(1);
  });

  /** The card blocks of a payment, lifted ones too, oldest first. */
  const blockRows = async (paymentId: string) =>
    (
      await db.query<{ reason: string; lifted_by: string | null }>(
        `select reason, lifted_by from public.emsp_guest_blocks
         where payment_id = $1 and kind = 'card' order by created_at, id`,
        [paymentId],
      )
    ).rows;

  it("SQD-208: a late success does not lift the card's only block when another payment of the card is disputed (other_dispute)", async () => {
    const p = await refusedUnwritten();
    const s = shared();
    await chargeOnCard(p, s.subject, s.guestStore);
    await finishRest(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(1);
    // The hold of another payment of the card is disputed while that block is in
    // force: the card is blocked already, so the dispute adds no block of its own.
    const q = await captured();
    await chargeOnCard(q, s.subject, s.guestStore);
    await handleEvent(
      {
        id: `evt_${crypto.randomUUID().replaceAll("-", "")}`,
        type: "charge.dispute.created",
        data: {
          object: {
            object: "dispute",
            id: "dp_other",
            payment_intent: q.paymentIntentId,
            status: "needs_response",
          },
        },
      },
      s.of(payments),
    );
    expect(await payments.get(q.id)).toMatchObject({
      holdDisputedAt: expect.any(String),
      review: "dispute",
    });
    expect(await s.blocksInForce()).toBe(1);
    expect(await s.guestStore.listBlocksOfPayment(q.id)).toEqual([]);

    await paidLate(p, s.of(payments));
    expect(await payments.get(p.id)).toMatchObject({
      shortfallReason: null,
      review: "rest_late_success",
    });
    // The block stays, and the log says why, once.
    await finishRest(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(1);
    expect(s.audited("guest.unblocked")).toEqual([]);
    expect(s.audited("guest.block_kept")).toMatchObject([
      {
        subjectId: p.id,
        details: { why: "other_dispute", other_payment_id: q.id },
      },
    ]);
  });

  it("SQD-208: a dispute of another payment of the card that lands between the look and the lift: the block is put back, in that payment's name", async () => {
    const p = await refusedUnwritten();
    const s = shared();
    await chargeOnCard(p, s.subject, s.guestStore);
    await finishRest(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(1);
    const [first] = await s.guestStore.listBlocksOfPayment(p.id);
    const q = await captured();
    await chargeOnCard(q, s.subject, s.guestStore);
    // The pass that records the late success has looked (nothing asks for the block)
    // and stops before its lift reaches the database.
    const base = s.of(payments);
    const gate = gated(base.guests!);
    const stop = gate.stopBefore((method) => method === "liftBlock");
    const pass = paidLate(p, { ...base, guests: gate.store });
    await stop.reached;
    // The other payment is disputed: the card is blocked, so it adds no block.
    expect(
      await payments.transition(
        q.id,
        ["captured"],
        { holdDisputedAt: NOW, review: "dispute" },
        NOW,
      ),
    ).toMatchObject({ holdDisputedAt: NOW });
    expect(
      await s.guestStore.block({
        kind: "card",
        subject: s.subject,
        reason: "dispute",
        paymentId: q.id,
        actor: "webhook",
      }),
    ).toBe(false);
    stop.release();
    await pass;

    // Lifted, and put back as the block the dispute would have made.
    expect(await s.blocksInForce()).toBe(1);
    expect(await blockRows(p.id)).toEqual([
      { reason: "rest_refused", lifted_by: "cron" },
    ]);
    expect(await blockRows(q.id)).toEqual([
      { reason: "dispute", lifted_by: null },
    ]);
    const [second] = await s.guestStore.listBlocksOfPayment(q.id);
    expect(s.audited("guest.unblocked")).toHaveLength(1);
    expect(s.audited("guest.block_restored")).toMatchObject([
      {
        subjectId: q.id,
        details: {
          block_id: second.id,
          reason: "dispute",
          lifted_block_id: first.id,
          lifted_for_payment_id: p.id,
          in_force_since: first.createdAt,
          why: "other_dispute",
          other_payment_id: q.id,
        },
      },
    ]);
    // The money is as it was recorded, and a later pass changes nothing.
    expect(await payments.get(p.id)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
    });
    await finishRest(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(1);
    expect(s.audited("guest.block_restored")).toHaveLength(1);
  });

  it("SQD-208: a dispute of another payment that was over before this block was made does not keep it where its own block was made; with no block of its own, or ended while this one was in force, it does", async () => {
    for (const when of ["judged", "never blocked", "in force"] as const) {
      const s = shared();
      // Another payment of the card, with a dispute that has ended: no mark is left,
      // and the audit log has its end.
      const q = await captured();
      await chargeOnCard(q, s.subject, s.guestStore);
      const p = await refusedUnwritten();
      await chargeOnCard(p, s.subject, s.guestStore);
      const logged = async (action: string, details: Record<string, unknown>) =>
        s
          .of(payments)
          .peers.audit({ actor: "webhook", action, subjectId: q.id, details });
      const ended = () =>
        logged("payment.dispute_closed", {
          charge: "hold",
          dispute_id: "dp_old",
        });
      if (when !== "in force") {
        // An hour before the block. "judged": the card was blocked for it then, so
        // that block was lifted by an admin since. "never blocked": the store did not
        // take that block (`tryBlockGuestCard` logs it and writes no entry).
        await ended();
        if (when === "judged")
          await logged("guest.card_blocked", { reason: "dispute" });
        const at = new Date(Date.now() - 3_600_000).toISOString();
        for (const e of s.log) if (e.subjectId === q.id) e.at = at;
      }
      await finishRest(p, s.of(payments));
      expect(await s.blocksInForce()).toBe(1);
      if (when === "in force") await ended();

      await paidLate(p, s.of(payments));
      const lifted = when === "judged";
      expect(await s.blocksInForce()).toBe(lifted ? 0 : 1);
      expect(s.audited("guest.unblocked")).toHaveLength(lifted ? 1 : 0);
      expect(s.audited("guest.block_kept")).toMatchObject(
        lifted
          ? []
          : [
              {
                subjectId: p.id,
                details: { why: "other_dispute", other_payment_id: q.id },
              },
            ],
      );
    }
  });

  it("SQD-208: a dispute whose block an admin lifted while it was open, and whose end found no block made (the write failed), keeps a later block", async () => {
    const s = shared();
    const q = await captured();
    await chargeOnCard(q, s.subject, s.guestStore);
    const p = await refusedUnwritten();
    await chargeOnCard(p, s.subject, s.guestStore);
    const event = (type: string, status: string) =>
      handleEvent(
        {
          id: `evt_${crypto.randomUUID().replaceAll("-", "")}`,
          type,
          data: {
            object: {
              object: "dispute",
              id: "dp_reopened",
              payment_intent: q.paymentIntentId,
              status,
            },
          },
        },
        s.of(payments),
      );
    // `q` is disputed, and the card blocked for it: the log has that block.
    await event("charge.dispute.created", "needs_response");
    const [first] = await s.guestStore.listBlocksOfPayment(q.id);
    expect(first).toMatchObject({ reason: "dispute" });
    expect(s.audited("guest.card_blocked")).toMatchObject([
      { subjectId: q.id, details: { reason: "dispute" } },
    ]);
    // An admin lifts it while the dispute is open, with the entry the admin page
    // writes.
    expect(
      await s.guestStore.liftBlock(first.id, "admin:test", NOW),
    ).not.toBeNull();
    await s.of(payments).peers.audit({
      actor: "admin:test",
      action: "guest.unblocked",
      subjectId: q.id,
      details: { block_id: first.id, kind: "card" },
    });
    expect(await s.blocksInForce()).toBe(0);
    // The dispute ends, which asks for the block again, and the database does not
    // take it: no entry, and nothing tries it again.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    s.block.mockRejectedValueOnce(new Error("the database did not answer"));
    await event("charge.dispute.closed", "lost");
    errors.mockRestore();
    expect(await s.blocksInForce()).toBe(0);
    expect(s.audited("payment.dispute_closed")).toHaveLength(1);
    expect(s.audited("guest.card_blocked")).toHaveLength(1);
    expect((await payments.get(q.id))!.holdDisputedAt).toBeNull();
    // All of it an hour ago, in the order it came.
    const start = Date.now() - 3_600_000;
    let i = 0;
    for (const e of s.log)
      if (e.subjectId === q.id) e.at = new Date(start + i++).toISOString();

    // Later `p` is refused, and the card blocked for it; then `p` is paid late.
    await finishRest(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(1);
    expect(await blockRows(p.id)).toEqual([
      { reason: "rest_refused", lifted_by: null },
    ]);
    await paidLate(p, s.of(payments));

    // The block the end of the dispute asked for was never made: the block stays.
    expect(await s.blocksInForce()).toBe(1);
    expect(s.audited("guest.unblocked")).toHaveLength(1);
    expect(s.audited("guest.block_kept")).toMatchObject([
      {
        subjectId: p.id,
        details: { why: "other_dispute", other_payment_id: q.id },
      },
    ]);
    // The money is as it was recorded.
    expect(await payments.get(p.id)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
    });
  });

  it("SQD-208: the block cannot be put back after the lift: the card is left unblocked, and the audit log says so on the payment", async () => {
    const p = await refusedUnwritten();
    const s = shared();
    await chargeOnCard(p, s.subject, s.guestStore);
    await finishRest(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(1);
    const [first] = await s.guestStore.listBlocksOfPayment(p.id);
    const q = await captured();
    await chargeOnCard(q, s.subject, s.guestStore);
    const base = s.of(payments);
    const gate = gated(base.guests!);
    const stop = gate.stopBefore((method) => method === "liftBlock");
    const pass = paidLate(p, { ...base, guests: gate.store });
    await stop.reached;
    // The other payment is disputed while the card is still blocked.
    await payments.transition(
      q.id,
      ["captured"],
      { holdDisputedAt: NOW, review: "dispute" },
      NOW,
    );
    // The database does not take the block that is put back.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    s.block.mockRejectedValueOnce(new Error("the database did not answer"));
    stop.release();
    await pass;

    expect(await s.blocksInForce()).toBe(0);
    expect(s.audited("guest.unblocked")).toHaveLength(1);
    expect(s.audited("guest.block_restored")).toEqual([]);
    expect(s.audited("guest.block_restore_failed")).toMatchObject([
      {
        subjectId: p.id,
        details: {
          block_id: first.id,
          kind: "card",
          step: "restore",
          why: "other_dispute",
          other_payment_id: q.id,
        },
      },
    ]);
    expect(
      errors.mock.calls.some(([m]) =>
        String(m).includes("the card is not blocked"),
      ),
    ).toBe(true);
    errors.mockRestore();
    // The money is as it was recorded.
    expect(await payments.get(p.id)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
    });
  });

  it("SQD-202: a dispute mark on the second charge with no entry in the audit log keeps the block", async () => {
    const p = await refusedUnwritten();
    const s = shared();
    await finishRest(p, s.of(payments));
    expect(await s.blocksInForce()).toBe(1);
    const rest = (await payments.getRest(p.id))!;
    expect(
      await payments.updateRest(rest.id, ["failed"], { disputedAt: NOW }, NOW),
    ).toMatchObject({ disputedAt: NOW });
    expect(s.audited("payment.dispute_marked")).toEqual([]);

    await paidLate(p, s.of(payments));
    expect(await payments.getRest(p.id)).toMatchObject({
      status: "succeeded",
      disputedAt: expect.any(String),
    });
    expect(await s.blocksInForce()).toBe(1);
    expect(s.audited("guest.unblocked")).toEqual([]);
    expect(s.audited("guest.block_kept")).toMatchObject([
      { subjectId: p.id, details: { why: "dispute" } },
    ]);
  });

  it("a dispute's mark is a compare-and-set on either charge: made once, and cleared only by the time it was made", async () => {
    const LATER = "2026-12-07T11:00:00.000Z";
    for (const store of [payments, new MemoryPaymentStore()]) {
      const { p, rest } = await twoCharges(store);
      const all = ["pending", "succeeded", "failed"] as const;

      // The second charge.
      const markRest = (at: string) =>
        store.updateRest(rest.id, all, { disputedAt: at }, at, {
          ifDisputedAt: null,
        });
      const made = await Promise.all([markRest(NOW), markRest(LATER)]);
      expect(made.filter(Boolean)).toHaveLength(1);
      const at = made.find(Boolean)!.disputedAt!;
      const other = at === NOW ? LATER : NOW;
      expect(
        await store.updateRest(rest.id, all, { disputedAt: null }, LATER, {
          ifDisputedAt: other,
        }),
      ).toBeNull();
      expect((await store.getRest(p.id))!.disputedAt).toBe(at);
      expect(
        await store.updateRest(rest.id, all, { disputedAt: null }, LATER, {
          ifDisputedAt: at,
        }),
      ).toMatchObject({ disputedAt: null });

      // The hold's charge.
      const markHold = (when: string) =>
        store.transition(p.id, ["captured"], { holdDisputedAt: when }, when, {
          ifHoldDisputedAt: null,
        });
      const held = await Promise.all([markHold(NOW), markHold(LATER)]);
      expect(held.filter(Boolean)).toHaveLength(1);
      const heldAt = held.find(Boolean)!.holdDisputedAt!;
      expect(
        await store.transition(
          p.id,
          ["captured"],
          { holdDisputedAt: null },
          LATER,
          { ifHoldDisputedAt: heldAt === NOW ? LATER : NOW },
        ),
      ).toBeNull();
      expect((await store.get(p.id))!.holdDisputedAt).toBe(heldAt);
      expect(
        await store.transition(
          p.id,
          ["captured"],
          { holdDisputedAt: null },
          LATER,
          { ifHoldDisputedAt: heldAt },
        ),
      ).toMatchObject({ holdDisputedAt: null });
    }
  });

  describe("an open event and the end of the same dispute, through the webhook", () => {
    const LATER = "2026-12-07T11:00:00.000Z";
    const ends = (method: string, args: unknown[]) =>
      method === "listAudit" && args[2] === "payment.dispute_closed";
    let evt = 0;

    /** Both charges made, one of them disputed, with callers that share one log. */
    async function disputedCharge(charge: "hold" | "rest") {
      const { p, rest } = await twoCharges();
      const s = shared();
      const intent = (charge === "hold" ? p : rest).paymentIntentId!;
      const mark = async () =>
        charge === "hold"
          ? (await payments.get(p.id))!.holdDisputedAt
          : (await payments.getRest(p.id))!.disputedAt;
      /** A caller, with gates around the audit log as it sees it. */
      const caller = (at = NOW) => {
        const base = s.of(payments);
        const gate = gated(base.peers);
        const deps = {
          ...base,
          peers: gate.store,
          actor: "webhook",
          now: () => new Date(at),
        } as PaymentDeps;
        /** The log does not answer this caller's next read of a dispute's end. */
        const loseRead = () => {
          const real = base.peers.listAudit.bind(base.peers);
          let lost = false;
          base.peers.listAudit = async (id, limit, action) => {
            if (!lost && action === "payment.dispute_closed") {
              lost = true;
              throw new Error("the database did not answer");
            }
            return real(id, limit, action);
          };
        };
        const event = (type: string, status: string, id: string) =>
          handleEvent(
            {
              id: `evt_${crypto.randomUUID().replaceAll("-", "")}${++evt}`,
              type,
              data: {
                object: {
                  object: "dispute",
                  id,
                  payment_intent: intent,
                  status,
                },
              },
            },
            deps,
          );
        return { gate, event, loseRead };
      };
      return { p, s, mark, caller };
    }

    for (const charge of ["hold", "rest"] as const) {
      it(`the ${charge}'s charge: marked by the open event, cleared by the end, and not marked again by an older open event`, async () => {
        const { s, mark, caller } = await disputedCharge(charge);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        await caller().event(
          "charge.dispute.created",
          "needs_response",
          "dp_a",
        );
        expect(await mark()).toBe(NOW);
        await caller(LATER).event("charge.dispute.closed", "won", "dp_a");
        expect(await mark()).toBeNull();
        expect(s.audited("payment.dispute_closed")).toHaveLength(1);
        // The end came first for this one: its open event, when it comes, is older.
        await caller(LATER).event(
          "charge.dispute.updated",
          "under_review",
          "dp_a",
        );
        expect(await mark()).toBeNull();
        expect(
          warn.mock.calls.some((c) => String(c[0]).includes("older event")),
        ).toBe(true);
      });

      it(`SQD-202: the ${charge}'s charge: an open event that marked and then failed takes its own mark back when it is delivered again`, async () => {
        const { s, mark, caller } = await disputedCharge(charge);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        // Another dispute of the same charge ended earlier, before it was seen open.
        await caller().event("charge.dispute.closed", "lost", "dp_else");
        // The open event has read that the dispute has not ended, and stops there.
        const open = caller();
        const stop = open.gate.stopAfter(ends);
        const opening = open.event(
          "charge.dispute.created",
          "needs_response",
          "dp_again",
        );
        await stop.reached;
        // The end is handled whole; then the open event marks the charge, and its
        // second read of the record gets no answer.
        await caller(LATER).event("charge.dispute.closed", "won", "dp_again");
        expect(await mark()).toBeNull();
        open.loseRead();
        stop.release();
        await expect(opening).rejects.toThrow("the database did not answer");
        expect(await mark()).toBe(NOW);

        // An older event of the other dispute finds a mark that is not its own.
        await caller(LATER).event(
          "charge.dispute.created",
          "needs_response",
          "dp_else",
        );
        expect(await mark()).toBe(NOW);
        // Stripe delivers the failed event again, later: an older one by now, which
        // finds the mark it made (by the time in its record) and takes it back.
        await caller(LATER).event(
          "charge.dispute.created",
          "needs_response",
          "dp_again",
        );
        expect(await mark()).toBeNull();
        expect(s.audited("payment.dispute_closed")).toHaveLength(2);
      });

      it(`the ${charge}'s charge: an open event that read the log before the end writes no mark over another dispute's, and clears none`, async () => {
        const { mark, caller } = await disputedCharge(charge);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        // dp_one's open event has read the charge and the log, and stops before it
        // marks.
        const open = caller();
        const stop = open.gate.stopAfter(ends);
        const opening = open.event(
          "charge.dispute.created",
          "needs_response",
          "dp_one",
        );
        await stop.reached;
        expect(await mark()).toBeNull();
        // dp_one ends, and another dispute of the same charge opens and marks it.
        await caller().event("charge.dispute.closed", "won", "dp_one");
        await caller(LATER).event(
          "charge.dispute.created",
          "needs_response",
          "dp_two",
        );
        expect(await mark()).toBe(LATER);
        stop.release();
        await opening;
        // dp_one's event found the charge marked, wrote no mark, and cleared none.
        expect(await mark()).toBe(LATER);
      });

      it(`the ${charge}'s charge: an open event that marked, and then finds its dispute ended, does not clear a mark another dispute made since`, async () => {
        const { mark, caller } = await disputedCharge(charge);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        // dp_one's open event has marked the charge, and stops before it reads the
        // log again.
        const open = caller();
        let reads = 0;
        const stop = open.gate.stopBefore(
          (method, args) => ends(method, args) && ++reads === 2,
        );
        const opening = open.event(
          "charge.dispute.created",
          "needs_response",
          "dp_one",
        );
        await stop.reached;
        expect(await mark()).toBe(NOW);
        // dp_one ends (its mark is cleared), and later another dispute marks the
        // charge.
        await caller().event("charge.dispute.closed", "won", "dp_one");
        expect(await mark()).toBeNull();
        await caller(LATER).event(
          "charge.dispute.created",
          "needs_response",
          "dp_two",
        );
        expect(await mark()).toBe(LATER);
        stop.release();
        await opening;
        // dp_one's event takes back the mark it wrote, which is gone: dp_two's stays.
        expect(await mark()).toBe(LATER);
      });
    }
  });
});
