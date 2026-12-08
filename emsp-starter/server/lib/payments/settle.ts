import "server-only";
import { isGuestRef } from "@/lib/guests/ref";
import { stopSession, type CommandDeps } from "@/lib/commands/manage";
import { FINAL_STATUSES, type Command } from "@/lib/commands/store";
import { linkState } from "@/lib/guests/charge-link";
import { guestReceiptEmail } from "@/lib/receipts/guest";
import type { Email } from "@/lib/receipts/mailer";
import { receiptEmail } from "@/lib/receipts/receipt";
import type { StoredCdr, StoredSession } from "@/lib/sessions/store";
import { config } from "@/lib/server/config";
import { isDemo } from "@/lib/server/demo";
import { logText } from "@/lib/server/log-error";
import { emitPaymentEvent } from "./events";
import { cdrAmount } from "./money";
import type { PaymentDeps } from "./registry";
import {
  agreedMaxRest,
  finishRestSafely,
  planRest,
  refundableOf,
  skipShortfall,
  sweepRests,
  type RestPlan,
} from "./rest";
import {
  PAYMENT_STATUSES,
  isHoldUnknown,
  refundStatusOf,
  reviewShownToDriver,
  type Payment,
  type PaymentPatch,
  type PaymentStatus,
  type Refund,
  type ReleaseReason,
  type RestCharge,
  type ReviewReason,
  type ShortfallReason,
  type TransitionOptions,
} from "./store";
import { StripeError, StripeUnknownError, type PaymentIntent } from "./stripe";

/**
 * Settling a payment from its CDR, releasing holds, raising them during a long
 * session, refunds, and the admin's decisions on payments under review.
 *
 * The rules (see the README, Payments):
 *
 * - A payment is captured only from a CDR linked to its own START_SESSION command
 *   (the Sessions module links a CDR to the start only through the start's own session).
 * - The amount is the CDR's total_cost incl. VAT, rounded once to minor units, and
 *   never more than the hold. A CDR above the hold captures the hold and goes to
 *   admin review with the difference: nothing more is ever charged automatically.
 *   The one exception is a guest payment in Charge the rest: the amount above the hold,
 *   up to the session limit, is charged once to the card saved for it
 *   (lib/payments/rest.ts).
 * - A CDR in another currency than the hold charges nothing and goes to review.
 * - A CDR that comes after the hold expired charges nothing and goes to review.
 * - A zero-cost CDR releases the hold.
 * - A capture Stripe refuses while it still holds the money goes to review at once:
 *   the same key would only get the same answer until the hold expired.
 * - A hold whose start ended, and that no release, session or CDR took within
 *   ENDED_START_WAIT_MS, is released by the sweep, with its reason on the payment.
 * - A payment that ended with a hold perhaps on the card (`hold_unknown`,
 *   `sweep_hold_unknown`) and whose PaymentIntent is known is looked up on Stripe by the
 *   sweep, at most once per OUTSIDE_LOOKUP_EVERY_MS: captured there (outside this
 *   server), it is flagged `refund_outside` with the amount.
 * - Every Stripe write has an idempotency key from the command ID and the action.
 */
export const nowOf = (deps: Pick<PaymentDeps, "now">) =>
  deps.now?.() ?? new Date();

/** The idempotency key of a Stripe write for a charge request (a command) and action. */
export const holdKey = (commandId: string, action: string) =>
  `emsp:${commandId}:${action}`;

/**
 * How long after a start ended the sweep waits before it takes a hold the start left
 * behind: the same wait as a hold kept in case a session appears (UNCERTAIN_KEEP_MS).
 */
export const ENDED_START_WAIT_MS = 30 * 60_000;

/**
 * How often the sweep asks Stripe about one payment flagged `hold_unknown` or
 * `sweep_hold_unknown` (lookUpHoldUnknown), and for how long after the payment was made:
 * past that, no hold can still be on the card to be captured (Stripe's longest
 * authorisation is 30 days).
 */
export const OUTSIDE_LOOKUP_EVERY_MS = 60 * 60_000;
export const OUTSIDE_LOOKUP_FOR_MS = 31 * 24 * 60 * 60_000;
/** The most such lookups in one pass of the sweep, so a pass stays short. */
export const OUTSIDE_LOOKUPS_PER_PASS = 20;

/**
 * How long one pass of the sweep goes on taking up payments. Stripe's calls are made
 * one after another, each with a timeout and one retry, so a slow Stripe could keep a
 * pass going past the cron route's time limit (300 s) and the pass would never record
 * that it ran. Past this budget no further payment is started: the rest wait for the
 * next pass, and the one in hand (at most two Stripe calls) is finished.
 */
export const SWEEP_BUDGET_MS = 120_000;

/** The most raises of one hold, with incremental authorization on. */
export const MAX_INCREMENTS = 10;

export class PaymentError extends Error {
  constructor(
    message: string,
    readonly httpStatus = 400,
  ) {
    super(message);
    this.name = "PaymentError";
  }
}

export async function audit(
  deps: Pick<PaymentDeps, "peers" | "actor">,
  action: string,
  p: Payment,
  details: Record<string, unknown> = {},
) {
  try {
    await deps.peers.audit({
      actor: deps.actor ?? "system",
      action,
      subjectId: p.id,
      // The payment and its command; never the driver, the card or the email.
      details: {
        command_id: p.commandId,
        status: p.status,
        currency: p.currency,
        review: p.review,
        ...details,
      },
    });
  } catch (e) {
    console.error(`Audit of payment ${p.id} failed: ${logText(e)}`);
  }
}

async function reread(id: string, deps: Pick<PaymentDeps, "payments">) {
  const p = await deps.payments.get(id);
  if (!p) throw new Error("Payment disappeared");
  return p;
}

/** A transition, audited, with the matching event; the current version if it lost. */
async function move(
  p: Payment,
  from: readonly PaymentStatus[],
  patch: PaymentPatch,
  deps: PaymentDeps,
  action: string,
  details: Record<string, unknown> = {},
  options: TransitionOptions = {},
): Promise<{ moved: boolean; payment: Payment }> {
  const done = await deps.payments.transition(
    p.id,
    from,
    patch,
    nowOf(deps).toISOString(),
    options,
  );
  if (!done) return { moved: false, payment: await reread(p.id, deps) };
  await audit(deps, action, done, details);
  const event = {
    paymentId: done.id,
    commandId: done.commandId,
    driverRef: done.driverRef,
  };
  if (patch.status === "captured" && done.status === "captured")
    await emitPaymentEvent({ type: "payment.captured", ...event });
  if (patch.status === "released" && done.status === "released")
    await emitPaymentEvent({ type: "payment.released", ...event });
  // Once per payment, and never for a review that is the admin's alone.
  if (
    patch.review &&
    reviewShownToDriver(patch.review) &&
    !reviewShownToDriver(p.review)
  )
    await emitPaymentEvent({ type: "payment.review", ...event });
  // A payment that ended with no charge can take no second charge either: its saved
  // card (Charge the rest) is deleted now rather than at the next sweep.
  if (
    done.stripeCustomerId &&
    !done.cardDeletedAt &&
    patch.status &&
    patch.status !== "captured" &&
    patch.status !== "held" &&
    patch.status !== "pending"
  )
    return { moved: true, payment: await finishRestSafely(done, deps) };
  return { moved: true, payment: done };
}

/** Marks a payment for review, whatever its status, unless it already is. */
async function flag(
  p: Payment,
  review: ReviewReason,
  deps: PaymentDeps,
  patch: PaymentPatch = {},
): Promise<Payment> {
  if (p.review === review && !p.reviewedAt) return p;
  return (
    await move(
      p,
      [p.status],
      { ...patch, review, reviewedAt: null },
      deps,
      "payment.review",
      {
        reason: review,
      },
    )
  ).payment;
}

/**
 * The change that marks a held payment released. A hold the sweep queued with a reason
 * (`releaseReason`) is also shown to an admin, whoever writes the release: the sweep,
 * or the webhook that reports the cancellation first.
 */
export const releasedPatch = (p: Payment): PaymentPatch => ({
  status: "released",
  releaseAfter: null,
  ...(p.releaseReason && !p.review
    ? { review: "sweep_released", reviewedAt: null }
    : {}),
});

/**
 * The change that takes the sweep's reason off a payment, for a payment that has one.
 * The column is only named when there is a reason to clear: a database without it (the
 * migration that adds it not applied yet) reads every reason as null, and would refuse
 * the whole write if it were named.
 */
export const unqueued = (p: Payment): PaymentPatch =>
  p.releaseReason ? { releaseReason: null } : {};

/**
 * The shortfall reason of a guest payment whose bill came after its hold was gone
 * (Amendment 1, "The shortfall"). Named only for guest payments: an account payment's
 * write never names the column.
 */
const expiredShortfall = (p: Payment): PaymentPatch =>
  p.settlementMode ? { shortfallReason: "hold_expired" } : {};

/**
 * Whether the session of a payment's start reported its cost while it ran (its
 * `costFirstSeenAt`): the difference, under Stop at the hold, between a bill above the
 * hold that blocks the card and one that never does (A7).
 */
export async function sessionReportedCost(
  p: Payment,
  deps: PaymentDeps,
): Promise<boolean> {
  const c = await deps.commands.get(p.commandId);
  if (!c?.sessionId) return false;
  const sessions = await deps.sessions.findSessions(c.peerId, c.sessionId);
  return sessions.some((s) => !!s.costFirstSeenAt);
}

/**
 * How a card block ended: `made` by this call, `in_force` already (nothing was added),
 * `none` to make (not a guest payment, or no card fingerprint on its charge), or
 * `failed` (the store did not take it: logged, and it can be tried again).
 */
export type CardBlockOutcome = "made" | "in_force" | "none" | "failed";

/**
 * Blocks the card of a guest payment from guest charging (decision 12, Amendment 1
 * section 7), by the keyed hash of its fingerprint kept on the charge. Accounts are not
 * affected. A failure is logged: an admin can still block it by hand.
 */
export async function tryBlockGuestCard(
  p: Payment,
  reason: "above_hold" | "dispute" | "rest_refused",
  deps: PaymentDeps,
): Promise<CardBlockOutcome> {
  if (!p.settlementMode || !isGuestRef(p.driverRef) || !deps.guests)
    return "none";
  try {
    const charge = await deps.guests.getChargeById(p.commandId);
    if (!charge?.fingerprintHash) return "none";
    const made = await deps.guests.block({
      kind: "card",
      subject: charge.fingerprintHash,
      reason,
      paymentId: p.id,
      actor: deps.actor ?? "system",
    });
    if (made) await audit(deps, "guest.card_blocked", p, { reason });
    return made ? "made" : "in_force";
  } catch (e) {
    console.error(`Blocking the card of payment ${p.id} failed: ${logText(e)}`);
    return "failed";
  }
}

/** `tryBlockGuestCard`, for callers that only ask whether this call made the block. */
export async function blockGuestCard(
  p: Payment,
  reason: "above_hold" | "dispute" | "rest_refused",
  deps: PaymentDeps,
): Promise<boolean> {
  return (await tryBlockGuestCard(p, reason, deps)) === "made";
}

/** What Stripe holds for a payment whose write failed: captured, cancelled, or held. */
async function syncFromStripe(
  p: Payment,
  pi: PaymentIntent,
  deps: PaymentDeps,
): Promise<Payment> {
  if (p.status !== "held") return p;
  if (pi.status === "succeeded") {
    // As the webhook records it (lib/payments/webhook.ts). With the start's CDR: a
    // capture of ours that is not written yet, recorded from the CDR.
    const cdrs = await deps.sessions.findCdrsByCommand(p.commandId);
    const cdr = p.cdrId
      ? cdrs.find((c) => c.id === p.cdrId)
      : cdrs.find((c) => !c.cdr.credit);
    if (cdr) return (await settleCdr(cdr, deps, pi)) ?? p;
    // No CDR: captured outside the CDR flow (the Dashboard, say). For a person.
    return (
      await move(
        p,
        ["held"],
        {
          status: "captured",
          capturedAmount: pi.amount_received,
          releaseAfter: null,
          review: "refund_outside",
          reviewedAt: null,
          ...unqueued(p),
        },
        deps,
        "payment.captured",
        { amount: pi.amount_received, source: "stripe" },
      )
    ).payment;
  }
  if (pi.status === "canceled")
    return (
      await move(
        p,
        ["held"],
        p.releaseAfter
          ? releasedPatch(p)
          : { status: "expired", releaseAfter: null },
        deps,
        p.releaseAfter ? "payment.released" : "payment.expired",
        p.releaseAfter && p.releaseReason ? { reason: p.releaseReason } : {},
      )
    ).payment;
  return p;
}

/**
 * Cancels a payment's PaymentIntent with the key of `action`. Safe to repeat: the same
 * key replays Stripe's first answer, and a PaymentIntent that is cancelled already
 * counts as cancelled.
 *
 * - `canceled`: no hold is on the card (cancelled now or before; none in demo mode,
 *   or without a PaymentIntent).
 * - `unknown`: Stripe did not answer, or is not set up: try again later, same key.
 * - a PaymentIntent: Stripe refused, and this is what it holds instead.
 */
export async function cancelIntent(
  p: Payment,
  deps: PaymentDeps,
  action: string,
): Promise<"canceled" | "unknown" | PaymentIntent> {
  if (isDemo() || !p.paymentIntentId) return "canceled";
  if (!deps.stripe) return "unknown";
  try {
    await deps.stripe.cancel(p.paymentIntentId, holdKey(p.commandId, action));
    return "canceled";
  } catch (e) {
    if (e instanceof StripeUnknownError) return "unknown";
    if (!(e instanceof StripeError)) throw e;
    // Already cancelled or captured: go by what Stripe holds.
    try {
      const pi = await deps.stripe.getPaymentIntent(p.paymentIntentId);
      return pi.status === "canceled" ? "canceled" : pi;
    } catch {
      return "unknown";
    }
  }
}

/**
 * Flags a payment that has no hold here (failed, released, expired, or still pending)
 * `refund_outside`, because Stripe shows its PaymentIntent captured: money was taken
 * outside this server (the Dashboard, say). One compare-and-swap on the status, which
 * the payment keeps; nothing is recorded as captured by this server. The amount Stripe
 * took is in the payment's note and the audit entry.
 *
 * A review the payment had before (a `hold_expired` with its CDR's shortfall, say) is
 * replaced, since a payment has one review. It is kept in the note and in the audit
 * entry (`earlier_review`, `earlier_reviewed_at`: null while nobody had closed it), and
 * the payment's CDR and shortfall stay on it.
 *
 * Null when the payment's status or its review changed meanwhile (the webhook and the
 * sweep found the same capture at once, say, and the other one recorded it): decide
 * again from what it is then. So one capture is recorded, and audited, once.
 */
export async function flagCapturedOutside(
  p: Payment,
  pi: PaymentIntent,
  deps: PaymentDeps,
  details: Record<string, unknown> = {},
): Promise<Payment | null> {
  const earlier = p.review && p.review !== "refund_outside" ? p.review : null;
  const done = await deps.payments.transition(
    p.id,
    [p.status],
    {
      paymentIntentId: pi.id,
      review: "refund_outside",
      reviewedAt: null,
      error:
        `Stripe holds this payment as captured: ${pi.amount_received} ${pi.currency.toUpperCase()} in minor units, taken outside this server${
          earlier
            ? `. Earlier review: ${earlier}, ${p.reviewedAt ? "closed" : "open"}`
            : ""
        }`.slice(0, 300),
    },
    nowOf(deps).toISOString(),
    { ifReview: p.review },
  );
  if (done)
    await audit(deps, "payment.review", done, {
      reason: "refund_outside",
      amount: pi.amount_received,
      ...(earlier
        ? { earlier_review: earlier, earlier_reviewed_at: p.reviewedAt }
        : {}),
      ...details,
    });
  return done;
}

/**
 * Cancels the hold on the card and marks a held payment released (with `patch`). On
 * no answer from Stripe the payment stays held, queued, and the sweep tries again with
 * the same key. A payment that is not held only has its PaymentIntent cancelled.
 *
 * With `ifQueued` (the sweep's release of a queued hold), the payment is marked
 * released only while its release is still queued. A session that was linked between
 * the sweep's read and Stripe's answer took it off the queue: the payment then does
 * not end `released`. Its hold is gone on Stripe all the same, so it is marked
 * `expired`, and the session's CDR goes to review with its amount, as for any hold
 * that was dropped before its CDR came.
 */
export async function cancelHold(
  p: Payment,
  deps: PaymentDeps,
  action = "cancel",
  patch: PaymentPatch = {},
  { ifQueued = false } = {},
): Promise<Payment> {
  const on = await cancelIntent(p, deps, action);
  if (on === "unknown") return p;
  if (on !== "canceled") return syncFromStripe(p, on, deps);
  if (p.status !== "held") return p;
  const r = await move(
    p,
    ["held"],
    { ...releasedPatch(p), ...patch },
    deps,
    "payment.released",
    p.releaseReason ? { reason: p.releaseReason } : {},
    ifQueued ? { ifQueued: true } : {},
  );
  if (
    r.moved ||
    !ifQueued ||
    r.payment.status !== "held" ||
    r.payment.releaseAfter ||
    isDemo() ||
    !p.paymentIntentId
  )
    return r.payment;
  // Taken off the queue meanwhile, and the hold was cancelled on Stripe.
  return (
    await move(
      r.payment,
      ["held"],
      { status: "expired", releaseAfter: null },
      deps,
      "payment.expired",
      { source: "sweep", cause: "release_withdrawn_during_cancel" },
      { ifUnqueued: true },
    )
  ).payment;
}

/**
 * Takes a hold the sweep queued with a reason off the release queue, reason and all: a
 * session or a CDR came for its start after all, so it is settled like any other. The
 * current version if another change got there first.
 */
async function withdrawRelease(
  p: Payment,
  deps: PaymentDeps,
  source: "sweep" | "cdr",
): Promise<Payment> {
  const back = await deps.payments.transition(
    p.id,
    ["held"],
    { releaseAfter: null, ...unqueued(p) },
    nowOf(deps).toISOString(),
  );
  if (!back) return reread(p.id, deps);
  if (p.releaseReason)
    await audit(deps, "payment.release_withdrawn", back, {
      reason: p.releaseReason,
      source,
    });
  return back;
}

/**
 * The receipt email and where it goes: an account's to the account's address; a guest's
 * to the address typed for that charge, with the charge's link where it has one. Null
 * when there is nobody to send it to.
 */
async function receiptFor(
  p: Payment,
  cdr: StoredCdr,
  deps: PaymentDeps,
): Promise<Email | null> {
  if (isGuestRef(p.driverRef)) {
    const charge = await deps.guests?.getChargeById(p.commandId);
    if (!charge?.email) return null;
    return guestReceiptEmail(charge.email, p, cdr.cdr, {
      link: linkState(charge, p, nowOf(deps)).url,
      demo: isDemo(),
      rest:
        p.settlementMode === "charge_rest"
          ? await deps.payments.getRest(p.id)
          : null,
    });
  }
  const driver = await deps.accounts.getDriver(p.driverRef);
  return driver
    ? receiptEmail(driver.email, p, cdr.cdr, { demo: isDemo() })
    : null;
}

/** Sends the receipt of a settled payment, once. A failure is logged, not retried. */
export async function sendReceipt(
  p: Payment,
  cdr: StoredCdr,
  deps: PaymentDeps,
): Promise<void> {
  if (!deps.mailer) return;
  let email: Email;
  try {
    const made = await receiptFor(p, cdr, deps);
    if (!made) return;
    email = made;
  } catch (e) {
    console.error(`Receipt of payment ${p.id} failed: ${logText(e)}`);
    return;
  }
  if (!(await deps.payments.claimReceipt(p.id, nowOf(deps).toISOString())))
    return;
  try {
    await deps.mailer.send(email);
    await audit(deps, "payment.receipt", p, { mailer: deps.mailer.name });
  } catch (e) {
    console.error(`Receipt of payment ${p.id} failed: ${logText(e)}`);
  }
}

/**
 * Settles the payment of a CDR's START_SESSION command. Safe to call more than once
 * and at once (the CDR event, the sweep and the webhook): each step is a
 * compare-and-swap, and the capture has one idempotency key per command.
 *
 * `captured` is Stripe's word (a webhook) that the hold was captured already, by a
 * capture of ours whose answer was lost or that has not been written yet: the payment
 * is then recorded from the CDR, as if our capture had answered, without capturing.
 *
 * A step that loses its compare-and-swap to a release (the sweep's cancellation of a
 * hold left behind, an admin's, or the webhook's record of either) leaves the hold
 * gone with this CDR not recorded. The CDR is then settled once more against the
 * payment as it now is, so its amount and the shortfall are recorded for a person.
 */
export async function settleCdr(
  stored: StoredCdr,
  deps: PaymentDeps,
  captured?: PaymentIntent,
): Promise<Payment | null> {
  const p = await settleCdrOnce(stored, deps, captured);
  if (
    p &&
    (p.status === "released" || p.status === "expired") &&
    !p.cdrId &&
    !stored.cdr.credit
  )
    return settleCdrOnce(stored, deps, captured);
  return p;
}

async function settleCdrOnce(
  stored: StoredCdr,
  deps: PaymentDeps,
  captured?: PaymentIntent,
): Promise<Payment | null> {
  if (!stored.commandId) return null;
  let p = await deps.payments.getByCommand(stored.commandId);
  if (!p) return null;
  const onStripe =
    captured?.status === "succeeded" && captured.id === p.paymentIntentId
      ? captured
      : null;
  const cdr = stored.cdr;
  if (cdr.credit) return flag(p, "credit_cdr", deps);
  // One CDR settles a payment; another one for the same start (a correction, say) is
  // for a person: nothing more is charged or refunded automatically.
  if (p.cdrId && p.cdrId !== stored.id) {
    if (p.review === "second_cdr" && !p.reviewedAt) return p;
    // Already looked at, and this CDR was there then: not new.
    if (
      p.review === "second_cdr" &&
      p.reviewedAt &&
      Date.parse(stored.receivedAt) <= Date.parse(p.reviewedAt)
    )
      return p;
    return (
      await move(
        p,
        [p.status],
        { review: "second_cdr", reviewedAt: null },
        deps,
        "payment.review",
        {
          reason: "second_cdr",
          cdr_id: stored.id,
          cdr_amount: cdrAmount(cdr.total_cost, cdr.currency).minor,
          cdr_currency: cdr.currency,
        },
      )
    ).payment;
  }
  const { minor, vatKnown } = cdrAmount(cdr.total_cost, cdr.currency);
  const fromCdr: PaymentPatch = {
    cdrId: stored.id,
    cdrCurrency: cdr.currency,
    cdrAmount: minor,
  };

  if (p.status === "released" || p.status === "expired") {
    // The hold is gone (it expired, or the start looked like it never charged): no
    // automatic charge. Zero costs nothing.
    if (p.cdrId) return p;
    return minor === 0
      ? (await move(p, [p.status], fromCdr, deps, "payment.cdr")).payment
      : flag(p, "hold_expired", deps, {
          ...fromCdr,
          shortfallAmount: minor,
          ...expiredShortfall(p),
        });
  }
  if (p.status !== "held") return p;
  // Queued by the sweep as left behind, and its CDR came first: the CDR settles it.
  if (p.releaseReason) {
    p = await withdrawRelease(p, deps, "cdr");
    if (p.status !== "held") return p;
  }
  // Waiting for a person: an admin captures or releases it.
  if (
    p.cdrId &&
    (p.review === "currency_mismatch" || p.review === "capture_refused") &&
    !onStripe
  )
    return p;

  if (cdr.currency !== p.currency) {
    if (!onStripe)
      return flag(p, "currency_mismatch", deps, {
        ...fromCdr,
        releaseAfter: null,
      });
    // Captured on Stripe all the same (an admin's capture, or the Dashboard): keep
    // the record true, still for a person.
    return (
      await move(
        p,
        ["held"],
        {
          ...fromCdr,
          status: "captured",
          capturedAmount: onStripe.amount_received,
          releaseAfter: null,
          review: "currency_mismatch",
        },
        deps,
        "payment.captured",
        { amount: onStripe.amount_received, source: "stripe" },
      )
    ).payment;
  }

  const now = nowOf(deps);
  if (
    !onStripe &&
    p.holdExpiresAt &&
    Date.parse(p.holdExpiresAt) <= now.getTime()
  ) {
    return (
      await move(
        p,
        ["held"],
        {
          ...fromCdr,
          status: "expired",
          releaseAfter: null,
          review: minor ? "hold_expired" : null,
          shortfallAmount: minor || null,
          ...(minor ? expiredShortfall(p) : {}),
        },
        deps,
        "payment.expired",
      )
    ).payment;
  }

  if (minor === 0 && !onStripe) {
    p = await cancelHold(p, deps, "cancel", fromCdr);
    if (p.status === "released") await sendReceipt(p, stored, deps);
    return p;
  }

  const capture = Math.min(minor, p.authorizedAmount);
  let taken = capture;
  if (onStripe) taken = onStripe.amount_received;
  else if (!isDemo()) {
    if (!deps.stripe || !p.paymentIntentId) return p;
    try {
      const pi = await deps.stripe.capture(
        p.paymentIntentId,
        capture,
        holdKey(p.commandId, "capture"),
      );
      taken = pi.amount_received;
    } catch (e) {
      if (e instanceof StripeUnknownError) return p; // the sweep tries again
      if (!(e instanceof StripeError)) throw e;
      let pi: PaymentIntent;
      try {
        pi = await deps.stripe.getPaymentIntent(p.paymentIntentId);
      } catch {
        return p;
      }
      if (pi.status === "canceled")
        // The card network dropped the hold before we captured: nothing is charged.
        return flag(p, "hold_expired", deps, {
          ...fromCdr,
          status: "expired",
          releaseAfter: null,
          shortfallAmount: minor,
          ...expiredShortfall(p),
        });
      if (pi.status === "requires_capture")
        // Refused, and Stripe still holds the money (an amount it won't take, say):
        // retrying with the same key gets the same answer until the hold expires.
        // For a person, who captures an amount or releases the hold.
        return flag(p, "capture_refused", deps, {
          ...fromCdr,
          releaseAfter: null,
          error: `Stripe ${e.code ?? e.type}`.slice(0, 300),
        });
      if (pi.status !== "succeeded") {
        await deps.payments.transition(
          p.id,
          ["held"],
          { error: `Stripe ${e.code ?? e.type}`.slice(0, 300) },
          now.toISOString(),
        );
        return p;
      }
      taken = pi.amount_received;
    }
  }
  const above = minor > p.authorizedAmount;
  // A guest payment's bill above its hold, by its mode (Amendment 1, sections 2 and 7):
  // Cover the rest is the operator's choice (no review, no block); Stop at the hold is
  // reviewed, and blocks the card only when the session reported its cost (A7).
  let shortfallReason: ShortfallReason | null = null;
  let shortfallAmount: number | null = above
    ? minor - p.authorizedAmount
    : null;
  let blockCard = false;
  let aboveReview: ReviewReason | null = above ? "cdr_above_hold" : null;
  // Charge the rest: what becomes of the part above the hold (lib/payments/rest.ts).
  // Decided here with the capture, so the one write says it; a second charge itself is
  // reserved and sent after the capture is recorded.
  let plan: RestPlan = { kind: "none" };
  if (above && p.settlementMode === "charge_rest") {
    // What the payment is under review for once captured: a reason this capture
    // gives it, else the one it has.
    const other: ReviewReason | null =
      taken !== capture
        ? "refund_outside"
        : vatKnown
          ? p.review
          : "vat_unknown";
    plan = planRest(
      { ...p, ...fromCdr, status: "captured", capturedAmount: taken },
      { now, review: other, agreedMaxRest: await agreedMaxRest(p, deps) },
    );
  }
  if (above && p.settlementMode === "cover_rest") {
    shortfallReason = "covered";
    aboveReview = null;
  } else if (plan.kind === "charge") {
    // The guest pays up to the limit; the operator bears what is above it. What a
    // second charge that is not paid leaves is added when it ends.
    const over = Math.max(0, minor - (p.limitAmount ?? minor));
    shortfallAmount = over || null;
    shortfallReason = over ? "above_limit" : null;
    aboveReview = null;
  } else if (plan.kind === "skip" && plan.why !== "review") {
    const s = skipShortfall(p, minor, plan.why);
    shortfallAmount = s.shortfallAmount;
    shortfallReason = s.shortfallReason;
    aboveReview = s.review;
  } else if (above && p.settlementMode) {
    const reported = await sessionReportedCost(p, deps);
    shortfallReason = reported ? "above_hold" : "above_hold_unreported";
    blockCard = reported && p.settlementMode === "stop_at_hold";
    // Charge the rest, under review for another reason: no second charge, and that
    // reason stays the one a person looks at.
    if (p.settlementMode === "charge_rest") aboveReview = null;
  }
  // A new reason replaces an older one (a declined raise is then also a CDR above
  // the hold); without one, the older reason stays. Stripe holding another amount
  // than ours means it was captured outside this server.
  const review: ReviewReason | null =
    taken !== capture
      ? "refund_outside"
      : (aboveReview ?? (vatKnown ? null : "vat_unknown"));
  const r = await move(
    p,
    ["held"],
    {
      ...fromCdr,
      status: "captured",
      capturedAmount: taken,
      releaseAfter: null,
      ...(review ? { review, reviewedAt: null } : {}),
      shortfallAmount,
      ...(p.settlementMode ? { shortfallReason } : {}),
    },
    deps,
    "payment.captured",
    {
      amount: taken,
      cdr_amount: minor,
      ...(onStripe ? { source: "stripe" } : {}),
      ...(shortfallReason ? { shortfall_reason: shortfallReason } : {}),
    },
  );
  if (r.moved) {
    if (blockCard) await blockGuestCard(r.payment, "above_hold", deps);
    // With a second charge to come, the receipt waits for its end and names both.
    if (plan.kind !== "charge") await sendReceipt(r.payment, stored, deps);
  }
  // Charge the rest: the second charge where one is due, then the saved card is
  // deleted. Whoever recorded the capture, so a caller that lost that write to a rival
  // still sees the second charge through; it is reserved once, by its unique row.
  if (r.payment.settlementMode === "charge_rest")
    return finishRestSafely(r.payment, deps);
  return r.payment;
}

/** True when a start ended, with no session linked, at least `waitMs` before `now`. */
export function endedWithoutSession(
  c: Command | null,
  now: Date,
  waitMs = ENDED_START_WAIT_MS,
): c is Command {
  return (
    !!c &&
    (FINAL_STATUSES as readonly string[]).includes(c.status) &&
    !c.sessionId &&
    !!c.finishedAt &&
    Date.parse(c.finishedAt) + waitMs <= now.getTime()
  );
}

/**
 * A held payment its start left behind: the start ended ENDED_START_WAIT_MS ago or
 * more, in any final state, and the payment has no session, no CDR and no release
 * queued (the write that releases or queues it was lost). Queues it for release now,
 * with the reason, in one compare-and-swap that only succeeds while the payment is
 * still held with no CDR and no release queued. Null when it is not such a payment, or
 * another change got there first. Nothing is sent to Stripe here: the sweep's release
 * step does that, after it has looked for a session and a CDR again.
 */
async function queueLeftBehind(
  p: Payment,
  deps: PaymentDeps,
  now: Date,
): Promise<Payment | null> {
  if (p.status !== "held" || p.releaseAfter || p.cdrId) return null;
  // Past its expiry: marked expired below, as before.
  if (p.holdExpiresAt && Date.parse(p.holdExpiresAt) <= now.getTime())
    return null;
  const command = await deps.commands.get(p.commandId);
  if (!endedWithoutSession(command, now)) return null;
  const reason: ReleaseReason = "start_ended_no_session";
  const queued = await deps.payments.transition(
    p.id,
    ["held"],
    { releaseAfter: now.toISOString(), releaseReason: reason },
    now.toISOString(),
    { ifUnsettled: true },
  );
  if (queued)
    await audit(deps, "payment.release_queued", queued, {
      reason,
      source: "sweep",
      command_status: command.status,
      command_finished_at: command.finishedAt,
    });
  return queued;
}

/**
 * A payment still `pending` (its hold was being placed) ENDED_START_WAIT_MS after its
 * start ended: the server stopped during the hold, or the write that records the hold
 * was lost. Nothing was sent to the CPO for it. A hold may be on the card all the same.
 * A pending payment whose start has a CDR is left alone.
 *
 * First the payment is marked with the reason `hold_not_recorded`, in one
 * compare-and-swap from `pending`, before anything is asked of Stripe: a database that
 * cannot record what the sweep does (the migration that adds the reason's column not
 * applied) refuses that write, and the pass then cancels nothing. Then:
 *
 * - With the PaymentIntent known (the webhook recorded it): it is cancelled, with the
 *   same key as any release, and the payment ends `failed`, shown to an admin
 *   (`sweep_released`). While Stripe does not answer, or still shows the hold (or the
 *   payment in progress) after the cancellation was refused, the payment stays pending
 *   and the next pass tries again. A PaymentIntent Stripe shows as captured (outside
 *   this server) ends the payment `failed` and flagged `refund_outside`, with the
 *   amount Stripe took in the note and the audit entry.
 * - Without one: the payment ends `failed` and flagged `sweep_hold_unknown` (the
 *   admin's alone), so the webhook cancels a hold Stripe reports for it later, and an
 *   admin sees it until then.
 *
 * True when the payment was ended here.
 */
async function endPendingLeftBehind(
  p: Payment,
  deps: PaymentDeps,
  now: Date,
): Promise<boolean> {
  if (p.status !== "pending" || p.cdrId) return false;
  const command = await deps.commands.get(p.commandId);
  if (!endedWithoutSession(command, now)) return false;
  if ((await deps.sessions.findCdrsByCommand(p.commandId)).length) return false;
  const reason: ReleaseReason = "hold_not_recorded";
  const facts = {
    reason,
    source: "sweep",
    command_status: command.status,
    command_finished_at: command.finishedAt,
    payment_intent_known: p.paymentIntentId !== null,
  };
  if (p.releaseReason !== reason) {
    const marked = await deps.payments.transition(
      p.id,
      ["pending"],
      { releaseReason: reason },
      now.toISOString(),
    );
    if (!marked) return false;
    await audit(deps, "payment.release_queued", marked, facts);
    p = marked;
  }
  let patch: PaymentPatch;
  let taken: number | null = null;
  if (p.paymentIntentId) {
    const on = await cancelIntent(p, deps, "cancel");
    if (on === "unknown") return false;
    if (on === "canceled")
      patch = {
        review: "sweep_released",
        error: "The hold was cancelled: its start ended before it was recorded",
      };
    else if (on.status === "succeeded") {
      // Captured outside this server: money was taken. For a person.
      taken = on.amount_received;
      patch = {
        review: "refund_outside",
        error:
          `Stripe holds this payment as captured: ${taken} ${on.currency.toUpperCase()} in minor units, taken outside this server`.slice(
            0,
            300,
          ),
      };
    }
    // Still held (or in progress) on Stripe, and the cancellation was refused: the
    // payment stays pending, marked, and the next pass tries again.
    else return false;
  } else
    patch = {
      review: "sweep_hold_unknown",
      error: "The start ended before a hold was recorded",
    };
  const r = await move(
    p,
    ["pending"],
    { ...patch, status: "failed", reviewedAt: null },
    deps,
    "payment.left_behind",
    {
      ...facts,
      ...(taken === null
        ? {}
        : { stripe_status: "succeeded", stripe_amount_received: taken }),
    },
  );
  return r.moved;
}

/**
 * A payment flagged `hold_unknown` or `sweep_hold_unknown`, not reviewed, whose
 * PaymentIntent is known: the webhook was told of a hold for it and could not confirm
 * its cancellation. Stripe delivers such an event again for a few days and then stops;
 * a hold captured outside this server after that would never be heard of. So the sweep
 * asks Stripe what it holds, with one read and no write to Stripe:
 *
 * - captured (`succeeded`): flagged `refund_outside` with the amount, as the webhook
 *   flags it (flagCapturedOutside), unless the webhook or a person got there first;
 * - anything else, or no answer: the payment stays as it is, for the webhook or a
 *   person.
 *
 * Whenever the payment was not flagged here, only its `updatedAt` is written, which is
 * how the next lookup of this payment waits OUTSIDE_LOOKUP_EVERY_MS. That holds for
 * every way out: Stripe's answer, a flag that lost to another write, and an error that
 * is not Stripe's (it is thrown on, after the write). Otherwise such a payment would
 * be asked about on every pass, ahead of the others.
 *
 * True when the payment was flagged here.
 */
async function lookUpHoldUnknown(
  p: Payment,
  deps: PaymentDeps,
  now: Date,
): Promise<boolean> {
  if (!deps.stripe || !p.paymentIntentId) return false;
  let flagged = false;
  try {
    flagged = await flagIfCapturedOutside(
      p,
      p.paymentIntentId,
      deps.stripe,
      deps,
    );
  } finally {
    if (!flagged)
      try {
        // Whatever its status is by now: the wait is not a change of the payment.
        await deps.payments.transition(
          p.id,
          PAYMENT_STATUSES,
          {},
          now.toISOString(),
        );
      } catch (e) {
        console.error(
          `Recording the Stripe lookup of payment ${p.id} failed: ${logText(e)}`,
        );
      }
  }
  return flagged;
}

async function flagIfCapturedOutside(
  p: Payment,
  paymentIntentId: string,
  stripe: NonNullable<PaymentDeps["stripe"]>,
  deps: PaymentDeps,
): Promise<boolean> {
  let pi: PaymentIntent | null = null;
  try {
    pi = await stripe.getPaymentIntent(paymentIntentId);
  } catch (e) {
    // No answer, or a refusal: asked again after the wait.
    if (!(e instanceof StripeError) && !(e instanceof StripeUnknownError))
      throw e;
  }
  if (pi?.status !== "succeeded") return false;
  // As it is now: the webhook may have flagged it, or a person closed the review.
  const fresh = await reread(p.id, deps);
  if (
    !isHoldUnknown(fresh.review) ||
    fresh.reviewedAt ||
    fresh.paymentIntentId !== paymentIntentId
  )
    return false;
  return !!(await flagCapturedOutside(fresh, pi, deps, { source: "sweep" }));
}

/**
 * The scheduled pass over held payments (the cron route), since events are not queued:
 *
 * - a hold its start left behind (queueLeftBehind): queued for release, with its reason;
 * - a hold queued for release: released, unless a session appeared for its start
 *   (then it waits for the CDR);
 * - a hold whose start has a CDR: settled from it;
 * - a hold past its expiry with no CDR: marked expired (a CDR that comes later goes to
 *   review);
 * - a payment still pending long after its start ended (endPendingLeftBehind);
 * - a payment flagged `hold_unknown` or `sweep_hold_unknown` with a PaymentIntent:
 *   looked up on Stripe, at most OUTSIDE_LOOKUPS_PER_PASS a pass and each at most once
 *   per OUTSIDE_LOOKUP_EVERY_MS (lookUpHoldUnknown). Not in demo mode;
 * - Charge the rest (sweepRests, lib/payments/rest.ts): a second charge with no answer
 *   is sent again with the same key, or ended at its deadline; the cancel of a failed
 *   one is retried; a saved card is deleted once its payment can take no second charge,
 *   and at the deadline in any case.
 *
 * A payment with a linked session or a CDR is never released here. Every release uses
 * the idempotency key `emsp:<command>:cancel`, so a pass that runs twice, or again
 * after Stripe did not answer, cancels once.
 *
 * A pass takes up payments for SWEEP_BUDGET_MS (`budgetMs`) in all, one budget shared by
 * its steps: past that, the payments it has not started, in whichever step, wait
 * for the next pass.
 *
 * A pass that gets through records when it ran (`markSwept`), cut short or not: live
 * holds are refused when it has not run for SWEEP_MAX_AGE_MS (lib/payments/hold.ts).
 */
export async function sweepPayments(
  deps: PaymentDeps,
  { limit = 100, budgetMs = SWEEP_BUDGET_MS } = {},
): Promise<{ settled: number; released: number; expired: number }> {
  const out = { settled: 0, released: 0, expired: 0 };
  const now = nowOf(deps);
  const until = now.getTime() + budgetMs;
  /** Payments not started because the pass was out of time. */
  let left = 0;
  const outOfTime = () => {
    if (nowOf(deps).getTime() < until) return false;
    left++;
    return true;
  };
  const cdrOf = async (p: Payment) =>
    await deps.sessions.findCdrsByCommand(p.commandId);
  for (const held of await deps.payments.listHeld(limit)) {
    if (outOfTime()) continue;
    try {
      let p = held;
      if (p.cdrId) continue; // waiting for a person (currency_mismatch)
      let cdrs = await cdrOf(p);
      if (!cdrs.length) {
        const queued = await queueLeftBehind(p, deps, now);
        if (queued) {
          p = queued;
          // A CDR that came in between settles it instead.
          cdrs = await cdrOf(p);
        }
      }
      const cdr = cdrs.find((c) => !c.cdr.credit);
      if (cdr) {
        p = (await settleCdr(cdr, deps)) ?? p;
        if (p.status !== "held") out.settled++;
        continue;
      }
      if (p.releaseAfter && Date.parse(p.releaseAfter) <= now.getTime()) {
        const command = await deps.commands.get(p.commandId);
        // A hold queued with a reason is released only with no CDR at all for its
        // start, a credit CDR included.
        const kept = !!p.releaseReason && cdrs.length > 0;
        if (
          !kept &&
          (!command?.sessionId || command.status === "hold_failed")
        ) {
          // Released only while still queued: a session linked during the cancel
          // took it off the queue.
          const done = await cancelHold(
            p,
            deps,
            "cancel",
            {},
            { ifQueued: true },
          );
          if (done.status === "released") out.released++;
          continue;
        }
        // A session (or a CDR) appeared after all: its CDR settles the payment.
        p = await withdrawRelease(p, deps, "sweep");
        if (p.status !== "held") continue;
      }
      if (p.holdExpiresAt && Date.parse(p.holdExpiresAt) <= now.getTime()) {
        const r = await move(
          p,
          ["held"],
          { status: "expired", releaseAfter: null },
          deps,
          "payment.expired",
        );
        if (r.moved) out.expired++;
      }
    } catch (e) {
      console.error(`Payment sweep of ${held.id} failed: ${logText(e)}`);
    }
  }
  // Only payments old enough for their start to have ended and waited.
  const before = new Date(now.getTime() - ENDED_START_WAIT_MS).toISOString();
  let pending: Payment[] = [];
  try {
    pending = await deps.payments.listPending(before, limit);
  } catch (e) {
    console.error(`Listing pending payments failed: ${logText(e)}`);
  }
  for (const p of pending) {
    if (outOfTime()) continue;
    try {
      await endPendingLeftBehind(p, deps, now);
    } catch (e) {
      console.error(`Payment sweep of ${p.id} failed: ${logText(e)}`);
    }
  }
  let unknown: Payment[] = [];
  if (deps.stripe && !isDemo())
    try {
      unknown = await deps.payments.listHoldUnknown(
        new Date(now.getTime() - OUTSIDE_LOOKUP_FOR_MS).toISOString(),
        new Date(now.getTime() - OUTSIDE_LOOKUP_EVERY_MS).toISOString(),
        Math.min(limit, OUTSIDE_LOOKUPS_PER_PASS),
      );
    } catch (e) {
      console.error(
        `Listing payments with an unknown hold failed: ${logText(e)}`,
      );
    }
  for (const p of unknown) {
    if (outOfTime()) continue;
    try {
      await lookUpHoldUnknown(p, deps, now);
    } catch (e) {
      console.error(`Payment sweep of ${p.id} failed: ${logText(e)}`);
    }
  }
  // Second charges and saved cards of Charge the rest (lib/payments/rest.ts).
  try {
    await sweepRests(deps, { limit, outOfTime });
  } catch (e) {
    console.error(`Second-charge sweep failed: ${logText(e)}`);
  }
  if (left)
    console.error(
      `Payment sweep ran out of time (${budgetMs} ms): ${left} payments wait for the next pass`,
    );
  try {
    await deps.payments.markSwept(now.toISOString());
  } catch (e) {
    console.error(`Recording the payment sweep failed: ${logText(e)}`);
  }
  return out;
}

/**
 * A session linked to its start came: a hold queued for release in case none came (an
 * accepted start, or one with no answer) now waits for the session's CDR instead.
 */
export async function keepHoldForSession(
  stored: StoredSession,
  deps: PaymentDeps,
): Promise<void> {
  if (!stored.commandId) return;
  const p = await deps.payments.getByCommand(stored.commandId);
  if (!p || p.status !== "held" || !p.releaseAfter) return;
  const kept = await deps.payments.transition(
    p.id,
    ["held"],
    { releaseAfter: null, ...unqueued(p) },
    nowOf(deps).toISOString(),
  );
  if (kept) await audit(deps, "payment.session_linked", kept);
}

/** Why we stop a session whose hold could not be raised: stored and shown to the driver. */
export const INCREMENT_DECLINED_REASON =
  "Stopped because your card did not allow a higher payment hold.";

/**
 * Incremental authorization (off unless STRIPE_INCREMENTAL_AUTH is on): when a running
 * session's cost reaches HOLD_INCREMENT_AT_PERCENT of the hold, raise the hold by
 * another HOLD_AMOUNTS step, with the key `emsp:<command>:increment:<n>`. If the card
 * declines the raise (or MAX_INCREMENTS is reached), ask the CPO to stop the session,
 * store the reason on the session and the payment, flag the payment for review, and
 * emit `hold_increment_declined`. Any other Stripe refusal (a raise this hold can't
 * take) is not the driver's card saying no: the hold is no longer raised and the
 * session goes on, as with incremental authorization off. Never charges beyond what
 * is authorised.
 */
export async function maybeIncrement(
  stored: StoredSession,
  deps: PaymentDeps,
  commandDeps: () => CommandDeps,
): Promise<Payment | null> {
  if (!config.incrementalAuth.enabled || !stored.commandId) return null;
  const s = stored.session;
  if (s.status !== "ACTIVE" || !s.total_cost) return null;
  const p = await deps.payments.getByCommand(stored.commandId);
  if (!p || p.status !== "held" || !p.incrementalAvailable) return null;
  if (s.currency !== p.currency) return null;
  const cost = cdrAmount(s.total_cost, s.currency).minor;
  const threshold = Math.ceil(
    (p.authorizedAmount * config.incrementalAuth.atPercent) / 100,
  );
  if (cost < threshold) return null;

  const n = p.increments + 1;
  const amount = p.authorizedAmount + p.holdAmount;
  let declined = n > MAX_INCREMENTS;
  let authorized = amount;
  if (!declined && !isDemo()) {
    if (!deps.stripe || !p.paymentIntentId) return null;
    try {
      const pi = await deps.stripe.incrementAuthorization(
        p.paymentIntentId,
        amount,
        holdKey(p.commandId, `increment:${n}`),
      );
      authorized = pi.amount_capturable;
    } catch (e) {
      if (e instanceof StripeUnknownError) return p; // the next update tries again
      if (!(e instanceof StripeError)) throw e;
      if (!e.isCardError) {
        const off = await deps.payments.transition(
          p.id,
          ["held"],
          {
            incrementalAvailable: false,
            error: `Stripe ${e.code ?? e.type}`.slice(0, 300),
          },
          nowOf(deps).toISOString(),
          { ifIncrements: p.increments },
        );
        if (off)
          await audit(deps, "payment.increment_failed", off, {
            code: e.code ?? e.type,
            n,
          });
        return off ?? reread(p.id, deps);
      }
      declined = true;
    }
  }
  const now = nowOf(deps).toISOString();
  if (!declined) {
    const raised = await deps.payments.transition(
      p.id,
      ["held"],
      { authorizedAmount: authorized, increments: n },
      now,
      { ifIncrements: p.increments },
    );
    if (raised)
      await audit(deps, "payment.increment", raised, { amount: authorized, n });
    return raised ?? reread(p.id, deps);
  }
  return declineIncrement(stored, p, deps, commandDeps);
}

/**
 * A raise of `p`'s hold was declined (or MAX_INCREMENTS reached): flag the payment,
 * store why on the session and the payment, emit `hold_increment_declined` and ask the
 * CPO to stop the session. Only the caller whose compare-and-swap uses the attempt's
 * number does this, so the session is stopped once. Demo mode also comes here for its
 * demo card that declines raises (lib/driver-app/demo-charging.ts).
 */
export async function declineIncrement(
  stored: StoredSession,
  p: Payment,
  deps: PaymentDeps,
  commandDeps: () => CommandDeps,
): Promise<Payment | null> {
  const s = stored.session;
  const n = p.increments + 1;
  const now = nowOf(deps).toISOString();
  // Declined: this attempt's number is used, so one caller alone stops the session.
  const stopped = await deps.payments.transition(
    p.id,
    ["held"],
    {
      increments: n,
      incrementalAvailable: false,
      review: "increment_declined",
      stopReason: INCREMENT_DECLINED_REASON,
    },
    now,
    { ifIncrements: p.increments },
  );
  if (!stopped) return reread(p.id, deps);
  await audit(deps, "payment.increment_declined", stopped, { n });
  await deps.sessions.setStopReason(stored.id, INCREMENT_DECLINED_REASON, now);
  await emitPaymentEvent({
    type: "hold_increment_declined",
    paymentId: stopped.id,
    commandId: stopped.commandId,
    driverRef: stopped.driverRef,
    sessionId: s.id,
    authorizedAmount: stopped.authorizedAmount,
    currency: stopped.currency,
    stopReason: INCREMENT_DECLINED_REASON,
  });
  await emitPaymentEvent({
    type: "payment.review",
    paymentId: stopped.id,
    commandId: stopped.commandId,
    driverRef: stopped.driverRef,
  });
  try {
    await stopSession(
      {
        driverRef: stopped.driverRef,
        requestId: `hold-declined:${stopped.id}`,
        peerId: stored.peerId,
        sessionId: s.id,
      },
      { ...commandDeps(), actor: "payments" },
    );
  } catch (e) {
    // The payment is flagged: an admin sees it even if the stop did not go out.
    console.error(
      `Stopping the session of payment ${stopped.id} failed: ${logText(e)}`,
    );
  }
  return stopped;
}

const REQUEST_ID = /^[A-Za-z0-9._:-]{8,64}$/;

/**
 * Refunds part or all of a captured payment. `requestId` is the admin's: the same one
 * again never refunds twice, and retries a refund whose outcome was unknown.
 *
 * A payment with a second charge (Charge the rest) is refunded across its two charges
 * from the one amount the admin gives (`refundCharges`); this returns the refund of the
 * hold's charge where the request made one, else the second charge's.
 */
export async function refundPayment(
  input: {
    paymentId: string;
    amount: number;
    requestId: string;
    reason?: string;
  },
  deps: PaymentDeps,
): Promise<Refund> {
  const { refunds } = await refundCharges(input, deps);
  return refunds.find((r) => r.charge === "hold") ?? refunds[0];
}

/** The Stripe idempotency key of a refund: per request, and per charge. */
export const refundKey = (commandId: string, refund: Refund) =>
  holdKey(
    commandId,
    `refund:${refund.requestId}${refund.charge === "rest" ? ":rest" : ""}`,
  );

/**
 * Refunds one amount across a payment's charges (Amendment 1, section 6, decision A6):
 * from the second charge first, then from the captured hold. Stripe refunds a charge
 * only up to its own amount, so this makes up to two refunds, each with its own row,
 * idempotency key and status. Refunds are reserved and summed per charge
 * (emsp_payment_reserve_refund), so `refunded <= charged` holds for each on its own.
 *
 * **A charge under an open dispute is skipped**: its money is with the bank, so only
 * what the other charge still holds can be refunded.
 *
 * The same request ID again never refunds twice: it finds its rows, and sends again
 * only a part that Stripe has not answered. Each part is sent whatever became of the
 * other; if one could not be made, this throws after both were tried.
 */
export async function refundCharges(
  input: {
    paymentId: string;
    amount: number;
    requestId: string;
    reason?: string;
  },
  deps: PaymentDeps,
): Promise<{ refunds: Refund[] }> {
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0)
    throw new PaymentError("Enter an amount in minor units (cents), above 0.");
  if (!REQUEST_ID.test(input.requestId))
    throw new PaymentError("Invalid request ID.");
  const reason = input.reason?.trim().slice(0, 300) ?? "";
  if (!reason) throw new PaymentError("Give a reason for the refund.");
  const p = await deps.payments.get(input.paymentId);
  if (!p) throw new PaymentError("No such payment.", 404);
  if (p.status !== "captured")
    throw new PaymentError("Only a captured payment can be refunded.");
  const rest: RestCharge | null =
    p.settlementMode === "charge_rest"
      ? await deps.payments.getRest(p.id)
      : null;
  const all = await deps.payments.listRefunds(p.id);
  const mine = all.filter((r) => r.requestId === input.requestId);
  const reserve = async (charge: "hold" | "rest", amount: number) => {
    const reserved = await deps.payments.reserveRefund({
      paymentId: p.id,
      requestId: input.requestId,
      amount,
      reason,
      actor: deps.actor ?? "admin",
      charge,
    });
    if (reserved.outcome === "not_found")
      throw new PaymentError("No such payment.", 404);
    if (!reserved.refund)
      throw new PaymentError("That is more than what is left to refund.");
    if (reserved.outcome === "replayed" && reserved.refund.amount !== amount)
      throw new PaymentError(
        "This request ID was used for another refund.",
        409,
      );
    return reserved.refund;
  };

  let parts: Refund[];
  if (mine.length) {
    // A replay: its rows say how it was split. One that reserved the second charge's
    // part and stopped before the hold's (the rest is always reserved first) reserves
    // the remainder now.
    const sum = mine.reduce((n, r) => n + r.amount, 0);
    // Only then is a part missing: the one row is the second charge's and took all
    // that charge had left. Anything else is another amount under the same ID.
    const onlyRest =
      mine.length === 1 &&
      mine[0].charge === "rest" &&
      refundableOf(p, rest, all).rest === 0;
    if (sum > input.amount || (sum < input.amount && !onlyRest))
      throw new PaymentError(
        "This request ID was used for another refund.",
        409,
      );
    parts = [...mine];
    if (sum < input.amount) {
      if (p.holdDisputedAt)
        throw new PaymentError(
          "That is more than what is left to refund: the first charge is disputed, and its money is with the bank.",
        );
      parts.push(await reserve("hold", input.amount - sum));
    }
  } else {
    const left = refundableOf(p, rest, all);
    if (input.amount > left.total)
      throw new PaymentError(
        left.disputed.length
          ? `That is more than what is left to refund. The ${left.disputed[0] === "hold" ? "first" : "second"} charge is disputed: its money is with the bank, so it cannot be refunded from here.`
          : "That is more than what is left to refund.",
      );
    const fromRest = Math.min(input.amount, left.rest);
    const fromHold = input.amount - fromRest;
    parts = [];
    if (fromRest > 0) parts.push(await reserve("rest", fromRest));
    if (fromHold > 0) parts.push(await reserve("hold", fromHold));
  }

  const done: Refund[] = [];
  let failure: PaymentError | null = null;
  for (const part of parts) {
    try {
      done.push(await sendRefund(p, rest, part, reason, deps));
    } catch (e) {
      if (!(e instanceof PaymentError)) throw e;
      failure ??= e;
      const now = (await deps.payments.listRefunds(p.id)).find(
        (r) => r.id === part.id,
      );
      done.push(now ?? part);
    }
  }
  if (failure) throw failure;
  return { refunds: done };
}

/** Sends one reserved refund to Stripe, against its own charge's PaymentIntent. */
async function sendRefund(
  p: Payment,
  rest: RestCharge | null,
  reserved: Refund,
  reason: string,
  deps: PaymentDeps,
): Promise<Refund> {
  let refund = reserved;
  // Settled, or at Stripe already (pending there, or waiting on the bank): its webhook
  // settles it. Sending it again could refund twice once Stripe forgets the key.
  if (refund.status !== "pending" || refund.stripeRefundId) return refund;

  if (isDemo()) {
    refund =
      (await deps.payments.settleRefund(refund.id, "succeeded", null)) ??
      refund;
    await audit(deps, "payment.refund_succeeded", await reread(p.id, deps), {
      refund_id: refund.id,
      amount: refund.amount,
      charge: refund.charge,
      reason,
      demo: true,
    });
    return refund;
  }
  const intent =
    refund.charge === "rest" ? rest?.paymentIntentId : p.paymentIntentId;
  if (!deps.stripe || !intent)
    throw new PaymentError("Payments are not set up on this network.", 503);
  try {
    const r = await deps.stripe.refund(
      {
        paymentIntent: intent,
        amount: refund.amount,
        metadata: { payment_id: p.id, refund_id: refund.id },
      },
      refundKey(p.commandId, refund),
    );
    refund =
      (await deps.payments.settleRefund(
        refund.id,
        refundStatusOf(r.status),
        r.id,
      )) ?? refund;
  } catch (e) {
    if (e instanceof StripeUnknownError)
      throw new PaymentError(
        "Stripe did not answer. Send the same refund again to retry it; it will not refund twice.",
        502,
      );
    if (!(e instanceof StripeError)) throw e;
    refund =
      (await deps.payments.settleRefund(refund.id, "failed", null)) ?? refund;
    await audit(deps, "payment.refund_failed", p, {
      code: e.code ?? e.type,
      refund_id: refund.id,
      amount: refund.amount,
      charge: refund.charge,
      reason,
    });
    throw new PaymentError(`Stripe refused the refund (${e.code ?? e.type}).`);
  }
  await audit(
    deps,
    `payment.refund_${refund.status}`,
    await reread(p.id, deps),
    {
      refund_id: refund.id,
      amount: refund.amount,
      charge: refund.charge,
      reason,
    },
  );
  return refund;
}

/** An admin's decision for a held payment under review: capture up to the hold. */
export async function captureForReview(
  input: { paymentId: string; amount: number },
  deps: PaymentDeps,
): Promise<Payment> {
  const p = await deps.payments.get(input.paymentId);
  if (!p) throw new PaymentError("No such payment.", 404);
  if (p.status !== "held")
    throw new PaymentError("Only a held payment can be captured.");
  if (
    !Number.isSafeInteger(input.amount) ||
    input.amount <= 0 ||
    input.amount > p.authorizedAmount
  )
    throw new PaymentError("The amount must be above 0 and at most the hold.");
  let captured = input.amount;
  if (!isDemo()) {
    if (!deps.stripe || !p.paymentIntentId)
      throw new PaymentError("Payments are not set up on this network.", 503);
    try {
      captured = (
        await deps.stripe.capture(
          p.paymentIntentId,
          input.amount,
          holdKey(p.commandId, `capture:review:${input.amount}`),
        )
      ).amount_received;
    } catch (e) {
      if (e instanceof StripeUnknownError)
        throw new PaymentError("Stripe did not answer. Try again.", 502);
      if (!(e instanceof StripeError)) throw e;
      // Refused: perhaps captured already (an earlier try whose answer was lost, with
      // another amount and so another key) or dropped. Go by what Stripe holds.
      let pi: PaymentIntent | null = null;
      try {
        pi = await deps.stripe.getPaymentIntent(p.paymentIntentId);
      } catch {
        // Unknown: refuse below; the payment stays held for another try.
      }
      if (pi?.status === "succeeded")
        return (
          await move(
            p,
            ["held"],
            {
              status: "captured",
              capturedAmount: pi.amount_received,
              releaseAfter: null,
              reviewedAt: nowOf(deps).toISOString(),
            },
            deps,
            "payment.captured",
            { amount: pi.amount_received, source: "stripe" },
          )
        ).payment;
      if (pi?.status === "canceled") {
        await syncFromStripe(p, pi, deps);
        throw new PaymentError(
          "The hold is gone on Stripe (it expired or was cancelled): nothing was charged.",
        );
      }
      throw new PaymentError(
        `Stripe refused the capture (${e.code ?? e.type}).`,
      );
    }
  }
  return (
    await move(
      p,
      ["held"],
      {
        status: "captured",
        capturedAmount: captured,
        releaseAfter: null,
        reviewedAt: nowOf(deps).toISOString(),
      },
      deps,
      "payment.captured",
      { amount: captured, source: "admin" },
    )
  ).payment;
}

/** An admin's decision for a held payment under review: release the hold. */
export async function releaseForReview(
  paymentId: string,
  deps: PaymentDeps,
): Promise<Payment> {
  const p = await deps.payments.get(paymentId);
  if (!p) throw new PaymentError("No such payment.", 404);
  if (p.status !== "held")
    throw new PaymentError("Only a held payment can be released.");
  const done = await cancelHold(p, deps, "cancel", {
    reviewedAt: nowOf(deps).toISOString(),
  });
  if (done.status !== "released")
    throw new PaymentError(
      "Stripe did not release the hold yet. Try again.",
      502,
    );
  return done;
}

/** Marks a payment under review as dealt with. */
export async function markReviewed(
  paymentId: string,
  deps: PaymentDeps,
): Promise<Payment> {
  const p = await deps.payments.get(paymentId);
  if (!p || !p.review)
    throw new PaymentError("No such payment under review.", 404);
  if (p.reviewedAt) return p;
  return (
    await move(
      p,
      [p.status],
      { reviewedAt: nowOf(deps).toISOString() },
      deps,
      "payment.reviewed",
    )
  ).payment;
}
