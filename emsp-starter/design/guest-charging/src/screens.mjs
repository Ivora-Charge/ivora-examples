import { account } from "./account.mjs";
import { card } from "./card.mjs";
import { charging } from "./charging.mjs";
import { modes } from "./modes.mjs";
import { receipt } from "./receipt.mjs";
import { session } from "./session.mjs";
import { settings } from "./settings.mjs";
import { start } from "./start.mjs";
import { status } from "./status.mjs";

/**
 * Every mockup screen, in the order of a guest's charge; then the two screens of
 * Amendment 1 (settlement modes): what the guest sees in each mode, and the admin setting.
 */
export const screens = [
  start,
  card,
  status,
  session,
  receipt,
  charging,
  account,
  modes,
  settings,
];
