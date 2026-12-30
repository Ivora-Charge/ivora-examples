import {
  initPaymentSheet,
  initStripe,
  presentPaymentSheet,
} from "@stripe/stripe-react-native";
import * as Linking from "expo-linking";
import { i18n, t } from "../i18n";
import { brand } from "../theme";
import type { CardStepOpen } from "./guest";

/**
 * What came of opening the card step: `paid` (the sheet confirmed the hold; ask the
 * server to confirm), `closed` (the guest closed the sheet: the card step stays open),
 * `failed` (it could not be shown), `left` (the page went to Stripe's; web only) or
 * `demo` (the labelled demo card step is on screen).
 */
export type CardOutcome = "paid" | "closed" | "failed" | "left" | "demo";

/**
 * Opens the card step on a phone: Stripe's PaymentSheet in payment mode, confirming the
 * PaymentIntent the server made (manual capture, so it holds and takes nothing). The
 * card number never touches this app's code, and nothing is saved. The web build goes
 * to Stripe's hosted page instead (`guest-card.web.ts`).
 */
export async function openCardStep(
  step: CardStepOpen,
  hold: { amount: number; currency: string },
  chargeId: string,
): Promise<CardOutcome> {
  if (step.kind === "demo") return "demo";
  if (step.kind !== "sheet" || !step.publishableKey) return "failed";
  try {
    await initStripe({ publishableKey: step.publishableKey });
    const init = await initPaymentSheet({
      merchantDisplayName: brand.name,
      paymentIntentClientSecret: step.clientSecret,
      returnURL: Linking.createURL(`c/${chargeId}`),
      primaryButtonLabel: t("guest.holdButton", {
        amount: i18n.minor(hold.amount, hold.currency),
      }),
    });
    if (init.error) return "failed";
    const shown = await presentPaymentSheet();
    if (!shown.error) return "paid";
    return shown.error.code === "Canceled" ? "closed" : "failed";
  } catch {
    return "failed";
  }
}
