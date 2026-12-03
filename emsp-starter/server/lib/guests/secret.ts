import "server-only";
import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { config } from "@/lib/server/config";

/**
 * The guest's secret, its cookie, and the keyed hashes guest charging stores.
 *
 * - The secret is 256 random bits (43 base64url characters). Only its SHA-256 is stored
 *   (emsp_guests.secret_hash); the secret stays on the device.
 * - Web (decision 3): an `HttpOnly`, `SameSite=Lax` cookie on `Path=/api/v1/guest`, for
 *   30 days, named `__Secure-emsp_guest` and `Secure` when this server is reached over
 *   HTTPS (no prefix and no `Secure` in local development). The secret is never in a
 *   response body to a browser.
 * - Phones: returned once, to a request with no Origin, and sent back as
 *   `Authorization: Guest <secret>`.
 *
 * Client addresses and card fingerprints are stored only as keyed hashes: HMAC-SHA-256
 * with a key derived (HKDF, its own label) from OCPI_TOKEN_ENCRYPTION_KEY.
 */
export const GUEST_SECRET = /^[A-Za-z0-9_-]{43}$/;

/** How long the cookie lives. */
export const GUEST_COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;
/** Only guest routes ever receive the cookie. */
export const GUEST_COOKIE_PATH = "/api/v1/guest";

export function newGuestSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256 of a secret, base64url (43 characters): what emsp_guests stores. */
export function hashGuestSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("base64url");
}

/** True when this server is reached over HTTPS (the cookie is then `Secure`). */
const secureSite = () => config.publicBaseUrl.startsWith("https://");

export function guestCookieName(): string {
  return secureSite() ? "__Secure-emsp_guest" : "emsp_guest";
}

/** The Set-Cookie value that gives the browser its secret. */
export function guestCookie(secret: string): string {
  if (!GUEST_SECRET.test(secret)) throw new Error("Not a guest secret.");
  return [
    `${guestCookieName()}=${secret}`,
    `Path=${GUEST_COOKIE_PATH}`,
    `Max-Age=${GUEST_COOKIE_MAX_AGE_S}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(secureSite() ? ["Secure"] : []),
  ].join("; ");
}

/** The Set-Cookie value that removes it. */
export function clearedGuestCookie(): string {
  return [
    `${guestCookieName()}=`,
    `Path=${GUEST_COOKIE_PATH}`,
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Lax",
    ...(secureSite() ? ["Secure"] : []),
  ].join("; ");
}

/** Where a request's guest secret came from. */
export type SecretSource = "header" | "cookie";

/**
 * The guest secret a request carries: `Authorization: Guest <secret>`, else the cookie.
 * Undefined when it carries none; null when it carries something that is not a secret
 * (counted as a wrong secret).
 */
export function guestSecretOf(
  request: Request,
): { secret: string; source: SecretSource } | null | undefined {
  const auth = request.headers.get("authorization");
  if (auth !== null) {
    const m = /^Guest ([\x21-\x7e]{1,200})$/.exec(auth);
    // "Guest" and a space (or nothing): a guest secret, so a bad one counts as wrong.
    // Any other scheme, "Guest-Link" too, is not a guest secret at all.
    if (!m) return /^Guest( |$)/.test(auth) ? null : undefined;
    return GUEST_SECRET.test(m[1]) ? { secret: m[1], source: "header" } : null;
  }
  const name = guestCookieName();
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    const v = part.slice(i + 1).trim();
    return GUEST_SECRET.test(v) ? { secret: v, source: "cookie" } : null;
  }
  return undefined;
}

const holder = globalThis as unknown as { __emspGuestFallbackKey?: Buffer };

/**
 * A 32-byte key for `label`, derived from OCPI_TOKEN_ENCRYPTION_KEY. Without that key
 * (demo mode) a random key for this process: nothing it hashes outlives the process.
 */
export function derivedKey(label: string): Buffer {
  const root =
    config.tokenEncryptionKey ??
    (holder.__emspGuestFallbackKey ??= randomBytes(32));
  return Buffer.from(
    hkdfSync("sha256", root, Buffer.alloc(0), `emsp-starter ${label}`, 32),
  );
}

/** A keyed hash for storage (client addresses, card fingerprints), base64url. */
export function keyedHash(label: string, value: string): string {
  return createHmac("sha256", derivedKey(label))
    .update(value, "utf8")
    .digest("base64url");
}

/** The stored form of a client address (30 days). */
export const clientHash = (address: string) =>
  keyedHash("guest client v1", address);

/** Compares two strings in constant time for their length. */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}
