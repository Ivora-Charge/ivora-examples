import "server-only";
import { DEMO_CARD_ID, DEMO_DECLINE_CARD_ID } from "@/lib/accounts/registry";
import type { Driver } from "@/lib/accounts/store";
import { config } from "@/lib/server/config";
import { isDemo } from "@/lib/server/demo";
import type { PaymentDeps } from "./registry";
import { nowOf, PaymentError } from "./settle";
import {
  StripeError,
  StripeUnknownError,
  type CheckoutSession,
  type PaymentMethod,
  type StripeApi,
} from "./stripe";

/**
 * A driver's saved cards. Stripe holds them, on the network's own Stripe account: one
 * Customer per driver, a SetupIntent for the app's PaymentSheet on phones, Stripe's
 * hosted Checkout page in setup mode on the web, and the card the driver chose as
 * default. We keep only the Customer and default card IDs. Card
 * details shown to the driver (brand, last 4 digits, expiry) are read from Stripe each
 * time and never stored.
 */
export type CardView = {
  id: string;
  brand: string;
  last4: string;
  expMonth: number | null;
  expYear: number | null;
  isDefault: boolean;
};

const PM = /^pm_[A-Za-z0-9_]{1,250}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{8,64}$/;
/** A Stripe API version, as the mobile SDK reports it: 2024-06-20 or 2025-09-30.clover. */
const API_VERSION = /^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/;

/** A Checkout Session's ID: cs_test_… or cs_live_…. */
const CHECKOUT_ID = /^cs_[A-Za-z0-9_]{1,250}$/;
/**
 * Where Stripe's page sends the driver back to: the Wallet, or a charger's confirm
 * screen with its own query (the EVSE and how the list numbered it). A path of the
 * app only, in a plain character set; the origin is never the driver's to choose.
 */
const RETURN_TO =
  /^\/(?:wallet|charge\/[A-Za-z0-9._~%-]{1,400})(?:\?[A-Za-z0-9._~%=&,*+:-]{0,2000})?$/;

const driverKey = (d: Driver, action: string) =>
  `emsp:driver:${d.id}:${action}`;

function stripeOf(deps: PaymentDeps) {
  if (!deps.stripe)
    throw new PaymentError("Payments are not set up on this network yet.", 503);
  return deps.stripe;
}

/** Stripe's errors in words for the driver; anything else goes up. */
async function stripeCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StripeUnknownError)
      throw new PaymentError(
        "The payment service didn't answer. Try again.",
        502,
      );
    if (e instanceof StripeError)
      throw new PaymentError(
        "The payment service refused this. Try again.",
        502,
      );
    throw e;
  }
}

/** The driver's Stripe Customer, made the first time. One per driver, even at once. */
async function customerOf(driver: Driver, deps: PaymentDeps): Promise<string> {
  if (driver.stripeCustomerId) return driver.stripeCustomerId;
  const stripe = stripeOf(deps);
  // The key is the driver's: two requests at once get the same Customer back.
  const customer = await stripeCall(() =>
    stripe.createCustomer(
      { email: driver.email, driverRef: driver.id },
      driverKey(driver, "customer"),
    ),
  );
  const set = await deps.accounts.setCustomer(
    driver.id,
    customer.id,
    nowOf(deps).toISOString(),
  );
  if (set) return customer.id;
  const held = await deps.accounts.getDriver(driver.id);
  if (!held?.stripeCustomerId) throw new Error("Driver account disappeared");
  return held.stripeCustomerId;
}

/**
 * What the app's PaymentSheet needs to save a card: the Customer, a SetupIntent's
 * client secret, an ephemeral key for the app SDK's API version, and the publishable
 * key. Demo mode saves no card and says so.
 */
export async function setupCard(
  driver: Driver,
  input: { requestId?: unknown; stripeVersion?: unknown },
  deps: PaymentDeps,
) {
  if (isDemo())
    return {
      mode: "demo" as const,
      message: "Demo mode: no card is saved. The demo card is used instead.",
      customerId: null,
      setupIntentClientSecret: null,
      ephemeralKeySecret: null,
      publishableKey: null,
    };
  const requestId = typeof input.requestId === "string" ? input.requestId : "";
  if (!REQUEST_ID.test(requestId))
    throw new PaymentError(
      "Request ID must be 8 to 64 letters, digits or . _ : - (a UUID, say).",
    );
  const version =
    typeof input.stripeVersion === "string" ? input.stripeVersion : "";
  if (!API_VERSION.test(version))
    throw new PaymentError(
      "Send the Stripe API version of the app's SDK (stripeVersion).",
    );
  if (!config.stripePublishableKey)
    throw new PaymentError("Payments are not set up on this network yet.", 503);
  const stripe = stripeOf(deps);
  const customer = await customerOf(driver, deps);
  const [setup, key] = await Promise.all([
    stripeCall(() =>
      stripe.createSetupIntent(
        customer,
        driverKey(driver, `setup:${requestId}`),
      ),
    ),
    stripeCall(() =>
      stripe.createEphemeralKey(
        customer,
        version,
        driverKey(driver, `ephemeral:${requestId}`),
      ),
    ),
  ]);
  return {
    mode: "live" as const,
    customerId: customer,
    setupIntentClientSecret: setup.client_secret,
    ephemeralKeySecret: key.secret,
    publishableKey: config.stripePublishableKey,
  };
}

/**
 * The web app's origin, from the request: one of APP_ORIGINS, or this server's own
 * (the one-domain build). Stripe's page returns there and nowhere else.
 */
function appOriginOf(origin: string | null): string {
  const own = new URL(config.publicBaseUrl).origin;
  if (origin && (config.appOrigins.includes(origin) || origin === own))
    return origin;
  throw new PaymentError(
    "Add a card from the web app, or with the phone app's card form.",
    403,
  );
}

/**
 * "Add a card" on the web: Stripe's hosted page in setup mode, for the driver's own
 * Customer. The app goes there and comes back to `returnTo` on its own origin, with
 * `card=added&checkout=<session ID>` (then `confirmCardCheckout`), or `card=cancelled`.
 * Nothing is charged. Demo mode opens no page and says so.
 */
export async function startCardCheckout(
  driver: Driver,
  input: { requestId?: unknown; returnTo?: unknown },
  origin: string | null,
  deps: PaymentDeps,
) {
  if (isDemo())
    return {
      mode: "demo" as const,
      message: "Demo mode: no card is saved. The demo card is used instead.",
      url: null,
    };
  const requestId = typeof input.requestId === "string" ? input.requestId : "";
  if (!REQUEST_ID.test(requestId))
    throw new PaymentError(
      "Request ID must be 8 to 64 letters, digits or . _ : - (a UUID, say).",
    );
  const returnTo = typeof input.returnTo === "string" ? input.returnTo : "";
  if (!RETURN_TO.test(returnTo))
    throw new PaymentError(
      "Send returnTo: /wallet or a charger's /charge/… path.",
    );
  const back = `${appOriginOf(origin)}${returnTo}${returnTo.includes("?") ? "&" : "?"}`;
  const stripe = stripeOf(deps);
  const customer = await customerOf(driver, deps);
  const session = await stripeCall(() =>
    stripe.createSetupCheckout(
      {
        customer,
        driverRef: driver.id,
        currency: config.defaultCurrency,
        successUrl: `${back}card=added&checkout={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${back}card=cancelled`,
      },
      driverKey(driver, `checkout:${requestId}`),
    ),
  );
  if (!session.url || !session.url.startsWith("https://"))
    throw new PaymentError(
      "The payment service didn't answer. Try again.",
      502,
    );
  return { mode: "live" as const, url: session.url };
}

/** What the return from Stripe's page found. */
export type CheckoutResult = {
  /** saved: the card is on the driver's Customer; open: not (yet); expired: gone. */
  state: "saved" | "open" | "expired";
  card: CardView | null;
  defaultPaymentMethodId: string | null;
};

/**
 * Back from Stripe's page: checks the session is this driver's own (any other is a
 * 404, so a driver can never see or finish another's), and that its card is now on
 * the driver's Customer. Then, as the webhook does (`checkout.session.completed`, and
 * `setup_intent.succeeded`), makes it the default when the driver has none, in case
 * the webhook is late or not subscribed. Safe to repeat.
 */
export async function confirmCardCheckout(
  driver: Driver,
  input: { checkoutId?: unknown },
  deps: PaymentDeps,
): Promise<CheckoutResult> {
  const id = input.checkoutId;
  if (
    isDemo() ||
    typeof id !== "string" ||
    !CHECKOUT_ID.test(id) ||
    !driver.stripeCustomerId
  )
    throw new PaymentError("No such card step.", 404);
  const customer = driver.stripeCustomerId;
  const stripe = stripeOf(deps);
  let session: CheckoutSession;
  try {
    session = await stripe.getCheckoutSession(id);
  } catch (e) {
    if (e instanceof StripeError && e.status === 404)
      throw new PaymentError("No such card step.", 404);
    return stripeCall(() => Promise.reject(e));
  }
  if (
    session.mode !== "setup" ||
    session.customer !== customer ||
    session.metadata?.driver_ref !== driver.id
  )
    throw new PaymentError("No such card step.", 404);
  const none = (state: CheckoutResult["state"]): CheckoutResult => ({
    state,
    card: null,
    defaultPaymentMethodId: driver.defaultPaymentMethodId,
  });
  if (session.status === "expired") return none("expired");
  const pm = await checkoutCard(session, customer, stripe);
  if (!pm) return none("open");
  const defaultId = await defaultIfNone(driver.id, pm.id, deps);
  return {
    state: "saved",
    card: view(pm, defaultId),
    defaultPaymentMethodId: defaultId,
  };
}

/**
 * The card a setup-mode Checkout Session saved on `customer`: the session is complete,
 * its SetupIntent (expanded) succeeded, and the card is on that Customer. Else null.
 */
async function checkoutCard(
  session: CheckoutSession,
  customer: string,
  stripe: StripeApi,
): Promise<PaymentMethod | null> {
  const intent = session.setup_intent;
  const pmId =
    session.mode === "setup" &&
    session.customer === customer &&
    session.status === "complete" &&
    intent &&
    typeof intent === "object" &&
    intent.status === "succeeded" &&
    typeof intent.payment_method === "string" &&
    PM.test(intent.payment_method)
      ? intent.payment_method
      : null;
  if (!pmId) return null;
  const pm = await stripeCall(() => stripe.getPaymentMethod(pmId));
  return pm.customer === customer && pm.type === "card" ? pm : null;
}

/** Makes `pm` the card that pays when the driver has none; answers the one that does. */
async function defaultIfNone(
  driverId: string,
  pm: string,
  deps: PaymentDeps,
): Promise<string> {
  const now = await deps.accounts.getDriver(driverId);
  if (!now) throw new Error("Driver account disappeared");
  if (now.defaultPaymentMethodId) return now.defaultPaymentMethodId;
  const done = await deps.accounts.updateDriver(
    driverId,
    { defaultPaymentMethodId: pm },
    nowOf(deps).toISOString(),
  );
  if (!done) throw new Error("Driver account disappeared");
  return done.defaultPaymentMethodId ?? pm;
}

/**
 * Stripe's `checkout.session.completed` for a card added on the web (setup mode): the
 * card becomes the default when the driver has none, as for `setup_intent.succeeded`.
 * The event's session carries the SetupIntent's ID only, so the session is read again
 * with it. Sessions in other modes, or not made for this Customer's driver, are left.
 */
export async function onCheckoutCompleted(
  object: Record<string, unknown>,
  deps: PaymentDeps,
): Promise<void> {
  const { id, mode, customer } = object;
  const metadata = object.metadata as Record<string, unknown> | null;
  if (
    mode !== "setup" ||
    typeof id !== "string" ||
    !CHECKOUT_ID.test(id) ||
    typeof customer !== "string" ||
    !deps.stripe
  )
    return;
  const driver = await deps.accounts.getDriverByCustomer(customer);
  if (
    !driver ||
    driver.defaultPaymentMethodId ||
    metadata?.driver_ref !== driver.id
  )
    return;
  const session = await deps.stripe.getCheckoutSession(id);
  const pm = await checkoutCard(session, customer, deps.stripe);
  if (pm) await defaultIfNone(driver.id, pm.id, deps);
}

const view = (pm: PaymentMethod, defaultId: string | null): CardView => ({
  id: pm.id,
  brand: pm.card?.brand ?? "card",
  last4: pm.card?.last4 ?? "",
  expMonth: pm.card?.exp_month ?? null,
  expYear: pm.card?.exp_year ?? null,
  isDefault: pm.id === defaultId,
});

/** The driver's saved cards, as Stripe holds them. */
export async function listCards(
  driver: Driver,
  deps: PaymentDeps,
): Promise<CardView[]> {
  if (isDemo())
    return [
      {
        id: DEMO_CARD_ID,
        brand: "visa",
        last4: "4242",
        expMonth: 12,
        expYear: nowOf(deps).getUTCFullYear() + 3,
        isDefault: driver.defaultPaymentMethodId === DEMO_CARD_ID,
      },
      {
        // Declines a higher hold during a session (lib/driver-app/demo-charging.ts).
        id: DEMO_DECLINE_CARD_ID,
        brand: "mastercard",
        last4: "0341",
        expMonth: 12,
        expYear: nowOf(deps).getUTCFullYear() + 3,
        isDefault: driver.defaultPaymentMethodId === DEMO_DECLINE_CARD_ID,
      },
    ];
  if (!driver.stripeCustomerId) return [];
  const stripe = stripeOf(deps);
  const cards = await stripeCall(() =>
    stripe.listCards(driver.stripeCustomerId!),
  );
  return cards.map((pm) => view(pm, driver.defaultPaymentMethodId));
}

/** A card of this driver's Customer, else a 404: never another driver's card. */
async function ownCard(
  driver: Driver,
  id: unknown,
  deps: PaymentDeps,
): Promise<string> {
  if (typeof id !== "string" || !PM.test(id))
    throw new PaymentError("No such card.", 404);
  if (isDemo()) {
    if (id !== DEMO_CARD_ID && id !== DEMO_DECLINE_CARD_ID)
      throw new PaymentError("No such card.", 404);
    return id;
  }
  if (!driver.stripeCustomerId) throw new PaymentError("No such card.", 404);
  const stripe = stripeOf(deps);
  let pm: PaymentMethod;
  try {
    pm = await stripe.getPaymentMethod(id);
  } catch (e) {
    if (e instanceof StripeError && e.status === 404)
      throw new PaymentError("No such card.", 404);
    return stripeCall(() => Promise.reject(e));
  }
  if (pm.customer !== driver.stripeCustomerId || pm.type !== "card")
    throw new PaymentError("No such card.", 404);
  return pm.id;
}

/** Makes one of the driver's cards the one their charging is paid with. */
export async function setDefaultCard(
  driver: Driver,
  id: unknown,
  deps: PaymentDeps,
): Promise<Driver> {
  const card = await ownCard(driver, id, deps);
  const done = await deps.accounts.updateDriver(
    driver.id,
    { defaultPaymentMethodId: card },
    nowOf(deps).toISOString(),
  );
  if (!done) throw new Error("Driver account disappeared");
  return done;
}

/** Removes a saved card from Stripe. Holds already placed on it are not affected. */
export async function removeCard(
  driver: Driver,
  id: unknown,
  deps: PaymentDeps,
): Promise<Driver> {
  const card = await ownCard(driver, id, deps);
  if (isDemo())
    throw new PaymentError("Demo mode: the demo card cannot be removed.");
  const stripe = stripeOf(deps);
  await stripeCall(() =>
    stripe.detachPaymentMethod(card, driverKey(driver, `detach:${card}`)),
  );
  if (driver.defaultPaymentMethodId !== card) return driver;
  return (
    (await deps.accounts.updateDriver(
      driver.id,
      { defaultPaymentMethodId: null },
      nowOf(deps).toISOString(),
    )) ?? driver
  );
}
