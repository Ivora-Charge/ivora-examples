import "server-only";
import type { GuestStartCounts } from "./store";

/**
 * The limits of a guest start (design/guest-charging/README.md, "Limits, blocks and
 * abuse"; decision 13). The counts that protect money are read from the database
 * (emsp_guest_start_counts), so they hold across server instances. Each per-client
 * limit has a total cap beside it. The numbers are defaults, not promises: a car park's
 * shared Wi-Fi shares the per-client counts, so a network that sees that raises them
 * here.
 */
export const GUEST_LIMITS = {
  /** Card steps per guest (device). */
  guestHour: 5,
  guestDay: 10,
  /** Card steps per client address. */
  clientHour: 10,
  clientDay: 30,
  /** Card steps at one connector that ended unpaid. */
  connectorUnpaidHour: 10,
  /** Card steps in total. */
  totalHour: 100,
  /** Declined or abandoned card steps per guest or client a day: then 24 hours' pause. */
  failedDay: 5,
  /** Declines within one card step before it closes. */
  declinesPerStep: 3,
  /** Declines across all guests in 15 minutes that pause guest starts. */
  breakerDeclines: 30,
} as const;

export type LimitRefusal = {
  code: "limit" | "paused";
  message: string;
};

/** Why these counts refuse a start, or null. */
export function limitRefusal(
  c: GuestStartCounts,
  hasClient: boolean,
): LimitRefusal | null {
  const L = GUEST_LIMITS;
  if (c.declinesRecent >= L.breakerDeclines)
    return {
      code: "paused",
      message:
        "Charging without an account is paused right now. Try again later, or sign in.",
    };
  const tooMany = {
    code: "limit" as const,
    message:
      "Too many card attempts from this device or network. Try again later, or sign in.",
  };
  if (c.guestFailedDay >= L.failedDay) return tooMany;
  if (hasClient && c.clientFailedDay >= L.failedDay) return tooMany;
  if (c.guestHour >= L.guestHour || c.guestDay >= L.guestDay) return tooMany;
  if (hasClient && (c.clientHour >= L.clientHour || c.clientDay >= L.clientDay))
    return tooMany;
  if (c.connectorUnpaidHour >= L.connectorUnpaidHour)
    return {
      code: "limit",
      message:
        "This charger has had too many unfinished card attempts. Try again later, or sign in.",
    };
  if (c.totalHour >= L.totalHour)
    return {
      code: "limit",
      message:
        "Too many people are starting without an account right now. Try again later, or sign in.",
    };
  return null;
}
