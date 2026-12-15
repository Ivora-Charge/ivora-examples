import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Server actions read the request's cookies (the admin sessions); tests set them here.
vi.mock(
  "next/headers",
  async () => (await import("./support/request")).nextHeaders,
);

import {
  lookupPaymentAction,
  refundAction,
} from "@/app/admin/payments/actions";
import { PaymentFacts } from "@/app/admin/payments/payment-facts";
import { ADMIN_COOKIE } from "@/lib/accounts/admin-session";
import { clearUserCacheForTests } from "@/lib/accounts/api";
import type { AuthProvider } from "@/lib/accounts/auth";
import {
  setAccountStoreForTests,
  setAuthProviderForTests,
} from "@/lib/accounts/registry";
import { MemoryAccountStore } from "@/lib/accounts/store";
import { reconcileWithPayments } from "@/lib/admin/reconciliation";
import {
  CARD_OVERDUE_MS,
  guestChargeDetail,
  guestHealth,
  guestSummary,
  liftGuestBlock,
} from "@/lib/guests/support";
import { resetAdminLimitForTests } from "@/lib/server/admin";
import { guestCheck, type SetupStatus } from "@/lib/setup/checks";
import { requestCookies, resetRequest } from "./support/request";
import { setPreAuthForTests } from "@/lib/commands/pre-auth";
import { setCommandStoreForTests } from "@/lib/commands/registry";
import { MemoryCommandStore } from "@/lib/commands/store";
import { guestReceipt, guestSessionAnswer } from "@/lib/guests/after";
import { AGREEMENT_MS } from "@/lib/guests/agreement";
import { resetGuestLimitsForTests } from "@/lib/guests/api";
import { setGuestStoreForTests } from "@/lib/guests/registry";
import { resetGuestQuoteLimitsForTests } from "@/lib/guests/routes";
import { hashGuestSecret, newGuestSecret } from "@/lib/guests/secret";
import {
  resetGuestChargingCache,
  saveGuestSettings,
} from "@/lib/guests/settings";
import {
  cancelCardStep,
  confirmCardStep,
  demoCardStep,
  fingerprintHash,
  guestDeps,
  intentProblem,
  quoteGuestCharge,
  startGuestCharge,
  sweepGuestCharges,
  type GuestStartDeps,
  type StartInput,
} from "@/lib/guests/start";
import { MemoryGuestStore } from "@/lib/guests/store";
import { setLocationStoreForTests } from "@/lib/locations/registry";
import { locationAppId } from "@/lib/locations/search";
import { MemoryLocationStore } from "@/lib/locations/store";
import { createMockCpo, type MockCpo } from "@/lib/mock-cpo";
import type { ClientOptions } from "@/lib/ocpi/client";
import { connectToCpo } from "@/lib/ocpi/handshake";
import { setPeerStoreForTests } from "@/lib/ocpi/registry";
import { MemoryPeerStore, type Peer } from "@/lib/ocpi/store";
import { installPaymentListeners } from "@/lib/payments/listen";
import {
  paymentDeps,
  setPaymentStoreForTests,
  setStripeForTests,
} from "@/lib/payments/registry";
import {
  failureOf,
  finishRest,
  planRest,
  refundableOf,
  REST_KEY_SAFE_MS,
  restMinimum,
} from "@/lib/payments/rest";
import {
  PaymentError,
  refundCharges,
  refundPayment,
  settleCdr,
  sweepPayments,
  tryBlockGuestCard,
} from "@/lib/payments/settle";
import {
  MemoryPaymentStore,
  type Payment,
  type PaymentPatch,
} from "@/lib/payments/store";
import { stripeClient, type PaymentIntent } from "@/lib/payments/stripe";
import { handleEvent } from "@/lib/payments/webhook";
import { DemoOutbox, setMailerForTests } from "@/lib/receipts/mailer";
import { setSessionStoreForTests } from "@/lib/sessions/registry";
import { MemorySessionStore } from "@/lib/sessions/store";
import { setTokenStoreForTests } from "@/lib/tokens/registry";
import { MemoryTokenStore } from "@/lib/tokens/store";
import { gated, transitionOf } from "./support/gate";
import { createMockStripe, type MockStripe } from "./support/mock-stripe";
import {
  emspHandler,
  inProcessNetwork,
  installNetwork,
  LIVE_ENV,
  uninstallNetwork,
} from "./support/network";

/**
 * Guest charging, the second charge of Charge the rest (design/guest-charging/
 * AMENDMENT-1.md, sections 2, 5, 6 and 12 "The second-charge build", with N1, N2, N3 and
 * N5 of "To be settled in build"). Stripe and the CPO are in-process mocks: nothing
 * leaves the process, and no card is charged.
 *
 * Amounts: the hold is €25.00 and the limit 3 times that, €75.00, so a guest agrees to
 * a later charge of at most €50.00.
 */
const KEY = "sk_test_mock0123456789";
const APP = "https://drive.example.test";
const TERMS = "https://network.example.test/terms";
const client: ClientOptions = { retries: 0, timeoutMs: 500 };
const saved = { ...process.env };
const DAY = 86_400_000;

let peers: MemoryPeerStore;
let tokens: MemoryTokenStore;
let locations: MemoryLocationStore;
let commands: MemoryCommandStore;
let sessions: MemorySessionStore;
let payments: MemoryPaymentStore;
let guests: MemoryGuestStore;
let accounts: MemoryAccountStore;
let outbox: DemoOutbox;
let stripe: MockStripe;
let cpo: MockCpo;
let one: Peer;
let net: ReturnType<typeof inProcessNetwork>;
let unlisten: () => void;

beforeEach(async () => {
  Object.assign(process.env, LIVE_ENV, {
    STRIPE_SECRET_KEY: KEY,
    STRIPE_PUBLISHABLE_KEY: "pk_test_mock0123",
    GUEST_CHARGING: "on",
    DRIVER_APP_URL: APP,
    GUEST_TERMS_URL: TERMS,
  });
  for (const k of [
    "DEMO_MODE",
    "HOLD_AMOUNTS",
    "STRIPE_INCREMENTAL_AUTH",
    "APP_ORIGINS",
    "TRUSTED_PROXY_HEADER",
  ])
    delete process.env[k];
  peers = new MemoryPeerStore();
  tokens = new MemoryTokenStore(peers);
  locations = new MemoryLocationStore();
  commands = new MemoryCommandStore();
  sessions = new MemorySessionStore();
  payments = new MemoryPaymentStore(() => sessions.cdrs.values());
  guests = new MemoryGuestStore();
  outbox = new DemoOutbox();
  guests.links = {
    command: (id) => commands.commands.get(id),
    paymentStatus: (id) =>
      [...payments.payments.values()].find((p) => p.commandId === id)?.status,
    tokenActive: (id) => tokens.tokens.get(id)?.status === "active",
  };
  setPeerStoreForTests(peers);
  setTokenStoreForTests(tokens);
  setLocationStoreForTests(locations);
  setCommandStoreForTests(commands);
  setSessionStoreForTests(sessions);
  accounts = new MemoryAccountStore();
  setAccountStoreForTests(accounts);
  setPaymentStoreForTests(payments);
  setGuestStoreForTests(guests);
  setMailerForTests(outbox);
  setPreAuthForTests(undefined);
  resetGuestChargingCache();
  resetGuestLimitsForTests();
  resetGuestQuoteLimitsForTests();
  stripe = createMockStripe();
  net = inProcessNetwork({
    "emsp.example.test": emspHandler,
    "mock-cpo.example.test": (r) => cpo.handle(r),
    "api.stripe.com": (r) => stripe.handle(r),
  });
  cpo = createMockCpo({ transport: net.transport });
  installNetwork(net.transport);
  setStripeForTests(stripeClient(KEY, { retryDelayMs: 0 }));
  unlisten = installPaymentListeners();
  vi.spyOn(console, "error").mockImplementation(() => {});

  one = await connectToCpo(
    {
      label: "Mock CPO",
      versionsUrl: cpo.urls.versions,
      tokenA: cpo.issueTokenA(),
    },
    { store: peers, client },
  );
  const now = new Date().toISOString();
  await locations.saveTariffs(one.id, cpo.state.tariffs, now);
  await locations.saveLocations(one.id, cpo.state.locations, now);
  await payments.markSwept(now);
  expect(
    await saveGuestSettings(
      { rev: 0, mode: "charge_rest", limitMultiple: 3, actor: "admin:test" },
      guests,
    ),
  ).toMatchObject({ ok: true });
});

afterEach(() => {
  unlisten();
  uninstallNetwork();
  setPeerStoreForTests(undefined);
  setTokenStoreForTests(undefined);
  setLocationStoreForTests(undefined);
  setCommandStoreForTests(undefined);
  setSessionStoreForTests(undefined);
  setAccountStoreForTests(undefined);
  setAuthProviderForTests(undefined);
  setPaymentStoreForTests(undefined);
  setGuestStoreForTests(undefined);
  setMailerForTests(undefined);
  setStripeForTests(undefined);
  resetRequest();
  process.env = { ...saved };
  vi.restoreAllMocks();
});

const LOC1 = () =>
  locationAppId({
    peerId: one.id,
    countryCode: "ZZ",
    partyId: "MCK",
    id: "LOC1",
  });

const gdeps = (at?: Date): GuestStartDeps => ({
  ...guestDeps(paymentDeps("test")),
  guests,
  ...(at ? { now: () => at } : {}),
});

/** The payment deps at `at`, as the cron job or the webhook would have them. */
const pdeps = (at?: Date, actor = "cron") => ({
  ...paymentDeps(actor),
  ...(at ? { now: () => at } : {}),
});

async function newGuest() {
  return guests.createGuest({
    secretHash: hashGuestSecret(newGuestSecret()),
    clientHash: null,
    now: new Date().toISOString(),
  });
}

let seq = 0;
const startInput = (
  guestId: string,
  over: Partial<StartInput> = {},
): StartInput => ({
  guestId,
  requestId: `rreq-${String(++seq).padStart(6, "0")}`,
  locationId: LOC1(),
  evseUid: "LOC1-1",
  connectorId: "1",
  email: "guest@example.com",
  shown: { mode: "charge_rest", limitMultiple: 3 },
  agreement: { version: "rest-1", agreed: true },
  kind: "checkout",
  clientHash: null,
  ...over,
});

async function tap(over: Partial<StartInput> = {}) {
  const guest = await newGuest();
  const r = await startGuestCharge(startInput(guest.id, over), gdeps());
  if (!r.ok) throw new Error(`refused: ${r.code} ${r.message}`);
  return { guestId: guest.id, ...r, commandId: r.charge.id };
}

let evt = 0;
const webhook = (type: string, object: unknown, at?: Date) =>
  handleEvent(
    {
      id: `evt_${++evt}rest`,
      type,
      data: { object: object as Record<string, unknown> },
    },
    pdeps(at, "webhook"),
  );

const cardStepIdOf = async (commandId: string) =>
  (await guests.getChargeById(commandId))!.cardStepId!;
const paymentOf = async (commandId: string) =>
  (await payments.getByCommand(commandId))!;
const restOf = async (commandId: string) =>
  payments.getRest((await paymentOf(commandId)).id);
const customerOf = async (commandId: string) =>
  (await paymentOf(commandId)).stripeCustomerId!;

/** Stripe calls of a kind, in order, as `METHOD path`. */
const calls = (path: RegExp, method = "POST") => stripe.callsTo(path, method);
const restCalls = () =>
  calls(/^\/v1\/payment_intents$/).filter(
    (c) => c.params.get("metadata[kind]") === "rest",
  );

/**
 * A guest in Charge the rest, charging: the agreement ticked, the card step paid (the
 * card saved; `later` is how it answers the second charge), START_SESSION accepted and
 * a session running.
 */
async function charging({
  later = "visa",
  over = {},
}: { later?: string; over?: Partial<StartInput> } = {}) {
  const r = await tap(over);
  const pi = stripe.guestPays(await cardStepIdOf(r.commandId), { later });
  await webhook("payment_intent.amount_capturable_updated", pi);
  await cpo.sendCommandResult("ACCEPTED");
  const session = cpo.sessionForCommand({ id: `RS-${seq}`, at: new Date() });
  await cpo.putSession(session, { push: true });
  return { ...r, session, hold: pi as unknown as PaymentIntent };
}

type Charging = Awaited<ReturnType<typeof charging>>;

const cdrOf = (g: Charging, incl: number) =>
  cpo.cdrFor(g.session.id, {
    totalCost: { excl_vat: incl / 1.21, incl_vat: incl },
  });

/** The operator's bill arrives (pushed: the listener settles it). */
async function billed(g: Charging, incl: number) {
  await cpo.postCdr(cdrOf(g, incl), { push: true });
  return paymentOf(g.commandId);
}

/**
 * The bill is received and stored, and not settled yet: Stripe does not answer the
 * capture the listener tries (the payment stays held, for the sweep). The test then
 * settles it itself, at its own time or several times at once.
 */
async function received(g: Charging, incl: number) {
  stripe.state.failures.push({
    path: /^\/v1\/payment_intents\/[^/]+\/capture$/,
    kind: "network",
    times: 2,
  });
  await cpo.postCdr(cdrOf(g, incl), { push: true });
  const [stored] = await sessions.findCdrsByCommand(g.commandId);
  expect(stored).toBeDefined();
  expect(await paymentOf(g.commandId)).toMatchObject({ status: "held" });
  expect(stripe.state.failures.every((f) => f.times === 0)).toBe(true);
  return stored;
}

const blockedCard = () =>
  guests.blocked([
    { kind: "card", subject: fingerprintHash("fpSampleCard0001") },
  ]);

/** Stripe does not answer the next `times` requests to `path`. */
const noAnswer = (path: RegExp, times = 2, after = false) =>
  stripe.state.failures.push({ path, kind: "network", times, after });

/**
 * The database does not take the next write of a payment that `match` picks: it fails
 * once, as a lost connection would. Returns how many writes were lost.
 */
function loseWrite(match: (patch: PaymentPatch) => boolean) {
  const real = payments.transition.bind(payments);
  let lost = 0;
  vi.spyOn(payments, "transition").mockImplementation(
    async (id, from, patch, now, options) => {
      if (!lost && match(patch)) {
        lost++;
        throw new Error("the database did not answer");
      }
      return real(id, from, patch, now, options);
    },
  );
  return () => lost;
}

const audited = (action: string) =>
  peers.auditLog.filter((e) => e.action === action);

const CHARGE = /^\/v1\/payment_intents$/;
const CANCEL = /^\/v1\/payment_intents\/[^/]+\/cancel$/;

describe("the card step saves the card, with the guest's agreement", () => {
  it("the quote carries the agreement, its version and the most the later charge can be", async () => {
    const r = await quoteGuestCharge(
      { locationId: LOC1(), evseUid: "LOC1-1", connectorId: "1" },
      gdeps(),
    );
    if (!r.ok) throw new Error(r.message);
    expect(r.quote).toMatchObject({
      mode: "charge_rest",
      holdAmount: 2500,
      limitAmount: 7500,
      agreement: { version: "rest-1", maxRest: 5000, days: 7, termsUrl: TERMS },
    });
    expect(r.quote.agreement!.text).toContain(
      "for the part of this session's bill above €25.00: at most €50.00, within 7 days from now.",
    );
    expect(r.quote.wording.later).toContain("never more than €75.00");
    expect(r.quote.wording.card).toContain("Stripe saves your card");
  });

  it("the web: Checkout makes the Customer and saves the card; the agreement, the Customer and the deadline are stored", async () => {
    const before = Date.now();
    const r = await tap();
    const [made] = calls(/^\/v1\/checkout\/sessions$/);
    expect(made.params.get("customer_creation")).toBe("always");
    expect(made.params.get("payment_intent_data[setup_future_usage]")).toBe(
      "off_session",
    );
    expect(made.params.get("payment_intent_data[capture_method]")).toBe(
      "manual",
    );
    expect(made.params.get("custom_text[submit][message]")).toBe(
      `This places a €25.00 hold. If your session costs more, the amount above €25.00, at most €50.00, is charged to this card when the bill arrives. [Terms](${TERMS})`,
    );
    // An open page has made no Customer.
    expect(stripe.state.customers.size).toBe(0);
    const charge = (await guests.getChargeById(r.commandId))!;
    expect(charge).toMatchObject({
      agreementVersion: "rest-1",
      agreedMaxRest: 5000,
    });
    expect(Date.parse(charge.agreedAt!)).toBeGreaterThanOrEqual(before);

    const pi = stripe.guestPays(await cardStepIdOf(r.commandId));
    await webhook("payment_intent.amount_capturable_updated", pi);
    const p = await paymentOf(r.commandId);
    expect(p).toMatchObject({
      status: "held",
      settlementMode: "charge_rest",
      stripeCustomerId: (pi as { customer: string }).customer,
      paymentMethodId: (pi as { payment_method: string }).payment_method,
      cardDeletedAt: null,
    });
    // The deadline: the earlier of 7 days from the agreement and the hold's own end
    // (Stripe's capture_before, in whole seconds).
    const sevenDays = Date.parse(charge.agreedAt!) + AGREEMENT_MS;
    expect(Date.parse(p.restDeadline!)).toBe(
      Math.min(sevenDays, Date.parse(p.holdExpiresAt!)),
    );
    expect(Date.parse(p.restDeadline!)).toBeLessThanOrEqual(sevenDays);
  });

  it("the deadline is 7 days from the agreement when the hold lasts longer", async () => {
    stripe.state.holdDays = 30;
    const g = await charging();
    const p = await paymentOf(g.commandId);
    const charge = (await guests.getChargeById(g.commandId))!;
    expect(p.restDeadline).toBe(
      new Date(Date.parse(charge.agreedAt!) + AGREEMENT_MS).toISOString(),
    );
    expect(Date.parse(p.restDeadline!)).toBeLessThan(
      Date.parse(p.holdExpiresAt!),
    );
  });

  it("the deadline is the hold's capture_before when that is earlier than 7 days", async () => {
    stripe.state.holdDays = 5;
    const g = await charging();
    const p = await paymentOf(g.commandId);
    expect(p.restDeadline).toBe(p.holdExpiresAt);
  });

  it("phones: the server makes a Customer with nothing of the guest on it, and the sheet's PaymentIntent saves the card", async () => {
    const r = await tap({ kind: "sheet" });
    const [customer] = calls(/^\/v1\/customers$/);
    expect(customer.key).toBe(`emsp:${r.commandId}:customer`);
    expect([...customer.params.keys()].sort()).toEqual([
      "metadata[command_id]",
      "metadata[payment_id]",
    ]);
    const [intent] = calls(CHARGE);
    expect(intent.params.get("setup_future_usage")).toBe("off_session");
    expect(intent.params.get("customer")).toBe(await customerOf(r.commandId));
    expect(intent.params.has("confirm")).toBe(false);
  });

  it("phones: a card step that ends with no hold deletes the Customer made for it", async () => {
    const r = await tap({ kind: "sheet" });
    const customer = await customerOf(r.commandId);
    expect(stripe.state.customers.has(customer)).toBe(true);
    await cancelCardStep(r.guestId, r.commandId, gdeps());
    const p = await paymentOf(r.commandId);
    expect(p.status).toBe("failed");
    expect(p.cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(customer)).toBe(false);
  });

  it("the web: a page completed for a start that cannot go on leaves no Customer and no saved card", async () => {
    const r = await tap();
    const pi = stripe.guestPays(await cardStepIdOf(r.commandId)) as {
      customer: string;
      payment_method: string;
    };
    // The card is blocked from guest charging: the start ends, the hold is released.
    await guests.block({
      kind: "card",
      subject: fingerprintHash("fpSampleCard0001"),
      reason: "admin",
      paymentId: null,
      actor: "admin:test",
    });
    expect(await confirmCardStep(r.commandId, gdeps(), "return")).toBe("ended");
    const p = await paymentOf(r.commandId);
    expect(p.status).toBe("failed");
    expect(p.cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(pi.customer)).toBe(false);
    expect(stripe.state.cards.get(pi.payment_method)!.customer).toBeNull();
    expect(stripe.intent(p.paymentIntentId!)!.status).toBe("canceled");
  });

  it("a hold whose card is not saved on a Customer is not this mode's hold", async () => {
    const g = await charging();
    const p: Payment = {
      ...(await paymentOf(g.commandId)),
      status: "pending",
    };
    const pi = stripe.intent(p.paymentIntentId!) as unknown as PaymentIntent;
    const good = { ...pi, status: "requires_capture" as const };
    expect(intentProblem(good, p)).toBeNull();
    expect(intentProblem({ ...good, customer: null }, p)).toMatch(/Customer/);
    expect(intentProblem({ ...good, customer: "cus_other" }, p)).toMatch(
      /not this payment's/,
    );
    expect(intentProblem({ ...good, payment_method: null }, p)).toMatch(
      /No card is saved/,
    );
    expect(intentProblem({ ...good, setup_future_usage: null }, p)).toMatch(
      /not saved for a later charge/,
    );
  });

  it("the other two modes make no Customer and save no card", async () => {
    await saveGuestSettings(
      { rev: 1, mode: "cover_rest", limitMultiple: 3, actor: "admin:test" },
      guests,
    );
    const r = await tap({
      shown: { mode: "cover_rest", limitMultiple: 3 },
      agreement: undefined,
    });
    const [made] = calls(/^\/v1\/checkout\/sessions$/);
    expect(made.params.get("customer_creation")).toBe("if_required");
    expect(made.params.has("payment_intent_data[setup_future_usage]")).toBe(
      false,
    );
    expect(made.params.get("custom_text[submit][message]")).toContain(
      "Your card is not saved.",
    );
    const pi = stripe.guestPays(await cardStepIdOf(r.commandId));
    await webhook("payment_intent.amount_capturable_updated", pi);
    expect(await paymentOf(r.commandId)).toMatchObject({
      status: "held",
      stripeCustomerId: null,
      restDeadline: null,
    });
    expect(
      (await guests.getChargeById(r.commandId))!.agreementVersion,
    ).toBeNull();
    expect(stripe.state.customers.size).toBe(0);
  });
});

describe("the second charge", () => {
  it("a bill at or under the hold: captured, no second charge, and the card is deleted at once", async () => {
    const g = await charging();
    const customer = await customerOf(g.commandId);
    const p = await billed(g, 12.34);
    expect(p).toMatchObject({
      status: "captured",
      capturedAmount: 1234,
      shortfallAmount: null,
      shortfallReason: null,
      review: null,
    });
    expect(await restOf(g.commandId)).toBeNull();
    expect(restCalls()).toEqual([]);
    expect(p.cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(customer)).toBe(false);
    expect(stripe.state.cards.get(p.paymentMethodId!)!.customer).toBeNull();
  });

  it("a bill above the hold: the hold is captured, then min(bill, limit) − hold is charged once to the saved card, and the card is deleted", async () => {
    const g = await charging();
    const customer = await customerOf(g.commandId);
    const p = await billed(g, 40);
    expect(p).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      cdrAmount: 4000,
      shortfallAmount: null,
      shortfallReason: null,
      review: null,
    });
    const rest = (await restOf(g.commandId))!;
    expect(rest).toMatchObject({
      amount: 1500,
      currency: "EUR",
      status: "succeeded",
      failureCode: null,
      refundedAmount: 0,
    });
    // One PaymentIntent, as section 5 has it.
    const [sent, ...more] = restCalls();
    expect(more).toEqual([]);
    expect(sent.key).toBe(`emsp:${g.commandId}:rest`);
    expect(Object.fromEntries(sent.params)).toMatchObject({
      amount: "1500",
      currency: "eur",
      customer,
      payment_method: p.paymentMethodId,
      off_session: "true",
      confirm: "true",
      "metadata[kind]": "rest",
      "metadata[payment_id]": p.id,
      "metadata[command_id]": g.commandId,
    });
    expect(sent.params.has("capture_method")).toBe(false);
    expect(sent.params.get("description")).toMatch(/^Charging at .+ on \d{4}-/);
    const [intent] = stripe.restIntents();
    expect(intent).toMatchObject({
      id: rest.paymentIntentId,
      status: "succeeded",
      amount_received: 1500,
    });
    // The hold's own PaymentIntent took the hold and nothing else.
    expect(stripe.intent(p.paymentIntentId!)).toMatchObject({
      status: "succeeded",
      amount_received: 2500,
    });
    expect(await blockedCard()).toBe(false);
    // Afterwards the card is detached and the Customer deleted.
    expect(p.cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(customer)).toBe(false);
    expect(stripe.state.cards.get(p.paymentMethodId!)!.customer).toBeNull();
    // Its order: the charge, then the card.
    const order = stripe.state.calls
      .map((c) => `${c.method} ${c.path}`)
      .filter((c) => /customers\/|detach|payment_intents$/.test(c));
    expect(order.indexOf("POST /v1/payment_intents")).toBeLessThan(
      order.indexOf(`DELETE /v1/customers/${customer}`),
    );
  });

  it("the guest sees both charges and their total, and the receipt email names both", async () => {
    const g = await charging();
    await billed(g, 40);
    const charge = (await guests.getChargeById(g.commandId))!;
    const answer = await guestSessionAnswer(charge, "device", gdeps());
    expect(answer.payment).toMatchObject({
      capturedAmount: 2500,
      totalCharged: 4000,
      charges: {
        hold: { held: 2500, charged: 2500, refunded: 0 },
        rest: { amount: 1500, status: "succeeded", charged: 1500, refunded: 0 },
      },
      shortfall: null,
      underReview: false,
    });
    const receipt = (await guestReceipt(charge, gdeps()))!;
    expect(receipt.view).toMatchObject({
      totalCharged: 4000,
      charges: { rest: { charged: 1500 } },
      shortfallText: null,
    });
    // One receipt email, sent after the second charge ended.
    const mails = outbox.sent.filter((m) => /receipt/i.test(m.subject));
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain("Charged from the hold: €25.00");
    expect(mails[0].text).toContain("Charged above the hold: €15.00");
    expect(mails[0].text).toContain("Charged to your card in total: €40.00");
    expect(mails[0].text).toContain(
      "Your statement shows two charges for this session.",
    );
  });

  it("a roaming hub that reports no running cost: no cost until COMPLETED, then a CDR above the hold gives exactly one second charge", async () => {
    const g = await charging();
    // Updates with energy and no cost, then the completed session, still without one.
    await cpo.putSession({ ...g.session, kwh: 12 }, { push: true });
    await cpo.putSession({ ...g.session, kwh: 41 }, { push: true });
    await cpo.putSession(
      {
        ...g.session,
        kwh: 44,
        status: "COMPLETED",
        end_date_time: new Date().toISOString(),
      },
      { push: true },
    );
    // No stop near the hold in this mode: only the session limit stops a charge.
    expect(cpo.state.commands.filter((c) => c.type === "STOP_SESSION")).toEqual(
      [],
    );
    expect(await restOf(g.commandId)).toBeNull();
    const p = await billed(g, 38.72);
    expect(p).toMatchObject({ capturedAmount: 2500, cdrAmount: 3872 });
    expect(stripe.restIntents()).toHaveLength(1);
    expect(stripe.restIntents()[0]).toMatchObject({
      status: "succeeded",
      amount: 1372,
    });
    expect(await restOf(g.commandId)).toMatchObject({
      amount: 1372,
      status: "succeeded",
    });
    // The same CDR again, the sweep and the hold's own webhook change nothing.
    await cpo.postCdr(cdrOf(g, 38.72), { push: true });
    await sweepPayments(pdeps());
    await webhook(
      "payment_intent.succeeded",
      stripe.intent(p.paymentIntentId!),
    );
    expect(stripe.restIntents()).toHaveLength(1);
    expect(payments.rests.size).toBe(1);
  });

  it("one second charge at most under a race between the listener, the sweep and the webhook", async () => {
    const g = await charging();
    const stored = await received(g, 40);
    const p0 = await paymentOf(g.commandId);
    await Promise.all([
      settleCdr(stored, pdeps(undefined, "payments")),
      settleCdr(stored, pdeps(undefined, "payments")),
      sweepPayments(pdeps()),
      sweepPayments(pdeps()),
      finishRest(p0, pdeps()),
    ]);
    await webhook(
      "payment_intent.succeeded",
      stripe.intent(p0.paymentIntentId!),
    );
    await sweepPayments(pdeps());
    expect(stripe.restIntents()).toHaveLength(1);
    expect(payments.rests.size).toBe(1);
    expect(await restOf(g.commandId)).toMatchObject({
      amount: 1500,
      status: "succeeded",
    });
    expect(await paymentOf(g.commandId)).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      review: null,
    });
    // Each Stripe write happened once: one capture, one second charge.
    expect(stripe.intent(p0.paymentIntentId!)!.amount_received).toBe(2500);
    expect(stripe.restIntents()[0].amount_received).toBe(1500);
  });

  it("a second CDR or a credit CDR after the second charge moves no money and goes to review", async () => {
    const g = await charging();
    await billed(g, 40);
    const writes = () =>
      stripe.state.calls.filter((c) => c.method !== "GET").length;
    const before = writes();
    // A correction with another total.
    await cpo.postCdr(
      { ...cdrOf(g, 55), id: "CDR-CORRECTION" },
      { push: true },
    );
    let p = await paymentOf(g.commandId);
    expect(p).toMatchObject({
      review: "second_cdr",
      capturedAmount: 2500,
      cdrAmount: 4000,
    });
    await cpo.postCdr(
      {
        ...cdrOf(g, -40),
        id: "CDR-CREDIT",
        credit: true,
        credit_reference_id: cdrOf(g, 40).id,
      },
      { push: true },
    );
    p = await paymentOf(g.commandId);
    expect(p.review).toBe("credit_cdr");
    expect(await restOf(g.commandId)).toMatchObject({
      amount: 1500,
      status: "succeeded",
      refundedAmount: 0,
    });
    expect(stripe.restIntents()).toHaveLength(1);
    expect(stripe.state.refunds.size).toBe(0);
    expect(writes()).toBe(before);
  });

  it("above the limit: the guest pays the limit, and the operator bears the part above it, with no review", async () => {
    const g = await charging();
    const p = await billed(g, 90);
    expect(p).toMatchObject({
      capturedAmount: 2500,
      cdrAmount: 9000,
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: null,
    });
    // Never more than L − H, the amount the guest agreed to.
    expect(await restOf(g.commandId)).toMatchObject({
      amount: 5000,
      status: "succeeded",
    });
    expect(await blockedCard()).toBe(false);
  });

  it("the bank declines: it ends there, shortfall rest_refused, review rest_not_charged, the card blocked", async () => {
    const g = await charging({ later: "declined" });
    const customer = await customerOf(g.commandId);
    const p = await billed(g, 40);
    expect(p).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      shortfallAmount: 1500,
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
      reviewedAt: null,
    });
    const rest = (await restOf(g.commandId))!;
    expect(rest).toMatchObject({
      amount: 1500,
      status: "failed",
      failureCode: "generic_decline",
    });
    expect(rest.canceledAt).not.toBeNull();
    // Tried once.
    expect(restCalls()).toHaveLength(1);
    expect(await blockedCard()).toBe(true);
    expect(guests.blocks).toEqual([
      expect.objectContaining({ reason: "rest_refused", paymentId: p.id }),
    ]);
    // The failed PaymentIntent is cancelled, with its own key, before the card goes.
    const [cancel] = calls(CANCEL).filter((c) =>
      c.path.includes(rest.paymentIntentId!),
    );
    expect(cancel.key).toBe(`emsp:${g.commandId}:rest-cancel`);
    expect(stripe.intent(rest.paymentIntentId!)!.status).toBe("canceled");
    const order = stripe.state.calls.map((c) => `${c.method} ${c.path}`);
    expect(
      order.indexOf(`POST /v1/payment_intents/${rest.paymentIntentId}/cancel`),
    ).toBeLessThan(order.indexOf(`DELETE /v1/customers/${customer}`));
    expect(stripe.state.customers.has(customer)).toBe(false);
    expect(p.cardDeletedAt).not.toBeNull();
    // The guest is told the rest was not charged; nothing is asked of them.
    const charge = (await guests.getChargeById(g.commandId))!;
    const receipt = (await guestReceipt(charge, gdeps()))!;
    expect(receipt.view.shortfallText).toContain("The rest was not charged.");
    expect(receipt.view.underReview).toBe(false);
    expect(receipt.view.charges.rest).toMatchObject({
      status: "failed",
      charged: 0,
    });
    const [mail] = outbox.sent.filter((m) => /receipt/i.test(m.subject));
    expect(mail.text).toContain("Charged to your card: €25.00");
    expect(mail.text).toContain("The rest was not charged.");
  });

  it("the bank wants the customer (authentication_required): rest_needs_customer, reviewed, the card is not blocked (A10)", async () => {
    const g = await charging({ later: "sca" });
    const customer = await customerOf(g.commandId);
    const p = await billed(g, 40);
    expect(p).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_needs_customer",
      review: "rest_not_charged",
    });
    const rest = (await restOf(g.commandId))!;
    expect(rest).toMatchObject({
      status: "failed",
      failureCode: "authentication_required",
    });
    expect(rest.canceledAt).not.toBeNull();
    expect(await blockedCard()).toBe(false);
    expect(guests.blocks).toEqual([]);
    // Nobody is asked: no retry, and the card is deleted.
    expect(restCalls()).toHaveLength(1);
    expect(stripe.state.customers.has(customer)).toBe(false);
  });

  it("a bill above the limit whose second charge is refused shows both parts", async () => {
    const g = await charging({ later: "insufficient" });
    const p = await billed(g, 90);
    // The whole uncollected part, under the reason that is reviewed.
    expect(p).toMatchObject({
      capturedAmount: 2500,
      shortfallAmount: 6500,
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
    });
    const rest = (await restOf(g.commandId))!;
    expect(rest).toMatchObject({
      status: "failed",
      amount: 5000,
      failureCode: "insufficient_funds",
    });
    // The two parts, from what is stored: above the limit, and what the card did not pay.
    expect(p.cdrAmount! - p.limitAmount!).toBe(1500);
    expect(p.cdrAmount! - p.limitAmount! + rest.amount).toBe(p.shortfallAmount);
  });

  it("below Stripe's minimum: not sent, shortfall rest_below_minimum, no review, no block", async () => {
    expect(restMinimum("EUR")).toBe(50);
    const g = await charging();
    const p = await billed(g, 25.3);
    expect(p).toMatchObject({
      capturedAmount: 2500,
      shortfallAmount: 30,
      shortfallReason: "rest_below_minimum",
      review: null,
    });
    expect(await restOf(g.commandId)).toBeNull();
    expect(restCalls()).toEqual([]);
    expect(guests.blocks).toEqual([]);
    expect(p.cardDeletedAt).not.toBeNull();
  });

  it("Stripe's own amount_too_small is our error, never a refusal by the card: rest_below_minimum, no review, no block", async () => {
    // Our table says 0.50; this account's minimum is higher.
    stripe.state.minimumCharge = 2000;
    const g = await charging();
    const p = await billed(g, 40);
    expect(p).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_below_minimum",
      review: null,
    });
    expect(await restOf(g.commandId)).toMatchObject({
      status: "failed",
      failureCode: "amount_too_small",
    });
    expect(guests.blocks).toEqual([]);
    expect(p.cardDeletedAt).not.toBeNull();
  });

  it("no answer from Stripe: the row stays pending and the card stays; the sweep sends the same request with the same key", async () => {
    const g = await charging();
    const customer = await customerOf(g.commandId);
    noAnswer(CHARGE);
    let p = await billed(g, 40);
    expect(p).toMatchObject({
      status: "captured",
      shortfallAmount: null,
      review: null,
      cardDeletedAt: null,
    });
    expect(await restOf(g.commandId)).toMatchObject({
      status: "pending",
      paymentIntentId: null,
    });
    expect(stripe.restIntents()).toEqual([]);
    expect(stripe.state.customers.has(customer)).toBe(true);
    // No receipt yet: it waits for the second charge's end.
    expect(outbox.sent.filter((m) => /receipt/i.test(m.subject))).toEqual([]);

    await sweepPayments(pdeps());
    p = await paymentOf(g.commandId);
    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    expect(stripe.restIntents()).toHaveLength(1);
    expect(new Set(restCalls().map((c) => c.key))).toEqual(
      new Set([`emsp:${g.commandId}:rest`]),
    );
    expect(p.cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(customer)).toBe(false);
    expect(outbox.sent.filter((m) => /receipt/i.test(m.subject))).toHaveLength(
      1,
    );
  });

  it("Stripe made the charge but its answer was lost: the retry replays it, never a second charge", async () => {
    const g = await charging();
    noAnswer(CHARGE, 2, true);
    await billed(g, 40);
    expect(await restOf(g.commandId)).toMatchObject({ status: "pending" });
    expect(stripe.restIntents()).toHaveLength(1);
    await sweepPayments(pdeps());
    expect(await restOf(g.commandId)).toMatchObject({
      status: "succeeded",
      paymentIntentId: stripe.restIntents()[0].id,
    });
    expect(stripe.restIntents()).toHaveLength(1);
  });

  it("once the key may have expired, the Customer's PaymentIntents are looked up by kind: rest and payment_id, and no second one is sent", async () => {
    const g = await charging();
    noAnswer(CHARGE, 2, true);
    const p = await billed(g, 40);
    const sentBefore = restCalls().length;
    // The Customer has two PaymentIntents: the hold's and the second charge.
    const later = new Date(Date.now() + REST_KEY_SAFE_MS + 60_000);
    await sweepPayments(pdeps(later));
    const [lookup] = calls(CHARGE, "GET");
    expect(lookup.params.get("customer")).toBe(p.stripeCustomerId);
    expect(restCalls()).toHaveLength(sentBefore);
    const rest = (await restOf(g.commandId))!;
    expect(rest).toMatchObject({ status: "succeeded", amount: 1500 });
    // The hold's PaymentIntent, also the Customer's, was not taken for it.
    expect(rest.paymentIntentId).toBe(stripe.restIntents()[0].id);
    expect(rest.paymentIntentId).not.toBe(p.paymentIntentId);
    expect(stripe.restIntents()).toHaveLength(1);
  });

  it("the lookup ignores a PaymentIntent of the Customer that is not this payment's second charge, and then sends the one request", async () => {
    const g = await charging();
    noAnswer(CHARGE);
    const p = await billed(g, 40);
    // Another PaymentIntent on the same Customer, marked for another payment.
    const other = stripe.intent(p.paymentIntentId!)!;
    stripe.state.intents.set("pi_otherxxxx", {
      ...other,
      id: "pi_otherxxxx",
      status: "succeeded",
      amount: 1500,
      amount_received: 1500,
      metadata: {
        kind: "rest",
        payment_id: "00000000-0000-4000-8000-000000000000",
        command_id: g.commandId,
      },
    });
    const later = new Date(Date.now() + REST_KEY_SAFE_MS + 60_000);
    await sweepPayments(pdeps(later));
    const rest = (await restOf(g.commandId))!;
    expect(rest.status).toBe("succeeded");
    expect(rest.paymentIntentId).not.toBe("pi_otherxxxx");
    expect(rest.paymentIntentId).not.toBe(p.paymentIntentId);
  });

  it("a Stripe error that is not the bank's answer leaves the row pending for the same request", async () => {
    const g = await charging();
    stripe.state.failures.push({ path: CHARGE, kind: "refused", times: 1 });
    const p = await billed(g, 40);
    expect(p).toMatchObject({ shortfallAmount: null, review: null });
    expect(await restOf(g.commandId)).toMatchObject({
      status: "pending",
      failureCode: "Stripe parameter_invalid",
    });
    expect(guests.blocks).toEqual([]);
    expect(p.cardDeletedAt).toBeNull();
  });
});

describe("the cancel of a failed second charge", () => {
  it("a cancel with no answer is retried, and the card stays until it is known", async () => {
    const g = await charging({ later: "declined" });
    const customer = await customerOf(g.commandId);
    noAnswer(CANCEL);
    let p = await billed(g, 40);
    let rest = (await restOf(g.commandId))!;
    expect(rest).toMatchObject({ status: "failed", canceledAt: null });
    expect(rest.paymentIntentId).toMatch(/^pi_/);
    expect(p).toMatchObject({
      shortfallReason: "rest_refused",
      cardDeletedAt: null,
    });
    expect(stripe.state.customers.has(customer)).toBe(true);
    expect(stripe.intent(rest.paymentIntentId!)!.status).toBe(
      "requires_payment_method",
    );

    await sweepPayments(pdeps());
    rest = (await restOf(g.commandId))!;
    p = await paymentOf(g.commandId);
    expect(rest.canceledAt).not.toBeNull();
    expect(stripe.intent(rest.paymentIntentId!)!.status).toBe("canceled");
    expect(p.cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(customer)).toBe(false);
    // The same key every time.
    expect(
      new Set(
        calls(CANCEL)
          .filter((c) => c.path.includes(rest.paymentIntentId!))
          .map((c) => c.key),
      ),
    ).toEqual(new Set([`emsp:${g.commandId}:rest-cancel`]));
  });

  it("a payment_intent.canceled for the second charge confirms that cancel and never releases or changes the hold's payment", async () => {
    const g = await charging({ later: "declined" });
    noAnswer(CANCEL);
    const before = await billed(g, 40);
    const rest = (await restOf(g.commandId))!;
    expect(rest.canceledAt).toBeNull();
    // Cancelled on Stripe (our retry would do it); its event comes first.
    const pi = stripe.intent(rest.paymentIntentId!)!;
    Object.assign(pi, { status: "canceled" });
    await webhook("payment_intent.canceled", { ...pi, latest_charge: null });
    expect((await restOf(g.commandId))!.canceledAt).not.toBeNull();
    const after = await paymentOf(g.commandId);
    expect(after).toMatchObject({
      status: "captured",
      capturedAmount: before.capturedAmount,
      authorizedAmount: before.authorizedAmount,
      shortfallAmount: 1500,
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
      releaseAfter: null,
    });
    expect(stripe.intent(after.paymentIntentId!)!.status).toBe("succeeded");
  });

  it("an event marked kind: rest is never read as the hold's, also for a payment still held", async () => {
    const g = await charging();
    const p = await paymentOf(g.commandId);
    await webhook("payment_intent.canceled", {
      id: "pi_forgedrestxxxx",
      object: "payment_intent",
      status: "canceled",
      amount: 1500,
      amount_capturable: 0,
      amount_received: 0,
      currency: "eur",
      customer: p.stripeCustomerId,
      payment_method: p.paymentMethodId,
      metadata: { kind: "rest", payment_id: p.id, command_id: g.commandId },
      latest_charge: null,
    });
    expect(await paymentOf(g.commandId)).toMatchObject({
      status: "held",
      authorizedAmount: 2500,
      paymentIntentId: p.paymentIntentId,
    });
    expect(await restOf(g.commandId)).toBeNull();
  });

  it("a cancel Stripe refuses because the charge was paid after all is recorded as money received", async () => {
    const g = await charging({ later: "declined" });
    noAnswer(CANCEL);
    await billed(g, 40);
    const rest = (await restOf(g.commandId))!;
    // The bank paid it in the meantime.
    Object.assign(stripe.intent(rest.paymentIntentId!)!, {
      status: "succeeded",
      amount_received: 1500,
    });
    await sweepPayments(pdeps());
    expect(await restOf(g.commandId)).toMatchObject({
      status: "succeeded",
      failureCode: null,
    });
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
    });
    expect(stripe.state.refunds.size).toBe(0);
    expect(stripe.restIntents()).toHaveLength(1);
  });
});

describe("the deadline (rule 7, N2)", () => {
  /** A second charge left pending by a Stripe that did not answer. */
  async function pendingRest(after = false) {
    const g = await charging();
    noAnswer(CHARGE, 2, after);
    const p = await billed(g, 40);
    expect(await restOf(g.commandId)).toMatchObject({ status: "pending" });
    return { g, p, past: new Date(Date.parse(p.restDeadline!) + 1000) };
  }

  it("a row still pending is looked up once, set failed (rest_too_late, review rest_not_charged), and the card is deleted only after that", async () => {
    const { g, p, past } = await pendingRest();
    await sweepPayments(pdeps(past));
    const lookups = calls(CHARGE, "GET");
    expect(lookups).toHaveLength(1);
    expect(lookups[0].params.get("customer")).toBe(p.stripeCustomerId);
    expect(await restOf(g.commandId)).toMatchObject({
      status: "failed",
      failureCode: "rest_too_late",
      paymentIntentId: null,
    });
    const after = await paymentOf(g.commandId);
    expect(after).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      shortfallAmount: 1500,
      shortfallReason: "rest_too_late",
      review: "rest_not_charged",
    });
    expect(after.cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(p.stripeCustomerId!)).toBe(false);
    const order = stripe.state.calls.map((c) => `${c.method} ${c.path}`);
    expect(order.lastIndexOf("GET /v1/payment_intents")).toBeLessThan(
      order.indexOf(`DELETE /v1/customers/${p.stripeCustomerId}`),
    );
    // Nothing was sent after the deadline, and it does not block the card.
    expect(stripe.restIntents()).toEqual([]);
    expect(guests.blocks).toEqual([]);
    // Later passes do nothing more.
    const n = stripe.state.calls.length;
    await sweepPayments(pdeps(new Date(past.getTime() + 60_000)));
    expect(stripe.state.calls.length).toBe(n);
  });

  it("a PaymentIntent found succeeded at the deadline is recorded as succeeded: a normal end", async () => {
    const { g, past } = await pendingRest(true);
    await sweepPayments(pdeps(past));
    expect(await restOf(g.commandId)).toMatchObject({
      status: "succeeded",
      paymentIntentId: stripe.restIntents()[0].id,
    });
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: null,
      review: null,
    });
    expect((await paymentOf(g.commandId)).cardDeletedAt).not.toBeNull();
    expect(stripe.restIntents()).toHaveLength(1);
  });

  it("a PaymentIntent found not paid is cancelled before the card is deleted", async () => {
    const g = await charging({ later: "processing" });
    await billed(g, 40);
    const rest = (await restOf(g.commandId))!;
    expect(rest).toMatchObject({ status: "pending" });
    expect(rest.paymentIntentId).toMatch(/^pi_/);
    const p = await paymentOf(g.commandId);
    const past = new Date(Date.parse(p.restDeadline!) + 1000);
    await sweepPayments(pdeps(past));
    const done = (await restOf(g.commandId))!;
    expect(done).toMatchObject({
      status: "failed",
      failureCode: "rest_too_late",
    });
    expect(done.canceledAt).not.toBeNull();
    expect(stripe.intent(rest.paymentIntentId!)!.status).toBe("canceled");
    expect((await paymentOf(g.commandId)).cardDeletedAt).not.toBeNull();
  });

  it("N2: if the one lookup gets no answer, the row is still set failed, rest_too_late, and the card is deleted", async () => {
    const { g, p, past } = await pendingRest();
    noAnswer(CHARGE);
    await sweepPayments(pdeps(past));
    expect(await restOf(g.commandId)).toMatchObject({
      status: "failed",
      failureCode: "rest_too_late",
    });
    const after = await paymentOf(g.commandId);
    expect(after).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_too_late",
      review: "rest_not_charged",
    });
    expect(after.cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(p.stripeCustomerId!)).toBe(false);
    // Looked up once: later passes ask nothing.
    const lookups = calls(CHARGE, "GET").length;
    await sweepPayments(pdeps(new Date(past.getTime() + 60_000)));
    expect(calls(CHARGE, "GET")).toHaveLength(lookups);
  });

  it("N2: at the deadline the card is always deleted; a cancel that got no answer is retried afterwards", async () => {
    const g = await charging({ later: "declined" });
    const customer = await customerOf(g.commandId);
    // The cancel never gets an answer before the deadline.
    noAnswer(CANCEL, 100);
    const p = await billed(g, 40);
    await sweepPayments(pdeps());
    let rest = (await restOf(g.commandId))!;
    expect(rest).toMatchObject({ status: "failed", canceledAt: null });
    expect((await paymentOf(g.commandId)).cardDeletedAt).toBeNull();
    expect(stripe.state.customers.has(customer)).toBe(true);

    const past = new Date(Date.parse(p.restDeadline!) + 1000);
    await sweepPayments(pdeps(past));
    rest = (await restOf(g.commandId))!;
    expect(rest.canceledAt).toBeNull();
    expect((await paymentOf(g.commandId)).cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(customer)).toBe(false);

    // Stripe answers again: the cancel lands, after the card is gone.
    stripe.state.failures.length = 0;
    await sweepPayments(pdeps(new Date(past.getTime() + 60_000)));
    rest = (await restOf(g.commandId))!;
    expect(rest.canceledAt).not.toBeNull();
    expect(stripe.intent(rest.paymentIntentId!)!.status).toBe("canceled");
  });

  it("nothing is sent after the deadline, also when the bill arrives late: the hold is captured and the rest is rest_too_late", async () => {
    // A hold that outlasts the 7 days of the agreement.
    stripe.state.holdDays = 9;
    const g = await charging();
    const p0 = await paymentOf(g.commandId);
    const customer = p0.stripeCustomerId!;
    // Past the deadline, with the hold itself still there.
    const past = new Date(Date.parse(p0.restDeadline!) + 1000);
    expect(past.getTime()).toBeLessThan(Date.parse(p0.holdExpiresAt!));
    // The sweep deletes the card of a payment still held at its deadline.
    await sweepPayments(pdeps(past));
    expect(await paymentOf(g.commandId)).toMatchObject({ status: "held" });
    expect((await paymentOf(g.commandId)).cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(customer)).toBe(false);

    const stored = await received(g, 40);
    const p = (await settleCdr(stored, pdeps(past, "payments")))!;
    expect(p).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      shortfallAmount: 1500,
      shortfallReason: "rest_too_late",
      review: "rest_not_charged",
    });
    expect(await restOf(g.commandId)).toBeNull();
    expect(restCalls()).toEqual([]);
  });

  it("no CDR at all, and no session after the start: the card is deleted when the hold is gone", async () => {
    // The hold expires with no CDR.
    const g = await charging();
    const p0 = await paymentOf(g.commandId);
    const gone = new Date(Date.parse(p0.holdExpiresAt!) + 1000);
    await sweepPayments(pdeps(gone));
    expect(await paymentOf(g.commandId)).toMatchObject({ status: "expired" });
    expect((await paymentOf(g.commandId)).cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(p0.stripeCustomerId!)).toBe(false);

    // A start the charger refused: the hold is released, and the card deleted with it.
    const r = await tap();
    const pi = stripe.guestPays(await cardStepIdOf(r.commandId)) as {
      customer: string;
    };
    await webhook("payment_intent.amount_capturable_updated", pi);
    await cpo.sendCommandResult("REJECTED");
    const p = await paymentOf(r.commandId);
    expect(p.status).toBe("released");
    expect(p.cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(pi.customer)).toBe(false);
  });
});

describe("N3: a payment_intent.succeeded for the second charge and the deadline, in both orders", () => {
  /** Stripe made the charge, its answer was lost: pending here, paid there. */
  async function paidUnknown() {
    const g = await charging();
    noAnswer(CHARGE, 2, true);
    const p = await billed(g, 90);
    const [pi] = stripe.restIntents();
    expect(pi).toMatchObject({ status: "succeeded", amount_received: 5000 });
    expect(await restOf(g.commandId)).toMatchObject({
      status: "pending",
      paymentIntentId: null,
    });
    return { g, p, pi, past: new Date(Date.parse(p.restDeadline!) + 1000) };
  }

  it("the deadline first, then the webhook: the money is recorded as received, for a person; never charged twice, never refunded", async () => {
    const { g, p, pi, past } = await paidUnknown();
    // At the deadline the one lookup gets no answer: the row is ended as not paid.
    noAnswer(CHARGE);
    await sweepPayments(pdeps(past));
    expect(await restOf(g.commandId)).toMatchObject({
      status: "failed",
      failureCode: "rest_too_late",
    });
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 6500,
      shortfallReason: "rest_too_late",
      review: "rest_not_charged",
    });
    const writes = () =>
      stripe.state.calls.filter((c) => c.method !== "GET").length;
    const before = writes();

    // Stripe's event arrives after all.
    const late = new Date(past.getTime() + 3_600_000);
    await webhook("payment_intent.succeeded", { ...pi }, late);
    expect(await restOf(g.commandId)).toMatchObject({
      status: "succeeded",
      amount: 5000,
      paymentIntentId: pi.id,
      failureCode: null,
    });
    const after = await paymentOf(g.commandId);
    // The shortfall the failure left is taken back; what is above the limit stays.
    expect(after).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: "rest_late_success",
      reviewedAt: null,
    });
    // Never charged twice, never refunded automatically: no Stripe write at all.
    expect(writes()).toBe(before);
    expect(stripe.restIntents()).toHaveLength(1);
    expect(stripe.state.refunds.size).toBe(0);
    expect(p.id).toBe(after.id);

    // Delivered again, and a later sweep: nothing more.
    await webhook("payment_intent.succeeded", { ...pi }, late);
    await sweepPayments(pdeps(new Date(late.getTime() + 60_000)));
    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    expect((await paymentOf(g.commandId)).review).toBe("rest_late_success");
    expect(writes()).toBe(before);
    // The guest is not told a payment is being checked.
    const charge = (await guests.getChargeById(g.commandId))!;
    expect((await guestReceipt(charge, gdeps()))!.view).toMatchObject({
      underReview: false,
      totalCharged: 7500,
    });
  });

  it("the webhook first, then the deadline: recorded as paid once, a normal end with no review", async () => {
    const { g, pi, past } = await paidUnknown();
    await webhook("payment_intent.succeeded", { ...pi });
    expect(await restOf(g.commandId)).toMatchObject({
      status: "succeeded",
      paymentIntentId: pi.id,
    });
    let p = await paymentOf(g.commandId);
    expect(p).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: null,
    });
    expect(p.cardDeletedAt).not.toBeNull();
    const n = stripe.state.calls.length;
    await sweepPayments(pdeps(past));
    p = await paymentOf(g.commandId);
    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    expect(p).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: null,
    });
    // Settled: the deadline's pass asks Stripe nothing and charges nothing.
    expect(stripe.state.calls.length).toBe(n);
    expect(stripe.restIntents()).toHaveLength(1);
    expect(stripe.state.refunds.size).toBe(0);
  });

  it("a payment_intent.payment_failed backs up a call whose answer was lost", async () => {
    const g = await charging({ later: "declined" });
    noAnswer(CHARGE, 2, true);
    await billed(g, 40);
    expect(await restOf(g.commandId)).toMatchObject({ status: "pending" });
    const [pi] = stripe.restIntents();
    await webhook("payment_intent.payment_failed", { ...pi });
    expect(await restOf(g.commandId)).toMatchObject({
      status: "failed",
      failureCode: "generic_decline",
      paymentIntentId: pi.id,
    });
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
    });
    expect(await blockedCard()).toBe(true);
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
  });

  it("an event that says nothing of the end (created, processing, requires_action) is never read as a refusal", async () => {
    const g = await charging();
    noAnswer(CHARGE, 2, true);
    await billed(g, 40);
    const [pi] = stripe.restIntents();
    expect(pi.status).toBe("succeeded");
    // As Stripe may show it before the confirm had its answer.
    for (const [type, status] of [
      ["payment_intent.created", "requires_payment_method"],
      ["payment_intent.created", "requires_confirmation"],
      ["payment_intent.processing", "processing"],
      ["payment_intent.requires_action", "requires_action"],
      // A snapshot that contradicts its own event is not acted on either.
      ["payment_intent.succeeded", "requires_payment_method"],
      ["payment_intent.payment_failed", "succeeded"],
    ])
      await webhook(type, { ...pi, status, amount_received: 0 });
    expect(await restOf(g.commandId)).toMatchObject({
      status: "pending",
      failureCode: null,
    });
    const p = await paymentOf(g.commandId);
    expect(p).toMatchObject({
      status: "captured",
      shortfallAmount: null,
      shortfallReason: null,
      review: null,
      cardDeletedAt: null,
    });
    expect(await blockedCard()).toBe(false);
    // Nothing was cancelled, and the hold's payment was not touched.
    expect(stripe.intent(pi.id)!.status).toBe("succeeded");
    expect(stripe.restIntents()).toHaveLength(1);
    // The event that does say it ends it, once.
    await webhook("payment_intent.succeeded", { ...pi });
    expect(await restOf(g.commandId)).toMatchObject({
      status: "succeeded",
      paymentIntentId: pi.id,
    });
    expect((await paymentOf(g.commandId)).cardDeletedAt).not.toBeNull();
  });

  it("a late success whose payment write is lost: the row says paid, and the event delivered again takes the shortfall back, once", async () => {
    const { g, pi, past } = await paidUnknown();
    noAnswer(CHARGE);
    await sweepPayments(pdeps(past));
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 6500,
      shortfallReason: "rest_too_late",
      review: "rest_not_charged",
    });
    const writes = () =>
      stripe.state.calls.filter((c) => c.method !== "GET").length;
    const before = writes();
    const lost = loseWrite((patch) => patch.review === "rest_late_success");
    vi.spyOn(console, "error").mockImplementation(() => {});

    // The row is written, the payment's write fails: the event is not acknowledged.
    const late = new Date(past.getTime() + 3_600_000);
    await expect(
      webhook("payment_intent.succeeded", { ...pi }, late),
    ).rejects.toThrow("the database did not answer");
    expect(lost()).toBe(1);
    expect(await restOf(g.commandId)).toMatchObject({
      status: "succeeded",
      paymentIntentId: pi.id,
    });
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 6500,
      shortfallReason: "rest_too_late",
      review: "rest_not_charged",
    });
    expect(audited("payment.rest_late_success")).toEqual([]);

    // Stripe delivers it again: the row is paid already, and the payment is put right.
    await webhook("payment_intent.succeeded", { ...pi }, late);
    expect(await paymentOf(g.commandId)).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: "rest_late_success",
      reviewedAt: null,
    });
    expect(audited("payment.rest_late_success")).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          source: "repair",
          earlier_shortfall_reason: "rest_too_late",
          amount: 5000,
        }),
      }),
    ]);

    // Again, and again by hand: nothing more, and no Stripe write at any point.
    await webhook("payment_intent.succeeded", { ...pi }, late);
    await finishRest(await paymentOf(g.commandId), pdeps(late));
    expect(audited("payment.rest_late_success")).toHaveLength(1);
    expect((await paymentOf(g.commandId)).shortfallAmount).toBe(1500);
    expect(writes()).toBe(before);
    expect(stripe.restIntents()).toHaveLength(1);
    expect(stripe.state.refunds.size).toBe(0);
  });

  it("a late success leaves an open dispute review as it is: the shortfall is taken back, the dispute stays the thing to look at", async () => {
    const { g, p, pi, past } = await paidUnknown();
    noAnswer(CHARGE);
    await sweepPayments(pdeps(past));
    await webhook("charge.dispute.created", {
      object: "dispute",
      id: "dp_late0001",
      payment_intent: p.paymentIntentId,
      status: "needs_response",
    });
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 6500,
      shortfallReason: "rest_too_late",
      review: "dispute",
      reviewedAt: null,
    });

    const late = new Date(past.getTime() + 3_600_000);
    await webhook("payment_intent.succeeded", { ...pi }, late);
    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    const after = await paymentOf(g.commandId);
    expect(after).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: "dispute",
      reviewedAt: null,
    });
    expect(after.holdDisputedAt).not.toBeNull();
    // The late success is still on record for the person who looks at the dispute.
    expect(audited("payment.rest_late_success")).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          source: "webhook",
          earlier_review: "dispute",
        }),
      }),
    ]);
  });

  it("a dispute review that a person has closed does not hold a late success back", async () => {
    const { g, p, pi, past } = await paidUnknown();
    noAnswer(CHARGE);
    await sweepPayments(pdeps(past));
    await webhook("charge.dispute.created", {
      object: "dispute",
      id: "dp_late0002",
      payment_intent: p.paymentIntentId,
      status: "needs_response",
    });
    const reviewed = new Date(past.getTime() + 60_000).toISOString();
    await payments.transition(
      p.id,
      ["captured"],
      { reviewedAt: reviewed },
      reviewed,
    );
    await webhook(
      "payment_intent.succeeded",
      { ...pi },
      new Date(past.getTime() + 3_600_000),
    );
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallReason: "above_limit",
      review: "rest_late_success",
      reviewedAt: null,
    });
  });

  it("a PaymentIntent marked as this payment's second charge but for another amount is left alone, pending or failed", async () => {
    const { g, pi, past } = await paidUnknown();
    const wrong = { ...pi, amount: 4999, amount_received: 4999 };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const ignored = () =>
      errors.mock.calls.filter((c) =>
        String(c[0]).includes(
          "a PaymentIntent that is not its own was ignored",
        ),
      ).length;

    // Pending: the event is not taken as the result. (Stripe does not answer the
    // request the pass then sends again, so the row shows only what the event did.)
    noAnswer(CHARGE);
    await webhook("payment_intent.succeeded", wrong);
    expect(ignored()).toBe(1);
    expect(await restOf(g.commandId)).toMatchObject({
      status: "pending",
      amount: 5000,
      paymentIntentId: null,
    });
    expect((await paymentOf(g.commandId)).shortfallReason).toBe("above_limit");

    // Failed at the deadline: the same event is not a late success either.
    noAnswer(CHARGE);
    await sweepPayments(pdeps(past));
    expect(await restOf(g.commandId)).toMatchObject({ status: "failed" });
    const late = new Date(past.getTime() + 3_600_000);
    await webhook("payment_intent.succeeded", wrong, late);
    expect(ignored()).toBe(2);
    expect(await restOf(g.commandId)).toMatchObject({
      status: "failed",
      failureCode: "rest_too_late",
      paymentIntentId: null,
    });
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 6500,
      shortfallReason: "rest_too_late",
      review: "rest_not_charged",
    });
    expect(audited("payment.rest_late_success")).toEqual([]);

    // The guard is what held it: the PaymentIntent for the reserved amount is taken.
    await webhook("payment_intent.succeeded", { ...pi }, late);
    expect(await restOf(g.commandId)).toMatchObject({
      status: "succeeded",
      amount: 5000,
      paymentIntentId: pi.id,
    });
    expect(ignored()).toBe(2);
  });
});

describe("the payment's write after the row's is lost (the two are separate writes)", () => {
  it("a refusal whose payment write is lost: the next sweep writes the shortfall and the review, blocks the card, and finishes; once", async () => {
    const g = await charging({ later: "declined" });
    const customer = await customerOf(g.commandId);
    const lost = loseWrite((patch) => patch.shortfallReason === "rest_refused");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p0 = await billed(g, 40);
    expect(lost()).toBe(1);
    // The row says the bank declined; the payment says nothing of it yet.
    expect(await restOf(g.commandId)).toMatchObject({
      status: "failed",
      failureCode: "generic_decline",
      canceledAt: null,
    });
    expect(p0).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      shortfallAmount: null,
      shortfallReason: null,
      review: null,
      cardDeletedAt: null,
    });
    expect(await blockedCard()).toBe(false);
    expect(audited("payment.rest_failed")).toEqual([]);
    expect(outbox.sent.filter((m) => /receipt/i.test(m.subject))).toEqual([]);

    await sweepPayments(pdeps());
    const p = await paymentOf(g.commandId);
    expect(p).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      shortfallAmount: 1500,
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
      reviewedAt: null,
    });
    expect(guests.blocks).toEqual([
      expect.objectContaining({ reason: "rest_refused", paymentId: p.id }),
    ]);
    expect(audited("payment.rest_failed")).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          source: "repair",
          failure_code: "generic_decline",
          shortfall_reason: "rest_refused",
          amount: 1500,
        }),
      }),
    ]);
    // And the rest of the pass: the cancel, the card, the receipt.
    expect((await restOf(g.commandId))!.canceledAt).not.toBeNull();
    expect(p.cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(customer)).toBe(false);
    const [mail] = outbox.sent.filter((m) => /receipt/i.test(m.subject));
    expect(mail.text).toContain("The rest was not charged.");
    // Charged nothing more: the one request the bank declined.
    expect(restCalls()).toHaveLength(1);

    // Later passes change nothing.
    const n = stripe.state.calls.length;
    await sweepPayments(pdeps());
    await finishRest(p, pdeps());
    expect(audited("payment.rest_failed")).toHaveLength(1);
    expect(guests.blocks).toHaveLength(1);
    expect(stripe.state.calls.length).toBe(n);
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
    });
  });

  it("a failure at the deadline whose payment write is lost is written by the next sweep, with no block", async () => {
    const g = await charging();
    noAnswer(CHARGE);
    const p0 = await billed(g, 40);
    const past = new Date(Date.parse(p0.restDeadline!) + 1000);
    const lost = loseWrite(
      (patch) => patch.shortfallReason === "rest_too_late",
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    await sweepPayments(pdeps(past));
    expect(lost()).toBe(1);
    expect(await restOf(g.commandId)).toMatchObject({
      status: "failed",
      failureCode: "rest_too_late",
    });
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallReason: null,
      review: null,
      cardDeletedAt: null,
    });

    await sweepPayments(pdeps(new Date(past.getTime() + 60_000)));
    const p = await paymentOf(g.commandId);
    expect(p).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_too_late",
      review: "rest_not_charged",
    });
    expect(p.cardDeletedAt).not.toBeNull();
    expect(guests.blocks).toEqual([]);
    expect(stripe.restIntents()).toEqual([]);
  });

  it("a repair leaves an open dispute review as it is", async () => {
    const g = await charging({ later: "declined" });
    const lost = loseWrite((patch) => patch.shortfallReason === "rest_refused");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p0 = await billed(g, 40);
    expect(lost()).toBe(1);
    await webhook("charge.dispute.created", {
      object: "dispute",
      id: "dp_repair001",
      payment_intent: p0.paymentIntentId,
      status: "needs_response",
    });
    // The dispute's own pass repaired it, and the dispute stays the review.
    const p = await paymentOf(g.commandId);
    expect(p).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_refused",
      review: "dispute",
      reviewedAt: null,
    });
  });

  it("a second charge that was paid in the ordinary way is left alone: no payment write at all", async () => {
    const paid = await charging();
    const q0 = await billed(paid, 90);
    expect(await restOf(paid.commandId)).toMatchObject({ status: "succeeded" });
    const writes = vi.spyOn(payments, "transition");
    const q = await finishRest(q0, pdeps());
    expect(q).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: null,
    });
    await sweepPayments(pdeps());
    expect(writes).not.toHaveBeenCalled();
    expect(audited("payment.rest_late_success")).toEqual([]);
    expect(audited("payment.rest_failed")).toEqual([]);
  });

  it("what a failed row leaves on its payment is read from its stored code alone", () => {
    const late = { shortfallReason: "rest_too_late", review: true };
    expect(failureOf("rest_too_late")).toEqual({ ...late, block: false });
    expect(failureOf("no_card")).toEqual({ ...late, block: false });
    expect(failureOf("canceled")).toEqual({ ...late, block: false });
    // No code: not charged in time, and nobody is blocked for an unknown reason.
    expect(failureOf(null)).toEqual({ ...late, block: false });
    expect(failureOf("dispute")).toEqual({
      shortfallReason: "rest_skipped_dispute",
      review: false,
      block: false,
    });
    expect(failureOf("amount_too_small")).toEqual({
      shortfallReason: "rest_below_minimum",
      review: false,
      block: false,
    });
    expect(failureOf("authentication_required")).toEqual({
      shortfallReason: "rest_needs_customer",
      review: true,
      block: false,
    });
    // Anything else is the bank's own decline code.
    for (const code of [
      "generic_decline",
      "insufficient_funds",
      "card_declined",
    ])
      expect(failureOf(code)).toEqual({
        shortfallReason: "rest_refused",
        review: true,
        block: true,
      });
  });

  it("a reserved charge that finds no saved card ends as no_card on its row, with the deadline's shortfall rest_too_late", async () => {
    const g = await charging();
    noAnswer(CHARGE);
    const p0 = await billed(g, 40);
    expect(await restOf(g.commandId)).toMatchObject({ status: "pending" });
    // The card's ID is gone from the payment (it cannot happen by this code's own
    // writes; the pass must still end the charge and never send it).
    payments.payments.get(p0.id)!.paymentMethodId = null;
    const sent = restCalls().length;
    const p = await finishRest(p0, pdeps());
    expect(await restOf(g.commandId)).toMatchObject({
      status: "failed",
      failureCode: "no_card",
    });
    expect(p).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_too_late",
      review: "rest_not_charged",
    });
    expect(restCalls()).toHaveLength(sent);
    expect(guests.blocks).toEqual([]);
  });
});

describe("two callers at once on one second charge (the compare-and-set guards)", () => {
  /** One caller's deps: its own gates around the one payment store. */
  const caller = (at?: Date) => {
    const gate = gated(payments);
    return { gate, deps: { ...pdeps(at), payments: gate.store } };
  };
  const failureWrite = (reason: string) =>
    transitionOf<PaymentPatch>((patch) => patch.shortfallReason === reason);
  const lateWrite = transitionOf<PaymentPatch>(
    (patch) => patch.review === "rest_late_success",
  );

  /** The bank declined, and the payment's write of that was lost. */
  async function refusedUnwritten() {
    const g = await charging({ later: "declined" });
    const lost = loseWrite((patch) => patch.shortfallReason === "rest_refused");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p0 = await billed(g, 40);
    expect(lost()).toBe(1);
    expect(await restOf(g.commandId)).toMatchObject({ status: "failed" });
    expect(p0).toMatchObject({ shortfallReason: null, review: null });
    return { g, p0 };
  }

  /** Stripe made the charge, its answer was lost: pending here, paid there. */
  async function paidUnknown() {
    const g = await charging();
    noAnswer(CHARGE, 2, true);
    const p = await billed(g, 90);
    const [pi] = stripe.restIntents();
    expect(pi).toMatchObject({ status: "succeeded", amount_received: 5000 });
    return { g, p, pi, past: new Date(Date.parse(p.restDeadline!) + 1000) };
  }

  it("writeFailure: two passes that both read the payment before either writes; one writes, audits and blocks", async () => {
    const { g, p0 } = await refusedUnwritten();
    const blocking = vi.spyOn(guests, "block");
    const a = caller();
    const b = caller();
    const stopA = a.gate.stopBefore(failureWrite("rest_refused"));
    const stopB = b.gate.stopBefore(failureWrite("rest_refused"));
    const both = Promise.all([finishRest(p0, a.deps), finishRest(p0, b.deps)]);
    // Both have read the payment as it was, and are about to write the same thing.
    await Promise.all([stopA.reached, stopB.reached]);
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallReason: null,
    });
    stopA.release();
    stopB.release();
    await both;

    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
    });
    expect(audited("payment.rest_failed")).toHaveLength(1);
    expect(blocking).toHaveBeenCalledTimes(1);
    expect(guests.blocks).toHaveLength(1);
    expect(audited("guest.card_blocked")).toHaveLength(1);
    // And the rest of the two passes, once each: the cancel, the card, the receipt.
    expect(audited("payment.rest_cancelled")).toHaveLength(1);
    expect(audited("payment.card_deleted")).toHaveLength(1);
    expect(outbox.sent.filter((m) => /receipt/i.test(m.subject))).toHaveLength(
      1,
    );
    expect(restCalls()).toHaveLength(1);
  });

  it("writeFailure: the caller that ended the row stops before the payment's write, a whole pass runs, and it then writes nothing (the OPEN guard)", async () => {
    const g = await charging({ later: "declined" });
    noAnswer(CHARGE);
    const p0 = await billed(g, 40);
    expect(await restOf(g.commandId)).toMatchObject({ status: "pending" });
    const blocking = vi.spyOn(guests, "block");
    // A sends the charge, the bank declines, A sets the row failed, and stops there.
    const a = caller();
    const stop = a.gate.stopAfter(
      (method, args) =>
        method === "updateRest" &&
        (args[2] as { status?: string }).status === "failed",
    );
    const first = finishRest(p0, a.deps);
    await stop.reached;
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallReason: null,
    });
    // B is a whole pass: it finds the row failed and the payment's write missing.
    const p = await finishRest(p0, pdeps());
    expect(p).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
    });
    expect(audited("payment.rest_failed")).toHaveLength(1);
    expect(blocking).toHaveBeenCalledTimes(1);
    // A person closes the review before A goes on: A must not open it again.
    const reviewed = new Date().toISOString();
    await payments.transition(
      p.id,
      ["captured"],
      { reviewedAt: reviewed },
      reviewed,
    );
    stop.release();
    await first;

    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
      reviewedAt: reviewed,
    });
    expect(audited("payment.rest_failed")).toHaveLength(1);
    expect(blocking).toHaveBeenCalledTimes(1);
    expect(guests.blocks).toHaveLength(1);
    // One second charge on Stripe: the one the bank declined.
    expect(stripe.restIntents()).toHaveLength(1);
  });

  it("writeLateSuccess: two passes that both read the unpaid shortfall before either takes it back; one writes and audits", async () => {
    const { g, pi, past } = await paidUnknown();
    noAnswer(CHARGE);
    await sweepPayments(pdeps(past));
    const lost = loseWrite((patch) => patch.review === "rest_late_success");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const late = new Date(past.getTime() + 3_600_000);
    await expect(
      webhook("payment_intent.succeeded", { ...pi }, late),
    ).rejects.toThrow("the database did not answer");
    expect(lost()).toBe(1);
    // The row says paid; the payment still has the shortfall of a charge that was not.
    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    const p0 = await paymentOf(g.commandId);
    expect(p0).toMatchObject({ shortfallReason: "rest_too_late" });

    const a = caller(late);
    const b = caller(late);
    const stopA = a.gate.stopBefore(lateWrite);
    const stopB = b.gate.stopBefore(lateWrite);
    const both = Promise.all([finishRest(p0, a.deps), finishRest(p0, b.deps)]);
    await Promise.all([stopA.reached, stopB.reached]);
    stopA.release();
    stopB.release();
    await both;

    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: "rest_late_success",
      reviewedAt: null,
    });
    expect(audited("payment.rest_late_success")).toHaveLength(1);
    expect(guests.blocks).toEqual([]);
    expect(stripe.restIntents()).toHaveLength(1);
    expect(stripe.state.refunds.size).toBe(0);
  });

  /** A row failed at the deadline whose payment write was lost, paid on Stripe. */
  async function tooLateUnwritten() {
    const { g, pi, past } = await paidUnknown();
    noAnswer(CHARGE);
    const lost = loseWrite(
      (patch) => patch.shortfallReason === "rest_too_late",
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    await sweepPayments(pdeps(past));
    expect(lost()).toBe(1);
    expect(await restOf(g.commandId)).toMatchObject({
      status: "failed",
      failureCode: "rest_too_late",
    });
    const p0 = await paymentOf(g.commandId);
    expect(p0).toMatchObject({ shortfallReason: "above_limit", review: null });
    return { g, pi, p0, late: new Date(past.getTime() + 3_600_000) };
  }

  it("writeFailure reads the row again: a late success that lands after the payment was read leaves no failure to write", async () => {
    const { g, pi, p0, late } = await tooLateUnwritten();
    // The repair's pass stops inside writeFailure, between its read of the payment and
    // its read of the row: the third read of the row in a pass over a failed charge.
    const a = caller(late);
    let rowReads = 0;
    const stop = a.gate.stopBefore(
      (method) => method === "getRest" && ++rowReads === 3,
    );
    const pass = finishRest(p0, a.deps);
    await stop.reached;
    await webhook("payment_intent.succeeded", { ...pi }, late);
    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    stop.release();
    await pass;

    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: "rest_late_success",
      reviewedAt: null,
    });
    // The failure was never written to the payment, so there is none in the log.
    expect(audited("payment.rest_failed")).toEqual([]);
    expect(audited("payment.rest_late_success")).toHaveLength(1);
    expect(guests.blocks).toEqual([]);
  });

  it("writeFailure reads the row once more after its write: a late success that lands just before the write is put right in the same pass", async () => {
    const { g, pi, p0, late } = await tooLateUnwritten();
    const a = caller(late);
    const stop = a.gate.stopBefore(failureWrite("rest_too_late"));
    const pass = finishRest(p0, a.deps);
    await stop.reached;
    // The row and the payment were both read as not paid. Now the money arrives.
    await webhook("payment_intent.succeeded", { ...pi }, late);
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallReason: "above_limit",
      review: "rest_late_success",
    });
    stop.release();
    const after = await pass;

    // Not left as paid with the shortfall of a charge that was not, for a later pass.
    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    expect(after).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: "rest_late_success",
      reviewedAt: null,
    });
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: "rest_late_success",
    });
    expect(guests.blocks).toEqual([]);
    expect(stripe.restIntents()).toHaveLength(1);
    expect(stripe.state.refunds.size).toBe(0);
  });

  it("SQD-202: a late success that lands between writeFailure's two reads of the row is in the audit log once, though the payment is written for it twice", async () => {
    const { g, pi, p0, late } = await tooLateUnwritten();
    const a = caller(late);
    // The row was read as failed; the pass stops before it writes the failure.
    const stop = a.gate.stopBefore(failureWrite("rest_too_late"));
    const pass = finishRest(p0, a.deps);
    await stop.reached;
    // The money arrives, and is recorded whole: the row, the payment, the entry.
    await webhook("payment_intent.succeeded", { ...pi }, late);
    expect(audited("payment.rest_late_success")).toHaveLength(1);
    const lateWrites = vi.spyOn(payments, "transition");
    lateWrites.mockClear();
    stop.release();
    await pass;

    // The pass wrote its failure over that, read the row again, and took it back.
    expect(audited("payment.rest_failed")).toHaveLength(1);
    expect(
      lateWrites.mock.calls.filter(
        ([, , patch]) => patch.review === "rest_late_success",
      ),
    ).toHaveLength(1);
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "above_limit",
      review: "rest_late_success",
      reviewedAt: null,
    });
    // One entry for the one late success.
    expect(audited("payment.rest_late_success")).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({ source: "webhook" }),
      }),
    ]);
    // A later pass adds none.
    await finishRest(await paymentOf(g.commandId), pdeps(late));
    expect(audited("payment.rest_late_success")).toHaveLength(1);
  });
});

describe("the card block of a refused second charge is a write of its own", () => {
  const SUBJECT = () => fingerprintHash("fpSampleCard0001");

  /** Stripe's word that the second charge the bank had declined was paid after all. */
  const paidAfterAll = () => {
    const [pi] = stripe.restIntents();
    return webhook("payment_intent.succeeded", {
      ...pi,
      status: "succeeded",
      amount_received: pi.amount,
    });
  };
  const unblocked = () =>
    audited("guest.unblocked").filter(
      (e) => e.details?.reason === "rest_late_success",
    );

  it("SQD-202: a late success that lands after the last read of the row, just before the block: the block is made and lifted by the same pass", async () => {
    const g = await charging({ later: "declined" });
    const lost = loseWrite((patch) => patch.shortfallReason === "rest_refused");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p0 = await billed(g, 40);
    expect(lost()).toBe(1);
    expect(await restOf(g.commandId)).toMatchObject({ status: "failed" });
    // The pass that writes the failure has read the row for the last time before its
    // block, and stops before the block reaches the store.
    const gate = gated(guests);
    const stop = gate.stopBefore((method) => method === "block");
    const pass = finishRest(p0, { ...pdeps(), guests: gate.store });
    await stop.reached;
    expect(await blockedCard()).toBe(false);
    // The money arrives, and is recorded whole. No block is there for it to lift.
    await paidAfterAll();
    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    expect(await blockedCard()).toBe(false);
    stop.release();
    await pass;

    // Blocked for a moment, and not left blocked: the shortfall was paid.
    expect(guests.blocks).toEqual([
      expect.objectContaining({
        kind: "card",
        subject: SUBJECT(),
        reason: "rest_refused",
        paymentId: p0.id,
        liftedBy: "cron",
      }),
    ]);
    expect(await blockedCard()).toBe(false);
    expect(unblocked()).toHaveLength(1);
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
    });
  });

  it("SQD-202: a late success that lands before the block is asked for: nobody is blocked", async () => {
    const g = await charging({ later: "declined" });
    // The block is lost twice (as below), so a later pass has it to make.
    const { spy } = loseBlocks(2);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = await billed(g, 40);
    expect(p).toMatchObject({ shortfallReason: "rest_refused" });
    expect(await blockedCard()).toBe(false);
    spy.mockClear();
    // That pass has read the row as failed and the log as without a block, and stops.
    const gate = gated(peers);
    const stop = gate.stopAfter(
      (method, args) =>
        method === "listAudit" && args[2] === "guest.card_blocked",
    );
    const pass = finishRest(p, { ...pdeps(), peers: gate.store });
    await stop.reached;
    await paidAfterAll();
    stop.release();
    await pass;

    expect(spy).not.toHaveBeenCalled();
    expect(guests.blocks).toEqual([]);
    expect(audited("guest.card_blocked")).toEqual([]);
  });

  it("SQD-202: a late success after the card was blocked lifts that block, and no other block", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    expect(p).toMatchObject({ shortfallReason: "rest_refused" });
    expect(await blockedCard()).toBe(true);
    // Another card, blocked by an admin with this payment named: not this code's.
    await guests.block({
      kind: "card",
      subject: "fpAnotherCard",
      reason: "admin",
      paymentId: p.id,
      actor: "admin:test",
    });
    await paidAfterAll();

    expect(await blockedCard()).toBe(false);
    expect(guests.blocks.filter((b) => b.liftedAt === null)).toEqual([
      expect.objectContaining({ subject: "fpAnotherCard", reason: "admin" }),
    ]);
    expect(unblocked()).toHaveLength(1);
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
    });
    // A later pass lifts nothing more and blocks nobody again.
    await finishRest(await paymentOf(g.commandId), pdeps());
    expect(await blockedCard()).toBe(false);
    expect(unblocked()).toHaveLength(1);
    expect(audited("guest.card_blocked")).toHaveLength(1);
  });

  it("SQD-202: a late success does not lift the block of a payment that was disputed while it was in force", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    expect(await blockedCard()).toBe(true);
    // The hold is disputed: the card is blocked already, so no block of its own.
    await webhook("charge.dispute.created", {
      object: "dispute",
      id: "dp_hold",
      payment_intent: p.paymentIntentId,
      status: "needs_response",
    });
    expect(guests.blocks).toHaveLength(1);
    await paidAfterAll();

    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    expect(await blockedCard()).toBe(true);
    expect(unblocked()).toEqual([]);
    // Nor after the dispute has ended: the block is for an admin to judge.
    await webhook("charge.dispute.closed", {
      object: "dispute",
      id: "dp_hold",
      payment_intent: p.paymentIntentId,
      status: "won",
    });
    await finishRest(await paymentOf(g.commandId), pdeps());
    expect(await blockedCard()).toBe(true);
    expect(unblocked()).toEqual([]);
  });

  const kept = () => audited("guest.block_kept");

  /**
   * Another payment made with the same card, captured at its hold: a charge with the
   * card's fingerprint hash, and its payment. Written to the stores as they would be
   * left, since the blocked card can make no new start.
   */
  async function otherOnCard(
    mode: "charge_rest" | "stop_at_hold" = "charge_rest",
    patch: PaymentPatch = {},
  ) {
    const now = new Date().toISOString();
    const guest = await newGuest();
    const commandId = crypto.randomUUID();
    await guests.insertCharge(
      {
        commandId,
        guestId: guest.id,
        tokenId: crypto.randomUUID(),
        tokenType: "AD_HOC_USER",
        tokenPushRequired: false,
        tokenPushRoute: null,
      },
      now,
    );
    await guests.updateCharge(commandId, { fingerprintHash: SUBJECT() }, now);
    const q = (await payments.insert(
      {
        commandId,
        driverRef: `guest:${guest.id}`,
        currency: "EUR",
        holdAmount: 2500,
        paymentMethodId: null,
        settlementMode: mode,
        limitAmount: mode === "charge_rest" ? 7500 : null,
      },
      now,
    ))!;
    return (await payments.transition(
      q.id,
      ["pending"],
      {
        status: "captured",
        authorizedAmount: 2500,
        capturedAmount: 2500,
        paymentIntentId: `pi_OtherHold${++seq}`,
        cdrCurrency: "EUR",
        cdrAmount: 4000,
        ...patch,
      },
      now,
    ))!;
  }

  /** One more charge made with the same card, with no payment. */
  async function chargeOnCard() {
    const now = new Date().toISOString();
    const commandId = crypto.randomUUID();
    await guests.insertCharge(
      {
        commandId,
        guestId: (await newGuest()).id,
        tokenId: crypto.randomUUID(),
        tokenType: "AD_HOC_USER",
        tokenPushRequired: false,
        tokenPushRoute: null,
      },
      now,
    );
    await guests.updateCharge(commandId, { fingerprintHash: SUBJECT() }, now);
  }

  /**
   * Dates a payment's audit entries an hour ago: older than a block made now. They
   * keep their order, a millisecond apart.
   */
  const anHourAgo = (paymentId: string) => {
    const start = Date.now() - 3_600_000;
    let n = 0;
    for (const e of peers.auditLog)
      if (e.subjectId === paymentId) e.at = new Date(start + n++).toISOString();
  };

  /** An admin lifts the card's block in force, as the admin page does. */
  const adminLifts = async () => {
    const b = guests.blocks.find((x) => x.liftedAt === null)!;
    expect(await liftGuestBlock(b.id, gdeps(), "admin:test")).toMatchObject({
      ok: true,
    });
  };

  const restored = () => audited("guest.block_restored");

  /** Stripe's word that the refused second charge was paid, to a caller with `deps`. */
  const paidAfterAllWith = (deps: ReturnType<typeof pdeps>) => {
    const [pi] = stripe.restIntents();
    return handleEvent(
      {
        id: `evt_${++evt}rest`,
        type: "payment_intent.succeeded",
        data: {
          object: {
            ...pi,
            status: "succeeded",
            amount_received: pi.amount,
          } as unknown as Record<string, unknown>,
        },
      },
      deps,
    );
  };

  it("SQD-208: a dispute of another payment of the card that lands between the look and the lift: the block is put back, in that payment's name", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    expect(await blockedCard()).toBe(true);
    const q = await otherOnCard();
    // The pass that records the late success has looked (nothing asks for the block)
    // and stops before its lift reaches the store.
    const gate = gated(guests);
    const stop = gate.stopBefore((method) => method === "liftBlock");
    const pass = paidAfterAllWith({
      ...pdeps(undefined, "webhook"),
      guests: gate.store,
    });
    await stop.reached;
    // The other payment is disputed: the card is blocked, so it adds no block.
    await webhook("charge.dispute.created", {
      object: "dispute",
      id: "dp_between",
      payment_intent: q.paymentIntentId,
      status: "needs_response",
    });
    expect(guests.blocks).toHaveLength(1);
    expect(guests.blocks[0]).toMatchObject({ paymentId: p.id, liftedAt: null });
    stop.release();
    await pass;

    // Lifted, and put back as the block the dispute would have made.
    expect(await blockedCard()).toBe(true);
    expect(guests.blocks).toEqual([
      expect.objectContaining({
        paymentId: p.id,
        reason: "rest_refused",
        liftedAt: expect.any(String),
      }),
      expect.objectContaining({
        kind: "card",
        subject: SUBJECT(),
        paymentId: q.id,
        reason: "dispute",
        liftedAt: null,
      }),
    ]);
    expect(unblocked()).toHaveLength(1);
    expect(restored()).toEqual([
      expect.objectContaining({
        subjectId: q.id,
        details: expect.objectContaining({
          block_id: guests.blocks[1].id,
          reason: "dispute",
          lifted_block_id: guests.blocks[0].id,
          lifted_for_payment_id: p.id,
          in_force_since: guests.blocks[0].createdAt,
          why: "other_dispute",
          other_payment_id: q.id,
        }),
      }),
    ]);
    // The money is as it was recorded, and a later pass changes nothing.
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
    });
    await finishRest(await paymentOf(g.commandId), pdeps());
    expect(guests.blocks).toHaveLength(2);
    expect(await blockedCard()).toBe(true);
    expect(restored()).toHaveLength(1);
  });

  /** The second charge of another payment of the card, declined by the bank. */
  async function refusedOnCard(q: Payment) {
    const { rest } = await payments.reserveRest(
      { paymentId: q.id, amount: 1500, currency: "EUR" },
      new Date().toISOString(),
    );
    await payments.updateRest(
      rest.id,
      ["pending"],
      { status: "failed", failureCode: "generic_decline" },
      new Date().toISOString(),
    );
    expect(await finishRest(q, pdeps())).toMatchObject({
      shortfallReason: "rest_refused",
    });
    return rest;
  }

  it("SQD-208: a block put back for another payment's refusal counts as in force since the block it replaced", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    const others = [await otherOnCard(), await otherOnCard()];
    const first = guests.blocks[0];
    // The pass that records the late success of `p` has looked, and stops before its
    // lift. Two other payments of the card are refused meanwhile: the card is blocked,
    // so neither adds a block of its own.
    const gate = gated(guests);
    const stop = gate.stopBefore((method) => method === "liftBlock");
    const pass = paidAfterAllWith({
      ...pdeps(undefined, "webhook"),
      guests: gate.store,
    });
    await stop.reached;
    const rests = [
      await refusedOnCard(others[0]),
      await refusedOnCard(others[1]),
    ];
    expect(guests.blocks).toHaveLength(1);
    stop.release();
    await pass;

    // Put back by `restoreBlock`, in the name of the one the look found first.
    expect(guests.blocks).toHaveLength(2);
    const second = guests.blocks[1];
    const mine = others.findIndex((o) => o.id === second.paymentId);
    expect(mine).not.toBe(-1);
    const q = others[mine];
    const r = others[1 - mine];
    expect(second).toMatchObject({ reason: "rest_refused", liftedAt: null });
    expect(restored()).toEqual([
      expect.objectContaining({
        subjectId: q.id,
        details: expect.objectContaining({
          block_id: second.id,
          reason: "rest_refused",
          lifted_block_id: first.id,
          lifted_for_payment_id: p.id,
          in_force_since: first.createdAt,
          why: "other_refusal",
        }),
      }),
    ]);
    // The new block is made later than the refusal of `r`, by more than the margin.
    second.createdAt = new Date(Date.now() + 3_600_000).toISOString();

    // `q` is paid as well: the refusal of `r` came under the first block (the log has
    // it as blocked already then), and keeps the one that replaced it.
    await payments.updateRest(
      rests[mine].id,
      ["failed"],
      { status: "succeeded" },
      new Date().toISOString(),
    );
    await finishRest((await payments.get(q.id))!, pdeps());
    expect(await blockedCard()).toBe(true);
    expect(kept()).toEqual([
      expect.objectContaining({
        subjectId: q.id,
        details: expect.objectContaining({
          block_id: second.id,
          why: "other_refusal",
          other_payment_id: r.id,
        }),
      }),
    ]);
  });

  it("SQD-208: the look after the lift fails: the card is left unblocked, and the audit log says so on the payment", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // The card's charges are read for the look before the lift, and not after it.
    const real = guests.listChargesOfCard.bind(guests);
    let looks = 0;
    vi.spyOn(guests, "listChargesOfCard").mockImplementation(async (...a) => {
      if (++looks > 1) throw new Error("the database did not answer");
      return real(...a);
    });
    await paidAfterAll();

    expect(looks).toBe(2);
    expect(await blockedCard()).toBe(false);
    expect(unblocked()).toHaveLength(1);
    expect(restored()).toEqual([]);
    expect(audited("guest.block_restore_failed")).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({
          block_id: guests.blocks[0].id,
          kind: "card",
          step: "look",
        }),
      }),
    ]);
    expect(
      errors.mock.calls.some(([m]) =>
        String(m).includes("the card is not blocked"),
      ),
    ).toBe(true);
    // The money is as it was recorded.
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
    });
  });

  /** A late success of `p` whose pass stops before its lift, while `q` is disputed. */
  async function disputedBeforeTheLift(q: Payment) {
    const gate = gated(guests);
    const stop = gate.stopBefore((method) => method === "liftBlock");
    const pass = paidAfterAllWith({
      ...pdeps(undefined, "webhook"),
      guests: gate.store,
    });
    await stop.reached;
    await webhook("charge.dispute.created", {
      object: "dispute",
      id: "dp_between",
      payment_intent: q.paymentIntentId,
      status: "needs_response",
    });
    expect(guests.blocks).toHaveLength(1);
    return { stop, pass };
  }

  it("SQD-208: the block cannot be put back: the card is left unblocked, and the audit log says so with why it was asked for", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    const q = await otherOnCard();
    const { stop, pass } = await disputedBeforeTheLift(q);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { lost } = loseBlocks(1);
    stop.release();
    await pass;

    expect(lost()).toBe(1);
    expect(await blockedCard()).toBe(false);
    expect(restored()).toEqual([]);
    expect(audited("guest.block_restore_failed")).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({
          block_id: guests.blocks[0].id,
          kind: "card",
          step: "restore",
          why: "other_dispute",
          other_payment_id: q.id,
        }),
      }),
    ]);
    expect(
      errors.mock.calls.some(([m]) =>
        String(m).includes("the card is not blocked"),
      ),
    ).toBe(true);
  });

  it("SQD-208: the block is put back but cannot be read back: the card is blocked, the log has the entry without the block's ID and does not say the card is not blocked", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    const q = await otherOnCard();
    const { stop, pass } = await disputedBeforeTheLift(q);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const real = guests.listBlocksOfPayment.bind(guests);
    vi.spyOn(guests, "listBlocksOfPayment").mockImplementation(async (id) => {
      if (id === q.id) throw new Error("the database did not answer");
      return real(id);
    });
    stop.release();
    await pass;

    expect(await blockedCard()).toBe(true);
    expect(guests.blocks[1]).toMatchObject({
      paymentId: q.id,
      reason: "dispute",
      liftedAt: null,
    });
    expect(restored()).toEqual([
      expect.objectContaining({
        subjectId: q.id,
        details: expect.objectContaining({
          block_id: null,
          reason: "dispute",
          lifted_block_id: guests.blocks[0].id,
          lifted_for_payment_id: p.id,
          in_force_since: guests.blocks[0].createdAt,
          why: "other_dispute",
        }),
      }),
    ]);
    expect(audited("guest.block_restore_failed")).toEqual([]);
    const said = errors.mock.calls.map(([m]) => String(m));
    expect(said.some((m) => m.includes("the card is blocked"))).toBe(true);
    expect(said.some((m) => m.includes("the card is not blocked"))).toBe(false);
  });

  it("SQD-208: a bill above the hold whose own block was never made (the write failed) keeps a later block, however old it is", async () => {
    const g = await charging({ later: "declined" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    // `q` was captured above its hold, and the block that asked for was not taken by
    // the store. Nothing tries it again. All of it an hour ago.
    const q = await otherOnCard("stop_at_hold", {
      shortfallAmount: 1500,
      shortfallReason: "above_hold",
      review: "cdr_above_hold",
    });
    await peers.audit({
      actor: "webhook",
      action: "payment.captured",
      subjectId: q.id,
      details: { amount: 2500, shortfall_reason: "above_hold" },
    });
    const { lost, spy } = loseBlocks(1);
    expect(await tryBlockGuestCard(q, "above_hold", pdeps())).toBe("failed");
    expect(lost()).toBe(1);
    spy.mockRestore();
    expect(guests.blocks).toEqual([]);
    expect(audited("guest.card_blocked")).toEqual([]);
    anHourAgo(q.id);

    // Later `p` is refused, and the card blocked for it; then `p` is paid late.
    const p = await billed(g, 40);
    expect(guests.blocks).toEqual([
      expect.objectContaining({ paymentId: p.id, reason: "rest_refused" }),
    ]);
    await paidAfterAll();

    // No block was ever made and lifted for `q`: nobody has judged it. It stays.
    expect(await blockedCard()).toBe(true);
    expect(unblocked()).toEqual([]);
    expect(kept()).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({
          why: "other_shortfall",
          other_payment_id: q.id,
        }),
      }),
    ]);
  });

  it("SQD-208: a dispute whose own block was never made (the write failed) keeps a later block, also after it has ended", async () => {
    const g = await charging({ later: "declined" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const q = await otherOnCard();
    // Both dispute events ask for the block, and the store takes neither.
    const { lost, spy } = loseBlocks(2);
    for (const [type, status] of [
      ["charge.dispute.created", "needs_response"],
      ["charge.dispute.closed", "lost"],
    ])
      await webhook(type, {
        object: "dispute",
        id: "dp_unblocked",
        payment_intent: q.paymentIntentId,
        status,
      });
    expect(lost()).toBe(2);
    spy.mockRestore();
    expect(guests.blocks).toEqual([]);
    expect((await payments.get(q.id))!.holdDisputedAt).toBeNull();
    anHourAgo(q.id);

    const p = await billed(g, 40);
    expect(guests.blocks).toEqual([
      expect.objectContaining({ paymentId: p.id, reason: "rest_refused" }),
    ]);
    await paidAfterAll();

    expect(await blockedCard()).toBe(true);
    expect(unblocked()).toEqual([]);
    expect(kept()).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({
          why: "other_dispute",
          other_payment_id: q.id,
        }),
      }),
    ]);
  });

  it("SQD-208: a dispute whose block an admin lifted while it was open, and whose end found no block made (the write failed), keeps a later block", async () => {
    const g = await charging({ later: "declined" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const q = await otherOnCard();
    const event = (type: string, status: string) =>
      webhook(type, {
        object: "dispute",
        id: "dp_reopened",
        payment_intent: q.paymentIntentId,
        status,
      });
    // `q` is disputed, and the card blocked for it: the log has that block.
    await event("charge.dispute.created", "needs_response");
    expect(guests.blocks).toEqual([
      expect.objectContaining({ paymentId: q.id, reason: "dispute" }),
    ]);
    expect(
      audited("guest.card_blocked").filter((e) => e.subjectId === q.id),
    ).toHaveLength(1);
    // An admin lifts it while the dispute is open.
    await adminLifts();
    expect(await blockedCard()).toBe(false);
    // The dispute ends, which asks for the block again, and the store does not take
    // it: no entry, and nothing tries it again. All of it an hour ago.
    const { lost, spy } = loseBlocks(1);
    await event("charge.dispute.closed", "lost");
    expect(lost()).toBe(1);
    spy.mockRestore();
    expect(await blockedCard()).toBe(false);
    expect((await payments.get(q.id))!.holdDisputedAt).toBeNull();
    expect(
      audited("guest.card_blocked").filter((e) => e.subjectId === q.id),
    ).toHaveLength(1);
    anHourAgo(q.id);

    // Later `p` is refused, and the card blocked for it; then `p` is paid late.
    const p = await billed(g, 40);
    expect(guests.blocks[1]).toMatchObject({
      paymentId: p.id,
      reason: "rest_refused",
      liftedAt: null,
    });
    await paidAfterAll();

    // The block the end of the dispute asked for was never made: nobody has judged
    // it. The only block of `q` in the log is older than that, so the block stays.
    expect(await blockedCard()).toBe(true);
    expect(unblocked()).toEqual([]);
    expect(kept()).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({
          why: "other_dispute",
          other_payment_id: q.id,
        }),
      }),
    ]);
    expect(await payments.get(p.id)).toMatchObject({
      shortfallAmount: null,
      shortfallReason: null,
      review: "rest_late_success",
    });
  });

  it("SQD-208: a block whose time cannot be read is kept for a reason that would be an old one", async () => {
    const g = await charging({ later: "declined" });
    // As below: a dispute of another payment, ended, its block lifted by an admin.
    const q = await otherOnCard();
    for (const [type, status] of [
      ["charge.dispute.created", "needs_response"],
      ["charge.dispute.closed", "lost"],
    ])
      await webhook(type, {
        object: "dispute",
        id: "dp_old",
        payment_intent: q.paymentIntentId,
        status,
      });
    await adminLifts();
    anHourAgo(q.id);
    const p = await billed(g, 40);
    expect(guests.blocks[1]).toMatchObject({ paymentId: p.id, liftedAt: null });
    // When this block was made is not known: nothing can be older than it.
    guests.blocks[1].createdAt = "not a time";
    await paidAfterAll();

    expect(await blockedCard()).toBe(true);
    expect(unblocked()).toEqual([]);
    expect(kept()).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({
          why: "other_dispute",
          other_payment_id: q.id,
        }),
      }),
    ]);
  });

  it("SQD-208: a dispute of another payment that was over before this block was made (an admin lifted its block) does not keep it", async () => {
    const g = await charging({ later: "declined" });
    // Another payment of the card was disputed, which blocked the card; the dispute
    // ended, and an admin lifted that block. All of it an hour ago.
    const q = await otherOnCard();
    for (const [type, status] of [
      ["charge.dispute.created", "needs_response"],
      ["charge.dispute.closed", "lost"],
    ])
      await webhook(type, {
        object: "dispute",
        id: "dp_old",
        payment_intent: q.paymentIntentId,
        status,
      });
    expect(guests.blocks).toEqual([
      expect.objectContaining({ paymentId: q.id, reason: "dispute" }),
    ]);
    expect((await payments.get(q.id))!.holdDisputedAt).toBeNull();
    expect(audited("payment.dispute_closed")).toHaveLength(1);
    await adminLifts();
    anHourAgo(q.id);

    // This payment's second charge is refused: the card is blocked for it, anew.
    const p = await billed(g, 40);
    expect(p).toMatchObject({ shortfallReason: "rest_refused" });
    expect(guests.blocks[1]).toMatchObject({
      paymentId: p.id,
      reason: "rest_refused",
      liftedAt: null,
    });
    await paidAfterAll();

    // Paid after all, and nothing came while this block was in force: lifted.
    expect(await blockedCard()).toBe(false);
    expect(unblocked()).toHaveLength(1);
    expect(kept()).toEqual([]);
    expect(restored()).toEqual([]);
  });

  it("SQD-208: a bill above the hold of another payment of the card keeps the block (other_shortfall), unless it is older than the block", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    expect(await blockedCard()).toBe(true);
    // Stop at the hold, billed above it with the cost reported: what the card is
    // blocked for. The card is blocked already, so it has no block of its own.
    const q = await otherOnCard("stop_at_hold", {
      shortfallAmount: 1500,
      shortfallReason: "above_hold",
      review: "cdr_above_hold",
    });
    await peers.audit({
      actor: "webhook",
      action: "payment.captured",
      subjectId: q.id,
      details: { amount: 2500, shortfall_reason: "above_hold" },
    });
    await paidAfterAll();

    expect(await blockedCard()).toBe(true);
    expect(unblocked()).toEqual([]);
    expect(kept()).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({
          block_id: guests.blocks[0].id,
          why: "other_shortfall",
          other_payment_id: q.id,
        }),
      }),
    ]);

    // The same bill, captured an hour before this block was made, with no block of
    // its own in the log: it still counts.
    anHourAgo(q.id);
    await finishRest(await paymentOf(g.commandId), pdeps());
    expect(await blockedCard()).toBe(true);
    // With the block it asked for made then (and lifted since, by an admin, or this
    // block could not have been made): not counted.
    await peers.audit({
      actor: "webhook",
      action: "guest.card_blocked",
      subjectId: q.id,
      details: { reason: "above_hold" },
    });
    anHourAgo(q.id);
    await finishRest(await paymentOf(g.commandId), pdeps());
    expect(await blockedCard()).toBe(false);
    expect(unblocked()).toHaveLength(1);
  });

  it("SQD-208: a bill above the hold with no capture in the audit log cannot be dated, and keeps the block", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    const q = await otherOnCard("stop_at_hold", {
      shortfallAmount: 1500,
      shortfallReason: "above_hold",
    });
    expect(audited("payment.captured").map((e) => e.subjectId)).toEqual([p.id]);
    await paidAfterAll();

    expect(await blockedCard()).toBe(true);
    expect(kept()).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          why: "other_shortfall",
          other_payment_id: q.id,
        }),
      }),
    ]);
  });

  it("SQD-208: a bill above the hold that blocks no card (cost not reported, or not Stop at the hold) does not keep the block", async () => {
    const g = await charging({ later: "declined" });
    await billed(g, 40);
    await otherOnCard("stop_at_hold", {
      shortfallAmount: 1500,
      shortfallReason: "above_hold_unreported",
    });
    await otherOnCard("charge_rest", {
      shortfallAmount: 1500,
      shortfallReason: "above_hold",
    });
    await paidAfterAll();

    expect(await blockedCard()).toBe(false);
    expect(kept()).toEqual([]);
  });

  it("SQD-208: a card with 50 charges is not looked through: the block stays (unchecked)", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    expect(await blockedCard()).toBe(true);
    // This payment's own charge and 49 more: the limit.
    for (let i = 0; i < 49; i++) await chargeOnCard();
    expect(await guests.listChargesOfCard(SUBJECT(), 100)).toHaveLength(50);
    await paidAfterAll();

    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    expect(await blockedCard()).toBe(true);
    expect(unblocked()).toEqual([]);
    // The log says why, once.
    await finishRest(await paymentOf(g.commandId), pdeps());
    expect(kept()).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({
          block_id: guests.blocks[0].id,
          why: "unchecked",
        }),
      }),
    ]);
    expect(kept()[0].details).not.toHaveProperty("other_payment_id");
  });

  it("SQD-208: a card with 49 charges is looked through, and its block lifted", async () => {
    const g = await charging({ later: "declined" });
    await billed(g, 40);
    for (let i = 0; i < 48; i++) await chargeOnCard();
    expect(await guests.listChargesOfCard(SUBJECT(), 100)).toHaveLength(49);
    await paidAfterAll();

    expect(await blockedCard()).toBe(false);
    expect(unblocked()).toHaveLength(1);
    expect(kept()).toEqual([]);
  });

  it("SQD-202: a late success does not lift the card's only block while another payment of the card has a refused second charge that is not paid", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    expect(await blockedCard()).toBe(true);
    // Another payment of the same card is refused while that block is in force: the
    // card is blocked already, so it adds no block of its own.
    const q = await otherOnCard();
    const { rest } = await payments.reserveRest(
      { paymentId: q.id, amount: 1500, currency: "EUR" },
      new Date().toISOString(),
    );
    await payments.updateRest(
      rest.id,
      ["pending"],
      { status: "failed", failureCode: "generic_decline" },
      new Date().toISOString(),
    );
    expect(await finishRest(q, pdeps())).toMatchObject({
      shortfallReason: "rest_refused",
    });
    expect(guests.blocks).toHaveLength(1);
    expect(guests.blocks[0]).toMatchObject({ paymentId: p.id });

    await paidAfterAll();
    expect(await paymentOf(g.commandId)).toMatchObject({
      shortfallReason: null,
      review: "rest_late_success",
    });
    // The block stays, and the log says why, once.
    expect(await blockedCard()).toBe(true);
    expect(unblocked()).toEqual([]);
    await finishRest(await paymentOf(g.commandId), pdeps());
    expect(await blockedCard()).toBe(true);
    expect(kept()).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({
          block_id: guests.blocks[0].id,
          why: "other_refusal",
          other_payment_id: q.id,
        }),
      }),
    ]);

    // Once the other charge is paid as well, nothing asks for the block any more.
    await payments.updateRest(
      rest.id,
      ["failed"],
      { status: "succeeded" },
      new Date().toISOString(),
    );
    await finishRest((await payments.get(q.id))!, pdeps());
    await finishRest(await paymentOf(g.commandId), pdeps());
    expect(await blockedCard()).toBe(false);
    expect(unblocked()).toHaveLength(1);
  });

  it("SQD-202: a late success does not lift the card's only block when another payment of the card was disputed", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    expect(await blockedCard()).toBe(true);
    const q = await otherOnCard();
    await webhook("charge.dispute.created", {
      object: "dispute",
      id: "dp_other",
      payment_intent: q.paymentIntentId,
      status: "needs_response",
    });
    expect((await payments.get(q.id))!.holdDisputedAt).not.toBeNull();
    expect(guests.blocks).toHaveLength(1);

    await paidAfterAll();
    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    expect(await blockedCard()).toBe(true);
    expect(unblocked()).toEqual([]);
    expect(kept()).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({
          why: "other_dispute",
          other_payment_id: q.id,
        }),
      }),
    ]);
  });

  it("SQD-202: a dispute mark on the second charge with no entry in the audit log (made before the entry was written) keeps the block", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    expect(await blockedCard()).toBe(true);
    const rest = (await restOf(g.commandId))!;
    await payments.updateRest(
      rest.id,
      ["failed"],
      { disputedAt: new Date().toISOString() },
      new Date().toISOString(),
    );
    expect(audited("payment.dispute_marked")).toEqual([]);
    expect(audited("payment.dispute_closed")).toEqual([]);

    await paidAfterAll();
    expect(await restOf(g.commandId)).toMatchObject({
      status: "succeeded",
      disputedAt: expect.any(String),
    });
    expect(await blockedCard()).toBe(true);
    expect(unblocked()).toEqual([]);
    expect(kept()).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({ why: "dispute" }),
      }),
    ]);
  });

  /** The store does not take the next `times` card blocks. */
  function loseBlocks(times: number) {
    const real = guests.block.bind(guests);
    let lost = 0;
    const spy = vi.spyOn(guests, "block").mockImplementation(async (input) => {
      if (lost < times) {
        lost++;
        throw new Error("the database did not answer");
      }
      return real(input);
    });
    return { spy, lost: () => lost };
  }

  it("a block that failed is made by a later pass, once, and never again after an admin lifts it", async () => {
    const g = await charging({ later: "declined" });
    // Lost when the failure is written, and again when the same pass looks for it.
    const { spy, lost } = loseBlocks(2);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = await billed(g, 40);
    expect(lost()).toBe(2);
    expect(p).toMatchObject({
      shortfallReason: "rest_refused",
      review: "rest_not_charged",
    });
    expect(p.cardDeletedAt).not.toBeNull();
    expect(audited("payment.rest_failed")).toHaveLength(1);
    expect(await blockedCard()).toBe(false);
    expect(audited("guest.card_blocked")).toEqual([]);

    // The next pass over the payment finds the block missing and makes it.
    await finishRest(p, pdeps());
    expect(guests.blocks).toEqual([
      expect.objectContaining({
        kind: "card",
        subject: SUBJECT(),
        reason: "rest_refused",
        paymentId: p.id,
      }),
    ]);
    expect(audited("guest.card_blocked")).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({ reason: "rest_refused" }),
      }),
    ]);
    expect(spy).toHaveBeenCalledTimes(3);

    // Later passes ask nothing more of the block, and change nothing else.
    await finishRest(p, pdeps());
    await sweepPayments(pdeps());
    expect(spy).toHaveBeenCalledTimes(3);
    expect(audited("payment.rest_failed")).toHaveLength(1);

    // An admin lifts it: it stays lifted.
    await guests.liftBlock(
      guests.blocks[0].id,
      "admin:test",
      new Date().toISOString(),
    );
    await finishRest(p, pdeps());
    expect(await blockedCard()).toBe(false);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(restCalls()).toHaveLength(1);
  });

  it("a card that was blocked already is recorded once, and later passes do not ask again", async () => {
    const g = await charging({ later: "declined" });
    await guests.block({
      kind: "card",
      subject: SUBJECT(),
      reason: "admin",
      paymentId: null,
      actor: "admin:test",
    });
    const spy = vi.spyOn(guests, "block");
    const p = await billed(g, 40);
    expect(p).toMatchObject({ shortfallReason: "rest_refused" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(guests.blocks).toEqual([
      expect.objectContaining({ reason: "admin" }),
    ]);
    expect(audited("guest.card_blocked")).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          reason: "rest_refused",
          in_force: true,
        }),
      }),
    ]);
    await finishRest(p, pdeps());
    await finishRest(p, pdeps());
    expect(spy).toHaveBeenCalledTimes(1);
    expect(audited("guest.card_blocked")).toHaveLength(1);
  });

  it("the log of blocks cannot be read: the pass goes on, and a later one makes the block", async () => {
    const g = await charging({ later: "declined" });
    const { lost } = loseBlocks(2);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const p = await billed(g, 40);
    expect(lost()).toBe(2);
    const real = peers.listAudit.bind(peers);
    let unread = 0;
    vi.spyOn(peers, "listAudit").mockImplementation(
      async (id, limit, action) => {
        if (!unread && action === "guest.card_blocked") {
          unread++;
          throw new Error("the database did not answer");
        }
        return real(id, limit, action);
      },
    );
    // Not read: nothing is blocked on a guess, and the pass does not fail.
    await finishRest(p, pdeps());
    expect(unread).toBe(1);
    expect(await blockedCard()).toBe(false);
    expect(
      errors.mock.calls.some((c) => String(c[0]).includes("was not finished")),
    ).toBe(true);
    await finishRest(p, pdeps());
    expect(await blockedCard()).toBe(true);
    expect(guests.blocks).toHaveLength(1);
  });
});

describe("disputes of either charge (section 6, N5)", () => {
  const dispute = (
    type: string,
    pi: string | null,
    status = "needs_response",
    id?: string,
  ) => webhook(type, { object: "dispute", id, payment_intent: pi, status });

  it("N5: a dispute on the hold before the second charge skips it, shortfall rest_skipped_dispute, and the card is deleted at once", async () => {
    const g = await charging();
    const p0 = await paymentOf(g.commandId);
    await dispute("charge.dispute.created", p0.paymentIntentId);
    let p = await paymentOf(g.commandId);
    expect(p).toMatchObject({ status: "held", review: "dispute" });
    expect(p.holdDisputedAt).not.toBeNull();
    expect(await blockedCard()).toBe(true);

    p = await billed(g, 40);
    expect(p).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      shortfallAmount: 1500,
      shortfallReason: "rest_skipped_dispute",
      review: "dispute",
    });
    expect(await restOf(g.commandId)).toBeNull();
    expect(restCalls()).toEqual([]);
    // At once: in the same step as the capture, with no sweep in between.
    expect(p.cardDeletedAt).not.toBeNull();
    expect(stripe.state.customers.has(p0.stripeCustomerId!)).toBe(false);
  });

  it("N5: a dispute while the second charge waits for an answer ends it unsent, and deletes the card", async () => {
    const g = await charging();
    noAnswer(CHARGE);
    const p0 = await billed(g, 40);
    expect(await restOf(g.commandId)).toMatchObject({ status: "pending" });
    await dispute("charge.dispute.created", p0.paymentIntentId);
    expect(await restOf(g.commandId)).toMatchObject({
      status: "failed",
      failureCode: "dispute",
    });
    const p = await paymentOf(g.commandId);
    expect(p).toMatchObject({
      shortfallAmount: 1500,
      shortfallReason: "rest_skipped_dispute",
      review: "dispute",
    });
    expect(p.cardDeletedAt).not.toBeNull();
    expect(stripe.restIntents()).toEqual([]);
    await sweepPayments(pdeps());
    expect(stripe.restIntents()).toEqual([]);
  });

  it("a dispute of the second charge: stored on that charge, the payment reviewed, the card blocked; cleared when it closes", async () => {
    const g = await charging();
    await billed(g, 40);
    const rest = (await restOf(g.commandId))!;
    await dispute("charge.dispute.created", rest.paymentIntentId);
    expect((await restOf(g.commandId))!.disputedAt).not.toBeNull();
    let p = await paymentOf(g.commandId);
    expect(p).toMatchObject({ review: "dispute", holdDisputedAt: null });
    expect(guests.blocks).toEqual([
      expect.objectContaining({ reason: "dispute", paymentId: p.id }),
    ]);
    await dispute("charge.dispute.closed", rest.paymentIntentId, "lost");
    expect((await restOf(g.commandId))!.disputedAt).toBeNull();
    p = await paymentOf(g.commandId);
    // The review stays for a person.
    expect(p.review).toBe("dispute");
  });

  it("a dispute of the hold's charge after both were made: stored on the payment, cleared when it closes", async () => {
    const g = await charging();
    const p0 = await billed(g, 40);
    await dispute("charge.dispute.created", p0.paymentIntentId);
    let p = await paymentOf(g.commandId);
    expect(p.holdDisputedAt).not.toBeNull();
    expect(p.review).toBe("dispute");
    expect((await restOf(g.commandId))!.disputedAt).toBeNull();
    // The second charge that was made stays as it is.
    expect(await restOf(g.commandId)).toMatchObject({ status: "succeeded" });
    await dispute("charge.dispute.updated", p0.paymentIntentId, "won");
    p = await paymentOf(g.commandId);
    expect(p.holdDisputedAt).toBeNull();
  });

  it("an open dispute event that comes after the dispute closed is older: the charge is not marked disputed again", async () => {
    const g = await charging();
    const p0 = await billed(g, 40);
    const rest = (await restOf(g.commandId))!;
    const hold = p0.paymentIntentId;
    await dispute("charge.dispute.created", hold, "needs_response", "dp_a");
    expect((await paymentOf(g.commandId)).holdDisputedAt).not.toBeNull();
    await dispute("charge.dispute.closed", hold, "won", "dp_a");
    let p = await paymentOf(g.commandId);
    expect(p.holdDisputedAt).toBeNull();
    expect(audited("payment.dispute_closed")).toEqual([
      expect.objectContaining({
        subjectId: p.id,
        details: expect.objectContaining({
          charge: "hold",
          dispute_id: "dp_a",
          dispute_status: "won",
        }),
      }),
    ]);
    // A person has looked at it.
    const reviewed = new Date().toISOString();
    await payments.transition(
      p.id,
      ["captured"],
      { reviewedAt: reviewed },
      reviewed,
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // Stripe delivers the older events late: the start, and an update still open.
    await dispute("charge.dispute.created", hold, "needs_response", "dp_a");
    await dispute("charge.dispute.updated", hold, "under_review", "dp_a");
    p = await paymentOf(g.commandId);
    expect(p.holdDisputedAt).toBeNull();
    expect(p).toMatchObject({ review: "dispute", reviewedAt: reviewed });
    expect(refundableOf(p, await restOf(g.commandId), [])).toMatchObject({
      hold: 2500,
      rest: 1500,
      disputed: [],
    });
    // The end delivered again adds nothing.
    await dispute("charge.dispute.closed", hold, "won", "dp_a");
    expect(audited("payment.dispute_closed")).toHaveLength(1);

    // The same dispute's end says nothing of the other charge, or of another dispute.
    await dispute(
      "charge.dispute.created",
      rest.paymentIntentId,
      "needs_response",
      "dp_a",
    );
    expect((await restOf(g.commandId))!.disputedAt).not.toBeNull();
    await dispute("charge.dispute.created", hold, "needs_response", "dp_b");
    p = await paymentOf(g.commandId);
    expect(p.holdDisputedAt).not.toBeNull();
    expect(p).toMatchObject({ review: "dispute", reviewedAt: null });
    // An end already recorded for dp_a does not clear dp_b's mark.
    await dispute("charge.dispute.closed", hold, "won", "dp_a");
    expect((await paymentOf(g.commandId)).holdDisputedAt).not.toBeNull();
    await dispute("charge.dispute.closed", hold, "lost", "dp_b");
    expect((await paymentOf(g.commandId)).holdDisputedAt).toBeNull();
  });

  it("the end of a dispute that comes before its start: the start, when it comes, does not mark the second charge", async () => {
    const g = await charging();
    await billed(g, 40);
    const rest = (await restOf(g.commandId))!;
    await dispute(
      "charge.dispute.closed",
      rest.paymentIntentId,
      "lost",
      "dp_c",
    );
    expect((await restOf(g.commandId))!.disputedAt).toBeNull();
    expect((await paymentOf(g.commandId)).review).toBe("dispute");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await dispute(
      "charge.dispute.created",
      rest.paymentIntentId,
      "needs_response",
      "dp_c",
    );
    expect((await restOf(g.commandId))!.disputedAt).toBeNull();
    expect(audited("payment.dispute_closed")).toHaveLength(1);
  });

  it("the record of a dispute's end is not written: the event fails, and is taken when delivered again", async () => {
    const g = await charging();
    const p0 = await billed(g, 40);
    const hold = p0.paymentIntentId;
    await dispute("charge.dispute.created", hold, "needs_response", "dp_d");
    const real = peers.audit.bind(peers);
    let failed = false;
    vi.spyOn(peers, "audit").mockImplementation(async (entry) => {
      if (!failed && entry.action === "payment.dispute_closed") {
        failed = true;
        throw new Error("the database did not answer");
      }
      return real(entry);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      dispute("charge.dispute.closed", hold, "won", "dp_d"),
    ).rejects.toThrow("the database did not answer");
    await dispute("charge.dispute.closed", hold, "won", "dp_d");
    expect((await paymentOf(g.commandId)).holdDisputedAt).toBeNull();
    expect(audited("payment.dispute_closed")).toHaveLength(1);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await dispute("charge.dispute.created", hold, "needs_response", "dp_d");
    expect((await paymentOf(g.commandId)).holdDisputedAt).toBeNull();
  });

  describe("an open event and the end of the same dispute, handled at once", () => {
    /** A dispute event handled by a caller with its own gates around the audit log. */
    const disputeBy = (
      gate: ReturnType<typeof gated<MemoryPeerStore>>,
      type: string,
      pi: string | null,
      status: string,
      id: string,
    ) =>
      handleEvent(
        {
          id: `evt_${++evt}race`,
          type,
          data: {
            object: { object: "dispute", id, payment_intent: pi, status },
          },
        },
        { ...pdeps(undefined, "webhook"), peers: gate.store },
      );
    const ends = (method: string, args: unknown[]) =>
      method === "listAudit" && args[2] === "payment.dispute_closed";

    /** Both charges made; which one is disputed, and how to read its mark. */
    async function twoCharges(charge: "hold" | "rest") {
      const g = await charging();
      const p0 = await billed(g, 40);
      const rest = (await restOf(g.commandId))!;
      expect(rest).toMatchObject({ status: "succeeded" });
      const intent =
        charge === "hold" ? p0.paymentIntentId : rest.paymentIntentId;
      const mark = async () =>
        charge === "hold"
          ? (await paymentOf(g.commandId)).holdDisputedAt
          : (await restOf(g.commandId))!.disputedAt;
      const refundable = async () =>
        refundableOf(
          await paymentOf(g.commandId),
          await restOf(g.commandId),
          [],
        );
      return { g, intent, mark, refundable };
    }

    for (const charge of ["hold", "rest"] as const) {
      it(`the ${charge}'s charge: an open event that read the log before the end was recorded takes its own mark back`, async () => {
        const { g, intent, mark, refundable } = await twoCharges(charge);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        // The open event has read that the dispute has not ended, and stops there.
        const open = gated(peers);
        const stop = open.stopAfter(ends);
        const opening = disputeBy(
          open,
          "charge.dispute.created",
          intent,
          "needs_response",
          "dp_race1",
        );
        await stop.reached;
        expect(await mark()).toBeNull();
        // The end is handled whole: nothing to clear yet, and its record is written.
        await dispute("charge.dispute.closed", intent, "won", "dp_race1");
        expect(audited("payment.dispute_closed")).toHaveLength(1);
        const reviewed = new Date().toISOString();
        await payments.transition(
          (await paymentOf(g.commandId)).id,
          ["captured"],
          { reviewedAt: reviewed },
          reviewed,
        );
        // The open event goes on: it marks the charge, then finds the dispute ended.
        const marks = vi.spyOn(
          payments,
          charge === "hold" ? "transition" : "updateRest",
        );
        stop.release();
        await opening;

        expect(marks).toHaveBeenCalledTimes(2);
        expect(await mark()).toBeNull();
        expect(await refundable()).toMatchObject({
          hold: 2500,
          rest: 1500,
          disputed: [],
        });
        // As any older event: it changed nothing more, and says so.
        expect(await paymentOf(g.commandId)).toMatchObject({
          review: "dispute",
          reviewedAt: reviewed,
        });
        expect(
          warn.mock.calls.some((c) => String(c[0]).includes("older event")),
        ).toBe(true);
        expect(audited("payment.dispute_closed")).toHaveLength(1);
      });

      it(`the ${charge}'s charge: an open event that marks between the end's clear and its record is cleared by the end`, async () => {
        const { intent, mark, refundable } = await twoCharges(charge);
        await dispute(
          "charge.dispute.created",
          intent,
          "needs_response",
          "dp_race2",
        );
        expect(await mark()).not.toBeNull();
        // The end has cleared the mark, and stops before it writes its record.
        const close = gated(peers);
        const stop = close.stopBefore(
          (method, args) =>
            method === "audit" &&
            (args[0] as { action: string }).action === "payment.dispute_closed",
        );
        const closing = disputeBy(
          close,
          "charge.dispute.closed",
          intent,
          "lost",
          "dp_race2",
        );
        await stop.reached;
        expect(await mark()).toBeNull();
        // An open event of the same dispute is handled whole: no record of the end is
        // there for it to see, so it marks the charge and keeps the mark.
        await dispute(
          "charge.dispute.updated",
          intent,
          "under_review",
          "dp_race2",
        );
        expect(await mark()).not.toBeNull();
        stop.release();
        await closing;

        expect(audited("payment.dispute_closed")).toHaveLength(1);
        expect(await mark()).toBeNull();
        expect(await refundable()).toMatchObject({
          hold: 2500,
          rest: 1500,
          disputed: [],
        });
      });
    }

    // SQD-202: the open event's second read of the record fails after it has marked.
    for (const charge of ["hold", "rest"] as const) {
      it(`the ${charge}'s charge: an open event that marked and then failed takes its own mark back when it is delivered again`, async () => {
        const { intent, mark, refundable } = await twoCharges(charge);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        // The open event has read that the dispute has not ended, and stops there.
        const open = gated(peers);
        const stop = open.stopAfter(ends);
        const opening = disputeBy(
          open,
          "charge.dispute.created",
          intent,
          "needs_response",
          "dp_again",
        );
        await stop.reached;
        // The end is handled whole: nothing to clear yet, and its record is written.
        await dispute("charge.dispute.closed", intent, "won", "dp_again");
        expect(await mark()).toBeNull();
        // The open event goes on and marks the charge. Its second read of the record
        // gets no answer: the event fails with its mark made.
        const real = peers.listAudit.bind(peers);
        let failed = false;
        vi.spyOn(peers, "listAudit").mockImplementation(
          async (id, limit, action) => {
            if (!failed && action === "payment.dispute_closed") {
              failed = true;
              throw new Error("the database did not answer");
            }
            return real(id, limit, action);
          },
        );
        stop.release();
        await expect(opening).rejects.toThrow("the database did not answer");
        expect(await mark()).not.toBeNull();
        expect((await refundable()).disputed).toEqual([charge]);

        // Stripe delivers the event again: an older one by now, which finds the mark
        // it made and takes it back.
        await dispute(
          "charge.dispute.created",
          intent,
          "needs_response",
          "dp_again",
        );
        expect(await mark()).toBeNull();
        expect(await refundable()).toMatchObject({
          hold: 2500,
          rest: 1500,
          disputed: [],
        });
        expect(
          warn.mock.calls.some((c) => String(c[0]).includes("older event")),
        ).toBe(true);
        expect(audited("payment.dispute_closed")).toHaveLength(1);
      });

      it(`the ${charge}'s charge: an older open event clears no mark that its own dispute did not make`, async () => {
        const { intent, mark } = await twoCharges(charge);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        // dp_old opened, marked the charge, and ended: its mark is cleared.
        await dispute(
          "charge.dispute.created",
          intent,
          "needs_response",
          "dp_old",
        );
        const old = await mark();
        expect(old).not.toBeNull();
        await dispute("charge.dispute.closed", intent, "won", "dp_old");
        expect(await mark()).toBeNull();
        // Another dispute marks the charge, later.
        await webhook(
          "charge.dispute.created",
          {
            object: "dispute",
            id: "dp_new",
            payment_intent: intent,
            status: "needs_response",
          },
          new Date(Date.parse(old!) + 60_000),
        );
        const theirs = await mark();
        expect(theirs).not.toBeNull();
        // An older event of dp_old comes again: the mark on the charge is not its own.
        await dispute(
          "charge.dispute.updated",
          intent,
          "under_review",
          "dp_old",
        );
        expect(await mark()).toBe(theirs);
      });
    }

    // The mark of either charge is a compare-and-set: each of these fails when the
    // write of that charge's mark is not checked against what the caller read.
    for (const charge of ["hold", "rest"] as const) {
      it(`the ${charge}'s charge: an open event takes back only its own mark: another dispute's mark on the charge stays`, async () => {
        const { intent, mark } = await twoCharges(charge);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        // dp_one's open event has read the log, and stops before it marks.
        const open = gated(peers);
        const stop = open.stopAfter(ends);
        const opening = disputeBy(
          open,
          "charge.dispute.created",
          intent,
          "needs_response",
          "dp_one",
        );
        await stop.reached;
        // dp_one ends, and another dispute of the same charge opens and marks it.
        await dispute("charge.dispute.closed", intent, "won", "dp_one");
        await dispute(
          "charge.dispute.created",
          intent,
          "needs_response",
          "dp_two",
        );
        const theirs = await mark();
        expect(theirs).not.toBeNull();
        stop.release();
        await opening;
        // dp_one's event found the charge marked, wrote no mark, and cleared none.
        expect(await mark()).toBe(theirs);
      });

      it(`the ${charge}'s charge: an open event that marked, and then finds its dispute ended, does not clear a mark another dispute made since`, async () => {
        const { intent, mark } = await twoCharges(charge);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        // dp_one's open event has marked the charge, and stops before it reads the log
        // again.
        const open = gated(peers);
        let reads = 0;
        const stop = open.stopBefore(
          (method, args) => ends(method, args) && ++reads === 2,
        );
        const opening = disputeBy(
          open,
          "charge.dispute.created",
          intent,
          "needs_response",
          "dp_one",
        );
        await stop.reached;
        const mine = await mark();
        expect(mine).not.toBeNull();
        // dp_one ends (its mark is cleared), and later another dispute marks the charge.
        await dispute("charge.dispute.closed", intent, "won", "dp_one");
        expect(await mark()).toBeNull();
        await webhook(
          "charge.dispute.created",
          {
            object: "dispute",
            id: "dp_two",
            payment_intent: intent,
            status: "needs_response",
          },
          new Date(Date.parse(mine!) + 60_000),
        );
        const theirs = await mark();
        expect(theirs).not.toBeNull();
        expect(theirs).not.toBe(mine);
        stop.release();
        await opening;
        // dp_one's event takes back the mark it wrote, which is gone: dp_two's stays.
        expect(await mark()).toBe(theirs);
      });
    }
  });
});

describe("N1: refunds across two charges", () => {
  let rid = 0;
  const refund = (p: Payment, amount: number, requestId?: string) =>
    refundCharges(
      {
        paymentId: p.id,
        amount,
        requestId: requestId ?? `refund-${String(++rid).padStart(4, "0")}`,
        reason: "The operator corrected the bill",
      },
      pdeps(undefined, "admin:test"),
    );
  const refundCalls = () => calls(/^\/v1\/refunds$/);

  /** Captured €25.00 from the hold and €15.00 as a second charge. */
  async function twoCharges() {
    const g = await charging();
    const p = await billed(g, 40);
    const rest = (await restOf(g.commandId))!;
    return { g, p, rest };
  }

  /** The table checks: refunded <= charged, per charge. */
  async function checksHold(commandId: string) {
    const p = await paymentOf(commandId);
    const rest = (await restOf(commandId))!;
    expect(p.refundedAmount).toBeLessThanOrEqual(p.capturedAmount);
    expect(rest.refundedAmount).toBeLessThanOrEqual(rest.amount);
    // And Stripe never refunded more than each charge took.
    for (const pi of stripe.state.intents.values())
      expect(pi.refunded).toBeLessThanOrEqual(pi.amount_received);
    return { p, rest };
  }

  it("a refund within the second charge is taken from the second charge alone", async () => {
    const { g, p, rest } = await twoCharges();
    const { refunds } = await refund(p, 600);
    expect(refunds).toEqual([
      expect.objectContaining({
        charge: "rest",
        amount: 600,
        status: "succeeded",
      }),
    ]);
    const [call] = refundCalls();
    expect(call.params.get("payment_intent")).toBe(rest.paymentIntentId);
    const now = await checksHold(g.commandId);
    expect(now.p.refundedAmount).toBe(0);
    expect(now.rest.refundedAmount).toBe(600);
    // Its request ID with a larger amount is another refund: refused, nothing reserved.
    const rows = (await payments.listRefunds(p.id)).length;
    await expect(refund(p, 900, refunds[0].requestId)).rejects.toThrow(
      /used for another refund/,
    );
    expect(await payments.listRefunds(p.id)).toHaveLength(rows);
    expect(refundCalls()).toHaveLength(1);
  });

  it("a request that reserved the second charge's part and stopped there reserves the hold's part when sent again", async () => {
    const { g, p } = await twoCharges();
    // As a server that stopped between the two reservations left it.
    const reserved = await payments.reserveRefund({
      paymentId: p.id,
      requestId: "refund-crash-0001",
      amount: 1500,
      reason: "The operator corrected the bill",
      actor: "admin:test",
      charge: "rest",
    });
    expect(reserved.outcome).toBe("created");
    const { refunds } = await refund(p, 2000, "refund-crash-0001");
    expect(refunds.map((r) => [r.charge, r.amount, r.status])).toEqual([
      ["rest", 1500, "succeeded"],
      ["hold", 500, "succeeded"],
    ]);
    const now = await checksHold(g.commandId);
    expect([now.rest.refundedAmount, now.p.refundedAmount]).toEqual([
      1500, 500,
    ]);
    expect(refundCalls()).toHaveLength(2);
  });

  it("a refund larger than the second charge: the second charge first and in full, then the captured hold", async () => {
    const { g, p, rest } = await twoCharges();
    const { refunds } = await refund(p, 2000, "refund-span-0001");
    expect(refunds).toEqual([
      expect.objectContaining({
        charge: "rest",
        amount: 1500,
        status: "succeeded",
      }),
      expect.objectContaining({
        charge: "hold",
        amount: 500,
        status: "succeeded",
      }),
    ]);
    // Two Stripe refunds, each against its own charge, each with its own key.
    const sent = refundCalls();
    expect(
      sent.map((c) => [
        c.params.get("payment_intent"),
        c.params.get("amount"),
        c.key,
      ]),
    ).toEqual([
      [
        rest.paymentIntentId,
        "1500",
        `emsp:${g.commandId}:refund:refund-span-0001:rest`,
      ],
      [p.paymentIntentId, "500", `emsp:${g.commandId}:refund:refund-span-0001`],
    ]);
    const now = await checksHold(g.commandId);
    expect(now.p.refundedAmount).toBe(500);
    expect(now.rest.refundedAmount).toBe(1500);
    // refundPayment gives the hold's part of the same request, and refunds nothing more.
    const again = await refundPayment(
      {
        paymentId: p.id,
        amount: 2000,
        requestId: "refund-span-0001",
        reason: "The operator corrected the bill",
      },
      pdeps(undefined, "admin:test"),
    );
    expect(again).toMatchObject({ charge: "hold", amount: 500 });
    expect(refundCalls()).toHaveLength(2);
  });

  it("a refund that spans both charges, then everything that is left; one cent more is refused and the checks hold", async () => {
    const { g, p } = await twoCharges();
    await refund(p, 1700);
    let now = await checksHold(g.commandId);
    expect([now.rest.refundedAmount, now.p.refundedAmount]).toEqual([
      1500, 200,
    ]);
    // €23.00 is left, all of it on the hold's charge.
    await expect(refund(p, 2301)).rejects.toThrow(
      "That is more than what is left to refund.",
    );
    expect(refundCalls()).toHaveLength(2);
    await refund(p, 2300);
    now = await checksHold(g.commandId);
    expect([now.rest.refundedAmount, now.p.refundedAmount]).toEqual([
      1500, 2500,
    ]);
    await expect(refund(p, 1)).rejects.toThrow(PaymentError);
    await checksHold(g.commandId);
    // What both charges took, and not a cent more, went back.
    expect(
      [...stripe.state.refunds.values()].reduce(
        (n, r) => n + (r.amount as number),
        0,
      ),
    ).toBe(4000);
  });

  it("while the second charge is disputed, a refund takes only from the hold's charge, and the offer is only what that still holds", async () => {
    const { g, p, rest } = await twoCharges();
    await webhook("charge.dispute.created", {
      object: "dispute",
      payment_intent: rest.paymentIntentId,
      status: "needs_response",
    });
    const fresh = await paymentOf(g.commandId);
    expect(refundableOf(fresh, (await restOf(g.commandId))!, [])).toEqual({
      hold: 2500,
      rest: 0,
      total: 2500,
      disputed: ["rest"],
    });
    await expect(refund(p, 2600)).rejects.toThrow(
      /The second charge is disputed: its money is with the bank/,
    );
    expect(refundCalls()).toEqual([]);
    const { refunds } = await refund(p, 1000);
    expect(refunds).toEqual([
      expect.objectContaining({ charge: "hold", amount: 1000 }),
    ]);
    expect(refundCalls()[0].params.get("payment_intent")).toBe(
      p.paymentIntentId,
    );
    const now = await checksHold(g.commandId);
    expect([now.rest.refundedAmount, now.p.refundedAmount]).toEqual([0, 1000]);
  });

  it("while the hold's charge is disputed, a refund takes only from the second charge", async () => {
    const { g, p, rest } = await twoCharges();
    await webhook("charge.dispute.created", {
      object: "dispute",
      payment_intent: p.paymentIntentId,
      status: "needs_response",
    });
    await expect(refund(p, 1501)).rejects.toThrow(
      /The first charge is disputed/,
    );
    const { refunds } = await refund(p, 1500);
    expect(refunds).toEqual([
      expect.objectContaining({ charge: "rest", amount: 1500 }),
    ]);
    expect(refundCalls()).toHaveLength(1);
    expect(refundCalls()[0].params.get("payment_intent")).toBe(
      rest.paymentIntentId,
    );
    const now = await checksHold(g.commandId);
    expect([now.rest.refundedAmount, now.p.refundedAmount]).toEqual([1500, 0]);
    // The dispute closes: the hold's charge can be refunded from here again.
    await webhook("charge.dispute.closed", {
      object: "dispute",
      payment_intent: p.paymentIntentId,
      status: "won",
    });
    await refund(p, 2500);
    const end = await checksHold(g.commandId);
    expect(end.p.refundedAmount).toBe(2500);
  });

  it("a request sent again resends only what is unsettled", async () => {
    const { g, p, rest } = await twoCharges();
    // The hold's refund gets no answer; the second charge's goes through.
    stripe.state.failures.push({
      path: /^\/v1\/refunds$/,
      kind: "network",
      times: 0,
    });
    let n = 0;
    const original = stripe.handle;
    const flaky = vi
      .spyOn(stripe, "handle")
      .mockImplementation(async (request: Request) => {
        if (
          new URL(request.url).pathname === "/v1/refunds" &&
          ++n >= 2 &&
          n <= 3
        )
          throw new TypeError("fetch failed");
        return original(request);
      });
    await expect(refund(p, 2000, "refund-retry-0001")).rejects.toThrow(
      /Stripe did not answer/,
    );
    let rows = await payments.listRefunds(p.id);
    expect(rows.map((r) => [r.charge, r.amount, r.status])).toEqual([
      ["rest", 1500, "succeeded"],
      ["hold", 500, "pending"],
    ]);
    flaky.mockRestore();
    const { refunds } = await refund(p, 2000, "refund-retry-0001");
    expect(refunds.map((r) => [r.charge, r.amount, r.status])).toEqual([
      ["rest", 1500, "succeeded"],
      ["hold", 500, "succeeded"],
    ]);
    rows = await payments.listRefunds(p.id);
    expect(rows).toHaveLength(2);
    // The second charge was refunded once.
    expect(stripe.intent(rest.paymentIntentId!)!.refunded).toBe(1500);
    expect(stripe.intent(p.paymentIntentId!)!.refunded).toBe(500);
    await checksHold(g.commandId);
    // The same request ID for another amount is refused.
    await expect(refund(p, 2100, "refund-retry-0001")).rejects.toThrow(
      /used for another refund/,
    );
  });

  it("a refund made outside this server on the second charge is flagged, by that charge's own refunds", async () => {
    const { g, p, rest } = await twoCharges();
    await refund(p, 500);
    // Ours: 500 on the second charge. Stripe reports that much: nothing to flag.
    await webhook("charge.refunded", {
      object: "charge",
      payment_intent: rest.paymentIntentId,
      amount_refunded: 500,
    });
    expect((await paymentOf(g.commandId)).review).toBeNull();
    // The hold's charge reports a refund we never made.
    await webhook("charge.refunded", {
      object: "charge",
      payment_intent: p.paymentIntentId,
      amount_refunded: 100,
    });
    expect((await paymentOf(g.commandId)).review).toBe("refund_outside");
  });

  it("a second charge that was not paid cannot be refunded: only the hold's capture is offered", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 40);
    const rest = (await restOf(g.commandId))!;
    expect(refundableOf(p, rest, [])).toEqual({
      hold: 2500,
      rest: 0,
      total: 2500,
      disputed: [],
    });
    await expect(refund(p, 2501)).rejects.toThrow(PaymentError);
    const { refunds } = await refund(p, 2500);
    expect(refunds).toEqual([
      expect.objectContaining({ charge: "hold", amount: 2500 }),
    ]);
  });
});

describe("what decides a second charge", () => {
  it("only a captured Charge the rest payment above its hold, before its deadline, undisputed, not under another review, within the agreement", async () => {
    const g = await charging();
    const held = await paymentOf(g.commandId);
    const now = new Date();
    const captured: Payment = {
      ...held,
      status: "captured",
      capturedAmount: 2500,
      cdrAmount: 4000,
      cdrCurrency: "EUR",
    };
    const ctx = { now, review: null, agreedMaxRest: 5000 };
    expect(planRest(captured, ctx)).toEqual({ kind: "charge", amount: 1500 });
    expect(planRest({ ...captured, cdrAmount: 2500 }, ctx)).toEqual({
      kind: "none",
    });
    expect(planRest({ ...captured, cdrAmount: 9000 }, ctx)).toEqual({
      kind: "charge",
      amount: 5000,
    });
    // Never more than the guest agreed to.
    expect(planRest(captured, { ...ctx, agreedMaxRest: 1000 })).toEqual({
      kind: "charge",
      amount: 1000,
    });
    expect(planRest(captured, { ...ctx, agreedMaxRest: null })).toEqual({
      kind: "skip",
      why: "no_agreement",
    });
    // Another currency than the hold's charges nothing more.
    expect(planRest({ ...captured, cdrCurrency: "USD" }, ctx)).toEqual({
      kind: "none",
    });
    expect(
      planRest({ ...captured, settlementMode: "cover_rest" }, ctx),
    ).toEqual({ kind: "none" });
    expect(
      planRest({ ...captured, holdDisputedAt: now.toISOString() }, ctx),
    ).toEqual({ kind: "skip", why: "dispute" });
    expect(planRest(captured, { ...ctx, review: "dispute" })).toEqual({
      kind: "skip",
      why: "dispute",
    });
    for (const review of [
      "vat_unknown",
      "refund_outside",
      "credit_cdr",
    ] as const)
      expect(planRest(captured, { ...ctx, review })).toEqual({
        kind: "skip",
        why: "review",
      });
    expect(
      planRest(captured, {
        ...ctx,
        now: new Date(Date.parse(captured.restDeadline!)),
      }),
    ).toEqual({ kind: "skip", why: "deadline" });
    expect(planRest({ ...captured, restDeadline: null }, ctx)).toEqual({
      kind: "skip",
      why: "deadline",
    });
    expect(
      planRest({ ...captured, cardDeletedAt: now.toISOString() }, ctx),
    ).toEqual({ kind: "skip", why: "no_card" });
    expect(planRest({ ...captured, cdrAmount: 2549 }, ctx)).toEqual({
      kind: "skip",
      why: "minimum",
    });
    expect(planRest({ ...captured, cdrAmount: 2550 }, ctx)).toEqual({
      kind: "charge",
      amount: 50,
    });
  });

  it("a bill the operator sent without VAT is under review for that: no second charge, and the card is deleted", async () => {
    const g = await charging();
    await cpo.postCdr(
      cpo.cdrFor(g.session.id, { totalCost: { excl_vat: 40 } }),
      { push: true },
    );
    const p = await paymentOf(g.commandId);
    expect(p).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      review: "vat_unknown",
      shortfallAmount: 1500,
      shortfallReason: "above_hold_unreported",
    });
    expect(await restOf(g.commandId)).toBeNull();
    expect(restCalls()).toEqual([]);
    expect(guests.blocks).toEqual([]);
    expect(p.cardDeletedAt).not.toBeNull();
  });
});

describe("demo mode", () => {
  it("Charge the rest in demo mode: the second charge is shown as made, and nothing reaches Stripe", async () => {
    process.env.DEMO_MODE = "on";
    // Demo mode opens no Stripe page, so it needs no terms address.
    delete process.env.GUEST_TERMS_URL;
    setStripeForTests(undefined);
    // Demo mode's own stores and its mock CPO.
    setPeerStoreForTests(undefined);
    setLocationStoreForTests(undefined);
    setCommandStoreForTests(undefined);
    setTokenStoreForTests(undefined);
    setPaymentStoreForTests(undefined);
    setSessionStoreForTests(undefined);
    const { DEMO_PEER_ID } = await import("@/lib/locations/registry");
    const demo = { ...guestDeps(paymentDeps("test")), guests };
    const guest = await newGuest();
    const r = await startGuestCharge(
      {
        ...startInput(guest.id),
        locationId: locationAppId({
          peerId: DEMO_PEER_ID,
          countryCode: "ZZ",
          partyId: "MCK",
          id: "LOC1",
        }),
      },
      demo,
    );
    if (!r.ok) throw new Error(`refused: ${r.code} ${r.message}`);
    expect(r.cardStep).toEqual({ kind: "demo" });
    expect(await guests.getChargeById(r.charge.id)).toMatchObject({
      agreementVersion: "rest-1",
    });
    const done = await demoCardStep(guest.id, r.charge.id, "approve", demo);
    expect(done.ok).toBe(true);
    const held = (await demo.payments.getByCommand(r.charge.id))!;
    expect(held).toMatchObject({
      status: "held",
      settlementMode: "charge_rest",
      stripeCustomerId: null,
    });
    expect(held.restDeadline).not.toBeNull();
    // The bill, as the demo's settlement records it: €40.00 on a €25.00 hold.
    await demo.payments.transition(
      held.id,
      ["held"],
      {
        status: "captured",
        capturedAmount: 2500,
        cdrId: "demo-cdr",
        cdrCurrency: held.currency,
        cdrAmount: 4000,
      },
      new Date().toISOString(),
    );
    await finishRest((await demo.payments.get(held.id))!, demo);
    expect(await demo.payments.getRest(held.id)).toMatchObject({
      amount: 1500,
      status: "succeeded",
      paymentIntentId: null,
    });
    expect(await demo.payments.get(held.id)).toMatchObject({
      shortfallAmount: null,
      review: null,
    });
    expect(stripe.state.calls).toEqual([]);
    expect(await sweepGuestCharges(demo)).toBeTruthy();
  });
});

describe("the admin", () => {
  const ADMIN_ID = "9c1c4c1e-8c47-4f5e-9d55-0f1f0f8d2b99";
  function signIn(role: "admin" | "viewer") {
    resetRequest();
    clearUserCacheForTests();
    resetAdminLimitForTests();
    setAuthProviderForTests({
      getUser: async () => ({ id: ADMIN_ID, email: "admin@example.com" }),
    } as unknown as AuthProvider);
    accounts.admins.set(ADMIN_ID, role);
    requestCookies.set(ADMIN_COOKIE, `token-${role}`);
  }
  const form = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };

  it("a payment shows both charges, their total, the saved card and what can be refunded from each", async () => {
    const g = await charging();
    const p = await billed(g, 40);
    signIn("admin");
    const found = await lookupPaymentAction({}, form({ paymentId: p.id }));
    const [summary] = found.payments!;
    expect(summary).toMatchObject({
      capturedAmount: 2500,
      rest: { amount: 1500, status: "succeeded", disputed: false },
      refundable: { hold: 2500, rest: 1500, total: 4000, disputed: [] },
    });
    expect(summary.card!.deletedAt).not.toBeNull();
    const html = renderToStaticMarkup(
      createElement(PaymentFacts, { p: summary }),
    );
    expect(html).toContain("<dt>Second charge</dt><dd>€15.00, paid</dd>");
    expect(html).toContain("<dt>Charged in all</dt><dd>€40.00</dd>");
    expect(html).toContain("Deleted on Stripe, with its Customer");
    expect(html).toContain(
      "€40.00 can be refunded: €15.00 from the second charge, which is refunded first, then €25.00 from the captured hold.",
    );
    // Never Stripe's IDs of the Customer or the card.
    expect(html).not.toContain(p.stripeCustomerId!);
    expect(html).not.toContain(p.paymentMethodId!);
  });

  it('the refund form refunds one amount across both charges, and "everything left" takes both; a read-only viewer refunds nothing', async () => {
    const g = await charging();
    const p = await billed(g, 40);
    const send = (fields: Record<string, string>) =>
      refundAction(
        {},
        form({ paymentId: p.id, reason: "Corrected bill", ...fields }),
      );
    signIn("viewer");
    expect(
      (await send({ amount: "2000", requestId: "refund-form-0001" })).ok,
    ).toBe(false);
    expect(stripe.state.refunds.size).toBe(0);

    signIn("admin");
    const first = await send({ amount: "2000", requestId: "refund-form-0001" });
    expect(first).toMatchObject({
      ok: true,
      message:
        "Refunded €20.00 (2000 minor units). €15.00 from the second charge, €5.00 from the captured hold.",
    });
    expect(first.payments![0]).toMatchObject({
      refundedAmount: 500,
      rest: { refundedAmount: 1500 },
      refundable: { hold: 2000, rest: 0, total: 2000 },
    });
    expect(
      first.payments![0].refunds!.map((r) => [r.charge, r.amount]),
    ).toEqual([
      ["rest", 1500],
      ["hold", 500],
    ]);
    // The same form again refunds nothing more.
    await send({ amount: "2000", requestId: "refund-form-0001" });
    expect(stripe.state.refunds.size).toBe(2);
    const all = await send({ full: "on", requestId: "refund-form-0002" });
    expect(all).toMatchObject({
      ok: true,
      message: "Refunded €20.00 (2000 minor units).",
    });
    expect(all.payments![0]).toMatchObject({
      refundedAmount: 2500,
      refundable: { total: 0 },
    });
    expect(
      await send({ full: "on", requestId: "refund-form-0003" }),
    ).toMatchObject({ ok: false, code: "above_captured" });
  });

  it('with a charge under dispute, the screen says why only the other can be refunded, and "everything left" takes only that', async () => {
    const g = await charging();
    const p = await billed(g, 40);
    const rest = (await restOf(g.commandId))!;
    await webhook("charge.dispute.created", {
      object: "dispute",
      payment_intent: rest.paymentIntentId,
      status: "needs_response",
    });
    signIn("admin");
    const [summary] = (await lookupPaymentAction({}, form({ paymentId: p.id })))
      .payments!;
    const html = renderToStaticMarkup(
      createElement(PaymentFacts, { p: summary }),
    );
    expect(html).toContain("€15.00, paid (disputed)");
    expect(html).toContain(
      "€25.00 can be refunded: €0.00 from the second charge, which is refunded first, then €25.00 from the captured hold. The second charge is under an open dispute: its money is with the bank, so it cannot be refunded from here.",
    );
    const all = await refundAction(
      {},
      form({
        paymentId: p.id,
        reason: "Goodwill",
        full: "on",
        requestId: "refund-form-0011",
      }),
    );
    expect(all).toMatchObject({
      ok: true,
      message: "Refunded €25.00 (2500 minor units).",
    });
    expect(stripe.intent(rest.paymentIntentId!)!.refunded).toBe(0);
    expect(stripe.intent(p.paymentIntentId!)!.refunded).toBe(2500);
  });

  it("a bill above the limit whose second charge was refused shows the two parts on their own lines", async () => {
    const g = await charging({ later: "declined" });
    const p = await billed(g, 90);
    signIn("admin");
    const [summary] = (await lookupPaymentAction({}, form({ paymentId: p.id })))
      .payments!;
    const html = renderToStaticMarkup(
      createElement(PaymentFacts, { p: summary }),
    );
    expect(html).toContain("<dt>Not charged</dt><dd>€65.00</dd>");
    expect(html).toContain("<dt>Above the session limit</dt><dd>€15.00</dd>");
    expect(html).toContain("<dt>Second charge not paid</dt><dd>€50.00</dd>");
    expect(html).toContain(
      "€50.00, not paid: declined by the bank (generic_decline); its PaymentIntent is cancelled",
    );
    expect(html).toContain("The second charge was not paid");
    expect(html).toContain("€25.00 can be refunded.");
  });

  it("guest support shows the agreement the guest ticked, with the text of its version", async () => {
    const g = await charging();
    await billed(g, 40);
    const d = (await guestChargeDetail(g.commandId, gdeps()))!;
    expect(d.agreement).toMatchObject({ version: "rest-1", maxRest: 5000 });
    expect(d.agreement!.text).toContain(
      "for the part of this session's bill above €25.00: at most €50.00, within 7 days from now.",
    );
    expect(d.payment).toMatchObject({
      rest: { amount: 1500, status: "succeeded", refunded: 0 },
    });
    expect(d.payment!.card!.deletedAt).not.toBeNull();
  });

  it("Settings counts the second charges of the last 30 days, and reconciliation has them in columns of their own", async () => {
    const g = await charging();
    await billed(g, 40);
    const other = await charging({ later: "declined" });
    await billed(other, 40);
    const summary = await guestSummary(gdeps());
    expect(summary.secondChargeBuilt).toBe(true);
    expect(summary.month).toMatchObject({
      charges: 2,
      aboveHold: 2,
      rest: [{ currency: "EUR", amount: 1500, payments: 1 }],
      borne: [
        expect.objectContaining({
          reason: "rest_refused",
          amount: 1500,
          payments: 1,
        }),
      ],
    });
    const day = new Date().toISOString().slice(0, 10);
    const report = await reconcileWithPayments(
      { from: day, to: day },
      { sessions, payments },
    );
    const total = report.totals.find((t) => t.currency === "EUR")!;
    expect(total).toMatchObject({
      cdrsPaid: 2,
      capturedAmount: 5000,
      restAmount: 1500,
      borneAmount: 1500,
      // The payment whose two charges make up its bill is no mismatch.
      amountMismatches: 1,
    });
  });

  it("Health shows a saved card that outlived its deadline, and nothing while the sweep keeps up", async () => {
    stripe.state.holdDays = 9;
    const g = await charging();
    const p = await paymentOf(g.commandId);
    const cards = async (at: Date) =>
      (await guestHealth(gdeps(at))).filter(
        (e) => e.kind === "card_past_deadline",
      );
    expect(await cards(new Date())).toEqual([]);
    const deadline = Date.parse(p.restDeadline!);
    expect(await cards(new Date(deadline + 60_000))).toEqual([]);
    // The sweep did not run, or Stripe did not answer it.
    const late = new Date(deadline + CARD_OVERDUE_MS + 1000);
    expect(await cards(late)).toEqual([
      expect.objectContaining({ commandId: g.commandId }),
    ]);
    // Stripe does not answer the delete: the card stays, and Health keeps saying so.
    noAnswer(/^\/v1\/(customers|payment_methods)\//, 100);
    await sweepPayments(pdeps(late));
    expect((await paymentOf(g.commandId)).cardDeletedAt).toBeNull();
    expect(await cards(late)).toHaveLength(1);
    stripe.state.failures.length = 0;
    await sweepPayments(pdeps(late));
    expect((await paymentOf(g.commandId)).cardDeletedAt).not.toBeNull();
    expect(await cards(late)).toEqual([]);
  });

  it("Setup says when Charge the rest is saved and the terms address is not set", () => {
    const status = {
      demo: false,
      environment: {
        stripeKey: true,
        webhookSecret: true,
        cronSecret: true,
      },
      webhook: { lastSigned: { result: "handled" }, lastRefused: null },
      job: { runs: [], sweptAt: new Date().toISOString() },
      guest: { enabled: true, appAddress: true, modeSaved: true },
    } as unknown as SetupStatus;
    const problems = (guest: SetupStatus["guest"]) =>
      guestCheck({ ...status, guest }, Date.now()).problems;
    expect(problems(status.guest).join(" ")).not.toContain("GUEST_TERMS_URL");
    expect(
      problems({ ...status.guest, termsMissing: true }).join(" "),
    ).toContain("GUEST_TERMS_URL");
  });
});
