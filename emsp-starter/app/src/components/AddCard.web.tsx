import { useState } from "react";
import { t } from "../i18n";
import { ApiError, startCardCheckout } from "../lib/api";
import { returnPath } from "../lib/card-step";
import { checkoutPage } from "../lib/checkout-page";
import { requestId } from "../lib/charging";
import type { AddCardProps } from "./AddCard";
import { Button } from "./Controls";

/** Stripe's page comes back to the screen it was opened from (see AddCard.tsx). */
export const addCardHere = true;

/**
 * "Add a card" on the web: Stripe's hosted page (Checkout, in setup mode) saves the
 * card on the network's own Stripe account, for this driver's Customer. The app goes
 * there and Stripe sends the driver back to this page, where `useCardReturn` takes
 * it from there. A redirect, not a form in this page: the card number never touches
 * this app, and its Content-Security-Policy admits no Stripe script or frame. In
 * demo mode there is nothing to save: the demo cards are already there.
 */
export function AddCard({
  token,
  variant = "secondary",
  onDone,
  onError,
}: AddCardProps) {
  const [busy, setBusy] = useState(false);
  const add = async () => {
    setBusy(true);
    try {
      const checkout = await startCardCheckout(token, {
        requestId: requestId(),
        returnTo: returnPath(window.location),
      });
      if (checkout.mode === "demo" || !checkout.url) {
        setBusy(false);
        return onDone("demo");
      }
      // Only Stripe's Checkout (or your own Checkout domain), as https, no credentials.
      const page = checkoutPage(checkout.url);
      if (!page) throw new Error("Not a Checkout page");
      // Busy until the page is gone.
      window.location.assign(page);
    } catch (e) {
      setBusy(false);
      onError(
        e instanceof ApiError && e.code === "unreachable"
          ? t("common.unreachable")
          : t("wallet.addFailed"),
      );
    }
  };
  return (
    <Button
      label={t("wallet.add")}
      icon="card"
      variant={variant}
      busy={busy}
      onPress={() => void add()}
      testID="add-card"
    />
  );
}
