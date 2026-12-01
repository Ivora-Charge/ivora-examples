import type { Card, CardCheckoutResult } from "./charging";

/**
 * What a signed-in driver's cards allow before a start:
 * - `ready`: a card pays for charging, so the charge can start;
 * - `add`: no card is saved: add one right there (Stripe's page on the web, the
 *   PaymentSheet on phones);
 * - `choose`: cards are saved but none pays: choose one in Wallet.
 */
export type CardStep = "ready" | "add" | "choose";

export function cardStep(cards: Pick<Card, "isDefault">[]): CardStep {
  if (cards.some((c) => c.isDefault)) return "ready";
  return cards.length === 0 ? "add" : "choose";
}

/** The query Stripe's page comes back with, on the web. */
export const RETURN_PARAMS = ["card", "checkout"] as const;

/**
 * Where Stripe's page should send the driver back to: this page, without what an
 * earlier return added to it. On the web only; the server accepts the Wallet and a
 * charger's confirm screen.
 */
export function returnPath(location: { pathname: string; search: string }) {
  const query = new URLSearchParams(location.search);
  for (const k of RETURN_PARAMS) query.delete(k);
  const rest = query.toString();
  return rest ? `${location.pathname}?${rest}` : location.pathname;
}

/**
 * The cards as read, with what a return from Stripe's page saved: its card listed and
 * the card that pays as the server said then. A list read before the return (a slow
 * first load) would otherwise show no card.
 */
export function withReturnedCard<C extends Card>(
  cards: C[],
  result: CardCheckoutResult | null,
): (C | Card)[] {
  if (!result?.card) return cards;
  const list: (C | Card)[] = cards.some((c) => c.id === result.card!.id)
    ? cards
    : [...cards, result.card];
  return list.map((c) => ({
    ...c,
    isDefault: c.id === result.defaultPaymentMethodId,
  }));
}
