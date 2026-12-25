// A charger's OCPP address: words shared by the wizard and the commissioning report.

/** Shown next to the project address (Ivora's connection_base_url). */
export const PASSWORD_ONLY_LINE = "Password only is fine on this address.";

/** Shown when Ivora registered the charger by name (project addresses off). */
export const LEGACY_ADDRESS_NOTICE =
  "Project addresses are turned off for this Ivora project, so Ivora registered the charger on the legacy address under its name. On that address the charger must send the username as well as the password. Once project addresses are on, the charger can move to the project address before it first connects (see the README).";
