import "server-only";
import { formatMinorAmount } from "@/lib/locations/pricing";

/**
 * The agreement a guest ticks before the card step in Charge the rest (Amendment 1,
 * section 4): that the network saves the card and may charge it once more, with nobody
 * present, for the part of the session's bill above the hold, up to a maximum, within
 * 7 days.
 *
 * Each version maps to its exact text, with `{network}`, `{hold}` and `{max_rest}` as
 * placeholders. **A released version is never edited**: new wording is a new version,
 * and `tests/guest-agreement.test.ts` pins the hash of every released text, so an edit
 * fails the build. The version a guest agreed to is stored with their charge
 * (`emsp_guest_charges.agreement_version`, with the time and the maximum), and the
 * admin shows that version's text. The driver app and the message on Stripe's page are
 * built from this file.
 */
export const AGREEMENT_TEXTS = {
  "rest-1":
    "I agree that {network} saves this card and may charge it once more, without asking me again, for the part of this session's bill above {hold}: at most {max_rest}, within 7 days from now.",
} as const satisfies Record<string, string>;

export type AgreementVersion = keyof typeof AGREEMENT_TEXTS;

/** The version a new charge is agreed under. */
export const AGREEMENT_VERSION: AgreementVersion = "rest-1";

/** How long after the agreement the card may be kept and charged, at most. */
export const AGREEMENT_DAYS = 7;
export const AGREEMENT_MS = AGREEMENT_DAYS * 86_400_000;

export const isAgreementVersion = (v: unknown): v is AgreementVersion =>
  typeof v === "string" && Object.hasOwn(AGREEMENT_TEXTS, v);

/** The text of a version with its amounts; null for a version this server never had. */
export function agreementText(
  version: string | null,
  input: {
    network: string;
    holdAmount: number;
    maxRest: number;
    currency: string;
  },
): string | null {
  if (!isAgreementVersion(version)) return null;
  return AGREEMENT_TEXTS[version]
    .replace("{network}", input.network)
    .replace("{hold}", formatMinorAmount(input.holdAmount, input.currency))
    .replace("{max_rest}", formatMinorAmount(input.maxRest, input.currency));
}

/**
 * The deadline of the saved card and the second charge (Amendment 1, "The deadline"):
 * the earlier of the hold's own capture_before and 7 days from the moment the guest
 * ticked the agreement. Nothing is charged, and no card is kept, after it.
 */
export function restDeadline(agreedAt: string, holdExpiresAt: string): string {
  return new Date(
    Math.min(Date.parse(holdExpiresAt), Date.parse(agreedAt) + AGREEMENT_MS),
  ).toISOString();
}
