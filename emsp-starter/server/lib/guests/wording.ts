import "server-only";
import { formatMinorAmount } from "@/lib/locations/pricing";
import { REST_CHARGE_BUILT } from "./settings";
import type { SettlementMode } from "./store";

/**
 * Stop at the hold where the operator reports no running cost (Amendment 1, section 8,
 * decision A7). The owner accepted the recommendation, (i): such a session is asked to
 * stop at 90% of the hold by this server's own estimate (its energy and time at the
 * price the guest was shown), and no card is ever blocked for a bill above the hold of a
 * session that reported no cost. The alternative, (ii), refuses guest starts at
 * operators none of whose sessions reported a cost in 30 days; it is kept here only so
 * the Settings screen can say what it would mean, and is not built into the start.
 */
export type A7Rule = "estimate" | "refuse";
export const A7_RULE: A7Rule = "estimate";

/** Where the stop near the hold is asked: 90% of the hold (decision 6). */
export const STOP_AT_PERCENT = 90;

/**
 * The "Stop" line on the screen before the card (README "Wording before the card",
 * Amendment 1 section 4), by mode. Under A7 (i) it says that where the operator reports
 * no live cost the stop is asked on the estimate (N6: its words follow the A7 choice).
 */
export function stopWording(
  mode: SettlementMode,
  holdAmount: number,
  limitAmount: number,
  currency: string,
  rule: A7Rule = A7_RULE,
): string {
  const hold = formatMinorAmount(holdAmount, currency);
  if (mode === "stop_at_hold")
    return rule === "estimate"
      ? `We ask the charger to stop as the cost nears ${hold}: by the operator's live cost where it reports one, otherwise by our estimate at the listed price.`
      : `We ask the charger to stop as the cost nears ${hold}, where the operator reports it live.`;
  if (mode === "charge_rest")
    return `We ask the charger to stop before the cost reaches ${formatMinorAmount(limitAmount, currency)}.`;
  return "The network may stop a session that runs unusually long.";
}

/** The "Ceiling" line: what the guest pays at most (Stop at the hold, Cover the rest). */
export function ceilingWording(holdAmount: number, currency: string): string {
  return `You pay the operator's bill for this session, never more than ${formatMinorAmount(holdAmount, currency)}. The rest is released.`;
}

/** The "Card" line of the two modes that save no card. */
export const CARD_NOT_SAVED = "Your card is not saved.";

/**
 * The rows of Charge the rest before the card (Amendment 1, section 4), in place of the
 * Ceiling and Card rows: the bill, the later charge and the saved card. The agreement
 * itself is in lib/guests/agreement.ts.
 */
export function restWording(
  holdAmount: number,
  limitAmount: number,
  currency: string,
): { bill: string; later: string; card: string } {
  const hold = formatMinorAmount(holdAmount, currency);
  const limit = formatMinorAmount(limitAmount, currency);
  return {
    bill: `You pay the operator's bill for this session. Up to ${hold} it comes from the hold, and the rest of the hold is released.`,
    later: `If the bill is higher, we charge the amount above ${hold} to the same card when the bill arrives, usually within minutes. In total you pay never more than ${limit} for this session.`,
    card: "Stripe saves your card for this network until this charge is settled, at most 7 days from now. Then it is deleted. It is used for nothing else.",
  };
}

/** What a mode means for the Settings screen, and whether it can be saved now. */
export type ModeOption = {
  mode: SettlementMode;
  available: boolean;
  /** Why it is not available, or what to know when it is. */
  note: string;
};

/**
 * The settlement modes as the Settings screen offers them (Amendment 1 section 9, N4).
 *
 * - **Stop at the hold**: under A7 (i) it can be saved from a new deployment's first
 *   charge, before any session has reported a cost, and the screen says that sessions
 *   without a reported cost are stopped on the estimate. Under (ii) it is not offered
 *   while no session of the last 30 days reported its cost, and the screen says why.
 * - **Charge the rest**: available now that its second charge is built
 *   (REST_CHARGE_BUILT); it says what a deployment must set for it.
 * - **Cover the rest**: always.
 *
 * `operatorsReporting`: how many operators had a session that reported its cost before
 * its bill in the last 30 days (only read under (ii)).
 */
export function modeOptions(
  input: { operatorsReporting: number },
  rule: A7Rule = A7_RULE,
): ModeOption[] {
  const stop: ModeOption =
    rule === "estimate"
      ? {
          mode: "stop_at_hold",
          available: true,
          note: "Available from the first charge. Where an operator reports no running cost, the charge is stopped on this server's estimate of the cost at the listed price; you bear what the estimate misses.",
        }
      : input.operatorsReporting > 0
        ? {
            mode: "stop_at_hold",
            available: true,
            note: "Guests cannot start at operators that report no running cost.",
          }
        : {
            mode: "stop_at_hold",
            available: false,
            note: "Not available yet: no session of the last 30 days reported its cost before the bill. Without it the server cannot tell when a charge nears the hold.",
          };
  return [
    stop,
    REST_CHARGE_BUILT
      ? {
          mode: "charge_rest",
          available: true,
          note: "Needs your terms page (GUEST_TERMS_URL), which Stripe's card page links to: it must describe the later charge and the saved card.",
        }
      : {
          mode: "charge_rest",
          available: false,
          note: "Not available in this version: the second charge is not built yet.",
        },
    { mode: "cover_rest", available: true, note: "" },
  ];
}
