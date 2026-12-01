/** The fields of an error response the wizard uses to suggest a next step. */
export type ErrorCode = { error: string };

/**
 * Next steps for errors with a known cause. These come before the generic
 * rules below: a password change refused by Ivora is not fixed by signing in
 * again or by editing a form value (the kit generates the password).
 */
const KNOWN: Record<string, string> = {
  // A live push to a connected OCPP 1.6 charger needs 32-40 hex characters.
  password_not_hex:
    "This connected charger only accepts a password of 32 to 40 hexadecimal characters (0-9, a-f). Choose “Set a new password” to generate one in that format; if this keeps happening, tell the site operator.",
  password_push_unproven_vendor:
    "This charger model isn't approved for remote password changes yet: set the password on the charger itself, then save it here while the charger is offline.",
  // The kit's own answer when Ivora did not confirm a password change.
  password_unconfirmed:
    "The charger didn't confirm the new password, so don't use it. Choose “Set a new password” to try again, or set the password on the charger itself.",
  stations_admin_required:
    "Changing the password of a connected charger needs an Ivora API key with the stations:admin scope. Ask the site operator to give this app's key that scope, or set a new password while the charger is offline.",
};

/**
 * Known causes while adding a charger, where they read differently. The new
 * station has never connected, so the charger itself was never asked.
 */
const KNOWN_NEW_CHARGER: Record<string, string> = {
  password_unconfirmed:
    "Ivora didn't confirm the new password, so don't use it. Choose “Set a new password” to try again.",
};

/**
 * Fallback for an unmapped error while setting a new password on a charger
 * the kit already added (rotation). The kit generates the password, so "check
 * the value you entered" would be wrong there.
 */
export const PASSWORD_FALLBACK =
  "The charger didn't confirm the new password. Choose “Set a new password” to try again, or set the password on the charger itself.";

/**
 * Fallback for an unmapped error while setting the first password of a
 * charger being added. Nothing says the charger was ever asked, so this only
 * states what is known: the password was not set.
 */
export const NEW_CHARGER_PASSWORD_FALLBACK =
  "The new password wasn't set. Choose “Set a new password” to try again.";

/**
 * Where the error happened. "password" is a new password for a charger the
 * kit already added; "new-charger" is the first password, set while adding
 * the charger. Both have their own fallback.
 */
export type ErrorPath = "form" | "password" | "new-charger";

/** What the operator can do about an error, by kind (see docs/conventions.md). */
export function nextStep(e: ErrorCode, path: ErrorPath = "form"): string {
  const known =
    (path === "new-charger" ? KNOWN_NEW_CHARGER[e.error] : undefined) ??
    KNOWN[e.error];
  if (known) return known;
  if (e.error === "network_error")
    return "Check your connection, then try again.";
  if (/^(unauthorized|http_401|http_403)/.test(e.error))
    return "Sign in again, then retry.";
  if (/^(http_5|operator_password_missing|configuration)/.test(e.error))
    return "This is not something you can fix on site. Tell the site operator and try again later.";
  if (path === "password") return PASSWORD_FALLBACK;
  if (path === "new-charger") return NEW_CHARGER_PASSWORD_FALLBACK;
  return "Check the value you entered, then try again.";
}
