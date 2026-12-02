import { charger } from "./charger.mjs";
import { price } from "./price.mjs";
import { search } from "./search.mjs";
import { settings } from "./settings.mjs";

/**
 * Every mockup screen: the three driver-facing uses in the order they would ship (price
 * history, typical busy hours, search order), then the operator's settings in the admin.
 */
export const screens = [price, charger, search, settings];
