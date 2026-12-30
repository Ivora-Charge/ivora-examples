"use server";

import { revalidatePath } from "next/cache";
import type { ActionState } from "@/lib/action-state";
import { actionError } from "@/lib/server/action-errors";
import { requireRole } from "@/lib/server/auth";
import { isDemo } from "@/lib/server/env";
import { getModules, resetDemoModules, setModule } from "@/lib/server/modules";

// Owners only: the action checks the signed-in user's role on the server first
// (requireRole), and cpo_set_module checks again, in the same statement as the write.
// A switch hides screens and stops jobs; it never grants or removes access, and it
// changes nothing in Ivora.

const CHOICES = { on: true, off: false, default: null } as const;

/** Turns one module on or off, or back to the deployment's default. */
export async function setModuleAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const actor = await requireRole("owner");
    const choice = form.get("choice");
    if (typeof choice !== "string" || !(choice in CHOICES))
      return { error: "Choose on, off or the deployment default." };
    await setModule(getModules(), actor, {
      module: form.get("module"),
      enabled: CHOICES[choice as keyof typeof CHOICES],
      rev: form.get("rev"),
      acknowledged: form.get("acknowledged") === "on",
    });
    revalidatePath("/", "layout");
    return {
      ok:
        choice === "default"
          ? "Back to the deployment default."
          : choice === "on"
            ? "Module turned on."
            : "Module turned off. Nothing was changed in Ivora.",
    };
  } catch (e) {
    return actionError(e, "module switch");
  }
}

/** Demo only: back to the deployment's defaults. */
export async function resetDemoModulesAction(): Promise<void> {
  if (!isDemo()) return;
  await requireRole("owner");
  await resetDemoModules();
  revalidatePath("/", "layout");
}
