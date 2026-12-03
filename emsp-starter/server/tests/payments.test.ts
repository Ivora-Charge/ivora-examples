import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { setAccountStoreForTests } from "@/lib/accounts/registry";
import { MemoryAccountStore } from "@/lib/accounts/store";
import { startSession, type CommandDeps } from "@/lib/commands/manage";
import { setPreAuthForTests } from "@/lib/commands/pre-auth";
import { setCommandStoreForTests } from "@/lib/commands/registry";
import { MemoryCommandStore, type Command } from "@/lib/commands/store";
import { setLocationStoreForTests } from "@/lib/locations/registry";
import { locationAppId } from "@/lib/locations/search";
import { MemoryLocationStore } from "@/lib/locations/store";
import { createMockCpo, type MockCpo } from "@/lib/mock-cpo";
import type { ClientOptions } from "@/lib/ocpi/client";
import { connectToCpo } from "@/lib/ocpi/handshake";
import { setPeerStoreForTests } from "@/lib/ocpi/registry";
import type { Session } from "@/lib/ocpi/session-objects";
import { MemoryPeerStore, type Peer } from "@/lib/ocpi/store";
import { cdrOfStart, history, receiptView } from "@/lib/driver-app/charges";
import { onPaymentEvent, type PaymentEvent } from "@/lib/payments/events";
import {
  holdCurrency,
  placeHold,
  UNCERTAIN_KEEP_MS,
} from "@/lib/payments/hold";
import { installPaymentListeners } from "@/lib/payments/listen";
import { cdrAmount, toMinor } from "@/lib/payments/money";
import {
  paymentDeps,
  setPaymentStoreForTests,
  setStripeForTests,
  type PaymentDeps,
} from "@/lib/payments/registry";
import {
  captureForReview,
  INCREMENT_DECLINED_REASON,
  PaymentError,
  refundPayment,
  markReviewed,
  releaseForReview,
  settleCdr,
  sweepPayments,
} from "@/lib/payments/settle";
import {
  MemoryPaymentStore,
  refundMayMove,
  type Payment,
} from "@/lib/payments/store";
import { stripeClient } from "@/lib/payments/stripe";
import { handleEvent, verifySignature } from "@/lib/payments/webhook";
import { POST as webhookPOST } from "@/app/api/webhooks/stripe/route";
import { DemoOutbox, setMailerForTests } from "@/lib/receipts/mailer";
import { setSessionStoreForTests } from "@/lib/sessions/registry";
import { MemorySessionStore, type StoredCdr } from "@/lib/sessions/store";
import { createAppToken } from "@/lib/tokens/manage";
import { setTokenStoreForTests } from "@/lib/tokens/registry";
import { MemoryTokenStore } from "@/lib/tokens/store";
import { createMockStripe, type MockStripe } from "./support/mock-stripe";
import {
  emspHandler,
  inProcessNetwork,
  installNetwork,
  LIVE_ENV,
  uninstallNetwork,
} from "./support/network";

const T0 = new Date("2026-10-21T10:00:00Z");
const DRIVER = "driver-1";
const KEY = "sk_test_mock0123456789";
const WHSEC = "whsec_mocksecret0123456789";
const client: ClientOptions = { retries: 0, timeoutMs: 500 };

let peers: MemoryPeerStore;
let tokens: MemoryTokenStore;
let locations: MemoryLocationStore;
let commands: MemoryCommandStore;
let sessions: MemorySessionStore;
let accounts: MemoryAccountStore;
let payments: MemoryPaymentStore;
let outbox: DemoOutbox;
let stripe: MockStripe;
let cpo: MockCpo;
let one: Peer;
let card: string;
let events: PaymentEvent[];
let unsubscribe: () => void;
const saved = { ...process.env };

const commandDeps = (over: Partial<CommandDeps> = {}): CommandDeps => ({
  commands,
  peers,
  tokens,
  locations,
  client,
  now: () => T0,
  ...over,
});

const deps = (over: Partial<PaymentDeps> = {}): PaymentDeps => ({
  ...paymentDeps("test"),
  ...over,
});

beforeEach(async () => {
  Object.assign(process.env, LIVE_ENV, { STRIPE_SECRET_KEY: KEY });
  for (const k of [
    "DEMO_MODE",
    "HOLD_AMOUNTS",
    "STRIPE_INCREMENTAL_AUTH",
    "HOLD_INCREMENT_AT_PERCENT",
    "STRIPE_WEBHOOK_SECRET",
  ])
    delete process.env[k];
  peers = new MemoryPeerStore();
  tokens = new MemoryTokenStore(peers);
  locations = new MemoryLocationStore();
  commands = new MemoryCommandStore();
  sessions = new MemorySessionStore();
  accounts = new MemoryAccountStore();
  payments = new MemoryPaymentStore();
  outbox = new DemoOutbox();
  setPeerStoreForTests(peers);
  setTokenStoreForTests(tokens);
  setLocationStoreForTests(locations);
  setCommandStoreForTests(commands);
  setSessionStoreForTests(sessions);
  setAccountStoreForTests(accounts);
  setPaymentStoreForTests(payments);
  setMailerForTests(outbox);
  setPreAuthForTests(undefined);
  stripe = createMockStripe();
  const net = inProcessNetwork({
    "emsp.example.test": emspHandler,
    "mock-cpo.example.test": (r) => cpo.handle(r),
    "api.stripe.com": (r) => stripe.handle(r),
  });
  cpo = createMockCpo({ transport: net.transport });
  installNetwork(net.transport);
  // The server's own Stripe client, over HTTP to the mock, without the retry delay.
  setStripeForTests(stripeClient(KEY, { retryDelayMs: 0 }));
  installPaymentListeners();
  vi.spyOn(console, "error").mockImplementation(() => {});
  events = [];
  unsubscribe = onPaymentEvent((e) => {
    events.push(e);
  });

  one = await connectToCpo(
    {
      label: "Mock CPO",
      versionsUrl: cpo.urls.versions,
      tokenA: cpo.issueTokenA(),
    },
    { store: peers, client },
  );
  await locations.saveTariffs(one.id, cpo.state.tariffs, T0.toISOString());
  await locations.saveLocations(one.id, cpo.state.locations, T0.toISOString());
  for (const driverRef of [DRIVER, "driver-2"])
    await createAppToken(
      { driverRef },
      { tokens, peers, client, actor: "test" },
    );

  // DRIVER signed up, with a Stripe Customer and a saved default card.
  const now = new Date().toISOString();
  await accounts.ensureDriver(DRIVER, "driver1@example.com", now);
  const customer = stripe.customer("driver1@example.com");
  await accounts.setCustomer(DRIVER, customer, now);
  card = stripe.attachCard(customer, "visa");
  await accounts.updateDriver(DRIVER, { defaultPaymentMethodId: card }, now);
  // The payment sweep runs every minute in live mode: holds need a recent pass.
  await payments.markSwept(now);
});

afterEach(() => {
  unsubscribe();
  uninstallNetwork();
  setPeerStoreForTests(undefined);
  setTokenStoreForTests(undefined);
  setLocationStoreForTests(undefined);
  setCommandStoreForTests(undefined);
  setSessionStoreForTests(undefined);
  setAccountStoreForTests(undefined);
  setPaymentStoreForTests(undefined);
  setMailerForTests(undefined);
  setStripeForTests(undefined);
  process.env = { ...saved };
  vi.restoreAllMocks();
});

let seq = 0;
const newRequestId = () => `req-${String(++seq).padStart(6, "0")}`;
const LOC1 = () =>
  locationAppId({
    peerId: one.id,
    countryCode: "ZZ",
    partyId: "MCK",
    id: "LOC1",
  });

/** The driver taps start at LOC1-1. */
const tapStart = (driverRef = DRIVER) =>
  startSession(
    {
      driverRef,
      requestId: newRequestId(),
      locationId: LOC1(),
      evseUid: "LOC1-1",
      connectorId: "1",
    },
    commandDeps(),
  );

/** A start the charger accepted, with its session pushed to us. */
async function charging(
  id = "SESSION-1",
): Promise<{ command: Command; session: Session; payment: Payment }> {
  const { command } = await tapStart();
  expect(command.status).toBe("accepted");
  await cpo.sendCommandResult("ACCEPTED");
  const session = cpo.sessionForCommand({ id, at: T0 });
  await cpo.putSession(session, { push: true });
  return {
    command: (await commands.get(command.id))!,
    session,
    payment: (await payments.getByCommand(command.id))!,
  };
}

/** The CPO ends the session and POSTs its CDR. */
async function cdr(
  sessionId: string,
  totalCost: { excl_vat: number; incl_vat?: number },
  over: { currency?: string } = {},
) {
  const c = cpo.cdrFor(sessionId, { totalCost, ...over });
  await cpo.postCdr(c, { push: true });
  return c;
}

const paymentOf = async (commandId: string) =>
  (await payments.getByCommand(commandId))!;

/** A CDR as stored for a start, without the CDR event (for direct settleCdr calls). */
const storedCdr = (
  command: Command,
  sessionId: string,
  totalCost: { excl_vat: number; incl_vat?: number },
  over: Partial<StoredCdr> = {},
): StoredCdr => ({
  cdr: cpo.cdrFor(sessionId, { totalCost }),
  id: crypto.randomUUID(),
  peerId: one.id,
  driverRef: DRIVER,
  commandId: command.id,
  source: "push",
  receivedAt: new Date().toISOString(),
  ...over,
});

describe("money", () => {
  it("rounds a CDR amount to minor units once, half up", () => {
    expect(toMinor(12.345, "EUR")).toBe(1235);
    expect(toMinor(12.3449, "EUR")).toBe(1234);
    expect(toMinor(0.005, "EUR")).toBe(1);
    expect(toMinor(1234.5, "JPY")).toBe(1235);
    expect(toMinor(10, "EUR")).toBe(1000);
    expect(cdrAmount({ excl_vat: 10, incl_vat: 12.1 }, "EUR")).toEqual({
      minor: 1210,
      vatKnown: true,
    });
    expect(cdrAmount({ excl_vat: 10 }, "EUR")).toEqual({
      minor: 1000,
      vatKnown: false,
    });
  });
});

describe("the hold before START_SESSION", () => {
  it("holds the card with a manual-capture PaymentIntent, then sends the start", async () => {
    const { command } = await tapStart();
    const holds = stripe.callsTo(/^\/v1\/payment_intents$/);
    expect(holds).toHaveLength(1);
    const p = holds[0].params;
    expect(holds[0].key).toBe(`emsp:${command.id}:hold`);
    expect(holds[0].version).toBe("2025-09-30.clover");
    expect(
      Object.fromEntries(
        [
          "amount",
          "currency",
          "capture_method",
          "confirm",
          "off_session",
          "payment_method",
        ].map((k) => [k, p.get(k)]),
      ),
    ).toEqual({
      amount: "2500",
      currency: "eur",
      capture_method: "manual",
      confirm: "true",
      off_session: "true",
      payment_method: card,
    });
    // Incremental authorization is off by default: not even asked for.
    expect(
      p.get("payment_method_options[card][request_incremental_authorization]"),
    ).toBeNull();
    const payment = await paymentOf(command.id);
    expect(payment).toMatchObject({
      status: "held",
      currency: "EUR",
      holdAmount: 2500,
      authorizedAmount: 2500,
      incrementalAvailable: false,
    });
    expect(payment.paymentIntentId).toMatch(/^pi_/);
    expect(Date.parse(payment.holdExpiresAt!)).toBeGreaterThan(
      Date.now() + 6 * 86_400_000,
    );
    expect((await commands.get(command.id))!.holdRef).toBe(payment.id);
    expect(cpo.state.commands).toHaveLength(1);
    // The audit names the payment and the command, never the driver or the card.
    const log = JSON.stringify(
      peers.auditLog.filter((a) => a.action.startsWith("payment.")),
    );
    expect(log).toContain(command.id);
    expect(log).not.toContain(DRIVER);
    expect(log).not.toContain(card);
  });

  it("takes the amount from HOLD_AMOUNTS for the charger's tariff currency", async () => {
    process.env.HOLD_AMOUNTS = "EUR:4000,GBP:3000";
    const { command } = await tapStart();
    expect((await paymentOf(command.id)).holdAmount).toBe(4000);

    // A charger billing in a currency without an amount takes no app starts.
    const tariff = cpo.state.tariffs.find((t) =>
      cpo.state.locations[0].evses![0].connectors[0].tariff_ids?.includes(t.id),
    )!;
    await locations.saveTariffs(
      one.id,
      [{ ...tariff, currency: "CHF", last_updated: "2026-10-21T11:00:00Z" }],
      T0.toISOString(),
    );
    const c = { ...(await commands.get(command.id))! };
    expect(await holdCurrency(c, { locations })).toBe("CHF");
  });

  it("refuses the start, sending nothing, without an account, a card or Stripe", async () => {
    const refused = async (
      driverRef: string,
      reason: string,
      holdCode: string,
    ) => {
      const { command } = await tapStart(driverRef);
      expect(command).toMatchObject({
        status: "hold_failed",
        message: reason,
        holdCode,
      });
    };
    await refused("driver-2", "Sign in to the app to charge.", "error");
    const now = new Date().toISOString();
    await accounts.ensureDriver("driver-2", "d2@example.com", now);
    await refused(
      "driver-2",
      "Add a payment card in the app before you charge.",
      "no_card",
    );
    await accounts.updateDriver(DRIVER, { status: "restricted" }, now);
    await refused(
      DRIVER,
      "This account may not charge. Contact support.",
      "account_blocked",
    );
    await accounts.updateDriver(DRIVER, { status: "active" }, now);
    setStripeForTests(null);
    await refused(
      DRIVER,
      "Payments are not set up on this network yet.",
      "not_set_up",
    );
    expect(cpo.state.commands).toHaveLength(0);
    expect(stripe.state.calls).toHaveLength(0);
  });

  it("fails the hold of a declined card with words for the driver, and sends nothing", async () => {
    const customer = (await accounts.getDriver(DRIVER))!.stripeCustomerId!;
    for (const [behaviour, words, code] of [
      [
        "declined",
        "Your card was declined. Choose another card in the app.",
        "card_declined",
      ],
      [
        "insufficient",
        "Your card was declined (insufficient funds). Choose another card in the app.",
        "card_declined",
      ],
      [
        "expired",
        "Your card has expired. Add another card in the app.",
        "expired_card",
      ],
      [
        "sca",
        "Your bank wants to confirm this card. Add it again in the app, or choose another card.",
        "authentication_required",
      ],
    ]) {
      const pm = stripe.attachCard(customer, behaviour);
      await accounts.updateDriver(
        DRIVER,
        { defaultPaymentMethodId: pm },
        new Date().toISOString(),
      );
      const { command } = await tapStart();
      expect(command).toMatchObject({
        status: "hold_failed",
        message: words,
        holdCode: code,
      });
      expect((await paymentOf(command.id)).status).toBe("failed");
    }
    expect(cpo.state.commands).toHaveLength(0);
  });

  it("gives a charger billing in a currency without a hold amount the currency code, before Stripe is called", async () => {
    const tariff = cpo.state.tariffs.find((t) =>
      cpo.state.locations[0].evses![0].connectors[0].tariff_ids?.includes(t.id),
    )!;
    await locations.saveTariffs(
      one.id,
      [{ ...tariff, currency: "CHF", last_updated: "2026-10-21T11:00:00Z" }],
      T0.toISOString(),
    );
    const { command } = await tapStart();
    expect(command).toMatchObject({
      status: "hold_failed",
      message: "This network takes no app payments in CHF.",
      holdCode: "currency",
    });
    expect(stripe.callsTo(/^\/v1\/payment_intents$/)).toHaveLength(0);
  });

  it("retries an unanswered hold once with the same key, then flags it and sends nothing", async () => {
    stripe.state.failures.push({
      path: /^\/v1\/payment_intents$/,
      kind: "network",
      times: 2,
    });
    const { command } = await tapStart();
    expect(command).toMatchObject({ status: "hold_failed", holdCode: "error" });
    const calls = stripe.callsTo(/^\/v1\/payment_intents$/);
    expect(calls.map((c) => c.key)).toEqual([
      `emsp:${command.id}:hold`,
      `emsp:${command.id}:hold`,
    ]);
    expect(await paymentOf(command.id)).toMatchObject({
      status: "failed",
      review: "hold_unknown",
    });
    expect(cpo.state.commands).toHaveLength(0);
  });

  it("gets the first answer back when only the answer was lost: one hold, not two", async () => {
    stripe.state.failures.push({
      path: /^\/v1\/payment_intents$/,
      kind: "network",
      times: 1,
      after: true,
    });
    const { command } = await tapStart();
    expect(command.status).toBe("accepted");
    expect(stripe.state.intents.size).toBe(1);
    expect((await paymentOf(command.id)).status).toBe("held");
  });
});

describe("capture from the CDR", () => {
  it("captures the CDR total incl. VAT, rounded once, and emails one receipt", async () => {
    const { command, payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 10.2, incl_vat: 12.345 });
    const captures = stripe.callsTo(/\/capture$/);
    expect(captures).toHaveLength(1);
    expect(captures[0].key).toBe(`emsp:${command.id}:capture`);
    expect(captures[0].params.get("amount_to_capture")).toBe("1235");
    expect(await paymentOf(command.id)).toMatchObject({
      status: "captured",
      capturedAmount: 1235,
      cdrAmount: 1235,
      cdrCurrency: "EUR",
      review: null,
    });
    expect(stripe.intent(payment.paymentIntentId!)!.amount_received).toBe(1235);
    expect(outbox.sent).toHaveLength(1);
    expect(outbox.sent[0]).toMatchObject({
      to: "driver1@example.com",
      idempotencyKey: `receipt:${payment.id}`,
    });
    expect(outbox.sent[0].text).toContain("€12.35");
    expect(outbox.sent[0].text).not.toContain(card);
    expect(events.map((e) => e.type)).toEqual(["payment.captured"]);

    // The same CDR again (a retry) and the sweep change nothing.
    await cdr("SESSION-1", { excl_vat: 10.2, incl_vat: 12.345 });
    await sweepPayments(deps());
    expect(stripe.callsTo(/\/capture$/)).toHaveLength(1);
    expect(outbox.sent).toHaveLength(1);
    expect((await paymentOf(command.id)).review).toBeNull();
  });

  it("captures once and sends one receipt when the same CDR is settled twice at once", async () => {
    const { command, payment } = await charging();
    const c = storedCdr(command, "SESSION-1", { excl_vat: 10, incl_vat: 12 });
    const both = await Promise.all([
      settleCdr(c, deps()),
      settleCdr(c, deps()),
    ]);
    expect(both.map((p) => p!.status)).toEqual(["captured", "captured"]);
    // One key, so Stripe captured once, whatever the number of requests.
    const keys = new Set(stripe.callsTo(/\/capture$/).map((x) => x.key));
    expect([...keys]).toEqual([`emsp:${command.id}:capture`]);
    expect(stripe.intent(payment.paymentIntentId!)!.amount_received).toBe(1200);
    expect(await paymentOf(command.id)).toMatchObject({
      status: "captured",
      capturedAmount: 1200,
      cdrId: c.id,
    });
    expect(outbox.sent).toHaveLength(1);
    expect(events.filter((e) => e.type === "payment.captured")).toHaveLength(1);
  });

  it("flags a second, different CDR for the same start and charges nothing more", async () => {
    const { command, payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    expect((await paymentOf(command.id)).capturedAmount).toBe(1200);
    // A corrected CDR from the CPO, 24.00 after 12.00 was captured.
    const corrected = {
      ...cpo.cdrFor("SESSION-1", { totalCost: { excl_vat: 20, incl_vat: 24 } }),
      id: "CDR-SESSION-1-FIX",
    };
    await cpo.postCdr(corrected, { push: true });
    const flagged = await paymentOf(command.id);
    expect(flagged).toMatchObject({
      status: "captured",
      capturedAmount: 1200,
      cdrAmount: 1200,
      review: "second_cdr",
      reviewedAt: null,
    });
    expect(stripe.callsTo(/\/capture$/)).toHaveLength(1);
    expect(stripe.callsTo(/^\/v1\/refunds$/)).toHaveLength(0);
    expect(outbox.sent).toHaveLength(1);
    expect(events.map((e) => e.type)).toEqual([
      "payment.captured",
      "payment.review",
    ]);
    const audits = peers.auditLog.filter(
      (a) => a.subjectId === payment.id && a.action === "payment.review",
    );
    expect(audits.at(-1)!.details).toMatchObject({
      reason: "second_cdr",
      cdr_amount: 2400,
    });

    // Looked at: the same CDR again is not new; a later one is.
    const [second] = (await sessions.findCdrsByCommand(command.id)).filter(
      (c) => c.cdr.id === "CDR-SESSION-1-FIX",
    );
    await markReviewed(
      payment.id,
      deps({ now: () => new Date(Date.now() + 1000) }),
    );
    expect((await settleCdr(second, deps()))!.reviewedAt).not.toBeNull();
    const third = await settleCdr(
      {
        ...second,
        id: crypto.randomUUID(),
        receivedAt: new Date(Date.now() + 60_000).toISOString(),
      },
      deps(),
    );
    expect(third).toMatchObject({ review: "second_cdr", reviewedAt: null });
  });

  it("captures the hold and flags the rest for review when the CDR is above it", async () => {
    const { command } = await charging();
    await cdr("SESSION-1", { excl_vat: 33.06, incl_vat: 40 });
    expect(
      stripe.callsTo(/\/capture$/)[0].params.get("amount_to_capture"),
    ).toBe("2500");
    expect(await paymentOf(command.id)).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      cdrAmount: 4000,
      review: "cdr_above_hold",
      shortfallAmount: 1500,
    });
    expect(events.map((e) => e.type)).toEqual([
      "payment.captured",
      "payment.review",
    ]);
    expect(outbox.sent[0].text).toContain("not charged automatically");
  });

  it("releases the hold of a zero-cost session", async () => {
    const { command, payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 0, incl_vat: 0 });
    expect(stripe.callsTo(/\/capture$/)).toHaveLength(0);
    expect(stripe.callsTo(/\/cancel$/).map((c) => c.key)).toEqual([
      `emsp:${command.id}:cancel`,
    ]);
    expect(await paymentOf(command.id)).toMatchObject({
      status: "released",
      cdrAmount: 0,
    });
    expect(stripe.intent(payment.paymentIntentId!)!.status).toBe("canceled");
    expect(outbox.sent[0].text).toContain("Nothing was charged");
  });

  it("charges nothing for a CDR in another currency, until an admin decides", async () => {
    const { command, payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 }, { currency: "GBP" });
    expect(stripe.callsTo(/\/capture$/)).toHaveLength(0);
    expect(await paymentOf(command.id)).toMatchObject({
      status: "held",
      review: "currency_mismatch",
      cdrCurrency: "GBP",
      releaseAfter: null,
    });
    // The sweep leaves it to a person.
    await sweepPayments(deps());
    expect(stripe.callsTo(/\/capture$/)).toHaveLength(0);
    await expect(
      captureForReview({ paymentId: payment.id, amount: 2501 }, deps()),
    ).rejects.toThrow("at most the hold");
    const done = await captureForReview(
      { paymentId: payment.id, amount: 1400 },
      deps(),
    );
    expect(done).toMatchObject({ status: "captured", capturedAmount: 1400 });
    expect(done.reviewedAt).not.toBeNull();
  });

  it("follows Stripe when an admin's capture answer was lost and they retry another amount", async () => {
    const { command, payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 }, { currency: "GBP" });
    stripe.state.failures.push({
      path: /\/capture$/,
      kind: "network",
      times: 2,
      after: true,
    });
    await expect(
      captureForReview({ paymentId: payment.id, amount: 1400 }, deps()),
    ).rejects.toThrow("did not answer");
    // Stripe captured 1400, but the payment is still held here.
    expect((await paymentOf(command.id)).status).toBe("held");
    const done = await captureForReview(
      { paymentId: payment.id, amount: 1300 },
      deps(),
    );
    expect(done).toMatchObject({ status: "captured", capturedAmount: 1400 });
    expect(done.reviewedAt).not.toBeNull();
    expect(stripe.intent(payment.paymentIntentId!)!.amount_received).toBe(1400);
  });

  it("marks the payment expired and charges nothing when an admin captures a dropped hold", async () => {
    const { payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 }, { currency: "GBP" });
    stripe.expire(payment.paymentIntentId!);
    await expect(
      captureForReview({ paymentId: payment.id, amount: 1000 }, deps()),
    ).rejects.toThrow("nothing was charged");
    expect((await payments.get(payment.id))!).toMatchObject({
      status: "expired",
      capturedAmount: 0,
    });
  });

  it("flags a late CDR after the hold expired and charges nothing", async () => {
    const { command, payment } = await charging();
    await payments.transition(
      payment.id,
      ["held"],
      { holdExpiresAt: "2026-10-20T00:00:00.000Z" },
      T0.toISOString(),
    );
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    expect(stripe.callsTo(/\/capture$/)).toHaveLength(0);
    expect(await paymentOf(command.id)).toMatchObject({
      status: "expired",
      review: "hold_expired",
      shortfallAmount: 1200,
      capturedAmount: 0,
    });
  });

  it("flags a CDR whose hold the card network already dropped", async () => {
    const { command, payment } = await charging();
    stripe.expire(payment.paymentIntentId!);
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    expect(await paymentOf(command.id)).toMatchObject({
      status: "expired",
      review: "hold_expired",
      capturedAmount: 0,
    });
  });

  it("captures the amount excl. VAT and flags it when the CDR gives no VAT", async () => {
    const { command } = await charging();
    await cdr("SESSION-1", { excl_vat: 10 });
    expect(await paymentOf(command.id)).toMatchObject({
      status: "captured",
      capturedAmount: 1000,
      review: "vat_unknown",
    });
  });

  it("captures only from a CDR of its own start's session", async () => {
    const { command, session } = await charging();
    // Another session carries the same authorization_reference: its CDR is the
    // driver's by token, never the start's.
    await cpo.putSession({ ...session, id: "SESSION-2" });
    await cdr("SESSION-2", { excl_vat: 10, incl_vat: 12 });
    expect(stripe.callsTo(/\/capture$/)).toHaveLength(0);
    expect((await paymentOf(command.id)).status).toBe("held");
    // A credit CDR for the start goes to a person.
    const credit = cpo.cdrFor("SESSION-1", {
      totalCost: { excl_vat: -5, incl_vat: -6 },
    });
    expect(
      await settleCdr(
        {
          cdr: {
            ...credit,
            id: "CREDIT-1",
            credit: true,
            credit_reference_id: "CDR-SESSION-1",
          },
          id: crypto.randomUUID(),
          peerId: one.id,
          driverRef: DRIVER,
          commandId: command.id,
          source: "push",
          receivedAt: T0.toISOString(),
        },
        deps(),
      ),
    ).toMatchObject({ status: "held", review: "credit_cdr" });
  });
});

describe("release", () => {
  it("releases the hold at once when the charger refuses the start", async () => {
    cpo.answerCommands({ result: "REJECTED", timeout: 30 });
    const { command } = await tapStart();
    expect(command.status).toBe("not_supported");
    expect(stripe.callsTo(/\/cancel$/).map((c) => c.key)).toEqual([
      `emsp:${command.id}:cancel`,
    ]);
    expect(await paymentOf(command.id)).toMatchObject({
      status: "released",
      releaseAfter: null,
    });
  });

  it("keeps the hold of a start with no answer, then releases it if no session came", async () => {
    const { command } = await tapStart();
    await cpo.sendCommandResult("TIMEOUT");
    expect((await commands.get(command.id))!.status).toBe("timed_out");
    const kept = await paymentOf(command.id);
    expect(kept.status).toBe("held");
    expect(Date.parse(kept.releaseAfter!)).toBeGreaterThan(
      Date.now() + UNCERTAIN_KEEP_MS - 60_000,
    );
    expect(stripe.callsTo(/\/cancel$/)).toHaveLength(0);

    const later = new Date(Date.now() + UNCERTAIN_KEEP_MS + 60_000);
    expect(await sweepPayments(deps({ now: () => later }))).toEqual({
      settled: 0,
      released: 1,
      expired: 0,
    });
    expect((await paymentOf(command.id)).status).toBe("released");
  });

  it("keeps the hold of a start with no answer when its session appears, and charges its CDR", async () => {
    const { command } = await tapStart();
    await cpo.sendCommandResult("TIMEOUT");
    await cpo.putSession(cpo.sessionForCommand({ id: "SESSION-9", at: T0 }), {
      push: true,
    });
    const later = new Date(Date.now() + UNCERTAIN_KEEP_MS + 60_000);
    await sweepPayments(deps({ now: () => later }));
    expect(await paymentOf(command.id)).toMatchObject({
      status: "held",
      releaseAfter: null,
    });
    await cdr("SESSION-9", { excl_vat: 5, incl_vat: 6 });
    expect(await paymentOf(command.id)).toMatchObject({
      status: "captured",
      capturedAmount: 600,
    });
  });

  it("sweeps a CDR the event missed, and retries a capture whose answer was lost", async () => {
    const { command } = await charging();
    stripe.state.failures.push({
      path: /\/capture$/,
      kind: "network",
      times: 2,
      after: true,
    });
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    // Stripe captured, but both answers were lost: still held here.
    expect((await paymentOf(command.id)).status).toBe("held");
    expect(await sweepPayments(deps())).toEqual({
      settled: 1,
      released: 0,
      expired: 0,
    });
    expect(await paymentOf(command.id)).toMatchObject({
      status: "captured",
      capturedAmount: 1200,
    });
    const keys = new Set(stripe.callsTo(/\/capture$/).map((c) => c.key));
    expect([...keys]).toEqual([`emsp:${command.id}:capture`]);
    expect(
      stripe.intent((await paymentOf(command.id)).paymentIntentId!)!
        .amount_received,
    ).toBe(1200);
  });

  it("marks a hold past its expiry with no CDR as expired", async () => {
    const { payment } = await charging();
    const later = new Date(Date.parse(payment.holdExpiresAt!) + 1000);
    expect(await sweepPayments(deps({ now: () => later }))).toEqual({
      settled: 0,
      released: 0,
      expired: 1,
    });
    expect((await payments.get(payment.id))!.status).toBe("expired");
  });
});

describe("payment safety", () => {
  it("queues the hold of an accepted start that never got a session, and releases it", async () => {
    const { command } = await tapStart();
    await cpo.sendCommandResult("ACCEPTED");
    expect((await commands.get(command.id))!.status).toBe("succeeded");
    // The charger accepted, but the car never plugged in: no session comes.
    const kept = await paymentOf(command.id);
    expect(kept.status).toBe("held");
    expect(Date.parse(kept.releaseAfter!)).toBeGreaterThan(
      Date.now() + UNCERTAIN_KEEP_MS - 60_000,
    );
    const later = new Date(Date.now() + UNCERTAIN_KEEP_MS + 60_000);
    expect(await sweepPayments(deps({ now: () => later }))).toEqual({
      settled: 0,
      released: 1,
      expired: 0,
    });
    expect((await paymentOf(command.id)).status).toBe("released");
    expect(stripe.callsTo(/\/cancel$/).map((c) => c.key)).toEqual([
      `emsp:${command.id}:cancel`,
    ]);
  });

  it("keeps the hold of an accepted start whose session came, for its CDR", async () => {
    const { command } = await charging();
    // The session's arrival took the hold off the release queue, before any sweep.
    expect((await paymentOf(command.id)).releaseAfter).toBeNull();
    expect(peers.auditLog.map((a) => a.action)).toContain(
      "payment.session_linked",
    );
    const later = new Date(Date.now() + UNCERTAIN_KEEP_MS + 60_000);
    await sweepPayments(deps({ now: () => later }));
    expect(await paymentOf(command.id)).toMatchObject({
      status: "held",
      releaseAfter: null,
    });
    expect(stripe.callsTo(/\/cancel$/)).toHaveLength(0);
  });

  it("sends a capture Stripe refuses to review instead of retrying it until expiry", async () => {
    const { command } = await charging();
    stripe.state.failures.push({
      path: /\/capture$/,
      kind: "refused",
      times: 1,
    });
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    expect(await paymentOf(command.id)).toMatchObject({
      status: "held",
      review: "capture_refused",
      cdrAmount: 1200,
      error: "Stripe parameter_invalid",
    });
    expect(events.map((e) => e.type)).toContain("payment.review");
    // The sweep and a redelivered CDR leave it for a person: no second capture.
    await sweepPayments(deps());
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    expect(stripe.callsTo(/\/capture$/)).toHaveLength(1);
    // The admin decides.
    const p = await paymentOf(command.id);
    expect(
      await captureForReview({ paymentId: p.id, amount: 1200 }, deps()),
    ).toMatchObject({ status: "captured", capturedAmount: 1200 });
  });

  it("keeps a session charging when Stripe refuses a raise for a reason other than the card", async () => {
    process.env.STRIPE_INCREMENTAL_AUTH = "on";
    const { command } = await charging();
    stripe.state.failures.push({
      path: /increment_authorization$/,
      kind: "refused",
      times: 1,
    });
    await cpo.patchSession(
      "SESSION-1",
      { total_cost: { excl_vat: 17.5, incl_vat: 21 }, kwh: 42 },
      { push: true, at: new Date(T0.getTime() + 60_000) },
    );
    expect(
      cpo.state.commands.filter((c) => c.type === "STOP_SESSION"),
    ).toHaveLength(0);
    expect(await paymentOf(command.id)).toMatchObject({
      status: "held",
      authorizedAmount: 2500,
      incrementalAvailable: false,
      review: null,
      stopReason: null,
      error: "Stripe parameter_invalid",
    });
    expect(events.map((e) => e.type)).not.toContain("hold_increment_declined");
    // Not raised again: the capture stays within the hold.
    await cpo.patchSession(
      "SESSION-1",
      { total_cost: { excl_vat: 19, incl_vat: 22.8 }, kwh: 45 },
      { push: true, at: new Date(T0.getTime() + 120_000) },
    );
    expect(stripe.callsTo(/increment_authorization/)).toHaveLength(1);
  });

  it("refuses live holds while the payment sweep isn't running, then takes them once it runs", async () => {
    payments.sweptAt = null;
    const { command } = await tapStart();
    expect(command).toMatchObject({
      status: "hold_failed",
      message:
        "Payments are paused on this network right now. Try again later.",
      holdCode: "paused",
    });
    // A pass more than 5 minutes ago is not recent either.
    await payments.markSwept(new Date(Date.now() - 6 * 60_000).toISOString());
    expect((await tapStart()).command.status).toBe("hold_failed");
    expect(stripe.callsTo(/^\/v1\/payment_intents$/)).toHaveLength(0);
    expect(cpo.state.commands).toHaveLength(0);

    await sweepPayments(deps());
    expect((await tapStart()).command.status).toBe("accepted");
  });
});

describe("refunds", () => {
  it("refunds part of a payment, never more than was captured, and never twice", async () => {
    const { command, payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    const first = await refundPayment(
      {
        paymentId: payment.id,
        amount: 500,
        requestId: "refund-0001",
        reason: "Slow charger",
      },
      deps(),
    );
    expect(first).toMatchObject({ status: "succeeded", amount: 500 });
    expect(stripe.callsTo(/^\/v1\/refunds$/)[0].key).toBe(
      `emsp:${command.id}:refund:refund-0001`,
    );
    // The same request again: no second refund.
    expect(
      await refundPayment(
        {
          paymentId: payment.id,
          amount: 500,
          requestId: "refund-0001",
          reason: "Test refund",
        },
        deps(),
      ),
    ).toMatchObject({ id: first.id });
    expect(stripe.callsTo(/^\/v1\/refunds$/)).toHaveLength(1);
    await expect(
      refundPayment(
        {
          paymentId: payment.id,
          amount: 701,
          requestId: "refund-0002",
          reason: "Test refund",
        },
        deps(),
      ),
    ).rejects.toThrow("more than what is left");
    await refundPayment(
      {
        paymentId: payment.id,
        amount: 700,
        requestId: "refund-0003",
        reason: "Test refund",
      },
      deps(),
    );
    expect((await payments.get(payment.id))!.refundedAmount).toBe(1200);
    await expect(
      refundPayment(
        {
          paymentId: payment.id,
          amount: 1,
          requestId: "refund-0004",
          reason: "Test refund",
        },
        deps(),
      ),
    ).rejects.toBeInstanceOf(PaymentError);
  });

  it("retries a refund whose answer was lost with the same key: refunded once", async () => {
    const { payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    stripe.state.failures.push({
      path: /^\/v1\/refunds$/,
      kind: "network",
      times: 2,
      after: true,
    });
    await expect(
      refundPayment(
        {
          paymentId: payment.id,
          amount: 300,
          requestId: "refund-0101",
          reason: "Test refund",
        },
        deps(),
      ),
    ).rejects.toThrow("Stripe did not answer");
    expect((await payments.get(payment.id))!.refundedAmount).toBe(0);
    expect(
      await refundPayment(
        {
          paymentId: payment.id,
          amount: 300,
          requestId: "refund-0101",
          reason: "Test refund",
        },
        deps(),
      ),
    ).toMatchObject({ status: "succeeded" });
    expect(stripe.intent(payment.paymentIntentId!)!.refunded).toBe(300);
    expect((await payments.get(payment.id))!.refundedAmount).toBe(300);
  });

  it("records a refund Stripe has pending as pending, never sends it again, and settles it from the webhook", async () => {
    const { payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    stripe.state.refundStatus = "pending";
    const r = await refundPayment(
      {
        paymentId: payment.id,
        amount: 300,
        requestId: "refund-0151",
        reason: "Test refund",
      },
      deps(),
    );
    expect(r).toMatchObject({ status: "pending" });
    expect(r.stripeRefundId).toMatch(/^re_/);
    expect((await payments.get(payment.id))!.refundedAmount).toBe(0);
    // The same request again does not go to Stripe again.
    expect(
      await refundPayment(
        {
          paymentId: payment.id,
          amount: 300,
          requestId: "refund-0151",
          reason: "Test refund",
        },
        deps(),
      ),
    ).toMatchObject({ id: r.id, status: "pending" });
    expect(stripe.callsTo(/^\/v1\/refunds$/)).toHaveLength(1);
    // Nor does it leave room to refund it twice.
    await expect(
      refundPayment(
        {
          paymentId: payment.id,
          amount: 901,
          requestId: "refund-0152",
          reason: "Test refund",
        },
        deps(),
      ),
    ).rejects.toThrow("more than what is left");

    const refundEvent = (type: string, status: string) => ({
      id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
      type,
      data: {
        object: {
          ...stripe.state.refunds.get(r.stripeRefundId!)!,
          status,
        },
      },
    });
    await handleEvent(refundEvent("refund.updated", "succeeded"), deps());
    expect((await payments.listRefunds(payment.id))[0].status).toBe(
      "succeeded",
    );
    expect((await payments.get(payment.id))!.refundedAmount).toBe(300);
    // Stripe can fail a refund that had succeeded: the amount is given back.
    await handleEvent(refundEvent("refund.failed", "failed"), deps());
    expect((await payments.listRefunds(payment.id))[0].status).toBe("failed");
    expect((await payments.get(payment.id))!.refundedAmount).toBe(0);
    // A failed refund stays failed.
    await handleEvent(refundEvent("refund.updated", "succeeded"), deps());
    expect((await payments.listRefunds(payment.id))[0].status).toBe("failed");
  });

  it("records requires_action, and settles a refund whose answer was lost from its webhook", async () => {
    const { payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    stripe.state.refundStatus = "requires_action";
    expect(
      await refundPayment(
        {
          paymentId: payment.id,
          amount: 100,
          requestId: "refund-0161",
          reason: "Test refund",
        },
        deps(),
      ),
    ).toMatchObject({ status: "requires_action" });

    stripe.state.refundStatus = "succeeded";
    stripe.state.failures.push({
      path: /^\/v1\/refunds$/,
      kind: "network",
      times: 2,
      after: true,
    });
    await expect(
      refundPayment(
        {
          paymentId: payment.id,
          amount: 200,
          requestId: "refund-0162",
          reason: "Test refund",
        },
        deps(),
      ),
    ).rejects.toThrow("Stripe did not answer");
    const lost = [...stripe.state.refunds.values()].at(-1)!;
    await handleEvent(
      {
        id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
        type: "refund.created",
        data: { object: lost },
      },
      deps(),
    );
    const mine = (await payments.listRefunds(payment.id)).find(
      (x) => x.requestId === "refund-0162",
    )!;
    expect(mine).toMatchObject({
      status: "succeeded",
      stripeRefundId: lost.id,
    });
    expect((await payments.get(payment.id))!.refundedAmount).toBe(200);
    expect(refundMayMove("failed", "succeeded")).toBe(false);
    expect(refundMayMove("succeeded", "pending")).toBe(false);
  });

  it("refuses a refund of a payment that was not captured", async () => {
    const { payment } = await charging();
    await expect(
      refundPayment(
        {
          paymentId: payment.id,
          amount: 1,
          requestId: "refund-0201",
          reason: "Test refund",
        },
        deps(),
      ),
    ).rejects.toThrow("Only a captured payment");
    // An admin may release a held payment instead.
    expect((await releaseForReview(payment.id, deps())).status).toBe(
      "released",
    );
  });
});

describe("incremental authorization", () => {
  const cost = (incl: number) => ({
    total_cost: { excl_vat: incl / 1.2, incl_vat: incl },
    kwh: incl * 2,
  });

  it("is off by default: a long session never raises the hold", async () => {
    const { command } = await charging();
    await cpo.patchSession("SESSION-1", cost(24), {
      push: true,
      at: new Date(T0.getTime() + 60_000),
    });
    expect(stripe.callsTo(/increment_authorization/)).toHaveLength(0);
    expect((await paymentOf(command.id)).authorizedAmount).toBe(2500);
  });

  it("raises the hold before the running cost reaches it, then captures up to the new hold", async () => {
    process.env.STRIPE_INCREMENTAL_AUTH = "on";
    const { command, payment } = await charging();
    expect(
      stripe
        .callsTo(/^\/v1\/payment_intents$/)[0]
        .params.get(
          "payment_method_options[card][request_incremental_authorization]",
        ),
    ).toBe("if_available");
    expect(payment.incrementalAvailable).toBe(true);
    // 19.99 is below 80% of 25.00: nothing yet.
    await cpo.patchSession("SESSION-1", cost(19.99), {
      push: true,
      at: new Date(T0.getTime() + 60_000),
    });
    expect(stripe.callsTo(/increment_authorization/)).toHaveLength(0);
    await cpo.patchSession("SESSION-1", cost(20), {
      push: true,
      at: new Date(T0.getTime() + 120_000),
    });
    const raises = stripe.callsTo(/increment_authorization/);
    expect(raises.map((c) => [c.key, c.params.get("amount")])).toEqual([
      [`emsp:${command.id}:increment:1`, "5000"],
    ]);
    expect(await paymentOf(command.id)).toMatchObject({
      authorizedAmount: 5000,
      increments: 1,
    });
    await cdr("SESSION-1", { excl_vat: 37.5, incl_vat: 45 });
    expect(await paymentOf(command.id)).toMatchObject({
      status: "captured",
      capturedAmount: 4500,
      review: null,
    });
  });

  it("stops the session, stores why and tells the app when a raise is declined", async () => {
    process.env.STRIPE_INCREMENTAL_AUTH = "on";
    stripe.state.declineIncrements = true;
    const { command, payment } = await charging();
    await cpo.patchSession("SESSION-1", cost(21), {
      push: true,
      at: new Date(T0.getTime() + 60_000),
    });
    const stop = cpo.state.commands.at(-1)!;
    expect(stop.type).toBe("STOP_SESSION");
    expect(stop.body).toMatchObject({ session_id: "SESSION-1" });
    const held = await sessions.getSession({
      peerId: one.id,
      countryCode: "ZZ",
      partyId: "MCK",
      sessionId: "SESSION-1",
    });
    expect(held!.stopReason).toBe(INCREMENT_DECLINED_REASON);
    expect(await paymentOf(command.id)).toMatchObject({
      status: "held",
      authorizedAmount: 2500,
      review: "increment_declined",
      stopReason: INCREMENT_DECLINED_REASON,
      incrementalAvailable: false,
    });
    expect(events).toContainEqual({
      type: "hold_increment_declined",
      paymentId: payment.id,
      commandId: command.id,
      driverRef: DRIVER,
      sessionId: "SESSION-1",
      authorizedAmount: 2500,
      currency: "EUR",
      stopReason: INCREMENT_DECLINED_REASON,
    });
    // Another update stops nothing more, and the CDR never captures beyond the hold.
    await cpo.patchSession("SESSION-1", cost(23), {
      push: true,
      at: new Date(T0.getTime() + 120_000),
    });
    expect(
      cpo.state.commands.filter((c) => c.type === "STOP_SESSION"),
    ).toHaveLength(1);
    await cdr("SESSION-1", { excl_vat: 20, incl_vat: 24 });
    expect(await paymentOf(command.id)).toMatchObject({
      status: "captured",
      capturedAmount: 2400,
      review: "increment_declined",
    });
    expect(outbox.sent[0].text).toContain(INCREMENT_DECLINED_REASON);

    // The app's history and receipt say why, as a code it puts in its own words.
    const [item] = await history(DRIVER, deps());
    expect(item).toMatchObject({
      chargeId: command.id,
      stopCode: "hold_increment_declined",
      receipt: true,
      session: { stopCode: "hold_increment_declined", open: false },
      payment: { status: "captured", charged: 2400, held: 2500 },
    });
    const start = (await commands.get(command.id))!;
    const stored = (await cdrOfStart(start, sessions))!;
    expect(
      receiptView(start, await paymentOf(command.id), stored.cdr, stored.id),
    ).toMatchObject({
      charged: 2400,
      sessionCost: { amount: 2400, vatIncluded: true },
      stopCode: "hold_increment_declined",
      demo: false,
    });
  });

  it("never raises the hold of a card without incremental authorization", async () => {
    process.env.STRIPE_INCREMENTAL_AUTH = "on";
    const customer = (await accounts.getDriver(DRIVER))!.stripeCustomerId!;
    const pm = stripe.attachCard(customer, "noincrement");
    await accounts.updateDriver(
      DRIVER,
      { defaultPaymentMethodId: pm },
      new Date().toISOString(),
    );
    const { command } = await charging();
    await cpo.patchSession("SESSION-1", cost(24), {
      push: true,
      at: new Date(T0.getTime() + 60_000),
    });
    expect(stripe.callsTo(/increment_authorization/)).toHaveLength(0);
    expect(
      cpo.state.commands.filter((c) => c.type === "STOP_SESSION"),
    ).toHaveLength(0);
    expect((await paymentOf(command.id)).review).toBeNull();
  });
});

describe("the Stripe webhook", () => {
  const sign = (
    payload: string,
    secret = WHSEC,
    t = Math.floor(Date.now() / 1000),
  ) =>
    `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex")}`;
  const event = (
    type: string,
    object: Record<string, unknown>,
    id = `evt_${crypto.randomUUID().replace(/-/g, "")}`,
  ) => JSON.stringify({ id, type, data: { object } });
  const post = (payload: string, signature: string | null) =>
    webhookPOST(
      new Request("https://emsp.example.test/api/webhooks/stripe", {
        method: "POST",
        body: payload,
        headers: signature ? { "Stripe-Signature": signature } : {},
      }),
    );

  it("checks every request's signature, and is off without STRIPE_WEBHOOK_SECRET", async () => {
    const payload = event("customer.created", { object: "customer" });
    expect((await post(payload, sign(payload))).status).toBe(503);
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    expect((await post(payload, sign(payload))).status).toBe(200);
    expect((await post(payload, sign(payload, "whsec_wrong"))).status).toBe(
      400,
    );
    expect(
      (
        await post(
          payload,
          sign(payload, WHSEC, Math.floor(Date.now() / 1000) - 600),
        )
      ).status,
    ).toBe(400);
    expect((await post(payload, null)).status).toBe(400);
    expect((await post(`${payload} `, sign(payload))).status).toBe(400);
    expect(
      verifySignature(payload, `${sign(payload)},v1=${"0".repeat(64)}`, WHSEC),
    ).toBe(true);
  });

  it("handles each event once, and cancels a hold it never heard back about", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    stripe.state.failures.push({
      path: /^\/v1\/payment_intents$/,
      kind: "network",
      times: 2,
      after: true,
    });
    const { command } = await tapStart();
    const p = await paymentOf(command.id);
    expect(p).toMatchObject({ status: "failed", review: "hold_unknown" });
    // Stripe placed the hold all the same, and reports it.
    const pi = [...stripe.state.intents.values()][0];
    const payload = event("payment_intent.amount_capturable_updated", {
      ...pi,
      latest_charge: null,
    });
    expect(await (await post(payload, sign(payload))).json()).toEqual({
      received: true,
      outcome: "handled",
    });
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    expect(stripe.callsTo(/\/cancel$/).map((c) => c.key)).toEqual([
      `emsp:${command.id}:cancel-orphan`,
    ]);
    expect((await paymentOf(command.id)).reviewedAt).not.toBeNull();
    expect(await (await post(payload, sign(payload))).json()).toEqual({
      received: true,
      outcome: "duplicate",
    });
    expect(stripe.callsTo(/\/cancel$/)).toHaveLength(1);
  });

  /** A start whose hold Stripe placed but never answered, and the event that reports it. */
  async function unansweredHold() {
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    stripe.state.failures.push({
      path: /^\/v1\/payment_intents$/,
      kind: "network",
      times: 2,
      after: true,
    });
    const { command } = await tapStart();
    expect(await paymentOf(command.id)).toMatchObject({
      status: "failed",
      review: "hold_unknown",
      reviewedAt: null,
      paymentIntentId: null,
    });
    const pi = [...stripe.state.intents.values()][0];
    const payload = event("payment_intent.amount_capturable_updated", {
      ...pi,
      latest_charge: null,
    });
    return { command, pi, payload };
  }
  const orphanAudits = () =>
    peers.auditLog.filter((a) => a.action === "payment.orphan_cancelled");

  it("marks an orphan reviewed once Stripe confirms the cancellation", async () => {
    const { command, pi, payload } = await unansweredHold();
    const res = await post(payload, sign(payload));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: "handled" });
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    const p = await paymentOf(command.id);
    expect(p).toMatchObject({
      status: "failed",
      review: "hold_unknown",
      paymentIntentId: pi.id,
    });
    expect(p.reviewedAt).not.toBeNull();
    expect(await payments.listReview(10)).toEqual([]);
    expect(await payments.hasEvent(JSON.parse(payload).id)).toBe(true);
    expect(orphanAudits()).toHaveLength(1);
  });

  it("keeps an orphan under review while Stripe does not answer the cancellation, and cancels it on redelivery", async () => {
    const { command, pi, payload } = await unansweredHold();
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "network",
      times: 2,
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post(payload, sign(payload));
    // An error, so Stripe delivers the event again; it is not recorded as handled.
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Something went wrong" });
    expect(logged.mock.calls.flat().join(" ")).toContain(
      "no answer from Stripe",
    );
    logged.mockRestore();
    expect(await payments.hasEvent(JSON.parse(payload).id)).toBe(false);
    // The hold is still on the card, and the payment still in To review, now with
    // the PaymentIntent to look for.
    expect(stripe.intent(pi.id)!.status).toBe("requires_capture");
    const open = await paymentOf(command.id);
    expect(open).toMatchObject({
      status: "failed",
      review: "hold_unknown",
      reviewedAt: null,
      paymentIntentId: pi.id,
    });
    expect((await payments.listReview(10)).map((x) => x.id)).toEqual([open.id]);
    expect(orphanAudits()).toHaveLength(0);
    // Redelivered: the same key, and this time Stripe answers.
    const again = await post(payload, sign(payload));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ received: true, outcome: "handled" });
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    expect(new Set(stripe.callsTo(/\/cancel$/).map((c) => c.key))).toEqual(
      new Set([`emsp:${command.id}:cancel-orphan`]),
    );
    expect((await paymentOf(command.id)).reviewedAt).not.toBeNull();
    expect(await payments.listReview(10)).toEqual([]);
    expect(orphanAudits()).toHaveLength(1);
  });

  it("marks an orphan reviewed when its PaymentIntent is cancelled already", async () => {
    const { command, pi, payload } = await unansweredHold();
    // Cancelled elsewhere since the event was sent: Stripe refuses the cancellation,
    // and shows the PaymentIntent cancelled.
    stripe.expire(pi.id);
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "refused",
      times: 1,
    });
    const res = await post(payload, sign(payload));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: "handled" });
    expect(stripe.callsTo(/\/cancel$/)).toHaveLength(1);
    expect(
      stripe.callsTo(new RegExp(`/payment_intents/${pi.id}$`), "GET"),
    ).toHaveLength(1);
    const p = await paymentOf(command.id);
    expect(p.paymentIntentId).toBe(pi.id);
    expect(p.reviewedAt).not.toBeNull();
    expect(await payments.listReview(10)).toEqual([]);
    expect(orphanAudits()).toHaveLength(1);
  });

  it("keeps an orphan under review when Stripe refuses the cancellation and still shows the hold", async () => {
    const { command, pi, payload } = await unansweredHold();
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "refused",
      times: 1,
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post(payload, sign(payload))).status).toBe(500);
    expect(logged.mock.calls.flat().join(" ")).toContain(
      "Stripe shows requires_capture",
    );
    logged.mockRestore();
    expect(await payments.hasEvent(JSON.parse(payload).id)).toBe(false);
    expect(await paymentOf(command.id)).toMatchObject({
      review: "hold_unknown",
      reviewedAt: null,
      paymentIntentId: pi.id,
    });
    expect(await payments.listReview(10)).toHaveLength(1);
    expect(orphanAudits()).toHaveLength(0);
  });

  it("flags an orphan refund_outside, with the amount, when Stripe shows it captured", async () => {
    const { command, pi, payload } = await unansweredHold();
    // Captured outside this server (the Dashboard, say) since the event was sent.
    await stripeClient(KEY, { retryDelayMs: 0 }).capture(
      pi.id,
      700,
      "dashboard-capture-0001",
    );
    const res = await post(payload, sign(payload));
    // Final: no delivery could cancel it, so the event is handled, not failed.
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: "handled" });
    expect(stripe.intent(pi.id)!.status).toBe("succeeded");
    const p = await paymentOf(command.id);
    // Money was taken: for a person. Nothing is recorded as captured by this server.
    expect(p).toMatchObject({
      status: "failed",
      review: "refund_outside",
      reviewedAt: null,
      paymentIntentId: pi.id,
      capturedAmount: 0,
    });
    expect(p.error).toContain(`700 ${p.currency}`);
    expect((await payments.listReview(10)).map((x) => x.id)).toEqual([p.id]);
    expect(await payments.hasEvent(JSON.parse(payload).id)).toBe(true);
    expect(orphanAudits()).toHaveLength(0);
    const reviews = peers.auditLog.filter((a) => a.action === "payment.review");
    expect(reviews).toHaveLength(1);
    expect(reviews[0].details).toMatchObject({
      reason: "refund_outside",
      amount: 700,
      review: "refund_outside",
    });
    // Delivered again: a duplicate, and nothing more is asked of Stripe or written.
    const cancelCalls = stripe.callsTo(/\/cancel$/).length;
    const again = await post(payload, sign(payload));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({
      received: true,
      outcome: "duplicate",
    });
    expect(stripe.callsTo(/\/cancel$/)).toHaveLength(cancelCalls);
    expect(await paymentOf(command.id)).toEqual(p);
    expect(
      peers.auditLog.filter((a) => a.action === "payment.review"),
    ).toHaveLength(1);
  });

  const reviewAudits = () =>
    peers.auditLog.filter((a) => a.action === "payment.review");
  const dashboardCapture = (id: string, amount: number) =>
    stripeClient(KEY, { retryDelayMs: 0 }).capture(
      id,
      amount,
      `dashboard-capture-${id}`,
    );

  it("writes nothing more when another event reports a hold already flagged as captured outside", async () => {
    const { command, pi, payload } = await unansweredHold();
    await dashboardCapture(pi.id, 700);
    expect((await post(payload, sign(payload))).status).toBe(200);
    const p = await paymentOf(command.id);
    expect(p).toMatchObject({
      review: "refund_outside",
      paymentIntentId: pi.id,
    });
    expect(reviewAudits()).toHaveLength(1);
    // Not the same event again (that one is a duplicate by its ID): another event for
    // the same PaymentIntent, as when the first was flagged but never recorded.
    const other = event("payment_intent.amount_capturable_updated", {
      ...pi,
      status: "requires_capture",
      latest_charge: null,
    });
    expect(JSON.parse(other).id).not.toBe(JSON.parse(payload).id);
    const res = await post(other, sign(other));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: "handled" });
    // The row is exactly as the first delivery left it, updatedAt included.
    expect(await paymentOf(command.id)).toEqual(p);
    expect(reviewAudits()).toHaveLength(1);
    expect(orphanAudits()).toHaveLength(0);
  });

  it("puts a hold a person had marked reviewed back in To review when it is captured outside", async () => {
    const { command, pi, payload } = await unansweredHold();
    const closed = await markReviewed((await paymentOf(command.id)).id, deps());
    expect(closed).toMatchObject({ review: "hold_unknown" });
    expect(closed.reviewedAt).not.toBeNull();
    expect(await payments.listReview(10)).toEqual([]);
    await dashboardCapture(pi.id, 700);
    expect((await post(payload, sign(payload))).status).toBe(200);
    const p = await paymentOf(command.id);
    // Money was taken since: open again, whatever was decided before.
    expect(p).toMatchObject({
      status: "failed",
      review: "refund_outside",
      reviewedAt: null,
      paymentIntentId: pi.id,
    });
    expect((await payments.listReview(10)).map((x) => x.id)).toEqual([p.id]);
    expect(p.error).toContain("Earlier review: hold_unknown, closed");
    expect(reviewAudits().at(-1)!.details).toMatchObject({
      reason: "refund_outside",
      amount: 700,
      earlier_review: "hold_unknown",
      earlier_reviewed_at: closed.reviewedAt,
    });
  });

  it("keeps an open hold_expired review in the note and the audit entry when the expired hold is captured outside", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    const { command, payment } = await charging();
    await payments.transition(
      payment.id,
      ["held"],
      { holdExpiresAt: "2026-10-20T00:00:00.000Z" },
      T0.toISOString(),
    );
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    const expired = await paymentOf(command.id);
    expect(expired).toMatchObject({
      status: "expired",
      review: "hold_expired",
      reviewedAt: null,
      shortfallAmount: 1200,
      cdrAmount: 1200,
    });
    // Stripe still had the hold, and someone captured it there.
    const pi = stripe.intent(payment.paymentIntentId!)!;
    expect(pi.status).toBe("requires_capture");
    await dashboardCapture(pi.id, 700);
    const payload = event("payment_intent.amount_capturable_updated", {
      ...pi,
      status: "requires_capture",
      latest_charge: null,
    });
    const before = reviewAudits().length;
    const res = await post(payload, sign(payload));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: "handled" });
    const p = await paymentOf(command.id);
    // One review per payment: the newer one, about money taken, replaces the older.
    // What the older one said stays: the CDR, its amount and the shortfall on the
    // payment, and its name in the note and the audit entry.
    expect(p).toMatchObject({
      status: "expired",
      review: "refund_outside",
      reviewedAt: null,
      capturedAmount: 0,
      cdrId: expired.cdrId,
      cdrAmount: 1200,
      shortfallAmount: 1200,
    });
    expect(p.error).toContain(`700 ${p.currency}`);
    expect(p.error).toContain("Earlier review: hold_expired, open");
    expect(reviewAudits()).toHaveLength(before + 1);
    expect(reviewAudits().at(-1)!.details).toMatchObject({
      reason: "refund_outside",
      amount: 700,
      earlier_review: "hold_expired",
      earlier_reviewed_at: null,
    });
    expect((await payments.listReview(10)).map((x) => x.id)).toEqual([p.id]);
  });

  it("fails a late hold event for a released payment while Stripe does not answer, then handles it", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    const { command, payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 0, incl_vat: 0 });
    const released = await paymentOf(command.id);
    expect(released.status).toBe("released");
    const cancelCalls = stripe.callsTo(/\/cancel$/).length;
    // An event from before the release, delivered late: it still reports the hold.
    const payload = event("payment_intent.amount_capturable_updated", {
      ...stripe.intent(payment.paymentIntentId!)!,
      status: "requires_capture",
      latest_charge: null,
    });
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "network",
      times: 2,
    });
    const res = await post(payload, sign(payload));
    expect(res.status).toBe(500);
    expect(await payments.hasEvent(JSON.parse(payload).id)).toBe(false);
    expect(await paymentOf(command.id)).toEqual(released);
    expect(orphanAudits()).toHaveLength(0);
    // Redelivered, and Stripe answers: cancelled already.
    const again = await post(payload, sign(payload));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ received: true, outcome: "handled" });
    expect(
      new Set(
        stripe
          .callsTo(/\/cancel$/)
          .slice(cancelCalls)
          .map((c) => c.key),
      ),
    ).toEqual(new Set([`emsp:${command.id}:cancel-orphan`]));
    expect(await paymentOf(command.id)).toEqual(released);
    expect(orphanAudits()).toHaveLength(1);
  });

  it("follows holds dropped on Stripe's side, disputes, outside refunds and new cards", async () => {
    const { payment } = await charging();
    stripe.expire(payment.paymentIntentId!);
    const d = deps();
    const pi = stripe.intent(payment.paymentIntentId!)!;
    await handleEvent(
      JSON.parse(
        event("payment_intent.canceled", { ...pi, object: "payment_intent" }),
      ),
      d,
    );
    expect((await payments.get(payment.id))!.status).toBe("expired");

    await handleEvent(
      JSON.parse(
        event("charge.dispute.created", {
          object: "dispute",
          payment_intent: pi.id,
        }),
      ),
      d,
    );
    expect((await payments.get(payment.id))!.review).toBe("dispute");

    const now = new Date().toISOString();
    await accounts.updateDriver(DRIVER, { defaultPaymentMethodId: null }, now);
    const customer = (await accounts.getDriver(DRIVER))!.stripeCustomerId;
    await handleEvent(
      JSON.parse(
        event("setup_intent.succeeded", {
          object: "setup_intent",
          customer,
          payment_method: "pm_new123",
        }),
      ),
      d,
    );
    expect((await accounts.getDriver(DRIVER))!.defaultPaymentMethodId).toBe(
      "pm_new123",
    );
  });

  describe("a capture Stripe reports while the payment is still held", () => {
    /** Hold 25.00, CDR 40.00, both capture answers lost: Stripe captured 25.00. */
    async function lostCapture() {
      const { command, payment } = await charging();
      stripe.state.failures.push({
        path: /\/capture$/,
        kind: "network",
        times: 2,
        after: true,
      });
      await cdr("SESSION-1", { excl_vat: 33.33, incl_vat: 40 });
      expect((await paymentOf(command.id)).status).toBe("held");
      const pi = stripe.intent(payment.paymentIntentId!)!;
      expect(pi.status).toBe("succeeded");
      const succeeded = JSON.parse(
        event("payment_intent.succeeded", { ...pi, object: "payment_intent" }),
      );
      return { command, payment, succeeded };
    }
    const settled = {
      status: "captured",
      capturedAmount: 2500,
      cdrAmount: 4000,
      cdrCurrency: "EUR",
      review: "cdr_above_hold",
      shortfallAmount: 1500,
    };

    it("settles from the CDR when the webhook comes before the sweep", async () => {
      const { command, succeeded } = await lostCapture();
      const calls = stripe.state.calls.length;
      await handleEvent(succeeded, deps());
      const p = await paymentOf(command.id);
      expect(p).toMatchObject(settled);
      expect(p.cdrId).not.toBeNull();
      // Recorded from Stripe's word: no capture request of its own.
      expect(stripe.state.calls.length).toBe(calls);
      expect(outbox.sent).toHaveLength(1);
      expect(outbox.sent[0].text).toContain("not charged automatically");
      // The sweep finds nothing left to do.
      expect(await sweepPayments(deps())).toEqual({
        settled: 0,
        released: 0,
        expired: 0,
      });
      expect(await paymentOf(command.id)).toMatchObject(settled);
      expect(outbox.sent).toHaveLength(1);
    });

    it("changes nothing when the sweep settled it before the webhook", async () => {
      const { command, succeeded } = await lostCapture();
      await sweepPayments(deps());
      expect(await paymentOf(command.id)).toMatchObject(settled);
      await handleEvent(succeeded, deps());
      expect(await paymentOf(command.id)).toMatchObject(settled);
      expect(outbox.sent).toHaveLength(1);
      expect(events.filter((e) => e.type === "payment.captured")).toHaveLength(
        1,
      );
    });

    it("keeps the Dashboard path for a capture with no CDR", async () => {
      const { command, payment } = await charging();
      const pi = stripe.intent(payment.paymentIntentId!)!;
      Object.assign(pi, {
        status: "succeeded",
        amount_received: 1000,
        amount_capturable: 0,
      });
      await handleEvent(
        JSON.parse(
          event("payment_intent.succeeded", {
            ...pi,
            object: "payment_intent",
          }),
        ),
        deps(),
      );
      expect(await paymentOf(command.id)).toMatchObject({
        status: "captured",
        capturedAmount: 1000,
        review: "refund_outside",
        cdrId: null,
      });
    });
  });

  it("flags money refunded outside this server", async () => {
    const { payment } = await charging();
    await cdr("SESSION-1", { excl_vat: 10, incl_vat: 12 });
    await refundPayment(
      {
        paymentId: payment.id,
        amount: 200,
        requestId: "refund-0301",
        reason: "Test refund",
      },
      deps(),
    );
    const charge = (n: number) =>
      JSON.parse(
        event("charge.refunded", {
          object: "charge",
          id: "ch_1",
          payment_intent: payment.paymentIntentId,
          amount_refunded: n,
        }),
      );
    await handleEvent(charge(200), deps());
    expect((await payments.get(payment.id))!.review).toBeNull();
    await handleEvent(charge(500), deps());
    expect((await payments.get(payment.id))!.review).toBe("refund_outside");
  });
});

describe("demo mode", () => {
  it("holds, settles and makes a receipt without any request leaving the server", async () => {
    uninstallNetwork();
    const fetchSpy = vi.fn(() => {
      throw new Error("demo mode must not call fetch");
    });
    vi.stubGlobal("fetch", fetchSpy);
    for (const reset of [
      setAccountStoreForTests,
      setPaymentStoreForTests,
      setCommandStoreForTests,
      setSessionStoreForTests,
      setMailerForTests,
    ])
      reset(undefined);
    process.env.DEMO_MODE = "true";
    // Even with a key and a client installed, demo mode gets no Stripe client.
    expect(paymentDeps().stripe).toBeNull();
    const d = paymentDeps("test");
    const command = {
      id: crypto.randomUUID(),
      driverRef: "demo-driver",
      peerId: "demo-mock-cpo",
      toCountryCode: "ZZ",
      toPartyId: "MCK",
      locationId: "LOC1",
      evseUid: null,
      connectorId: null,
    } as Command;
    expect(await placeHold(command, d)).toMatchObject({ ok: true });
    const held = (await d.payments.getByCommand(command.id))!;
    expect(held).toMatchObject({
      status: "held",
      authorizedAmount: 2500,
      paymentIntentId: null,
    });
    // The demo's sample CDR, as if it billed this start.
    const sample = [...(d.sessions as MemorySessionStore).cdrs.values()][0];
    const settled = await settleCdr({ ...sample, commandId: command.id }, d);
    expect(settled).toMatchObject({ status: "captured", capturedAmount: 2321 });
    expect(
      await refundPayment(
        {
          paymentId: held.id,
          amount: 100,
          requestId: "refund-demo-1",
          reason: "Test refund",
        },
        d,
      ),
    ).toMatchObject({ status: "succeeded" });
    expect((await d.payments.get(held.id))!.refundedAmount).toBe(100);
    expect(d.mailer!.name).toBe("demo");
    expect((d.mailer as DemoOutbox).sent.at(-1)!.text).toContain(
      "Demo mode: this receipt was not sent",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
