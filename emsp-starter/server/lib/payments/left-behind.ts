import "server-only";
import type { PaymentDeps } from "./registry";
import { ENDED_START_WAIT_MS, endedWithoutSession, nowOf } from "./settle";
import type { Payment } from "./store";

/**
 * A read-only report of the payments a start left behind: the rows the payment sweep
 * takes (lib/payments/settle.ts, queueLeftBehind and endPendingLeftBehind), listed for
 * an operator who wants to see them, or to release one by hand. It reads the payments,
 * their commands and CDRs, and changes nothing: no write, no request to Stripe.
 *
 * A row is a payment whose START_SESSION command has ended (any final state) with no
 * session linked and no CDR, and that is either
 *
 * - `held` with no release queued (the release write was lost), or
 * - `held` and queued by the sweep with a reason, not released yet (Stripe has not
 *   answered the cancellation), or
 * - still `pending` (the hold was never recorded; one may be on the card), marked by
 *   the sweep with a reason or not yet.
 *
 * A held payment past its hold's expiry is left out: the card network has dropped the
 * hold by then, and the sweep marks the payment expired instead of releasing it.
 *
 * It reads at most LEFT_BEHIND_LIMIT held and LEFT_BEHIND_LIMIT pending payments,
 * oldest first (one pass of the sweep reads as many), with one command and one CDR
 * read for each. With more than that in either state, later ones are not looked at.
 */
export const LEFT_BEHIND_LIMIT = 100;

export type LeftBehindRow = {
  paymentId: string;
  commandId: string;
  status: "held" | "pending";
  commandStatus: string;
  /** When the start ended, and how long ago, in whole seconds. */
  finishedAt: string;
  ageSeconds: number;
  /** Stripe's PaymentIntent ID, when the payment has one. Not card data. */
  paymentIntentId: string | null;
  currency: string;
  /** Minor units: what the card network authorised (0 while pending), and the hold asked. */
  authorizedAmount: number;
  holdAmount: number;
  /**
   * - `waiting`: the sweep takes it once the start ended ENDED_START_WAIT_MS ago.
   * - `due`: the next pass of the sweep takes it.
   * - `queued`: the sweep marked it with its reason (a held payment's release is
   *   queued); Stripe has not confirmed the cancellation yet.
   */
  sweep: "waiting" | "due" | "queued";
};

export async function listLeftBehind(
  deps: Pick<PaymentDeps, "payments" | "commands" | "sessions" | "now">,
  { limit = LEFT_BEHIND_LIMIT } = {},
): Promise<LeftBehindRow[]> {
  const now = nowOf(deps);
  const rows: LeftBehindRow[] = [];
  const add = async (p: Payment) => {
    if (p.cdrId) return;
    // Marked by the sweep with its reason: held and queued for release, or pending
    // with its cancellation not confirmed by Stripe yet.
    const queued = !!p.releaseReason;
    if (p.status === "held" && p.releaseAfter && !queued) return;
    if (
      p.status === "held" &&
      p.holdExpiresAt &&
      Date.parse(p.holdExpiresAt) <= now.getTime()
    )
      return;
    const c = await deps.commands.get(p.commandId);
    if (!endedWithoutSession(c, now, 0)) return;
    if ((await deps.sessions.findCdrsByCommand(p.commandId)).length) return;
    const age = now.getTime() - Date.parse(c.finishedAt!);
    rows.push({
      paymentId: p.id,
      commandId: p.commandId,
      status: p.status as "held" | "pending",
      commandStatus: c.status,
      finishedAt: c.finishedAt!,
      ageSeconds: Math.floor(age / 1000),
      paymentIntentId: p.paymentIntentId,
      currency: p.currency,
      authorizedAmount: p.authorizedAmount,
      holdAmount: p.holdAmount,
      sweep: queued ? "queued" : age >= ENDED_START_WAIT_MS ? "due" : "waiting",
    });
  };
  for (const p of await deps.payments.listHeld(limit)) await add(p);
  for (const p of await deps.payments.listPending(now.toISOString(), limit))
    await add(p);
  return rows.sort((a, b) => b.ageSeconds - a.ageSeconds);
}
