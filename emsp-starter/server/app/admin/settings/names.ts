import type { SettlementMode } from "@/lib/guests/store";
import type { ShortfallReason } from "@/lib/payments/store";

/** The settlement modes' names and words, as Settings shows them (Amendment 1). */
export const MODE_NAMES: Record<SettlementMode, string> = {
  stop_at_hold: "Stop at the hold",
  charge_rest: "Charge the rest",
  cover_rest: "Cover the rest",
};

export const MODE_TEXT: Record<SettlementMode, string> = {
  stop_at_hold:
    "Ask the charger to stop as the cost nears the hold. The guest never pays more than the hold and no card is saved. Exact only where operators report the running cost.",
  charge_rest:
    "Capture the hold, then charge the amount above it to the same card when the bill arrives. The guest agrees to that before the card page, and the card is saved until the charge is settled. You bear what a refused second charge leaves unpaid, and any part of a bill above the session limit.",
  cover_rest:
    "Never charge more than the hold and never stop near it. You bear every amount above the hold, including any part of a bill above the session limit. No card is saved.",
};

/** Why a part of a guest's bill was charged to nobody. */
export const SHORTFALL_TEXT: Record<ShortfallReason, string> = {
  above_hold: "Above the hold",
  above_hold_unreported: "Above the hold, no running cost reported",
  covered: "Covered: Cover the rest",
  rest_refused: "The bank declined the second charge",
  rest_needs_customer: "The bank wanted the customer for the second charge",
  rest_too_late: "The second charge was not made in time",
  rest_below_minimum: "Too small to charge",
  above_limit: "Above the session limit",
  hold_expired: "The bill came after the hold had gone",
  rest_skipped_dispute: "Second charge skipped: the payment was disputed",
};
