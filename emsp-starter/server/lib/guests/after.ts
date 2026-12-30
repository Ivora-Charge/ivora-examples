import "server-only";
import {
  CommandError,
  guestCommandView,
  checkRequestId,
  stopSession,
} from "@/lib/commands/manage";
import type { Command } from "@/lib/commands/store";
import {
  cdrOfStart,
  placeOf,
  receiptView,
  sessionOfStart,
  sessionView,
  stopCodeOf,
} from "@/lib/driver-app/charges";
import { advanceDemoCharge } from "@/lib/driver-app/demo-charging";
import { adapterFor } from "@/lib/live-data/registry";
import { sessionLive } from "@/lib/live-data/live";
import {
  underReviewForDriver,
  type Payment,
  type RestCharge,
} from "@/lib/payments/store";
import { guestShortfallText } from "@/lib/receipts/guest";
import { isDemo } from "@/lib/server/demo";
import { rateLimit } from "@/lib/server/rate-limit";
import type { StoredSession } from "@/lib/sessions/store";
import { guestCommandDeps, type GuestStartDeps } from "./deps";
import { guestCost } from "./limit-stop";
import { guestChargeView } from "./start";
import type { GuestCharge } from "./store";

/**
 * A guest charge after its start: its session, its stop and its receipt, for the guest
 * on its device and for the holder of its link alike (lib/guests/access.ts decides who
 * may). Amounts are minor units; nothing here computes what was charged: it is the
 * payment's own figures.
 */

/** The short reference of a charge, as the guest and support name it: `3F9A-2C71`. */
export function chargeReference(commandId: string): string {
  const v = commandId.replace(/-/g, "").slice(0, 8).toUpperCase();
  return `${v.slice(0, 4)}-${v.slice(4)}`;
}

/**
 * The second charge as a guest sees it: its amount, whether it is still being made,
 * was paid or was not, and what was refunded from it. Never Stripe's code or IDs.
 */
export function guestRestView(rest: RestCharge | null) {
  return (
    rest && {
      amount: rest.amount,
      status: rest.status,
      charged: rest.status === "succeeded" ? rest.amount : 0,
      refunded: rest.refundedAmount,
    }
  );
}

/**
 * What a guest or a link holder sees of the payment: the mode and the limit fixed at
 * the start, both charges (the hold's, and the second charge of Charge the rest where
 * the bill was above the hold; null without one), what the card paid in all, and a
 * shortfall in the guest's words.
 */
export function guestPaymentView(p: Payment, rest: RestCharge | null = null) {
  const second = guestRestView(rest);
  return {
    status: p.status,
    currency: p.currency,
    holdAmount: p.holdAmount,
    authorizedAmount: p.authorizedAmount,
    capturedAmount: p.capturedAmount,
    refundedAmount: p.refundedAmount,
    /** Both charges together. */
    totalCharged: p.capturedAmount + (second?.charged ?? 0),
    totalRefunded: p.refundedAmount + (second?.refunded ?? 0),
    sessionCost: p.cdrAmount,
    settlementMode: p.settlementMode,
    limitAmount: p.limitAmount,
    charges: {
      hold: {
        held: p.authorizedAmount,
        charged: p.capturedAmount,
        refunded: p.refundedAmount,
      },
      rest: second,
    },
    shortfall: p.shortfallAmount
      ? {
          amount: p.shortfallAmount,
          reason: p.shortfallReason,
          text: guestShortfallText(p),
        }
      : null,
    stopCode: stopCodeOf(p.stopReason),
    underReview: underReviewForDriver(p),
    demo: isDemo(),
  };
}

/**
 * The session's cost so far, in the hold's currency: the operator's where it reports
 * one, else this server's estimate at the listed price, said to be one. An operator may
 * send its cost only with the completed session, so a running one may have none.
 */
function costView(
  p: Payment,
  charge: GuestCharge,
  s: StoredSession,
  now: Date,
) {
  const end = s.session.end_date_time ?? s.completedAt;
  const cost = guestCost(p, charge.priceShown, s, end ? new Date(end) : now);
  return (
    cost && {
      amount: cost.minor,
      currency: p.currency,
      reported: cost.reported,
    }
  );
}

/** A Charge the rest payment's second charge; null in the other modes. */
const restOf = (
  p: Payment,
  deps: GuestStartDeps,
): Promise<RestCharge | null> =>
  p.settlementMode === "charge_rest"
    ? deps.payments.getRest(p.id)
    : Promise.resolve(null);

async function startOf(
  charge: GuestCharge,
  deps: GuestStartDeps,
): Promise<Command> {
  const c = await deps.commands.get(charge.commandId);
  if (!c) throw new Error("A guest charge has no command.");
  return c;
}

/** The charge's page while it runs: GET …/session. */
export async function guestSessionAnswer(
  charge: GuestCharge,
  via: "device" | "link",
  deps: GuestStartDeps,
) {
  let c = await startOf(charge, deps);
  await advanceDemoCharge(c, deps);
  c = await startOf(charge, deps);
  const s = await sessionOfStart(c, deps.sessions);
  const p = await deps.payments.getByCommand(c.id);
  const live = s
    ? await sessionLive(s.id, c.driverRef, {
        sessions: deps.sessions,
        adapterFor: (peerId) => adapterFor(peerId),
      })
    : null;
  const view = s && sessionView(s);
  const cdr = await cdrOfStart(c, deps.sessions);
  const { hasEmail, ...state } = await guestChargeView(charge, deps);
  return {
    charge: {
      ...state,
      reference: chargeReference(c.id),
      // The address and whether there is one are the device's business only.
      ...(via === "device" ? { hasEmail } : {}),
    },
    via,
    session: view,
    live: live?.live ?? {},
    liveSource: live?.source ?? null,
    cost: s && p ? costView(p, charge, s, deps.now?.() ?? new Date()) : null,
    payment: p && guestPaymentView(p, await restOf(p, deps)),
    stop: {
      allowed: !!view?.open,
      requested: stopCodeOf(p?.stopReason ?? s?.stopReason),
    },
    receipt: !!p && p.cdrId !== null && !!cdr,
    place: await placeOf(c, deps.locations),
    demo: isDemo(),
  };
}

export type AfterRefusal = {
  ok: false;
  status: number;
  code: string;
  message: string;
};

const refuse = (
  status: number,
  code: string,
  message: string,
): AfterRefusal => ({ ok: false, status, code, message });

/** Request IDs the server uses for its own stops: never taken from a request. */
const RESERVED_REQUEST_ID = /^(guest|admin)-stop:/i;

/** New STOP_SESSION requests a charge's guest and link may make in ten minutes. */
export const GUEST_STOPS_PER_WINDOW = 6;
const stops = rateLimit({
  limit: GUEST_STOPS_PER_WINDOW,
  windowMs: 10 * 60_000,
});
export const resetGuestStopLimitForTests = () => stops.reset();

/**
 * STOP_SESSION for the charge's own running session. The same request ID again answers
 * with the stop it made.
 */
export async function stopGuestCharge(
  charge: GuestCharge,
  requestId: string,
  deps: GuestStartDeps,
  actor: string,
) {
  let id: string;
  try {
    id = checkRequestId(requestId);
  } catch (e) {
    return refuse(400, "invalid", (e as Error).message);
  }
  if (RESERVED_REQUEST_ID.test(id))
    return refuse(400, "invalid", "Use another request ID.");
  const c = await startOf(charge, deps);
  const cmdDeps = { ...guestCommandDeps(deps), actor };
  const taken = await deps.commands.findByRequest(
    c.driverRef,
    "STOP_SESSION",
    id,
  );
  if (taken) {
    if (taken.peerId !== c.peerId || taken.sessionId !== c.sessionId)
      return refuse(
        409,
        "reused_request",
        "This request ID was already used for another charge.",
      );
    return {
      ok: true as const,
      state: "replayed" as const,
      command: await guestCommandView(taken, cmdDeps),
    };
  }
  const s = await sessionOfStart(c, deps.sessions);
  if (!c.sessionId || !s)
    return refuse(
      409,
      "not_started",
      "The session has not started yet. Try again in a moment.",
    );
  if (!sessionView(s).open)
    return refuse(409, "not_running", "This charge is not running any more.");
  const wait = stops.check(c.id);
  if (wait !== null)
    return refuse(
      429,
      "limit",
      "Too many stop requests for this charge. You can also stop at the charger.",
    );
  try {
    const outcome = await stopSession(
      {
        driverRef: c.driverRef,
        requestId: id,
        peerId: c.peerId,
        sessionId: c.sessionId,
      },
      cmdDeps,
    );
    return { ok: true as const, ...outcome };
  } catch (e) {
    if (e instanceof CommandError)
      return refuse(e.httpStatus, "not_stopped", e.message);
    throw e;
  }
}

/** The receipt of a settled charge, from its CDR; null while there is none. */
export async function guestReceipt(charge: GuestCharge, deps: GuestStartDeps) {
  const c = await startOf(charge, deps);
  const [p, cdr] = await Promise.all([
    deps.payments.getByCommand(c.id),
    cdrOfStart(c, deps.sessions),
  ]);
  if (!p || !cdr || p.cdrId === null) return null;
  const view = guestPaymentView(p, await restOf(p, deps));
  return {
    cdr: cdr.cdr,
    view: {
      ...receiptView(c, p, cdr.cdr, cdr.id),
      reference: chargeReference(c.id),
      settlementMode: view.settlementMode,
      limitAmount: view.limitAmount,
      charges: view.charges,
      totalCharged: view.totalCharged,
      totalRefunded: view.totalRefunded,
      shortfallReason: p.shortfallReason,
      shortfallText: guestShortfallText(p),
      // A receipt's figures are the operator's bill, never this server's estimate.
      costSource: "bill" as const,
    },
  };
}
