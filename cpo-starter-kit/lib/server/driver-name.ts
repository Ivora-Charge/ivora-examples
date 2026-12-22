import "server-only";
import { cache } from "react";
import {
  config,
  DRIVER_FALLBACK_NAME,
  isDemo,
  liveDriverName,
  sentenceName,
} from "./env";
import { serviceClient } from "./supabase";

// The one driver-facing name of a deployment, for pages that show it without a sticker
// code in hand: the driver header and tab title, and the printed stickers. Checkout
// resolves the same name per charger (the chargers store's resolveCode).

/**
 * The name drivers see as who they pay. Demo mode: OPERATOR_NAME, else the kit's
 * brand name. Live mode: the operator's saved company name (profile name, then the
 * operator's own name), then OPERATOR_NAME, never the template brand or the staff
 * placeholder; null when none is usable. `operatorId` is the operator (staff pages);
 * absent, it is the deployment's one operator (Setup creates exactly one).
 */
export const loadDriverName = cache(
  async (operatorId?: string): Promise<string | null> => {
    if (isDemo()) return config.driverName;
    try {
      const db = serviceClient();
      let id = operatorId;
      let operatorName: string | null = null;
      if (id) {
        const { data, error } = await db
          .from("cpo_operators")
          .select("name")
          .eq("id", id)
          .maybeSingle();
        if (error) throw new Error(error.code ?? "unknown");
        operatorName = data?.name ?? null;
      } else {
        const { data, error } = await db
          .from("cpo_operators")
          .select("id, name")
          .limit(2);
        if (error) throw new Error(error.code ?? "unknown");
        // None yet (before Setup), or more than one: no single name to show.
        if (data?.length !== 1) return liveDriverName();
        id = data[0].id;
        operatorName = data[0].name;
      }
      const { data: profile, error } = await db
        .from("cpo_company_profiles")
        .select("name")
        .eq("operator_id", id)
        .maybeSingle();
      if (error) throw new Error(error.code ?? "unknown");
      return liveDriverName(profile?.name, operatorName);
    } catch (e) {
      // Display only: checkout checks the name again per charger before any payment.
      console.warn("cpo-starter-kit: couldn't read the business name", {
        code: e instanceof Error ? e.message : "unknown",
      });
      return liveDriverName();
    }
  },
);

/** The name for a header, tab title or sticker: the neutral fallback is capitalised. */
export async function driverDisplayName(operatorId?: string): Promise<string> {
  return sentenceName(
    (await loadDriverName(operatorId)) ?? DRIVER_FALLBACK_NAME,
  );
}
