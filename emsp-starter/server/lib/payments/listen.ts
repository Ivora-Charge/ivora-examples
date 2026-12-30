import "server-only";
import type { CommandDeps } from "@/lib/commands/manage";
import { sessionOwner } from "@/lib/sessions/owner";
import { onSessionEvent } from "@/lib/sessions/events";
import { paymentDeps, type PaymentDeps } from "./registry";
import { keepHoldForSession, maybeIncrement, settleCdr } from "./settle";
import { guestDeps } from "@/lib/guests/deps";
import { onGuestSession } from "@/lib/guests/limit-stop";

/**
 * Connects payments to the Sessions module's events, in this server process:
 *
 * - `cdr.received`: settle the payment of the CDR's start (capture, release, or review).
 * - any session event: the start's session came, so its hold is no longer queued for
 *   release.
 * - `session.updated`: with incremental authorization on, raise the hold of a long
 *   session before its cost reaches the hold; for a guest, ask the charger to stop near
 *   the hold or at the session limit.
 *
 * Events are not queued, so the cron route also sweeps held payments (sweepPayments).
 * Called by the routes that receive or pull sessions and CDRs; installing twice does
 * nothing.
 */
const holder = globalThis as unknown as { __emspPaymentsListening?: boolean };

export function commandDepsOf(deps: PaymentDeps): CommandDeps {
  return {
    commands: deps.commands,
    peers: deps.peers,
    tokens: deps.tokens,
    locations: deps.locations,
    sessionOwner: sessionOwner(deps.sessions),
  };
}

export function installPaymentListeners(
  deps: () => PaymentDeps = () => paymentDeps("payments"),
): () => void {
  if (holder.__emspPaymentsListening) return () => undefined;
  holder.__emspPaymentsListening = true;
  const off = onSessionEvent(async (event) => {
    if (event.type === "cdr.received") await settleCdr(event.cdr, deps());
    else {
      const d = deps();
      await keepHoldForSession(event.session, d);
      if (event.type === "session.updated") {
        await maybeIncrement(event.session, d, () => commandDepsOf(d));
        // A guest's hold is never raised: its session is stopped near the hold or at
        // its session limit instead (lib/guests/limit-stop.ts).
        await onGuestSession(event.session, guestDeps(d));
      }
    }
  });
  return () => {
    off();
    holder.__emspPaymentsListening = false;
  };
}
