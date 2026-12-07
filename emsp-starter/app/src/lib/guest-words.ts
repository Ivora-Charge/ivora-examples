import { i18n, t } from "../i18n";
import {
  receiptMoney,
  type EndKind,
  type GuestQuote,
  type GuestReceipt,
  type GuestSession,
  type Refusal,
  type Stage,
} from "./guest";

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
  agreement: () => t("guest.refuse.agreement"),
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

/**
 * The rows under the hold on the confirm screen, by mode (design, Amendment 1, section
 * 4). In Charge the rest they are the server's own lines: the bill, the later charge,
 * the stop and the saved card. In the other modes they are the app's words, with the
 * server's card line when it sends one. `id` names each row for the tests.
 */
export function termRows(
  q: Pick<
    GuestQuote,
    "mode" | "holdAmount" | "limitAmount" | "currency" | "wording"
  >,
): { id: "ceiling" | "bill" | "later" | "stop" | "card"; text: string }[] {
  const said = (v: string | null | undefined) => v?.trim() || null;
  const rows: ReturnType<typeof termRows> = [];
  if (q.mode === "charge_rest") {
    const bill = said(q.wording.bill);
    const later = said(q.wording.later);
    const card = said(q.wording.card);
    if (bill) rows.push({ id: "bill", text: bill });
    if (later) rows.push({ id: "later", text: later });
    rows.push({ id: "stop", text: said(q.wording.stop) ?? stopLine(q) });
    // Never "not saved" here: in this mode the card is saved until the charge settles.
    if (card) rows.push({ id: "card", text: card });
    return rows;
  }
  rows.push({
    id: "ceiling",
    text: t("guest.ceiling", {
      amount: i18n.minor(q.holdAmount, q.currency),
    }),
  });
  rows.push({ id: "stop", text: stopLine(q) });
  rows.push({
    id: "card",
    text: said(q.wording.card) ?? t("guest.cardNotSaved"),
  });
  return rows;
}

/**
 * The line under the live figures while a guest's session runs: the hold and what it
 * means. In Charge the rest, once the cost so far is above the hold, it says that the
 * rest is charged at the end, and the limit. Amounts are the payment's own.
 */
export function holdNote(
  pay: Pick<
    NonNullable<GuestSession["payment"]>,
    | "settlementMode"
    | "limitAmount"
    | "authorizedAmount"
    | "holdAmount"
    | "currency"
    | "charges"
  >,
  cost: GuestSession["cost"],
): { above: boolean; text: string } {
  const money = (minor: number) => i18n.minor(minor, pay.currency);
  const held = pay.charges?.hold.held || pay.authorizedAmount || pay.holdAmount;
  if (pay.settlementMode !== "charge_rest" || !pay.limitAmount)
    return {
      above: false,
      text: t("guest.holdLine", { amount: money(held) }),
    };
  const above = !!cost && cost.amount > held;
  return {
    above,
    text: t(above ? "guest.restLine" : "guest.limitLine", {
      amount: money(held),
      limit: money(pay.limitAmount),
    }),
  };
}

/**
 * The notes of a guest's receipt about its second charge and its shortfall. `two`:
 * both charges went through. `pending`: the second is on its way. `shortfall`: part of
 * the bill was charged to nobody, in the server's words where it sent them (the rest
 * refused, too late, above the limit, covered by the network), else the app's.
 */
export function receiptNotes(
  r: Pick<
    GuestReceipt,
    | "currency"
    | "charged"
    | "refunded"
    | "shortfall"
    | "charges"
    | "totalCharged"
    | "totalRefunded"
    | "shortfallText"
  >,
): { two: string | null; pending: string | null; shortfall: string | null } {
  const m = receiptMoney(r);
  const money = (minor: number) => i18n.minor(minor, r.currency);
  return {
    two:
      m.rest?.status === "succeeded"
        ? t("guest.receipt.twoCharges", {
            hold: money(m.fromHold),
            rest: money(m.rest.charged),
          })
        : null,
    pending:
      m.rest?.status === "pending" ? t("guest.receipt.restPending") : null,
    shortfall:
      m.shortfallText ??
      (r.shortfall
        ? t("guest.receipt.above", { amount: money(m.total) })
        : m.rest?.status === "failed"
          ? t("guest.receipt.restFailed")
          : null),
  };
}
