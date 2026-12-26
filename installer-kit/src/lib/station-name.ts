/**
 * The name to show for a station: in the wizard, the stickers and the commissioning
 * report. A station registered with charger_id (on the project address) has the API
 * name p<project id>-<charger_id>; the installer and the charger know it by its
 * charger ID. A station registered by name has no charger_id, and its name is what
 * it connects as.
 */
export function stationName(s: {
  name: string;
  charger_id?: string | null;
}): string {
  return s.charger_id ?? s.name;
}
