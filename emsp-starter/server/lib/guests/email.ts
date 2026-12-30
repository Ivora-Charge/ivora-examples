import "server-only";
import { randomUUID } from "node:crypto";
import type { PaymentDeps } from "@/lib/payments/registry";
import type { Payment } from "@/lib/payments/store";
import { guestLinkEmail, guestReceiptEmail } from "@/lib/receipts/guest";
import type { Email } from "@/lib/receipts/mailer";
import { isDemo } from "@/lib/server/demo";
import { logText } from "@/lib/server/log-error";
import type { Cdr } from "@/lib/ocpi/session-objects";
import { holdPlaced, linkState } from "./charge-link";
import type { GuestStartDeps } from "./deps";
import { keyedHash } from "./secret";
import type { GuestCharge, GuestEmailKind, GuestEmailOutcome } from "./store";

/**
 * The emails a guest, a link holder or an admin can ask for, and their caps (README,
 * "Email" and "Limits"). Every one goes to the address saved on the charge, and only
 * once a hold exists, so nobody can use the form to send mail without a card that
 * authorised. Each is claimed in the database before it is sent
 * (emsp_guest_claim_email), so the caps hold across server instances; a claim whose
 * send fails stays counted.
 *
 * - **Link emails** (the guest's): 2 a charge, 3 an address a day, 50 an hour in all.
 * - **Receipt copies** (the guest's or a link holder's) and **support's** emails, each
 *   counted apart: 3 a charge a day, 3 an address a day, 50 an hour in all.
 *
 * The receipt sent when the payment settles is not asked for and is sent once
 * (lib/payments/settle.ts).
 */
export const EMAIL_CAPS: Record<
  GuestEmailKind,
  { perCharge: number; perAddress: number; total: number }
> = {
  link: { perCharge: 2, perAddress: 3, total: 50 },
  copy: { perCharge: 3, perAddress: 3, total: 50 },
  support: { perCharge: 3, perAddress: 3, total: 50 },
};

/** The stored form of an address in the email log (a day). */
export const addressHash = (email: string) =>
  keyedHash("guest email v1", email.trim().toLowerCase());

export type EmailOutcome =
  | "sent"
  /** No card hold was placed for this charge. */
  | "no_hold"
  | "no_email"
  /** The charge has no working link: off, expired, or no app address. */
  | "no_link"
  | "not_set_up"
  /** A cap is reached. */
  | "limit"
  | "failed";

export type EmailDeps = Pick<
  GuestStartDeps,
  "guests" | "payments" | "mailer" | "peers" | "actor" | "now"
>;

const nowOf = (deps: Pick<PaymentDeps, "now">) => deps.now?.() ?? new Date();

async function claimAndSend(
  charge: GuestCharge,
  p: Payment,
  kind: GuestEmailKind,
  what: "link" | "receipt",
  email: (to: string) => Email,
  deps: EmailDeps,
): Promise<EmailOutcome> {
  if (!deps.mailer) return "not_set_up";
  if (!charge.email) return "no_email";
  const claim: GuestEmailOutcome = await deps.guests.claimEmail({
    commandId: charge.commandId,
    kind,
    addressHash: addressHash(charge.email),
    now: nowOf(deps).toISOString(),
    ...EMAIL_CAPS[kind],
  });
  if (claim !== "ok") return "limit";
  try {
    await deps.mailer.send(email(charge.email));
  } catch (e) {
    console.error(`Guest email of payment ${p.id} failed: ${logText(e)}`);
    return "failed";
  }
  try {
    // Who asked and for what: never the address.
    await deps.peers.audit({
      actor: deps.actor ?? "system",
      action: "guest.email_sent",
      subjectId: p.id,
      details: { command_id: p.commandId, kind, what },
    });
  } catch (e) {
    console.error(`Audit of payment ${p.id} failed: ${logText(e)}`);
  }
  return "sent";
}

/** Emails the charge's link to its saved address. */
export async function sendLinkEmail(
  commandId: string,
  deps: EmailDeps,
  kind: "link" | "support" = "link",
): Promise<EmailOutcome> {
  const charge = await deps.guests.getChargeById(commandId);
  const p = await deps.payments.getByCommand(commandId);
  if (!charge || !holdPlaced(p)) return "no_hold";
  const link = linkState(charge, p, nowOf(deps));
  if (!link.url) return "no_link";
  return claimAndSend(
    charge,
    p,
    kind,
    "link",
    (to) =>
      guestLinkEmail(to, link.url!, {
        key: `guest-link:${charge.commandId}:${randomUUID()}`,
        demo: isDemo(),
      }),
    deps,
  );
}

/** Emails the receipt again, to the saved address only. */
export async function sendReceiptCopy(
  commandId: string,
  cdr: Cdr,
  deps: EmailDeps,
  kind: "copy" | "support" = "copy",
): Promise<EmailOutcome> {
  const charge = await deps.guests.getChargeById(commandId);
  const p = await deps.payments.getByCommand(commandId);
  if (!charge || !holdPlaced(p)) return "no_hold";
  // Both charges, where the payment has a second one (Charge the rest).
  const rest =
    p.settlementMode === "charge_rest"
      ? await deps.payments.getRest(p.id)
      : null;
  return claimAndSend(
    charge,
    p,
    kind,
    "receipt",
    (to) => {
      const email = guestReceiptEmail(to, p, cdr, {
        link: linkState(charge, p, nowOf(deps)).url,
        demo: isDemo(),
        rest,
      });
      // A copy on request: its own key, so the provider does not drop it as a repeat.
      return {
        ...email,
        idempotencyKey: `${email.idempotencyKey}:copy:${randomUUID()}`,
      };
    },
    deps,
  );
}

/**
 * The link email of an address typed before the card, once the hold exists and the
 * start has gone: only if the charge has had none. A failure is logged and nothing else:
 * the start is not touched.
 */
export async function sendFirstLinkEmail(
  commandId: string,
  deps: EmailDeps,
): Promise<void> {
  try {
    const charge = await deps.guests.getChargeById(commandId);
    if (!charge?.email || charge.emailSends > 0) return;
    await sendLinkEmail(commandId, deps);
  } catch (e) {
    console.error(`Guest link email of ${commandId} failed: ${logText(e)}`);
  }
}
