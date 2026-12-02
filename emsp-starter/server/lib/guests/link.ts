import "server-only";
import { createHmac } from "node:crypto";
import { config } from "@/lib/server/config";
import { isUuid } from "./ref";
import { derivedKey, sameSecret } from "./secret";

/**
 * Charge links (README, "The session page and finding it again"):
 *
 *   DRIVER_APP_URL/c/<charge id>#<token>
 *
 * The token is in the fragment, which browsers send to no server and no referrer; the
 * page sends it as `Authorization: Guest-Link <token>`. It is an HMAC over the charge ID
 * and the charge's link version, with a key derived (HKDF, its own label) from
 * OCPI_TOKEN_ENCRYPTION_KEY. Nothing secret is stored: the device can show the link
 * again, the receipt email can carry it, "Turn the link off" raises the version, and
 * changing that variable ends every link.
 *
 * A link opens one charge only: view, stop and receipt (decision 9). It ends 30 days
 * after the charge settled and never later than 90 days after the start, except while
 * its payment is under review (decision 10).
 */
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;

const LABEL = "guest link v1";

/** True when links can be made: OCPI_TOKEN_ENCRYPTION_KEY is set (never in demo). */
export const linksAvailable = () => config.tokenEncryptionKey !== undefined;

function mac(chargeId: string, version: number): string {
  if (!isUuid(chargeId)) throw new Error("A charge ID is a UUID.");
  if (!Number.isInteger(version) || version < 1)
    throw new Error("A link version is a whole number from 1.");
  return createHmac("sha256", derivedKey(LABEL))
    .update(`${chargeId.toLowerCase()}.${version}`, "utf8")
    .digest("base64url");
}

/** The link token of a charge at its current link version; null without a key. */
export function linkToken(chargeId: string, version: number): string | null {
  return linksAvailable() ? mac(chargeId, version) : null;
}

/** True when `token` is the charge's link token at `version` (constant time). */
export function linkTokenValid(
  chargeId: string,
  version: number,
  token: string,
): boolean {
  if (!linksAvailable() || !LINK_TOKEN.test(token) || !isUuid(chargeId))
    return false;
  return sameSecret(mac(chargeId, version), token);
}

/**
 * The link token a request carries in `Authorization: Guest-Link <token>`. Undefined
 * when none; null when the header is there but not a token (a wrong token).
 */
export function linkTokenOf(request: Request): string | null | undefined {
  const auth = request.headers.get("authorization");
  if (auth === null || !/^Guest-Link\b/.test(auth)) return undefined;
  const m = /^Guest-Link ([A-Za-z0-9_-]{43})$/.exec(auth);
  return m ? m[1] : null;
}

const DAY = 86_400_000;
/** After the charge settled. */
export const LINK_DAYS_AFTER_SETTLEMENT = 30;
/** After the start, at most. */
export const LINK_MAX_DAYS = 90;

/**
 * When a charge's link stops working (decision 10): 30 days after settlement, never
 * later than 90 days after the start. Null while the payment is under review: the link
 * lasts as long as the review.
 */
export function linkExpiresAt(input: {
  startedAt: string;
  settledAt: string | null;
  underReview: boolean;
}): string | null {
  if (input.underReview) return null;
  const cap = Date.parse(input.startedAt) + LINK_MAX_DAYS * DAY;
  const end = input.settledAt
    ? Math.min(
        cap,
        Date.parse(input.settledAt) + LINK_DAYS_AFTER_SETTLEMENT * DAY,
      )
    : cap;
  return new Date(end).toISOString();
}

/** True while the link still works at `now`. */
export function linkLive(
  input: Parameters<typeof linkExpiresAt>[0],
  now = new Date(),
): boolean {
  const at = linkExpiresAt(input);
  return at === null || now.getTime() < Date.parse(at);
}

/** The link's address, from the configured app address; null when there is none. */
export function linkUrl(
  appUrl: string | undefined,
  chargeId: string,
  version: number,
): string | null {
  const token = linkToken(chargeId, version);
  if (!appUrl || !token) return null;
  return `${appUrl.replace(/\/+$/, "")}/c/${chargeId.toLowerCase()}#${token}`;
}
