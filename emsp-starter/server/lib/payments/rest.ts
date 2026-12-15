import "server-only";
import { isDemo } from "@/lib/server/demo";
import { logText } from "@/lib/server/log-error";
import { placeName } from "./card-step";
import type { GuestBlock } from "@/lib/guests/store";
import type { PaymentDeps } from "./registry";
import {
  audit,
  holdKey,
  nowOf,
  sendReceipt,
  sessionReportedCost,
  tryBlockGuestCard,
} from "./settle";
import {
  PAYMENT_STATUSES,
  type ChargeKind,
  type Payment,
  type PaymentPatch,
  type Refund,
  type RestCharge,
  type ReviewReason,
  type ShortfallReason,
} from "./store";
import { StripeError, StripeUnknownError, type PaymentIntent } from "./stripe";

/**
 * The second charge of Charge the rest (design/guest-charging/AMENDMENT-1.md, sections
 * 2, 5, 6 and 12, with N2, N3 and N5 of "To be settled in build").
 *
 * When a guest payment in that mode is captured from a bill above its hold, the amount
 * above the hold, `min(bill, limit) − hold`, is charged once to the card the card step
 * saved. `finishRest` is the one function that takes a payment from wherever it is to
 * the end of that, and then deletes the saved card. The CDR's settlement, the Stripe
 * webhook and the payment sweep all call it, at once or again: every step is a
 * compare-and-swap, and every Stripe write has its own idempotency key.
 *
 * The rules:
 *
 * - **At most one second charge per payment.** A row is reserved for it before Stripe
 *   is asked (`emsp_payment_rest_charges`, unique on the payment). A retry, a second
 *   CDR, or a race between the listener, the sweep and the webhook finds that row.
 * - It is made only for a captured payment whose bill is in the hold's currency, that
 *   is not disputed and not under review for another reason, before its deadline, and
 *   never for more than the guest agreed to.
 * - An amount under Stripe's minimum is not sent (`rest_below_minimum`); Stripe's own
 *   `amount_too_small` ends the same way.
 * - **Only the bank's answer is a refusal**: a card error ends it (`rest_refused`, or
 *   `rest_needs_customer` for `authentication_required`). No answer, a rate limit or
 *   any other Stripe error leaves the row `pending`, and the sweep sends the same
 *   request again with the same key (`emsp:<command>:rest`). Once that key may have
 *   expired at Stripe, the Customer's PaymentIntents are looked up first, and one found
 *   with `kind: rest` and this `payment_id` gives the result: a second one is never sent.
 * - **A failed second charge is cancelled** (`emsp:<command>:rest-cancel`) before the
 *   card is deleted. A cancel with no answer is retried, and the card stays until it is
 *   known. A cancel refused because the PaymentIntent succeeded after all is recorded
 *   as money received.
 * - **Nothing is sent after the deadline.** A row still `pending` then is looked up
 *   once on Stripe: one that succeeded is recorded; otherwise any PaymentIntent found
 *   is cancelled and the row is set `failed` (`rest_too_late`, review
 *   `rest_not_charged`), also when the lookup got no answer. At the deadline the card
 *   is always deleted; a cancel that got no answer is retried afterwards (N2).
 * - **A success that comes late** (Stripe reports the money as received after the row
 *   was set `failed`) is recorded: the row becomes `succeeded`, the shortfall is taken
 *   back, and the payment goes to review as `rest_late_success`. It is never charged
 *   again and never refunded automatically (N3).
 * - **The row is written first, the payment after it**, in two writes. Should the
 *   second be lost, `finishRest` writes it on its next pass from what the row says
 *   (`repairEnded`): the shortfall and review of a charge that was not paid, or the
 *   correction of one paid late. The card block of a charge the bank declined is a
 *   third write: a later pass makes it where it is missing, once per payment. A block
 *   is not made for a charge that was paid after all, and one made just before the
 *   money came is lifted, unless this payment or another one of the same card still
 *   asks for the card to be blocked.
 * - **A dispute before the second charge** skips it (`rest_skipped_dispute`) and the
 *   card is deleted at once (N5).
 * - The saved card and its Customer are deleted as soon as the payment can take no
 *   second charge, and never kept past the deadline.
 *
 * Demo mode charges nothing: its second charge is marked as made, with no card.
 */

/**
 * Stripe's minimum charge, in minor units, for the currencies we know it for. It
 * depends on the Stripe account's settlement currency, so this table can be wrong:
 * Stripe's own `amount_too_small` is handled the same way. A currency not listed is
 * sent, and Stripe decides.
 */
export const REST_MINIMUMS: Readonly<Record<string, number>> = {
  EUR: 50,
  USD: 50,
  GBP: 30,
  CHF: 50,
  CAD: 50,
  AUD: 50,
  NZD: 50,
  DKK: 250,
  NOK: 300,
  SEK: 300,
  PLN: 200,
  CZK: 1500,
  HUF: 17500,
  RON: 200,
  JPY: 50,
};

export const restMinimum = (currency: string): number =>
  REST_MINIMUMS[currency.toUpperCase()] ?? 0;

/**
 * How long after a second charge was reserved its idempotency key is surely still held
 * by Stripe (it keeps keys at least 24 hours). After that the sweep looks the
 * PaymentIntent up before it sends anything.
 */
export const REST_KEY_SAFE_MS = 23 * 60 * 60_000;

/** The amount above the hold a Charge the rest payment would charge: 0 when none. */
export function restAmount(
  p: Pick<
    Payment,
    | "settlementMode"
    | "cdrAmount"
    | "cdrCurrency"
    | "currency"
    | "limitAmount"
    | "holdAmount"
  >,
): number {
  if (
    p.settlementMode !== "charge_rest" ||
    p.cdrAmount === null ||
    p.limitAmount === null ||
    p.cdrCurrency !== p.currency
  )
    return 0;
  return Math.max(0, Math.min(p.cdrAmount, p.limitAmount) - p.holdAmount);
}

/** The part of the bill above the session limit, which the operator always bears. */
export const aboveLimit = (
  p: Pick<Payment, "cdrAmount" | "limitAmount">,
): number =>
  p.cdrAmount !== null && p.limitAmount !== null
    ? Math.max(0, p.cdrAmount - p.limitAmount)
    : 0;

/** The shortfall reasons that say no second charge is to come for a payment. */
const DECIDED: readonly (ShortfallReason | null)[] = [
  "above_hold",
  "above_hold_unreported",
  "covered",
  "rest_refused",
  "rest_needs_customer",
  "rest_too_late",
  "rest_below_minimum",
  "rest_skipped_dispute",
  "hold_expired",
];

/**
 * The shortfall reasons a second charge that was not paid leaves on its payment. A
 * payment whose row is `succeeded` and that still has one of them was paid late, with
 * the write that says so lost.
 */
const UNPAID: readonly (ShortfallReason | null)[] = [
  "rest_refused",
  "rest_needs_customer",
  "rest_too_late",
  "rest_below_minimum",
  "rest_skipped_dispute",
];

/**
 * The shortfall reasons of a captured payment whose second charge has not ended: what
 * the capture writes when one is to be made (nothing, or the part above the limit). A
 * payment whose row is `failed` and that still has one of them lost the write of the
 * failure.
 */
const OPEN: readonly (ShortfallReason | null)[] = [null, "above_limit"];

export type RestPlan =
  /** Nothing above the hold to charge (or not a Charge the rest payment). */
  | { kind: "none" }
  /** A second charge of `amount`. */
  | { kind: "charge"; amount: number }
  /**
   * The bill is above the hold and no second charge is made:
   *
   * - `dispute`: the payment is disputed (N5);
   * - `review`: it is under review for another reason;
   * - `deadline`: the deadline has passed (or none is recorded);
   * - `no_card`: no saved card to charge;
   * - `no_agreement`: no agreement on record for the charge;
   * - `minimum`: the amount is under Stripe's minimum.
   */
  | {
      kind: "skip";
      why:
        | "dispute"
        | "review"
        | "deadline"
        | "no_card"
        | "no_agreement"
        | "minimum";
    };

/**
 * What to do about the part of a bill above the hold. `p` is the payment as captured
 * (its CDR amount and currency on it); `review` the review it is, or is about to be,
 * under.
 */
export function planRest(
  p: Payment,
  ctx: {
    now: Date;
    review: ReviewReason | null;
    /** The maximum the guest agreed to (`agreed_max_rest`); null without a record. */
    agreedMaxRest: number | null;
  },
): RestPlan {
  const rest = restAmount(p);
  if (rest <= 0) return { kind: "none" };
  if (p.holdDisputedAt || ctx.review === "dispute")
    return { kind: "skip", why: "dispute" };
  if (ctx.review) return { kind: "skip", why: "review" };
  if (ctx.agreedMaxRest === null || ctx.agreedMaxRest <= 0)
    return { kind: "skip", why: "no_agreement" };
  if (!isDemo()) {
    if (!p.restDeadline || Date.parse(p.restDeadline) <= ctx.now.getTime())
      return { kind: "skip", why: "deadline" };
    if (!p.stripeCustomerId || !p.paymentMethodId || p.cardDeletedAt)
      return { kind: "skip", why: "no_card" };
  }
  // Never more than the guest agreed to.
  const amount = Math.min(rest, ctx.agreedMaxRest);
  if (amount < restMinimum(p.currency)) return { kind: "skip", why: "minimum" };
  return { kind: "charge", amount };
}

/** The agreed maximum of a payment's charge; null without a record of the agreement. */
export async function agreedMaxRest(
  p: Payment,
  deps: PaymentDeps,
): Promise<number | null> {
  const charge = await deps.guests?.getChargeById(p.commandId);
  return charge?.agreementVersion && charge.agreedAt
    ? charge.agreedMaxRest
    : null;
}

/**
 * The shortfall a skipped second charge leaves, for every reason but `review` (whose
 * reason depends on the session: lib/payments/settle.ts): the whole part of the bill
 * above the hold, the reason, and the review where the amendment's table has one.
 */
export function skipShortfall(
  p: Pick<Payment, "holdAmount">,
  bill: number,
  why: Exclude<Extract<RestPlan, { kind: "skip" }>["why"], "review">,
): {
  shortfallAmount: number;
  shortfallReason: ShortfallReason;
  review: ReviewReason | null;
} {
  const shortfallAmount = bill - p.holdAmount;
  if (why === "dispute")
    // The payment is under review as disputed already.
    return {
      shortfallAmount,
      shortfallReason: "rest_skipped_dispute",
      review: null,
    };
  if (why === "minimum")
    return {
      shortfallAmount,
      shortfallReason: "rest_below_minimum",
      review: null,
    };
  // `deadline`, `no_card` and `no_agreement` share `rest_too_late`. The reasons a
  // payment can carry are fixed by a check constraint in the database
  // (emsp_payments_shortfall_reason_check), so a reason of their own would need a
  // migration. For a person they are the same case: nothing was charged, nothing can be
  // any more, and the payment is reviewed as `rest_not_charged`. Which of the three it
  // was is in the audit log (`payment.rest_skipped`, `why`), and for a reserved charge
  // that found no card, in the row's `failure_code` (`no_card`).
  return {
    shortfallAmount,
    shortfallReason: "rest_too_late",
    review: "rest_not_charged",
  };
}

/** The shortfall once the second charge is paid: only what is above the limit. */
const paidShortfall = (p: Payment): PaymentPatch => {
  const over = aboveLimit(p);
  return {
    shortfallAmount: over || null,
    shortfallReason: over ? "above_limit" : null,
  };
};

const metadataOf = (p: Payment) => ({
  payment_id: p.id,
  command_id: p.commandId,
  kind: "rest",
});

/** True when a PaymentIntent is this payment's second charge, by what we put on it. */
export const isRestIntentOf = (pi: PaymentIntent, p: Payment): boolean =>
  pi.metadata?.kind === "rest" &&
  pi.metadata?.payment_id === p.id &&
  pi.metadata?.command_id === p.commandId;

async function fresh(p: Payment, deps: PaymentDeps): Promise<Payment> {
  return (await deps.payments.get(p.id)) ?? p;
}

/**
 * Looks on Stripe for the payment's second charge: the PaymentIntents of its Customer
 * with `kind: rest` and this `payment_id`. Any other PaymentIntent of the Customer (the
 * hold's) is ignored. "unknown" when Stripe does not answer or cannot be asked.
 */
export async function findRestIntent(
  p: Payment,
  rest: RestCharge,
  deps: PaymentDeps,
): Promise<PaymentIntent | null | "unknown"> {
  if (!deps.stripe) return "unknown";
  try {
    if (rest.paymentIntentId) {
      const pi = await deps.stripe.getPaymentIntent(rest.paymentIntentId);
      return isRestIntentOf(pi, p) ? pi : "unknown";
    }
    if (!p.stripeCustomerId) return "unknown";
    const mine = (
      await deps.stripe.listCustomerIntents(p.stripeCustomerId)
    ).filter((pi) => isRestIntentOf(pi, p));
    // One at most, by the idempotency key. Should there be more, a paid one counts.
    return (
      mine.find((pi) => pi.status === "succeeded") ??
      mine.find((pi) => pi.status !== "canceled") ??
      mine[0] ??
      null
    );
  } catch (e) {
    if (e instanceof StripeError || e instanceof StripeUnknownError)
      return "unknown";
    throw e;
  }
}

/** Records a second charge as paid, from `pending`. */
async function succeedRest(
  p: Payment,
  rest: RestCharge,
  paymentIntentId: string | null,
  deps: PaymentDeps,
  details: Record<string, unknown> = {},
): Promise<void> {
  const done = await deps.payments.updateRest(
    rest.id,
    ["pending"],
    {
      status: "succeeded",
      failureCode: null,
      ...(paymentIntentId ? { paymentIntentId } : {}),
    },
    nowOf(deps).toISOString(),
  );
  if (!done) return;
  await audit(deps, "payment.rest_succeeded", p, {
    rest_id: done.id,
    amount: done.amount,
    ...details,
  });
}

/**
 * The payment's side of a second charge paid late: the shortfall its failure left is
 * taken back (what is above the limit stays) and the payment goes to review as
 * `rest_late_success`. An open dispute stays the payment's review: it is the more
 * urgent thing to look at, and the audit log has the late success. Written only while
 * the shortfall reason is the one read here, so of several callers one writes and
 * audits it. Null when another caller changed the payment first.
 *
 * The audit entry is made once per payment, by the audit log itself. A payment can be
 * written here a second time: a pass that read the row as `failed` just before the
 * money came writes the failure over a late success that is recorded already, and takes
 * it back again (`writeFailure`). That second write puts the payment right and adds no
 * second entry. A log that cannot be read counts as without one: the payment is
 * written all the same, since a second entry does less harm than a late success the
 * payment does not show. (Two callers that both read the log before either has written
 * its entry could still both write one: the entry is not a row the database keeps
 * unique.)
 */
async function writeLateSuccess(
  p: Payment,
  rest: RestCharge,
  deps: PaymentDeps,
  details: Record<string, unknown>,
): Promise<Payment | null> {
  const now = nowOf(deps).toISOString();
  let recorded = false;
  try {
    recorded =
      (await deps.peers.listAudit(p.id, 1, "payment.rest_late_success"))
        .length > 0;
  } catch (e) {
    console.error(
      `Reading the audit log of payment ${p.id} failed: ${logText(e)}`,
    );
  }
  const current = await fresh(p, deps);
  const keepReview = current.review === "dispute" && !current.reviewedAt;
  const written = await deps.payments.transition(
    current.id,
    [current.status],
    {
      ...paidShortfall(current),
      ...(keepReview
        ? {}
        : { review: "rest_late_success" as const, reviewedAt: null }),
    },
    now,
    { ifShortfallReason: current.shortfallReason },
  );
  if (!written) return null;
  if (!recorded)
    await audit(deps, "payment.rest_late_success", written, {
      rest_id: rest.id,
      amount: rest.amount,
      earlier_shortfall_reason: current.shortfallReason,
      earlier_review: current.review,
      ...details,
    });
  return written;
}

/**
 * Stripe reports a second charge as paid that this server had ended as not paid (N3):
 * the money is recorded as received. The row goes `failed` → `succeeded`, the shortfall
 * the failure left is taken back (what is above the limit stays), and the payment goes
 * to review as `rest_late_success` for a person. Nothing is charged again and nothing
 * is refunded here. Once: a second report finds the row `succeeded`. Should the
 * payment's write be lost after the row's, `finishRest` makes it (`repairEnded`).
 */
export async function recordLateSuccess(
  p: Payment,
  rest: RestCharge,
  pi: PaymentIntent,
  deps: PaymentDeps,
  source: string,
): Promise<boolean> {
  const done = await deps.payments.updateRest(
    rest.id,
    ["failed"],
    { status: "succeeded", paymentIntentId: pi.id, failureCode: null },
    nowOf(deps).toISOString(),
  );
  if (!done) return false;
  await writeLateSuccess(p, done, deps, {
    earlier_failure: rest.failureCode,
    source,
  });
  return true;
}

/**
 * Asks Stripe to cancel the PaymentIntent of a failed second charge, so nothing is left
 * that could be confirmed later (rule 8). Safe to repeat: the same key, and a
 * PaymentIntent that is cancelled already counts.
 *
 * - `canceled`: confirmed, and recorded on the row.
 * - `succeeded`: Stripe refused because the charge was paid after all: recorded as
 *   money received.
 * - `unknown`: no answer yet; the sweep tries again.
 */
export async function cancelRest(
  p: Payment,
  rest: RestCharge,
  deps: PaymentDeps,
): Promise<"canceled" | "succeeded" | "unknown"> {
  if (rest.canceledAt || !rest.paymentIntentId) return "canceled";
  if (isDemo()) return "canceled";
  if (!deps.stripe) return "unknown";
  const confirm = async () => {
    const done = await deps.payments.updateRest(
      rest.id,
      ["failed"],
      { canceledAt: nowOf(deps).toISOString() },
      nowOf(deps).toISOString(),
      { ifUncanceled: true },
    );
    if (done)
      await audit(deps, "payment.rest_cancelled", p, { rest_id: rest.id });
  };
  try {
    await deps.stripe.cancel(
      rest.paymentIntentId,
      holdKey(p.commandId, "rest-cancel"),
    );
    await confirm();
    return "canceled";
  } catch (e) {
    if (e instanceof StripeUnknownError) return "unknown";
    if (!(e instanceof StripeError)) throw e;
    // Refused: cancelled already, or paid in the meantime. Go by what Stripe holds.
    let pi: PaymentIntent;
    try {
      pi = await deps.stripe.getPaymentIntent(rest.paymentIntentId);
    } catch {
      return "unknown";
    }
    if (pi.status === "canceled") {
      await confirm();
      return "canceled";
    }
    if (pi.status === "succeeded" && isRestIntentOf(pi, p)) {
      await recordLateSuccess(p, rest, pi, deps, "cancel");
      return "succeeded";
    }
    return "unknown";
  }
}

/**
 * What a second charge that ended as not paid leaves on its payment, from the code
 * stored on its row (`failure_code`), so that it can be written again from the row
 * alone: the shortfall reason, whether the payment goes to review as
 * `rest_not_charged`, and whether the card is blocked from guest charging (only where
 * the bank declined).
 *
 * The codes are our own words (`rest_too_late`, `no_card`, `canceled`, `dispute`,
 * `amount_too_small`, `authentication_required`) or, for a refusal by the bank,
 * Stripe's decline code. A row without a code is read as not charged in time: nobody
 * is blocked for a reason that is not known.
 */
export function failureOf(code: string | null): {
  shortfallReason: ShortfallReason;
  review: boolean;
  block: boolean;
} {
  switch (code) {
    case null:
    case "rest_too_late":
    case "no_card":
    // Cancelled outside this server before it was paid.
    case "canceled":
      return { shortfallReason: "rest_too_late", review: true, block: false };
    // The payment is under review as disputed already.
    case "dispute":
      return {
        shortfallReason: "rest_skipped_dispute",
        review: false,
        block: false,
      };
    // Our table of minimums was wrong: an error of ours, never a refusal by the card.
    case "amount_too_small":
      return {
        shortfallReason: "rest_below_minimum",
        review: false,
        block: false,
      };
    // The bank wanted the customer: nobody was there. Not a refusal to pay (A10).
    case "authentication_required":
      return {
        shortfallReason: "rest_needs_customer",
        review: true,
        block: false,
      };
    default:
      return { shortfallReason: "rest_refused", review: true, block: true };
  }
}

/** The audit entries of a payment that are looked through for its card block. */
const BLOCK_AUDIT_LIMIT = 50;

/** True when the audit log has the card block of this payment's refused second charge. */
async function blockRecorded(p: Payment, deps: PaymentDeps): Promise<boolean> {
  return (
    await deps.peers.listAudit(p.id, BLOCK_AUDIT_LIMIT, "guest.card_blocked")
  ).some((e) => e.details?.reason === "rest_refused");
}

/** The audit entries of one action that are looked through for when a reason arose. */
const REASON_AUDIT_LIMIT = 50;

/**
 * How long before a block was made a reason still counts as one that came while the
 * block was in force. A reason is written to the audit log a moment before its own
 * block is asked for, so one written just before this block was made may have found
 * it in force already. Erring this way keeps a block; it never lifts one.
 */
const ASKED_BEFORE_MS = 60_000;

/** What this server blocks a card for. */
type BlockReason = "above_hold" | "dispute" | "rest_refused";

/**
 * When the audit log has a payment's entries of one action: their times, `NaN` for an
 * entry whose time cannot be read. The audit log and a block are dated by the same
 * clock, the store's.
 */
async function loggedAt(
  q: Payment,
  action: string,
  deps: PaymentDeps,
  pick: (details: Record<string, unknown>) => boolean = () => true,
): Promise<number[]> {
  return (await deps.peers.listAudit(q.id, REASON_AUDIT_LIMIT, action))
    .filter((e) => pick(e.details ?? {}))
    .map((e) => Date.parse(e.at));
}

/**
 * True when one of `times` came while the block made at `since` was in force. A time
 * that cannot be read counts as one that did, and so does every time when the block's
 * own cannot be read (`since` is `NaN`): what cannot be dated keeps a block.
 */
const cameSince = (times: number[], since: number) =>
  times.some((at) => !(at < since - ASKED_BEFORE_MS));

/**
 * True when the audit log shows that the card was blocked for this reason of `q` in
 * `q`'s own name, and that this was before the block made at `since`: the block the
 * reason asked for was really made (`guest.card_blocked`, also with `in_force` for a
 * refusal that found the card blocked; or `guest.block_restored`), and since a card
 * has one block at a time, it was lifted before the one made at `since`. Only then can
 * a reason be an old one that somebody has judged. A block that was asked for and not
 * made (the write failed) has no entry: its reason still asks for one.
 *
 * `notBefore` is when the reason last arose, where the log dates that apart from the
 * block (a dispute's last event): the reason is an old one only when the card was
 * blocked for it in `q`'s name at that time or after it. That is an entry at or after
 * `notBefore`, or an earlier one whose block was still in force then: the first
 * `guest.unblocked` of `q` after that entry is later than `notBefore`. An entry
 * whose block was lifted before `notBefore` is the block of an earlier event: what
 * came after it asked for a block again, and no entry says that one was made.
 */
async function ownBlockOld(
  q: Payment,
  reason: BlockReason,
  since: number,
  deps: PaymentDeps,
  notBefore = -Infinity,
): Promise<boolean> {
  const times = [
    ...(await loggedAt(
      q,
      "guest.card_blocked",
      deps,
      (d) => d.reason === reason,
    )),
    ...(await loggedAt(
      q,
      "guest.block_restored",
      deps,
      (d) => d.reason === reason,
    )),
  ];
  if (!times.length || cameSince(times, since)) return false;
  if (times.some((at) => at >= notBefore)) return true;
  // A time that cannot be read is in force at no time: every comparison is false.
  const lifts = await loggedAt(q, "guest.unblocked", deps);
  return times.some((at) => {
    const lifted = Math.min(...lifts.filter((l) => l >= at));
    return at <= notBefore && lifted > notBefore;
  });
}

/**
 * True when a dispute of either charge of this payment asks for the card block made at
 * `since`: a dispute that is open now (the hold or the second charge is marked; a mark
 * needs no audit entry: one made before `payment.dispute_marked` was written has
 * none), or a dispute event that came while the block was in force (its mark, its end,
 * or the review every dispute event asks for, by the audit log). A dispute that was
 * over before the block was made is not counted where the card was blocked for it in
 * this payment's name at its last event (`ownBlockOld`, not earlier than the latest of
 * these events, or still in force then): the card was not blocked when this block was
 * made, so that block has been lifted by an admin, after everything the dispute
 * brought. A dispute whose last event has no such block still counts: the block was
 * not made (the write failed, also on a later event of a dispute whose first block an
 * admin had lifted), or the card was blocked for something else then.
 */
async function disputedSince(
  p: Payment,
  since: number,
  deps: PaymentDeps,
): Promise<boolean> {
  if ((await fresh(p, deps)).holdDisputedAt) return true;
  if ((await deps.payments.getRest(p.id))?.disputedAt) return true;
  const events = [
    ...(await loggedAt(p, "payment.dispute_marked", deps)),
    ...(await loggedAt(p, "payment.dispute_closed", deps)),
    ...(await loggedAt(
      p,
      "payment.review",
      deps,
      (d) => d.reason === "dispute",
    )),
  ];
  if (!events.length) return false;
  if (cameSince(events, since)) return true;
  return !(await ownBlockOld(p, "dispute", since, deps, Math.max(...events)));
}

/**
 * The charges of one card that are looked through for another payment that keeps the
 * card blocked. A card with this many or more is not looked through: its block stays.
 */
const CARD_CHARGES_LIMIT = 50;

/** Why a card block of a paid charge is left in force (`guest.block_kept`, `why`). */
type KeptWhy =
  | "dispute"
  | "other_dispute"
  | "other_refusal"
  | "other_shortfall"
  | "unchecked";

/**
 * Why a payment keeps the card block made at `since` in force, if it does: what this
 * server blocks a card for, where it came while that block was in force. A bill above
 * the hold that the card is blocked for (`above_hold`: Stop at the hold, with the cost
 * reported while the session ran); a second charge the bank declined that is still not
 * paid; a dispute on either charge (every dispute event asks for the block, its end
 * too). Null for a payment that asks for no block.
 *
 * A reason older than the block is not counted (SQD-208): a card has one block at a
 * time, and this one could only be made while the card was not blocked, so the block
 * an older reason asked for was lifted by an admin since, who judged it then. That
 * holds only where that block was really made, so a reason is old only by the entry of
 * its own block in the audit log (`ownBlockOld`): `guest.card_blocked` with the
 * reason, which a refusal has also when the card was blocked already. A reason with no
 * such entry counts: its block was not made (the write failed and nothing made it
 * later), or it came while the card was blocked for something else, and it cannot be
 * dated.
 */
async function warrantsBlock(
  q: Payment,
  since: number,
  deps: PaymentDeps,
): Promise<"dispute" | "refusal" | "shortfall" | null> {
  if (
    q.settlementMode === "stop_at_hold" &&
    q.shortfallReason === "above_hold" &&
    (q.shortfallAmount ?? 0) > 0 &&
    !(await ownBlockOld(q, "above_hold", since, deps))
  )
    return "shortfall";
  if (
    q.shortfallReason === "rest_refused" &&
    (await deps.payments.getRest(q.id))?.status !== "succeeded" &&
    !(await ownBlockOld(q, "rest_refused", since, deps))
  )
    return "refusal";
  return (await disputedSince(q, since, deps)) ? "dispute" : null;
}

/** The audit entries of a payment that are looked through for a block put back. */
const RESTORED_AUDIT_LIMIT = 50;

/**
 * Since when the card of block `b` has been blocked without a break an admin made: when
 * `b` was made, or, for a block that was put back right after a lift (`restoreBlock`),
 * when the block it replaced had been in force since, by that entry in the audit log.
 * `NaN` when that cannot be read (the block's own time, or the entry's): every reason
 * counts as one that came while the block was in force then, and keeps it.
 *
 * An entry that could not name its block (`block_id` null) is taken as this block's
 * when the reason is the same: at worst the block counts as older than it is.
 */
async function inForceSince(b: GuestBlock, deps: PaymentDeps): Promise<number> {
  const made = Date.parse(b.createdAt);
  if (!b.paymentId) return made;
  let since = made;
  for (const e of await deps.peers.listAudit(
    b.paymentId,
    RESTORED_AUDIT_LIMIT,
    "guest.block_restored",
  )) {
    const id = e.details?.block_id ?? null;
    if (id !== b.id && !(id === null && e.details?.reason === b.reason))
      continue;
    const at = e.details?.in_force_since;
    since = Math.min(since, typeof at === "string" ? Date.parse(at) : NaN);
  }
  return since;
}

/** Why a block stays: `why`, and the other payment of the card that asks for it. */
type Kept = { why: KeptWhy; other?: Payment };

/**
 * Why the card block `b`, made for the refused second charge of `p` and in force since
 * `since`, stays although that charge was paid; null when it can be lifted. A card has
 * one block at a time: a dispute, a refusal or a bill above the hold that came while
 * this block was in force added none of its own, on this payment or on another one
 * made with the same card. So the block stays while this payment has such a dispute,
 * or any other payment of the card (found by the fingerprint hash the block was made
 * for) asks for it (`warrantsBlock`).
 */
async function keptWhy(
  p: Payment,
  b: GuestBlock,
  since: number,
  deps: PaymentDeps,
): Promise<Kept | null> {
  if (await disputedSince(p, since, deps)) return { why: "dispute" };
  const charges = await deps.guests!.listChargesOfCard(
    b.subject,
    CARD_CHARGES_LIMIT,
  );
  if (charges.length >= CARD_CHARGES_LIMIT) return { why: "unchecked" };
  for (const c of charges) {
    if (c.commandId.toLowerCase() === p.commandId.toLowerCase()) continue;
    const q = await deps.payments.getByCommand(c.commandId);
    if (!q || q.id === p.id) continue;
    const w = await warrantsBlock(q, since, deps);
    if (w) return { why: `other_${w}`, other: q };
  }
  return null;
}

/** What the audit log says of a block that stays, or was put back: never the card. */
const keptDetails = (kept: Kept) => ({
  why: kept.why,
  ...(kept.other ? { other_payment_id: kept.other.id } : {}),
});

/**
 * Puts a card block back right after `lifted` (the block of `p`'s refused second
 * charge) was lifted, because something asks for it after all (`kept`): a dispute, a
 * refusal or a bill above the hold that landed between the last look and the lift
 * found the card blocked, added no block of its own, and would be left with none.
 *
 * The new block is the one that reason would have made, had it come a moment later: in
 * the name of the payment that asks for it, with its reason (the refusal's own for a
 * card that could not be looked through). A reason that lands after the lift finds no
 * block and makes its own, so this adds none then. The audit log says it
 * (`guest.block_restored`, on the payment the new block is for), with since when the
 * card has been blocked (`in_force_since`): the new block counts as in force since
 * then, so that what came under the old one still keeps it (`inForceSince`).
 *
 * Throws only while the card is not blocked: once the block is made, a failure to
 * read it back is logged, and the entry is written without the block's ID.
 */
async function restoreBlock(
  p: Payment,
  lifted: GuestBlock,
  since: number,
  kept: Kept,
  deps: PaymentDeps,
): Promise<void> {
  const owner = kept.other ?? p;
  const reason =
    kept.why === "dispute" || kept.why === "other_dispute"
      ? "dispute"
      : kept.why === "other_shortfall"
        ? "above_hold"
        : "rest_refused";
  const made = await deps.guests!.block({
    kind: lifted.kind,
    subject: lifted.subject,
    reason,
    paymentId: owner.id,
    actor: deps.actor ?? "system",
  });
  if (!made) return;
  // The card is blocked again from here on. What follows only says so: a block that
  // cannot be read back is still in the audit log, without its ID.
  let blockId: string | null = null;
  try {
    blockId =
      (await deps.guests!.listBlocksOfPayment(owner.id)).find(
        (x) =>
          x.kind === lifted.kind &&
          x.subject === lifted.subject &&
          x.reason === reason,
      )?.id ?? null;
  } catch (e) {
    console.error(
      `The card block of payment ${p.id} was lifted and put back for payment ${owner.id}: the card is blocked, but the new block could not be read, and the audit log does not name it. ${logText(e)}`,
    );
  }
  await audit(deps, "guest.block_restored", owner, {
    block_id: blockId,
    kind: lifted.kind,
    reason,
    lifted_block_id: lifted.id,
    lifted_for_payment_id: p.id,
    in_force_since: Number.isFinite(since)
      ? new Date(since).toISOString()
      : null,
    ...keptDetails(kept),
  });
}

/** The audit entries of a payment that are looked through for a block that was kept. */
const KEPT_AUDIT_LIMIT = 50;

/**
 * Lifts the card block made for this payment's refused second charge, once that charge
 * was paid after all: the shortfall the card was blocked for is paid. Only the block
 * this payment's refusal made (by its payment and reason): a block the card has for
 * another payment, a dispute, or by an admin's hand stays. And only when nothing else
 * asks for the card to be blocked (`keptWhy`): otherwise the block is left in force,
 * for an admin to judge, and the audit log says why (`guest.block_kept`, once per block
 * and reason).
 *
 * The look and the lift are two steps, and a dispute or a refusal of another payment
 * can land between them (SQD-208): it finds the card blocked and adds no block of its
 * own. So the look is made once more after the lift, and the block is put back when
 * something asks for it by then (`restoreBlock`). What lands later than the lift finds
 * no block, and makes its own.
 *
 * Never fails its caller: a block that could not be judged or lifted stays and is
 * logged, and an admin can lift it (the payment is under review as
 * `rest_late_success`). A block that was lifted and could not be looked at again, or
 * put back, is logged as well, and the audit log says it on the payment
 * (`guest.block_restore_failed`, with the lifted block and the `step` that failed:
 * `look` or `restore`): the card is not blocked then, and is for an admin to block by
 * hand.
 */
async function liftPaidBlock(p: Payment, deps: PaymentDeps): Promise<void> {
  if (!deps.guests) return;
  try {
    const actor = deps.actor ?? "system";
    const mine = (await deps.guests.listBlocksOfPayment(p.id)).filter(
      (b) => b.kind === "card" && b.reason === "rest_refused",
    );
    for (const b of mine) {
      const since = await inForceSince(b, deps);
      const kept = await keptWhy(p, b, since, deps);
      if (kept) {
        const said = (
          await deps.peers.listAudit(p.id, KEPT_AUDIT_LIMIT, "guest.block_kept")
        ).some(
          (e) => e.details?.block_id === b.id && e.details?.why === kept.why,
        );
        if (!said)
          await audit(deps, "guest.block_kept", p, {
            block_id: b.id,
            kind: b.kind,
            reason: b.reason,
            ...keptDetails(kept),
          });
        continue;
      }
      const lifted = await deps.guests.liftBlock(
        b.id,
        actor,
        nowOf(deps).toISOString(),
      );
      // Lifted by somebody else in between (an admin, or another pass, which looks
      // again itself): nothing more to do here.
      if (!lifted) continue;
      await audit(deps, "guest.unblocked", p, {
        block_id: lifted.id,
        kind: lifted.kind,
        reason: "rest_late_success",
      });
      let after: Kept | null = null;
      try {
        after = await keptWhy(p, b, since, deps);
        if (after) await restoreBlock(p, lifted, since, after, deps);
      } catch (e) {
        console.error(
          `The card block of payment ${p.id} was lifted, and whether it is still asked for could not be checked or it could not be put back: the card is not blocked, and is for an admin to judge. ${logText(e)}`,
        );
        // For an admin to find it by: best effort, like every audit entry here.
        await audit(deps, "guest.block_restore_failed", p, {
          block_id: lifted.id,
          kind: lifted.kind,
          step: after ? "restore" : "look",
          ...(after ? keptDetails(after) : {}),
        });
      }
    }
  } catch (e) {
    console.error(
      `Lifting the card block of payment ${p.id} was not finished: ${logText(e)}`,
    );
  }
}

/**
 * Blocks the card of a payment whose second charge the bank declined. The block is a
 * write of its own after the payment's, and may fail: `repair` is a later pass that
 * makes it where it is missing. It is made once per payment, by the audit log
 * (`guest.card_blocked` with this reason): a block an admin has lifted since is not made
 * again. A card that was blocked already (for another payment, or a dispute) gets the
 * entry with `in_force`, so later passes ask nothing more. Never fails its caller: what
 * could not be read or written is logged, and the next pass tries again.
 *
 * The charge may be paid after all while this runs (N3): the row is read again just
 * before the block, and nobody is blocked for a charge that is `succeeded` by then. It
 * is read once more after a block was made, and a block made just before the money
 * came is lifted here. Money that comes later than that read finds the block in place,
 * and the pass that records it lifts it (`repairEnded`).
 */
async function blockRefused(
  p: Payment,
  deps: PaymentDeps,
  repair = false,
): Promise<void> {
  try {
    if (repair && (await blockRecorded(p, deps))) return;
    if ((await deps.payments.getRest(p.id))?.status === "succeeded") return;
    const outcome = await tryBlockGuestCard(p, "rest_refused", deps);
    if (outcome === "in_force" && !(await blockRecorded(p, deps)))
      await audit(deps, "guest.card_blocked", p, {
        reason: "rest_refused",
        in_force: true,
      });
    if (
      outcome === "made" &&
      (await deps.payments.getRest(p.id))?.status === "succeeded"
    )
      await liftPaidBlock(p, deps);
  } catch (e) {
    console.error(
      `Blocking the card of payment ${p.id} was not finished: ${logText(e)}`,
    );
  }
}

/**
 * The payment's side of a second charge that ended as not paid, from its `failed` row:
 * the shortfall (the whole part of the bill above the hold) with its reason and
 * review, and the card block where the bank declined. Written only while the payment
 * still reads as it did before the charge ended, so of several callers (the one that
 * ended the row, and a later pass that finds the write missing) one writes, audits and
 * blocks.
 *
 * The row is read again with the payment, and once more after the write: a success that
 * came late in between (the row is `succeeded` by then) is not left as paid with the
 * shortfall of a charge that was not, until the next pass. Before the write, nothing
 * is written here (the late success writes the payment itself); after it, the shortfall
 * is taken back at once, as `repairEnded` would. Returns the payment as it is
 * afterwards.
 */
async function writeFailure(
  p: Payment,
  rest: RestCharge,
  deps: PaymentDeps,
  details: Record<string, unknown> = {},
): Promise<Payment> {
  const current = await fresh(p, deps);
  if (current.cdrAmount === null || !OPEN.includes(current.shortfallReason))
    return current;
  const row = (await deps.payments.getRest(current.id)) ?? rest;
  if (row.status !== "failed") return current;
  const f = failureOf(row.failureCode);
  // A dispute stays the payment's review: it is the more urgent thing to look at.
  const keepReview = current.review === "dispute" && !current.reviewedAt;
  const written = await deps.payments.transition(
    current.id,
    [current.status],
    {
      shortfallAmount: current.cdrAmount - current.holdAmount,
      shortfallReason: f.shortfallReason,
      ...(f.review && !keepReview
        ? { review: "rest_not_charged" as const, reviewedAt: null }
        : {}),
    },
    nowOf(deps).toISOString(),
    { ifShortfallReason: current.shortfallReason },
  );
  if (!written) return fresh(current, deps);
  await audit(deps, "payment.rest_failed", written, {
    rest_id: row.id,
    amount: row.amount,
    failure_code: row.failureCode,
    shortfall_reason: f.shortfallReason,
    above_limit: aboveLimit(written),
    ...details,
  });
  const after = await deps.payments.getRest(written.id);
  if (after?.status === "succeeded")
    return (
      (await writeLateSuccess(written, after, deps, { source: "repair" })) ??
      fresh(written, deps)
    );
  if (f.block) await blockRefused(written, deps);
  return written;
}

/**
 * Ends a second charge as not paid, from `pending`: the row with its code, then what
 * that code leaves on the payment (`failureOf`), and the cancel of its PaymentIntent.
 * Only the caller whose compare-and-swap on the row wins goes on from it.
 */
async function failRest(
  p: Payment,
  rest: RestCharge,
  f: {
    /** Stripe's code or our own word; never card data. */
    failureCode: string;
    paymentIntentId?: string | null;
  },
  deps: PaymentDeps,
): Promise<void> {
  const failed = await deps.payments.updateRest(
    rest.id,
    ["pending"],
    {
      status: "failed",
      failureCode: f.failureCode.slice(0, 100),
      ...(f.paymentIntentId && !rest.paymentIntentId
        ? { paymentIntentId: f.paymentIntentId }
        : {}),
    },
    nowOf(deps).toISOString(),
  );
  if (!failed) return;
  const after = await writeFailure(p, failed, deps);
  await cancelRest(after, failed, deps);
}

/**
 * The payment's side of a second charge that has ended, written again where it is
 * missing. The row and the payment are two writes: when the second was lost (the
 * database did not answer, or the server stopped between them), the row says `failed`
 * or `succeeded` and the payment still reads as before. From the row alone:
 *
 * - `failed`, and the payment has no shortfall for it: the shortfall, its reason and
 *   the review are written, and the card blocked where the bank declined.
 * - `failed` because the bank declined, and the payment says so: the card block is
 *   made where it is missing (`blockRefused`).
 * - `succeeded`, and the payment still has the shortfall of a charge that was not
 *   paid: it was paid late (N3); the shortfall is taken back and the payment reviewed
 *   as `rest_late_success`.
 * - `succeeded`, and the card is blocked for this payment's refused second charge: the
 *   block was made before the money came, and is lifted unless something else still
 *   asks for the card to be blocked (`liftPaidBlock`).
 *
 * Anything else is as it should be and is left alone, so this changes a payment once.
 */
async function repairEnded(
  p: Payment,
  rest: RestCharge,
  deps: PaymentDeps,
): Promise<Payment> {
  if (rest.status === "failed" && OPEN.includes(p.shortfallReason))
    return writeFailure(p, rest, deps, { source: "repair" });
  if (
    rest.status === "failed" &&
    p.shortfallReason === "rest_refused" &&
    failureOf(rest.failureCode).block
  ) {
    await blockRefused(p, deps, true);
    return p;
  }
  if (rest.status === "succeeded") {
    await liftPaidBlock(p, deps);
    if (UNPAID.includes(p.shortfallReason))
      return (
        (await writeLateSuccess(p, rest, deps, { source: "repair" })) ??
        fresh(p, deps)
      );
  }
  return p;
}

/** The code a card error, or a PaymentIntent's last error, ends a second charge with. */
const refusal = (
  code: string | undefined,
  declineCode: string | undefined,
): string =>
  code === "authentication_required" ||
  declineCode === "authentication_required"
    ? "authentication_required"
    : (declineCode ?? code ?? "card_declined");

/**
 * Takes what Stripe shows of a second charge's PaymentIntent. A PaymentIntent that is
 * not this payment's second charge, or not for the reserved amount, is left alone.
 */
async function applyIntent(
  p: Payment,
  rest: RestCharge,
  pi: PaymentIntent,
  deps: PaymentDeps,
  source: string,
): Promise<void> {
  if (
    !isRestIntentOf(pi, p) ||
    pi.amount !== rest.amount ||
    pi.currency.toUpperCase() !== rest.currency.toUpperCase() ||
    (rest.paymentIntentId !== null && rest.paymentIntentId !== pi.id)
  ) {
    console.error(
      `Second charge of payment ${p.id}: a PaymentIntent that is not its own was ignored`,
    );
    return;
  }
  if (rest.status === "succeeded") return;
  if (pi.status === "succeeded") {
    if (rest.status === "pending")
      await succeedRest(p, rest, pi.id, deps, { source });
    else await recordLateSuccess(p, rest, pi, deps, source);
    return;
  }
  if (rest.status === "failed") {
    if (pi.status === "canceled" && !rest.canceledAt) {
      const now = nowOf(deps).toISOString();
      const done = await deps.payments.updateRest(
        rest.id,
        ["failed"],
        {
          canceledAt: now,
          ...(rest.paymentIntentId ? {} : { paymentIntentId: pi.id }),
        },
        now,
        { ifUncanceled: true },
      );
      if (done)
        await audit(deps, "payment.rest_cancelled", p, {
          rest_id: rest.id,
          source,
        });
    }
    return;
  }
  // Still pending here.
  if (pi.status === "processing" || pi.status === "requires_capture") {
    // Not decided yet: keep the PaymentIntent, so the sweep asks about this one.
    if (!rest.paymentIntentId)
      await deps.payments.updateRest(
        rest.id,
        ["pending"],
        { paymentIntentId: pi.id },
        nowOf(deps).toISOString(),
      );
    return;
  }
  if (pi.status === "canceled") {
    // Cancelled outside this server before it was paid: the charge was not made.
    await failRest(
      p,
      rest,
      { failureCode: "canceled", paymentIntentId: pi.id },
      deps,
    );
    return;
  }
  // requires_payment_method (the bank refused), requires_action (it wants the
  // customer) or requires_confirmation: an off-session charge ends here.
  const err = pi.last_payment_error ?? {};
  await failRest(
    p,
    rest,
    {
      failureCode: refusal(
        pi.status === "requires_action"
          ? "authentication_required"
          : (err.code ?? undefined),
        err.decline_code ?? undefined,
      ),
      paymentIntentId: pi.id,
    },
    deps,
  );
}

/** The words on the guest's statement and in Stripe: the place and the day. */
async function restDescription(p: Payment, deps: PaymentDeps): Promise<string> {
  let place: string | undefined;
  let day = "";
  try {
    const c = await deps.commands.get(p.commandId);
    if (c) {
      const stored = await deps.locations.getLocation({
        peerId: c.peerId,
        countryCode: c.toCountryCode,
        partyId: c.toPartyId,
        id: c.locationId ?? "",
      });
      place = stored?.location.name;
    }
    const cdr = (await deps.sessions.findCdrsByCommand(p.commandId)).find(
      (x) => x.id === p.cdrId,
    );
    const start = cdr ? new Date(cdr.cdr.start_date_time) : null;
    if (start && !Number.isNaN(start.getTime()))
      day = ` on ${start.toISOString().slice(0, 10)}`;
  } catch (e) {
    console.error(
      `Describing the second charge of payment ${p.id} failed: ${logText(e)}`,
    );
  }
  return `Charging at ${placeName(place)}${day}: the amount above the hold`.slice(
    0,
    300,
  );
}

/**
 * Ends a second charge that is still `pending` and may no longer be sent: at the
 * deadline (`rest_too_late`), with no saved card left to charge (`no_card`, which
 * leaves the same shortfall as the deadline: see `skipShortfall`), or because the
 * payment was disputed first (`dispute`). In the order of rule 7: one lookup on Stripe; a
 * PaymentIntent found paid is recorded as paid; otherwise any found is cancelled and
 * the row is set `failed`, also when the lookup got no answer.
 */
async function endPendingRest(
  p: Payment,
  rest: RestCharge,
  reason: "rest_too_late" | "no_card" | "dispute",
  deps: PaymentDeps,
): Promise<void> {
  const found = isDemo() ? null : await findRestIntent(p, rest, deps);
  if (found && found !== "unknown" && found.status === "succeeded") {
    await succeedRest(p, rest, found.id, deps, { source: "lookup" });
    return;
  }
  await failRest(
    p,
    rest,
    {
      failureCode: reason,
      paymentIntentId:
        found && found !== "unknown" ? found.id : rest.paymentIntentId,
    },
    deps,
  );
}

/** Sends a pending second charge to Stripe, or takes the result of one sent before. */
async function sendRest(
  p: Payment,
  rest: RestCharge,
  deps: PaymentDeps,
  now: Date,
): Promise<void> {
  if (isDemo()) {
    // Demo mode: no card is charged. The second charge is shown as made.
    await succeedRest(p, rest, null, deps, { demo: true });
    return;
  }
  if (!deps.stripe) return;
  if (!p.stripeCustomerId || !p.paymentMethodId || p.cardDeletedAt) {
    // No card to charge: the second charge cannot be made.
    await endPendingRest(p, rest, "no_card", deps);
    return;
  }
  // Sent before with an answer still open, or with a key Stripe may have forgotten:
  // ask what became of it, and never send a second one.
  if (
    rest.paymentIntentId ||
    now.getTime() - Date.parse(rest.createdAt) >= REST_KEY_SAFE_MS
  ) {
    const found = await findRestIntent(p, rest, deps);
    if (found === "unknown") return;
    if (found) {
      await applyIntent(p, rest, found, deps, "lookup");
      return;
    }
  }
  let pi: PaymentIntent;
  try {
    pi = await deps.stripe.createRestCharge(
      {
        amount: rest.amount,
        currency: rest.currency,
        customer: p.stripeCustomerId,
        paymentMethod: p.paymentMethodId,
        metadata: metadataOf(p),
        description: await restDescription(p, deps),
      },
      holdKey(p.commandId, "rest"),
    );
  } catch (e) {
    if (e instanceof StripeUnknownError) return; // the sweep sends it again
    if (!(e instanceof StripeError)) throw e;
    if (e.code === "amount_too_small") {
      // Our table of minimums was wrong: an error of ours, never a refusal by the card.
      await failRest(
        p,
        rest,
        { failureCode: "amount_too_small", paymentIntentId: e.paymentIntentId },
        deps,
      );
      return;
    }
    if (e.isCardError) {
      await failRest(
        p,
        rest,
        {
          failureCode: refusal(e.code, e.declineCode),
          paymentIntentId: e.paymentIntentId,
        },
        deps,
      );
      return;
    }
    // Not the bank's answer: the row stays pending for the same request, same key.
    // Its last error is kept for a person to see.
    await deps.payments.updateRest(
      rest.id,
      ["pending"],
      { failureCode: `Stripe ${e.code ?? e.type}`.slice(0, 100) },
      nowOf(deps).toISOString(),
    );
    return;
  }
  await applyIntent(p, rest, pi, deps, "charge");
}

/**
 * Whether the saved card may be deleted now: the payment can take no second charge
 * (it ended without one, or its second charge ended and, where it failed, its cancel
 * is known), or the deadline has passed.
 */
export function cardMayGo(
  p: Payment,
  rest: RestCharge | null,
  now: Date,
): boolean {
  if (!p.stripeCustomerId || p.cardDeletedAt) return false;
  // A row is ended before this is asked: a pending one waits for that.
  if (rest?.status === "pending") return false;
  // Never kept past the deadline, whatever is still owed (N2).
  if (p.restDeadline && Date.parse(p.restDeadline) <= now.getTime())
    return true;
  if (p.status === "pending" || p.status === "held") return false;
  if (p.status !== "captured") return true;
  if (!rest) return restAmount(p) <= 0 || DECIDED.includes(p.shortfallReason);
  if (rest.status === "succeeded") return true;
  return rest.canceledAt !== null || rest.paymentIntentId === null;
}

/**
 * Deletes the saved card and its Customer on Stripe (and with the Customer what
 * Checkout kept on it), then records when. Charges, refunds and disputes are not
 * affected. While Stripe does not answer, nothing is recorded and the sweep tries again.
 */
export async function deleteSavedCard(
  p: Payment,
  deps: PaymentDeps,
  reason: string,
): Promise<Payment> {
  if (!p.stripeCustomerId || p.cardDeletedAt) return p;
  if (!isDemo()) {
    if (!deps.stripe) return p;
    if (p.paymentMethodId)
      try {
        await deps.stripe.detachPaymentMethod(
          p.paymentMethodId,
          holdKey(p.commandId, "card-detach"),
        );
      } catch (e) {
        if (e instanceof StripeUnknownError) return p;
        // Refused: detached already, or never attached. Deleting the Customer below
        // removes whatever card it has.
        if (!(e instanceof StripeError)) throw e;
      }
    try {
      await deps.stripe.deleteCustomer(p.stripeCustomerId);
    } catch (e) {
      if (e instanceof StripeUnknownError) return p;
      if (!(e instanceof StripeError)) throw e;
      // Gone already is done. Anything else: try again later.
      if (e.code !== "resource_missing" && e.status !== 404) {
        console.error(
          `Deleting the saved card of payment ${p.id} failed: ${logText(e)}`,
        );
        return p;
      }
    }
  }
  const now = nowOf(deps).toISOString();
  const done = await deps.payments.transition(
    p.id,
    PAYMENT_STATUSES,
    { cardDeletedAt: now },
    now,
    { ifCardKept: true },
  );
  if (!done) return fresh(p, deps);
  await audit(deps, "payment.card_deleted", done, { reason });
  return done;
}

/** Why a card is deleted, for the audit log. */
function deleteReason(p: Payment, rest: RestCharge | null, now: Date): string {
  if (
    p.restDeadline &&
    Date.parse(p.restDeadline) <= now.getTime() &&
    (p.status === "held" ||
      (rest?.status === "failed" &&
        rest.paymentIntentId !== null &&
        rest.canceledAt === null))
  )
    return "deadline";
  if (p.status !== "captured") return p.status;
  if (!rest) return p.shortfallReason ?? "no_rest";
  return rest.status === "succeeded" ? "rest_charged" : "rest_not_charged";
}

/**
 * Takes a Charge the rest payment as far as it can go now: decides and reserves its
 * second charge, sends it or takes its result, ends it at the deadline or on a
 * dispute, retries the cancel of a failed one, writes what an ended one leaves on the
 * payment where that write was lost, deletes the saved card when the payment
 * can take no second charge, and sends the receipt once the second charge has ended.
 * See the file comment. Returns the payment as it is afterwards.
 */
export async function finishRest(
  input: Payment,
  deps: PaymentDeps,
): Promise<Payment> {
  if (input.settlementMode !== "charge_rest") return input;
  let p = await fresh(input, deps);
  const now = nowOf(deps);
  let rest = await deps.payments.getRest(p.id);

  if (
    p.status === "captured" &&
    !rest &&
    !DECIDED.includes(p.shortfallReason)
  ) {
    const plan = planRest(p, {
      now,
      review: p.review,
      agreedMaxRest: await agreedMaxRest(p, deps),
    });
    if (plan.kind === "charge")
      rest = (
        await deps.payments.reserveRest(
          { paymentId: p.id, amount: plan.amount, currency: p.currency },
          now.toISOString(),
        )
      ).rest;
    else if (plan.kind === "skip" && p.cdrAmount !== null) {
      // Decided after the capture was written (a dispute or the deadline came in
      // between): record what the capture's own write would have.
      const s: ReturnType<typeof skipShortfall> =
        plan.why === "review"
          ? {
              // Under review for another reason, which stays the one a person looks
              // at: the shortfall is recorded as the capture's own write records it.
              shortfallAmount: p.cdrAmount - p.holdAmount,
              shortfallReason: (await sessionReportedCost(p, deps))
                ? "above_hold"
                : "above_hold_unreported",
              review: null,
            }
          : skipShortfall(p, p.cdrAmount, plan.why);
      const written = await deps.payments.transition(
        p.id,
        ["captured"],
        {
          shortfallAmount: s.shortfallAmount,
          shortfallReason: s.shortfallReason,
          ...(s.review ? { review: s.review, reviewedAt: null } : {}),
        },
        now.toISOString(),
        { ifShortfallReason: p.shortfallReason },
      );
      if (written) {
        await audit(deps, "payment.rest_skipped", written, {
          why: plan.why,
          shortfall_reason: s.shortfallReason,
          amount: s.shortfallAmount,
        });
        p = written;
      } else p = await fresh(p, deps);
    }
  }

  if (rest) {
    if (rest.status === "pending") {
      if (p.status !== "captured") {
        // A row exists only for a captured payment; never send for anything else.
        console.error(
          `Second charge of payment ${p.id} is pending while the payment is ${p.status}`,
        );
      } else if (
        !isDemo() &&
        (!p.restDeadline || Date.parse(p.restDeadline) <= now.getTime())
      )
        await endPendingRest(p, rest, "rest_too_late", deps);
      else if (p.holdDisputedAt || (p.review === "dispute" && !p.reviewedAt))
        await endPendingRest(p, rest, "dispute", deps);
      else await sendRest(p, rest, deps, now);
    } else if (rest.status === "failed") await cancelRest(p, rest, deps);
    rest = await deps.payments.getRest(p.id);
    p = await fresh(p, deps);
    // An ended charge whose payment does not say so yet: the write that was lost.
    if (rest && rest.status !== "pending") p = await repairEnded(p, rest, deps);
  }

  if (cardMayGo(p, rest, now))
    p = await deleteSavedCard(p, deps, deleteReason(p, rest, now));

  // The receipt of a payment with a second charge waits for that charge's end, so it
  // can say what both took.
  if (
    rest &&
    rest.status !== "pending" &&
    p.status === "captured" &&
    p.cdrId &&
    !p.receiptSentAt
  ) {
    const cdr = (await deps.sessions.findCdrsByCommand(p.commandId)).find(
      (c) => c.id === p.cdrId,
    );
    if (cdr) await sendReceipt(p, cdr, deps);
  }
  return p;
}

/** finishRest for callers that must not fail with it: the sweep finishes it later. */
export async function finishRestSafely(
  p: Payment,
  deps: PaymentDeps,
): Promise<Payment> {
  try {
    return await finishRest(p, deps);
  } catch (e) {
    console.error(
      `Finishing the second charge of payment ${p.id} failed: ${logText(e)}`,
    );
    return p;
  }
}

/**
 * A `payment_intent.*` event for a second charge (told apart by `kind: rest` in its
 * metadata, or by its ID on a reserved row): the charge's own result is read from the
 * call that made it, and these events back it up. It never touches the hold: a
 * `payment_intent.canceled` here confirms the cancel of a failed second charge and
 * nothing else. True when the event was a second charge's.
 *
 * Only the three events that say how it ended are acted on. Any other
 * (`payment_intent.created`, `.processing`, `.requires_action`, …) may show the
 * PaymentIntent as it was before its confirm had an answer, which looks like a refusal
 * and is not one: it changes nothing here.
 */
export const REST_INTENT_EVENTS: readonly string[] = [
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "payment_intent.canceled",
];

export async function onRestIntent(
  type: string,
  pi: PaymentIntent,
  deps: PaymentDeps,
): Promise<boolean> {
  let rest = await deps.payments.getRestByIntent(pi.id);
  if (!rest && pi.metadata?.kind !== "rest") return false;
  let p: Payment | null = null;
  if (rest) p = await deps.payments.get(rest.paymentId);
  else {
    const id = pi.metadata?.payment_id;
    if (typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id))
      p = await deps.payments.get(id);
    if (p) rest = await deps.payments.getRest(p.id);
  }
  // Marked as a second charge: from here on it is never read as a hold's event.
  if (!p || !rest || !REST_INTENT_EVENTS.includes(type)) return true;
  // The event's own word, not only the snapshot's status: a success is taken from
  // `succeeded` alone, and the other two never from a snapshot that says "paid".
  if ((type === "payment_intent.succeeded") !== (pi.status === "succeeded"))
    return true;
  await applyIntent(p, rest, pi, deps, "webhook");
  await finishRest(p, deps);
  return true;
}

/**
 * The scheduled pass over second charges and saved cards (part of the payment sweep):
 * every payment with a saved card not yet deleted, and every second charge with
 * something still to do (pending, or failed with its cancel not confirmed).
 */
export async function sweepRests(
  deps: PaymentDeps,
  {
    limit = 100,
    outOfTime = () => false,
  }: { limit?: number; outOfTime?: () => boolean } = {},
): Promise<{ rests: number; cardsDeleted: number }> {
  const out = { rests: 0, cardsDeleted: 0 };
  const todo = new Map<string, Payment>();
  try {
    for (const p of await deps.payments.listSavedCards(limit))
      todo.set(p.id, p);
  } catch (e) {
    console.error(`Listing saved guest cards failed: ${logText(e)}`);
  }
  try {
    for (const r of await deps.payments.listRestOpen(limit)) {
      if (todo.has(r.paymentId)) continue;
      const p = await deps.payments.get(r.paymentId);
      if (p) todo.set(p.id, p);
    }
  } catch (e) {
    console.error(`Listing open second charges failed: ${logText(e)}`);
  }
  for (const p of todo.values()) {
    if (outOfTime()) continue;
    try {
      const before = await deps.payments.getRest(p.id);
      const after = await finishRest(p, deps);
      const rest = await deps.payments.getRest(p.id);
      if (rest && rest.status !== "pending" && before?.status !== rest.status)
        out.rests++;
      if (!p.cardDeletedAt && after.cardDeletedAt) out.cardsDeleted++;
    } catch (e) {
      console.error(`Second-charge sweep of ${p.id} failed: ${logText(e)}`);
    }
  }
  return out;
}

/** What can still be refunded from each of a payment's charges. */
export type Refundable = {
  hold: number;
  rest: number;
  total: number;
  /** Charges left out because they are under an open dispute. */
  disputed: ChargeKind[];
};

/**
 * What an admin can refund now (Amendment 1, section 6): what each charge took, less
 * its refunds that are not failed. A charge under an open dispute is left out: its
 * money is with the bank.
 */
export function refundableOf(
  p: Payment,
  rest: RestCharge | null,
  refunds: readonly Refund[],
): Refundable {
  const reserved = (charge: ChargeKind) =>
    refunds
      .filter((r) => r.charge === charge && r.status !== "failed")
      .reduce((sum, r) => sum + r.amount, 0);
  const disputed: ChargeKind[] = [];
  let hold = 0;
  if (p.status === "captured") {
    if (p.holdDisputedAt) disputed.push("hold");
    else hold = Math.max(0, p.capturedAmount - reserved("hold"));
  }
  let restLeft = 0;
  if (rest?.status === "succeeded") {
    if (rest.disputedAt) disputed.push("rest");
    else restLeft = Math.max(0, rest.amount - reserved("rest"));
  }
  return { hold, rest: restLeft, total: hold + restLeft, disputed };
}
