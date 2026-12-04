import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { SupabaseAccountStore } from "@/lib/accounts/store-supabase";
import { SupabasePaymentStore } from "@/lib/payments/store-supabase";
import { SupabaseSessionStore } from "@/lib/sessions/store-supabase";
import { asRole, migratedDatabase } from "./support/pglite";
import { pgliteRest } from "./support/pglite-rest";

const PEER = "8b0f0b5e-3c47-4c1e-9d55-4f1f0f8d2b11";
const DRIVER = "6b1c4c1e-8c47-4f5e-9d55-0f1f0f8d2b11";
const NOW = "2026-10-22T10:00:00.000Z";
let db: PGlite;
let accounts: SupabaseAccountStore;
let payments: SupabasePaymentStore;
let sessions: SupabaseSessionStore;

beforeAll(async () => {
  db = await migratedDatabase();
  const rest = pgliteRest(db);
  accounts = new SupabaseAccountStore(
    "https://db.example.test",
    "test-service-role-key",
    rest,
  );
  payments = new SupabasePaymentStore(
    "https://db.example.test",
    "test-service-role-key",
    rest,
  );
  sessions = new SupabaseSessionStore(
    "https://db.example.test",
    "test-service-role-key",
    rest,
  );
}, 60_000);
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await db.exec(`
    delete from public.emsp_payment_refunds; delete from public.emsp_payments;
    delete from public.emsp_stripe_events; delete from public.emsp_drivers;
    delete from public.emsp_payment_sweeps;
    delete from public.emsp_admins;
    delete from public.emsp_sessions; delete from public.emsp_commands;
    delete from public.emsp_ocpi_peers;`);
  await db.query(
    "insert into public.emsp_ocpi_peers (id, label, direction) values ($1, 'CPO', 'outbound')",
    [PEER],
  );
});

/** A START_SESSION command row, as the commands module makes it. */
async function command(): Promise<string> {
  const {
    rows: [row],
  } = await db.query<{ id: string }>(
    `insert into public.emsp_commands (type, driver_ref, request_id, peer_id, to_country_code,
       to_party_id, location_id, authorization_reference, deadline_at)
     values ('START_SESSION', $1, $2, $3, 'ZZ', 'MCK', 'LOC1', $4, now()) returning id`,
    [DRIVER, `req-${crypto.randomUUID()}`, PEER, crypto.randomUUID()],
  );
  return row.id;
}

const newPayment = async (holdAmount = 2500) =>
  (await payments.insert(
    {
      commandId: await command(),
      driverRef: DRIVER,
      currency: "EUR",
      holdAmount,
      paymentMethodId: "pm_card_visa",
    },
    NOW,
  ))!;

describe("driver accounts and admin roles in Supabase", () => {
  it("makes an account once, sets the Customer once, and reads admin roles", async () => {
    const a = await accounts.ensureDriver(DRIVER, "d@example.com", NOW);
    expect(a).toMatchObject({
      id: DRIVER,
      email: "d@example.com",
      status: "active",
      stripeCustomerId: null,
    });
    expect(
      (await accounts.ensureDriver(DRIVER, "new@example.com", NOW)).email,
    ).toBe("new@example.com");
    expect(await accounts.setCustomer(DRIVER, "cus_A1", NOW)).toMatchObject({
      stripeCustomerId: "cus_A1",
    });
    expect(await accounts.setCustomer(DRIVER, "cus_B2", NOW)).toBeNull();
    expect((await accounts.getDriverByCustomer("cus_A1"))!.id).toBe(DRIVER);
    expect(
      await accounts.updateDriver(
        DRIVER,
        { defaultPaymentMethodId: "pm_1Abc", status: "restricted" },
        NOW,
      ),
    ).toMatchObject({
      defaultPaymentMethodId: "pm_1Abc",
      status: "restricted",
    });
    // IDs only: a card number is not a payment method ID.
    await expect(
      accounts.updateDriver(
        DRIVER,
        { defaultPaymentMethodId: "4242424242424242" },
        NOW,
      ),
    ).rejects.toThrow();

    expect(await accounts.adminRole(DRIVER)).toBeNull();
    await db.query(
      "insert into public.emsp_admins (user_id, role) values ($1, 'viewer')",
      [DRIVER],
    );
    expect(await accounts.adminRole(DRIVER)).toBe("viewer");
    // The server reads the admin table and never writes it.
    await expect(
      asRole(db, "service_role", () =>
        db.query("update public.emsp_admins set role = 'admin'"),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("keeps every new table away from anon and authenticated", async () => {
    for (const role of ["anon", "authenticated"] as const)
      for (const table of [
        "emsp_drivers",
        "emsp_admins",
        "emsp_payments",
        "emsp_payment_refunds",
        "emsp_stripe_events",
        "emsp_payment_sweeps",
      ])
        await expect(
          asRole(db, role, () => db.query(`select * from public.${table}`)),
        ).rejects.toThrow(/permission denied/);
    await expect(
      asRole(db, "service_role", () =>
        db.query("delete from public.emsp_payments"),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("payments in Supabase", () => {
  it("has one payment per command, with compare-and-swap changes", async () => {
    const p = await newPayment();
    expect(p).toMatchObject({
      status: "pending",
      holdAmount: 2500,
      authorizedAmount: 0,
      increments: 0,
    });
    expect(
      await payments.insert(
        {
          commandId: p.commandId,
          driverRef: DRIVER,
          currency: "EUR",
          holdAmount: 1,
          paymentMethodId: null,
        },
        NOW,
      ),
    ).toBeNull();
    expect((await payments.getByCommand(p.commandId))!.id).toBe(p.id);

    const held = await payments.transition(
      p.id,
      ["pending"],
      {
        status: "held",
        authorizedAmount: 2500,
        paymentIntentId: "pi_1Abc",
        holdExpiresAt: NOW,
      },
      NOW,
    );
    expect(held).toMatchObject({
      status: "held",
      paymentIntentId: "pi_1Abc",
      holdExpiresAt: NOW,
    });
    expect(
      await payments.transition(p.id, ["pending"], { status: "failed" }, NOW),
    ).toBeNull();
    expect((await payments.getByIntent("pi_1Abc"))!.id).toBe(p.id);

    // One raise per increment number, whoever asks.
    expect(
      await payments.transition(
        p.id,
        ["held"],
        { increments: 1, authorizedAmount: 5000 },
        NOW,
        { ifIncrements: 0 },
      ),
    ).not.toBeNull();
    expect(
      await payments.transition(
        p.id,
        ["held"],
        { increments: 1, authorizedAmount: 5000 },
        NOW,
        { ifIncrements: 0 },
      ),
    ).toBeNull();

    expect(await payments.listHeld(10)).toHaveLength(1);
    await payments.transition(
      p.id,
      ["held"],
      { review: "cdr_above_hold", shortfallAmount: 300 },
      NOW,
    );
    expect((await payments.listReview(10)).map((x) => x.id)).toEqual([p.id]);
    await payments.transition(p.id, ["held"], { reviewedAt: NOW }, NOW);
    expect(await payments.listReview(10)).toEqual([]);
    expect((await payments.listByDriver(DRIVER, 10)).map((x) => x.id)).toEqual([
      p.id,
    ]);

    expect(await payments.claimReceipt(p.id, NOW)).toBe(true);
    expect(await payments.claimReceipt(p.id, NOW)).toBe(false);
  });

  it("lists payments with a hold of unknown outcome and a PaymentIntent, the one changed longest ago first", async () => {
    const at = (minute: number) =>
      `2026-10-22T10:${String(minute).padStart(2, "0")}:00.000Z`;
    const flagged = async (
      review: "hold_unknown" | "sweep_hold_unknown" | "hold_expired",
      intent: string | null,
      changed: string,
    ) => {
      const p = await newPayment();
      // One open start per driver: this one ended, as a refused start does.
      await db.query(
        "update public.emsp_commands set status = 'hold_failed' where id = $1",
        [p.commandId],
      );
      await payments.transition(
        p.id,
        ["pending"],
        { status: "failed", review, paymentIntentId: intent },
        changed,
      );
      return p.id;
    };
    const late = await flagged("hold_unknown", "pi_late", at(30));
    const early = await flagged("sweep_hold_unknown", "pi_early", at(10));
    await flagged("hold_unknown", null, at(10));
    await flagged("hold_expired", "pi_other", at(10));
    const closed = await flagged("hold_unknown", "pi_closed", at(10));
    await payments.transition(
      closed,
      ["failed"],
      { reviewedAt: at(11) },
      at(11),
    );
    const list = async (createdFrom: string, changedBefore: string, n = 10) =>
      (await payments.listHoldUnknown(createdFrom, changedBefore, n)).map(
        (x) => x.id,
      );
    const START = "2026-10-22T00:00:00.000Z";
    expect(await list(START, at(59))).toEqual([early, late]);
    expect(await list(START, at(59), 1)).toEqual([early]);
    // Changed since `changedBefore`: not yet. Made before `createdFrom`: no more.
    expect(await list(START, at(30))).toEqual([early]);
    expect(await list(START, at(10))).toEqual([]);
    expect(await list("2026-10-23T00:00:00.000Z", at(59))).toEqual([]);
    // A write with nothing to change still moves a payment to the back.
    expect(
      await payments.transition(early, ["failed"], {}, at(45)),
    ).toMatchObject({ id: early, review: "sweep_hold_unknown" });
    expect(await list(START, at(59))).toEqual([late, early]);
  });

  it("queues a release only while the payment has no CDR and no release queued", async () => {
    const p = await newPayment();
    // Pending payments made before a moment, oldest first; none once it is held.
    expect(
      (await payments.listPending("2100-01-01T00:00:00.000Z", 10)).map(
        (x) => x.id,
      ),
    ).toEqual([p.id]);
    expect(await payments.listPending("2000-01-01T00:00:00.000Z", 10)).toEqual(
      [],
    );
    expect(p.releaseReason).toBeNull();
    await payments.transition(
      p.id,
      ["pending"],
      { status: "held", authorizedAmount: 2500 },
      NOW,
    );
    expect(await payments.listPending("2100-01-01T00:00:00.000Z", 10)).toEqual(
      [],
    );
    const queue = () =>
      payments.transition(
        p.id,
        ["held"],
        { releaseAfter: NOW, releaseReason: "start_ended_no_session" },
        NOW,
        { ifUnsettled: true },
      );
    expect(await queue()).toMatchObject({
      releaseAfter: NOW,
      releaseReason: "start_ended_no_session",
    });
    // Queued already: a second pass does not queue it again.
    expect(await queue()).toBeNull();
    // A write that names the review it read is refused once the review is another.
    const flagIf = (ifReview: "hold_unknown" | null) =>
      payments.transition(p.id, ["held"], { review: "refund_outside" }, NOW, {
        ifReview,
      });
    expect(await flagIf("hold_unknown")).toBeNull();
    expect((await payments.get(p.id))!.review).toBeNull();
    expect(await flagIf(null)).toMatchObject({ review: "refund_outside" });
    expect(await flagIf(null)).toBeNull();
    expect(await flagIf("hold_unknown")).toBeNull();
    await payments.transition(p.id, ["held"], { review: "hold_unknown" }, NOW);
    expect(await flagIf("hold_unknown")).toMatchObject({
      review: "refund_outside",
    });
    await payments.transition(p.id, ["held"], { review: null }, NOW);
    // A write for a payment that is not queued refuses this one, and changes nothing.
    expect(
      await payments.transition(p.id, ["held"], { status: "expired" }, NOW, {
        ifUnqueued: true,
      }),
    ).toBeNull();
    // A release that asks for the payment to be queued still: refused once a session
    // took it off the queue, done while it is queued.
    const release = () =>
      payments.transition(
        p.id,
        ["held"],
        { status: "released", releaseAfter: null, review: "sweep_released" },
        NOW,
        { ifQueued: true },
      );
    await payments.transition(p.id, ["held"], { releaseAfter: null }, NOW);
    expect(await release()).toBeNull();
    expect(await payments.get(p.id)).toMatchObject({ status: "held" });
    await payments.transition(p.id, ["held"], { releaseAfter: NOW }, NOW);
    // Released with the review reason of a hold the sweep took.
    expect(await release()).toMatchObject({
      status: "released",
      review: "sweep_released",
      releaseReason: "start_ended_no_session",
    });
    // The review check takes the reason of a pending payment the sweep ended.
    expect(
      await payments.transition(
        p.id,
        ["released"],
        { review: "sweep_hold_unknown" },
        NOW,
      ),
    ).toMatchObject({ review: "sweep_hold_unknown" });
    await payments.transition(
      p.id,
      ["released"],
      { review: "sweep_released" },
      NOW,
    );
    expect((await payments.listReview(10)).map((x) => x.id)).toEqual([p.id]);

    // The same request also asks for no CDR: one compare-and-set in the database.
    // (CDR rows cannot be removed again here, so the filter itself is checked.)
    const asked: string[] = [];
    const recording = new SupabasePaymentStore(
      "https://db.example.test",
      "test-service-role-key",
      async (url, init) => {
        asked.push(`${init?.method} ${String(url)}`);
        return new Response("[]", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    );
    expect(
      await recording.transition(
        p.id,
        ["held"],
        { releaseAfter: NOW, releaseReason: "start_ended_no_session" },
        NOW,
        { ifUnsettled: true },
      ),
    ).toBeNull();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^PATCH /);
    expect(asked[0]).toContain("status=in.(");
    expect(asked[0]).toContain("cdr_id=is.null");
    expect(asked[0]).toContain("release_after=is.null");
    // Only the two known reasons are stored.
    await expect(
      payments.transition(
        p.id,
        ["released"],
        { releaseReason: "anything" as never },
        NOW,
      ),
    ).rejects.toThrow();
  });

  it("never captures more than was authorised", async () => {
    const p = await newPayment();
    await payments.transition(
      p.id,
      ["pending"],
      { status: "held", authorizedAmount: 2500 },
      NOW,
    );
    await expect(
      payments.transition(
        p.id,
        ["held"],
        { status: "captured", capturedAmount: 2501 },
        NOW,
      ),
    ).rejects.toThrow();
    expect(
      await payments.transition(
        p.id,
        ["held"],
        { status: "captured", capturedAmount: 2500 },
        NOW,
      ),
    ).toMatchObject({ capturedAmount: 2500 });
  });

  it(
    "reserves refunds under a lock: never more than captured, never twice per request",
    { timeout: 20_000 },
    async () => {
      const p = await newPayment();
      await payments.transition(
        p.id,
        ["pending"],
        { status: "held", authorizedAmount: 2500 },
        NOW,
      );
      const reserve = (requestId: string, amount: number) =>
        payments.reserveRefund({
          paymentId: p.id,
          requestId,
          amount,
          reason: "",
          actor: "admin",
        });
      expect((await reserve("refund-0001", 100)).outcome).toBe("exceeds"); // not captured yet
      await payments.transition(
        p.id,
        ["held"],
        { status: "captured", capturedAmount: 1000 },
        NOW,
      );

      // Two at once for 600 each: only one fits in 1000.
      const both = await Promise.all([
        reserve("refund-0002", 600),
        reserve("refund-0003", 600),
      ]);
      expect(both.map((r) => r.outcome).sort()).toEqual(["created", "exceeds"]);
      const made = both.find((r) => r.outcome === "created")!.refund!;
      expect(await reserve(made.requestId, 600)).toMatchObject({
        outcome: "replayed",
        refund: { id: made.id },
      });
      expect((await payments.get(p.id))!.refundedAmount).toBe(0);

      expect(
        await payments.settleRefund(made.id, "succeeded", "re_1Abc"),
      ).toMatchObject({ status: "succeeded", stripeRefundId: "re_1Abc" });
      expect((await payments.get(p.id))!.refundedAmount).toBe(600);
      expect(await payments.getRefundByStripeId("re_1Abc")).toMatchObject({
        id: made.id,
      });
      expect(await payments.getRefundByStripeId("re_none")).toBeNull();
      // A succeeded refund never goes back to pending.
      expect(
        await payments.settleRefund(made.id, "pending", null),
      ).toMatchObject({ status: "succeeded" });
      const failed = (await reserve("refund-0004", 400)).refund!;
      // Waiting on the bank: still reserved, not refunded.
      expect(
        await payments.settleRefund(failed.id, "requires_action", "re_2Abc"),
      ).toMatchObject({ status: "requires_action", stripeRefundId: "re_2Abc" });
      expect((await reserve("refund-0007", 1)).outcome).toBe("exceeds");
      await payments.settleRefund(failed.id, "failed", null);
      // A failed refund gives its amount back, and stays failed.
      expect(
        await payments.settleRefund(failed.id, "succeeded", null),
      ).toMatchObject({ status: "failed" });
      expect((await reserve("refund-0005", 400)).outcome).toBe("created");
      expect((await payments.listRefunds(p.id)).map((r) => r.status)).toEqual([
        "succeeded",
        "failed",
        "pending",
      ]);
      expect(
        (
          await payments.reserveRefund({
            paymentId: crypto.randomUUID(),
            requestId: "refund-0006",
            amount: 1,
            reason: "",
            actor: "a",
          })
        ).outcome,
      ).toBe("not_found");

      // Stripe can fail a refund that had succeeded: the amount comes back.
      expect(
        await payments.settleRefund(made.id, "failed", null),
      ).toMatchObject({
        status: "failed",
      });
      expect((await payments.get(p.id))!.refundedAmount).toBe(0);
    },
  );

  it("records the payment sweep's last pass, only ever later", async () => {
    expect(await payments.lastSweptAt()).toBeNull();
    await payments.markSwept(NOW);
    expect(Date.parse((await payments.lastSweptAt())!)).toBe(Date.parse(NOW));
    const later = "2026-10-22T10:01:00.000Z";
    await payments.markSwept(later);
    await payments.markSwept(NOW); // an older pass that finished last
    expect(Date.parse((await payments.lastSweptAt())!)).toBe(Date.parse(later));
  });

  it("takes capture_refused as a review reason", async () => {
    const p = await newPayment();
    expect(
      await payments.transition(
        p.id,
        ["pending"],
        { review: "capture_refused" },
        NOW,
      ),
    ).toMatchObject({ review: "capture_refused" });
  });

  it("records each Stripe event once", async () => {
    expect(await payments.hasEvent("evt_1Abc")).toBe(false);
    expect(
      await payments.recordEvent("evt_1Abc", "payment_intent.canceled"),
    ).toBe(true);
    expect(
      await payments.recordEvent("evt_1Abc", "payment_intent.canceled"),
    ).toBe(false);
    expect(await payments.hasEvent("evt_1Abc")).toBe(true);
  });
});

describe("sessions: the stop reason and a start's CDRs", () => {
  it("keeps the stop reason through the CPO's later writes", async () => {
    const commandId = await command();
    const session = {
      country_code: "ZZ",
      party_id: "MCK",
      id: "S1",
      start_date_time: NOW,
      kwh: 1,
      cdr_token: {
        country_code: "NL",
        party_id: "ABC",
        uid: "U1",
        type: "APP_USER" as const,
        contract_id: "NLABCC12345678",
      },
      auth_method: "COMMAND" as const,
      location_id: "LOC1",
      evse_uid: "E1",
      connector_id: "1",
      currency: "EUR",
      status: "ACTIVE" as const,
      last_updated: NOW,
    };
    const write = {
      session,
      fieldTimes: {},
      driverRef: DRIVER,
      commandId,
      completedAt: null,
    };
    const s = (await sessions.insertSession(PEER, write, NOW))!;
    await sessions.setStopReason(
      s.id,
      "Stopped because your card did not allow a higher payment hold.",
      NOW,
    );
    const held = (await sessions.getSessionById(s.id))!;
    expect(held.stopReason).toMatch(/higher payment hold/);
    const updated = await sessions.updateSession(
      s.id,
      held.revision,
      { ...write, session: { ...session, kwh: 2 } },
      NOW,
    );
    expect(updated!.stopReason).toMatch(/higher payment hold/);
    expect(await sessions.findCdrsByCommand(commandId)).toEqual([]);
  });
});
