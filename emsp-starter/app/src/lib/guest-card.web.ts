import { checkoutPage } from "./checkout-page";
import type { CardOutcome } from "./guest-card";
import type { CardStepOpen } from "./guest";

export type { CardOutcome };

/**
 * Opens the card step on the web: Stripe's hosted page (Checkout), a redirect, so the
 * card number never touches this app and its Content-Security-Policy admits no Stripe
 * script or frame. Stripe sends the guest back to `/c/<charge>?card=return` (or
 * `?card=back`), where the charge page asks the server what came of it. Phones use
 * the PaymentSheet instead (`guest-card.ts`).
 */
export async function openCardStep(
  step: CardStepOpen,
  _hold: { amount: number; currency: string },
  _chargeId: string,
): Promise<CardOutcome> {
  if (step.kind === "demo") return "demo";
  const page = step.kind === "checkout" ? checkoutPage(step.url) : null;
  if (!page) return "failed";
  window.location.assign(page);
  return "left";
}
