import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAccountStoreForTests } from "@/lib/accounts/registry";
import { MemoryAccountStore } from "@/lib/accounts/store";
import { expireCommands } from "@/lib/commands/manage";
import { setPreAuthForTests } from "@/lib/commands/pre-auth";
import { setCommandStoreForTests } from "@/lib/commands/registry";
import { MemoryCommandStore } from "@/lib/commands/store";
import { resetGuestLimitsForTests } from "@/lib/guests/api";
import { GUEST_LIMITS } from "@/lib/guests/limits";
import {
  HOLD_LIMIT_REASON,
  NOT_STOPPED_ERROR,
  SESSION_LIMIT_REASON,
  stopReasonFor,
} from "@/lib/guests/limit-stop";
import { estimateCost, TARIFF_FRESH_MS } from "@/lib/guests/price";
import { guestRef } from "@/lib/guests/ref";
import { setGuestStoreForTests } from "@/lib/guests/registry";
import {
  cardStepRoute,
  getGuestChargeRoute,
  quoteRoute,
  resetGuestQuoteLimitsForTests,
  startChargeRoute,
} from "@/lib/guests/routes";
import { hashGuestSecret, newGuestSecret } from "@/lib/guests/secret";
import {
  REST_CHARGE_BUILT,
  resetGuestChargingCache,
  saveGuestSettings,
} from "@/lib/guests/settings";
import {
  cancelCardStep,
  confirmCardStep,
  confirmFromReturn,
  demoCardStep,
  fingerprintHash,
  guestCommandDeps,
  guestDeps,
  intentProblem,
  startGuestCharge,
  sweepGuestCharges,
  type GuestStartDeps,
  type StartInput,
} from "@/lib/guests/start";
import { MemoryGuestStore } from "@/lib/guests/store";
import { modeOptions, stopWording } from "@/lib/guests/wording";
import { setLocationStoreForTests } from "@/lib/locations/registry";
import { locationAppId } from "@/lib/locations/search";
import { MemoryLocationStore } from "@/lib/locations/store";
import { createMockCpo, type MockCpo } from "@/lib/mock-cpo";
import type { ClientOptions } from "@/lib/ocpi/client";
import { connectToCpo } from "@/lib/ocpi/handshake";
import { setPeerStoreForTests } from "@/lib/ocpi/registry";
import { MemoryPeerStore, type Peer } from "@/lib/ocpi/store";
import { CARD_CLAIM_MS, CARD_PAGE_MS } from "@/lib/payments/card-step";
import { installPaymentListeners } from "@/lib/payments/listen";
import {
  paymentDeps,
  setPaymentStoreForTests,
  setStripeForTests,
} from "@/lib/payments/registry";
import { sweepPayments } from "@/lib/payments/settle";
import { MemoryPaymentStore } from "@/lib/payments/store";
import { stripeClient, type PaymentIntent } from "@/lib/payments/stripe";
import { handleEvent } from "@/lib/payments/webhook";
import { DemoOutbox, setMailerForTests } from "@/lib/receipts/mailer";
import { setSessionStoreForTests } from "@/lib/sessions/registry";
import { MemorySessionStore } from "@/lib/sessions/store";
import { retryPendingPushes } from "@/lib/tokens/push";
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

/**
 * Guest charging, build 3: the guest start and its card step (design/guest-charging,
 * "The card step", "Start states", "Limits, blocks and abuse"; Amendment 1 sections 2,
 * 3, 7, 8 and 12; Amendment 1a section 1). Stripe and the CPO are in-process mocks:
 * nothing leaves the process.
 */
const KEY = "sk_test_mock0123456789";
const APP = "https://drive.example.test";
const client: ClientOptions = { retries: 0, timeoutMs: 500 };
const saved = { ...process.env };

let peers: MemoryPeerStore;
let tokens: MemoryTokenStore;
let locations: MemoryLocationStore;
let commands: MemoryCommandStore;
let sessions: MemorySessionStore;
let payments: MemoryPaymentStore;
let guests: MemoryGuestStore;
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
  payments = new MemoryPaymentStore();
  guests = new MemoryGuestStore();
  guests.links = {
    command: (id) => commands.commands.get(id),
    paymentStatus: (id) =>
      [...payments.payments.values()].find((p) => p.commandId === id)?.status,
    tokenActive: (id) => tokens.tokens.get(id)?.status === "active",
  };
  tokens.guestPushPeer = (tokenId) => {
    const c = [...guests.charges.values()].find((x) => x.tokenId === tokenId);
    return c?.tokenPushAt
      ? (commands.commands.get(c.commandId)?.peerId ?? null)
      : null;
  };
  setPeerStoreForTests(peers);
  setTokenStoreForTests(tokens);
  setLocationStoreForTests(locations);
  setCommandStoreForTests(commands);
  setSessionStoreForTests(sessions);
  setAccountStoreForTests(new MemoryAccountStore());
  setPaymentStoreForTests(payments);
  setGuestStoreForTests(guests);
  setMailerForTests(new DemoOutbox());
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
  await saveGuestSettings(
    { rev: 0, mode: "stop_at_hold", limitMultiple: 3, actor: "admin:test" },
    guests,
  );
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
  setPaymentStoreForTests(undefined);
  setGuestStoreForTests(undefined);
  setMailerForTests(undefined);
  setStripeForTests(undefined);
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

/** The deps of the guest start, at `at` (default now). */
const gdeps = (at?: Date): GuestStartDeps => ({
  ...guestDeps(paymentDeps("test")),
  guests,
  ...(at ? { now: () => at } : {}),
});

async function newGuest() {
  const secret = newGuestSecret();
  const guest = await guests.createGuest({
    secretHash: hashGuestSecret(secret),
    clientHash: null,
    now: new Date().toISOString(),
  });
  return { guest, secret };
}

let seq = 0;
const requestId = () => `greq-${String(++seq).padStart(6, "0")}`;

const startInput = (
  guestId: string,
  over: Partial<StartInput> = {},
): StartInput => ({
  guestId,
  requestId: requestId(),
  locationId: LOC1(),
  evseUid: "LOC1-1",
  connectorId: "1",
  shown: { mode: "stop_at_hold", limitMultiple: 3 },
  kind: "checkout",
  clientHash: null,
  ...over,
});

/** A guest presses "Continue to card": the first step, which must succeed. */
async function tap(over: Partial<StartInput> = {}, guestId?: string) {
  const id = guestId ?? (await newGuest()).guest.id;
  const r = await startGuestCharge(startInput(id, over), gdeps());
  if (!r.ok) throw new Error(`refused: ${r.code} ${r.message}`);
  return { guestId: id, ...r, commandId: r.charge.id };
}

/** A Stripe event, through the webhook's handler. */
let evt = 0;
const webhook = (type: string, object: unknown) =>
  handleEvent(
    {
      id: `evt_${++evt}guest`,
      type,
      data: { object: object as Record<string, unknown> },
    },
    paymentDeps("webhook"),
  );

const cardStepIdOf = async (commandId: string) =>
  (await guests.getChargeById(commandId))!.cardStepId!;
const paymentOf = async (commandId: string) =>
  (await payments.getByCommand(commandId))!;
const commandOf = async (commandId: string) => (await commands.get(commandId))!;
const starts = () =>
  cpo.state.commands.filter((c) => c.type === "START_SESSION");
const nothingCreated = () => {
  expect(commands.commands.size).toBe(0);
  expect(payments.payments.size).toBe(0);
  expect(guests.charges.size).toBe(0);
  expect(stripe.callsTo(/^\/v1\//)).toEqual([]);
};

/** The guest pays on Stripe's page and the hold's event comes. */
async function pays(commandId: string, fingerprint = "fpSampleCard0001") {
  const pi = stripe.guestPays(await cardStepIdOf(commandId), { fingerprint });
  await webhook("payment_intent.amount_capturable_updated", pi);
  return pi as unknown as PaymentIntent;
}

describe("refused before the card: nothing is created or held", () => {
  it("off: GUEST_CHARGING unset, or no settlement mode saved (G4)", async () => {
    const { guest } = await newGuest();
    delete process.env.GUEST_CHARGING;
    expect(await startGuestCharge(startInput(guest.id), gdeps())).toMatchObject(
      { ok: false, status: 404, code: "off" },
    );
    process.env.GUEST_CHARGING = "on";
    guests.settings = { ...guests.settings, settlementMode: null };
    expect(await startGuestCharge(startInput(guest.id), gdeps())).toMatchObject(
      { ok: false, status: 404, code: "off" },
    );
    nothingCreated();
  });

  it("Charge the rest is unlocked, and a start without the ticked agreement is refused, with no payment, Customer or hold", async () => {
    expect(REST_CHARGE_BUILT).toBe(true);
    process.env.GUEST_TERMS_URL = "https://network.example.test/terms";
    expect(
      await saveGuestSettings(
        { rev: 1, mode: "charge_rest", limitMultiple: 3, actor: "admin:a" },
        guests,
      ),
    ).toMatchObject({ ok: true });
    const { guest } = await newGuest();
    const shown = { mode: "charge_rest", limitMultiple: 3 };
    // No agreement, a box not ticked, and a version this server does not have.
    for (const [agreement, code] of [
      [undefined, "agreement_required"],
      [{ version: "rest-1", agreed: false }, "agreement_required"],
      [{ version: "rest-0", agreed: true }, "settings_changed"],
    ] as const)
      expect(
        await startGuestCharge(
          startInput(guest.id, { shown, agreement }),
          gdeps(),
        ),
      ).toMatchObject({ ok: false, code });
    nothingCreated();
    expect(stripe.state.customers.size).toBe(0);
  });

  it("Charge the rest is refused while the network's terms address is not set", async () => {
    delete process.env.GUEST_TERMS_URL;
    guests.settings = { ...guests.settings, settlementMode: "charge_rest" };
    const { guest } = await newGuest();
    expect(
      await startGuestCharge(
        startInput(guest.id, {
          shown: { mode: "charge_rest", limitMultiple: 3 },
          agreement: { version: "rest-1", agreed: true },
        }),
        gdeps(),
      ),
    ).toMatchObject({ ok: false, status: 503, code: "not_set_up" });
    nothingCreated();
    expect(stripe.state.customers.size).toBe(0);
  });

  it("settings_changed: the mode or the limit the guest was shown is not the saved one", async () => {
    const { guest } = await newGuest();
    for (const shown of [
      { mode: "cover_rest", limitMultiple: 3 },
      { mode: "stop_at_hold", limitMultiple: 4 },
      { mode: undefined, limitMultiple: undefined },
    ])
      expect(
        await startGuestCharge(startInput(guest.id, { shown }), gdeps()),
      ).toMatchObject({ ok: false, status: 409, code: "settings_changed" });
    nothingCreated();
  });

  it("paused: the payment sweep has not run in 5 minutes", async () => {
    payments.sweptAt = new Date(Date.now() - 6 * 60_000).toISOString();
    const { guest } = await newGuest();
    expect(await startGuestCharge(startInput(guest.id), gdeps())).toMatchObject(
      { ok: false, status: 503, code: "paused" },
    );
    nothingCreated();
  });

  it("not set up: no Stripe key, or no app address for the web's return", async () => {
    const { guest } = await newGuest();
    setStripeForTests(null);
    expect(await startGuestCharge(startInput(guest.id), gdeps())).toMatchObject(
      { ok: false, code: "not_set_up" },
    );
    setStripeForTests(stripeClient(KEY, { retryDelayMs: 0 }));
    delete process.env.DRIVER_APP_URL;
    expect(await startGuestCharge(startInput(guest.id), gdeps())).toMatchObject(
      { ok: false, code: "not_set_up" },
    );
    nothingCreated();
  });

  it("currency: HOLD_AMOUNTS has none for the tariff's currency", async () => {
    process.env.HOLD_AMOUNTS = "USD:2500";
    const { guest } = await newGuest();
    expect(await startGuestCharge(startInput(guest.id), gdeps())).toMatchObject(
      { ok: false, code: "currency" },
    );
    nothingCreated();
  });

  it("no price: a connector without a published tariff is refused (decision 7)", async () => {
    // The operator drops the tariff; the pull right before the start sees it.
    const loc = cpo.state.locations.find((l) => l.id === "LOC1")!;
    for (const e of loc.evses!) for (const c of e.connectors) c.tariff_ids = [];
    await locations.saveLocations(
      one.id,
      cpo.state.locations,
      new Date().toISOString(),
    );
    const { guest } = await newGuest();
    expect(await startGuestCharge(startInput(guest.id), gdeps())).toMatchObject(
      { ok: false, status: 409, code: "no_price" },
    );
    nothingCreated();
  });

  it("pulls the operator's tariff right before, at most every 5 minutes, and refuses when the pull fails", async () => {
    const pulls = () =>
      cpo.state.requests.filter((r) => r.path === "/ocpi/2.2.1/tariffs").length;
    const { guest } = await newGuest();
    // The first start pulls (its pages); a second within 5 minutes reuses it.
    expect(pulls()).toBe(0);
    const first = await tap({}, guest.id);
    const pulled = pulls();
    expect(pulled).toBeGreaterThan(0);
    await cancelCardStep(guest.id, first.commandId, gdeps());
    await tap({}, guest.id).then((r) =>
      cancelCardStep(guest.id, r.commandId, gdeps()),
    );
    expect(pulls()).toBe(pulled);
    // Later, with the operator down: the price is not known to be current.
    const later = new Date(Date.now() + TARIFF_FRESH_MS + 60_000);
    await payments.markSwept(later.toISOString());
    cpo.failNext(5, 503);
    const before = commands.commands.size;
    expect(
      await startGuestCharge(startInput(guest.id), gdeps(later)),
    ).toMatchObject({ ok: false, status: 503, code: "price_unconfirmed" });
    expect(commands.commands.size).toBe(before);
  });

  it("blocked: a blocked guest or client", async () => {
    const { guest } = await newGuest();
    await guests.block({
      kind: "guest",
      subject: guest.id,
      reason: "admin",
      paymentId: null,
      actor: "admin:a",
    });
    expect(await startGuestCharge(startInput(guest.id), gdeps())).toMatchObject(
      { ok: false, status: 403, code: "blocked" },
    );
    const other = (await newGuest()).guest;
    const client = "clientHashSample0001";
    await guests.block({
      kind: "client",
      subject: client,
      reason: "admin",
      paymentId: null,
      actor: "admin:a",
    });
    expect(
      await startGuestCharge(
        startInput(other.id, { clientHash: client }),
        gdeps(),
      ),
    ).toMatchObject({ ok: false, code: "blocked" });
    nothingCreated();
  });

  it("limits: card steps per guest an hour, declined or abandoned a day, and the circuit breaker", async () => {
    const { guest } = await newGuest();
    for (let i = 0; i < GUEST_LIMITS.guestHour; i++) {
      const r = await tap({}, guest.id);
      await cancelCardStep(guest.id, r.commandId, gdeps());
    }
    expect(await startGuestCharge(startInput(guest.id), gdeps())).toMatchObject(
      { ok: false, status: 429, code: "limit" },
    );
    // Declined or abandoned steps: 5 a day, then a pause.
    const g2 = (await newGuest()).guest;
    for (let i = 0; i < GUEST_LIMITS.failedDay; i++) {
      const r = await tap({}, g2.id);
      await commands.transition(
        r.commandId,
        ["claimed"],
        { status: "hold_failed" },
        new Date().toISOString(),
      );
      await guests.updateCharge(
        r.commandId,
        {
          endReason: "card_step_expired",
          cardStepEndedAt: new Date().toISOString(),
        },
        new Date().toISOString(),
      );
    }
    expect(
      (
        await guests.startCounts({
          now: new Date().toISOString(),
          guestId: g2.id,
          clientHash: null,
          peerId: one.id,
          locationId: "LOC1",
          evseUid: "LOC1-1",
          connectorId: "1",
        })
      ).guestFailedDay,
    ).toBe(5);
    expect(await startGuestCharge(startInput(g2.id), gdeps())).toMatchObject({
      ok: false,
      code: "limit",
    });
    // 30 declines across all guests in 15 minutes pause guest starts.
    const c = [...guests.charges.keys()][0];
    for (let i = 0; i < GUEST_LIMITS.breakerDeclines; i++)
      await guests.recordDecline(c, new Date().toISOString());
    const g3 = (await newGuest()).guest;
    expect(await startGuestCharge(startInput(g3.id), gdeps())).toMatchObject({
      ok: false,
      status: 503,
      code: "paused",
    });
  });

  it("an open charge on this device: the guest gets that one, busy", async () => {
    const first = await tap();
    const again = await startGuestCharge(startInput(first.guestId), gdeps());
    expect(again).toMatchObject({ ok: true, state: "busy" });
    if (again.ok) expect(again.charge.id).toBe(first.commandId);
    expect(commands.commands.size).toBe(1);
  });

  it("a peer that needs the push before the start but has no Tokens Receiver", async () => {
    peers.peers.get(one.id)!.guestTokenPush = true;
    peers.peers.get(one.id)!.endpoints = peers.peers
      .get(one.id)!
      .endpoints.filter((e) => e.identifier !== "tokens");
    const { guest } = await newGuest();
    expect(await startGuestCharge(startInput(guest.id), gdeps())).toMatchObject(
      { ok: false, code: "not_available" },
    );
    nothingCreated();
  });
});

describe("the card page open", () => {
  it("claims the command for 10 minutes and a minute, inserts the payment pending with its mode and limit, and opens Stripe's hosted page", async () => {
    const t0 = Date.now();
    const r = await tap({ email: " guest@example.com " });
    expect(r.state).toBe("created");
    const c = await commandOf(r.commandId);
    expect(c).toMatchObject({
      status: "claimed",
      driverRef: guestRef(r.guestId),
    });
    expect(Date.parse(c.deadlineAt) - t0).toBeGreaterThanOrEqual(
      CARD_CLAIM_MS - 1000,
    );
    expect(CARD_CLAIM_MS).toBe(CARD_PAGE_MS + 60_000);
    expect(CARD_PAGE_MS).toBe(10 * 60_000);
    expect(await paymentOf(r.commandId)).toMatchObject({
      status: "pending",
      currency: "EUR",
      holdAmount: 2500,
      settlementMode: "stop_at_hold",
      limitAmount: 7500,
      paymentIntentId: null,
    });
    const charge = (await guests.getChargeById(r.commandId))!;
    expect(charge.email).toBe("guest@example.com");
    expect(charge.consentAt).not.toBeNull();
    expect(charge.priceShown).toMatchObject({
      tariff_id: "DC_FAST",
      currency: "EUR",
      hold_amount: 2500,
      settlement_mode: "stop_at_hold",
      limit_amount: 7500,
    });
    // The hosted page: payment mode, cards only, manual capture, our IDs, no Customer.
    expect(r.cardStep).toMatchObject({
      kind: "checkout",
      url: expect.stringMatching(/^https:\/\/checkout\.stripe\.com\//),
    });
    const [create] = stripe.callsTo(/^\/v1\/checkout\/sessions$/);
    const p = create.params;
    expect(create.key).toBe(`emsp:${r.commandId}:card-step`);
    expect(p.get("mode")).toBe("payment");
    expect(p.get("payment_method_types[0]")).toBe("card");
    expect(p.has("payment_method_types[1]")).toBe(false);
    expect(p.get("payment_intent_data[capture_method]")).toBe("manual");
    expect(p.get("payment_intent_data[metadata][command_id]")).toBe(
      r.commandId,
    );
    expect(p.get("payment_intent_data[metadata][payment_id]")).toBe(
      (await paymentOf(r.commandId)).id,
    );
    expect(p.has("customer")).toBe(false);
    expect(p.has("payment_intent_data[setup_future_usage]")).toBe(false);
    expect(p.get("customer_email")).toBe("guest@example.com");
    expect(p.get("line_items[0][price_data][unit_amount]")).toBe("2500");
    expect(p.get("line_items[0][price_data][product_data][name]")).toMatch(
      /^Hold for charging at /,
    );
    expect(p.get("custom_text[submit][message]")).toMatch(/hold of €25\.00/);
    expect(p.get("success_url")).toBe(`${APP}/c/${r.commandId}?card=return`);
    expect(p.get("cancel_url")).toBe(`${APP}/c/${r.commandId}?card=back`);
    expect(Number(p.get("expires_at")) * 1000 - t0).toBeGreaterThan(
      30 * 60_000,
    );
    // Nothing was sent to the charger, and nothing is held.
    expect(starts()).toEqual([]);
  });

  it("the same request ID replays it: the same command and card step, nothing made twice", async () => {
    const { guest } = await newGuest();
    const input = startInput(guest.id);
    const a = await startGuestCharge(input, gdeps());
    const b = await startGuestCharge(input, gdeps());
    expect(a).toMatchObject({ ok: true, state: "created" });
    expect(b).toMatchObject({ ok: true, state: "replayed" });
    if (a.ok && b.ok) {
      expect(b.charge.id).toBe(a.charge.id);
      expect(b.cardStep).toEqual(a.cardStep);
    }
    expect(stripe.callsTo(/^\/v1\/checkout\/sessions$/)).toHaveLength(1);
    expect(payments.payments.size).toBe(1);
  });

  it("phones get an unconfirmed manual-capture PaymentIntent for the PaymentSheet", async () => {
    const r = await tap({ kind: "sheet" });
    expect(r.cardStep).toMatchObject({
      kind: "sheet",
      id: expect.stringMatching(/^pi_/),
      clientSecret: expect.stringMatching(/_secret_/),
      publishableKey: "pk_test_mock0123",
    });
    const [create] = stripe.callsTo(/^\/v1\/payment_intents$/);
    expect(create.key).toBe(`emsp:${r.commandId}:card-step`);
    expect(create.params.get("capture_method")).toBe("manual");
    expect(create.params.has("confirm")).toBe(false);
    expect(create.params.has("customer")).toBe(false);
  });

  it("Stripe not answering when the card step is opened ends the start, nothing held", async () => {
    stripe.state.failures.push({
      path: /^\/v1\/checkout\/sessions$/,
      kind: "500",
      times: 2,
    });
    const r = await tap();
    expect(r.cardStep).toBeNull();
    expect(r.charge.state).toBe("ended");
    expect(await commandOf(r.commandId)).toMatchObject({
      status: "hold_failed",
    });
    expect((await commandOf(r.commandId)).error).toMatch(
      /^\[card_step_failed\]/,
    );
    expect((await paymentOf(r.commandId)).status).toBe("failed");
  });
});

describe("declines at the card step", () => {
  it("a decline leaves it open; the third closes it: hold_failed, failed, card_declined", async () => {
    const r = await tap();
    const cs = await cardStepIdOf(r.commandId);
    await webhook("payment_intent.payment_failed", stripe.guestDeclined(cs));
    expect((await commandOf(r.commandId)).status).toBe("claimed");
    expect((await guests.getChargeById(r.commandId))!.declines).toBe(1);
    await webhook("payment_intent.payment_failed", stripe.guestDeclined(cs));
    await webhook("payment_intent.payment_failed", stripe.guestDeclined(cs));
    const c = await commandOf(r.commandId);
    expect(c.status).toBe("hold_failed");
    expect(c.error).toMatch(/^\[card_declined\]/);
    expect((await paymentOf(r.commandId)).status).toBe("failed");
    const charge = (await guests.getChargeById(r.commandId))!;
    expect(charge.endReason).toBe("card_declined");
    expect(charge.cardStepEndedAt).not.toBeNull();
    expect(stripe.guestCheckout(cs)!.status).toBe("expired");
    expect(starts()).toEqual([]);
  });
});

describe("held, starting", () => {
  it("the hold's event: payment held, then START_SESSION once with the charge's own token", async () => {
    const r = await tap();
    const pi = await pays(r.commandId);
    const p = await paymentOf(r.commandId);
    expect(p).toMatchObject({
      status: "held",
      paymentIntentId: pi.id,
      authorizedAmount: 2500,
    });
    expect(starts()).toHaveLength(1);
    const body = starts()[0].body as {
      token: { uid: string; type: string; whitelist: string };
      authorization_reference: string;
    };
    const charge = (await guests.getChargeById(r.commandId))!;
    const token = (await tokens.getTokenById(charge.tokenId))!;
    expect(body.token).toMatchObject({
      uid: token.uid,
      type: "AD_HOC_USER",
      whitelist: "NEVER",
    });
    const c = await commandOf(r.commandId);
    expect(body.authorization_reference).toBe(c.authorizationReference);
    expect(c.status).toBe("accepted");
    expect(c.holdRef).toBe(p.id);
    expect(charge.cardStepEndedAt).not.toBeNull();
    expect(charge.fingerprintHash).toBe(fingerprintHash("fpSampleCard0001"));
    // The event again, and the return: nothing more.
    await webhook("payment_intent.amount_capturable_updated", pi);
    await confirmFromReturn(r.guestId, r.commandId, gdeps());
    expect(starts()).toHaveLength(1);
  });

  it("checking: back before we know, then the page confirms", async () => {
    const r = await tap();
    stripe.state.failures.push({
      path: /^\/v1\/checkout\/sessions\/cs_/,
      kind: "500",
      times: 2,
    });
    stripe.guestPays(await cardStepIdOf(r.commandId));
    const first = await confirmFromReturn(r.guestId, r.commandId, gdeps());
    expect(first).toMatchObject({ ok: true, checking: true });
    if (first.ok) expect(first.charge.state).toBe("card_step");
    const second = await confirmFromReturn(r.guestId, r.commandId, gdeps());
    if (second.ok) expect(second.charge.state).toBe("starting");
    expect(starts()).toHaveLength(1);
  });

  it("a completed Checkout Session's event confirms it too", async () => {
    const r = await tap();
    const cs = await cardStepIdOf(r.commandId);
    stripe.guestPays(cs);
    await webhook("checkout.session.completed", {
      ...stripe.guestCheckout(cs),
      object: "checkout.session",
    });
    expect((await paymentOf(r.commandId)).status).toBe("held");
    expect(starts()).toHaveLength(1);
  });

  it("phones: the sheet confirms the PaymentIntent, and its event starts the charge", async () => {
    const r = await tap({ kind: "sheet" });
    await pays(r.commandId);
    expect((await paymentOf(r.commandId)).status).toBe("held");
    expect(starts()).toHaveLength(1);
  });
});

describe("races between the webhook, the return and the sweep send exactly one START_SESSION", () => {
  it("all three at once", async () => {
    for (let round = 0; round < 5; round++) {
      const r = await tap();
      const pi = stripe.guestPays(await cardStepIdOf(r.commandId));
      const before = starts().length;
      await Promise.all([
        webhook("payment_intent.amount_capturable_updated", pi),
        confirmFromReturn(r.guestId, r.commandId, gdeps()),
        sweepGuestCharges(gdeps()),
        confirmCardStep(r.commandId, gdeps(), "return"),
      ]);
      expect(starts().length - before).toBe(1);
      expect((await paymentOf(r.commandId)).status).toBe("held");
      // End this charge so the next round's guest may start.
      await cpo.sendCommandResult("FAILED");
    }
  });

  it("a cancel racing a confirm: at most one start; if the cancel won, the hold is cancelled", async () => {
    for (let round = 0; round < 5; round++) {
      const r = await tap();
      const pi = stripe.guestPays(await cardStepIdOf(r.commandId));
      const before = starts().length;
      await Promise.all([
        cancelCardStep(r.guestId, r.commandId, gdeps()),
        webhook("payment_intent.amount_capturable_updated", pi),
      ]);
      const sent = starts().length - before;
      expect(sent).toBeLessThanOrEqual(1);
      const c = await commandOf(r.commandId);
      if (sent === 0) {
        expect(c.status).toBe("hold_failed");
        expect(stripe.intent(pi.id as string)!.status).toBe("canceled");
        expect(["failed", "released"]).toContain(
          (await paymentOf(r.commandId)).status,
        );
      } else {
        expect(c.status).not.toBe("hold_failed");
        expect(stripe.intent(pi.id as string)!.status).toBe("requires_capture");
        await cpo.sendCommandResult("FAILED");
      }
    }
  });
});

describe("no start without a hold", () => {
  it("a return while the card step is open sends nothing", async () => {
    const r = await tap();
    const out = await confirmFromReturn(r.guestId, r.commandId, gdeps());
    if (out.ok) expect(out.charge.state).toBe("card_step");
    expect(await confirmCardStep(r.commandId, gdeps(), "sweep")).toBe(
      "waiting",
    );
    expect(starts()).toEqual([]);
    expect((await paymentOf(r.commandId)).status).toBe("pending");
  });

  it("a hold that is not exactly ours is refused and cancelled: amount, currency, IDs, capture method", async () => {
    const p = {
      id: "p1",
      commandId: "c1",
      holdAmount: 2500,
      currency: "EUR",
    } as Parameters<typeof intentProblem>[1];
    const pi = {
      status: "requires_capture",
      capture_method: "manual",
      amount: 2500,
      amount_capturable: 2500,
      currency: "eur",
      metadata: { payment_id: "p1", command_id: "c1" },
    } as unknown as PaymentIntent;
    expect(intentProblem(pi, p)).toBeNull();
    for (const bad of [
      { status: "requires_payment_method" },
      { capture_method: "automatic" },
      { amount: 2400, amount_capturable: 2400 },
      { currency: "usd" },
      { metadata: { payment_id: "p2", command_id: "c1" } },
      { metadata: { payment_id: "p1", command_id: "c2" } },
    ])
      expect(
        intentProblem({ ...pi, ...bad } as PaymentIntent, p),
      ).not.toBeNull();
    // End to end: a hold for another amount.
    const r = await tap();
    const cs = await cardStepIdOf(r.commandId);
    stripe.guestPays(cs, {});
    const intent = stripe.intent(stripe.guestCheckout(cs)!.payment_intent!)!;
    Object.assign(intent, { amount: 100, amount_capturable: 100 });
    await confirmFromReturn(r.guestId, r.commandId, gdeps());
    expect(starts()).toEqual([]);
    expect((await commandOf(r.commandId)).status).toBe("hold_failed");
    expect(intent.status).toBe("canceled");
    expect((await paymentOf(r.commandId)).status).toBe("failed");
  });

  it("the return address carries nothing the server trusts: only what Stripe says", async () => {
    const r = await tap();
    // The guest comes back to ?card=return without paying.
    const res = await cardStepRoute(
      new Request(
        `https://emsp.example.test/api/v1/guest/charges/${r.commandId}/card-step/confirm`,
        {
          method: "POST",
          headers: {
            Authorization: `Guest ${await secretOf(r.guestId)}`,
          },
        },
      ),
      r.commandId,
      "confirm",
      { store: guests, start: gdeps() },
    );
    expect(res.status).toBe(200);
    expect(starts()).toEqual([]);
  });
});

/** A guest's secret, for the routes: a new one for an existing guest. */
async function secretOf(guestId: string) {
  const secret = newGuestSecret();
  guests.guests.get(guestId)!.secretHash = hashGuestSecret(secret);
  return secret;
}

describe("abandoned, cancelled, late", () => {
  it("abandoned: the minute sweep asks Stripe, then ends it after 10 minutes: card_step_expired", async () => {
    const r = await tap();
    const cs = await cardStepIdOf(r.commandId);
    expect((await sweepGuestCharges(gdeps())).ended).toBe(0);
    const later = new Date(Date.now() + CARD_PAGE_MS + 5_000);
    await payments.markSwept(later.toISOString());
    expect((await sweepGuestCharges(gdeps(later))).ended).toBe(1);
    const c = await commandOf(r.commandId);
    expect(c.status).toBe("hold_failed");
    expect(c.error).toMatch(/^\[card_step_expired\]/);
    expect((await paymentOf(r.commandId)).status).toBe("failed");
    expect(stripe.guestCheckout(cs)!.status).toBe("expired");
    expect((await guests.getChargeById(r.commandId))!.endReason).toBe(
      "card_step_expired",
    );
    // The token ended with it.
    const charge = (await guests.getChargeById(r.commandId))!;
    expect((await tokens.getTokenById(charge.tokenId))!.status).toBe("expired");
  });

  it("a timeout first asks Stripe: a hold that came in time starts the charge", async () => {
    const r = await tap();
    stripe.guestPays(await cardStepIdOf(r.commandId));
    // The webhook never came; the page is over but the claim is not.
    const later = new Date(Date.now() + CARD_PAGE_MS + 5_000);
    await payments.markSwept(later.toISOString());
    expect((await sweepGuestCharges(gdeps(later))).confirmed).toBe(1);
    expect(starts()).toHaveLength(1);
  });

  it("today's expiry of an overdue claimed command ends a card step as hold_failed and closes it", async () => {
    const r = await tap();
    const cs = await cardStepIdOf(r.commandId);
    const later = new Date(Date.now() + CARD_CLAIM_MS + 5_000);
    // The cron route's command expiry, with the payments' release hook.
    await expireCommands(guestCommandDeps(gdeps(later)));
    const c = await commandOf(r.commandId);
    expect(c.status).toBe("hold_failed");
    expect(c.error).toMatch(/^\[card_step_expired\]/);
    expect((await paymentOf(r.commandId)).status).toBe("failed");
    expect(stripe.guestCheckout(cs)!.status).toBe("expired");
  });

  it("cancelled: the guest's cancel ends it, releases any hold, and never starts a charge", async () => {
    const r = await tap();
    const out = await cancelCardStep(r.guestId, r.commandId, gdeps());
    expect(out).toMatchObject({ ok: true });
    const c = await commandOf(r.commandId);
    expect(c.error).toMatch(/^\[card_step_cancelled\]/);
    expect((await paymentOf(r.commandId)).status).toBe("failed");
    // A hold that arrives after the end is cancelled by the orphan rule.
    const pi = stripe.guestPays(await cardStepIdOf(r.commandId));
    await webhook("payment_intent.amount_capturable_updated", pi);
    expect(stripe.intent(pi.id as string)!.status).toBe("canceled");
    expect(starts()).toEqual([]);
  });

  it("cancel after the start: only a stop applies", async () => {
    const r = await tap();
    await pays(r.commandId);
    expect(await cancelCardStep(r.guestId, r.commandId, gdeps())).toMatchObject(
      { ok: false, status: 409, code: "started" },
    );
  });

  it("held, then not startable: late, blocked card, sweep stale, location gone; nothing is sent and the hold is cancelled", async () => {
    const cases: [string, () => Promise<Date | undefined>][] = [
      [
        "late",
        async () => {
          const later = new Date(Date.now() + CARD_CLAIM_MS + 1000);
          await payments.markSwept(later.toISOString());
          return later;
        },
      ],
      [
        "blocked",
        async () => {
          await guests.block({
            kind: "card",
            subject: fingerprintHash("fpBlockedCard001"),
            reason: "admin",
            paymentId: null,
            actor: "admin:a",
          });
          return undefined;
        },
      ],
      [
        "stale",
        async () => {
          payments.sweptAt = new Date(Date.now() - 10 * 60_000).toISOString();
          return undefined;
        },
      ],
      [
        "gone",
        async () => {
          const held = (await locations.getLocation({
            peerId: one.id,
            countryCode: "ZZ",
            partyId: "MCK",
            id: "LOC1",
          }))!;
          await locations.saveLocations(
            one.id,
            [
              {
                ...held.location,
                publish: false,
                last_updated: new Date(Date.now() + 1000).toISOString(),
              },
            ],
            new Date().toISOString(),
          );
          return undefined;
        },
      ],
    ];
    for (const [name, arrange] of cases) {
      await payments.markSwept(new Date().toISOString());
      const r = await tap();
      const pi = stripe.guestPays(await cardStepIdOf(r.commandId), {
        fingerprint:
          name === "blocked" ? "fpBlockedCard001" : "fpOk00000000001",
      });
      const at = await arrange();
      await confirmCardStep(r.commandId, gdeps(at), "return");
      const c = await commandOf(r.commandId);
      expect(c.status, name).toBe("hold_failed");
      expect(c.error, name).toMatch(
        name === "blocked" ? /^\[card_blocked\]/ : /^\[not_startable\]/,
      );
      expect(stripe.intent(pi.id as string)!.status, name).toBe("canceled");
      expect((await paymentOf(r.commandId)).status, name).toBe("failed");
      expect(starts(), name).toEqual([]);
    }
  });
});

describe("after the start, as today", () => {
  it("the charger refused: hold released at once", async () => {
    cpo.answerCommands({ result: "REJECTED", timeout: 30 });
    const r = await tap();
    await pays(r.commandId);
    expect((await commandOf(r.commandId)).status).toBe("not_supported");
    const p = await paymentOf(r.commandId);
    expect(p.status).toBe("released");
    expect(stripe.intent(p.paymentIntentId!)!.status).toBe("canceled");
    // Its token ended at once.
    const charge = (await guests.getChargeById(r.commandId))!;
    expect((await tokens.getTokenById(charge.tokenId))!.status).toBe("expired");
  });

  it("occupied: the other guest's card step that finishes second gets the charger's answer and its hold back", async () => {
    const a = await tap();
    const b = await tap();
    await pays(a.commandId);
    await cpo.sendCommandResult("ACCEPTED");
    cpo.answerCommands({ result: "ACCEPTED", timeout: 30 });
    await pays(b.commandId, "fpSecondCard0001");
    await cpo.sendCommandResult("EVSE_OCCUPIED");
    expect((await commandOf(b.commandId)).status).toBe("failed");
    expect((await paymentOf(b.commandId)).status).toBe("released");
    expect((await paymentOf(a.commandId)).status).toBe("held");
  });

  it("no answer: timed out, the hold kept 30 minutes for a session; accepted not plugged in: the same", async () => {
    const r = await tap();
    await pays(r.commandId);
    await cpo.sendCommandResult("TIMEOUT");
    expect((await commandOf(r.commandId)).status).toBe("timed_out");
    const p = await paymentOf(r.commandId);
    expect(p.status).toBe("held");
    expect(p.releaseAfter).not.toBeNull();

    const s = await tap();
    await pays(s.commandId, "fpOtherCard00001");
    await cpo.sendCommandResult("ACCEPTED");
    expect((await commandOf(s.commandId)).status).toBe("succeeded");
    expect((await paymentOf(s.commandId)).releaseAfter).not.toBeNull();
  });
});

/** A guest charge that started and has a running session at the mock CPO. */
async function charging(over: Partial<StartInput> = {}) {
  const r = await tap(over);
  await pays(r.commandId);
  await cpo.sendCommandResult("ACCEPTED");
  const session = cpo.sessionForCommand({ id: `GS-${seq}`, at: new Date() });
  await cpo.putSession(session, { push: true });
  return { ...r, session };
}

const stops = () => cpo.state.commands.filter((c) => c.type === "STOP_SESSION");

describe("the stop near the hold (decision 6) and the session limit", () => {
  it("Stop at the hold: a reported cost at 90% of the hold asks the charger to stop; asked again every 5 minutes, three times in all", async () => {
    const g = await charging();
    expect(stops()).toEqual([]);
    // 22.00 incl. VAT: under 90% of 25.00.
    await cpo.putSession(
      { ...g.session, kwh: 30, total_cost: { excl_vat: 18.18, incl_vat: 22 } },
      { push: true },
    );
    expect(stops()).toEqual([]);
    await cpo.putSession(
      { ...g.session, kwh: 31, total_cost: { excl_vat: 18.6, incl_vat: 22.5 } },
      { push: true },
    );
    expect(stops()).toHaveLength(1);
    const p = await paymentOf(g.commandId);
    expect(p.stopReason).toBe(HOLD_LIMIT_REASON);
    // The hold was never raised.
    expect(p.authorizedAmount).toBe(2500);
    expect(stripe.callsTo(/increment_authorization/)).toEqual([]);
    // Still running: asked again after 5 minutes, and only then.
    await sweepGuestCharges(gdeps());
    expect(stops()).toHaveLength(1);
    for (const min of [6, 12]) {
      const at = new Date(Date.now() + min * 60_000);
      await sweepGuestCharges(gdeps(at));
    }
    expect(stops()).toHaveLength(3);
    // Then for a person.
    await sweepGuestCharges(gdeps(new Date(Date.now() + 18 * 60_000)));
    expect(stops()).toHaveLength(3);
    expect((await paymentOf(g.commandId)).error).toBe(NOT_STOPPED_ERROR);
  });

  it("A7 (i): a session that reports no cost is stopped on the estimate at the price shown", async () => {
    const g = await charging();
    // 0.59/kWh + 21% VAT = 0.7139/kWh: 31.6 kWh is about 22.56, over 90% of 25.00.
    await cpo.putSession({ ...g.session, kwh: 31.6 }, { push: true });
    expect(stops()).toHaveLength(1);
    expect((await paymentOf(g.commandId)).stopReason).toBe(HOLD_LIMIT_REASON);
  });

  it("the estimate is energy and time at the shown tariff", () => {
    const shown = {
      tariff: cpo.state.tariffs.find((t) => t.id === "DC_FAST"),
      time_zone: "Europe/Amsterdam",
    };
    const start = new Date("2026-12-04T10:00:00Z");
    expect(
      estimateCost(
        shown,
        { start_date_time: start.toISOString(), kwh: 10, currency: "EUR" },
        new Date(start.getTime() + 20 * 60_000),
      ),
    ).toBe(714);
    expect(
      estimateCost(
        shown,
        { start_date_time: start.toISOString(), kwh: 10, currency: "USD" },
        start,
      ),
    ).toBeNull();
  });

  it("the session limit: 90% of the limit in every mode, and 24 hours whatever the cost", () => {
    const now = new Date("2026-12-04T12:00:00Z");
    const started = new Date(now.getTime() - 60_000).toISOString();
    const cover = {
      settlementMode: "cover_rest" as const,
      holdAmount: 2500,
      limitAmount: 7500,
    };
    // Cover the rest never stops near the hold.
    expect(
      stopReasonFor(cover, { minor: 2400, reported: true }, started, now),
    ).toBeNull();
    expect(
      stopReasonFor(cover, { minor: 6750, reported: false }, started, now),
    ).toBe(SESSION_LIMIT_REASON);
    expect(
      stopReasonFor(
        cover,
        null,
        new Date(now.getTime() - 24 * 3_600_000).toISOString(),
        now,
      ),
    ).toBe(SESSION_LIMIT_REASON);
    const stop = { ...cover, settlementMode: "stop_at_hold" as const };
    expect(
      stopReasonFor(stop, { minor: 2250, reported: false }, started, now),
    ).toBe(HOLD_LIMIT_REASON);
    // Under (ii) the estimate alone would not stop near the hold.
    expect(
      stopReasonFor(
        stop,
        { minor: 2250, reported: false },
        started,
        now,
        "refuse",
      ),
    ).toBeNull();
  });

  it("24 hours: the minute sweep stops a session that sends nothing", async () => {
    const g = await charging();
    await sweepGuestCharges(gdeps(new Date(Date.now() + 24 * 3_600_000)));
    expect(stops()).toHaveLength(1);
    expect((await paymentOf(g.commandId)).stopReason).toBe(
      SESSION_LIMIT_REASON,
    );
  });
});

describe("settlement by mode, and automatic card blocks (decision 12)", () => {
  async function billed(g: Awaited<ReturnType<typeof charging>>, incl: number) {
    const c = cpo.cdrFor(g.session.id, {
      totalCost: { excl_vat: incl / 1.21, incl_vat: incl },
    });
    await cpo.postCdr(c, { push: true });
    return paymentOf(g.commandId);
  }

  it("a bill under the hold is captured from the CDR, the rest released", async () => {
    const g = await charging();
    const p = await billed(g, 12.34);
    expect(p).toMatchObject({
      status: "captured",
      capturedAmount: 1234,
      shortfallAmount: null,
      shortfallReason: null,
      review: null,
    });
  });

  it("Stop at the hold, above the hold, cost reported: captured at the hold, reviewed, card blocked", async () => {
    const g = await charging();
    await cpo.putSession(
      { ...g.session, kwh: 5, total_cost: { excl_vat: 3, incl_vat: 3.63 } },
      { push: true },
    );
    const p = await billed(g, 27.5);
    expect(p).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      shortfallAmount: 250,
      shortfallReason: "above_hold",
      review: "cdr_above_hold",
    });
    expect(
      await guests.blocked([
        { kind: "card", subject: fingerprintHash("fpSampleCard0001") },
      ]),
    ).toBe(true);
    // That card cannot start a guest charge again.
    const r = await tap();
    stripe.guestPays(await cardStepIdOf(r.commandId));
    await confirmCardStep(r.commandId, gdeps(), "return");
    expect((await commandOf(r.commandId)).error).toMatch(/^\[card_blocked\]/);
  });

  it("Stop at the hold, above the hold, no cost reported (A7): reviewed, never a block", async () => {
    const g = await charging();
    const p = await billed(g, 27.5);
    expect(p).toMatchObject({
      shortfallAmount: 250,
      shortfallReason: "above_hold_unreported",
      review: "cdr_above_hold",
    });
    expect(guests.blocks).toEqual([]);
  });

  it("Cover the rest: captured at the hold, the rest covered, no review, no block, no stop near the hold", async () => {
    await saveGuestSettings(
      { rev: 1, mode: "cover_rest", limitMultiple: 3, actor: "admin:test" },
      guests,
    );
    const g = await charging({
      shown: { mode: "cover_rest", limitMultiple: 3 },
    });
    await cpo.putSession(
      { ...g.session, kwh: 33, total_cost: { excl_vat: 20, incl_vat: 24.2 } },
      { push: true },
    );
    expect(stops()).toEqual([]);
    const p = await billed(g, 30);
    expect(p).toMatchObject({
      status: "captured",
      capturedAmount: 2500,
      shortfallAmount: 500,
      shortfallReason: "covered",
      review: null,
    });
    expect(guests.blocks).toEqual([]);
  });

  it("a mode change mid-charge changes nothing for that charge", async () => {
    const g = await charging();
    await saveGuestSettings(
      { rev: 1, mode: "cover_rest", limitMultiple: 5, actor: "admin:test" },
      guests,
    );
    expect(await paymentOf(g.commandId)).toMatchObject({
      settlementMode: "stop_at_hold",
      limitAmount: 7500,
    });
    const p = await billed(g, 27.5);
    expect(p.shortfallReason).toBe("above_hold_unreported");
    expect(p.review).toBe("cdr_above_hold");
  });

  it("a bill after the hold expired: nothing charged, shortfall hold_expired", async () => {
    const g = await charging();
    const p0 = await paymentOf(g.commandId);
    stripe.expire(p0.paymentIntentId!);
    await webhook(
      "payment_intent.canceled",
      stripe.intent(p0.paymentIntentId!),
    );
    const p = await billed(g, 10);
    expect(p).toMatchObject({
      status: "expired",
      review: "hold_expired",
      shortfallAmount: 1000,
      shortfallReason: "hold_expired",
    });
  });

  it("a dispute blocks the card from guest charging, in any mode", async () => {
    const g = await charging();
    await billed(g, 10);
    const p = await paymentOf(g.commandId);
    await webhook("charge.dispute.created", {
      object: "dispute",
      payment_intent: p.paymentIntentId,
    });
    expect((await paymentOf(g.commandId)).review).toBe("dispute");
    expect(guests.blocks).toEqual([
      expect.objectContaining({
        kind: "card",
        subject: fingerprintHash("fpSampleCard0001"),
        reason: "dispute",
        paymentId: p.id,
      }),
    ]);
  });
});

describe("the push before the start at a roaming hub (Amendment 1a)", () => {
  /** The mock CPO's peer, set to push guest tokens before the start. */
  function pushing() {
    const peer = peers.peers.get(one.id)!;
    peer.guestTokenPush = true;
  }

  it("no START_SESSION before an accepted push; nothing pushed without a hold (G1)", async () => {
    pushing();
    const r = await tap();
    const tokenPuts = () =>
      cpo.state.requests.filter(
        (x) => x.method === "PUT" && x.path.startsWith("/ocpi/2.2.1/tokens/"),
      );
    // The card step is open: no hold, so no push.
    await confirmFromReturn(r.guestId, r.commandId, gdeps());
    expect(tokenPuts()).toEqual([]);
    await pays(r.commandId);
    expect(tokenPuts()).toHaveLength(1);
    expect(starts()).toHaveLength(1);
    const charge = (await guests.getChargeById(r.commandId))!;
    expect(charge.tokenPushedAt).not.toBeNull();
  });

  it("a push that fails sends no START_SESSION, releases the hold and owes the invalid push", async () => {
    pushing();
    const r = await tap();
    cpo.failNext(2, 503);
    await pays(r.commandId);
    expect(starts()).toEqual([]);
    const c = await commandOf(r.commandId);
    expect(c.status).toBe("hold_failed");
    expect(c.error).toMatch(/^\[token_push_failed\]/);
    const p = await paymentOf(r.commandId);
    expect(p.status).toBe("released");
    expect(stripe.intent(p.paymentIntentId!)!.status).toBe("canceled");
    const charge = (await guests.getChargeById(r.commandId))!;
    const t = (await tokens.getTokenById(charge.tokenId))!;
    expect(t.status).toBe("expired");
    // The invalid push went to the start's peer, owed until it landed.
    const atCpo = [...cpo.state.tokens.values()].find((x) => x.uid === t.uid);
    expect(atCpo).toMatchObject({ valid: false, whitelist: "NEVER" });
    expect(tokens.pushes.size).toBe(0);
    expect(
      await retryPendingPushes({
        tokens,
        peers,
        now: () => new Date(Date.now() + 3_600_000),
        client,
      }),
    ).toEqual({ sent: 0, failed: 0, dropped: 0 });
    expect((await guests.getChargeById(r.commandId))!.endReason).toBe(
      "token_push_failed",
    );
  });

  it("a hold that ends during the push sends no START_SESSION", async () => {
    pushing();
    const r = await tap();
    const handle = cpo.handle;
    cpo.handle = async (req: Request) => {
      if (
        req.method === "PUT" &&
        new URL(req.url).pathname.includes("/tokens/")
      )
        for (const p of payments.payments.values())
          if (p.commandId === r.commandId && p.status === "held")
            p.status = "expired";
      return handle(req);
    };
    await pays(r.commandId);
    cpo.handle = handle;
    expect(
      cpo.state.requests.some(
        (x) => x.method === "PUT" && x.path.startsWith("/ocpi/2.2.1/tokens/"),
      ),
    ).toBe(true);
    expect(starts()).toEqual([]);
    const c = await commandOf(r.commandId);
    expect(c.status).toBe("hold_failed");
    expect(c.error).toMatch(/^\[not_startable\] The card hold is no longer/);
    expect((await paymentOf(r.commandId)).status).toBe("expired");
    expect((await guests.getChargeById(r.commandId))!.endReason).toBe(
      "not_startable",
    );
  });
});

describe("the demo card step cannot start a live charge", () => {
  it("the guest's own open charge, live mode: Approve is 404, nothing sent, the payment still pending", async () => {
    const r = await tap();
    const out = await demoCardStep(r.guestId, r.commandId, "approve", gdeps());
    expect(out).toMatchObject({ ok: false, status: 404 });
    expect(starts()).toEqual([]);
    expect((await commandOf(r.commandId)).status).toBe("claimed");
    expect((await paymentOf(r.commandId)).status).toBe("pending");
  });

  it("a held guest payment with no PaymentIntent never starts outside demo mode", async () => {
    const r = await tap();
    const p = await paymentOf(r.commandId);
    // As a demo hold would be recorded: held, with no Stripe PaymentIntent.
    await payments.transition(
      p.id,
      ["pending"],
      {
        status: "held",
        authorizedAmount: p.holdAmount,
        holdExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
      new Date().toISOString(),
    );
    expect(await confirmCardStep(r.commandId, gdeps(), "sweep")).toBe("ended");
    expect(starts()).toEqual([]);
    const c = await commandOf(r.commandId);
    expect(c.status).toBe("hold_failed");
    expect(c.error).toMatch(/^\[not_startable\] No card hold backs/);
    expect((await guests.getChargeById(r.commandId))!.endReason).toBe(
      "not_startable",
    );
  });
});

describe("the hold gaps on the guest path (SQD-184, SQD-185)", () => {
  it("a held guest payment whose start ended without a session is released by the sweep after 30 minutes", async () => {
    const r = await tap();
    await pays(r.commandId);
    await cpo.sendCommandResult("ACCEPTED");
    const p = await paymentOf(r.commandId);
    // The release the start queued was lost.
    payments.payments.get(p.id)!.releaseAfter = null;
    const later = new Date(Date.now() + 31 * 60_000);
    await sweepPayments({ ...paymentDeps("cron"), now: () => later });
    await sweepPayments({ ...paymentDeps("cron"), now: () => later });
    const after = await paymentOf(r.commandId);
    expect(after.status).toBe("released");
    expect(stripe.intent(p.paymentIntentId!)!.status).toBe("canceled");
  });

  it("a pending guest payment whose start ended: its card step is closed and the hold, if any, cancelled", async () => {
    const r = await tap();
    const cs = await cardStepIdOf(r.commandId);
    // The start ended while its release was lost: the payment is still pending.
    await commands.transition(
      r.commandId,
      ["claimed"],
      { status: "hold_failed", finishedAt: new Date().toISOString() },
      new Date().toISOString(),
    );
    const pi = stripe.guestPays(cs);
    expect((await paymentOf(r.commandId)).status).toBe("pending");
    expect((await sweepGuestCharges(gdeps())).closed).toBe(1);
    expect((await paymentOf(r.commandId)).status).toBe("failed");
    expect(stripe.intent(pi.id as string)!.status).toBe("canceled");
    expect(
      (await guests.getChargeById(r.commandId))!.cardStepEndedAt,
    ).not.toBeNull();
  });
});

describe("the minute sweep ends guest tokens whose charge is final (G8)", () => {
  it("covers an end that gave up or was missed, and queues its invalid push", async () => {
    const r = await tap();
    await cancelCardStep(r.guestId, r.commandId, gdeps());
    const charge = (await guests.getChargeById(r.commandId))!;
    // As if endGuestToken had given up after its compare-and-swap misses.
    const t = (await tokens.getTokenById(charge.tokenId))!;
    await tokens.updateToken(
      t.id,
      { status: "active", lastUpdated: t.lastUpdated },
      t.revision,
    );
    expect((await tokens.getTokenById(charge.tokenId))!.status).toBe("active");
    expect((await sweepGuestCharges(gdeps())).tokensEnded).toBe(1);
    expect((await tokens.getTokenById(charge.tokenId))!.status).toBe("expired");
    expect(await guests.listTokensToEnd(10)).toEqual([]);
  });
});

describe("demo mode: the labelled demo card step", () => {
  beforeEach(() => {
    process.env.DEMO_MODE = "on";
    setStripeForTests(undefined);
  });

  it("Approve places a demo hold and the start goes on; nothing reaches Stripe", async () => {
    const { demoDeps, guestId, commandId } = await demoStart();
    const r = await demoCardStep(guestId, commandId, "approve", demoDeps);
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.charge.state).toBe("started");
    expect(stripe.state.calls).toEqual([]);
  });

  it("Decline three times closes it; Bank check changes nothing; Leave ends after 10 minutes", async () => {
    const a = await demoStart();
    expect(
      await demoCardStep(a.guestId, a.commandId, "bank", a.demoDeps),
    ).toMatchObject({ ok: true, bank: true });
    for (let i = 0; i < 3; i++)
      await demoCardStep(a.guestId, a.commandId, "decline", a.demoDeps);
    const after = await demoCardStep(
      a.guestId,
      a.commandId,
      "leave",
      a.demoDeps,
    );
    if (after.ok) {
      expect(after.charge.state).toBe("ended");
      expect(after.charge.endReason).toBe("card_declined");
    }
    const b = await demoStart();
    const later = {
      ...b.demoDeps,
      now: () => new Date(Date.now() + CARD_PAGE_MS + 1000),
    };
    const left = await demoCardStep(b.guestId, b.commandId, "approve", later);
    if (left.ok) expect(left.charge.endReason).toBe("card_step_expired");
  });

  it("is refused outside demo mode", async () => {
    delete process.env.DEMO_MODE;
    expect(
      await demoCardStep(
        crypto.randomUUID(),
        crypto.randomUUID(),
        "approve",
        gdeps(),
      ),
    ).toMatchObject({ ok: false, status: 404 });
  });

  async function demoStart() {
    // Demo mode's own stores and its mock CPO.
    setPeerStoreForTests(undefined);
    setLocationStoreForTests(undefined);
    setCommandStoreForTests(undefined);
    setTokenStoreForTests(undefined);
    setPaymentStoreForTests(undefined);
    setSessionStoreForTests(undefined);
    const { DEMO_PEER_ID } = await import("@/lib/locations/registry");
    const demoDeps = { ...guestDeps(paymentDeps("test")), guests };
    const { guest } = await newGuest();
    const r = await startGuestCharge(
      {
        ...startInput(guest.id),
        locationId: locationAppId({
          peerId: DEMO_PEER_ID,
          countryCode: "ZZ",
          partyId: "MCK",
          id: "LOC1",
        }),
        evseUid: "LOC1-1",
        connectorId: "1",
      },
      demoDeps,
    );
    if (!r.ok) throw new Error(`refused: ${r.code} ${r.message}`);
    expect(r.cardStep).toEqual({ kind: "demo" });
    return { demoDeps, guestId: guest.id, commandId: r.charge.id };
  }
});

describe("the settlement modes in Settings (N4) and the stop wording (N6)", () => {
  it("under A7 (i) Stop at the hold can be saved from the first charge, and the screen says the estimate stops it", async () => {
    const [stop, rest, cover] = modeOptions({ operatorsReporting: 0 });
    expect(stop).toMatchObject({ mode: "stop_at_hold", available: true });
    expect(stop.note).toMatch(/estimate/);
    expect(rest).toMatchObject({ mode: "charge_rest", available: true });
    expect(rest.note).toMatch(/GUEST_TERMS_URL/);
    expect(cover).toMatchObject({ available: true });
    // A new deployment with no session at all saves it.
    const fresh = new MemoryGuestStore();
    expect(
      await saveGuestSettings(
        { rev: 0, mode: "stop_at_hold", limitMultiple: 3, actor: "admin:a" },
        fresh,
      ),
    ).toMatchObject({ ok: true });
  });

  it("under (ii) the screen explains why Stop at the hold is not offered yet", () => {
    const [stop] = modeOptions({ operatorsReporting: 0 }, "refuse");
    expect(stop.available).toBe(false);
    expect(stop.note).toMatch(/no session of the last 30 days reported/);
    expect(modeOptions({ operatorsReporting: 2 }, "refuse")[0].available).toBe(
      true,
    );
  });

  it("the stop wording follows the A7 choice", () => {
    expect(stopWording("stop_at_hold", 2500, 7500, "EUR")).toMatch(
      /otherwise by our estimate/,
    );
    expect(stopWording("stop_at_hold", 2500, 7500, "EUR", "refuse")).toMatch(
      /where the operator reports it live/,
    );
    expect(stopWording("cover_rest", 2500, 7500, "EUR")).not.toMatch(/75/);
  });
});

describe("the guest charge routes", () => {
  const base = "https://emsp.example.test/api/v1/guest";

  it("POST /charges starts it (201), replays (200), and a phone gets the sheet", async () => {
    const { guest } = await newGuest();
    const secret = await secretOf(guest.id);
    const req = (body: unknown, headers: Record<string, string> = {}) =>
      new Request(`${base}/charges`, {
        method: "POST",
        headers: {
          Authorization: `Guest ${secret}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const body = {
      requestId: "route-req-0001",
      locationId: LOC1(),
      evseUid: "LOC1-1",
      connectorId: "1",
      mode: "stop_at_hold",
      limitMultiple: 3,
    };
    const res = await startChargeRoute(req(body), { store: guests });
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.cardStep.kind).toBe("sheet");
    expect(json.charge.state).toBe("card_step");
    expect(JSON.stringify(json)).not.toContain(secret);
    expect((await startChargeRoute(req(body), { store: guests })).status).toBe(
      200,
    );
    // Every step the guest took is audited with the actor guest:<id>.
    const mine = peers.auditLog.filter((a) => a.subjectId === json.charge.id);
    expect(mine.map((a) => a.action)).toEqual(
      expect.arrayContaining(["command.claim"]),
    );
    for (const a of mine) expect(a.actor).toBe(guestRef(guest.id));
    const pay = peers.auditLog.find((a) => a.action === "payment.card_step");
    expect(pay?.actor).toBe(guestRef(guest.id));
    // A second guest gets 404 on the first guest's charge.
    const other = (await newGuest()).guest;
    const otherSecret = await secretOf(other.id);
    const res2 = await getGuestChargeRoute(
      new Request(`${base}/charges/${json.charge.id}`, {
        headers: { Authorization: `Guest ${otherSecret}` },
      }),
      json.charge.id,
      { store: guests },
    );
    expect(res2.status).toBe(404);
    const cancel = await cardStepRoute(
      new Request(`${base}/charges/${json.charge.id}/card-step/cancel`, {
        method: "POST",
        headers: { Authorization: `Guest ${otherSecret}` },
      }),
      json.charge.id,
      "cancel",
      { store: guests },
    );
    expect(cancel.status).toBe(404);
    expect((await commandOf(json.charge.id)).status).toBe("claimed");
  });

  it("GET /quote shows every price element with all its decimals, the hold and the terms", async () => {
    const res = await quoteRoute(
      new Request(
        `${base}/quote?locationId=${encodeURIComponent(LOC1())}&evseUid=LOC1-1&connectorId=1`,
      ),
    );
    expect(res.status).toBe(200);
    const q = await res.json();
    expect(q).toMatchObject({
      tariffId: "DC_FAST",
      currency: "EUR",
      holdAmount: 2500,
      mode: "stop_at_hold",
      limitMultiple: 3,
      limitAmount: 7500,
      cardPageMinutes: 10,
    });
    // €0.59 + 21% VAT = €0.7139, not rounded to €0.71.
    expect(q.components[0].priceE4).toBe(7139);
    expect(q.wording.hold).toBe("€25.00 held on your card now, in Euro (EUR)");
  });
});

/** Every file under app/api/v1/guest that is a route. */
function guestRouteFiles(): string[] {
  const root = join(__dirname, "..", "app", "api", "v1", "guest");
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name === "route.ts") out.push(p);
    }
  };
  walk(root);
  return out;
}

describe("off by default (G5): every export of every guest route answers 404", () => {
  it("with GUEST_CHARGING unset, OPTIONS included", async () => {
    delete process.env.GUEST_CHARGING;
    const files = guestRouteFiles();
    expect(files.length).toBeGreaterThanOrEqual(7);
    const { guest } = await newGuest();
    const secret = await secretOf(guest.id);
    const id = crypto.randomUUID();
    let checked = 0;
    for (const file of files) {
      const mod = (await import(file)) as Record<string, unknown>;
      const methods = Object.keys(mod).filter((k) =>
        ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"].includes(
          k,
        ),
      );
      expect(methods, relative(process.cwd(), file)).toContain("OPTIONS");
      for (const method of methods) {
        const req = new Request(`https://emsp.example.test/api/v1/guest/x`, {
          method,
          headers: {
            Authorization: `Guest ${secret}`,
            "Content-Type": "application/json",
            Origin: "https://drive.example.test",
          },
          body: ["GET", "HEAD", "OPTIONS"].includes(method) ? undefined : "{}",
        });
        const res = await (
          mod[method] as (
            r: Request,
            ctx: { params: Promise<{ id: string }> },
          ) => Promise<Response> | Response
        )(req, { params: Promise.resolve({ id }) });
        expect(res.status, `${method} ${relative(process.cwd(), file)}`).toBe(
          404,
        );
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(14);
    expect(commands.commands.size).toBe(0);
    expect(stripe.state.calls).toEqual([]);
  });
});
