import "server-only";
import {
  ABSENT_CODES,
  DatabaseRequestError,
  eq,
  inList,
  supabaseRest,
  type SupabaseTransport,
} from "@/lib/server/supabase-rest";
import type { ReconciliationQuery } from "@/lib/sessions/store";
import {
  HOLD_UNKNOWN_REVIEWS,
  REVIEW_REASONS,
  type NewPayment,
  type Payment,
  type PaymentPatch,
  type PaymentReconciliationRow,
  type PaymentSettlementMode,
  type PaymentStatus,
  type ChargeKind,
  type PaymentStore,
  type Refund,
  type RefundStatus,
  type RestCharge,
  type RestPatch,
  type RestStatus,
  type RestUpdateOptions,
  type ReleaseReason,
  type ReserveOutcome,
  type ReviewReason,
  type ShortfallReason,
  type TransitionOptions,
} from "./store";

type PaymentRow = {
  id: string;
  command_id: string;
  driver_ref: string;
  status: PaymentStatus;
  currency: string;
  hold_amount: number;
  authorized_amount: number;
  captured_amount: number;
  refunded_amount: number;
  payment_method_id: string | null;
  payment_intent_id: string | null;
  hold_expires_at: string | null;
  incremental_available: boolean;
  increments: number;
  release_after: string | null;
  /** Absent before the migration that adds it. */
  release_reason?: ReleaseReason | null;
  cdr_id: string | null;
  cdr_currency: string | null;
  cdr_amount: number | null;
  review: ReviewReason | null;
  shortfall_amount: number | null;
  reviewed_at: string | null;
  stop_reason: string | null;
  error: string;
  receipt_sent_at: string | null;
  /** Absent before the guest migration (202612020001). */
  settlement_mode?: PaymentSettlementMode | null;
  limit_amount?: number | string | null;
  shortfall_reason?: ShortfallReason | null;
  stripe_customer_id?: string | null;
  rest_deadline?: string | null;
  card_deleted_at?: string | null;
  hold_disputed_at?: string | null;
  /** Absent before 202612050001; written by the database alone. */
  settled_at?: string | null;
  created_at: string;
  updated_at: string;
};

type PaymentReconciliationDbRow = {
  peer_id: string;
  day: string;
  currency: string;
  cdrs_paid: number;
  cdrs_unpaid: number;
  cdrs_unpaid_ids: string[];
  cdr_amount: number | string;
  captured_amount: number | string;
  refunded_amount: number | string;
  amount_mismatches: number;
  amount_mismatch_ids: string[];
};

type RestRow = {
  id: string;
  payment_id: string;
  amount: number | string;
  currency: string;
  status: RestStatus;
  payment_intent_id: string | null;
  failure_code: string | null;
  canceled_at: string | null;
  refunded_amount: number | string;
  disputed_at: string | null;
  created_at: string;
  updated_at: string;
};

type RefundRow = {
  id: string;
  payment_id: string;
  /** Absent before the guest migration: every refund is the hold's. */
  charge?: ChargeKind;
  request_id: string;
  amount: number;
  reason: string;
  status: RefundStatus;
  stripe_refund_id: string | null;
  actor: string;
  created_at: string;
  updated_at: string;
};

/** The database has not had the migration that adds what was asked for. */
const absent = (e: unknown) =>
  e instanceof DatabaseRequestError &&
  e.code !== null &&
  ABSENT_CODES.has(e.code);

/** Postgres returns `+00:00`; the rest of the server works with `Z` ISO strings. */
const iso = (v: string) => new Date(v).toISOString();
const isoOrNull = (v: string | null) => (v === null ? null : iso(v));
/** bigint columns may come back as strings. */
const num = (v: number | string) => Number(v);
const numOrNull = (v: number | string | null) => (v === null ? null : num(v));

const payment = (r: PaymentRow): Payment => ({
  id: r.id,
  commandId: r.command_id,
  driverRef: r.driver_ref,
  status: r.status,
  currency: r.currency,
  holdAmount: num(r.hold_amount),
  authorizedAmount: num(r.authorized_amount),
  capturedAmount: num(r.captured_amount),
  refundedAmount: num(r.refunded_amount),
  paymentMethodId: r.payment_method_id,
  paymentIntentId: r.payment_intent_id,
  holdExpiresAt: isoOrNull(r.hold_expires_at),
  incrementalAvailable: r.incremental_available,
  increments: r.increments,
  releaseAfter: isoOrNull(r.release_after),
  releaseReason: r.release_reason ?? null,
  cdrId: r.cdr_id,
  cdrCurrency: r.cdr_currency,
  cdrAmount: numOrNull(r.cdr_amount),
  review: r.review,
  shortfallAmount: numOrNull(r.shortfall_amount),
  reviewedAt: isoOrNull(r.reviewed_at),
  stopReason: r.stop_reason,
  error: r.error,
  receiptSentAt: isoOrNull(r.receipt_sent_at),
  settlementMode: r.settlement_mode ?? null,
  limitAmount: numOrNull(r.limit_amount ?? null),
  shortfallReason: r.shortfall_reason ?? null,
  stripeCustomerId: r.stripe_customer_id ?? null,
  restDeadline: isoOrNull(r.rest_deadline ?? null),
  cardDeletedAt: isoOrNull(r.card_deleted_at ?? null),
  holdDisputedAt: isoOrNull(r.hold_disputed_at ?? null),
  settledAt: isoOrNull(r.settled_at ?? null),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const restCharge = (r: RestRow): RestCharge => ({
  id: r.id,
  paymentId: r.payment_id,
  amount: num(r.amount),
  currency: r.currency,
  status: r.status,
  paymentIntentId: r.payment_intent_id,
  failureCode: r.failure_code,
  canceledAt: isoOrNull(r.canceled_at),
  refundedAmount: num(r.refunded_amount),
  disputedAt: isoOrNull(r.disputed_at),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const REST_COLUMNS: Record<keyof RestPatch, keyof RestRow> = {
  status: "status",
  paymentIntentId: "payment_intent_id",
  failureCode: "failure_code",
  canceledAt: "canceled_at",
  disputedAt: "disputed_at",
};

const refund = (r: RefundRow): Refund => ({
  id: r.id,
  paymentId: r.payment_id,
  charge: r.charge ?? "hold",
  requestId: r.request_id,
  amount: num(r.amount),
  reason: r.reason,
  status: r.status,
  stripeRefundId: r.stripe_refund_id,
  actor: r.actor,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const COLUMNS: Record<keyof PaymentPatch, keyof PaymentRow> = {
  status: "status",
  currency: "currency",
  holdAmount: "hold_amount",
  authorizedAmount: "authorized_amount",
  capturedAmount: "captured_amount",
  paymentMethodId: "payment_method_id",
  paymentIntentId: "payment_intent_id",
  holdExpiresAt: "hold_expires_at",
  incrementalAvailable: "incremental_available",
  increments: "increments",
  releaseAfter: "release_after",
  releaseReason: "release_reason",
  cdrId: "cdr_id",
  cdrCurrency: "cdr_currency",
  cdrAmount: "cdr_amount",
  review: "review",
  shortfallAmount: "shortfall_amount",
  reviewedAt: "reviewed_at",
  stopReason: "stop_reason",
  error: "error",
  receiptSentAt: "receipt_sent_at",
  shortfallReason: "shortfall_reason",
  stripeCustomerId: "stripe_customer_id",
  restDeadline: "rest_deadline",
  cardDeletedAt: "card_deleted_at",
  holdDisputedAt: "hold_disputed_at",
};

/**
 * Payments in Supabase Postgres (emsp_payments, emsp_payment_refunds,
 * emsp_stripe_events), through the Data API as the service role. Status changes are
 * compare-and-swap; a refund is reserved by emsp_payment_reserve_refund under a lock on
 * its payment.
 */
export class SupabasePaymentStore implements PaymentStore {
  private readonly rest: ReturnType<typeof supabaseRest>;

  constructor(
    url: string,
    serviceRoleKey: string,
    transport?: SupabaseTransport,
  ) {
    this.rest = supabaseRest(url, serviceRoleKey, transport);
  }

  async insert(p: NewPayment, now: string) {
    const [row] = await this.rest<PaymentRow[]>(
      "POST",
      "emsp_payments?on_conflict=command_id&select=*",
      {
        command_id: p.commandId,
        driver_ref: p.driverRef,
        currency: p.currency,
        hold_amount: p.holdAmount,
        payment_method_id: p.paymentMethodId,
        // Named only for a guest payment: a database without the guest migration
        // keeps taking account payments.
        ...(p.settlementMode
          ? { settlement_mode: p.settlementMode, limit_amount: p.limitAmount }
          : {}),
        created_at: now,
        updated_at: now,
      },
      "resolution=ignore-duplicates,return=representation",
    );
    return row ? payment(row) : null;
  }

  private async many(filter: string): Promise<Payment[]> {
    const rows = await this.rest<PaymentRow[]>(
      "GET",
      `emsp_payments?${filter}&select=*`,
    );
    return rows.map(payment);
  }

  async get(id: string) {
    return (await this.many(`id=${eq(id)}`))[0] ?? null;
  }

  async getByCommand(commandId: string) {
    return (await this.many(`command_id=${eq(commandId)}`))[0] ?? null;
  }

  async getByIntent(paymentIntentId: string) {
    return (
      (await this.many(`payment_intent_id=${eq(paymentIntentId)}`))[0] ?? null
    );
  }

  async transition(
    id: string,
    from: readonly PaymentStatus[],
    patch: PaymentPatch,
    now: string,
    options: TransitionOptions = {},
  ) {
    const body: Record<string, unknown> = { updated_at: now };
    for (const [k, v] of Object.entries(patch))
      if (v !== undefined) body[COLUMNS[k as keyof PaymentPatch]] = v;
    let filter = `id=${eq(id)}&status=${inList([...from])}`;
    if (options.ifIncrements !== undefined)
      filter += `&increments=eq.${options.ifIncrements}`;
    if (options.ifUnsettled) filter += "&cdr_id=is.null&release_after=is.null";
    if (options.ifQueued) filter += "&release_after=not.is.null";
    if (options.ifUnqueued) filter += "&release_after=is.null";
    if (options.ifReview !== undefined)
      filter +=
        options.ifReview === null
          ? "&review=is.null"
          : `&review=${eq(options.ifReview)}`;
    if (options.ifShortfallReason !== undefined)
      filter +=
        options.ifShortfallReason === null
          ? "&shortfall_reason=is.null"
          : `&shortfall_reason=${eq(options.ifShortfallReason)}`;
    if (options.ifCardKept) filter += "&card_deleted_at=is.null";
    if (options.ifHoldDisputedAt !== undefined)
      filter +=
        options.ifHoldDisputedAt === null
          ? "&hold_disputed_at=is.null"
          : `&hold_disputed_at=${eq(options.ifHoldDisputedAt)}`;
    const [row] = await this.rest<PaymentRow[]>(
      "PATCH",
      `emsp_payments?${filter}&select=*`,
      body,
      "return=representation",
    );
    return row ? payment(row) : null;
  }

  async claimReceipt(id: string, now: string) {
    const rows = await this.rest<{ id: string }[]>(
      "PATCH",
      `emsp_payments?id=${eq(id)}&receipt_sent_at=is.null&select=id`,
      { receipt_sent_at: now, updated_at: now },
      "return=representation",
    );
    return rows.length > 0;
  }

  listHeld(limit: number) {
    return this.many(`status=eq.held&order=created_at.asc&limit=${limit}`);
  }

  async listHeldGuest(limit: number) {
    try {
      return await this.many(
        `status=eq.held&settlement_mode=not.is.null&order=created_at.asc&limit=${limit}`,
      );
    } catch (e) {
      // Before the guest migration: no guest payments.
      if (
        e instanceof DatabaseRequestError &&
        e.code !== null &&
        ABSENT_CODES.has(e.code)
      )
        return [];
      throw e;
    }
  }

  async listGuest(q: { since: string; borne?: boolean; limit: number }) {
    try {
      return await this.many(
        `settlement_mode=not.is.null${q.borne ? "&shortfall_reason=not.is.null" : ""}&created_at=gte.${encodeURIComponent(q.since)}&order=created_at.desc&limit=${q.limit}`,
      );
    } catch (e) {
      if (absent(e)) return [];
      throw e;
    }
  }

  async guestShortfalls(q: ReconciliationQuery) {
    let rows;
    try {
      rows = await this.rest<
        {
          peer_id: string;
          day: string;
          currency: string;
          shortfall_amount: number | string;
        }[]
      >("POST", "rpc/emsp_guest_shortfalls", {
        p_from: q.from,
        p_to: q.to,
        p_peer_id: q.peerId ?? null,
      });
    } catch (e) {
      if (absent(e)) return [];
      throw e;
    }
    return rows.map((r) => ({
      peerId: r.peer_id,
      day: r.day.slice(0, 10),
      currency: r.currency,
      amount: Number(r.shortfall_amount),
    }));
  }

  listPending(before: string, limit: number) {
    return this.many(
      `status=eq.pending&created_at=lt.${encodeURIComponent(before)}&order=created_at.asc&limit=${limit}`,
    );
  }

  listReview(limit: number) {
    return this.many(
      `review=${inList([...REVIEW_REASONS])}&reviewed_at=is.null&order=created_at.asc&limit=${limit}`,
    );
  }

  listHoldUnknown(createdFrom: string, changedBefore: string, limit: number) {
    return this.many(
      `review=${inList([...HOLD_UNKNOWN_REVIEWS])}&reviewed_at=is.null&payment_intent_id=not.is.null&created_at=gte.${encodeURIComponent(createdFrom)}&updated_at=lt.${encodeURIComponent(changedBefore)}&order=updated_at.asc&limit=${limit}`,
    );
  }

  listByDriver(driverRef: string, limit: number) {
    return this.many(
      `driver_ref=${eq(driverRef)}&order=created_at.desc&limit=${limit}`,
    );
  }

  async reserveRefund(input: {
    paymentId: string;
    requestId: string;
    amount: number;
    reason: string;
    actor: string;
    charge?: ChargeKind;
  }): Promise<ReserveOutcome> {
    const [row] = await this.rest<
      { outcome: ReserveOutcome["outcome"]; refund: RefundRow | null }[]
    >("POST", "rpc/emsp_payment_reserve_refund", {
      p_payment_id: input.paymentId,
      p_request_id: input.requestId,
      p_amount: input.amount,
      p_reason: input.reason,
      p_actor: input.actor,
      // Named only for the second charge: a database without the guest migration
      // keeps refunding account payments with the five-argument function.
      ...(input.charge === "rest" ? { p_charge: "rest" } : {}),
    });
    if (!row)
      throw new Error("Database request failed: emsp_payment_reserve_refund");
    return row.refund
      ? {
          outcome: row.outcome as "created" | "replayed",
          refund: refund(row.refund),
        }
      : { outcome: row.outcome as "exceeds" | "not_found", refund: null };
  }

  async settleRefund(
    refundId: string,
    status: RefundStatus,
    stripeRefundId: string | null,
  ) {
    const [row] = await this.rest<{ refund: RefundRow }[]>(
      "POST",
      "rpc/emsp_payment_settle_refund",
      {
        p_refund_id: refundId,
        p_status: status,
        p_stripe_refund_id: stripeRefundId,
      },
    );
    return row ? refund(row.refund) : null;
  }

  async getRefundByStripeId(stripeRefundId: string) {
    const [row] = await this.rest<RefundRow[]>(
      "GET",
      `emsp_payment_refunds?stripe_refund_id=${eq(stripeRefundId)}&select=*&limit=1`,
    );
    return row ? refund(row) : null;
  }

  async listRefunds(paymentId: string) {
    const rows = await this.rest<RefundRow[]>(
      "GET",
      `emsp_payment_refunds?payment_id=${eq(paymentId)}&select=*&order=created_at.asc`,
    );
    return rows.map(refund);
  }

  async reserveRest(
    input: { paymentId: string; amount: number; currency: string },
    now: string,
  ) {
    // The table's unique key on the payment: one insert wins, the others get nothing
    // back and read the row that exists.
    const [made] = await this.rest<RestRow[]>(
      "POST",
      "emsp_payment_rest_charges?on_conflict=payment_id&select=*",
      {
        payment_id: input.paymentId,
        amount: input.amount,
        currency: input.currency,
        created_at: now,
        updated_at: now,
      },
      "resolution=ignore-duplicates,return=representation",
    );
    if (made) return { created: true, rest: restCharge(made) };
    const held = await this.getRest(input.paymentId);
    if (!held)
      throw new Error("Database request failed: emsp_payment_rest_charges");
    return { created: false, rest: held };
  }

  private async rests(filter: string): Promise<RestCharge[]> {
    try {
      const rows = await this.rest<RestRow[]>(
        "GET",
        `emsp_payment_rest_charges?${filter}&select=*`,
      );
      return rows.map(restCharge);
    } catch (e) {
      // Before the guest migration: no second charges.
      if (absent(e)) return [];
      throw e;
    }
  }

  async getRest(paymentId: string) {
    return (await this.rests(`payment_id=${eq(paymentId)}`))[0] ?? null;
  }

  async getRestByIntent(paymentIntentId: string) {
    return (
      (await this.rests(`payment_intent_id=${eq(paymentIntentId)}`))[0] ?? null
    );
  }

  async listRests(paymentIds: readonly string[]) {
    if (!paymentIds.length) return [];
    return this.rests(`payment_id=${inList([...paymentIds])}`);
  }

  async updateRest(
    id: string,
    from: readonly RestStatus[],
    patch: RestPatch,
    now: string,
    options: RestUpdateOptions = {},
  ) {
    const body: Record<string, unknown> = { updated_at: now };
    for (const [k, v] of Object.entries(patch))
      if (v !== undefined) body[REST_COLUMNS[k as keyof RestPatch]] = v;
    let filter = `id=${eq(id)}&status=${inList([...from])}`;
    if (options.ifUncanceled) filter += "&canceled_at=is.null";
    if (options.ifDisputedAt !== undefined)
      filter +=
        options.ifDisputedAt === null
          ? "&disputed_at=is.null"
          : `&disputed_at=${eq(options.ifDisputedAt)}`;
    const [row] = await this.rest<RestRow[]>(
      "PATCH",
      `emsp_payment_rest_charges?${filter}&select=*`,
      body,
      "return=representation",
    );
    return row ? restCharge(row) : null;
  }

  async listRestOpen(limit: number) {
    // Two plain reads (the partial index emsp_payment_rest_charges_open_idx covers
    // both), merged: the one changed longest ago first.
    const [pending, uncancelled] = await Promise.all([
      this.rests(`status=eq.pending&order=updated_at.asc&limit=${limit}`),
      this.rests(
        `status=eq.failed&payment_intent_id=not.is.null&canceled_at=is.null&order=updated_at.asc&limit=${limit}`,
      ),
    ]);
    return [...pending, ...uncancelled]
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
      .slice(0, limit);
  }

  async listSavedCards(limit: number) {
    try {
      return await this.many(
        `stripe_customer_id=not.is.null&card_deleted_at=is.null&order=rest_deadline.asc&limit=${limit}`,
      );
    } catch (e) {
      if (absent(e)) return [];
      throw e;
    }
  }

  async hasEvent(id: string) {
    const rows = await this.rest<{ id: string }[]>(
      "GET",
      `emsp_stripe_events?id=${eq(id)}&select=id`,
    );
    return rows.length > 0;
  }

  async recordEvent(id: string, type: string) {
    const rows = await this.rest<{ id: string }[]>(
      "POST",
      "emsp_stripe_events?on_conflict=id&select=id",
      { id, type: type.slice(0, 100) },
      "resolution=ignore-duplicates,return=representation",
    );
    return rows.length > 0;
  }

  async lastEvent() {
    const [row] = await this.rest<{ type: string; received_at: string }[]>(
      "GET",
      "emsp_stripe_events?select=type,received_at&order=received_at.desc&limit=1",
    );
    return row
      ? { type: row.type, receivedAt: new Date(row.received_at).toISOString() }
      : null;
  }

  async markSwept(now: string) {
    // Moves the one row forward only; makes it the first time.
    const moved = await this.rest<{ id: number }[]>(
      "PATCH",
      `emsp_payment_sweeps?id=eq.1&swept_at=lt.${encodeURIComponent(now)}&select=id`,
      { swept_at: now },
      "return=representation",
    );
    if (moved.length) return;
    await this.rest<unknown>(
      "POST",
      "emsp_payment_sweeps?on_conflict=id",
      { id: 1, swept_at: now },
      "resolution=ignore-duplicates,return=minimal",
    );
  }

  async lastSweptAt() {
    const [row] = await this.rest<{ swept_at: string }[]>(
      "GET",
      "emsp_payment_sweeps?id=eq.1&select=swept_at",
    );
    return row?.swept_at ?? null;
  }

  async reconcileCdrs(
    q: ReconciliationQuery,
  ): Promise<PaymentReconciliationRow[]> {
    const body = { p_from: q.from, p_to: q.to, p_peer_id: q.peerId ?? null };
    const rows = await this.rest<PaymentReconciliationDbRow[]>(
      "POST",
      "rpc/emsp_payment_reconciliation",
      body,
    );
    // The second charges of the same CDRs, in the same grouping; none before the
    // migration that adds the function.
    let rests: {
      peer_id: string;
      day: string;
      currency: string;
      rest_amount: number | string;
      rest_refunded_amount: number | string;
    }[] = [];
    try {
      rests = await this.rest<typeof rests>(
        "POST",
        "rpc/emsp_payment_rest_reconciliation",
        body,
      );
    } catch (e) {
      if (!absent(e)) throw e;
    }
    const restOf = (r: PaymentReconciliationDbRow) =>
      rests.find(
        (x) =>
          x.peer_id === r.peer_id &&
          x.day.slice(0, 10) === r.day.slice(0, 10) &&
          x.currency === r.currency,
      );
    return rows.map((r) => ({
      restAmount: num(restOf(r)?.rest_amount ?? 0),
      restRefundedAmount: num(restOf(r)?.rest_refunded_amount ?? 0),
      peerId: r.peer_id,
      day: r.day.slice(0, 10),
      currency: r.currency,
      cdrsPaid: r.cdrs_paid,
      cdrsUnpaid: r.cdrs_unpaid,
      cdrsUnpaidIds: r.cdrs_unpaid_ids,
      cdrAmount: num(r.cdr_amount),
      capturedAmount: num(r.captured_amount),
      refundedAmount: num(r.refunded_amount),
      amountMismatches: r.amount_mismatches,
      amountMismatchIds: r.amount_mismatch_ids,
    }));
  }
}
