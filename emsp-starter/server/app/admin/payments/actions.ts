"use server";

import { borneTotals, type BorneTotal } from "@/lib/guests/support";
import { listLeftBehind, type LeftBehindRow } from "@/lib/payments/left-behind";
import { paymentDeps } from "@/lib/payments/registry";
import {
  captureForReview,
  markReviewed,
  PaymentError,
  refundCharges,
  releaseForReview,
} from "@/lib/payments/settle";
import { refundableOf, type Refundable } from "@/lib/payments/rest";
import type { Payment, Refund, RestCharge } from "@/lib/payments/store";
import { commandStore } from "@/lib/commands/registry";
import { commandOutcome, type CommandOutcome } from "@/lib/commands/outcome";
import { formatMinorAmount } from "@/lib/locations/pricing";
import { asAdmin as gate, field } from "@/lib/server/admin-action";
import { isDriverReference } from "../drivers/reference";
import { peerLabels } from "../sessions/rows";

/** A payment as the admin web shows it. Amounts in minor units; never card data. */
export type PaymentSummary = Pick<
  Payment,
  | "id"
  | "commandId"
  | "driverRef"
  | "status"
  | "currency"
  | "holdAmount"
  | "authorizedAmount"
  | "capturedAmount"
  | "refundedAmount"
  | "cdrAmount"
  | "cdrCurrency"
  | "review"
  | "shortfallAmount"
  | "reviewedAt"
  | "stopReason"
  | "error"
  | "releaseReason"
  | "createdAt"
> & {
  /** A guest payment's mode, limit and why part of its bill was borne. */
  settlementMode?: Payment["settlementMode"];
  limitAmount?: number | null;
  shortfallReason?: Payment["shortfallReason"];
  /**
   * Charge the rest, on a looked-up payment: the second charge (null: none was made),
   * whether a card is still saved for it and until when, whether the hold's own charge
   * is disputed, and what can be refunded from each charge now.
   */
  rest?: Pick<
    RestCharge,
    "amount" | "status" | "failureCode" | "refundedAmount" | "canceledAt"
  > & { disputed: boolean; hasIntent: boolean };
  holdDisputed?: boolean;
  card?: { deadline: string | null; deletedAt: string | null };
  refundable?: Refundable;
  refunds?: (Pick<
    Refund,
    "id" | "amount" | "status" | "reason" | "actor" | "createdAt"
  > & { charge?: Refund["charge"] })[];
  /** The charge's START_SESSION command, read-only; null when it cannot be found. */
  command?: CommandOutcome | null;
};

/**
 * The charge's command outcome, read from the command store (never changed). Not
 * exported: every export of this file is a server action. A failed read gives null, so
 * it never hides the outcome of a refund or capture that already happened.
 */
async function chargeOutcome(
  commandId: string,
): Promise<CommandOutcome | null> {
  try {
    const c = await commandStore().get(commandId);
    if (!c) return null;
    const labels = await peerLabels();
    return commandOutcome(c, labels.get(c.peerId) ?? c.peerId);
  } catch (e) {
    console.error(
      `Admin: reading command ${commandId} failed: ${e instanceof Error ? e.name : "error"}`,
    );
    return null;
  }
}

/** One audit log entry of a payment, newest first. */
export type AuditLine = {
  at: string;
  actor: string;
  action: string;
  /** The entry's details, as `key: value` pairs; never card data. */
  details: string;
};

export type PaymentActionState = {
  ok?: boolean;
  message?: string;
  code?: string;
  nextStep?: string;
  payments?: PaymentSummary[];
  audit?: AuditLine[];
  /** The read-only report of holds a start left behind. */
  leftBehind?: LeftBehindRow[];
  /** What the operator bore of guest bills, by currency and reason. */
  borne?: BorneTotal[];
};

/**
 * `rest`: the payment's second charge when it was read (null: it has none); left out
 * for a list, which does not read them.
 */
const summary = (
  p: Payment,
  refunds?: Refund[],
  rest?: RestCharge | null,
): PaymentSummary => ({
  id: p.id,
  commandId: p.commandId,
  driverRef: p.driverRef,
  status: p.status,
  currency: p.currency,
  holdAmount: p.holdAmount,
  authorizedAmount: p.authorizedAmount,
  capturedAmount: p.capturedAmount,
  refundedAmount: p.refundedAmount,
  cdrAmount: p.cdrAmount,
  cdrCurrency: p.cdrCurrency,
  review: p.review,
  shortfallAmount: p.shortfallAmount,
  reviewedAt: p.reviewedAt,
  stopReason: p.stopReason,
  error: p.error,
  releaseReason: p.releaseReason,
  createdAt: p.createdAt,
  settlementMode: p.settlementMode,
  limitAmount: p.limitAmount,
  shortfallReason: p.shortfallReason,
  ...(rest
    ? {
        rest: {
          amount: rest.amount,
          status: rest.status,
          failureCode: rest.failureCode,
          refundedAmount: rest.refundedAmount,
          canceledAt: rest.canceledAt,
          disputed: rest.disputedAt !== null,
          hasIntent: rest.paymentIntentId !== null,
        },
      }
    : {}),
  ...(p.holdDisputedAt ? { holdDisputed: true } : {}),
  ...(p.stripeCustomerId
    ? { card: { deadline: p.restDeadline, deletedAt: p.cardDeletedAt } }
    : {}),
  ...(refunds && rest !== undefined
    ? { refundable: refundableOf(p, rest, refunds) }
    : {}),
  refunds: refunds?.map((r) => ({
    id: r.id,
    charge: r.charge,
    amount: r.amount,
    status: r.status,
    reason: r.reason,
    actor: r.actor,
    createdAt: r.createdAt,
  })),
});

function asAdmin(
  form: FormData,
  fn: (actor: string) => Promise<PaymentActionState>,
): Promise<PaymentActionState> {
  return gate(form, fn, {
    shown: (e) => e instanceof PaymentError,
    fallback: "Something went wrong. Look the payment up before trying again.",
    what: "payment",
  });
}

const UUID = /^[0-9a-f-]{36}$/i;
const minor = (form: FormData) => {
  const v = field(form, "amount").trim();
  return /^\d{1,9}$/.test(v) ? Number(v) : NaN;
};

/** Payments waiting for a person, oldest first. */
export async function reviewListAction(
  _prev: PaymentActionState,
  form: FormData,
): Promise<PaymentActionState> {
  return asAdmin(form, async () => {
    const payments = (await paymentDeps("admin").payments.listReview(50)).map(
      (p) => summary(p),
    );
    return {
      ok: true,
      message: payments.length
        ? `${payments.length} payment(s) to review.`
        : "Nothing to review.",
      payments,
    };
  });
}

/**
 * The holds a start left behind (lib/payments/left-behind.ts): a report. It reads and
 * changes nothing; the payment sweep releases them, or an admin does by hand.
 */
export async function leftBehindAction(
  _prev: PaymentActionState,
  form: FormData,
): Promise<PaymentActionState> {
  return asAdmin(form, async () => {
    const leftBehind = await listLeftBehind(paymentDeps("admin"));
    return {
      ok: true,
      message: leftBehind.length
        ? `${leftBehind.length} payment(s) left behind by a start that ended.`
        : "No payment is left behind by a start that ended.",
      leftBehind,
    };
  });
}

/** One payment, by its ID or its charge (START_SESSION command) ID, with refunds. */
export async function lookupPaymentAction(
  _prev: PaymentActionState,
  form: FormData,
): Promise<PaymentActionState> {
  return asAdmin(form, async () => {
    const id = field(form, "paymentId").trim().toLowerCase();
    if (!UUID.test(id))
      return { ok: false, message: "Enter a payment or charge ID." };
    const d = paymentDeps("admin");
    const p = (await d.payments.get(id)) ?? (await d.payments.getByCommand(id));
    if (!p) return { ok: false, message: "No such payment." };
    return {
      ok: true,
      message: "Payment found.",
      payments: [await detail(p, d)],
    };
  });
}

/** One payment with its refunds, its second charge and its charge's command. */
async function detail(
  p: Payment,
  d: ReturnType<typeof paymentDeps>,
): Promise<PaymentSummary> {
  return {
    ...summary(
      p,
      await d.payments.listRefunds(p.id),
      p.settlementMode === "charge_rest"
        ? await d.payments.getRest(p.id)
        : null,
    ),
    command: await chargeOutcome(p.commandId),
  };
}

/** Payments shown for one driver. */
const DRIVER_LIMIT = 50;

/** One driver's payments, newest first, by the exact driver reference. */
export async function driverPaymentsAction(
  _prev: PaymentActionState,
  form: FormData,
): Promise<PaymentActionState> {
  return asAdmin(form, async () => {
    const ref = field(form, "driverRef").trim();
    if (!isDriverReference(ref))
      return { ok: false, message: "Enter a driver reference." };
    const payments = (
      await paymentDeps("admin").payments.listByDriver(ref, DRIVER_LIMIT)
    ).map((p) => summary(p));
    return {
      ok: true,
      message: payments.length
        ? `${payments.length} payment(s)${payments.length === DRIVER_LIMIT ? `, the newest ${DRIVER_LIMIT}` : ""}.`
        : "No payments for this driver.",
      payments,
    };
  });
}

/** Payments read for "Borne by you". */
const BORNE_LIMIT = 500;
const BORNE_DAYS = [30, 90, 365];

/**
 * Guest payments with a part of the bill that nobody was charged, newest first, made in
 * the last 30, 90 or 365 days, with the totals by currency and reason.
 */
export async function borneAction(
  _prev: PaymentActionState,
  form: FormData,
): Promise<PaymentActionState> {
  return asAdmin(form, async () => {
    const days = Number(field(form, "days") || 30);
    if (!BORNE_DAYS.includes(days))
      return { ok: false, message: "Choose 30, 90 or 365 days." };
    const found = await paymentDeps("admin").payments.listGuest({
      since: new Date(Date.now() - days * 86_400_000).toISOString(),
      borne: true,
      limit: BORNE_LIMIT,
    });
    return {
      ok: true,
      message: found.length
        ? `${found.length} payment(s) of the last ${days} days${found.length === BORNE_LIMIT ? `, the newest ${BORNE_LIMIT}: the totals are theirs alone` : ""}.`
        : `Nothing borne in the last ${days} days.`,
      payments: found.map((p) => summary(p)),
      borne: borneTotals(found),
    };
  });
}

/** The one status of a request's refunds: the one that most needs a person. */
const worst = (refunds: Refund[]): Refund["status"] =>
  (["failed", "requires_action", "pending", "succeeded"] as const).find((s) =>
    refunds.some((r) => r.status === s),
  ) ?? "pending";

/**
 * Refunds part or all ("full": everything left) of a captured payment, with a reason.
 * Capped at what was charged, and idempotent by the form's request ID (settle.ts). A
 * payment with a second charge is refunded from that charge first, then from the
 * captured hold, and a charge under an open dispute is left out (refundCharges).
 */
export async function refundAction(
  _prev: PaymentActionState,
  form: FormData,
): Promise<PaymentActionState> {
  return asAdmin(form, async (actor) => {
    const d = paymentDeps(actor);
    const paymentId = field(form, "paymentId").trim().toLowerCase();
    const requestId = field(form, "requestId");
    let amount = minor(form);
    if (field(form, "full") === "on") {
      if (!UUID.test(paymentId))
        return { ok: false, message: "Enter a payment ID." };
      const p = await d.payments.get(paymentId);
      if (!p) return { ok: false, message: "No such payment." };
      const refunds = await d.payments.listRefunds(p.id);
      // A retry of this form: send the refunds it reserved again, with the same
      // amount and keys. Recomputing would count them against themselves and leave 0.
      const sent = refunds.filter((r) => r.requestId === requestId);
      const left = refundableOf(
        p,
        p.settlementMode === "charge_rest"
          ? await d.payments.getRest(p.id)
          : null,
        refunds,
      );
      amount = sent.length
        ? sent.reduce((sum, r) => sum + r.amount, 0)
        : left.total;
      if (amount <= 0)
        return {
          ok: false,
          message: left.disputed.length
            ? "Nothing can be refunded from here now: what is left is on a charge under dispute, and its money is with the bank."
            : "Nothing is left to refund on this payment.",
          code: "above_captured",
          nextStep: "Look the payment up to see its refunds.",
        };
    }
    const { refunds } = await refundCharges(
      {
        paymentId,
        amount,
        requestId,
        reason: field(form, "reason"),
      },
      d,
    );
    const p = (await d.payments.get(refunds[0].paymentId))!;
    const status = worst(refunds);
    const total = refunds.reduce((sum, r) => sum + r.amount, 0);
    const money = (n: number) => formatMinorAmount(n, p.currency);
    // Two refunds for one amount: say what came from which charge.
    const split =
      refunds.length > 1
        ? ` ${refunds
            .map(
              (r) =>
                `${money(r.amount)} from the ${r.charge === "rest" ? "second charge" : "captured hold"}`,
            )
            .join(", ")}.`
        : refunds[0].charge === "rest"
          ? " It came from the second charge."
          : "";
    return {
      ok: status === "succeeded",
      message:
        status === "succeeded"
          ? `Refunded ${money(total)} (${total} minor units).${split}`
          : status === "failed"
            ? `The refund failed.${refunds.length > 1 ? split : ""}`
            : status === "requires_action"
              ? "The refund waits on the bank or the Stripe Dashboard; its webhook settles it."
              : "The refund is pending; its webhook settles it.",
      ...(status === "failed" && {
        code: "refund_failed",
        nextStep:
          refunds.length > 1
            ? "Not all of it was refunded. Look the payment up to see each refund, and check it in the Stripe Dashboard before trying again."
            : "Nothing was refunded. Check the payment in the Stripe Dashboard before trying again.",
      }),
      ...(status === "requires_action" && {
        code: "refund_requires_action",
        nextStep:
          "Open the refund in the Stripe Dashboard; the webhook updates it here.",
      }),
      ...(status === "pending" && {
        code: "refund_pending",
        nextStep:
          "Wait for the webhook, then look the payment up. Sending the same form again never refunds twice.",
      }),
      payments: [await detail(p, d)],
    };
  });
}

const detailText = (details: Record<string, unknown> | undefined) =>
  Object.entries(details ?? {})
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(
      ([k, v]) =>
        `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`,
    )
    .join(", ");

/** A payment, its refunds and its audit log: every change, who made it and why. */
export async function paymentAuditAction(
  _prev: PaymentActionState,
  form: FormData,
): Promise<PaymentActionState> {
  return asAdmin(form, async () => {
    const id = field(form, "paymentId").trim().toLowerCase();
    if (!UUID.test(id))
      return { ok: false, message: "Enter a payment or charge ID." };
    const d = paymentDeps("admin");
    const p = (await d.payments.get(id)) ?? (await d.payments.getByCommand(id));
    if (!p) return { ok: false, message: "No such payment." };
    const audit = (await d.peers.listAudit(p.id, 100)).map((e) => ({
      at: e.at,
      actor: e.actor,
      action: e.action,
      details: detailText(e.details),
    }));
    return {
      ok: true,
      message: audit.length
        ? `${audit.length} audit log entr${audit.length === 1 ? "y" : "ies"}, newest first.`
        : "No audit log entries for this payment.",
      payments: [await detail(p, d)],
      audit,
    };
  });
}

/** Decides a held payment under review: capture (up to the hold), release, or done. */
export async function decideAction(
  _prev: PaymentActionState,
  form: FormData,
): Promise<PaymentActionState> {
  return asAdmin(form, async (actor) => {
    const d = paymentDeps(actor);
    const id = field(form, "paymentId").trim().toLowerCase();
    const intent = field(form, "intent");
    let p: Payment;
    if (intent === "capture")
      p = await captureForReview({ paymentId: id, amount: minor(form) }, d);
    else if (intent === "release") p = await releaseForReview(id, d);
    else if (intent === "reviewed") p = await markReviewed(id, d);
    else return { ok: false, message: "Unknown action." };
    return {
      ok: true,
      message:
        intent === "capture"
          ? `Captured ${formatMinorAmount(p.capturedAmount, p.currency)} (${p.capturedAmount} minor units).`
          : intent === "release"
            ? "Hold released."
            : "Marked as reviewed.",
      payments: [{ ...summary(p), command: await chargeOutcome(p.commandId) }],
    };
  });
}
