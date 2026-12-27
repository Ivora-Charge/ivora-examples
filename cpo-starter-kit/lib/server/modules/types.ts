import "server-only";
import type { ModuleKey } from "@/lib/modules";
import type { Staff } from "../team/types";

/** One stored switch. No row: the deployment's default applies. */
export interface ModuleRow {
  module: ModuleKey;
  enabled: boolean;
  /** Counts changes of this row; a change names the revision it was based on. */
  rev: number;
  /** "upgrade": seeded by the migration, so the feature stayed on after the upgrade. */
  source: "owner" | "upgrade";
  updatedAt: string;
}

/**
 * An owner's or manager's acknowledgement of a module's notice (its "Writes to Ivora"
 * and "Limits"), kept per operator: who and when. The first one is kept.
 */
export interface ModuleNotice {
  module: ModuleKey;
  /** Null when that user's login was deleted since. */
  acknowledgedBy: string | null;
  acknowledgedAt: string;
}

/** A change the owner can act on. The message is safe to show. */
export class ModuleError extends Error {
  constructor(
    public code: "not_allowed" | "stale" | "invalid",
    message: string,
  ) {
    super(message);
    this.name = "ModuleError";
  }
}

export const modulesNotAllowed = () =>
  new ModuleError("not_allowed", "Only an owner can change modules.");
export const noticeNotAllowed = () =>
  new ModuleError(
    "not_allowed",
    "Only an owner or a manager can acknowledge this notice.",
  );
export const modulesStale = () =>
  new ModuleError(
    "stale",
    "Someone changed this module in the meantime. Reload the page and try again.",
  );

/**
 * Where the switches are kept. The Supabase store reads and writes with the service
 * role (the table has no grant for the browser roles), and writes through
 * cpo_set_module, which checks the actor is still an owner in the same statement, and
 * cpo_acknowledge_module, which checks an owner or manager the same way. The
 * demo store keeps them in the visitor's cookie and sends nothing anywhere.
 */
export interface ModuleStore {
  readonly mode: "live" | "demo";
  rows(operatorId: string): Promise<ModuleRow[]>;
  /** Every operator's rows, for the background sweep (one deployment, usually one operator). */
  allRows(): Promise<Map<string, ModuleRow[]>>;
  /**
   * Sets (enabled true or false) or clears (null: use the deployment default) a
   * module's switch. Owners only. `expectedRev` is the row's revision as the page saw
   * it (0: no row); a different current revision throws a "stale" ModuleError.
   */
  set(
    actor: Staff,
    key: ModuleKey,
    enabled: boolean | null,
    expectedRev: number,
  ): Promise<void>;
  /** The operator's acknowledged notices (see NOTICE_MODULES). */
  notices(operatorId: string): Promise<ModuleNotice[]>;
  /**
   * Records that the actor (an owner or manager of their operator) acknowledged the
   * module's notice. Keeps an earlier acknowledgement as it is.
   */
  acknowledge(actor: Staff, key: ModuleKey): Promise<void>;
}
