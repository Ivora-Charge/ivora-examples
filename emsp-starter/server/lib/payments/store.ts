import "server-only";
import { randomUUID } from "node:crypto";
import {
  byCode,
  inRange,
  RECONCILIATION_ID_LIMIT,
  utcDay,
  type ReconciliationQuery,
  type StoredCdr,
} from "@/lib/sessions/store";

/**
 * Payments: one per START_SESSION command (the driver's charge request), from the
 * card hold placed before the start to its capture from the session's CDR, or its
 * release. Amounts are whole minor units of `currency`.
 *
 * Status:
 *
 * - `pending`: the hold is being placed.
 * - `held`: the card network authorised `authorizedAmount`.
 * - `failed`: no hold (the card was refused, or payments are not set up). Final.
 * - `captured`: `capturedAmount` was taken from the hold; refunds may follow. Final.
 * - `released`: the hold was cancelled and nothing charged. Final.
 * - `expired`: the card network dropped the hold before a CDR came. Final.
 *
 * `review` marks a payment a person must look at; nothing about it is charged
 * automatically. Every change is a compare-and-swap on the status.
 */
export const PAYMENT_STATUSES = [
  "pending",
  "held",
  "failed",
  "captured",
  "released",
  "expired",
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** True for a status a payment ends in. */
export const isFinalPayment = (s: PaymentStatus) =>
  s === "failed" || s === "captured" || s === "released" || s === "expired";

export const REVIEW_REASONS = [
  /** The CDR is above what the hold allowed: the hold was captured, the rest is not. */
  "cdr_above_hold",
  /** The CDR came after the card network dropped the hold: nothing was charged. */
  "hold_expired",
  /** The CDR's currency is not the hold's: nothing was charged; the hold is kept. */
  "currency_mismatch",
  /** The CDR gave no amount including VAT: the amount excluding VAT was captured. */
  "vat_unknown",
  /** A raise of the hold was refused during the session, which we then stopped. */
  "increment_declined",
  /** The CPO sent a credit CDR for this session: refund the driver if it is owed. */
  "credit_cdr",
  /** We never learnt whether the hold was placed. A webhook settles it. */
  "hold_unknown",
  /** The driver disputed the charge with their bank. */
  "dispute",
  /** Money was refunded outside this server (the Stripe Dashboard, say). */
  "refund_outside",
  /** Another CDR came for a start already settled from one (a correction, say). */
  "second_cdr",
  /** Stripe refused the capture of a hold it still has: nothing was charged yet. */
  "capture_refused",
  /** The payment sweep released a hold its start had left behind: nothing was charged. */
  "sweep_released",
  /**
   * The payment sweep ended a payment whose hold was never recorded, with no
   * PaymentIntent known: a hold may be on the card. A webhook settles it.
   */
  "sweep_hold_unknown",
  /**
   * Charge the rest: the second charge was not paid (refused, the bank wanted the
   * customer, or not made by its deadline). The operator bears the rest.
   */
  "rest_not_charged",
  /**
   * Charge the rest: Stripe reported the second charge as paid after this server had
   * ended it as not paid. The money is recorded as received; nothing is charged again
   * and nothing is refunded automatically.
   */
  "rest_late_success",
] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];

/**
 * Whether a payment's review is the driver's business too. What the sweep did to a
 * payment its start left behind (`sweep_released`, `sweep_hold_unknown`) charged
 * nothing and asks nothing of the driver: it is for the admin's review list only, so
 * the driver API does not call the payment under review and no `payment.review` event
 * goes to the app for it.
 */
export const reviewShownToDriver = (review: ReviewReason | null): boolean =>
  review !== null &&
  review !== "sweep_released" &&
  review !== "sweep_hold_unknown" &&
  // What became of a second charge is the operator's to look at: the guest's receipt
  // says what was and was not charged, and nothing more is asked of them.
  review !== "rest_not_charged" &&
  review !== "rest_late_success";

/** What the driver API calls `underReview`. */
export const underReviewForDriver = (
  p: Pick<Payment, "review" | "reviewedAt">,
): boolean => reviewShownToDriver(p.review) && !p.reviewedAt;

/**
 * The reviews of a payment that ended with a hold perhaps still on the card: Stripe
 * never answered the hold, or the hold was never recorded. The webhook cancels a hold
 * Stripe reports for such a payment, and the payment sweep asks Stripe what became of
 * one whose PaymentIntent is known (lib/payments/settle.ts, lookUpHoldUnknown).
 */
export const HOLD_UNKNOWN_REVIEWS = [
  "hold_unknown",
  "sweep_hold_unknown",
] as const satisfies readonly ReviewReason[];

export const isHoldUnknown = (review: ReviewReason | null): boolean =>
  (HOLD_UNKNOWN_REVIEWS as readonly (ReviewReason | null)[]).includes(review);

/**
 * Why the payment sweep took a hold that the start's own release left behind (the
 * release write was lost, or the server stopped before it), kept on the payment:
 *
 * - `start_ended_no_session`: the payment was `held`, its start had ended, and no
 *   session, CDR or queued release had come by ENDED_START_WAIT_MS after that.
 * - `hold_not_recorded`: the payment was still `pending` (the hold was being placed)
 *   that long after its start ended: a hold may be on the card that was never recorded.
 */
export const RELEASE_REASONS = [
  "start_ended_no_session",
  "hold_not_recorded",
] as const;
export type ReleaseReason = (typeof RELEASE_REASONS)[number];

/** A guest payment's settlement mode (Amendment 1, section 2); null for accounts. */
export type PaymentSettlementMode =
  "stop_at_hold" | "charge_rest" | "cover_rest";

/** Why part of a bill was charged to nobody (Amendment 1, "The shortfall"). */
export const SHORTFALL_REASONS = [
  "above_hold",
  "above_hold_unreported",
  "covered",
  "rest_refused",
  "rest_needs_customer",
  "rest_too_late",
  "rest_below_minimum",
  "above_limit",
  "hold_expired",
  /** Charge the rest: the second charge was skipped because the payment is disputed. */
  "rest_skipped_dispute",
] as const;
export type ShortfallReason = (typeof SHORTFALL_REASONS)[number];

export type Payment = {
  id: string;
  commandId: string;
  driverRef: string;
  status: PaymentStatus;
  currency: string;
  holdAmount: number;
  authorizedAmount: number;
  capturedAmount: number;
  refundedAmount: number;
  paymentMethodId: string | null;
  paymentIntentId: string | null;
  holdExpiresAt: string | null;
  incrementalAvailable: boolean;
  increments: number;
  releaseAfter: string | null;
  /** Set by the payment sweep when it takes a hold left behind; null otherwise. */
  releaseReason: ReleaseReason | null;
  cdrId: string | null;
  cdrCurrency: string | null;
  cdrAmount: number | null;
  review: ReviewReason | null;
  shortfallAmount: number | null;
  reviewedAt: string | null;
  stopReason: string | null;
  /** Safe to show: a Stripe error code or our own words. */
  error: string;
  receiptSentAt: string | null;
  /**
   * A guest payment's mode and session limit, fixed when its start was made (null for
   * accounts, and on a database without the guest migration).
   */
  settlementMode: PaymentSettlementMode | null;
  limitAmount: number | null;
  /** Why the shortfall was charged to nobody, for guest payments. */
  shortfallReason: ShortfallReason | null;
  /**
   * Charge the rest only (null otherwise, and on a database without the guest
   * migration). The Stripe Customer the card step saved the card on; the deadline of
   * the saved card and the second charge (the earlier of the hold's capture_before and
   * 7 days from the agreement); when the card and the Customer were deleted on Stripe.
   */
  stripeCustomerId: string | null;
  restDeadline: string | null;
  cardDeletedAt: string | null;
  /** Set while the hold's own charge is under an open dispute. */
  holdDisputedAt: string | null;
  /**
   * When the payment entered its final status (the database sets it); null while it is
   * pending or held, and on a database without the 202612050001 migration. Later writes
   * (a refund, a review, the sweep's lookups) leave it.
   */
  settledAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type NewPayment = Pick<
  Payment,
  "commandId" | "driverRef" | "currency" | "holdAmount" | "paymentMethodId"
> &
  Partial<Pick<Payment, "settlementMode" | "limitAmount">>;

export type PaymentPatch = Partial<
  Omit<
    Payment,
    | "id"
    | "commandId"
    | "driverRef"
    | "refundedAmount"
    | "settlementMode"
    | "limitAmount"
    | "settledAt"
    | "createdAt"
    | "updatedAt"
  >
>;

/**
 * - `pending`: reserved. Without `stripeRefundId`, sent with no answer yet (the same
 *   request retries it); with one, Stripe has it and its webhook settles it.
 * - `requires_action`: Stripe needs something from the driver's bank or the Dashboard.
 * - `succeeded`, `failed` (Stripe's `canceled` too). A failed refund gives its amount
 *   back; Stripe may fail a refund that had succeeded.
 */
export const REFUND_STATUSES = [
  "pending",
  "requires_action",
  "succeeded",
  "failed",
] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];

/** Our status for a Stripe refund status. */
export const refundStatusOf = (stripe: string): RefundStatus =>
  stripe === "canceled"
    ? "failed"
    : (REFUND_STATUSES as readonly string[]).includes(stripe)
      ? (stripe as RefundStatus)
      : "pending";

/** A refund may move from pending or requires_action to any status, or succeeded to failed. */
export const refundMayMove = (from: RefundStatus, to: RefundStatus) =>
  from === "pending" ||
  from === "requires_action" ||
  (from === "succeeded" && to === "failed");

/** Which of a payment's two charges: the captured hold, or the second charge. */
export type ChargeKind = "hold" | "rest";

/**
 * The second charge of a Charge the rest payment (emsp_payment_rest_charges): at most
 * one per payment, reserved before Stripe is asked.
 *
 * - `pending`: reserved; sent or about to be, its outcome not known yet.
 * - `succeeded`: `amount` was charged to the saved card. Final.
 * - `failed`: not charged (`failureCode` says why). It moves to `succeeded` only when
 *   Stripe later reports the money as received all the same.
 */
export const REST_STATUSES = ["pending", "succeeded", "failed"] as const;
export type RestStatus = (typeof REST_STATUSES)[number];

export type RestCharge = {
  id: string;
  paymentId: string;
  amount: number;
  currency: string;
  status: RestStatus;
  paymentIntentId: string | null;
  /** Stripe's code or our own word; never card data. */
  failureCode: string | null;
  /** When the cancel of a failed PaymentIntent was confirmed. */
  canceledAt: string | null;
  refundedAmount: number;
  /** Set while this charge is under an open dispute. */
  disputedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type RestPatch = Partial<
  Pick<
    RestCharge,
    "status" | "paymentIntentId" | "failureCode" | "canceledAt" | "disputedAt"
  >
>;

export type Refund = {
  id: string;
  paymentId: string;
  /** The charge this refund is against. One admin request may make one per charge. */
  charge: ChargeKind;
  requestId: string;
  amount: number;
  reason: string;
  status: RefundStatus;
  stripeRefundId: string | null;
  actor: string;
  createdAt: string;
  updatedAt: string;
};

export type ReserveOutcome =
  | { outcome: "created" | "replayed"; refund: Refund }
  | { outcome: "exceeds" | "not_found"; refund: null };

/**
 * The payment side of reconciliation, per peer, UTC day (of the CDR's start) and the
 * CDR's currency, over CDRs that are not credit CDRs (emsp_payment_reconciliation).
 * Amounts are minor units of `currency`; a payment in another currency is not summed
 * but counted as a mismatch.
 */
export type PaymentReconciliationRow = {
  peerId: string;
  day: string;
  currency: string;
  /** CDRs a payment was settled from. */
  cdrsPaid: number;
  /** CDRs of our drivers that no payment was settled from. */
  cdrsUnpaid: number;
  /** `country_code/party_id/cdr_id`, at most RECONCILIATION_ID_LIMIT. */
  cdrsUnpaidIds: string[];
  /** The CDR totals incl. VAT the payments saw. */
  cdrAmount: number;
  capturedAmount: number;
  refundedAmount: number;
  /** Second charges that succeeded, and what was refunded from them. */
  restAmount: number;
  restRefundedAmount: number;
  /**
   * Payments whose charges (the capture and a second charge) are not their CDR's
   * total, or in another currency.
   */
  amountMismatches: number;
  /**
   * Payment IDs, at most RECONCILIATION_ID_LIMIT, in the order of their CDR's
   * `country_code/party_id/cdr_id`, then the payment ID.
   */
  amountMismatchIds: string[];
};

export type RestUpdateOptions = {
  ifUncanceled?: boolean;
  ifDisputedAt?: string | null;
};

export type TransitionOptions = {
  ifIncrements?: number;
  /** Only while the payment has no CDR and no `releaseAfter`, in the same step. */
  ifUnsettled?: boolean;
  /** Only while the payment is queued for release (`releaseAfter` set). */
  ifQueued?: boolean;
  /** Only while the payment is not queued for release (`releaseAfter` unset). */
  ifUnqueued?: boolean;
  /** Only while the payment's review is this one (null: while it has none). */
  ifReview?: ReviewReason | null;
  /** Only while the payment's shortfall reason is this one (null: while it has none). */
  ifShortfallReason?: ShortfallReason | null;
  /** Only while the saved card is not recorded as deleted. */
  ifCardKept?: boolean;
  /**
   * Only while the hold's charge is marked as disputed at this time (null: while it is
   * not marked). Named only for a guest payment: the column comes with the guest
   * migration.
   */
  ifHoldDisputedAt?: string | null;
};

export interface PaymentStore {
  /** Null when the command has a payment already: read it with getByCommand. */
  insert(p: NewPayment, now: string): Promise<Payment | null>;
  get(id: string): Promise<Payment | null>;
  getByCommand(commandId: string): Promise<Payment | null>;
  getByIntent(paymentIntentId: string): Promise<Payment | null>;
  /**
   * Changes a payment only while its status is one of `from` (and, with
   * `ifIncrements`, it has had that many raises; with `ifUnsettled`, it has no CDR and
   * is not queued for release; with `ifQueued` or `ifUnqueued`, it is or is not queued
   * for release; with `ifReview`, its review is that one; and so on for the other
   * options). Null otherwise: read it again.
   */
  transition(
    id: string,
    from: readonly PaymentStatus[],
    patch: PaymentPatch,
    now: string,
    options?: TransitionOptions,
  ): Promise<Payment | null>;
  /** Sets receiptSentAt only while it is unset: true for the one caller that did. */
  claimReceipt(id: string, now: string): Promise<boolean>;
  /** Held payments, oldest first. */
  listHeld(limit: number): Promise<Payment[]>;
  /** Held guest payments (those with a settlement mode), oldest first. */
  listHeldGuest(limit: number): Promise<Payment[]>;
  /** Payments still `pending` that were created before `before`, oldest first. */
  listPending(before: string, limit: number): Promise<Payment[]>;
  /** Payments marked for review that nobody has marked reviewed, oldest first. */
  listReview(limit: number): Promise<Payment[]>;
  /**
   * Payments flagged with one of HOLD_UNKNOWN_REVIEWS that nobody has marked reviewed
   * and that have a PaymentIntent, created at or after `createdFrom` and last changed
   * before `changedBefore`; the one changed longest ago first.
   */
  listHoldUnknown(
    createdFrom: string,
    changedBefore: string,
    limit: number,
  ): Promise<Payment[]>;
  listByDriver(driverRef: string, limit: number): Promise<Payment[]>;
  /**
   * Guest payments made since `since`, newest first; with `borne`, only those with a
   * part of the bill that was charged to nobody (a shortfall with its reason). None on
   * a database without the guest migration.
   */
  listGuest(q: {
    since: string;
    borne?: boolean;
    limit: number;
  }): Promise<Payment[]>;
  /**
   * What the operator bore of guest bills, for the CDRs of a period: the grouping of
   * reconcileCdrs (emsp_guest_shortfalls). None before the 202612050001 migration.
   */
  guestShortfalls(
    query: ReconciliationQuery,
  ): Promise<
    { peerId: string; day: string; currency: string; amount: number }[]
  >;
  /**
   * Reserves a refund in one step: the refunds that are not failed, with this one, may
   * not exceed what was captured. The same request ID again returns its refund.
   */
  reserveRefund(input: {
    paymentId: string;
    requestId: string;
    amount: number;
    reason: string;
    actor: string;
    /** Default: the hold. Refunds are reserved and summed per charge. */
    charge?: ChargeKind;
  }): Promise<ReserveOutcome>;
  /**
   * Records a refund's status (as `refundMayMove` allows; else it is unchanged) and
   * recounts the refunded amount of the refund's own charge from that charge's
   * succeeded refunds.
   */
  settleRefund(
    refundId: string,
    status: RefundStatus,
    stripeRefundId: string | null,
  ): Promise<Refund | null>;
  getRefundByStripeId(stripeRefundId: string): Promise<Refund | null>;
  listRefunds(paymentId: string): Promise<Refund[]>;
  /**
   * Reserves the second charge of a payment: at most one row per payment, whoever asks
   * and however often. `created` is true for the one caller that made it; everyone
   * else gets the row that exists, with its own amount.
   */
  reserveRest(
    input: { paymentId: string; amount: number; currency: string },
    now: string,
  ): Promise<{ created: boolean; rest: RestCharge }>;
  /** The payment's second charge; null without one (and before the guest migration). */
  getRest(paymentId: string): Promise<RestCharge | null>;
  getRestByIntent(paymentIntentId: string): Promise<RestCharge | null>;
  /** The second charges of these payments, in no order. */
  listRests(paymentIds: readonly string[]): Promise<RestCharge[]>;
  /**
   * Changes a second charge only while its status is one of `from` (with
   * `ifUncanceled`, only while its cancel is not confirmed; with `ifDisputedAt`, only
   * while it is marked as disputed at that time, or with null, while it is not
   * marked). Null otherwise.
   */
  updateRest(
    id: string,
    from: readonly RestStatus[],
    patch: RestPatch,
    now: string,
    options?: RestUpdateOptions,
  ): Promise<RestCharge | null>;
  /**
   * Second charges with something still to do: `pending`, or `failed` with a
   * PaymentIntent whose cancel is not confirmed. The one changed longest ago first.
   */
  listRestOpen(limit: number): Promise<RestCharge[]>;
  /**
   * Payments with a saved card (a Stripe Customer) not yet deleted, the earliest
   * deadline first.
   */
  listSavedCards(limit: number): Promise<Payment[]>;
  /** True when this Stripe event was handled already. */
  hasEvent(id: string): Promise<boolean>;
  /** Records a handled Stripe event: true the first time, false for a redelivery. */
  recordEvent(id: string, type: string): Promise<boolean>;
  /** The newest handled Stripe event: its type and when it came. Null: none yet. */
  lastEvent(): Promise<{ type: string; receivedAt: string } | null>;
  /** Records that the payment sweep (the cron route) finished a pass at `now`. */
  markSwept(now: string): Promise<void>;
  /** When the payment sweep last finished a pass; null if it never did. */
  lastSweptAt(): Promise<string | null>;
  /** The payment side of reconciliation for CDRs that started in [from, to). */
  reconcileCdrs(
    query: ReconciliationQuery,
  ): Promise<PaymentReconciliationRow[]>;
}

const ms = (iso: string) => Date.parse(iso);

/**
 * Payments in memory: for demo mode (nothing persists) and for tests. `cdrs` gives the
 * CDRs reconciliation reads (the memory session store's), none by default.
 */
export class MemoryPaymentStore implements PaymentStore {
  readonly payments = new Map<string, Payment>();
  readonly refunds = new Map<string, Refund>();
  /** Second charges, by payment ID. */
  readonly rests = new Map<string, RestCharge>();
  readonly events = new Set<string>();
  newestEvent: { type: string; receivedAt: string } | null = null;
  sweptAt: string | null = null;

  constructor(private readonly cdrs: () => Iterable<StoredCdr> = () => []) {}

  // No awaits before the writes: each check and write is one step, like a row lock.
  async insert(p: NewPayment, now: string) {
    for (const x of this.payments.values())
      if (x.commandId === p.commandId) return null;
    const payment: Payment = {
      ...structuredClone(p),
      id: randomUUID(),
      status: "pending",
      authorizedAmount: 0,
      capturedAmount: 0,
      refundedAmount: 0,
      paymentIntentId: null,
      holdExpiresAt: null,
      incrementalAvailable: false,
      increments: 0,
      releaseAfter: null,
      releaseReason: null,
      cdrId: null,
      cdrCurrency: null,
      cdrAmount: null,
      review: null,
      shortfallAmount: null,
      reviewedAt: null,
      stopReason: null,
      error: "",
      receiptSentAt: null,
      settlementMode: p.settlementMode ?? null,
      limitAmount: p.limitAmount ?? null,
      shortfallReason: null,
      stripeCustomerId: null,
      restDeadline: null,
      cardDeletedAt: null,
      holdDisputedAt: null,
      settledAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.payments.set(payment.id, payment);
    return structuredClone(payment);
  }

  async get(id: string) {
    const p = this.payments.get(id);
    return p ? structuredClone(p) : null;
  }

  private find(test: (p: Payment) => boolean) {
    for (const p of this.payments.values())
      if (test(p)) return structuredClone(p);
    return null;
  }

  async getByCommand(commandId: string) {
    return this.find((p) => p.commandId === commandId);
  }

  async getByIntent(paymentIntentId: string) {
    return this.find((p) => p.paymentIntentId === paymentIntentId);
  }

  async transition(
    id: string,
    from: readonly PaymentStatus[],
    patch: PaymentPatch,
    now: string,
    options: TransitionOptions = {},
  ) {
    const p = this.payments.get(id);
    if (!p || !from.includes(p.status)) return null;
    if (
      options.ifIncrements !== undefined &&
      p.increments !== options.ifIncrements
    )
      return null;
    if (options.ifUnsettled && (p.cdrId !== null || p.releaseAfter !== null))
      return null;
    if (options.ifQueued && p.releaseAfter === null) return null;
    if (options.ifUnqueued && p.releaseAfter !== null) return null;
    if (options.ifReview !== undefined && p.review !== options.ifReview)
      return null;
    if (
      options.ifShortfallReason !== undefined &&
      p.shortfallReason !== options.ifShortfallReason
    )
      return null;
    if (options.ifCardKept && p.cardDeletedAt !== null) return null;
    if (
      options.ifHoldDisputedAt !== undefined &&
      p.holdDisputedAt !== options.ifHoldDisputedAt
    )
      return null;
    const before = p.status;
    Object.assign(p, structuredClone(patch), { updatedAt: now });
    // As the database's trigger (emsp_payments_settled_at).
    if (!isFinalPayment(p.status)) p.settledAt = null;
    else if (p.status !== before) p.settledAt = now;
    return structuredClone(p);
  }

  async claimReceipt(id: string, now: string) {
    const p = this.payments.get(id);
    if (!p || p.receiptSentAt) return false;
    p.receiptSentAt = now;
    return true;
  }

  private list(test: (p: Payment) => boolean, limit: number, newest = false) {
    return [...this.payments.values()]
      .filter(test)
      .sort((a, b) =>
        newest
          ? ms(b.createdAt) - ms(a.createdAt)
          : ms(a.createdAt) - ms(b.createdAt),
      )
      .slice(0, limit)
      .map((p) => structuredClone(p));
  }

  async listHeld(limit: number) {
    return this.list((p) => p.status === "held", limit);
  }

  async listHeldGuest(limit: number) {
    return this.list(
      (p) => p.status === "held" && p.settlementMode !== null,
      limit,
    );
  }

  async listPending(before: string, limit: number) {
    return this.list(
      (p) => p.status === "pending" && ms(p.createdAt) < ms(before),
      limit,
    );
  }

  async listReview(limit: number) {
    return this.list((p) => p.review !== null && !p.reviewedAt, limit);
  }

  async listHoldUnknown(
    createdFrom: string,
    changedBefore: string,
    limit: number,
  ) {
    return [...this.payments.values()]
      .filter(
        (p) =>
          isHoldUnknown(p.review) &&
          !p.reviewedAt &&
          p.paymentIntentId !== null &&
          ms(p.createdAt) >= ms(createdFrom) &&
          ms(p.updatedAt) < ms(changedBefore),
      )
      .sort((a, b) => ms(a.updatedAt) - ms(b.updatedAt))
      .slice(0, limit)
      .map((p) => structuredClone(p));
  }

  async listByDriver(driverRef: string, limit: number) {
    return this.list((p) => p.driverRef === driverRef, limit, true);
  }

  async listGuest(q: { since: string; borne?: boolean; limit: number }) {
    return this.list(
      (p) =>
        p.settlementMode !== null &&
        ms(p.createdAt) >= ms(q.since) &&
        (!q.borne || p.shortfallReason !== null),
      q.limit,
      true,
    );
  }

  /** The same figures as the database function emsp_guest_shortfalls. */
  async guestShortfalls(q: ReconciliationQuery) {
    const rows = new Map<
      string,
      { peerId: string; day: string; currency: string; amount: number }
    >();
    for (const c of this.cdrs()) {
      if (c.cdr.credit || !inRange(c.cdr.start_date_time, q)) continue;
      if (q.peerId && c.peerId !== q.peerId) continue;
      const p = [...this.payments.values()].find((x) => x.cdrId === c.id);
      if (!p?.shortfallReason || !p.shortfallAmount) continue;
      const day = utcDay(c.cdr.start_date_time);
      const key = JSON.stringify([c.peerId, day, c.cdr.currency]);
      const row = rows.get(key) ?? {
        peerId: c.peerId,
        day,
        currency: c.cdr.currency,
        amount: 0,
      };
      row.amount += p.shortfallAmount;
      rows.set(key, row);
    }
    return [...rows.values()];
  }

  async reserveRefund(input: {
    paymentId: string;
    requestId: string;
    amount: number;
    reason: string;
    actor: string;
    charge?: ChargeKind;
  }): Promise<ReserveOutcome> {
    const p = this.payments.get(input.paymentId);
    if (!p) return { outcome: "not_found", refund: null };
    const charge = input.charge ?? "hold";
    // As the database function: reserved and summed per charge.
    const mine = [...this.refunds.values()].filter(
      (r) => r.paymentId === p.id && r.charge === charge,
    );
    const held = mine.find((r) => r.requestId === input.requestId);
    if (held) return { outcome: "replayed", refund: structuredClone(held) };
    const reserved = mine
      .filter((r) => r.status !== "failed")
      .reduce((sum, r) => sum + r.amount, 0);
    const rest = this.rests.get(p.id);
    const refundable =
      charge === "hold"
        ? p.status === "captured"
          ? p.capturedAmount
          : 0
        : rest?.status === "succeeded"
          ? rest.amount
          : 0;
    if (refundable <= 0 || reserved + input.amount > refundable)
      return { outcome: "exceeds", refund: null };
    const now = new Date().toISOString();
    const refund: Refund = {
      id: randomUUID(),
      paymentId: p.id,
      charge,
      requestId: input.requestId,
      amount: input.amount,
      reason: input.reason,
      status: "pending",
      stripeRefundId: null,
      actor: input.actor,
      createdAt: now,
      updatedAt: now,
    };
    this.refunds.set(refund.id, refund);
    return { outcome: "created", refund: structuredClone(refund) };
  }

  async settleRefund(
    refundId: string,
    status: RefundStatus,
    stripeRefundId: string | null,
  ) {
    const r = this.refunds.get(refundId);
    if (!r) return null;
    if (refundMayMove(r.status, status)) {
      Object.assign(r, {
        status,
        stripeRefundId: stripeRefundId ?? r.stripeRefundId,
        updatedAt: new Date().toISOString(),
      });
      const total = [...this.refunds.values()]
        .filter(
          (x) =>
            x.paymentId === r.paymentId &&
            x.charge === r.charge &&
            x.status === "succeeded",
        )
        .reduce((sum, x) => sum + x.amount, 0);
      if (r.charge === "hold") {
        const p = this.payments.get(r.paymentId)!;
        // The table's check: refunded_amount <= captured_amount.
        if (total > p.capturedAmount)
          throw new Error("emsp_payments refunded_amount check violated");
        p.refundedAmount = total;
      } else {
        const rest = this.rests.get(r.paymentId)!;
        if (total > rest.amount)
          throw new Error(
            "emsp_payment_rest_charges refunded_amount check violated",
          );
        rest.refundedAmount = total;
      }
    }
    return structuredClone(r);
  }

  async getRefundByStripeId(stripeRefundId: string) {
    for (const r of this.refunds.values())
      if (r.stripeRefundId === stripeRefundId) return structuredClone(r);
    return null;
  }

  async listRefunds(paymentId: string) {
    return [...this.refunds.values()]
      .filter((r) => r.paymentId === paymentId)
      .sort((a, b) => ms(a.createdAt) - ms(b.createdAt))
      .map((r) => structuredClone(r));
  }

  // No awaits before the write: the check and the insert are one step, like the
  // table's unique key on the payment.
  async reserveRest(
    input: { paymentId: string; amount: number; currency: string },
    now: string,
  ) {
    const held = this.rests.get(input.paymentId);
    if (held) return { created: false, rest: structuredClone(held) };
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0)
      throw new Error("A second charge needs an amount above 0");
    const rest: RestCharge = {
      id: randomUUID(),
      paymentId: input.paymentId,
      amount: input.amount,
      currency: input.currency,
      status: "pending",
      paymentIntentId: null,
      failureCode: null,
      canceledAt: null,
      refundedAmount: 0,
      disputedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rests.set(rest.paymentId, rest);
    return { created: true, rest: structuredClone(rest) };
  }

  async getRest(paymentId: string) {
    const r = this.rests.get(paymentId);
    return r ? structuredClone(r) : null;
  }

  async getRestByIntent(paymentIntentId: string) {
    for (const r of this.rests.values())
      if (r.paymentIntentId === paymentIntentId) return structuredClone(r);
    return null;
  }

  async listRests(paymentIds: readonly string[]) {
    return paymentIds
      .map((id) => this.rests.get(id))
      .filter((r): r is RestCharge => !!r)
      .map((r) => structuredClone(r));
  }

  async updateRest(
    id: string,
    from: readonly RestStatus[],
    patch: RestPatch,
    now: string,
    options: RestUpdateOptions = {},
  ) {
    const r = [...this.rests.values()].find((x) => x.id === id);
    if (!r || !from.includes(r.status)) return null;
    if (options.ifUncanceled && r.canceledAt !== null) return null;
    if (
      options.ifDisputedAt !== undefined &&
      r.disputedAt !== options.ifDisputedAt
    )
      return null;
    if (patch.paymentIntentId)
      for (const x of this.rests.values())
        if (x !== r && x.paymentIntentId === patch.paymentIntentId)
          throw new Error("A PaymentIntent belongs to one second charge");
    Object.assign(r, structuredClone(patch), { updatedAt: now });
    return structuredClone(r);
  }

  async listRestOpen(limit: number) {
    return [...this.rests.values()]
      .filter(
        (r) =>
          r.status === "pending" ||
          (r.status === "failed" &&
            r.paymentIntentId !== null &&
            r.canceledAt === null),
      )
      .sort((a, b) => ms(a.updatedAt) - ms(b.updatedAt))
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }

  async listSavedCards(limit: number) {
    return [...this.payments.values()]
      .filter((p) => p.stripeCustomerId !== null && p.cardDeletedAt === null)
      .sort(
        (a, b) =>
          ms(a.restDeadline ?? a.createdAt) - ms(b.restDeadline ?? b.createdAt),
      )
      .slice(0, limit)
      .map((p) => structuredClone(p));
  }

  async hasEvent(id: string) {
    return this.events.has(id);
  }

  async recordEvent(id: string, type = "") {
    if (this.events.has(id)) return false;
    this.events.add(id);
    this.newestEvent = { type, receivedAt: new Date().toISOString() };
    return true;
  }

  async lastEvent() {
    return this.newestEvent && { ...this.newestEvent };
  }

  async markSwept(now: string) {
    if (!this.sweptAt || ms(now) > ms(this.sweptAt)) this.sweptAt = now;
  }

  async lastSweptAt() {
    return this.sweptAt;
  }

  /** The same figures as the database function emsp_payment_reconciliation. */
  async reconcileCdrs(q: ReconciliationQuery) {
    const rows = new Map<string, PaymentReconciliationRow>();
    // Mismatches by row, with their CDR's reference to sort by (as the SQL does).
    const mismatches = new Map<PaymentReconciliationRow, [string, string][]>();
    for (const c of this.cdrs()) {
      const d = c.cdr;
      if (d.credit || (q.peerId && c.peerId !== q.peerId)) continue;
      if (!inRange(d.start_date_time, q)) continue;
      const day = utcDay(d.start_date_time);
      const key = JSON.stringify([c.peerId, day, d.currency]);
      let r = rows.get(key);
      if (!r)
        rows.set(
          key,
          (r = {
            peerId: c.peerId,
            day,
            currency: d.currency,
            cdrsPaid: 0,
            cdrsUnpaid: 0,
            cdrsUnpaidIds: [],
            cdrAmount: 0,
            capturedAmount: 0,
            refundedAmount: 0,
            restAmount: 0,
            restRefundedAmount: 0,
            amountMismatches: 0,
            amountMismatchIds: [],
          }),
        );
      const p = this.find((x) => x.cdrId === c.id);
      const ref = `${d.country_code}/${d.party_id}/${d.id}`;
      if (!p) {
        if (c.driverRef !== null) {
          r.cdrsUnpaid++;
          r.cdrsUnpaidIds.push(ref);
        }
        continue;
      }
      r.cdrsPaid++;
      r.cdrAmount += p.cdrAmount ?? 0;
      const same = p.currency === d.currency;
      const rest = this.rests.get(p.id);
      const restPaid = rest?.status === "succeeded" ? rest.amount : 0;
      if (same) {
        r.capturedAmount += p.capturedAmount;
        r.refundedAmount += p.refundedAmount;
        r.restAmount += restPaid;
        r.restRefundedAmount += rest?.refundedAmount ?? 0;
      }
      if (!same || p.capturedAmount + restPaid !== p.cdrAmount) {
        r.amountMismatches++;
        mismatches.set(r, [...(mismatches.get(r) ?? []), [ref, p.id]]);
      }
    }
    return [...rows.values()]
      .map((r) => ({
        ...r,
        cdrsUnpaidIds: r.cdrsUnpaidIds
          .sort(byCode)
          .slice(0, RECONCILIATION_ID_LIMIT),
        amountMismatchIds: (mismatches.get(r) ?? [])
          .sort((a, b) => byCode(a[0], b[0]) || byCode(a[1], b[1]))
          .slice(0, RECONCILIATION_ID_LIMIT)
          .map(([, id]) => id),
      }))
      .sort(
        (a, b) =>
          byCode(a.peerId, b.peerId) ||
          byCode(a.day, b.day) ||
          byCode(a.currency, b.currency),
      );
  }
}
