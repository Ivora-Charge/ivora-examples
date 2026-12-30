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
 * State or province (OCPI `state`) is shown only for the countries in STATE_STYLE, in
 * the position that country writes it. Elsewhere it is left out.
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
 * Countries whose addresses carry the state or province between the city and the postal
 * code, and the separator after the city: the USPS and Australia Post write
 * "Springfield, IL 62701" / "Sydney NSW 2000" and Canada Post "Toronto ON M5V 2T6".
 */
const STATE_STYLE: Record<string, string> = { USA: ", ", CAN: " ", AUS: " " };

/**
 * The postal code and city in the order the place's country writes them ("1000 AA City",
 * "London SW1A 1AA"), leaving out what the CPO did not send.
 */
export function cityLine(
  place: Pick<LocationSummary, "postal_code" | "city" | "country"> & {
    state?: string;
  },
): string {
  const country = (place.country ?? "").trim().toUpperCase();
  const city = place.city?.trim();
  const postal = place.postal_code?.trim();
  const style = STATE_STYLE[country];
  const state = style === undefined ? undefined : place.state?.trim();
  if (state) {
    // "Springfield, IL 62701": the city, then the state and postal code.
    const tail = [state, postal].filter(Boolean).join(" ");
    return city ? `${city}${style}${tail}` : tail;
  }
  const parts = [postal, city];
  if (CITY_FIRST.has(country)) parts.reverse();
  return parts.filter(Boolean).join(" ");
}
