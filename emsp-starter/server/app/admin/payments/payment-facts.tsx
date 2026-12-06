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
};

/** Why the payment sweep took a hold (the payment's release reason). */
export const RELEASE_TEXT: Record<string, string> = {
  start_ended_no_session:
    "The start ended and no session, CDR or release followed within 30 minutes: the sweep released the hold",
  hold_not_recorded:
    "The start ended before its hold was recorded: the sweep ends the payment and cancels any hold it knows of",
};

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
      {p.refunds?.map((r) => (
        <p key={r.id} className="small muted">
          Refund {formatMinorAmount(r.amount, p.currency)}: {r.status}
          {r.reason ? ` (${r.reason})` : ""}, by {r.actor} at {utc(r.createdAt)}
        </p>
      ))}
    </div>
  );
}
