import type { Charger } from "./types";

// A charger's OCPP address: words shared by the wizard and the commissioning report,
// and the rule for when it can still move to the project address.

/** Shown next to the project address (Ivora's connection_base_url). */
export const PASSWORD_ONLY_LINE = "Password only is fine on this address.";

/** Why a charger registered by name should move, in one line. */
export const MOVE_REASON =
  "The legacy address needs a username as well as the password, which many chargers can't send; the project address takes the password alone, and the password moves with it.";

/** Shown when Ivora registered the charger by name (project addresses off). */
export const LEGACY_ADDRESS_NOTICE =
  "Project addresses are turned off for this Ivora project, so Ivora registered the charger on the legacy address under its name. On that address the charger must send the username as well as the password. Once project addresses are on, use “Move to the project address” before the charger first connects.";

/**
 * Offered only for a charger registered by name that has never connected: no
 * connection, no last message and no boot values. Ivora refuses the move after the
 * first connection (409 station_connected).
 */
export function canMoveToProjectAddress(
  c: Pick<Charger, "registeredByName" | "connectionBaseUrl" | "state" | "boot">,
): boolean {
  return (
    Boolean(c.registeredByName) &&
    !c.connectionBaseUrl &&
    c.state === "waiting" &&
    !c.boot
  );
}
