import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { guestDeps } from "@/lib/guests/deps";
import { isGuestRef } from "@/lib/guests/ref";
import { confirmCardStep, recordCardDecline } from "@/lib/guests/start";
import { logText, SafeLogError } from "@/lib/server/log-error";
import { onCheckoutCompleted } from "./cards";
import type { PaymentDeps } from "./registry";
import { finishRestSafely, onRestIntent } from "./rest";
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
import {
  isHoldUnknown,
  PAYMENT_STATUSES,
  refundStatusOf,
  REST_STATUSES,
  type ChargeKind,
  type Payment,
  type RestCharge,
} from "./store";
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
 *
 * **Two charges.** A guest payment in Charge the rest may have a second PaymentIntent,
 * the second charge (lib/payments/rest.ts). Its events are told apart first, by
 * `kind: rest` in the metadata or by its ID on the reserved row, and never read as the
 * hold's: a `payment_intent.canceled` for it confirms the cancel of a failed second
 * charge and does not release, expire or change the hold's payment. A
 * `payment_intent.succeeded` for it that comes after the row was ended as not paid is
 * recorded as money received, for a person (`rest_late_success`). Refunds and disputes
 * are matched to the charge they are of.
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
  // A second charge's own PaymentIntent: never the hold's (see the file comment).
  if (await onRestIntent(type, pi, deps)) return;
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
    // Charge the rest: the card step saved the card on a Customer. Keep it on the
    // payment, so the sweep deletes the card and the Customer of a hold that came too
    // late (lib/payments/rest.ts).
    if (
      p.settlementMode === "charge_rest" &&
      !p.stripeCustomerId &&
      typeof pi.customer === "string" &&
      /^cus_[A-Za-z0-9_]+$/.test(pi.customer)
    )
      await deps.payments.transition(
        p.id,
        [p.status],
        {
          stripeCustomerId: pi.customer,
          ...(!p.paymentMethodId && typeof pi.payment_method === "string"
            ? { paymentMethodId: pi.payment_method }
            : {}),
        },
        now,
      );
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

/** The payment and the charge of a PaymentIntent: the hold's, or the second charge's. */
async function chargeOfIntent(
  paymentIntentId: string,
  deps: PaymentDeps,
): Promise<{ p: Payment; charge: ChargeKind; rest: RestCharge | null } | null> {
  const hold = await deps.payments.getByIntent(paymentIntentId);
  if (hold) return { p: hold, charge: "hold", rest: null };
  const rest = await deps.payments.getRestByIntent(paymentIntentId);
  if (!rest) return null;
  const p = await deps.payments.get(rest.paymentId);
  return p ? { p, charge: "rest", rest } : null;
}

async function onCharge(type: string, charge: Charge, deps: PaymentDeps) {
  if (!charge.payment_intent) return;
  const found = await chargeOfIntent(charge.payment_intent, deps);
  if (!found) return;
  const { p } = found;
  const now = nowOf(deps).toISOString();
  // Only the hold's own charge can expire the hold.
  if (
    type === "charge.expired" &&
    found.charge === "hold" &&
    p.status === "held"
  ) {
    const done = await deps.payments.transition(
      p.id,
      ["held"],
      { status: "expired", releaseAfter: null },
      now,
    );
    if (done) await audit(deps, "payment.expired", done, { source: "webhook" });
  }
  if (type === "charge.refunded") {
    // Refunds we made of this charge are counted already; more than that was refunded
    // elsewhere.
    const ours = (await deps.payments.listRefunds(p.id))
      .filter((r) => r.charge === found.charge && r.status !== "failed")
      .reduce((sum, r) => sum + r.amount, 0);
    if (charge.amount_refunded > ours && p.review !== "refund_outside") {
      const done = await deps.payments.transition(
        p.id,
        [p.status],
        { review: "refund_outside", reviewedAt: null },
        now,
      );
      if (done)
        await audit(deps, "payment.review", done, {
          reason: "refund_outside",
          charge: found.charge,
        });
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
    if (!p || !re.payment_intent) return;
    r =
      (await deps.payments.listRefunds(p.id)).find((x) => x.id === id) ?? null;
    if (!r) return;
    // Only a refund of the PaymentIntent of the row's own charge settles the row.
    const intent =
      r.charge === "rest"
        ? ((await deps.payments.getRest(p.id))?.paymentIntentId ?? null)
        : p.paymentIntentId;
    if (intent !== re.payment_intent) return;
  }
  const status = refundStatusOf(re.status);
  const done = await deps.payments.settleRefund(r.id, status, re.id);
  if (done && done.status !== r.status) {
    const p = await deps.payments.get(done.paymentId);
    if (p)
      await audit(deps, `payment.refund_${done.status}`, p, {
        refund_id: done.id,
        amount: done.amount,
        charge: done.charge,
        source: "webhook",
      });
  }
}

/** Stripe's statuses of a dispute that is over. */
const DISPUTE_CLOSED = ["won", "lost", "warning_closed"];

/** The audit entries of a payment that are looked through for a dispute's end. */
const DISPUTE_AUDIT_LIMIT = 50;

/**
 * A dispute of either charge (Amendment 1, section 6). Which charge is disputed is
 * stored while the dispute is open (`hold_disputed_at` on the payment, `disputed_at` on
 * the second charge), for the split refund, and cleared when it closes. Every dispute
 * event puts the payment in review and blocks a guest's card. A dispute that comes
 * before the second charge skips it, and the saved card is deleted at once (N5).
 *
 * Stripe does not deliver events in order, and delivers one again after a failure. The
 * end of a dispute is its last word: it is kept in the audit log
 * (`payment.dispute_closed`, with the charge and Stripe's dispute ID), and an event
 * that shows the same dispute as still open and comes after that is older, and changes
 * nothing. A dispute with another ID on the same charge is taken as new. Whether an
 * inquiry that becomes a chargeback keeps its ID is not stated in Stripe's
 * documentation, and is still to be checked in Stripe test mode: if it does, the
 * chargeback's open events after the inquiry's end would be read as older ones.
 *
 * An open event and the end of the same dispute can also be handled at the same time,
 * so the mark is a compare-and-set, checked against the record of the end on both
 * sides:
 *
 * - the open event marks the charge only while it has no mark, then reads the record
 *   again, and takes its own mark back (and only its own, by the time it wrote) when
 *   the dispute has ended in between;
 * - the end clears the mark, writes the record, then clears again whatever was marked
 *   while the record was not there yet.
 *
 * Whichever way the two interleave, the charge is not left marked after the end. (One
 * mark per charge: it does not say which dispute it is for, so the end of one clears
 * the mark of another that is open on the same charge at that moment, as before.)
 *
 * The open event's second read of the record can fail, or the server can stop before
 * it: the mark is made by then, and the event, delivered again, is an older one if the
 * dispute has ended. So that it can still take its own mark back, the open event writes
 * which dispute is about to mark the charge, and with what time, before it marks
 * (`payment.dispute_marked`): an older event that finds the charge marked clears the
 * mark when that record says this dispute made it, and no other mark. (The time is the
 * only tie between a mark and its dispute: another dispute's mark made in the very same
 * millisecond would be taken for this one's.)
 */
async function onDispute(
  type: string,
  dispute: Record<string, unknown>,
  deps: PaymentDeps,
) {
  const pi = dispute.payment_intent;
  if (typeof pi !== "string") return;
  const found = await chargeOfIntent(pi, deps);
  if (!found) return;
  const { p, charge, rest } = found;
  const now = nowOf(deps).toISOString();
  const disputeId =
    typeof dispute.id === "string" && /^[A-Za-z0-9_]{1,100}$/.test(dispute.id)
      ? dispute.id
      : null;
  const closed =
    type === "charge.dispute.closed" ||
    (typeof dispute.status === "string" &&
      DISPUTE_CLOSED.includes(dispute.status));
  // Read, not caught: without it an older event could not be told from a new one, so
  // the event fails and Stripe delivers it again.
  const hasEnded = async () =>
    (
      await deps.peers.listAudit(
        p.id,
        DISPUTE_AUDIT_LIMIT,
        "payment.dispute_closed",
      )
    ).some(
      (e) =>
        e.details?.charge === charge &&
        (e.details?.dispute_id ?? null) === disputeId,
    );
  /** Sets or clears the charge's mark, only while it is `from`. True when written. */
  const setMark = async (from: string | null, to: string | null) =>
    charge === "rest"
      ? !!rest &&
        !!(await deps.payments.updateRest(
          rest.id,
          REST_STATUSES,
          { disputedAt: to },
          now,
          { ifDisputedAt: from },
        ))
      : !!(await deps.payments.transition(
          p.id,
          PAYMENT_STATUSES,
          { holdDisputedAt: to },
          now,
          { ifHoldDisputedAt: from },
        ));
  /** True when the record says an open event of this dispute made the mark `at`. */
  const madeMark = async (at: string) =>
    (
      await deps.peers.listAudit(
        p.id,
        DISPUTE_AUDIT_LIMIT,
        "payment.dispute_marked",
      )
    ).some(
      (e) =>
        e.details?.charge === charge &&
        (e.details?.dispute_id ?? null) === disputeId &&
        typeof e.details?.marked_at === "string" &&
        Date.parse(e.details.marked_at) === Date.parse(at),
    );
  const ignoreOlder = () =>
    console.warn(
      `Stripe event for payment ${p.id}: a dispute that has ended was shown as open by an older event, which was ignored`,
    );
  const ended = await hasEnded();
  if (!closed && ended) {
    // A mark this dispute made and could not take back (its event failed after the
    // mark, and this is the event again) is taken back now. Read, not caught, as the
    // record of the end is: a failure here fails the event, and it comes again.
    const stale = charge === "rest" ? rest?.disputedAt : p.holdDisputedAt;
    if (stale && (await madeMark(stale))) await setMark(stale, null);
    ignoreOlder();
    return;
  }
  if (closed) {
    // An end that is recorded already changes nothing more: a mark on the charge now
    // would be another dispute's.
    if (!ended) {
      // Over: the charge can be refunded from here again.
      const marked = charge === "rest" ? rest?.disputedAt : p.holdDisputedAt;
      if (marked) await setMark(marked, null);
      // Kept also when nothing was marked (the end came before the start): the event
      // that shows this dispute as open, when it comes, is then known to be older.
      // Not through `audit`, which only logs a failure: without this entry an older
      // event would mark the charge again, so the event fails and is delivered again.
      await deps.peers.audit({
        actor: deps.actor ?? "system",
        action: "payment.dispute_closed",
        subjectId: p.id,
        details: {
          command_id: p.commandId,
          status: p.status,
          currency: p.currency,
          review: p.review,
          charge,
          dispute_id: disputeId,
          dispute_status:
            typeof dispute.status === "string"
              ? dispute.status.slice(0, 40)
              : null,
        },
      });
      // An open event that read the log before that entry may have marked the charge
      // since the clear above: it could not know. Marked later than this read, it sees
      // the entry and takes its mark back itself.
      const since =
        charge === "rest"
          ? (await deps.payments.getRest(p.id))?.disputedAt
          : p.settlementMode
            ? (await deps.payments.get(p.id))?.holdDisputedAt
            : null;
      if (since) await setMark(since, null);
    }
  } else if (
    // The hold's mark is named only for a guest payment: the column comes with the
    // guest migration.
    charge === "rest"
      ? rest && !rest.disputedAt
      : p.settlementMode && !p.holdDisputedAt
  ) {
    // Whose mark it is, before the mark: should this event fail between the mark and
    // the read below, the event delivered again knows the mark as its own. Not through
    // `audit`, which only logs a failure: without this entry the mark is not made.
    await deps.peers.audit({
      actor: deps.actor ?? "system",
      action: "payment.dispute_marked",
      subjectId: p.id,
      details: {
        command_id: p.commandId,
        status: p.status,
        currency: p.currency,
        review: p.review,
        charge,
        dispute_id: disputeId,
        marked_at: now,
      },
    });
    if ((await setMark(null, now)) && (await hasEnded())) {
      // The dispute ended while this event was handled: the mark just made is taken
      // back, and no other (only while it is the one written here).
      await setMark(now, null);
      ignoreOlder();
      return;
    }
  }
  // Every dispute event, its end included, is for a person to look at, as before.
  const done = await deps.payments.transition(
    p.id,
    [p.status],
    { review: "dispute", reviewedAt: null },
    now,
  );
  if (done)
    await audit(deps, "payment.review", done, { reason: "dispute", charge });
  // A guest's disputed card is blocked from guest charging, in every mode (decision 12).
  await blockGuestCard(done ?? p, "dispute", deps);
  // Charge the rest: a second charge not yet made is skipped, and the card deleted.
  if (p.settlementMode === "charge_rest")
    await finishRestSafely(done ?? p, deps);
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
      await onDispute(event.type, object, deps);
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
