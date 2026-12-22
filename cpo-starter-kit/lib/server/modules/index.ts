import "server-only";
import { cache } from "react";
import { notFound } from "next/navigation";
import {
  isModuleKey,
  moduleDef,
  ownState,
  resolveSwitches,
  type ModuleKey,
  type StoredSwitches,
  type Switches,
} from "@/lib/modules";
import { atLeast } from "@/lib/roles";
import { AccessDeniedError, currentStaff } from "../auth";
import { config, isDemo } from "../env";
import { serviceClient } from "../supabase";
import type { Staff } from "../team/types";
import { createDemoModuleStore } from "./demo";
import { cookieDemoModules } from "./demo-cookie";
import { createSupabaseModuleStore } from "./supabase";
import { ModuleError, type ModuleRow, type ModuleStore } from "./types";

export { resetDemoModules } from "./demo-cookie";
export { ModuleError } from "./types";
export type { ModuleRow, ModuleStore } from "./types";

/** The one place that picks the module store: the visitor's cookie in demo mode. */
export function getModules(): ModuleStore {
  return isDemo()
    ? createDemoModuleStore(cookieDemoModules())
    : createSupabaseModuleStore();
}

const storedOf = (rows: ModuleRow[]): StoredSwitches =>
  Object.fromEntries(rows.map((r) => [r.module, r.enabled]));

export interface ModulesView {
  switches: Switches;
  rows: ModuleRow[];
  /** Variables with a value that is neither on nor off. */
  warnings: string[];
  /** The stored switches could not be read (migration not run?); the environment decides. */
  unreadable: boolean;
}

/**
 * Resolution, on the server: a stored row wins, then the module's environment
 * variable, then off; then dependencies. Without an operator (not signed in) only the
 * environment counts. A failed read (for example the migration has not run yet) logs
 * the error's name and falls back to the environment, which is what the kit did
 * before switches existed.
 */
export async function modulesView(
  operatorId: string | null,
  store: ModuleStore = getModules(),
): Promise<ModulesView> {
  const { defaults, warnings } = config.moduleDefaults;
  let rows: ModuleRow[] = [];
  let unreadable = false;
  if (operatorId)
    try {
      rows = await store.rows(operatorId);
    } catch (e) {
      unreadable = true;
      console.error("cpo-starter-kit: module switches unreadable:", {
        error: e instanceof Error ? e.name : "error",
      });
    }
  return {
    switches: resolveSwitches(storedOf(rows), defaults),
    rows,
    warnings,
    unreadable,
  };
}

/** The signed-in user's resolved switches, once per request. */
export const currentModules = cache(async (): Promise<ModulesView> =>
  modulesView((await currentStaff())?.operatorId ?? null),
);

/** Whether a module is on for the signed-in user's operator. */
export async function moduleOn(key: ModuleKey): Promise<boolean> {
  return (await currentModules()).switches[key];
}

/**
 * Every page and layout of a module calls this first, before the role check: a module
 * that is off answers 404 to everyone, the same as a route that does not exist.
 */
export async function requireModule(key: ModuleKey): Promise<void> {
  if (!(await moduleOn(key))) notFound();
}

/**
 * Whether a background job of a module runs. A sweep has no signed-in user, so it runs
 * when the module is on for any operator of the deployment (or, with no operator row
 * yet, by the environment).
 */
export async function moduleOnForSweep(key: ModuleKey): Promise<boolean> {
  const { defaults } = config.moduleDefaults;
  if (isDemo()) return resolveSwitches({}, defaults)[key];
  const store = getModules();
  const all = await store.allRows();
  const { data } = await serviceClient().from("cpo_operators").select("id");
  const ids = (data ?? []).map((r) => r.id);
  if (!ids.length) return resolveSwitches({}, defaults)[key];
  return ids.some(
    (id) => resolveSwitches(storedOf(all.get(id) ?? []), defaults)[key],
  );
}

/** Where a module's current state comes from, for the Modules page. */
export function stateOf(view: ModulesView, key: ModuleKey) {
  const row = view.rows.find((r) => r.module === key) ?? null;
  const { defaults } = config.moduleDefaults;
  return { row, own: ownState(key, storedOf(view.rows), defaults) };
}

/**
 * Turns a module on or off (or back to the deployment's default: enabled null).
 * Owners only, checked here and again by the database function in the same statement
 * as the write. Turning on a module that states limits (ModuleDef.limits) needs the
 * owner's confirmation that they read them. The log line has the actor's user ID, the module and on or off, never
 * an email.
 */
export async function setModule(
  store: ModuleStore,
  actor: Staff,
  input: {
    module: unknown;
    enabled: boolean | null;
    rev: unknown;
    /** The owner confirmed having read the module's limits (needed to turn it on). */
    acknowledged?: boolean;
  },
): Promise<void> {
  if (actor.role === "host" || !atLeast(actor.role, "owner"))
    throw new AccessDeniedError("owner");
  if (!isModuleKey(input.module))
    throw new ModuleError("invalid", "That module does not exist.");
  // A module with stated limits is turned on only by an owner who was shown them.
  if (
    input.enabled === true &&
    moduleDef(input.module).limits &&
    !input.acknowledged
  )
    throw new ModuleError(
      "invalid",
      `Read the limits of ${moduleDef(input.module).label} on its card and tick the box before turning it on.`,
    );
  const rev = Number(input.rev);
  if (!Number.isInteger(rev) || rev < 0)
    throw new ModuleError("stale", "Reload the page and try again.");
  await store.set(actor, input.module, input.enabled, rev);
  console.info(
    "cpo-starter-kit: module switch:",
    actor.userId,
    input.module,
    input.enabled === null ? "default" : input.enabled ? "on" : "off",
  );
}
