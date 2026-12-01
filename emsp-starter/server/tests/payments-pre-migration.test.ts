import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { SupabaseCommandStore } from "@/lib/commands/store-supabase";
import type { PaymentDeps } from "@/lib/payments/registry";
import {
  ENDED_START_WAIT_MS,
  keepHoldForSession,
  sweepPayments,
} from "@/lib/payments/settle";
import { SupabasePaymentStore } from "@/lib/payments/store-supabase";
import type { StripeApi } from "@/lib/payments/stripe";
import { SupabaseSessionStore } from "@/lib/sessions/store-supabase";
import type { StoredSession } from "@/lib/sessions/store";
import { applyMigrations, migratedDatabase } from "./support/pglite";
import { pgliteRest } from "./support/pglite-rest";
import { LIVE_ENV } from "./support/network";

/**
 * The payment flows on a database where the migration that adds
 * `emsp_payments.release_reason` is not applied yet (new code, older schema). The Data
 * API refuses a whole write that names a column the table does not have, so nothing
 * that worked before may name it: a session still takes its hold off the release
 * queue, the sweep still releases and withdraws queued holds, and the one new step
 * that needs the column (queueing a hold a start left behind) fails without releasing
 * anything. A payment still pending after its start ended is marked with its reason
 * before anything is asked of Stripe, so there too nothing is cancelled that could not
 * be recorded. Once the migration is applied, the same payments are taken.
 */
const MIGRATION = "202612010001_payment_sweep_release.sql";
const PEER = "8b0f0b5e-3c47-4c1e-9d55-4f1f0f8d2b11";
const DRIVER = "6b1c4c1e-8c47-4f5e-9d55-0f1f0f8d2b11";
const NOW = Date.parse("2026-10-22T10:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const WAIT_MIN = ENDED_START_WAIT_MS / 60_000;
const NOTHING = { settled: 0, released: 0, expired: 0 };

const saved = { ...process.env };
let db: PGlite;
let payments: SupabasePaymentStore;
let cancelled: string[];
let audits: { action: string; details: Record<string, unknown> }[];
let logged: ReturnType<typeof vi.spyOn>;

const store = <T>(
  Store: new (
    url: string,
    key: string,
    transport: ReturnType<typeof pgliteRest>,
  ) => T,
) =>
  new Store("https://db.example.test", "test-service-role-key", pgliteRest(db));

/** Stripe cancels what it is asked to, and nothing else is asked of it. */
const stripe = {
  cancel: async (id: string, key: string) => {
    cancelled.push(`${id} ${key}`);
    return { id, status: "canceled" };
  },
} as unknown as StripeApi;

const deps = (minutes: number): PaymentDeps =>
  ({
    payments,
    commands: store(SupabaseCommandStore),
    sessions: store(SupabaseSessionStore),
    peers: {
      audit: async (a: (typeof audits)[number]) => void audits.push(a),
    },
    stripe,
    mailer: null,
    now: () => new Date(NOW + minutes * 60_000),
    actor: "test",
  }) as unknown as PaymentDeps;

const hasColumn = async () =>
  (
    await db.query(
      `select 1 from information_schema.columns where table_schema = 'public'
         and table_name = 'emsp_payments' and column_name = 'release_reason'`,
    )
  ).rows.length > 0;

/** A start that ended at `finishedAt` (minutes), with a held payment. */
async function heldPayment(
  n: number,
  command: { status: string; finishedAt: number; sessionId?: string },
  payment: { releaseAfter?: number } = {},
) {
  const {
    rows: [row],
  } = await db.query<{ id: string }>(
    `insert into public.emsp_commands (type, driver_ref, request_id, peer_id, to_country_code,
       to_party_id, location_id, authorization_reference, deadline_at, status, finished_at,
       session_id)
     values ('START_SESSION', $1, $2, $3, 'ZZ', 'MCK', 'LOC1', $4, $5, $6, $5, $7) returning id`,
    [
      DRIVER,
      `req-${crypto.randomUUID()}`,
      PEER,
      crypto.randomUUID(),
      at(command.finishedAt),
      command.status,
      command.sessionId ?? null,
    ],
  );
  const p = (await payments.insert(
    {
      commandId: row.id,
      driverRef: DRIVER,
      currency: "EUR",
      holdAmount: 2500,
      paymentMethodId: "pm_card_visa",
    },
    at(0),
  ))!;
  return (await payments.transition(
    p.id,
    ["pending"],
    {
      status: "held",
      authorizedAmount: 2500,
      paymentIntentId: `pi_PreMigration${n}`,
      holdExpiresAt: at(7 * 24 * 60),
      ...(payment.releaseAfter === undefined
        ? {}
        : { releaseAfter: at(payment.releaseAfter) }),
    },
    at(0),
  ))!;
}

beforeAll(async () => {
  db = await migratedDatabase({ before: MIGRATION });
  payments = store(SupabasePaymentStore);
}, 60_000);
afterAll(async () => {
  await db?.close();
  process.env = { ...saved };
});
beforeEach(async () => {
  // Live mode: the release goes to Stripe (the stand-in above).
  Object.assign(process.env, LIVE_ENV);
  delete process.env.DEMO_MODE;
  cancelled = [];
  audits = [];
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
  // A test that applied the migration leaves the next one a database without it.
  if (await hasColumn()) {
    await db.close();
    db = await migratedDatabase({ before: MIGRATION });
    payments = store(SupabasePaymentStore);
  }
  await db.exec(`
    delete from public.emsp_payments; delete from public.emsp_payment_sweeps;
    delete from public.emsp_commands; delete from public.emsp_ocpi_peers;`);
  await db.query(
    "insert into public.emsp_ocpi_peers (id, label, direction) values ($1, 'CPO', 'outbound')",
    [PEER],
  );
}, 60_000);

describe("payments on a database without emsp_payments.release_reason", () => {
  it("is such a database, and it refuses a write that names the column", async () => {
    expect(await hasColumn()).toBe(false);
    const p = await heldPayment(0, { status: "accepted", finishedAt: 0 });
    expect(p.releaseReason).toBeNull();
    await expect(
      payments.transition(p.id, ["held"], { releaseReason: null }, at(1)),
    ).rejects.toThrow();
    // A write that does not name it goes through.
    expect(
      await payments.transition(p.id, ["held"], { releaseAfter: null }, at(1)),
    ).toMatchObject({ status: "held", releaseReason: null });
  });

  it("takes a hold off the release queue when its session comes", async () => {
    const p = await heldPayment(
      1,
      { status: "succeeded", finishedAt: 0, sessionId: "SESSION-1" },
      { releaseAfter: 30 },
    );
    await keepHoldForSession(
      { commandId: p.commandId } as StoredSession,
      deps(5),
    );
    expect(await payments.get(p.id)).toMatchObject({
      status: "held",
      releaseAfter: null,
    });
    expect(audits.map((a) => a.action)).toEqual(["payment.session_linked"]);
    // The sweep then leaves it for the session's CDR.
    expect(await sweepPayments(deps(WAIT_MIN + 5))).toEqual(NOTHING);
    expect(cancelled).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
  });

  it("withdraws a queued release in the sweep when a session appeared, and releases one with none", async () => {
    // Queued for 30 minutes the usual way; the session's own event was missed.
    const kept = await heldPayment(
      2,
      { status: "succeeded", finishedAt: 0, sessionId: "SESSION-2" },
      { releaseAfter: 30 },
    );
    const gone = await heldPayment(
      3,
      { status: "timed_out", finishedAt: 0 },
      { releaseAfter: 30 },
    );
    expect(await sweepPayments(deps(31))).toEqual({
      settled: 0,
      released: 1,
      expired: 0,
    });
    expect(await payments.get(kept.id)).toMatchObject({
      status: "held",
      releaseAfter: null,
      review: null,
    });
    expect(await payments.get(gone.id)).toMatchObject({
      status: "released",
      releaseAfter: null,
      review: null,
    });
    expect(cancelled).toEqual([
      `${gone.paymentIntentId} emsp:${gone.commandId}:cancel`,
    ]);
    expect(logged).not.toHaveBeenCalled();
    // Every later pass leaves the kept hold alone, without an error.
    expect(await sweepPayments(deps(32))).toEqual(NOTHING);
    expect(await sweepPayments(deps(33))).toEqual(NOTHING);
    expect(logged).not.toHaveBeenCalled();
    expect(cancelled).toHaveLength(1);
  });

  it("fails safe on a hold a start left behind: nothing is queued or released until the migration is applied", async () => {
    const p = await heldPayment(4, { status: "failed", finishedAt: 0 });
    for (const minutes of [WAIT_MIN + 1, WAIT_MIN + 2]) {
      expect(await sweepPayments(deps(minutes))).toEqual(NOTHING);
      expect(await payments.get(p.id)).toMatchObject({
        status: "held",
        releaseAfter: null,
        releaseReason: null,
        review: null,
        updatedAt: p.updatedAt,
      });
    }
    // Nothing went to Stripe; the failure is logged, and the pass still completed.
    expect(cancelled).toEqual([]);
    expect(audits).toEqual([]);
    expect(logged).toHaveBeenCalledTimes(2);
    expect(String(logged.mock.calls[0][0])).toContain(
      `Payment sweep of ${p.id} failed`,
    );
    expect(await payments.lastSweptAt()).not.toBeNull();

    // With the migration applied, the next pass releases it, with its reason.
    await applyMigrations(db);
    expect(await hasColumn()).toBe(true);
    expect(await sweepPayments(deps(WAIT_MIN + 3))).toEqual({
      settled: 0,
      released: 1,
      expired: 0,
    });
    expect(await payments.get(p.id)).toMatchObject({
      status: "released",
      releaseReason: "start_ended_no_session",
      review: "sweep_released",
    });
    expect(cancelled).toEqual([
      `${p.paymentIntentId} emsp:${p.commandId}:cancel`,
    ]);
  });

  it("fails safe on a payment still pending after its start ended: no Stripe call until the migration is applied", async () => {
    expect(await hasColumn()).toBe(false);
    const held = await heldPayment(5, { status: "failed", finishedAt: 0 });
    // Back to how a stop during the hold leaves it: pending, with the PaymentIntent
    // the webhook recorded.
    await db.query(
      "update public.emsp_payments set status = 'pending', authorized_amount = 0, hold_expires_at = null where id = $1",
      [held.id],
    );
    const p = (await payments.get(held.id))!;
    expect(p).toMatchObject({
      status: "pending",
      paymentIntentId: "pi_PreMigration5",
    });
    for (const minutes of [WAIT_MIN + 1, WAIT_MIN + 2, WAIT_MIN + 3]) {
      expect(await sweepPayments(deps(minutes))).toEqual(NOTHING);
      // The row is unchanged.
      expect(await payments.get(p.id)).toEqual(p);
    }
    // Nothing went to Stripe, nothing was audited; each pass logged it and completed.
    expect(cancelled).toEqual([]);
    expect(audits).toEqual([]);
    expect(logged).toHaveBeenCalledTimes(3);
    expect(String(logged.mock.calls[0][0])).toContain(
      `Payment sweep of ${p.id} failed`,
    );
    expect(Date.parse((await payments.lastSweptAt())!)).toBe(
      NOW + (WAIT_MIN + 3) * 60_000,
    );

    // With the migration applied, the next pass cancels once and records it.
    await applyMigrations(db);
    expect(await hasColumn()).toBe(true);
    expect(await sweepPayments(deps(WAIT_MIN + 4))).toEqual(NOTHING);
    expect(await payments.get(p.id)).toMatchObject({
      status: "failed",
      releaseReason: "hold_not_recorded",
      review: "sweep_released",
      reviewedAt: null,
    });
    expect(cancelled).toEqual([
      `${p.paymentIntentId} emsp:${p.commandId}:cancel`,
    ]);
    expect(audits.map((a) => a.action)).toEqual([
      "payment.release_queued",
      "payment.left_behind",
    ]);
    await sweepPayments(deps(WAIT_MIN + 5));
    expect(cancelled).toHaveLength(1);
  });
});
