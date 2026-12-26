"use server";

import { revalidatePath } from "next/cache";
import type { ActionState } from "@/lib/action-state";
import { actionError } from "@/lib/server/action-errors";
import { requireRole } from "@/lib/server/auth";
import { isDemo } from "@/lib/server/env";
import { acknowledgeModule, getModules } from "@/lib/server/modules";

// Owners and managers: the action checks the signed-in user's role on the server first
// (requireRole), acknowledgeModule checks it again, and cpo_acknowledge_module checks it
// in the same statement as the write. Acknowledging changes nobody's access; it lets
// the module write what its notice says (for Site hosts: the site keys).

/** Acknowledges a module's notice ("Writes to Ivora" and "Limits"), from the banner. */
export async function acknowledgeModuleAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const actor = await requireRole("manager");
    await acknowledgeModule(getModules(), actor, form.get("module"));
    revalidatePath("/", "layout");
    return {
      ok: `Acknowledged.${isDemo() ? " Demo: saved in this browser only, nothing was sent anywhere." : ""}`,
    };
  } catch (e) {
    return actionError(e, "module notice");
  }
}
