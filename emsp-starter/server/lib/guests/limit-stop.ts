import "server-only";
import { stopSession } from "@/lib/commands/manage";
import { cdrAmount } from "@/lib/payments/money";
import { audit, nowOf } from "@/lib/payments/settle";
import type { Payment } from "@/lib/payments/store";
import type { StoredSession } from "@/lib/sessions/store";
import { logText } from "@/lib/server/log-error";
import { guestCommandDeps, type GuestStartDeps } from "./deps";
import { HOLD_LIMIT_REASON, SESSION_LIMIT_REASON } from "./reasons";
import { estimateCost } from "./price";
import { isGuestRef } from "./ref";
import { A7_RULE, STOP_AT_PERCENT } from "./wording";

/**
 * Stopping a guest session (decision 6; Amendment 1, sections 3 and 8). A guest's hold
 * is never raised. Instead the server asks the charger to stop:
 *
 * - **Stop at the hold**: when the session's cost reaches 90% of H, the payment's
 *   `hold_amount` (the amount the card network authorised: the confirm checks they are
 *   the same). Stop reason `hold_limit_reached`.
 * - **The session limit**, in every mode: when the cost reaches 90% of the payment's
 *   `limit_amount`, and 24 hours after the session started whatever its cost. Stop
 *   reason `session_limit_reached`.
 * - **Which cost**: the one the operator reports on the session (`total_cost`, with VAT
 *   where given), else this server's estimate at the price the guest was shown
 *   (`price_shown`). Under A7 (i) the estimate also stops a Stop at the hold session
 *   that reports no cost; such a session never blocks a card (lib/payments/settle.ts).
 * - **A stop is a request.** STOP_SESSION goes with the request ID
 *   `guest-stop:<payment>:<n>`. If the session is still running STOP_REPEAT_MS later,
 *   it is asked again, STOP_TRIES times in all; after that the payment records that the
 *   session did not stop (audited once), for a person.
 *
 * Checked on every session update (lib/payments/listen.ts) and by the minute sweep, so
 * a session that sends nothing is still stopped at 24 hours.
 */
export const SESSION_MAX_MS = 24 * 60 * 60_000;
export const STOP_REPEAT_MS = 5 * 60_000;
export const STOP_TRIES = 3;
export { HOLD_LIMIT_REASON, SESSION_LIMIT_REASON };
export const NOT_STOPPED_ERROR =
  "The session did not stop after three stop requests";

const RUNNING = ["ACTIVE", "PENDING"];

/** The session's cost so far: reported by the operator, else estimated. */
export function guestCost(
  p: Pick<Payment, "currency">,
  shown: Record<string, unknown> | null,
  s: StoredSession,
  now: Date,
): { minor: number; reported: boolean } | null {
  const session = s.session;
  if (session.total_cost && session.currency === p.currency)
    return {
      minor: cdrAmount(session.total_cost, session.currency).minor,
      reported: true,
    };
  const estimate = estimateCost(shown, session, now);
  return estimate === null ? null : { minor: estimate, reported: false };
}

/** Why a guest session must be stopped now, or null. */
export function stopReasonFor(
  p: Pick<Payment, "settlementMode" | "holdAmount" | "limitAmount">,
  cost: { minor: number; reported: boolean } | null,
  startedAt: string,
  now: Date,
  rule = A7_RULE,
): string | null {
  const started = Date.parse(startedAt);
  if (!Number.isNaN(started) && now.getTime() - started >= SESSION_MAX_MS)
    return SESSION_LIMIT_REASON;
  if (!cost) return null;
  if (p.limitAmount !== null && cost.minor * 100 >= p.limitAmount * 90)
    return SESSION_LIMIT_REASON;
  if (
    p.settlementMode === "stop_at_hold" &&
    (cost.reported || rule === "estimate") &&
    cost.minor * 100 >= p.holdAmount * STOP_AT_PERCENT
  )
    return HOLD_LIMIT_REASON;
  return null;
}

/** The session of a guest payment's start, newest version. */
async function sessionOf(
  p: Payment,
  deps: GuestStartDeps,
): Promise<StoredSession | null> {
  const c = await deps.commands.get(p.commandId);
  if (!c?.sessionId) return null;
  const all = await deps.sessions.findSessions(c.peerId, c.sessionId);
  return (
    all.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ??
    null
  );
}

/**
 * Checks one held guest payment's running session and asks the charger to stop it when
 * a limit is reached (see the file comment). True when a STOP_SESSION was asked now.
 */
export async function checkGuestLimits(
  p: Payment,
  deps: GuestStartDeps,
  stored?: StoredSession,
): Promise<boolean> {
  if (p.status !== "held" || !p.settlementMode || !isGuestRef(p.driverRef))
    return false;
  const s = stored ?? (await sessionOf(p, deps));
  if (!s || !RUNNING.includes(s.session.status)) return false;
  const c = await deps.commands.get(p.commandId);
  if (!c || c.sessionId !== s.session.id || c.peerId !== s.peerId) return false;
  const now = nowOf(deps);
  let reason = p.stopReason;
  if (!reason) {
    const charge = await deps.guests.getChargeById(p.commandId);
    const cost = guestCost(p, charge?.priceShown ?? null, s, now);
    reason = stopReasonFor(p, cost, s.session.start_date_time, now);
    if (!reason) return false;
    const marked = await deps.payments.transition(
      p.id,
      ["held"],
      { stopReason: reason },
      now.toISOString(),
    );
    if (marked) {
      await audit(deps, "payment.stop_requested", marked, {
        reason,
        cost: cost?.minor ?? null,
        cost_reported: cost?.reported ?? null,
      });
      await deps.sessions.setStopReason(s.id, reason, now.toISOString());
    }
    p = marked ?? p;
    reason = marked?.stopReason ?? reason;
  }
  // The tries so far: one STOP_SESSION per request ID.
  const tries = [];
  for (let n = 1; n <= STOP_TRIES; n++) {
    const t = await deps.commands.findByRequest(
      p.driverRef,
      "STOP_SESSION",
      `guest-stop:${p.id}:${n}`,
    );
    if (!t) break;
    tries.push(t);
  }
  const last = tries[tries.length - 1];
  if (last && now.getTime() - Date.parse(last.createdAt) < STOP_REPEAT_MS)
    return false;
  if (tries.length >= STOP_TRIES) {
    if (p.error !== NOT_STOPPED_ERROR) {
      const flagged = await deps.payments.transition(
        p.id,
        ["held"],
        { error: NOT_STOPPED_ERROR },
        now.toISOString(),
      );
      if (flagged)
        await audit(deps, "payment.stop_not_effective", flagged, {
          reason,
          tries: tries.length,
        });
    }
    return false;
  }
  try {
    await stopSession(
      {
        driverRef: p.driverRef,
        requestId: `guest-stop:${p.id}:${tries.length + 1}`,
        peerId: s.peerId,
        sessionId: s.session.id,
      },
      { ...guestCommandDeps(deps), actor: "payments" },
    );
    return true;
  } catch (e) {
    console.error(
      `Stopping guest session of payment ${p.id} failed: ${logText(e)}`,
    );
    return false;
  }
}

/** For the session listener: a guest session's update. */
export async function onGuestSession(
  stored: StoredSession,
  deps: GuestStartDeps,
): Promise<void> {
  if (!stored.commandId) return;
  const p = await deps.payments.getByCommand(stored.commandId);
  if (!p || !p.settlementMode) return;
  await checkGuestLimits(p, deps, stored);
}
