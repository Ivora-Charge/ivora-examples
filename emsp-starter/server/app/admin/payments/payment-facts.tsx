import { isGuestRef } from "@/lib/guests/ref";
import { formatMinorAmount } from "@/lib/locations/pricing";
import { MODE_NAMES, SHORTFALL_TEXT } from "../settings/names";
import { utc } from "../ui/kit";
import { CommandFacts } from "./command-outcome";
import type { PaymentSummary } from "./actions";

export const REVIEW_TEXT: Record<string, string> = {
  cdr_above_hold: "CDR above the hold: the hold was captured, the rest was not",
  hold_expired: "The hold expired before the CDR: nothing was charged",
  currency_mismatch:
    "CDR in another currency than the hold: nothing charged yet",
  vat_unknown:
    "The CDR gave no amount incl. VAT: the amount excl. VAT was captured",
  increment_declined:
    "A raise of the hold was refused; the session was stopped",
  credit_cdr: "The CPO sent a credit CDR: refund the driver if owed",
  hold_unknown: "Stripe never answered the hold; the webhook cancels any hold",
  dispute: "The driver disputed the charge with their bank",
  refund_outside: "Money moved outside this server (the Stripe Dashboard)",
  second_cdr:
    "Another CDR came for this charge: compare it with the one settled (see the audit log)",
  capture_refused:
    "Stripe refused the capture: nothing was charged yet; capture an amount or release the hold",
  sweep_released:
    "The payment sweep took a hold its start left behind: nothing was charged",
  sweep_hold_unknown:
    "The payment sweep ended a payment whose hold was never recorded; the webhook cancels any hold",
  rest_not_charged:
    "The second charge was not paid: you bear the amount above the hold",
  rest_late_success:
    "Stripe reported the second charge as paid after it had been ended as not paid: the money was received. Nothing was charged twice; refund it if it is not owed",
};

/** Why a second charge was not paid, from its stored code. */
const REST_FAILURE: Record<string, string> = {
  authentication_required: "the bank wanted the customer",
  rest_too_late: "not made by its deadline",
  no_card: "no saved card was left to charge",
  dispute: "skipped: the payment was disputed",
  amount_too_small: "under Stripe's minimum",
  canceled: "cancelled before it was paid",
};

/** The second charge in a line: its amount and what became of it. */
function restLine(p: PaymentSummary): string | null {
  const r = p.rest;
  if (!r) return null;
  const amount = formatMinorAmount(r.amount, p.currency);
  if (r.status === "succeeded")
    return `${amount}, paid${r.disputed ? " (disputed)" : ""}`;
  if (r.status === "pending")
    return `${amount}, waiting for Stripe's answer${r.failureCode ? ` (${r.failureCode})` : ""}`;
  const why =
    REST_FAILURE[r.failureCode ?? ""] ??
    `declined by the bank (${r.failureCode ?? "no code"})`;
  const cancel = !r.hasIntent
    ? ""
    : r.canceledAt
      ? "; its PaymentIntent is cancelled"
      : "; the cancel of its PaymentIntent is not confirmed yet";
  return `${amount}, not paid: ${why}${cancel}`;
}

/** The saved card of Charge the rest: kept until when, or deleted when. */
function cardLine(p: PaymentSummary): string | null {
  if (!p.card) return null;
  if (p.card.deletedAt)
    return `Deleted on Stripe, with its Customer, ${utc(p.card.deletedAt)}`;
  return p.card.deadline
    ? `Saved on Stripe until this charge is settled, at most until ${utc(p.card.deadline)}`
    : "Saved on Stripe; it is deleted by the payment sweep";
}

/**
 * What can be refunded now, per charge, and why a charge is left out (Amendment 1,
 * section 6): a charge under an open dispute cannot be refunded from here.
 */
export function refundableText(p: PaymentSummary): string | null {
  const left = p.refundable;
  if (!left) return null;
  const money = (n: number) => formatMinorAmount(n, p.currency);
  const disputed = left.disputed
    .map((c) => (c === "rest" ? "second charge" : "captured hold"))
    .join(" and the ");
  const why = disputed
    ? ` The ${disputed} is under an open dispute: its money is with the bank, so it cannot be refunded from here.`
    : "";
  if (!p.rest || p.rest.status !== "succeeded")
    return `${money(left.total)} can be refunded.${why}`;
  return `${money(left.total)} can be refunded: ${money(left.rest)} from the second charge, which is refunded first, then ${money(left.hold)} from the captured hold.${why}`;
}

/** Why the payment sweep took a hold (the payment's release reason). */
export const RELEASE_TEXT: Record<string, string> = {
  start_ended_no_session:
    "The start ended and no session, CDR or release followed within 30 minutes: the sweep released the hold",
  hold_not_recorded:
    "The start ended before its hold was recorded: the sweep ends the payment and cancels any hold it knows of",
};

/** The parts of a shortfall, where it has two: on their own lines. */
function splitShortfall(p: PaymentSummary): [string, string | null][] {
  if (
    !p.rest ||
    p.rest.status === "succeeded" ||
    p.cdrAmount === null ||
    !p.limitAmount ||
    !p.shortfallAmount
  )
    return [];
  const over = Math.max(0, p.cdrAmount - p.limitAmount);
  if (!over) return [];
  return [
    ["Above the session limit", formatMinorAmount(over, p.currency)],
    [
      "Second charge not paid",
      formatMinorAmount(p.shortfallAmount - over, p.currency),
    ],
  ];
}

export function PaymentFacts({ p }: { p: PaymentSummary }) {
  const rows: [string, string | number | null][] = [
    ["Payment", p.id],
    ["Charge", p.commandId],
    [isGuestRef(p.driverRef) ? "Guest" : "Driver", p.driverRef],
    ["Status", p.status],
    ["Hold", formatMinorAmount(p.holdAmount, p.currency)],
    ["Authorised", formatMinorAmount(p.authorizedAmount, p.currency)],
    ["Captured", formatMinorAmount(p.capturedAmount, p.currency)],
    ["Refunded", formatMinorAmount(p.refundedAmount, p.currency)],
    ["Second charge", restLine(p)],
    [
      "Second charge refunded",
      p.rest?.refundedAmount
        ? formatMinorAmount(p.rest.refundedAmount, p.currency)
        : null,
    ],
    [
      "Charged in all",
      p.rest?.status === "succeeded"
        ? formatMinorAmount(p.capturedAmount + p.rest.amount, p.currency)
        : null,
    ],
    [
      "Dispute",
      p.holdDisputed ? "The captured hold is under an open dispute" : null,
    ],
    [
      "CDR total",
      p.cdrAmount === null
        ? null
        : formatMinorAmount(p.cdrAmount, p.cdrCurrency ?? p.currency),
    ],
    [
      "Not charged",
      p.shortfallAmount
        ? formatMinorAmount(
            p.shortfallAmount,
            p.shortfallReason === "hold_expired"
              ? (p.cdrCurrency ?? p.currency)
              : p.currency,
          )
        : null,
    ],
    [
      "Borne by you",
      p.shortfallReason ? SHORTFALL_TEXT[p.shortfallReason] : null,
    ],
    // The two parts of a shortfall that is both (Amendment 1, "When two apply"): what
    // is above the session limit, and what the card did not pay.
    ...splitShortfall(p),
    ["Saved card", cardLine(p)],
    ["Mode", p.settlementMode ? MODE_NAMES[p.settlementMode] : null],
    [
      "Session limit",
      p.limitAmount ? formatMinorAmount(p.limitAmount, p.currency) : null,
    ],
    ["Review", p.review ? (REVIEW_TEXT[p.review] ?? p.review) : null],
    ["Reviewed", p.reviewedAt ? utc(p.reviewedAt) : null],
    [
      "Sweep",
      p.releaseReason
        ? (RELEASE_TEXT[p.releaseReason] ?? p.releaseReason)
        : null,
    ],
    ["Stopped", p.stopReason],
    ["Note", p.error || null],
    ["Created", utc(p.createdAt)],
  ];
  return (
    <div className="stack tight">
      <dl className="facts small">
        {rows
          .filter(([, v]) => v !== null && v !== "")
          .map(([k, v]) => (
            <div key={k} style={{ display: "contents" }}>
              <dt>{k}</dt>
              <dd>
                {k === "Payment" ||
                k === "Charge" ||
                k === "Driver" ||
                k === "Guest" ? (
                  <code>{v}</code>
                ) : (
                  v
                )}
              </dd>
            </div>
          ))}
      </dl>
      {p.command && (
        <>
          <h4>Charge command</h4>
          <CommandFacts c={p.command} />
        </>
      )}
      {refundableText(p) && <p className="small">{refundableText(p)}</p>}
      {p.refunds?.map((r) => (
        <p key={r.id} className="small muted">
          Refund {formatMinorAmount(r.amount, p.currency)}
          {r.charge === "rest" ? " from the second charge" : ""}: {r.status}
          {r.reason ? ` (${r.reason})` : ""}, by {r.actor} at {utc(r.createdAt)}
        </p>
      ))}
    </div>
  );
}
