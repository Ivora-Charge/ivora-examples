import { config } from "./config";
import type { CardOutcome } from "./guest-card";
import type { CardStepOpen } from "./guest";

export type { CardOutcome };

/**
 * The address to leave for, or null unless it is https on Stripe's Checkout host (or the
 * deployer's own Checkout domain, set up in Stripe). The parsed form is returned, so the
 * browser goes exactly where the check looked.
 */
function checkoutPage(address: string): string | null {
  try {
    const url = new URL(address);
    const ours =
      url.host === "checkout.stripe.com" || url.host === config.checkoutDomain;
    return url.protocol === "https:" && ours ? url.href : null;
  } catch {
    return null;
  }
}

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
