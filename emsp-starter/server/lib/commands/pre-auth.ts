import "server-only";
import { paymentsPreAuth } from "@/lib/payments/hold";
import type { Command } from "./store";

/**
 * The payment hold before a START_SESSION. The start is sent to the CPO only after
 * `hold` succeeds, and a start that ends without charging (refused, not supported,
 * failed, timed out) calls `release` at once. An accepted start with no session yet
 * calls it too, `uncertain`: its hold waits for a session.
 *
 * `preAuth()` is the card hold of lib/payments (paymentsPreAuth): a manual-capture
 * PaymentIntent on the driver's default card, captured later from the session's CDR.
 * Tests install their own hook with setPreAuthForTests.
 */
export type HoldResult =
  | { ok: true; reference: string | null }
  /**
   * `reason` is English for logs and the admin: say what to do, never card data. `code`
   * is the stable machine code the app words itself (see HOLD_CODES).
   */
  | { ok: false; reason: string; code: HoldCode };

/**
 * Why a hold was refused, for the app to word. Of the account codes, only
 * authentication_required, expired_card and card_declined mean the card was tried and
 * refused (split by Stripe's code): every other refusal came before Stripe was called.
 *
 * The guest card step (lib/guests/start.ts) ends a start with its own codes, which are
 * also the charge's end reason:
 *
 * - `card_declined`: declined three times at the card step;
 * - `card_step_expired`: the card page was left open past its 10 minutes;
 * - `card_step_cancelled`: the guest cancelled it;
 * - `card_step_failed`: Stripe did not answer when the card step was opened;
 * - `card_blocked`: the card that authorised is blocked from guest charging;
 * - `not_startable`: held, then the start could not go on (late, payments paused, the
 *   location gone or its operator no longer trusted);
 * - `token_push_failed`: the guest token's push before the start failed.
 */
export const HOLD_CODES = [
  "paused",
  "not_set_up",
  "no_card",
  "account_blocked",
  "currency",
  "error",
  "authentication_required",
  "expired_card",
  "card_declined",
  "card_step_expired",
  "card_step_cancelled",
  "card_step_failed",
  "card_blocked",
  "not_startable",
  "token_push_failed",
] as const;
export type HoldCode = (typeof HOLD_CODES)[number];

const CODE_PREFIX = /^\[([a-z_]+)\] /;

/**
 * A refused hold as stored in the command's `error` (300 characters): `[code] reason`.
 * The code rides in the text so no new column is needed and an older database keeps
 * working.
 */
export function holdError(code: HoldCode, reason: string): string {
  return `[${code}] ${reason}`.slice(0, 300);
}

/** Reads what holdError wrote; a text without a known code gives code null. */
export function parseHoldError(error: string): {
  code: HoldCode | null;
  text: string;
} {
  const m = CODE_PREFIX.exec(error);
  const code =
    m && (HOLD_CODES as readonly string[]).includes(m[1]) ? m[1] : null;
  return code
    ? { code: code as HoldCode, text: error.slice(m![0].length) }
    : { code: null, text: error };
}

export type PreAuth = {
  hold(command: Command): Promise<HoldResult>;
  /**
   * Releases the hold of a start that ended without charging. Must be safe to call when
   * no hold was placed, and more than once (a hold placed after the start timed out is
   * released again). `uncertain`: we never learnt whether the CPO started a session
   * (no answer before the deadline, or the CPO's CommandResult TIMEOUT), or the CPO
   * accepted the start but no session has come yet; a session may still appear for
   * this authorization_reference: lib/payments keeps that hold a while, and charges it
   * from the session's CDR if one comes.
   */
  release(command: Command, why: { uncertain: boolean }): Promise<void>;
};

/** Approves every start and holds nothing. For tests that are not about payments. */
export const stubPreAuth: PreAuth = {
  async hold() {
    return { ok: true, reference: null };
  },
  async release() {},
};

const holder = globalThis as unknown as { __emspPreAuthOverride?: PreAuth };

/** The hook in use: card holds on the network's Stripe account (demo: none). */
export function preAuth(): PreAuth {
  return holder.__emspPreAuthOverride ?? paymentsPreAuth();
}

/** Tests only: use `hook` instead, or go back to the stub with undefined. */
export function setPreAuthForTests(hook: PreAuth | undefined) {
  holder.__emspPreAuthOverride = hook;
}
