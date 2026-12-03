import "server-only";
import { config } from "@/lib/server/config";
import { logText } from "@/lib/server/log-error";
import { guestStore } from "./registry";
import {
  isSettlementMode,
  validLimitMultiple,
  type GuestSettings,
  type GuestStore,
  type RetentionReport,
} from "./store";

/**
 * The guest charging setting (Amendment 1, sections 9 to 11): the settlement mode and
 * the session limit's multiple, in the database (emsp_guest_settings), so it holds
 * across server instances. A save is a compare-and-set on its revision and is audited
 * with the old and new values in the same write. The admin screen comes later.
 */

/**
 * Whether the second charge of Charge the rest is built. It is not: until that build
 * (SQD-182) changes this, `charge_rest` cannot be saved, and a guest start must refuse
 * it if a row has it anyway (Amendment 1, section 12).
 */
export const REST_CHARGE_BUILT = false;

export type SaveOutcome =
  | { ok: true; settings: GuestSettings }
  | {
      ok: false;
      /** changed: another admin saved first; read again. */
      error: "changed" | "mode_not_available" | "invalid";
    };

export async function saveGuestSettings(
  input: { rev: number; mode: unknown; limitMultiple: unknown; actor: string },
  store: GuestStore = guestStore(),
): Promise<SaveOutcome> {
  if (
    !Number.isInteger(input.rev) ||
    input.rev < 0 ||
    !isSettlementMode(input.mode) ||
    !validLimitMultiple(input.limitMultiple) ||
    !/^.{1,100}$/.test(input.actor)
  )
    return { ok: false, error: "invalid" };
  if (input.mode === "charge_rest" && !REST_CHARGE_BUILT)
    return { ok: false, error: "mode_not_available" };
  const saved = await store.saveSettings({
    rev: input.rev,
    mode: input.mode,
    limitMultiple: input.limitMultiple,
    actor: input.actor,
  });
  if (saved) resetGuestChargingCache();
  return saved
    ? { ok: true, settings: saved }
    : { ok: false, error: "changed" };
}

/**
 * Guest charging is on only when GUEST_CHARGING is on **and** an admin has saved a
 * settlement mode, whatever the variable says (Amendment 1, section 9). A failure to
 * read the setting is off.
 */
export async function guestChargingOn(
  store: GuestStore = guestStore(),
): Promise<boolean> {
  if (!config.guestCharging) return false;
  try {
    return (await store.getSettings()).settlementMode !== null;
  } catch (e) {
    console.error(`Reading the guest charging setting failed: ${logText(e)}`);
    return false;
  }
}

/** How long the public status route reuses its read of guestChargingOn. */
export const GUEST_STATUS_CACHE_MS = 30_000;

type StatusCache = {
  at: number;
  value: Promise<boolean>;
};
const statusHolder = globalThis as typeof globalThis & {
  __emspGuestStatusCache?: StatusCache;
};

/**
 * guestChargingOn for the public `GET /api/v1/status`, which anyone may call: one
 * database read per server instance every 30 seconds (concurrent callers share it), so
 * the route cannot be used to load the database. A save on this instance refreshes it
 * at once; another instance's save shows within 30 seconds. Off with GUEST_CHARGING
 * unset, with no read at all.
 */
export function cachedGuestChargingOn(
  read: () => Promise<boolean> = () => guestChargingOn(),
  now: () => number = Date.now,
): Promise<boolean> {
  if (!config.guestCharging) return Promise.resolve(false);
  const held = statusHolder.__emspGuestStatusCache;
  const t = now();
  if (held && t - held.at < GUEST_STATUS_CACHE_MS && t >= held.at)
    return held.value;
  const value = read().catch(() => false);
  statusHolder.__emspGuestStatusCache = { at: t, value };
  return value;
}

export function resetGuestChargingCache() {
  statusHolder.__emspGuestStatusCache = undefined;
}

/**
 * The daily retention pass (README, Retention), from the cron job. Runs whether guest
 * charging is on or not, so data kept while it was on is still cleared after it is
 * switched off.
 */
export function guestRetention(
  now = new Date(),
  store: GuestStore = guestStore(),
): Promise<RetentionReport | null> {
  return store.retention(now.toISOString());
}
