import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { clearUserCacheForTests } from "@/lib/accounts/api";
import { DEMO_CODE, DemoAuth } from "@/lib/accounts/auth";
import {
  setAccountStoreForTests,
  setAuthProviderForTests,
} from "@/lib/accounts/registry";
import { MemoryAccountStore } from "@/lib/accounts/store";
import { POST as checkoutPOST } from "@/app/api/v1/cards/checkout/route";
import { POST as confirmPOST } from "@/app/api/v1/cards/checkout/confirm/route";
import { GET as cardsGET } from "@/app/api/v1/cards/route";
import { POST as webhookPOST } from "@/app/api/webhooks/stripe/route";
import {
  setPaymentStoreForTests,
  setStripeForTests,
} from "@/lib/payments/registry";
import { MemoryPaymentStore } from "@/lib/payments/store";
import { stripeClient } from "@/lib/payments/stripe";
import { createMockStripe, type MockStripe } from "./support/mock-stripe";
import {
  inProcessNetwork,
  installNetwork,
  LIVE_ENV,
  uninstallNetwork,
} from "./support/network";

/**
 * "Add a card" on the web: Stripe's hosted Checkout page in setup mode, for the
 * signed-in driver's own Customer, and the return from it. The mock Stripe stands in
 * for Stripe, in process.
 */
const KEY = "sk_test_mock0123456789";
const WHSEC = "whsec_mocksecret0123456789";
const APP = "https://app.example.test";
const SERVER = LIVE_ENV.PUBLIC_BASE_URL;

let stripe: MockStripe;
let accounts: MemoryAccountStore;
let auth: DemoAuth;
const saved = { ...process.env };
let seq = 0;

const call = (
  handler: (r: Request) => Promise<Response>,
  path: string,
  body: unknown,
  { token, origin = APP }: { token?: string; origin?: string | null } = {},
) => {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (origin) headers.set("Origin", origin);
  return handler(
    new Request(`${SERVER}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  );
};

const start = (
  token: string,
  returnTo = "/wallet",
  origin: string | null = APP,
) =>
  call(
    checkoutPOST,
    "/api/v1/cards/checkout",
    { requestId: `checkout-${String(++seq).padStart(4, "0")}`, returnTo },
    { token, origin },
  );

const confirm = (token: string, checkoutId: unknown) =>
  call(
    confirmPOST,
    "/api/v1/cards/checkout/confirm",
    { checkoutId },
    { token },
  );

const idOf = (url: string) => url.split("/").pop()!;

async function driver(email: string) {
  await auth.sendCode(email);
  const session = (await auth.verify({ email, code: DEMO_CODE }))!;
  await accounts.ensureDriver(session.user.id, email, new Date().toISOString());
  return { token: session.accessToken, id: session.user.id };
}

beforeEach(() => {
  Object.assign(process.env, LIVE_ENV, {
    STRIPE_SECRET_KEY: KEY,
    APP_ORIGINS: APP,
  });
  for (const k of ["DEMO_MODE", "STRIPE_WEBHOOK_SECRET"]) delete process.env[k];
  accounts = new MemoryAccountStore();
  setAccountStoreForTests(accounts);
  setPaymentStoreForTests(new MemoryPaymentStore());
  clearUserCacheForTests();
  stripe = createMockStripe();
  installNetwork(
    inProcessNetwork({ "api.stripe.com": (r) => stripe.handle(r) }).transport,
  );
  setStripeForTests(stripeClient(KEY, { retryDelayMs: 0 }));
  auth = new DemoAuth();
  setAuthProviderForTests(auth);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  uninstallNetwork();
  setAccountStoreForTests(undefined);
  setPaymentStoreForTests(undefined);
  setAuthProviderForTests(undefined);
  setStripeForTests(undefined);
  process.env = { ...saved };
  vi.restoreAllMocks();
});

describe("adding a card on the web (Stripe Checkout, setup mode)", () => {
  it("opens Stripe's page for the driver's own Customer, cards only, nothing charged", async () => {
    const one = await driver("one@example.com");
    const res = await start(one.token, "/wallet");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      mode: "live",
      url: expect.stringMatching(/^https:\/\/checkout\.stripe\.com\//),
    });
    const customer = (await accounts.getDriver(one.id))!.stripeCustomerId!;
    expect(customer).toMatch(/^cus_/);
    const [sent] = stripe.callsTo(/^\/v1\/checkout\/sessions$/);
    const p = Object.fromEntries(sent.params);
    expect(p).toEqual({
      mode: "setup",
      customer,
      currency: "eur",
      "payment_method_types[0]": "card",
      success_url: `${APP}/wallet?card=added&checkout={CHECKOUT_SESSION_ID}`,
      cancel_url: `${APP}/wallet?card=cancelled`,
      "metadata[driver_ref]": one.id,
      "setup_intent_data[metadata][driver_ref]": one.id,
    });
    // A write with the driver's key; no amount, no PaymentIntent.
    expect(sent.key).toMatch(
      new RegExp(`^emsp:driver:${one.id}:checkout:checkout-`),
    );
    expect(stripe.callsTo(/payment_intents/)).toEqual([]);
  });

  it("returns to a charger's confirm screen with its query, on the app's origin or this server's", async () => {
    const one = await driver("one@example.com");
    const path = "/charge/LOC-1?evse=LOC1-1&base=2&ids=ZZ*MCK*E1%2CZZ*MCK*E2";
    expect((await start(one.token, path)).status).toBe(200);
    // One domain: the app is served by this server, on its own origin.
    expect((await start(one.token, "/wallet", SERVER)).status).toBe(200);
    const [a, b] = stripe
      .callsTo(/^\/v1\/checkout\/sessions$/)
      .map((c) => c.params.get("success_url"));
    expect(a).toBe(`${APP}${path}&card=added&checkout={CHECKOUT_SESSION_ID}`);
    expect(b).toBe(
      `${SERVER}/wallet?card=added&checkout={CHECKOUT_SESSION_ID}`,
    );
  });

  it("returns nowhere else: another origin, no origin, or another path is refused", async () => {
    const one = await driver("one@example.com");
    for (const origin of ["https://evil.example.test", null])
      expect((await start(one.token, "/wallet", origin)).status).toBe(403);
    for (const path of [
      "https://evil.example.test/wallet",
      "//evil.example.test/wallet",
      "/account",
      "/wallet/../admin",
      "/charge/x?next=<script>",
      "/charge/",
      "",
    ])
      expect((await start(one.token, path)).status).toBe(400);
    expect(stripe.callsTo(/^\/v1\/checkout\/sessions$/)).toEqual([]);
  });

  it("needs a signed-in driver", async () => {
    const res = await call(checkoutPOST, "/api/v1/cards/checkout", {
      requestId: "checkout-9999",
      returnTo: "/wallet",
    });
    expect(res.status).toBe(401);
    expect(
      (await call(confirmPOST, "/api/v1/cards/checkout/confirm", {}, {}))
        .status,
    ).toBe(401);
  });

  it("back from the page: the card is saved and pays for charging when none did", async () => {
    const one = await driver("one@example.com");
    const { url } = await (await start(one.token)).json();
    const id = idOf(url);

    // Not finished yet (the driver pressed back, say): nothing changes.
    expect(await (await confirm(one.token, id)).json()).toEqual({
      state: "open",
      card: null,
      defaultPaymentMethodId: null,
    });

    const { paymentMethod } = stripe.completeCheckout(id);
    const back = await (await confirm(one.token, id)).json();
    expect(back).toEqual({
      state: "saved",
      card: {
        id: paymentMethod,
        brand: "visa",
        last4: "4242",
        expMonth: 12,
        expYear: 2030,
        isDefault: true,
      },
      defaultPaymentMethodId: paymentMethod,
    });
    expect((await accounts.getDriver(one.id))!.defaultPaymentMethodId).toBe(
      paymentMethod,
    );
    // Again (a reload): the same answer, nothing more written.
    expect(await (await confirm(one.token, id)).json()).toEqual(back);
    const list = await (
      await cardsGET(
        new Request(`${SERVER}/api/v1/cards`, {
          headers: { Authorization: `Bearer ${one.token}` },
        }),
      )
    ).json();
    expect(list.cards).toEqual([back.card]);
  });

  it("keeps the card that pays when the driver already had one", async () => {
    const one = await driver("one@example.com");
    const { url } = await (await start(one.token)).json();
    const customer = (await accounts.getDriver(one.id))!.stripeCustomerId!;
    const first = stripe.attachCard(customer, "visa");
    await accounts.updateDriver(
      one.id,
      { defaultPaymentMethodId: first },
      new Date().toISOString(),
    );
    const { paymentMethod } = stripe.completeCheckout(idOf(url));
    const back = await (await confirm(one.token, idOf(url))).json();
    expect(back).toMatchObject({
      state: "saved",
      card: { id: paymentMethod, isDefault: false },
      defaultPaymentMethodId: first,
    });
  });

  it("says when the page expired, and saves nothing for a card not on the Customer", async () => {
    const one = await driver("one@example.com");
    const a = idOf((await (await start(one.token)).json()).url);
    stripe.expireCheckout(a);
    expect((await (await confirm(one.token, a)).json()).state).toBe("expired");
    const b = idOf((await (await start(one.token)).json()).url);
    stripe.completeCheckout(b, { attach: false });
    expect((await (await confirm(one.token, b)).json()).state).toBe("open");
    expect(
      (await accounts.getDriver(one.id))!.defaultPaymentMethodId,
    ).toBeNull();
  });

  it("a second driver cannot reach the first driver's card step", async () => {
    const one = await driver("one@example.com");
    const two = await driver("two@example.com");
    const id = idOf((await (await start(one.token)).json()).url);

    // Before and after the first driver finishes it, and even with a Customer of
    // their own: the second driver gets a 404 and changes nothing.
    expect((await confirm(two.token, id)).status).toBe(404);
    await start(two.token);
    const { paymentMethod } = stripe.completeCheckout(id);
    const res = await confirm(two.token, id);
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toContain(paymentMethod);
    expect(
      (await accounts.getDriver(two.id))!.defaultPaymentMethodId,
    ).toBeNull();
    expect(
      (await accounts.getDriver(one.id))!.defaultPaymentMethodId,
    ).toBeNull();

    // The second driver's own page is on the second driver's Customer.
    const sessions = stripe.callsTo(/^\/v1\/checkout\/sessions$/);
    const customers = sessions.map((c) => c.params.get("customer"));
    expect(customers[1]).toBe(
      (await accounts.getDriver(two.id))!.stripeCustomerId,
    );
    expect(customers[1]).not.toBe(customers[0]);

    // The first driver's return still works.
    expect((await (await confirm(one.token, id)).json()).state).toBe("saved");
  });

  it("a session on the driver's Customer but not made here, or not in setup mode, is not theirs", async () => {
    const one = await driver("one@example.com");
    const id = idOf((await (await start(one.token)).json()).url);
    const session = stripe.state.checkouts.get(id)!;
    session.metadata = {};
    expect((await confirm(one.token, id)).status).toBe(404);
    session.metadata = { driver_ref: one.id };
    session.mode = "payment";
    expect((await confirm(one.token, id)).status).toBe(404);
    for (const bad of ["cs_missing0000", "pm_123", "../x", 42, null])
      expect((await confirm(one.token, bad)).status).toBe(404);
  });

  /** A signed Stripe event, posted to the webhook. */
  const deliver = (type: string, object: unknown, id: string) => {
    const payload = JSON.stringify({ id, type, data: { object } });
    const t = Math.floor(Date.now() / 1000);
    const sig = `t=${t},v1=${createHmac("sha256", WHSEC).update(`${t}.${payload}`).digest("hex")}`;
    return webhookPOST(
      new Request(`${SERVER}/api/webhooks/stripe`, {
        method: "POST",
        body: payload,
        headers: { "Stripe-Signature": sig },
      }),
    );
  };
  /** The session as Stripe's checkout.session.completed carries it: no expansion. */
  const completedEvent = (checkoutId: string) => {
    const session = stripe.state.checkouts.get(checkoutId)!;
    return {
      ...session,
      setup_intent: (session.setup_intent as { id: string }).id,
    };
  };

  it("checkout.session.completed makes the card the default when none was, once", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    const one = await driver("one@example.com");
    const id = idOf((await (await start(one.token)).json()).url);
    const { paymentMethod } = stripe.completeCheckout(id);
    const res = await deliver(
      "checkout.session.completed",
      completedEvent(id),
      "evt_cs0001",
    );
    expect(res.status).toBe(200);
    expect((await accounts.getDriver(one.id))!.defaultPaymentMethodId).toBe(
      paymentMethod,
    );
    // The same event again: handled once.
    const reads = stripe.callsTo(/^\/v1\/checkout\/sessions\//, "GET").length;
    await deliver(
      "checkout.session.completed",
      completedEvent(id),
      "evt_cs0001",
    );
    expect(stripe.callsTo(/^\/v1\/checkout\/sessions\//, "GET")).toHaveLength(
      reads,
    );
    // The return agrees.
    expect(await (await confirm(one.token, id)).json()).toMatchObject({
      state: "saved",
      defaultPaymentMethodId: paymentMethod,
    });
  });

  it("checkout.session.completed leaves a card that pays, other modes, and sessions not made for the driver", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    const one = await driver("one@example.com");
    const two = await driver("two@example.com");
    const a = idOf((await (await start(one.token)).json()).url);
    stripe.completeCheckout(a);
    // Driver two's Customer named on a session made for driver one: left.
    await start(two.token);
    const twoCustomer = (await accounts.getDriver(two.id))!.stripeCustomerId!;
    const forged = { ...completedEvent(a), customer: twoCustomer };
    await deliver("checkout.session.completed", forged, "evt_cs0101");
    expect(
      (await accounts.getDriver(two.id))!.defaultPaymentMethodId,
    ).toBeNull();
    // A payment-mode session: not a card being added.
    await deliver(
      "checkout.session.completed",
      { ...completedEvent(a), mode: "payment" },
      "evt_cs0102",
    );
    expect(
      (await accounts.getDriver(one.id))!.defaultPaymentMethodId,
    ).toBeNull();
    // A driver whose card already pays keeps it.
    const customer = (await accounts.getDriver(one.id))!.stripeCustomerId!;
    const first = stripe.attachCard(customer, "visa");
    await accounts.updateDriver(
      one.id,
      { defaultPaymentMethodId: first },
      new Date().toISOString(),
    );
    await deliver(
      "checkout.session.completed",
      completedEvent(a),
      "evt_cs0103",
    );
    expect((await accounts.getDriver(one.id))!.defaultPaymentMethodId).toBe(
      first,
    );
  });

  it("checkout.session.completed is delivered again while Stripe cannot answer", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    const one = await driver("one@example.com");
    const id = idOf((await (await start(one.token)).json()).url);
    const { paymentMethod } = stripe.completeCheckout(id);
    stripe.state.failures.push({
      path: /^\/v1\/checkout\/sessions\//,
      kind: "500",
      times: 2,
    });
    const first = await deliver(
      "checkout.session.completed",
      completedEvent(id),
      "evt_cs0201",
    );
    expect(first.status).toBeGreaterThanOrEqual(500);
    const again = await deliver(
      "checkout.session.completed",
      completedEvent(id),
      "evt_cs0201",
    );
    expect(again.status).toBe(200);
    expect((await accounts.getDriver(one.id))!.defaultPaymentMethodId).toBe(
      paymentMethod,
    );
  });

  it("the webhook and the return agree: one card, made the default once", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    const one = await driver("one@example.com");
    const id = idOf((await (await start(one.token)).json()).url);
    const { setupIntent, paymentMethod } = stripe.completeCheckout(id);
    // The event Checkout's SetupIntent raises, as the existing handler takes it.
    const payload = JSON.stringify({
      id: "evt_setup0001",
      type: "setup_intent.succeeded",
      data: { object: setupIntent },
    });
    const t = Math.floor(Date.now() / 1000);
    const sig = `t=${t},v1=${createHmac("sha256", WHSEC).update(`${t}.${payload}`).digest("hex")}`;
    const [hook, back] = await Promise.all([
      webhookPOST(
        new Request(`${SERVER}/api/webhooks/stripe`, {
          method: "POST",
          body: payload,
          headers: { "Stripe-Signature": sig },
        }),
      ),
      confirm(one.token, id),
    ]);
    expect(hook.status).toBe(200);
    expect((await back.json()).defaultPaymentMethodId).toBe(paymentMethod);
    expect((await accounts.getDriver(one.id))!.defaultPaymentMethodId).toBe(
      paymentMethod,
    );
  });

  it("answers 503 when payments are not set up", async () => {
    const one = await driver("one@example.com");
    setStripeForTests(null);
    expect((await start(one.token)).status).toBe(503);
  });

  it("demo mode opens no page and sends nothing", async () => {
    process.env.DEMO_MODE = "true";
    const one = await driver("one@example.com");
    expect(await (await start(one.token)).json()).toEqual({
      mode: "demo",
      message: "Demo mode: no card is saved. The demo card is used instead.",
      url: null,
    });
    expect((await confirm(one.token, "cs_test_demo0000")).status).toBe(404);
    expect(stripe.state.calls).toEqual([]);
  });
});
