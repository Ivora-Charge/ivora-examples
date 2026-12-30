import "server-only";
import {
  checkRequestId,
  claimGuestStart,
  CommandError,
  commandsReceiver,
  endGuestStart,
  guestCommandView,
  sendGuestStart,
  startTarget,
  type CommandView,
} from "@/lib/commands/manage";
import type { HoldCode } from "@/lib/commands/pre-auth";
import type { Command } from "@/lib/commands/store";
import { parseLocationAppId } from "@/lib/locations/search";
import type { Peer } from "@/lib/ocpi/store";
import {
  CARD_CLAIM_MS,
  CARD_PAGE_MS,
  endCardStep,
  openCardStep,
  placeName,
  readCardStep,
  reopenCardStep,
  type CardStepKind,
  type CardStepOpened,
} from "@/lib/payments/card-step";
import {
  DEFAULT_HOLD_DAYS,
  holdExpiry,
  sweepIsRecent,
} from "@/lib/payments/hold";
import { audit, nowOf } from "@/lib/payments/settle";
import type { Payment } from "@/lib/payments/store";
import { chargeOf, type PaymentIntent } from "@/lib/payments/stripe";
import { config } from "@/lib/server/config";
import { isDemo } from "@/lib/server/demo";
import { logText } from "@/lib/server/log-error";
import { GUEST_LIMITS, limitRefusal } from "./limits";
import { sendFirstLinkEmail } from "./email";
import { guestPrice, priceShown } from "./price";
import { guestRef, isUuid } from "./ref";
import { keyedHash } from "./secret";
import { guestChargingOn, REST_CHARGE_BUILT } from "./settings";
import type { GuestCharge, GuestSettings } from "./store";
import {
  CARD_NOT_SAVED,
  ceilingWording,
  restWording,
  stopWording,
} from "./wording";
import {
  AGREEMENT_DAYS,
  AGREEMENT_VERSION,
  agreementText,
  restDeadline,
} from "./agreement";
import { brand } from "@/brand";
import { formatMinorAmount } from "@/lib/locations/pricing";
import {
  createGuestCharge,
  endGuestToken,
  guestTokenPlan,
  pushGuestTokenBeforeStart,
} from "./token";
import { guestCommandDeps, guestDeps, type GuestStartDeps } from "./deps";
import { checkGuestLimits } from "./limit-stop";

/**
 * The guest start and its card step (design/guest-charging/README.md, "The card step"
 * and "Start states"; Amendment 1 sections 11 and 12; Amendment 1a section 1).
 *
 * **Two steps, one start.**
 *
 * 1. `startGuestCharge`: every check of an account's start, guest charging on with a
 *    saved mode, the mode and limit the guest was shown, in Charge the rest the
 *    agreement the guest ticked (its current version; recorded with the charge, with
 *    the time and the maximum later charge) and the network's terms address set,
 *    payments set up and the sweep fresh, blocks and the
 *    limits (counted in the database), no open charge on this device, a published price
 *    pulled just before, and a Tokens Receiver where the token must be pushed. Then the
 *    command is claimed (`claimed`, deadline the 10-minute card page and a minute's
 *    grace), the charge made with its one-time token, the payment inserted (`pending`,
 *    with the mode and the limit), and the card step opened. The same request ID
 *    replays it; a guest with an open start gets that one (`busy`).
 * 2. `confirmCardStep`, from whichever comes first, the webhook, the app after its
 *    return, or the minute sweep, trusting only what it reads from Stripe: a
 *    `requires_capture`, manual-capture PaymentIntent for exactly the payment's amount
 *    and currency with its two IDs, a card that is not blocked, the command still
 *    `claimed` and inside its deadline, the sweep fresh, the location published and its
 *    CPO trusted; in Charge the rest also a Customer with the card saved on it for a
 *    later charge. Then payment `pending` → `held` (in Charge the rest with the
 *    Customer and the deadline of the saved card); with the hold recorded, the token's
 *    push before the start where the charge needs one (the start waits for it); the
 *    checks again; and `claimed` → `sending`, whose one winner sends START_SESSION once.
 *    A retry that finds `held` and `claimed` carries on from there.
 * 3. **Ending a card step**: a failed check, the guest's cancel, three declines or the
 *    10 minutes end the start `claimed` → `hold_failed`, sending nothing; only the
 *    winner of that compare-and-swap closes the card step on Stripe and cancels a hold
 *    (the release hook, lib/payments/card-step.ts). A hold that comes after the end is
 *    cancelled by the webhook's orphan rule. The payment of a card step that never
 *    authorised ends `failed`, so retention keeps its 7-day promise.
 *
 * Demo mode places no hold on any card: its card step is a labelled demo one (Approve,
 * Decline, Bank check, Leave) and nothing leaves the server.
 */

export { guestCommandDeps, guestDeps, type GuestStartDeps };

/** A refusal before anything is created. */
export type StartRefusal = {
  ok: false;
  status: number;
  code: string;
  message: string;
};

const refuse = (
  status: number,
  code: string,
  message: string,
): StartRefusal => ({ ok: false, status, code, message });

/** What the guest sees of its charge while it starts. */
export type GuestChargeView = {
  id: string;
  createdAt: string;
  /**
   * - `card_step`: the card page is open (or the hold is being checked);
   * - `starting`: held, START_SESSION sent, waiting for the charger;
   * - `started`: the charger accepted it;
   * - `ended`: the start ended without charging; see `endReason` and `command`.
   */
  state: "card_step" | "starting" | "started" | "ended";
  /** When the card page closes. */
  cardStepEndsAt: string;
  declines: number;
  endReason: string | null;
  hasEmail: boolean;
  command: CommandView | null;
  payment: {
    status: Payment["status"];
    holdAmount: number;
    currency: string;
    settlementMode: Payment["settlementMode"];
    limitAmount: number | null;
  } | null;
};

/** The view of one charge, read now. */
export async function guestChargeView(
  charge: GuestCharge,
  deps: GuestStartDeps,
): Promise<GuestChargeView> {
  const c = await deps.commands.get(charge.commandId);
  const p = await deps.payments.getByCommand(charge.commandId);
  const state: GuestChargeView["state"] = !c
    ? "ended"
    : c.status === "claimed"
      ? "card_step"
      : c.status === "sending" || c.status === "accepted"
        ? "starting"
        : c.status === "succeeded"
          ? "started"
          : "ended";
  return {
    id: charge.commandId,
    createdAt: charge.createdAt,
    state,
    cardStepEndsAt: new Date(
      Date.parse(charge.createdAt) + CARD_PAGE_MS,
    ).toISOString(),
    declines: charge.declines,
    endReason: charge.endReason,
    hasEmail: charge.email !== null,
    command: c ? await guestCommandView(c, guestCommandDeps(deps)) : null,
    payment: p
      ? {
          status: p.status,
          holdAmount: p.holdAmount,
          currency: p.currency,
          settlementMode: p.settlementMode,
          limitAmount: p.limitAmount,
        }
      : null,
  };
}

/** The keyed hash a card's fingerprint is stored as (180 days), and blocked by. */
export const fingerprintHash = (fingerprint: string) =>
  keyedHash("guest card v1", fingerprint);

const EMAIL =
  /^[^\s@<>()",;:\\[\]]{1,64}@[A-Za-z0-9.-]{1,180}\.[A-Za-z]{2,24}$/;

/** A typed email, trimmed, or null; "invalid" when it cannot be an address. */
export function guestEmail(v: unknown): string | null | "invalid" {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") return "invalid";
  const e = v.trim();
  if (!e) return null;
  return e.length >= 3 && e.length <= 254 && EMAIL.test(e) ? e : "invalid";
}

/** The peer guestTokenPlan reads in demo mode, where nothing is pushed. */
const DEMO_TOKEN_PEER = {
  roles: [],
  hubPushMode: "per_party",
  guestTokenPush: false,
  guestTokenType: "AD_HOC_USER",
} as unknown as Peer;

const RUNNING_SESSION = ["ACTIVE", "PENDING", "RESERVATION"];

/**
 * The guest's charge that is still open: a card step or a start in progress (the
 * one-open-start rule of the commands covers those too), or a running session. A
 * finished session whose CDR has not come does not count.
 */
async function openCharge(
  guestId: string,
  deps: GuestStartDeps,
  except?: string,
): Promise<GuestCharge | null> {
  for (const charge of await deps.guests.listCharges(guestId, 5)) {
    if (charge.commandId === except) continue;
    const c = await deps.commands.get(charge.commandId);
    if (!c) continue;
    if (["claimed", "sending", "accepted"].includes(c.status)) return charge;
    if (c.status !== "succeeded" || !c.sessionId) continue;
    const sessions = await deps.sessions.findSessions(c.peerId, c.sessionId);
    const newest = sessions.sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    )[0];
    if (newest && RUNNING_SESSION.includes(newest.session.status))
      return charge;
  }
  return null;
}

export type StartInput = {
  guestId: string;
  requestId: string;
  locationId: string;
  evseUid: string;
  connectorId: string;
  email?: unknown;
  /** The mode and the session limit's multiple the guest was shown. */
  shown: { mode: unknown; limitMultiple: unknown };
  /**
   * Charge the rest: the agreement the guest ticked, `{ version, agreed: true }`, with
   * the version the quote gave. Ignored in the other modes.
   */
  agreement?: unknown;
  /** Checkout on the web, the PaymentSheet on phones. */
  kind: CardStepKind;
  /** The keyed hash of the client's trusted address; null without one. */
  clientHash: string | null;
};

export type StartResult =
  | {
      ok: true;
      state: "created" | "replayed" | "busy";
      charge: GuestChargeView;
      /** What the app opens: null when the card step is over (or not open now). */
      cardStep: CardStepOpened | { kind: "demo" } | null;
    }
  | StartRefusal;

async function viewOf(
  commandId: string,
  deps: GuestStartDeps,
): Promise<GuestChargeView | null> {
  const charge = await deps.guests.getChargeById(commandId);
  return charge ? guestChargeView(charge, deps) : null;
}

/** The answer for a start that exists already: its view and its card step, if open. */
async function existing(
  state: "replayed" | "busy",
  command: Pick<Command, "id" | "status">,
  deps: GuestStartDeps,
): Promise<StartResult> {
  const charge = await deps.guests.getChargeById(command.id);
  if (!charge)
    return refuse(409, "busy", "A charge is already being started here.");
  const view = await guestChargeView(charge, deps);
  const open = view.state === "card_step" && view.payment?.status === "pending";
  return {
    ok: true,
    state,
    charge: view,
    cardStep: !open
      ? null
      : isDemo()
        ? { kind: "demo" }
        : charge.cardStepId
          ? await reopenCardStep(charge.cardStepId, deps)
          : null,
  };
}

/** The first step of a guest start. See the file comment. */
export async function startGuestCharge(
  input: StartInput,
  deps: GuestStartDeps,
): Promise<StartResult> {
  const now = nowOf(deps);
  if (!(await guestChargingOn(deps.guests)))
    return refuse(404, "off", "Not found.");
  let reqId: string;
  try {
    reqId = checkRequestId(input.requestId);
  } catch (e) {
    return refuse(400, "invalid", (e as Error).message);
  }
  const key = parseLocationAppId(String(input.locationId ?? "").trim());
  const evseUid = String(input.evseUid ?? "").trim();
  const connectorId = String(input.connectorId ?? "").trim();
  if (!key) return refuse(404, "not_found", "Unknown location.");
  if (!evseUid || !connectorId)
    return refuse(400, "invalid", "Choose the charger and its connector.");
  const email = guestEmail(input.email);
  if (email === "invalid")
    return refuse(400, "invalid", "Check the email address.");
  const ref = guestRef(input.guestId);

  // A retry of a request already taken gets it back, before any other check.
  const again = await deps.commands.findByRequest(ref, "START_SESSION", reqId);
  if (again) {
    if (
      again.peerId !== key.peerId ||
      again.locationId?.toLowerCase() !== key.id.toLowerCase() ||
      again.evseUid?.toLowerCase() !== evseUid.toLowerCase() ||
      again.connectorId?.toLowerCase() !== connectorId.toLowerCase()
    )
      return refuse(
        409,
        "reused_request",
        "This request ID was already used for another charge.",
      );
    return existing("replayed", again, deps);
  }

  // The mode: saved, available, and what the guest was shown (Amendment 1, section 11).
  const settings = await deps.guests.getSettings();
  const mode = settings.settlementMode;
  if (!mode) return refuse(404, "off", "Not found.");
  if (mode === "charge_rest" && !REST_CHARGE_BUILT)
    return refuse(
      409,
      "mode_not_available",
      "Charging without an account is not available right now.",
    );
  if (
    input.shown?.mode !== mode ||
    input.shown?.limitMultiple !== settings.limitMultiple
  )
    return refuse(
      409,
      "settings_changed",
      "The network's terms for this charge changed. Check them again.",
    );
  // Charge the rest: no start without the guest's agreement to the later charge and
  // the saved card, in the wording this server has now (Amendment 1, section 4).
  if (mode === "charge_rest") {
    const termsMissing = restNotSetUp();
    if (termsMissing) return termsMissing;
    const a = input.agreement as
      { version?: unknown; agreed?: unknown } | null | undefined;
    if (!a || typeof a !== "object" || a.agreed !== true)
      return refuse(
        400,
        "agreement_required",
        "Tick the box to agree to the later charge before you continue.",
      );
    if (a.version !== AGREEMENT_VERSION)
      return refuse(
        409,
        "settings_changed",
        "The network's terms for this charge changed. Check them again.",
      );
  }

  const cmdDeps = guestCommandDeps(deps);
  let target;
  try {
    target = await startTarget({ key, evseUid, connectorId }, cmdDeps);
  } catch (e) {
    if (e instanceof CommandError)
      return refuse(e.httpStatus, "not_found", e.message);
    throw e;
  }
  const { peer, location, evse, connector } = target;
  if (!evse || !connector)
    return refuse(400, "invalid", "Choose the charger and its connector.");
  if (peer && !commandsReceiver(peer))
    return refuse(
      409,
      "not_supported",
      "This charger doesn't accept app starts.",
    );

  // Payments: set up, and the sweep running (checked again at the confirm).
  if (!isDemo()) {
    if (!deps.stripe)
      return refuse(
        503,
        "not_set_up",
        "Payments are not set up on this network yet.",
      );
    if (input.kind === "checkout" && !config.driverAppUrl)
      return refuse(
        503,
        "not_set_up",
        "Card payments on the web are not set up on this network yet.",
      );
    if (!(await sweepIsRecent(deps))) {
      console.error(
        "Guest starts refused: the payment sweep (/api/cron/ocpi-sync) has not run in the last 5 minutes",
      );
      return refuse(
        503,
        "paused",
        "Payments are paused on this network right now. Try again later.",
      );
    }
  }

  // Blocks, then the limits, counted in the database.
  const subjects = [
    { kind: "guest" as const, subject: input.guestId.toLowerCase() },
    ...(input.clientHash
      ? [{ kind: "client" as const, subject: input.clientHash }]
      : []),
  ];
  if (await deps.guests.blocked(subjects))
    return refuse(
      403,
      "blocked",
      "Charging without an account is not available to this device. Sign in instead.",
    );
  const limited = limitRefusal(
    await deps.guests.startCounts({
      now: now.toISOString(),
      guestId: input.guestId.toLowerCase(),
      clientHash: input.clientHash,
      peerId: key.peerId,
      locationId: location.id,
      evseUid: evse.uid,
      connectorId: connector.id,
    }),
    input.clientHash !== null,
  );
  if (limited)
    return refuse(
      limited.code === "paused" ? 503 : 429,
      limited.code,
      limited.message,
    );

  // One open charge per guest.
  const open = await openCharge(input.guestId, deps);
  if (open) {
    const c = await deps.commands.get(open.commandId);
    if (c) return existing("busy", c, deps);
  }

  // The token's push before the start needs the peer's Tokens Receiver.
  const plan = guestTokenPlan(peer ?? DEMO_TOKEN_PEER);
  if (
    peer &&
    plan.push &&
    !peer.endpoints.some(
      (e) => e.identifier === "tokens" && e.role === "RECEIVER",
    )
  )
    return refuse(
      409,
      "not_available",
      "Charging without an account is not available at this charger. Sign in instead.",
    );

  // A published price, pulled right before (decision 7).
  const price = await guestPrice(
    {
      peer,
      peerId: key.peerId,
      location,
      evse,
      connector,
      settings: { ...settings, settlementMode: mode },
    },
    deps,
  );
  if ("code" in price)
    return refuse(
      price.code === "price_unconfirmed" ? 503 : 409,
      price.code,
      price.message,
    );

  // The claim: nothing is sent, and nothing is held yet.
  const claimed = await claimGuestStart(
    {
      guestId: input.guestId,
      requestId: reqId,
      peerId: key.peerId,
      target,
      deadlineMs: CARD_CLAIM_MS,
    },
    cmdDeps,
  );
  if (claimed.done)
    return existing(
      claimed.done.state === "created" ? "replayed" : claimed.done.state,
      claimed.done.command,
      deps,
    );
  const c = claimed.command;
  const fail = async (code: HoldCode, reason: string) => {
    await endGuestStart(c, code, reason, cmdDeps);
    return (await viewOf(c.id, deps)) ?? null;
  };

  // A session that started meanwhile on this device still counts.
  const running = await openCharge(input.guestId, deps, c.id);
  if (running) {
    await endGuestStart(
      c,
      "error",
      "This device already has a charge running.",
      cmdDeps,
    );
    const held = await deps.commands.get(running.commandId);
    if (held) return existing("busy", held, deps);
  }

  let charge: GuestCharge;
  try {
    charge = (
      await createGuestCharge(
        {
          guestId: input.guestId,
          commandId: c.id,
          peer: peer ?? DEMO_TOKEN_PEER,
          email,
          priceShown: priceShown(price),
          consentAt: now.toISOString(),
          clientHash: input.clientHash,
          // The agreement record (evidence): its version, when the box was ticked,
          // and the "at most" amount, L − H. The 7 days of the deadline run from here.
          ...(mode === "charge_rest"
            ? {
                agreementVersion: AGREEMENT_VERSION,
                agreedAt: now.toISOString(),
                agreedMaxRest: price.limitAmount - price.holdAmount,
              }
            : {}),
        },
        { tokens: deps.tokens, guests: deps.guests, now: deps.now },
      )
    ).charge;
  } catch (e) {
    console.error(`Making guest charge ${c.id} failed: ${logText(e)}`);
    await endGuestStart(
      c,
      "error",
      "The charge could not be prepared.",
      cmdDeps,
    );
    return refuse(500, "error", "Something went wrong. Try again.");
  }

  const inserted =
    (await deps.payments.insert(
      {
        commandId: c.id,
        driverRef: ref,
        currency: price.currency,
        holdAmount: price.holdAmount,
        paymentMethodId: null,
        settlementMode: price.mode,
        limitAmount: price.limitAmount,
      },
      now.toISOString(),
    )) ?? (await deps.payments.getByCommand(c.id));
  if (!inserted) {
    await fail("error", "The payment could not be prepared.");
    return refuse(500, "error", "Something went wrong. Try again.");
  }
  await audit(deps, "payment.card_step", inserted, {
    amount: price.holdAmount,
    currency: price.currency,
    settlement_mode: price.mode,
    limit_amount: price.limitAmount,
    kind: isDemo() ? "demo" : input.kind,
  });

  if (isDemo())
    return {
      ok: true,
      state: "created",
      charge: await guestChargeView(charge, deps),
      cardStep: { kind: "demo" },
    };

  let opened: CardStepOpened;
  try {
    opened = await openCardStep(
      inserted,
      { kind: input.kind, placeName: placeName(location.name), email },
      deps,
    );
  } catch (e) {
    // Stripe refused or did not answer: nothing can be held for this start. The next
    // tap is a new request.
    console.error(`Opening the card step of ${c.id} failed: ${logText(e)}`);
    const view = await fail(
      "card_step_failed",
      "The card page could not be opened. Nothing was charged. Try again.",
    );
    return view
      ? { ok: true, state: "created", charge: view, cardStep: null }
      : refuse(502, "card_step_failed", "The card page could not be opened.");
  }
  await deps.guests.updateCharge(
    c.id,
    { cardStepId: opened.id },
    nowOf(deps).toISOString(),
  );
  return {
    ok: true,
    state: "created",
    charge: await guestChargeView({ ...charge, cardStepId: opened.id }, deps),
    cardStep: opened,
  };
}

/**
 * Charge the rest needs the network's terms address, which Stripe's card page links to
 * (Amendment 1, section 4): without it the mode is refused, and nothing is created.
 * Demo mode opens no Stripe page.
 */
function restNotSetUp(): StartRefusal | null {
  if (isDemo() || config.guestTermsUrl) return null;
  console.error(
    "Guest starts refused: the settlement mode is Charge the rest and GUEST_TERMS_URL is not set",
  );
  return refuse(
    503,
    "not_set_up",
    "Charging without an account is not set up on this network yet.",
  );
}

/** The Customer a PaymentIntent has, when it has one. */
const customerOf = (pi: PaymentIntent): string | null =>
  typeof pi.customer === "string" && /^cus_[A-Za-z0-9_]+$/.test(pi.customer)
    ? pi.customer
    : null;

/** Why a held start may not go on now; null when it may. */
async function notStartable(
  c: Command,
  deps: GuestStartDeps,
): Promise<string | null> {
  const now = nowOf(deps);
  if (Date.parse(c.deadlineAt) <= now.getTime())
    return "The card was approved too late for this start.";
  if (!isDemo() && !(await sweepIsRecent(deps)))
    return "Payments are paused on this network right now.";
  try {
    await startTarget(
      {
        key: {
          peerId: c.peerId,
          countryCode: c.toCountryCode,
          partyId: c.toPartyId,
          id: c.locationId ?? "",
        },
        evseUid: c.evseUid ?? undefined,
        connectorId: c.connectorId ?? undefined,
      },
      guestCommandDeps(deps),
    );
  } catch (e) {
    if (e instanceof CommandError)
      return "This charger can no longer be started from here.";
    throw e;
  }
  return null;
}

/** Ends a guest start that is still `claimed`; the winner closes its card step. */
async function end(
  c: Command,
  code: HoldCode,
  reason: string,
  deps: GuestStartDeps,
): Promise<boolean> {
  // The command's own audit entry records the end and its code.
  const ended = await endGuestStart(c, code, reason, guestCommandDeps(deps));
  if (!ended) return false;
  // A start that ended with its hold recorded skips endCardStep, which records the
  // reason for a pending one: record it here, once.
  try {
    const charge = await deps.guests.getChargeById(c.id);
    if (charge && !charge.endReason)
      await deps.guests.updateCharge(
        c.id,
        { endReason: code },
        nowOf(deps).toISOString(),
      );
  } catch (e) {
    console.error(`Recording the end reason of ${c.id} failed: ${logText(e)}`);
  }
  return true;
}

/**
 * Whether a payment's hold may back a guest START_SESSION: recorded `held`, with the
 * Stripe PaymentIntent that holds it. Only demo mode's labelled card step holds nothing.
 */
function holdBacksStart(p: Payment | null): p is Payment {
  return !!p && p.status === "held" && (!!p.paymentIntentId || isDemo());
}

/** What is wrong with a hold Stripe reports for this payment; null when it is right. */
export function intentProblem(pi: PaymentIntent, p: Payment): string | null {
  if (pi.status !== "requires_capture") return `Stripe shows ${pi.status}`;
  if (pi.capture_method && !pi.capture_method.startsWith("manual"))
    return "The PaymentIntent is not a manual capture";
  if (pi.amount !== p.holdAmount || pi.amount_capturable !== p.holdAmount)
    return "The amount held is not the hold";
  if (pi.currency.toUpperCase() !== p.currency.toUpperCase())
    return "The currency held is not the hold's";
  if (
    pi.metadata?.payment_id !== p.id ||
    pi.metadata?.command_id !== p.commandId
  )
    return "The PaymentIntent is not this payment's";
  if (p.settlementMode === "charge_rest") {
    // The later charge needs the card saved on a Customer (Amendment 1, section 5).
    const customer = customerOf(pi);
    if (!customer) return "No Customer holds the card for the later charge";
    if (p.stripeCustomerId && p.stripeCustomerId !== customer)
      return "The Customer is not this payment's";
    if (
      typeof pi.payment_method !== "string" ||
      !/^pm_[A-Za-z0-9_]+$/.test(pi.payment_method)
    )
      return "No card is saved for the later charge";
    if (pi.setup_future_usage !== "off_session")
      return "The card is not saved for a later charge";
  }
  return null;
}

export type ConfirmOutcome =
  /** No such guest charge. */
  | "none"
  /** The card step is open: nothing held yet. */
  | "waiting"
  /** Stripe did not answer: asked again later. */
  | "checking"
  /** This call sent START_SESSION. */
  | "started"
  /** The start ended here, sending nothing. */
  | "ended"
  /** Nothing to do: sent or ended already, by this call's rival or earlier. */
  | "done";

/**
 * Confirms a guest card step: the one function the webhook, the app's return and the
 * minute sweep call. See the file comment. Trusts only what it reads from Stripe.
 */
export async function confirmCardStep(
  commandId: string,
  deps: GuestStartDeps,
  source: "webhook" | "return" | "sweep" | "demo",
): Promise<ConfirmOutcome> {
  const charge = await deps.guests.getChargeById(commandId);
  if (!charge) return "none";
  let c = await deps.commands.get(charge.commandId);
  let p = await deps.payments.getByCommand(charge.commandId);
  if (!c || !p) return "none";
  if (c.status !== "claimed") return "done";
  const now = nowOf(deps);

  if (p.status === "pending") {
    if (isDemo()) return "waiting";
    const pageOver =
      now.getTime() >= Date.parse(charge.createdAt) + CARD_PAGE_MS;
    if (!charge.cardStepId) {
      if (pageOver || Date.parse(c.deadlineAt) <= now.getTime())
        return (await end(
          c,
          "card_step_expired",
          "The card page was not completed in time. Nothing was charged.",
          deps,
        ))
          ? "ended"
          : "done";
      return "waiting";
    }
    const read = await readCardStep(charge.cardStepId, deps);
    if (read === "unknown") return "checking";
    const pi = read.pi;
    if (!pi || pi.status !== "requires_capture") {
      // No hold. Still open within its 10 minutes: wait. Otherwise it is over.
      if (read.open && !pageOver) return "waiting";
      if (
        pi &&
        ["processing", "requires_action"].includes(pi.status) &&
        !pageOver
      )
        return "waiting";
      const cancelled = pi?.status === "canceled";
      return (await end(
        c,
        cancelled ? "card_step_cancelled" : "card_step_expired",
        cancelled
          ? "The card step was cancelled. Nothing was charged."
          : "The card page was not completed in time. Nothing was charged.",
        deps,
      ))
        ? "ended"
        : "done";
    }
    // A hold is on the card: check it is ours and right, then that the start may go on.
    // Kept on a start that ends here: the PaymentIntent, so its hold is cancelled, and
    // in Charge the rest the Customer, so the saved card is deleted.
    const keepIntent = async () => {
      const customer =
        p!.settlementMode === "charge_rest" && !p!.stripeCustomerId
          ? customerOf(pi)
          : null;
      if (!p!.paymentIntentId || customer)
        await deps.payments.transition(
          p!.id,
          ["pending"],
          {
            ...(p!.paymentIntentId ? {} : { paymentIntentId: pi.id }),
            ...(customer ? { stripeCustomerId: customer } : {}),
          },
          nowOf(deps).toISOString(),
        );
    };
    const problem = intentProblem(pi, p);
    if (problem) {
      await keepIntent();
      console.error(`Guest card step ${c.id}: ${problem}`);
      return (await end(
        c,
        "error",
        "The payment check failed. Nothing was charged; any hold is released.",
        deps,
      ))
        ? "ended"
        : "done";
    }
    const fp = chargeOf(pi)?.payment_method_details?.card?.fingerprint;
    const fh = fp ? fingerprintHash(fp) : null;
    if (fh && fh !== charge.fingerprintHash)
      await deps.guests.updateCharge(
        c.id,
        { fingerprintHash: fh },
        now.toISOString(),
      );
    if (fh && (await deps.guests.blocked([{ kind: "card", subject: fh }]))) {
      await keepIntent();
      return (await end(
        c,
        "card_blocked",
        "This card cannot be used to charge without an account. The hold is released.",
        deps,
      ))
        ? "ended"
        : "done";
    }
    const why = await notStartable(c, deps);
    if (why) {
      await keepIntent();
      return (await end(
        c,
        "not_startable",
        `${why} The hold is released.`,
        deps,
      ))
        ? "ended"
        : "done";
    }
    const expiresAt = holdExpiry(pi, now);
    const held = await deps.payments.transition(
      p.id,
      ["pending"],
      {
        status: "held",
        paymentIntentId: pi.id,
        authorizedAmount: pi.amount_capturable,
        holdExpiresAt: expiresAt,
        paymentMethodId:
          typeof pi.payment_method === "string" ? pi.payment_method : null,
        // Charge the rest: the Customer the card is saved on, and the deadline of the
        // saved card and the second charge (the earlier of the hold's capture_before
        // and 7 days from the agreement).
        ...(p.settlementMode === "charge_rest"
          ? {
              stripeCustomerId: customerOf(pi),
              restDeadline: restDeadline(
                charge.agreedAt ?? charge.createdAt,
                expiresAt,
              ),
            }
          : {}),
      },
      now.toISOString(),
    );
    if (held)
      await audit(deps, "payment.held", held, {
        amount: held.authorizedAmount,
        currency: held.currency,
        source,
      });
    p = held ?? (await deps.payments.get(p.id));
    if (!p) return "none";
  }
  if (p.status !== "held") return "done";
  return carryOn(charge, p, deps);
}

/** With the hold recorded (`held`) and the start `claimed`: the push, then the send. */
async function carryOn(
  charge: GuestCharge,
  p: Payment,
  deps: GuestStartDeps,
): Promise<ConfirmOutcome> {
  let c = await deps.commands.get(charge.commandId);
  if (!c || c.status !== "claimed") return "done";
  // The hold exists: only now may the token reach a peer.
  if (p.status !== "held") return "done";
  if (!holdBacksStart(p))
    return (await end(
      c,
      "not_startable",
      "No card hold backs this charge, so it was not started.",
      deps,
    ))
      ? "ended"
      : "done";
  const cmdDeps = guestCommandDeps(deps);
  let pushed: { ok: boolean };
  try {
    pushed = await pushGuestTokenBeforeStart(
      { commandId: c.id },
      {
        tokens: deps.tokens,
        guests: deps.guests,
        commands: deps.commands,
        peers: deps.peers,
        now: deps.now,
      },
    );
  } catch (e) {
    console.error(`Guest token push of ${c.id} failed: ${logText(e)}`);
    pushed = { ok: false };
  }
  if (!pushed.ok)
    return (await end(
      c,
      "token_push_failed",
      "We could not prepare this charge, so it was not started. Your hold is being released.",
      deps,
    ))
      ? "ended"
      : "done";
  c = await deps.commands.get(c.id);
  if (!c || c.status !== "claimed") return "done";
  const why = await notStartable(c, deps);
  if (why)
    return (await end(c, "not_startable", `${why} The hold is released.`, deps))
      ? "ended"
      : "done";
  // The push can take a while: the hold may have expired, been released or been
  // captured meanwhile. Send only on the payment as it is now.
  const fresh = await deps.payments.get(p.id);
  if (!holdBacksStart(fresh))
    return (await end(
      c,
      "not_startable",
      "The card hold is no longer in place, so this charge was not started.",
      deps,
    ))
      ? "ended"
      : "done";
  let sent;
  try {
    sent = await sendGuestStart(
      c,
      { tokenId: charge.tokenId, holdRef: p.id },
      cmdDeps,
    );
  } catch (e) {
    if (!(e instanceof CommandError)) throw e;
    return (await end(
      c,
      "not_startable",
      "This charger can no longer be started from here. The hold is released.",
      deps,
    ))
      ? "ended"
      : "done";
  }
  if (sent.outcome === "token")
    return (await end(
      c,
      "not_startable",
      "This charge's token has ended. The hold is released.",
      deps,
    ))
      ? "ended"
      : "done";
  if (sent.outcome === "lost") return "done";
  await deps.guests
    .updateCharge(
      c.id,
      { cardStepEndedAt: nowOf(deps).toISOString() },
      nowOf(deps).toISOString(),
      { ifCardStepOpen: true },
    )
    .catch(() => null);
  // An address typed before the card gets the link, now that the hold exists.
  await sendFirstLinkEmail(c.id, deps);
  return "started";
}

/**
 * Counts one decline at a card step (`payment_intent.payment_failed`, or the demo's
 * Decline). The third closes it: the start ends `card_declined`.
 */
export async function recordCardDecline(
  commandId: string,
  deps: GuestStartDeps,
): Promise<{ declines: number; ended: boolean } | null> {
  const c = await deps.commands.get(commandId);
  const p = await deps.payments.getByCommand(commandId);
  if (!c || !p || c.status !== "claimed" || p.status !== "pending") return null;
  const n = await deps.guests.recordDecline(
    commandId,
    nowOf(deps).toISOString(),
  );
  if (n === null) return null;
  await audit(deps, "payment.card_declined", p, { declines: n });
  if (n < GUEST_LIMITS.declinesPerStep) return { declines: n, ended: false };
  const ended = await end(
    c,
    "card_declined",
    "Your card was declined three times. Nothing was charged.",
    deps,
  );
  return { declines: n, ended };
}

export type GuestActionOutcome =
  | { ok: true; charge: GuestChargeView }
  | { ok: false; status: number; code: string; message: string };

/** The guest's own charge, else a 404. */
async function ownCharge(
  guestId: string,
  id: string,
  deps: GuestStartDeps,
): Promise<GuestCharge | null> {
  return isUuid(id) ? deps.guests.getCharge(guestId, id) : null;
}

const notFound = {
  ok: false as const,
  status: 404,
  code: "not_found",
  message: "Not found.",
};

/**
 * The guest's cancel (POST …/card-step/cancel): never starts a charge. A start still at
 * its card step ends `card_step_cancelled`, and the winner closes the card step on
 * Stripe, releasing any hold. Once START_SESSION has gone, only a stop applies (409).
 */
export async function cancelCardStep(
  guestId: string,
  id: string,
  deps: GuestStartDeps,
): Promise<GuestActionOutcome> {
  const charge = await ownCharge(guestId, id, deps);
  if (!charge) return notFound;
  const c = await deps.commands.get(charge.commandId);
  if (c?.status === "claimed")
    await end(
      c,
      "card_step_cancelled",
      "You cancelled the card step. Nothing was charged.",
      deps,
    );
  const view = await guestChargeView(charge, deps);
  if (view.state === "starting" || view.state === "started")
    return {
      ok: false,
      status: 409,
      code: "started",
      message: "This charge has started. Stop it instead.",
    };
  return { ok: true, charge: view };
}

/** The app after its return from the card step (POST …/card-step/confirm). */
export async function confirmFromReturn(
  guestId: string,
  id: string,
  deps: GuestStartDeps,
): Promise<GuestActionOutcome & { checking?: boolean }> {
  const charge = await ownCharge(guestId, id, deps);
  if (!charge) return notFound;
  const outcome = await confirmCardStep(charge.commandId, deps, "return");
  const fresh = (await deps.guests.getChargeById(charge.commandId)) ?? charge;
  return {
    ok: true,
    charge: await guestChargeView(fresh, deps),
    checking: outcome === "checking",
  };
}

/** The demo card step's buttons (README "Demo mode"). */
export type DemoAction = "approve" | "decline" | "bank" | "leave";

/**
 * The labelled demo card step, in demo mode only: Approve places a demo hold (no card is
 * charged) and the start goes on as for a real one; Decline counts a decline; Bank check
 * and Leave change nothing (the page ends after its 10 minutes).
 */
export async function demoCardStep(
  guestId: string,
  id: string,
  action: DemoAction,
  deps: GuestStartDeps,
): Promise<GuestActionOutcome & { bank?: boolean }> {
  if (!isDemo()) return notFound;
  const charge = await ownCharge(guestId, id, deps);
  if (!charge) return notFound;
  const c = await deps.commands.get(charge.commandId);
  const p = await deps.payments.getByCommand(charge.commandId);
  if (c?.status === "claimed" && p?.status === "pending") {
    const now = nowOf(deps);
    if (Date.parse(charge.createdAt) + CARD_PAGE_MS <= now.getTime())
      await end(
        c,
        "card_step_expired",
        "The card page was not completed in time. Nothing was charged.",
        deps,
      );
    else if (action === "approve") {
      const expiresAt = new Date(
        now.getTime() + DEFAULT_HOLD_DAYS * 86_400_000,
      ).toISOString();
      const held = await deps.payments.transition(
        p.id,
        ["pending"],
        {
          status: "held",
          authorizedAmount: p.holdAmount,
          holdExpiresAt: expiresAt,
          error: "Demo mode: no card was charged.",
          // No card is saved in demo mode; the deadline is shown as it would be.
          ...(p.settlementMode === "charge_rest"
            ? {
                restDeadline: restDeadline(
                  charge.agreedAt ?? charge.createdAt,
                  expiresAt,
                ),
              }
            : {}),
        },
        now.toISOString(),
      );
      if (held) {
        await audit(deps, "payment.held", held, { source: "demo" });
        await carryOn(charge, held, deps);
      }
    } else if (action === "decline") await recordCardDecline(c.id, deps);
  }
  const fresh = (await deps.guests.getChargeById(charge.commandId)) ?? charge;
  return {
    ok: true,
    charge: await guestChargeView(fresh, deps),
    ...(action === "bank" ? { bank: true } : {}),
  };
}

/**
 * Reading a charge in demo mode ends a card page past its 10 minutes (there is no cron
 * job in demo mode); in live mode the minute sweep does it.
 */
export async function refreshDemoCardStep(
  charge: GuestCharge,
  deps: GuestStartDeps,
): Promise<void> {
  if (!isDemo()) return;
  const c = await deps.commands.get(charge.commandId);
  if (
    c?.status === "claimed" &&
    Date.parse(charge.createdAt) + CARD_PAGE_MS <= nowOf(deps).getTime()
  )
    await end(
      c,
      "card_step_expired",
      "The card page was not completed in time. Nothing was charged.",
      deps,
    );
}

/**
 * The guest part of the minute sweep (the cron route), run before the commands' expiry
 * so a timeout first asks Stripe:
 *
 * - every card step that has not ended: confirmed from Stripe (a hold that came in time
 *   starts the charge), or ended after its 10 minutes (`card_step_expired`); one whose
 *   start ended is closed on Stripe again until that is confirmed;
 * - every guest token still active whose charge is final is ended, and its invalid push
 *   queued to its start's peer (covers an end that was missed or gave up);
 * - every held guest payment's session: the stop near the hold and the session limit
 *   (lib/guests/limit-stop.ts), with the repeated stop.
 */
export async function sweepGuestCharges(
  deps: GuestStartDeps,
  { limit = 100 } = {},
): Promise<{
  confirmed: number;
  ended: number;
  closed: number;
  tokensEnded: number;
  stops: number;
}> {
  const out = { confirmed: 0, ended: 0, closed: 0, tokensEnded: 0, stops: 0 };
  let open: GuestCharge[] = [];
  try {
    open = await deps.guests.listOpenCardSteps(limit);
  } catch (e) {
    console.error(`Listing open guest card steps failed: ${logText(e)}`);
  }
  for (const charge of open) {
    try {
      const c = await deps.commands.get(charge.commandId);
      if (!c) continue;
      if (c.status === "claimed") {
        const r = await confirmCardStep(c.id, deps, "sweep");
        if (r === "started") out.confirmed++;
        if (r === "ended") out.ended++;
        continue;
      }
      const p = await deps.payments.getByCommand(c.id);
      if (p?.status === "pending" && c.status === "hold_failed") {
        const done = await endCardStep(c, p, deps);
        if (done.status !== "pending") out.closed++;
        continue;
      }
      if (p?.status === "pending") continue;
      // Ended or sent with its payment past the card step: the step is over.
      await deps.guests.updateCharge(
        c.id,
        { cardStepEndedAt: nowOf(deps).toISOString() },
        nowOf(deps).toISOString(),
        { ifCardStepOpen: true },
      );
      out.closed++;
    } catch (e) {
      console.error(`Guest sweep of ${charge.commandId} failed: ${logText(e)}`);
    }
  }
  let ending: string[] = [];
  try {
    ending = await deps.guests.listTokensToEnd(limit);
  } catch (e) {
    console.error(`Listing guest tokens to end failed: ${logText(e)}`);
  }
  for (const commandId of ending) {
    try {
      const t = await endGuestToken(
        { commandId },
        {
          tokens: deps.tokens,
          guests: deps.guests,
          peers: deps.peers,
          commands: deps.commands,
          now: deps.now,
        },
      );
      if (t && t.status !== "active") out.tokensEnded++;
    } catch (e) {
      console.error(`Ending guest token of ${commandId} failed: ${logText(e)}`);
    }
  }
  let held: Payment[] = [];
  try {
    held = await deps.payments.listHeldGuest(limit);
  } catch (e) {
    console.error(`Listing held guest payments failed: ${logText(e)}`);
  }
  for (const p of held) {
    try {
      if (await checkGuestLimits(p, deps)) out.stops++;
    } catch (e) {
      console.error(`Guest limit check of ${p.id} failed: ${logText(e)}`);
    }
  }
  return out;
}

/** What the guest is shown before "Continue to card" (README "Wording before the card"). */
export type GuestQuote = {
  locationId: string;
  evseUid: string;
  connectorId: string;
  tariffId: string;
  currency: string;
  /** Every element of the tariff, with all its decimals (ten-thousandths). */
  components: {
    type: string;
    priceE4: number;
    vatIncluded: boolean;
    text: string;
    conditions: string[];
  }[];
  summary: string;
  minPrice: string | null;
  maxPrice: string | null;
  pricedAt: string;
  holdAmount: number;
  /** Echoed back in the start, which refuses `settings_changed` if they moved. */
  mode: NonNullable<GuestSettings["settlementMode"]>;
  limitMultiple: number;
  limitAmount: number;
  /**
   * The rows before "Continue to card". `ceiling` and `card` in every mode; in Charge
   * the rest, `bill` and `later` take the ceiling's place (and `ceiling` repeats the
   * bill, for an app that knows no other row).
   */
  wording: {
    hold: string;
    ceiling: string;
    stop: string;
    card: string;
    bill: string | null;
    later: string | null;
  };
  /**
   * Charge the rest only: the agreement the guest must tick before the card step, its
   * version (sent back in the start), the most the later charge can be, and the
   * network's terms address. Null in the other modes.
   */
  agreement: {
    version: string;
    text: string;
    maxRest: number;
    days: number;
    termsUrl: string | null;
  } | null;
  /** Minutes the card page stays open. */
  cardPageMinutes: number;
};

/** GET /api/v1/guest/quote: the price, the hold and the terms of a guest charge. */
export async function quoteGuestCharge(
  input: { locationId: string; evseUid: string; connectorId: string },
  deps: GuestStartDeps,
): Promise<{ ok: true; quote: GuestQuote } | StartRefusal> {
  if (!(await guestChargingOn(deps.guests)))
    return refuse(404, "off", "Not found.");
  const settings = await deps.guests.getSettings();
  const mode = settings.settlementMode;
  if (!mode) return refuse(404, "off", "Not found.");
  if (mode === "charge_rest" && !REST_CHARGE_BUILT)
    return refuse(
      409,
      "mode_not_available",
      "Charging without an account is not available right now.",
    );
  if (mode === "charge_rest") {
    const termsMissing = restNotSetUp();
    if (termsMissing) return termsMissing;
  }
  const key = parseLocationAppId(String(input.locationId ?? "").trim());
  const evseUid = String(input.evseUid ?? "").trim();
  const connectorId = String(input.connectorId ?? "").trim();
  if (!key) return refuse(404, "not_found", "Unknown location.");
  if (!evseUid || !connectorId)
    return refuse(400, "invalid", "Choose the charger and its connector.");
  let target;
  try {
    target = await startTarget(
      { key, evseUid, connectorId },
      guestCommandDeps(deps),
    );
  } catch (e) {
    if (e instanceof CommandError)
      return refuse(e.httpStatus, "not_found", e.message);
    throw e;
  }
  const { peer, location, evse, connector } = target;
  if (!evse || !connector)
    return refuse(400, "invalid", "Choose the charger and its connector.");
  if (peer && !commandsReceiver(peer))
    return refuse(
      409,
      "not_supported",
      "This charger doesn't accept app starts.",
    );
  const price = await guestPrice(
    {
      peer,
      peerId: key.peerId,
      location,
      evse,
      connector,
      settings: { ...settings, settlementMode: mode },
    },
    deps,
  );
  if ("code" in price)
    return refuse(
      price.code === "price_unconfirmed" ? 503 : 409,
      price.code,
      price.message,
    );
  const held = formatMinorAmount(price.holdAmount, price.currency);
  const rest =
    mode === "charge_rest"
      ? restWording(price.holdAmount, price.limitAmount, price.currency)
      : null;
  let currencyName = price.currency;
  try {
    currencyName =
      new Intl.DisplayNames(["en"], { type: "currency" }).of(price.currency) ??
      price.currency;
  } catch {
    // The code alone.
  }
  return {
    ok: true,
    quote: {
      locationId: String(input.locationId).trim(),
      evseUid: evse.uid,
      connectorId: connector.id,
      tariffId: price.tariff.id,
      currency: price.currency,
      components: price.display.components.map((c) => ({
        type: c.type,
        priceE4: c.priceE4,
        vatIncluded: c.vatIncluded,
        text: c.text,
        conditions: c.conditions,
      })),
      summary: price.display.summary,
      minPrice: price.display.minPrice ?? null,
      maxPrice: price.display.maxPrice ?? null,
      pricedAt: price.at,
      holdAmount: price.holdAmount,
      mode,
      limitMultiple: price.limitMultiple,
      limitAmount: price.limitAmount,
      wording: {
        hold: `${held} held on your card now, in ${currencyName} (${price.currency})`,
        ceiling: rest
          ? rest.bill
          : ceilingWording(price.holdAmount, price.currency),
        stop: stopWording(
          mode,
          price.holdAmount,
          price.limitAmount,
          price.currency,
        ),
        card: rest ? rest.card : CARD_NOT_SAVED,
        bill: rest?.bill ?? null,
        later: rest?.later ?? null,
      },
      agreement: rest
        ? {
            version: AGREEMENT_VERSION,
            text: agreementText(AGREEMENT_VERSION, {
              network: brand.name,
              holdAmount: price.holdAmount,
              maxRest: price.limitAmount - price.holdAmount,
              currency: price.currency,
            })!,
            maxRest: price.limitAmount - price.holdAmount,
            days: AGREEMENT_DAYS,
            termsUrl: config.guestTermsUrl ?? null,
          }
        : null,
      cardPageMinutes: CARD_PAGE_MS / 60_000,
    },
  };
}
