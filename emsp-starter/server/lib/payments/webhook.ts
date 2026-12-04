import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { guestDeps } from "@/lib/guests/deps";
import { isGuestRef } from "@/lib/guests/ref";
import { confirmCardStep, recordCardDecline } from "@/lib/guests/start";
import { logText, SafeLogError } from "@/lib/server/log-error";
import { onCheckoutCompleted } from "./cards";
import type { PaymentDeps } from "./registry";
import {
  audit,
  blockGuestCard,
  cancelIntent,
  flagCapturedOutside,
  holdKey,
  nowOf,
  releasedPatch,
  settleCdr,
  unqueued,
} from "./settle";
import { isHoldUnknown, refundStatusOf, type Payment } from "./store";
import type { Charge, PaymentIntent, Refund as StripeRefund } from "./stripe";

/**
 * The Stripe webhook (`POST /api/webhooks/stripe`): payment intent and charge events
 * for our holds, so the database follows what happened on Stripe's side even when an
 * answer to us was lost, plus saved cards. Every request is checked against
 * STRIPE_WEBHOOK_SECRET (the `Stripe-Signature` header: HMAC-SHA256 of
 * `<timestamp>.<raw body>`, at most 5 minutes old); an event is handled once by its ID.
 *
 * A hold reported for a payment that has none (an orphan) is cancelled. The event
 * counts as handled, and a payment flagged `hold_unknown` or `sweep_hold_unknown` as
 * reviewed, only when Stripe confirms the cancellation. Otherwise the event fails,
 * Stripe delivers it again, and the payment stays under review. One case is final and
 * does not fail: Stripe shows the PaymentIntent captured (outside this server). The
 * payment is then flagged `refund_outside` with the amount taken, for a person; a review
 * it had before is kept in its note and the audit entry. Once Stripe has stopped
 * delivering an event, the payment sweep looks such a PaymentIntent up instead
 * (lib/payments/settle.ts, lookUpHoldUnknown).
 */
export const SIGNATURE_TOLERANCE_S = 300;

/** True when `header` signs `payload` with `secret`, within the tolerance. */
export function verifySignature(
  payload: string,
  header: string | null,
  secret: string,
  now = Date.now(),
): boolean {
  if (!header || header.length > 2048) return false;
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2).map((x) => x?.trim());
    if (k === "t" && /^\d{1,12}$/.test(v ?? "")) timestamp = Number(v);
    if (k === "v1" && /^[0-9a-f]{64}$/.test(v ?? "")) signatures.push(v!);
  }
  if (timestamp === undefined || !signatures.length) return false;
  if (Math.abs(now / 1000 - timestamp) > SIGNATURE_TOLERANCE_S) return false;
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${payload}`, "utf8")
    .digest();
  return signatures.some((s) =>
    timingSafeEqual(Buffer.from(s, "hex"), expected),
  );
}

export type StripeEvent = {
  id: string;
  type: string;
  data: { object: Record<string, unknown> };
};

export function parseEvent(payload: string): StripeEvent | null {
  try {
    const e = JSON.parse(payload) as StripeEvent;
    return typeof e?.id === "string" &&
      /^evt_[A-Za-z0-9]+$/.test(e.id) &&
      typeof e.type === "string" &&
      e.data?.object &&
      typeof e.data.object === "object"
      ? e
      : null;
  } catch {
    return null;
  }
}

/** The payment of a PaymentIntent: by its ID, else by the payment ID we put on it. */
async function paymentOf(
  pi: PaymentIntent,
  deps: PaymentDeps,
): Promise<Payment | null> {
  const byIntent = await deps.payments.getByIntent(pi.id);
  if (byIntent) return byIntent;
  const id = pi.metadata?.payment_id;
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const p = await deps.payments.get(id);
  // Only ours if it names the same command too.
  return p && pi.metadata?.command_id === p.commandId ? p : null;
}

/**
 * A guest card step that is still open (design/guest-charging, "The card step"): a hold
 * Stripe reports confirms it, through the one confirm function the return page and the
 * sweep use too; a failed attempt counts as a decline (the third closes it). True when
 * the event was the card step's.
 */
async function onGuestCardStep(
  type: string,
  pi: PaymentIntent,
  p: Payment,
  deps: PaymentDeps,
): Promise<boolean> {
  if (!p.settlementMode || !isGuestRef(p.driverRef) || p.status !== "pending")
    return false;
  const c = await deps.commands.get(p.commandId);
  if (c?.status !== "claimed") return false;
  const g = guestDeps(deps);
  if (type === "payment_intent.payment_failed") {
    await recordCardDecline(c.id, g);
    return true;
  }
  if (pi.status !== "requires_capture") return true;
  const outcome = await confirmCardStep(c.id, g, "webhook");
  if (outcome === "checking")
    // Stripe did not answer the confirm's read: deliver again (the sweep also asks).
    throw new SafeLogError(
      `The card step of payment ${p.id} could not be confirmed: no answer from Stripe`,
    );
  return true;
}

async function onIntent(type: string, pi: PaymentIntent, deps: PaymentDeps) {
  const p = await paymentOf(pi, deps);
  if (!p) return;
  if (await onGuestCardStep(type, pi, p, deps)) return;
  const now = nowOf(deps).toISOString();
  if (pi.status === "requires_capture") {
    // A hold on the card for a payment that has none: one we never heard back about,
    // or one placed after its start ended. Cancel it; the card must not stay held.
    let orphan = ["failed", "released", "expired"].includes(p.status);
    if (p.status === "pending") {
      const c = await deps.commands.get(p.commandId);
      orphan =
        !!c &&
        !["claimed", "sending", "accepted", "succeeded"].includes(c.status);
    }
    if (!orphan) {
      // A hold still being placed, or held: nothing to do now. Keep its PaymentIntent
      // on a pending payment, so that if the write that records the hold is lost (or
      // the server stopped before it), the sweep can cancel the hold later.
      if (p.status === "pending" && !p.paymentIntentId)
        await deps.payments.transition(
          p.id,
          ["pending"],
          { paymentIntentId: pi.id },
          now,
        );
      return;
    }
    // An orphan is never `held`, so there is only its PaymentIntent to cancel.
    const on = await cancelIntent(
      { ...p, paymentIntentId: pi.id },
      deps,
      "cancel-orphan",
    );
    if (on !== "canceled" && on !== "unknown" && on.status === "succeeded") {
      // Captured outside this server (the Dashboard, say): money was taken, and no
      // delivery of this event will ever cancel it. For a person: flagged, with the
      // amount, in one write, and the event counts as handled. The payment keeps its
      // status. Written already by an earlier delivery: nothing more to do.
      if (p.review === "refund_outside" && p.paymentIntentId === pi.id) return;
      // A review the payment had before is kept in the note and the audit entry.
      if (!(await flagCapturedOutside(p, on, deps)))
        // The payment moved meanwhile: deliver again, and decide from what it is then.
        throw new SafeLogError(
          `The hold of payment ${p.id} was captured outside, and the payment changed before that was recorded`,
        );
      return;
    }
    // Confirmed: cancelled now, or found cancelled already.
    const cancelled = on === "canceled";
    const flagged = isHoldUnknown(p.review);
    if (flagged && cancelled)
      // Only now is there nothing left for a person to look at.
      await deps.payments.transition(
        p.id,
        [p.status],
        { paymentIntentId: pi.id, reviewedAt: now },
        now,
      );
    else if (!p.paymentIntentId && (flagged || p.status === "pending"))
      // Keep the PaymentIntent. A flagged payment stays under review, with the hold
      // to look for. A pending one is ended by the sweep, which finds the
      // PaymentIntent cancelled already, or cancels it itself.
      await deps.payments.transition(
        p.id,
        [p.status],
        { paymentIntentId: pi.id },
        now,
      );
    if (!cancelled)
      // The hold may still be on the card. Not handled: Stripe delivers the event
      // again, and the cancellation is tried again with the same key.
      throw new SafeLogError(
        // The payment ID and a Stripe status: nothing of the driver or the card.
        `The hold of payment ${p.id} is not confirmed cancelled: ${
          on === "unknown"
            ? "no answer from Stripe"
            : `Stripe shows ${on.status}`
        }`,
      );
    await audit(deps, "payment.orphan_cancelled", p);
    return;
  }
  if (p.status !== "held") return;
  if (pi.status === "canceled") {
    // Released by us (queued), or dropped by the card network or the Dashboard.
    const done = await deps.payments.transition(
      p.id,
      ["held"],
      p.releaseAfter
        ? releasedPatch(p)
        : { status: "expired", releaseAfter: null },
      now,
    );
    if (done)
      await audit(deps, `payment.${done.status}`, done, {
        source: "webhook",
        ...(p.releaseAfter && p.releaseReason
          ? { reason: p.releaseReason }
          : {}),
      });
  } else if (pi.status === "succeeded") {
    // Captured while still held here: our own capture whose answer was lost, or one
    // not written yet. With the start's CDR, record it from the CDR (amount, review,
    // shortfall, receipt) exactly as the capture would have.
    const cdrs = await deps.sessions.findCdrsByCommand(p.commandId);
    const cdr = p.cdrId
      ? cdrs.find((c) => c.id === p.cdrId)
      : cdrs.find((c) => !c.cdr.credit);
    if (cdr) {
      await settleCdr(cdr, deps, pi);
      return;
    }
    // No CDR: captured outside the CDR flow (the Dashboard). Keep the record true.
    const done = await deps.payments.transition(
      p.id,
      ["held"],
      {
        status: "captured",
        capturedAmount: pi.amount_received,
        releaseAfter: null,
        review: "refund_outside",
        reviewedAt: null,
        ...unqueued(p),
      },
      now,
    );
    if (done)
      await audit(deps, "payment.captured", done, { source: "webhook" });
  }
}

async function onCharge(type: string, charge: Charge, deps: PaymentDeps) {
  if (!charge.payment_intent) return;
  const p = await deps.payments.getByIntent(charge.payment_intent);
  if (!p) return;
  const now = nowOf(deps).toISOString();
  if (type === "charge.expired" && p.status === "held") {
    const done = await deps.payments.transition(
      p.id,
      ["held"],
      { status: "expired", releaseAfter: null },
      now,
    );
    if (done) await audit(deps, "payment.expired", done, { source: "webhook" });
  }
  if (type === "charge.refunded") {
    // Refunds we made are counted already; more than that was refunded elsewhere.
    const ours = (await deps.payments.listRefunds(p.id))
      .filter((r) => r.status !== "failed")
      .reduce((sum, r) => sum + r.amount, 0);
    if (charge.amount_refunded > ours && p.review !== "refund_outside") {
      const done = await deps.payments.transition(
        p.id,
        [p.status],
        { review: "refund_outside", reviewedAt: null },
        now,
      );
      if (done)
        await audit(deps, "payment.review", done, { reason: "refund_outside" });
    }
  }
}

/** A refund's status, from Stripe: pending ones settle here, and late failures too. */
async function onRefund(re: StripeRefund, deps: PaymentDeps) {
  if (typeof re.id !== "string" || !/^re_[A-Za-z0-9_]+$/.test(re.id)) return;
  let r = await deps.payments.getRefundByStripeId(re.id);
  if (!r) {
    // A refund whose answer to us was lost: found by the IDs we put on it.
    const id = re.metadata?.refund_id;
    const paymentId = re.metadata?.payment_id;
    if (typeof id !== "string" || typeof paymentId !== "string") return;
    const p = await deps.payments.get(paymentId);
    if (!p || !re.payment_intent || p.paymentIntentId !== re.payment_intent)
      return;
    r =
      (await deps.payments.listRefunds(p.id)).find((x) => x.id === id) ?? null;
    if (!r) return;
  }
  const status = refundStatusOf(re.status);
  const done = await deps.payments.settleRefund(r.id, status, re.id);
  if (done && done.status !== r.status) {
    const p = await deps.payments.get(done.paymentId);
    if (p)
      await audit(deps, `payment.refund_${done.status}`, p, {
        refund_id: done.id,
        amount: done.amount,
        source: "webhook",
      });
  }
}

async function onDispute(dispute: Record<string, unknown>, deps: PaymentDeps) {
  const pi = dispute.payment_intent;
  if (typeof pi !== "string") return;
  const p = await deps.payments.getByIntent(pi);
  if (!p) return;
  const now = nowOf(deps).toISOString();
  const done = await deps.payments.transition(
    p.id,
    [p.status],
    { review: "dispute", reviewedAt: null },
    now,
  );
  if (done) await audit(deps, "payment.review", done, { reason: "dispute" });
  // A guest's disputed card is blocked from guest charging, in every mode (decision 12).
  await blockGuestCard(done ?? p, "dispute", deps);
}

/**
 * A guest card step on the web completed (Checkout in payment mode): the same confirm
 * as the hold's own event, which may come later or not at all.
 */
async function onGuestCheckout(
  object: Record<string, unknown>,
  deps: PaymentDeps,
) {
  const metadata = object.metadata as Record<string, unknown> | null;
  const commandId = metadata?.command_id;
  const paymentId = metadata?.payment_id;
  if (typeof commandId !== "string" || typeof paymentId !== "string") return;
  if (!/^[0-9a-f-]{36}$/i.test(commandId)) return;
  const p = await deps.payments.getByCommand(commandId.toLowerCase());
  if (!p || p.id !== paymentId || !p.settlementMode) return;
  const outcome = await confirmCardStep(
    p.commandId,
    guestDeps(deps),
    "webhook",
  );
  if (outcome === "checking")
    throw new SafeLogError(
      `The card step of payment ${p.id} could not be confirmed: no answer from Stripe`,
    );
}

/**
 * A card saved through the PaymentSheet (or, where Stripe raises it for one, Checkout's
 * page on the web) becomes the default when there is none.
 */
async function onSetup(intent: Record<string, unknown>, deps: PaymentDeps) {
  const customer = intent.customer;
  const pm = intent.payment_method;
  if (
    typeof customer !== "string" ||
    typeof pm !== "string" ||
    !/^pm_[A-Za-z0-9_]+$/.test(pm)
  )
    return;
  const driver = await deps.accounts.getDriverByCustomer(customer);
  if (!driver || driver.defaultPaymentMethodId) return;
  await deps.accounts.updateDriver(
    driver.id,
    { defaultPaymentMethodId: pm },
    nowOf(deps).toISOString(),
  );
}

/** Handles a verified event, once per event ID. */
export async function handleEvent(
  event: StripeEvent,
  deps: PaymentDeps,
): Promise<"handled" | "duplicate"> {
  if (await deps.payments.hasEvent(event.id)) return "duplicate";
  const object = event.data.object;
  try {
    if (
      event.type.startsWith("payment_intent.") &&
      object.object === "payment_intent"
    )
      await onIntent(event.type, object as unknown as PaymentIntent, deps);
    else if (
      ["refund.created", "refund.updated", "refund.failed"].includes(
        event.type,
      ) ||
      (event.type.startsWith("charge.refund.") && object.object === "refund")
    ) {
      if (object.object === "refund")
        await onRefund(object as unknown as StripeRefund, deps);
    } else if (event.type.startsWith("charge.dispute."))
      await onDispute(object, deps);
    else if (event.type.startsWith("charge.") && object.object === "charge")
      await onCharge(event.type, object as unknown as Charge, deps);
    else if (event.type === "setup_intent.succeeded")
      await onSetup(object, deps);
    else if (
      event.type === "checkout.session.completed" &&
      object.object === "checkout.session"
    ) {
      if (object.mode === "payment") await onGuestCheckout(object, deps);
      else await onCheckoutCompleted(object, deps);
    }
  } catch (e) {
    // Not recorded: Stripe delivers it again. Every step above is a compare-and-swap,
    // so handling it twice changes nothing twice.
    console.error(
      `Stripe event ${event.id} (${event.type}) failed: ${logText(e)}`,
    );
    throw e;
  }
  return (await deps.payments.recordEvent(event.id, event.type))
    ? "handled"
    : "duplicate";
}

/** For tests: the idempotency key an orphan cancel uses. */
export const orphanKey = (commandId: string) =>
  holdKey(commandId, "cancel-orphan");
