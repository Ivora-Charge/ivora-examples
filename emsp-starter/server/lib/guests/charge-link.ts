import "server-only";
import {
  isFinalPayment,
  underReviewForDriver,
  type Payment,
} from "@/lib/payments/store";
import { config } from "@/lib/server/config";
import { linkExpiresAt, linkLive, linkUrl } from "./link";
import type { GuestCharge } from "./store";

/**
 * One charge's link (README "The session page and finding it again"; decisions 9 and
 * 10): whether it works now, its address and until when. It exists once the hold was
 * placed, ends 30 days after the payment settled and never later than 90 days after the
 * start (longer only while the payment is under review), and not at all while the guest
 * has turned it off.
 */

/** True once a hold was placed for the payment, whatever became of it since. */
export function holdPlaced(p: Payment | null): p is Payment {
  return (
    !!p &&
    p.status !== "pending" &&
    p.status !== "failed" &&
    p.authorizedAmount > 0
  );
}

/** What decision 10 is worked out from. */
export function linkTiming(
  charge: Pick<GuestCharge, "createdAt">,
  p: Payment,
): Parameters<typeof linkExpiresAt>[0] {
  return {
    startedAt: charge.createdAt,
    // updatedAt only on a database that does not keep settled_at.
    settledAt: isFinalPayment(p.status) ? (p.settledAt ?? p.updatedAt) : null,
    underReview: underReviewForDriver(p),
  };
}

export type LinkState = {
  /**
   * - `on`: the link works; `url` is its address;
   * - `no_hold`: no card hold was placed, so the charge has no link;
   * - `off`: the guest turned it off;
   * - `expired`: its time is over (decision 10);
   * - `no_address`: this network has no web address for links (DRIVER_APP_URL unset).
   */
  state: "on" | "no_hold" | "off" | "expired" | "no_address";
  url: string | null;
  /** Null while there is no link, and while the payment is under review. */
  expiresAt: string | null;
};

export function linkState(
  charge: GuestCharge,
  p: Payment | null,
  now: Date,
): LinkState {
  const none = (state: LinkState["state"]): LinkState => ({
    state,
    url: null,
    expiresAt: null,
  });
  if (!holdPlaced(p)) return none("no_hold");
  const timing = linkTiming(charge, p);
  if (!linkLive(timing, now)) return none("expired");
  if (charge.linkOff) return none("off");
  const url = linkUrl(
    config.driverAppUrl,
    charge.commandId,
    charge.linkVersion,
  );
  return url
    ? { state: "on", url, expiresAt: linkExpiresAt(timing) }
    : none("no_address");
}
