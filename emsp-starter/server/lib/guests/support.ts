import "server-only";
import { brand } from "@/brand";
import { CommandError, stopSession } from "@/lib/commands/manage";
import type { Command } from "@/lib/commands/store";
import {
  cdrOfStart,
  sessionOfStart,
  sessionView,
} from "@/lib/driver-app/charges";
import { formatMinorAmount } from "@/lib/locations/pricing";
import type { Payment, ShortfallReason } from "@/lib/payments/store";
import { audit } from "@/lib/payments/settle";
import { config } from "@/lib/server/config";
import { logText } from "@/lib/server/log-error";
import type { CostReporting } from "@/lib/sessions/store";
import { chargeReference } from "./after";
import { agreementText } from "./agreement";
import { holdPlaced, linkState, type LinkState } from "./charge-link";
import { guestCommandDeps, type GuestStartDeps } from "./deps";
import { sendLinkEmail, sendReceiptCopy, type EmailOutcome } from "./email";
import { GUEST_LIMITS } from "./limits";
import { NOT_STOPPED_ERROR } from "./limit-stop";
import { guestIdOf, guestRef, isUuid } from "./ref";
import { REST_CHARGE_BUILT } from "./settings";
import type {
  GuestBlock,
  GuestBlockKind,
  GuestCharge,
  GuestSettings,
  SettlementMode,
} from "./store";
import { A7_RULE, modeOptions, type A7Rule, type ModeOption } from "./wording";

/**
 * What the admin web does with guest charging (README, "Lost both", and Amendment 1,
 * section 9): the figures of Settings and Health, finding a guest charge, blocking and
 * lifting blocks, stopping a session for a driver who cannot, and sending the link or
 * the receipt again **to the address saved on the charge only**. Who may call these is
 * decided by the admin gate of the actions (lib/server/admin-action.ts): the role
 * `admin`, or an admin-secret session; a read-only admin is refused.
 */

const DAY = 86_400_000;
const nowOf = (deps: Pick<GuestStartDeps, "now">) => deps.now?.() ?? new Date();

/** The days Settings looks back. */
export const SUMMARY_DAYS = 30;
/** Guest payments read for the figures: past this they say "at least". */
export const SUMMARY_LIMIT = 1_000;

const ABOVE_HOLD: readonly (ShortfallReason | null)[] = [
  "above_hold",
  "above_hold_unreported",
  "covered",
];

/** The currency a shortfall is in: a bill after the hold had gone is in its own. */
export const shortfallCurrency = (p: Payment) =>
  p.shortfallReason === "hold_expired"
    ? (p.cdrCurrency ?? p.currency)
    : p.currency;

export type BorneTotal = {
  currency: string;
  reason: ShortfallReason;
  amount: number;
  payments: number;
};

/** What the operator bore, by currency and reason: never summed across currencies. */
export function borneTotals(payments: Payment[]): BorneTotal[] {
  const rows = new Map<string, BorneTotal>();
  for (const p of payments) {
    if (!p.shortfallReason || !p.shortfallAmount) continue;
    const currency = shortfallCurrency(p);
    const key = `${currency} ${p.shortfallReason}`;
    const r = rows.get(key) ?? {
      currency,
      reason: p.shortfallReason,
      amount: 0,
      payments: 0,
    };
    r.amount += p.shortfallAmount;
    r.payments++;
    rows.set(key, r);
  }
  return [...rows.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, r]) => r);
}

export type GuestSummary = {
  settings: GuestSettings;
  options: ModeOption[];
  secondChargeBuilt: boolean;
  /** Sessions of the last 30 days by operator, and how many reported a cost. */
  running: CostReporting[];
  month: {
    /** Guest charges a card hold was placed for. */
    charges: number;
    /** Of them, those whose bill was above the hold. */
    aboveHold: number;
    /** What second charges took (Charge the rest), by currency. */
    rest: { currency: string; amount: number; payments: number }[];
    borne: BorneTotal[];
    /** The figures stop at SUMMARY_LIMIT payments: there are more. */
    capped: boolean;
  };
  /** Guest charges holding a card now: they keep their mode through a change. */
  runningCharges: number;
  /** Set where the server is deployed. */
  guestCharging: boolean;
  holds: { currency: string; amount: number }[];
};

export async function guestSummary(
  deps: GuestStartDeps,
  rule: A7Rule = A7_RULE,
): Promise<GuestSummary> {
  const since = new Date(nowOf(deps).getTime() - SUMMARY_DAYS * DAY);
  const [settings, running, payments, held] = await Promise.all([
    deps.guests.getSettings(),
    deps.sessions.costReporting(since.toISOString()),
    deps.payments.listGuest({
      since: since.toISOString(),
      limit: SUMMARY_LIMIT,
    }),
    deps.payments.listHeldGuest(SUMMARY_LIMIT),
  ]);
  const placed = payments.filter(holdPlaced);
  const rest = new Map<string, { amount: number; payments: number }>();
  for (const r of await deps.payments.listRests(
    payments.filter((p) => p.settlementMode === "charge_rest").map((p) => p.id),
  )) {
    if (r.status !== "succeeded") continue;
    const t = rest.get(r.currency) ?? { amount: 0, payments: 0 };
    rest.set(r.currency, {
      amount: t.amount + r.amount,
      payments: t.payments + 1,
    });
  }
  return {
    settings,
    options: modeOptions(
      { operatorsReporting: running.filter((r) => r.reported > 0).length },
      rule,
    ),
    secondChargeBuilt: REST_CHARGE_BUILT,
    running,
    month: {
      charges: placed.length,
      aboveHold: placed.filter(
        (p) =>
          ABOVE_HOLD.includes(p.shortfallReason) ||
          (p.cdrAmount !== null &&
            p.cdrCurrency === p.currency &&
            p.cdrAmount > p.holdAmount),
      ).length,
      rest: [...rest.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, t]) => ({ currency, ...t })),
      borne: borneTotals(payments),
      capped: payments.length === SUMMARY_LIMIT,
    },
    runningCharges: held.length,
    guestCharging: config.guestCharging,
    holds: Object.entries(config.holdAmounts).map(([currency, amount]) => ({
      currency,
      amount,
    })),
  };
}

/** The words that ask again before a change of mode: what changes for money. */
export function modeChangeText(
  from: SettlementMode,
  to: SettlementMode,
  limitMultiple: number,
  holds: { currency: string; amount: number }[],
  runningCharges: number,
  names: Record<SettlementMode, string>,
): string {
  const each = (times: number) =>
    holds.length
      ? holds
          .map((h) => formatMinorAmount(h.amount * times, h.currency))
          .join(", ")
      : `${times} times the hold`;
  const what =
    to === "cover_rest"
      ? `From the next guest charge, nothing above the hold is charged: you bear it, about ${each(limitMultiple - 1)} a session at this limit, and more if a charger does not stop.`
      : to === "stop_at_hold"
        ? `From the next guest charge, the charger is asked to stop as the cost nears the hold. The guest never pays more than ${each(1)}; you bear what a stop that comes too late adds.`
        : `From the next guest charge, the amount above the hold is charged to the guest's card, up to ${each(limitMultiple)} in all.`;
  const running =
    runningCharges === 0
      ? "No guest charge is running now."
      : runningCharges === 1
        ? `The 1 guest charge running now keeps ${names[from]}.`
        : `The ${runningCharges} guest charges running now keep ${names[from]}.`;
  return `${what} ${running}`;
}

/**
 * How long past its deadline a saved card may be found before Health shows it: the
 * payment sweep deletes it within a pass or two.
 */
export const CARD_OVERDUE_MS = 10 * 60_000;

export type GuestHealthEntry = {
  kind: "not_stopped" | "paused" | "no_running_cost" | "card_past_deadline";
  title: string;
  detail: string;
  /** The charge to open, for a session that did not stop. */
  commandId?: string;
  /** The operators without a running cost. */
  operators?: CostReporting[];
};

/**
 * What a person should look at (Amendment 1, sections 3 and 8; README "Limits"): a
 * session that did not stop after three requests, guest starts paused by the circuit
 * breaker, Stop at the hold in use where operators report no running cost, and a saved
 * card (Charge the rest) that outlived its deadline, which the payment sweep should
 * have deleted. A read that fails (a database without the guest tables) adds nothing.
 */
export async function guestHealth(
  deps: GuestStartDeps,
): Promise<GuestHealthEntry[]> {
  const out: GuestHealthEntry[] = [];
  const now = nowOf(deps);
  const safe = async (what: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (e) {
      console.error(`Guest health: reading ${what} failed: ${logText(e)}`);
    }
  };
  await safe("held guest payments", async () => {
    for (const p of await deps.payments.listHeldGuest(SUMMARY_LIMIT))
      if (p.error === NOT_STOPPED_ERROR)
        out.push({
          kind: "not_stopped",
          title: `Charge ${chargeReference(p.commandId)} did not stop`,
          detail:
            "It was asked to stop three times and still runs. Look at it under Guest support, and ask the operator to stop it.",
          commandId: p.commandId,
        });
  });
  // Whether guest charging is on or not: a card saved while it was on is still there.
  await safe("the saved cards", async () => {
    const overdue = (await deps.payments.listSavedCards(SUMMARY_LIMIT)).filter(
      (p) =>
        p.restDeadline !== null &&
        Date.parse(p.restDeadline) + CARD_OVERDUE_MS <= now.getTime(),
    );
    for (const p of overdue.slice(0, 20))
      out.push({
        kind: "card_past_deadline",
        title: `The saved card of charge ${chargeReference(p.commandId)} outlived its deadline`,
        detail:
          "A guest's card is still saved on Stripe after the time the guest agreed to. The payment sweep deletes it once Stripe answers: check that the cron job runs and that Stripe is reachable. If it stays, delete the Customer of this payment in the Stripe Dashboard.",
        commandId: p.commandId,
      });
  });
  if (!config.guestCharging) return out;
  await safe("the declines", async () => {
    const none = "00000000-0000-0000-0000-000000000000";
    const counts = await deps.guests.startCounts({
      now: now.toISOString(),
      guestId: none,
      clientHash: null,
      peerId: none,
      locationId: "-",
      evseUid: null,
      connectorId: null,
    });
    if (counts.declinesRecent >= GUEST_LIMITS.breakerDeclines)
      out.push({
        kind: "paused",
        title: "Guest starts are paused",
        detail: `${GUEST_LIMITS.breakerDeclines} cards or more were declined in the last 15 minutes, which can be card testing. Accounts are not affected. The pause lifts by itself.`,
      });
  });
  await safe("the running cost", async () => {
    if ((await deps.guests.getSettings()).settlementMode !== "stop_at_hold")
      return;
    const running = await deps.sessions.costReporting(
      new Date(now.getTime() - SUMMARY_DAYS * DAY).toISOString(),
    );
    const silent = running.filter((r) => r.reported === 0);
    if (!silent.length) return;
    out.push({
      kind: "no_running_cost",
      title:
        silent.length === running.length
          ? "Stop at the hold is in use and no operator reports the running cost"
          : "Stop at the hold is in use and some operators report no running cost",
      detail:
        "Charges there are stopped on this server's estimate of the cost. You bear what the estimate misses. The settlement mode is not changed by itself.",
      operators: silent,
    });
  });
  return out;
}

/** a***@example.com: enough to confirm an address with whoever asks, no more. */
export function maskedEmail(email: string | null): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

export type GuestChargeRow = {
  commandId: string;
  reference: string;
  createdAt: string;
  place: string;
  evse: string;
  commandStatus: Command["status"] | null;
  paymentStatus: Payment["status"] | null;
  currency: string | null;
  hold: number | null;
  charged: number | null;
};

type Place = { name: string; evseId: string; locationId: string };

async function placeNames(c: Command, deps: GuestStartDeps): Promise<Place> {
  const stored = c.locationId
    ? await deps.locations.getLocation({
        peerId: c.peerId,
        countryCode: c.toCountryCode,
        partyId: c.toPartyId,
        id: c.locationId,
      })
    : null;
  const l = stored?.location;
  const evse = l?.evses?.find(
    (e) => e.uid.toLowerCase() === c.evseUid?.toLowerCase(),
  );
  return {
    name: l?.name ?? l?.address ?? c.locationId ?? "unknown",
    evseId: evse?.evse_id ?? c.evseUid ?? "unknown",
    locationId: c.locationId ?? "",
  };
}

async function rowOf(
  charge: GuestCharge,
  deps: GuestStartDeps,
): Promise<{ row: GuestChargeRow; c: Command | null; place: Place | null }> {
  const c = await deps.commands.get(charge.commandId);
  const p = await deps.payments.getByCommand(charge.commandId);
  const place = c ? await placeNames(c, deps) : null;
  return {
    c,
    place,
    row: {
      commandId: charge.commandId,
      reference: chargeReference(charge.commandId),
      createdAt: charge.createdAt,
      place: place?.name ?? "unknown",
      evse: place?.evseId ?? "unknown",
      commandStatus: c?.status ?? null,
      paymentStatus: p?.status ?? null,
      currency: p?.currency ?? null,
      hold: p?.holdAmount ?? null,
      charged: p?.capturedAmount ?? null,
    },
  };
}

/** Most charges a search reads, and shows. */
export const SEARCH_READ_LIMIT = 500;
export const SEARCH_SHOWN = 50;
/** How far back a short reference is looked for. */
export const REFERENCE_DAYS = 90;

const SHORT_REFERENCE = /^([0-9a-f]{4})-?([0-9a-f]{4})$/i;
const UTC_DAY = /^\d{4}-\d{2}-\d{2}$/;

export type GuestSearch =
  | { ok: true; rows: GuestChargeRow[]; more: boolean }
  | { ok: false; message: string };

/**
 * Finds guest charges: by a reference (a charge or payment ID, a guest reference, or
 * the short reference the guest sees), or, for a guest who lost both device and link,
 * by the day (UTC) and the charger's ID or the place.
 */
export async function findGuestCharges(
  input: { reference?: string; day?: string; charger?: string },
  deps: GuestStartDeps,
): Promise<GuestSearch> {
  const reference = input.reference?.trim() ?? "";
  const day = input.day?.trim() ?? "";
  const charger = input.charger?.trim().toLowerCase() ?? "";
  let found: GuestCharge[] = [];
  let capped = false;
  if (reference) {
    const guest = guestIdOf(reference.toLowerCase());
    const short = SHORT_REFERENCE.exec(reference);
    if (guest) found = await deps.guests.listCharges(guest, SEARCH_SHOWN);
    else if (isUuid(reference)) {
      const id = reference.toLowerCase();
      const charge =
        (await deps.guests.getChargeById(id)) ??
        (await deps.guests.getChargeById(
          (await deps.payments.get(id))?.commandId ?? id,
        ));
      if (charge) found = [charge];
    } else if (short) {
      const prefix = `${short[1]}${short[2]}`.toLowerCase();
      const now = nowOf(deps).getTime();
      const recent = await deps.guests.listChargesBetween(
        new Date(now - REFERENCE_DAYS * DAY).toISOString(),
        new Date(now + DAY).toISOString(),
        SEARCH_READ_LIMIT * 4,
      );
      capped = recent.length === SEARCH_READ_LIMIT * 4;
      found = recent.filter((c) => c.commandId.startsWith(prefix));
    } else
      return {
        ok: false,
        message:
          "Enter a charge or payment ID, a guest reference, or a reference such as 3F9A-2C71.",
      };
  } else {
    const start = Date.parse(`${day}T00:00:00Z`);
    if (!UTC_DAY.test(day) || Number.isNaN(start))
      return {
        ok: false,
        message: "Enter a reference, or the day of the charge (UTC).",
      };
    found = await deps.guests.listChargesBetween(
      new Date(start).toISOString(),
      new Date(start + DAY).toISOString(),
      SEARCH_READ_LIMIT,
    );
    capped = found.length === SEARCH_READ_LIMIT;
  }
  const rows: GuestChargeRow[] = [];
  let more = capped;
  for (const charge of found) {
    const { row, c, place } = await rowOf(charge, deps);
    if (
      !reference &&
      charger &&
      ![place?.evseId, place?.name, place?.locationId, c?.evseUid].some((v) =>
        v?.toLowerCase().includes(charger),
      )
    )
      continue;
    if (rows.length === SEARCH_SHOWN) {
      more = true;
      break;
    }
    rows.push(row);
  }
  return { ok: true, rows, more };
}

/** The subjects a block can be made for from one charge. */
function subjectsOf(charge: GuestCharge) {
  return [
    ...(charge.fingerprintHash
      ? [{ kind: "card" as const, subject: charge.fingerprintHash }]
      : []),
    ...(charge.clientHash
      ? [{ kind: "client" as const, subject: charge.clientHash }]
      : []),
    { kind: "guest" as const, subject: charge.guestId },
  ];
}

/** Blocks read for a charge's page and the list. */
const BLOCK_LIMIT = 500;
/** A block is looked at again after this (README, Retention). */
export const BLOCK_REVIEW_DAYS = 365;

export type GuestBlockRow = {
  id: string;
  kind: GuestBlockKind;
  reason: GuestBlock["reason"];
  paymentId: string | null;
  actor: string;
  createdAt: string;
  /** In force for 12 months or more: review it. */
  reviewDue: boolean;
};

const blockRow = (b: GuestBlock, now: Date): GuestBlockRow => ({
  id: b.id,
  kind: b.kind,
  reason: b.reason,
  paymentId: b.paymentId,
  actor: b.actor,
  createdAt: b.createdAt,
  reviewDue: now.getTime() - Date.parse(b.createdAt) >= BLOCK_REVIEW_DAYS * DAY,
});

/** The blocks in force, oldest first. */
export async function guestBlocks(
  deps: GuestStartDeps,
): Promise<GuestBlockRow[]> {
  return (await deps.guests.listBlocks(BLOCK_LIMIT)).map((b) =>
    blockRow(b, nowOf(deps)),
  );
}

export type GuestChargeDetail = GuestChargeRow & {
  guestRef: string;
  payment: {
    id: string;
    status: Payment["status"];
    /** For support to compare the card's last 4 digits in the Stripe Dashboard. */
    paymentIntentId: string | null;
    settlementMode: Payment["settlementMode"];
    limitAmount: number | null;
    refunded: number;
    shortfallAmount: number | null;
    shortfallReason: ShortfallReason | null;
    review: Payment["review"];
    reviewedAt: string | null;
    error: string;
    /** Charge the rest: the second charge, when one was reserved. */
    rest: { amount: number; status: string; refunded: number } | null;
    /** Charge the rest: when the saved card was deleted, or until when it is kept. */
    card: { deadline: string | null; deletedAt: string | null } | null;
  } | null;
  /**
   * Charge the rest: the agreement the guest ticked before the card step, as stored
   * with the charge (the evidence for a dispute): its version, when, the "at most"
   * amount, and that version's text.
   */
  agreement: {
    version: string;
    agreedAt: string;
    maxRest: number;
    text: string | null;
  } | null;
  session: { status: string; open: boolean; kwh: number } | null;
  /** The saved address, masked; null without one. */
  email: string | null;
  linkEmails: number;
  /** The link's state: never its address. */
  link: LinkState["state"];
  receipt: boolean;
  canStop: boolean;
  problemReports: number;
  endReason: string | null;
  /** What a block can be made for, and whether one is in force. */
  subjects: { kind: GuestBlockKind; block: GuestBlockRow | null }[];
};

export async function guestChargeDetail(
  commandId: string,
  deps: GuestStartDeps,
): Promise<GuestChargeDetail | null> {
  const charge = isUuid(commandId)
    ? await deps.guests.getChargeById(commandId.toLowerCase())
    : null;
  if (!charge) return null;
  const { row, c } = await rowOf(charge, deps);
  const p = await deps.payments.getByCommand(charge.commandId);
  const rest =
    p?.settlementMode === "charge_rest"
      ? await deps.payments.getRest(p.id)
      : null;
  const s = c ? await sessionOfStart(c, deps.sessions) : null;
  const view = s && sessionView(s);
  const blocks = await deps.guests.listBlocks(BLOCK_LIMIT);
  return {
    ...row,
    guestRef: guestRef(charge.guestId),
    payment: p
      ? {
          id: p.id,
          status: p.status,
          paymentIntentId: p.paymentIntentId,
          settlementMode: p.settlementMode,
          limitAmount: p.limitAmount,
          refunded: p.refundedAmount,
          shortfallAmount: p.shortfallAmount,
          shortfallReason: p.shortfallReason,
          review: p.review,
          reviewedAt: p.reviewedAt,
          error: p.error,
          rest: rest && {
            amount: rest.amount,
            status: rest.status,
            refunded: rest.refundedAmount,
          },
          card: p.stripeCustomerId
            ? { deadline: p.restDeadline, deletedAt: p.cardDeletedAt }
            : null,
        }
      : null,
    agreement:
      charge.agreementVersion && charge.agreedAt && charge.agreedMaxRest
        ? {
            version: charge.agreementVersion,
            agreedAt: charge.agreedAt,
            maxRest: charge.agreedMaxRest,
            text:
              p &&
              agreementText(charge.agreementVersion, {
                network: brand.name,
                holdAmount: p.holdAmount,
                maxRest: charge.agreedMaxRest,
                currency: p.currency,
              }),
          }
        : null,
    session: view && {
      status: view.status,
      open: view.open,
      kwh: view.kwh,
    },
    email: maskedEmail(charge.email),
    linkEmails: charge.emailSends,
    link: linkState(charge, p, nowOf(deps)).state,
    receipt: !!p?.cdrId,
    canStop: !!view?.open,
    problemReports: charge.problemReports,
    endReason: charge.endReason,
    subjects: subjectsOf(charge).map((s2) => {
      const b = blocks.find(
        (x) => x.kind === s2.kind && x.subject === s2.subject,
      );
      return { kind: s2.kind, block: b ? blockRow(b, nowOf(deps)) : null };
    }),
  };
}

export type SupportOutcome = { ok: boolean; message: string };

const NO_CHARGE: SupportOutcome = {
  ok: false,
  message: "No such guest charge.",
};

const BLOCKED_NAME: Record<GuestBlockKind, string> = {
  card: "card",
  client: "network address",
  guest: "device",
};

/** Blocks the charge's card, network address or device from guest charging. */
export async function blockFromCharge(
  commandId: string,
  kind: string,
  deps: GuestStartDeps,
  actor: string,
): Promise<SupportOutcome> {
  const charge = isUuid(commandId)
    ? await deps.guests.getChargeById(commandId.toLowerCase())
    : null;
  if (!charge) return NO_CHARGE;
  const subject = subjectsOf(charge).find((s) => s.kind === kind);
  if (!subject)
    return {
      ok: false,
      message: "This charge has nothing of that kind to block.",
    };
  const p = await deps.payments.getByCommand(charge.commandId);
  const made = await deps.guests.block({
    ...subject,
    reason: "admin",
    paymentId: p?.id ?? null,
    actor,
  });
  if (!made)
    return {
      ok: false,
      message: `This ${BLOCKED_NAME[subject.kind]} is blocked already.`,
    };
  if (p)
    await audit({ ...deps, actor }, "guest.blocked", p, { kind: subject.kind });
  return {
    ok: true,
    message: `This ${BLOCKED_NAME[subject.kind]} can no longer charge without an account. Accounts are not affected.`,
  };
}

export async function liftGuestBlock(
  id: string,
  deps: GuestStartDeps,
  actor: string,
): Promise<SupportOutcome> {
  const lifted = isUuid(id)
    ? await deps.guests.liftBlock(
        id.toLowerCase(),
        actor,
        nowOf(deps).toISOString(),
      )
    : null;
  if (!lifted) return { ok: false, message: "No block in force with this ID." };
  try {
    await deps.peers.audit({
      actor,
      action: "guest.unblocked",
      subjectId: lifted.paymentId ?? lifted.id,
      details: { block_id: lifted.id, kind: lifted.kind },
    });
  } catch (e) {
    console.error(`Audit of block ${lifted.id} failed: ${logText(e)}`);
  }
  return { ok: true, message: "The block is lifted." };
}

/**
 * "Stop this session", for a driver who cannot: STOP_SESSION for the charge's own
 * running session. The same request ID never asks twice.
 */
export async function adminStopGuestCharge(
  commandId: string,
  requestId: string,
  deps: GuestStartDeps,
  actor: string,
): Promise<SupportOutcome> {
  const charge = isUuid(commandId)
    ? await deps.guests.getChargeById(commandId.toLowerCase())
    : null;
  if (!charge) return NO_CHARGE;
  if (!isUuid(requestId)) return { ok: false, message: "Reload the page." };
  const c = await deps.commands.get(charge.commandId);
  const s = c ? await sessionOfStart(c, deps.sessions) : null;
  if (!c?.sessionId || !s || !sessionView(s).open)
    return {
      ok: false,
      message: "This charge has no running session to stop.",
    };
  const p = await deps.payments.getByCommand(c.id);
  try {
    const outcome = await stopSession(
      {
        driverRef: c.driverRef,
        requestId: `admin-stop:${requestId.toLowerCase()}`,
        peerId: c.peerId,
        sessionId: c.sessionId,
      },
      { ...guestCommandDeps(deps), actor },
    );
    if (p)
      await audit({ ...deps, actor }, "guest.admin_stop", p, {
        command_status: outcome.command.status,
      });
    const failed = ["failed", "not_supported", "timed_out"].includes(
      outcome.command.status,
    );
    return failed
      ? {
          ok: false,
          message: `The stop did not go through: ${outcome.command.message}`,
        }
      : {
          ok: true,
          message:
            "The charger was asked to stop. The session shows when it has.",
        };
  } catch (e) {
    if (e instanceof CommandError) return { ok: false, message: e.message };
    throw e;
  }
}

const SENT: Record<EmailOutcome, string> = {
  sent: "Sent to the saved address.",
  no_hold: "No card hold was placed for this charge.",
  no_email: "No email address is saved on this charge.",
  no_link: "This charge has no working link.",
  not_set_up: "Email is not set up on this network.",
  limit: "Too many emails for this charge or address today. Try again later.",
  failed: "The email could not be sent.",
};

/** Sends the link or the receipt to the saved address, and nowhere else. */
export async function adminGuestEmail(
  commandId: string,
  what: "link" | "receipt",
  deps: GuestStartDeps,
): Promise<SupportOutcome> {
  const charge = isUuid(commandId)
    ? await deps.guests.getChargeById(commandId.toLowerCase())
    : null;
  if (!charge) return NO_CHARGE;
  let outcome: EmailOutcome;
  if (what === "link")
    outcome = await sendLinkEmail(charge.commandId, deps, "support");
  else {
    const c = await deps.commands.get(charge.commandId);
    const p = await deps.payments.getByCommand(charge.commandId);
    const cdr = c ? await cdrOfStart(c, deps.sessions) : null;
    if (!p?.cdrId || !cdr)
      return { ok: false, message: "The receipt is not ready yet." };
    outcome = await sendReceiptCopy(charge.commandId, cdr.cdr, deps, "support");
  }
  return { ok: outcome === "sent", message: SENT[outcome] };
}
