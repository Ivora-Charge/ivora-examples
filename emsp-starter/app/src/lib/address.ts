import type { LocationSummary } from "./types";

/**
 * Countries whose addresses usually put the postal code after the city, by the ISO
 * 3166-1 alpha-3 code that OCPI sends. Any other code, known or not, has it first.
 */
const CITY_FIRST = new Set([
  // The United States and the territories its postal service covers.
  ...["USA", "ASM", "GUM", "MNP", "PRI", "VIR"],
  // The United Kingdom, the Crown Dependencies and Gibraltar.
  ...["GBR", "GGY", "IMN", "JEY", "GIB"],
  // Elsewhere in Europe.
  ...["IRL", "LVA", "MLT"],
  ...["AUS", "CAN", "IND", "NZL", "SGP", "ZAF"],
]);

/**
 * The postal code and city in the order the place's country writes them ("1000 AA City",
 * "London SW1A 1AA"), leaving out what the CPO did not send.
 */
export function cityLine(
  place: Pick<LocationSummary, "postal_code" | "city" | "country">,
): string {
  const parts = [place.postal_code, place.city];
  if (CITY_FIRST.has(place.country.toUpperCase())) parts.reverse();
  return parts.filter(Boolean).join(" ");
}
