import { config } from "./config";

/**
 * The address of a Stripe Checkout page to leave for, or null unless it is https on
 * Stripe's Checkout host (or the deployer's own Checkout domain, set up in Stripe),
 * exactly that host (no other port, no look-alike), with no user name or password in
 * it. The parsed form is returned, so the browser goes exactly where the check looked.
 * Both web card pages use it: a guest's (`guest-card.web.ts`) and a signed-in
 * driver's "Add a card" (`AddCard.web.tsx`).
 */
export function checkoutPage(address: string): string | null {
  try {
    const url = new URL(address);
    if (url.protocol !== "https:") return null;
    if (url.username !== "" || url.password !== "") return null;
    const ours =
      url.host === "checkout.stripe.com" || url.host === config.checkoutDomain;
    return ours ? url.href : null;
  } catch {
    return null;
  }
}
