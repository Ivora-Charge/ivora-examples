import type { Station } from "./types";

/**
 * The name to show or e-mail for a station. A station registered with charger_id
 * (on the project address) has the API name p<project id>-<charger_id>; people and
 * the charger itself know it by its charger ID. A station registered by name has no
 * charger_id, and its name is what it connects as.
 */
export function stationName(s: Pick<Station, "name" | "charger_id">): string {
  return s.charger_id ?? s.name;
}
