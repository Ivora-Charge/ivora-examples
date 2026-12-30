import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import { confirmCardCheckout } from "./api";
import type { CardCheckoutResult } from "./charging";

/**
 * Coming back from Stripe's page (the web build): `card=added&checkout=<ID>` asks the
 * server whether the card is saved (it also makes it the default when none was, in
 * case Stripe's webhook is late), `card=cancelled` says the driver left. Either way
 * the query is taken off the address, so a reload does not ask again.
 *
 * - `checking`: asking the server;
 * - `saved`: the card is saved (`onSaved` has run);
 * - `pending`: Stripe has not confirmed it yet;
 * - `failed`: the page ran out, or the server could not say;
 * - `cancelled`: the driver came back without adding one.
 */
export type CardReturn =
  "" | "checking" | "saved" | "pending" | "failed" | "cancelled";

export function useCardReturn(
  token: string | null,
  onSaved: (result: CardCheckoutResult) => void,
): CardReturn {
  const { card, checkout } = useLocalSearchParams<{
    card?: string;
    checkout?: string;
  }>();
  const [state, setState] = useState<CardReturn>("");
  const saved = useRef(onSaved);
  saved.current = onSaved;
  // One answer per return: the page may render again before the query is gone.
  const asked = useRef<string | null>(null);

  useEffect(() => {
    if (!token || !card) return;
    const clear = () =>
      router.setParams({ card: undefined, checkout: undefined });
    if (card !== "added" || !checkout) {
      if (card === "cancelled") setState("cancelled");
      clear();
      return;
    }
    if (asked.current === checkout) return;
    asked.current = checkout;
    setState("checking");
    confirmCardCheckout(token, checkout).then(
      (result) => {
        if (result.state === "saved") {
          setState("saved");
          saved.current(result);
        } else setState(result.state === "open" ? "pending" : "failed");
        clear();
      },
      () => {
        setState("failed");
        clear();
      },
    );
  }, [token, card, checkout]);

  return state;
}

/** What a screen says of a return from Stripe's page; null when there was none. */
export function cardReturnNotice(state: CardReturn): {
  kind: "success" | "error" | "info";
  text: string;
} | null {
  switch (state) {
    case "checking":
      return { kind: "info", text: t("card.checking") };
    case "saved":
      return { kind: "success", text: t("wallet.added") };
    case "pending":
      return { kind: "info", text: t("card.pending") };
    case "failed":
      return { kind: "error", text: t("wallet.addFailed") };
    case "cancelled":
      return { kind: "info", text: t("card.cancelled") };
    default:
      return null;
  }
}
