/** A sample project ID for the demo's project address. */
export const DEMO_PROJECT_ID = 9000;

/**
 * The API name of a demo station registered with charger_id, as Ivora returns it:
 * p<project id>-<charger_id>. The kit shows the charger ID (stationName).
 */
export const demoApiName = (chargerId: string) =>
  `p${DEMO_PROJECT_ID}-${chargerId}`;
