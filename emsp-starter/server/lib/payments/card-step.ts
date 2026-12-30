import "server-only";
import { brand } from "@/brand";
import { parseHoldError } from "@/lib/commands/pre-auth";
import type { Command } from "@/lib/commands/store";
import { formatMinorAmount } from "@/lib/locations/pricing";
import { config } from "@/lib/server/config";
import { isDemo } from "@/lib/server/demo";
import { logText } from "@/lib/server/log-error";
import type { PaymentDeps } from "./registry";
import { finishRestSafely } from "./rest";
import {
  audit,
  cancelHold,
  flagCapturedOutside,
  holdKey,
  nowOf,
} from "./settle";
import type { Payment } from "./store";
import {
  StripeError,
  StripeUnknownError,
  type CheckoutSession,
  type PaymentIntent,
} from "./stripe";

/**
 * The guest card step on Stripe (design/guest-charging/README.md, "The card step"):
 * the hold of a guest charge is authorised on-session, on Stripe's own surface, never
 * on our pages.
 *
 * - **Web** (decision 1): a Checkout Session in payment mode, cards only, one line
 *   "Hold for charging at <place>" for the hold amount, a manual-capture PaymentIntent
 *   with `payment_id` and `command_id` in its metadata, no Customer, no saved card, our
 *   message above Stripe's button, the email only if the guest typed one. Its return
 *   addresses are built from DRIVER_APP_URL, never from the request.
 * - **Phones** (decision 2): a manual-capture PaymentIntent, cards only, not confirmed,
 *   no Customer; the app's PaymentSheet confirms it with its client secret.
 * - Both use the idempotency key `emsp:<command>:card-step`, so a retried request gets
 *   the same card step.
 * - **Ten minutes** (decision 8): the server ends a card step after CARD_PAGE_MS. A
 *   Checkout Session must stay open at least 30 minutes at Stripe, so it is made to
 *   expire a little after that and is expired by the API at 10.
 * - **Closing** a card step: an open Checkout Session is expired (its PaymentIntent
 *   cannot be cancelled while it is open); a completed one's PaymentIntent, and a
 *   phone's, is cancelled with the key `emsp:<command>:cancel`, which releases any hold.
 *
 * - **Charge the rest** (Amendment 1, section 5) saves the card for the one later
 *   charge: on the web Checkout makes a Customer when the page is confirmed
 *   (`customer_creation: always`, so an abandoned page leaves none) and saves the card
 *   on it (`setup_future_usage: off_session`); on phones the server makes a Customer
 *   first (key `emsp:<command>:customer`, no name, email or address), keeps its ID on
 *   the payment and puts it on the PaymentIntent. The message above Stripe's button
 *   says what may be charged later and links the network's terms. The other two modes
 *   make no Customer and save no card. The Customer is deleted when the payment can
 *   take no second charge, a card step that ends with no hold included
 *   (lib/payments/rest.ts).
 *
 * Demo mode calls nothing: its card step is the labelled demo one (lib/guests/start.ts).
 */

/** How long a card page stays open (decision 8). */
export const CARD_PAGE_MS = 10 * 60_000;
/** A guest start's claim: the card page and a minute's grace. */
export const CARD_CLAIM_MS = CARD_PAGE_MS + 60_000;
/** A Checkout Session's own expiry: a little over Stripe's 30-minute minimum. */
export const CHECKOUT_EXPIRES_MS = 31 * 60_000;

export type CardStepKind = "checkout" | "sheet";

/** What the app needs to show the card step. */
export type CardStepOpened =
  | { kind: "checkout"; id: string; url: string }
  | {
      kind: "sheet";
      id: string;
      clientSecret: string;
      publishableKey: string | null;
    };

/** The card step's kind, from its stored ID. */
export const cardStepKind = (id: string): CardStepKind =>
  id.startsWith("cs_") ? "checkout" : "sheet";

/** The words above Stripe's button: it is a hold, and how much at most is paid. */
export function holdMessage(amount: number, currency: string): string {
  const held = formatMinorAmount(amount, currency);
  return `This places a hold of ${held} on your card. Nothing is taken now: you pay only what the operator bills for this charging session, never more than ${held}, and the rest is released. Your card is not saved.`;
}

/**
 * The words above Stripe's button in Charge the rest (Amendment 1, section 4): the
 * hold, what may be charged later and at most, and a link to the network's terms
 * (custom_text takes a Markdown link).
 */
export function restHoldMessage(
  amount: number,
  limitAmount: number,
  currency: string,
  termsUrl: string | undefined,
): string {
  const held = formatMinorAmount(amount, currency);
  const most = formatMinorAmount(limitAmount - amount, currency);
  return `This places a ${held} hold. If your session costs more, the amount above ${held}, at most ${most}, is charged to this card when the bill arrives.${termsUrl ? ` [Terms](${termsUrl})` : ""}`;
}

/** Where Stripe's page sends the guest back: the app's charge page. */
export function returnUrls(commandId: string): {
  successUrl: string;
  cancelUrl: string;
} | null {
  const base = config.driverAppUrl;
  if (!base) return null;
  return {
    successUrl: `${base}/c/${commandId}?card=return`,
    cancelUrl: `${base}/c/${commandId}?card=back`,
  };
}

/**
 * Opens the card step of guest payment `p` (still `pending`). Throws StripeError or
 * StripeUnknownError when Stripe refuses or does not answer: the caller ends the start.
 */
export async function openCardStep(
  p: Payment,
  input: {
    kind: CardStepKind;
    placeName: string;
    email: string | null;
  },
  deps: Pick<PaymentDeps, "stripe" | "now" | "payments">,
): Promise<CardStepOpened> {
  if (!deps.stripe) throw new StripeUnknownError("payments are not set up");
  const metadata = { payment_id: p.id, command_id: p.commandId };
  const key = holdKey(p.commandId, "card-step");
  const lineName = `Hold for charging at ${input.placeName}`.slice(0, 200);
  // Only Charge the rest saves the card (for its one later charge).
  const saveCard = p.settlementMode === "charge_rest";
  if (input.kind === "checkout") {
    const urls = returnUrls(p.commandId);
    if (!urls) throw new StripeUnknownError("DRIVER_APP_URL is not set");
    const s = await deps.stripe.createGuestCheckout(
      {
        amount: p.holdAmount,
        currency: p.currency,
        lineName,
        message: saveCard
          ? restHoldMessage(
              p.holdAmount,
              p.limitAmount ?? p.holdAmount,
              p.currency,
              config.guestTermsUrl,
            )
          : holdMessage(p.holdAmount, p.currency),
        metadata,
        saveCard,
        email: input.email,
        successUrl: urls.successUrl,
        cancelUrl: urls.cancelUrl,
        expiresAt: Math.ceil(
          (nowOf(deps).getTime() + CHECKOUT_EXPIRES_MS) / 1000,
        ),
      },
      key,
    );
    if (!s.url || !/^cs_[A-Za-z0-9_]+$/.test(s.id))
      throw new StripeUnknownError("Checkout gave no page");
    return { kind: "checkout", id: s.id, url: s.url };
  }
  let customer: string | undefined;
  if (saveCard) {
    // The sheet cannot make a Customer: the server makes one first, with nothing of
    // the guest on it, and keeps its ID so it is deleted whatever becomes of the step.
    const made = await deps.stripe.createGuestCustomer(
      metadata,
      holdKey(p.commandId, "customer"),
    );
    if (!/^cus_[A-Za-z0-9_]+$/.test(made.id))
      throw new StripeUnknownError("the Customer could not be made");
    customer = made.id;
    if (p.stripeCustomerId !== customer)
      await deps.payments.transition(
        p.id,
        [p.status],
        { stripeCustomerId: customer },
        nowOf(deps).toISOString(),
      );
  }
  const pi = await deps.stripe.createGuestIntent(
    {
      amount: p.holdAmount,
      currency: p.currency,
      description: lineName,
      metadata,
      customer,
    },
    key,
  );
  if (!pi.client_secret || !/^pi_[A-Za-z0-9_]+$/.test(pi.id))
    throw new StripeUnknownError("the PaymentIntent gave no client secret");
  return {
    kind: "sheet",
    id: pi.id,
    clientSecret: pi.client_secret,
    publishableKey: config.stripePublishableKey ?? null,
  };
}

/**
 * The card step's client side again, for a replayed request: the Checkout page while it
 * is open, or the PaymentIntent's client secret. Null when Stripe does not answer, or the
 * page is no longer open.
 */
export async function reopenCardStep(
  id: string,
  deps: Pick<PaymentDeps, "stripe">,
): Promise<CardStepOpened | null> {
  if (!deps.stripe) return null;
  try {
    if (cardStepKind(id) === "checkout") {
      const s = await deps.stripe.getGuestCheckout(id);
      return s.status === "open" && s.url
        ? { kind: "checkout", id, url: s.url }
        : null;
    }
    const pi = await deps.stripe.getPaymentIntent(id);
    return pi.client_secret
      ? {
          kind: "sheet",
          id,
          clientSecret: pi.client_secret,
          publishableKey: config.stripePublishableKey ?? null,
        }
      : null;
  } catch (e) {
    if (e instanceof StripeError || e instanceof StripeUnknownError)
      return null;
    throw e;
  }
}

/** What Stripe holds for a card step. */
export type CardStepState = {
  /** The guest can still complete it on Stripe's surface. */
  open: boolean;
  /** Its PaymentIntent, with the latest charge, once there is one. */
  pi: PaymentIntent | null;
};

const intentOf = (s: CheckoutSession): PaymentIntent | null =>
  s.payment_intent && typeof s.payment_intent === "object"
    ? s.payment_intent
    : null;

const OPEN_INTENT = [
  "requires_payment_method",
  "requires_confirmation",
  "requires_action",
  "processing",
];

/** Reads a card step on Stripe; "unknown" when Stripe does not answer. */
export async function readCardStep(
  id: string,
  deps: Pick<PaymentDeps, "stripe">,
): Promise<CardStepState | "unknown"> {
  if (!deps.stripe) return "unknown";
  try {
    if (cardStepKind(id) === "checkout") {
      const s = await deps.stripe.getGuestCheckout(id);
      let pi = intentOf(s);
      if (!pi && typeof s.payment_intent === "string")
        pi = await deps.stripe.getPaymentIntent(s.payment_intent);
      return { open: s.status === "open", pi };
    }
    const pi = await deps.stripe.getPaymentIntent(id);
    return { open: OPEN_INTENT.includes(pi.status), pi };
  } catch (e) {
    if (e instanceof StripeError || e instanceof StripeUnknownError)
      return "unknown";
    throw e;
  }
}

export type CloseOutcome =
  /**
   * Nothing can be paid on it any more, and no hold is on the card. `customerId`: the
   * Customer its PaymentIntent has (Charge the rest), where Stripe showed one.
   */
  | {
      state: "closed";
      paymentIntentId: string | null;
      customerId?: string | null;
    }
  /** Stripe did not answer, or still shows it in progress: try again later. */
  | { state: "unknown"; paymentIntentId: string | null }
  /** Stripe shows its PaymentIntent captured: money was taken outside this server. */
  | { state: "captured"; pi: PaymentIntent };

const customerOf = (pi: Pick<PaymentIntent, "customer"> | null | undefined) =>
  typeof pi?.customer === "string" && /^cus_[A-Za-z0-9_]+$/.test(pi.customer)
    ? pi.customer
    : null;

async function cancelIntentOf(
  pi: string,
  commandId: string,
  deps: Pick<PaymentDeps, "stripe">,
): Promise<CloseOutcome> {
  try {
    const done = await deps.stripe!.cancel(pi, holdKey(commandId, "cancel"));
    return {
      state: "closed",
      paymentIntentId: pi,
      customerId: customerOf(done),
    };
  } catch (e) {
    if (e instanceof StripeUnknownError)
      return { state: "unknown", paymentIntentId: pi };
    if (!(e instanceof StripeError)) throw e;
    try {
      const now = await deps.stripe!.getPaymentIntent(pi);
      if (now.status === "canceled")
        return {
          state: "closed",
          paymentIntentId: pi,
          customerId: customerOf(now),
        };
      if (now.status === "succeeded") return { state: "captured", pi: now };
    } catch {
      // Asked again later.
    }
    return { state: "unknown", paymentIntentId: pi };
  }
}

/**
 * Closes a card step on Stripe so nothing can be paid on it and no hold stays: an open
 * Checkout Session is expired, then whatever PaymentIntent it has is cancelled; a
 * phone's PaymentIntent is cancelled. Safe to repeat (the same keys).
 */
export async function closeCardStep(
  id: string | null,
  commandId: string,
  deps: Pick<PaymentDeps, "stripe">,
): Promise<CloseOutcome> {
  if (isDemo() || !id) return { state: "closed", paymentIntentId: null };
  if (!deps.stripe) return { state: "unknown", paymentIntentId: null };
  if (cardStepKind(id) === "sheet") return cancelIntentOf(id, commandId, deps);
  let session: CheckoutSession;
  try {
    session = await deps.stripe.expireCheckout(
      id,
      holdKey(commandId, "card-step-close"),
    );
  } catch (e) {
    if (e instanceof StripeUnknownError)
      return { state: "unknown", paymentIntentId: null };
    if (!(e instanceof StripeError)) throw e;
    // Not open any more: complete (a hold may be there) or expired already.
    try {
      session = await deps.stripe.getGuestCheckout(id);
    } catch {
      return { state: "unknown", paymentIntentId: null };
    }
  }
  if (session.status === "open")
    return { state: "unknown", paymentIntentId: null };
  const pi =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : (session.payment_intent?.id ?? null);
  if (!pi) return { state: "closed", paymentIntentId: null };
  const status =
    typeof session.payment_intent === "object"
      ? session.payment_intent?.status
      : undefined;
  if (status === "canceled")
    return {
      state: "closed",
      paymentIntentId: pi,
      customerId: customerOf(
        typeof session.payment_intent === "object"
          ? session.payment_intent
          : null,
      ),
    };
  return cancelIntentOf(pi, commandId, deps);
}

/** The charge's end reason, from the code its start ended with. */
export function endReasonOf(c: Pick<Command, "status" | "error">): string {
  if (c.status !== "hold_failed") return c.status;
  return parseHoldError(c.error).code ?? "error";
}

/**
 * Ends the card step of a guest start that ended while its payment was still `pending`
 * (the release hook, lib/payments/hold.ts, and the minute sweep): closes it on Stripe,
 * then marks the payment `failed`, so a guest whose card never authorised is deleted
 * after 7 days (retention). A hold that came in between and was recorded (`held`) is
 * cancelled and the payment released. While Stripe does not answer, the payment stays
 * `pending` and the card step open, for the sweep to try again; the webhook's orphan
 * rule cancels a hold Stripe reports meanwhile.
 */
export async function endCardStep(
  c: Command,
  p: Payment,
  deps: PaymentDeps,
): Promise<Payment> {
  const charge = await deps.guests?.getChargeById(c.id);
  const now = nowOf(deps).toISOString();
  const closed = await closeCardStep(charge?.cardStepId ?? null, c.id, deps);
  if (closed.state === "unknown") {
    if (closed.paymentIntentId && !p.paymentIntentId)
      await deps.payments
        .transition(
          p.id,
          ["pending"],
          { paymentIntentId: closed.paymentIntentId },
          now,
        )
        .catch(() => undefined);
    return p;
  }
  const reason = endReasonOf(c);
  // Charge the rest: a page completed too late left a Customer with the card saved on
  // it. Keep its ID, so it is deleted below.
  const customer: { stripeCustomerId?: string } =
    p.settlementMode === "charge_rest" && !p.stripeCustomerId
      ? closed.state === "captured"
        ? customerOf(closed.pi)
          ? { stripeCustomerId: customerOf(closed.pi)! }
          : {}
        : closed.customerId
          ? { stripeCustomerId: closed.customerId }
          : {}
      : {};
  let done: Payment | null;
  if (closed.state === "captured") {
    // Money was taken outside this server: for a person, with the amount.
    done =
      (await flagCapturedOutside(p, closed.pi, deps, {
        source: "card_step",
      })) ?? p;
    done =
      (await deps.payments.transition(
        done.id,
        ["pending"],
        { status: "failed", ...customer },
        now,
      )) ?? done;
  } else {
    done = await deps.payments.transition(
      p.id,
      ["pending"],
      {
        status: "failed",
        error: `Card step ended: ${reason}`.slice(0, 300),
        ...(closed.paymentIntentId && !p.paymentIntentId
          ? { paymentIntentId: closed.paymentIntentId }
          : {}),
        ...customer,
      },
      now,
    );
    if (done) await audit(deps, "payment.card_step_ended", done, { reason });
  }
  if (!done) {
    // Recorded as held meanwhile (a confirm that lost the start's race): release it.
    const fresh = await deps.payments.get(p.id);
    if (fresh?.status === "held")
      done = await cancelHold(fresh, deps, "cancel");
    else done = fresh ?? p;
  }
  try {
    await deps.guests?.updateCharge(
      c.id,
      {
        cardStepEndedAt: now,
        ...(charge?.endReason ? {} : { endReason: reason }),
      },
      now,
      { ifCardStepOpen: true },
    );
  } catch (e) {
    console.error(
      `Recording the end of card step ${c.id} failed: ${logText(e)}`,
    );
  }
  // A card step that ended with no hold deletes the Customer made for it.
  if (done.stripeCustomerId && !done.cardDeletedAt)
    done = await finishRestSafely(done, deps);
  return done;
}

/** The place's name on Stripe's page: the location's name, else the network's. */
export const placeName = (name: string | undefined) =>
  (name?.trim() || brand.name).replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 120);
