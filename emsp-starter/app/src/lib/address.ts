import type { LocationSummary } from "./types";

/**
 * Countries whose addresses usually put the postal code after the city, by the ISO
 * 3166-1 alpha-3 code that OCPI sends. Any other code, known or not, has it first.
 *
 * Source: UPU Postal Addressing Systems, per-country sheets (upu.int, addressingUnit).
 * Not added: BRA, whose sheet puts the postcode on its own line under "TOWN – UF" and
 * accepts it before the town only when printed, and which needs a state we do not have;
 * SAU, whose postcode sits on the line above the city.
 *
 * State or province is not shown: OCPI's Location has an optional `state` and the server
 * validates and stores it, but the search and detail responses (server/lib/locations/
 * search.ts, `LocationSummary`) do not send it, so the app has nothing to show. To get
 * "Springfield, IL 62701" the server would have to pass `state` through; that is a
 * server change, left for a follow-up.
 */
const CITY_FIRST = new Set([
  // The United States and the territories its postal service covers.
  ...["USA", "ASM", "GUM", "MNP", "PRI", "VIR"],
  // The United Kingdom, the Crown Dependencies and Gibraltar.
  ...["GBR", "GGY", "IMN", "JEY", "GIB"],
  // Elsewhere in Europe.
  ...["IRL", "LVA", "MLT"],
  ...["AUS", "CAN", "IND", "NZL", "SGP", "ZAF"],
  // Indonesia ("BANDUNG 40198") and Thailand (the postcode follows the district and
  // province), per the UPU Postal Addressing Systems sheets. Brazil and Saudi Arabia are
  // left out on purpose: see the note below.
  ...["IDN", "THA"],
]);

/**
 * The postal code and city in the order the place's country writes them ("1000 AA City",
 * "London SW1A 1AA"), leaving out what the CPO did not send.
 */
export function cityLine(
  place: Pick<LocationSummary, "postal_code" | "city" | "country">,
): string {
  const parts = [place.postal_code?.trim(), place.city?.trim()];
  if (CITY_FIRST.has((place.country ?? "").trim().toUpperCase()))
    parts.reverse();
  return parts.filter(Boolean).join(" ");
}
