import { i18n, t } from "../i18n";
import type { EndKind, GuestQuote, Refusal, Stage } from "./guest";

/** The app's own words for the server's guest codes: the server's text is English only. */
const REFUSAL: Record<Refusal, () => string> = {
  off: () => t("guest.refuse.off"),
  paused: () => t("guest.refuse.paused"),
  currency: () => t("guest.refuse.currency"),
  noPrice: () => t("guest.refuse.noPrice"),
  priceUnconfirmed: () => t("guest.refuse.priceUnconfirmed"),
  limit: () => t("guest.refuse.limit"),
  blocked: () => t("guest.refuse.blocked"),
  notSupported: () => t("guest.refuse.notSupported"),
  settings: () => t("guest.refuse.settings"),
  cardPage: () => t("guest.refuse.cardPage"),
  noStorage: () => t("guest.refuse.noStorage"),
  notFound: () => t("guest.refuse.notFound"),
  unreachable: () => t("common.unreachable"),
  failed: () => t("guest.refuse.failed"),
};
export const refusalText = (r: Refusal) => REFUSAL[r]();

/** Refusals that retrying will not change: the start button stays away. */
export const FINAL_REFUSALS: Refusal[] = [
  "off",
  "paused",
  "currency",
  "noPrice",
  "blocked",
  "notSupported",
  "notFound",
  "noStorage",
];

const PHASE: Record<Stage, () => string> = {
  card: () => t("guest.phase.card"),
  checking: () => t("guest.phase.checking"),
  starting: () => t("guest.phase.starting"),
  plugin: () => t("guest.phase.plugin"),
  charging: () => t("guest.phase.charging"),
  finished: () => t("guest.phase.finished"),
  ended: () => t("guest.phase.ended"),
};
export const phaseText = (s: Stage) => PHASE[s]();

const END: Record<EndKind, { title: () => string; body: () => string }> = {
  declined: {
    title: () => t("guest.end.declined"),
    body: () => t("guest.end.declinedBody"),
  },
  expired: {
    title: () => t("guest.end.expired"),
    body: () =>
      t("guest.end.expiredBody", { minutes: i18n.number(CARD_PAGE_MINUTES) }),
  },
  cancelled: {
    title: () => t("guest.end.cancelled"),
    body: () => t("guest.end.cancelledBody"),
  },
  late: {
    title: () => t("guest.end.late"),
    body: () => t("guest.end.lateBody"),
  },
  refused: {
    title: () => t("guest.end.refused"),
    body: () => t("guest.end.refusedBody"),
  },
  noAnswer: {
    title: () => t("guest.end.noAnswer"),
    body: () => t("guest.end.noAnswerBody"),
  },
};
export const endText = (k: EndKind) => ({
  title: END[k].title(),
  body: END[k].body(),
});

/** The card page's lifetime, as the server and the demo both keep it. */
export const CARD_PAGE_MINUTES = 10;

/** A currency's name in the driver's language, "Euro" for EUR; the code when unknown. */
export function currencyName(code: string): string {
  try {
    return (
      new Intl.DisplayNames([i18n.locale], { type: "currency" }).of(code) ??
      code
    );
  } catch {
    return code;
  }
}

/** The "Stop" line under the price, by the settlement mode saved when the quote was read. */
export function stopLine(
  q: Pick<GuestQuote, "mode" | "holdAmount" | "limitAmount" | "currency">,
) {
  if (q.mode === "stop_at_hold")
    return t("guest.stopHold", {
      amount: i18n.minor(q.holdAmount, q.currency),
    });
  if (q.mode === "charge_rest")
    return t("guest.stopLimit", {
      amount: i18n.minor(q.limitAmount, q.currency),
    });
  return t("guest.stopCover");
}
