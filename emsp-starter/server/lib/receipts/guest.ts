import "server-only";
import { brand } from "@/brand";
import type { Cdr } from "@/lib/ocpi/session-objects";
import { formatMinor } from "@/lib/payments/money";
import {
  underReviewForDriver,
  type Payment,
  type RestCharge,
} from "@/lib/payments/store";
import type { Email } from "./mailer";
import { receiptEmail } from "./receipt";

/**
 * The words of a guest's emails (README, "Email"; Amendment 1, section 4). Fixed text:
 * nothing a driver typed is in any of them but the address they are sent to.
 */

/** Why a guest session was stopped by this server, in the guest's words. */
export function guestStopText(reason: string | null): string | null {
  if (reason === "hold_limit_reached")
    return "We asked the charger to stop as the cost neared the amount held on your card.";
  if (reason === "session_limit_reached")
    return "We asked the charger to stop at the limit of one session: its cost, or 24 hours.";
  return reason;
}

/**
 * The guest-facing words of a shortfall (Amendment 1, "The shortfall"): what the part
 * of the bill that was charged to nobody means for them. Null without one.
 */
export function guestShortfallText(p: Payment): string | null {
  if (!p.shortfallAmount) return null;
  // A bill that came after the hold had gone is in the bill's own currency.
  const currency =
    p.shortfallReason === "hold_expired"
      ? (p.cdrCurrency ?? p.currency)
      : p.currency;
  const rest = formatMinor(p.shortfallAmount, currency);
  const charged = formatMinor(p.capturedAmount, p.currency);
  switch (p.shortfallReason) {
    case "covered":
      return `This session cost more than your hold. You paid the ${charged} held. The network covers the rest, ${rest}.`;
    case "hold_expired":
      return "The operator's bill came after the hold on your card had ended. Nothing was charged to your card.";
    case "rest_refused":
    case "rest_needs_customer":
      return `The rest was not charged. Your bank did not approve the ${rest} above the hold. Nothing more will be taken from this card for this session.`;
    case "rest_too_late":
    case "rest_below_minimum":
    case "rest_skipped_dispute":
    case "above_limit":
      return `The rest, ${rest}, was not charged. Nothing more will be taken from your card for this session.`;
    default:
      return `The session cost more than the amount held on your card. Only ${charged} was charged; the rest is not charged automatically.${
        underReviewForDriver(p) ? " The network is checking this payment." : ""
      }`;
  }
}

const LINK_RULES =
  "Anyone with the link can see this charge, stop it and read its receipt. It can't start a charge or use your card.";

/** The receipt of a guest's charge, with its link where there is one. */
export function guestReceiptEmail(
  to: string,
  payment: Payment,
  cdr: Cdr,
  options: {
    link: string | null;
    demo?: boolean;
    /** The payment's second charge (Charge the rest), when it has one. */
    rest?: RestCharge | null;
  },
): Email {
  return receiptEmail(
    to,
    { ...payment, stopReason: guestStopText(payment.stopReason) },
    cdr,
    {
      demo: options.demo,
      shortfallNote: guestShortfallText(payment),
      restCharged:
        options.rest?.status === "succeeded" ? options.rest.amount : undefined,
      closing: options.link
        ? [`Open this charge: ${options.link}`, LINK_RULES]
        : [],
    },
  );
}

/** The "keep this link" email: the link, and what it may do. */
export function guestLinkEmail(
  to: string,
  link: string,
  options: { key: string; demo?: boolean },
): Email {
  const lines = [
    "Open this link to follow your charge, stop it and get the receipt:",
    link,
    LINK_RULES,
    "It stops working 30 days after the receipt.",
    "If you did not ask for this email, you can ignore it.",
  ];
  if (options.demo)
    lines.unshift(
      "Demo mode: this email was not sent and nothing was charged.",
    );
  const esc = (s: string) =>
    s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const html = `<!doctype html><html><body style="font-family:system-ui, sans-serif;color:${esc(brand.color.text)}">
<h1 style="font-size:20px">${esc(brand.name)}: your charge link</h1>
${lines
  .map((l) =>
    l === link
      ? `<p><a href="${esc(link)}">${esc(link)}</a></p>`
      : `<p>${esc(l)}</p>`,
  )
  .join("\n")}
</body></html>`;
  return {
    to,
    subject: `${brand.name}: your charge link`.slice(0, 200),
    text: [`${brand.name}: your charge link`, "", ...lines].join("\n"),
    html,
    idempotencyKey: options.key,
  };
}
