import type {
  CommandView,
  PaymentStatus,
  Place,
  Receipt,
  SessionView,
  StartProblem,
  StopCode,
} from "./charging";
import { startProblem } from "./charging";
import type { LiveData } from "./live";

/**
 * The shapes of the server's guest API (server README, "Guest charging") and the plain
 * rules the guest screens use on them. As everywhere in the app, amounts are minor
 * units exactly as the server says them: the app formats them and never works out what
 * a guest pays.
 */

export type SettlementMode = "stop_at_hold" | "charge_rest" | "cover_rest";

/** `GET /api/v1/guest/quote`: what the guest is shown before "Continue to card". */
export type GuestQuote = {
  locationId: string;
  evseUid: string;
  connectorId: string;
  tariffId: string;
  currency: string;
  summary: string;
  minPrice: string | null;
  maxPrice: string | null;
  /** When the operator's price was read (ISO). */
  pricedAt: string;
  holdAmount: number;
  /** Sent back with the start, which refuses `settings_changed` if they moved. */
  mode: SettlementMode;
  limitMultiple: number;
  limitAmount: number;
  /**
   * The server's lines, in English. `card` comes with every mode from a server that
   * knows Charge the rest; in that mode `bill` and `later` take the ceiling's place.
   * An older server sends only the first three.
   */
  wording: {
    hold: string;
    ceiling: string;
    stop: string;
    card?: string | null;
    bill?: string | null;
    later?: string | null;
  };
  /** What the guest agrees to before the card, in Charge the rest only. */
  agreement?: GuestAgreement | null;
  /** Minutes the card page stays open. */
  cardPageMinutes: number;
};

/**
 * The agreement of Charge the rest (design, Amendment 1, section 4): the sentence next
 * to the box, the most the later charge can be (minor units) and the days it can come
 * within. The start sends `version` back, so the server knows which text was agreed.
 */
export type GuestAgreement = {
  version: string;
  text: string;
  maxRest: number;
  days: number;
  termsUrl: string | null;
};

/** What the start sends once the box is ticked. */
export type AgreementGiven = { version: string; agreed: true };

/**
 * The agreement to send with a start: only in Charge the rest, only for the text the
 * quote showed, and only once the box is ticked. Null means "send none".
 */
export function agreementFor(
  quote: Pick<GuestQuote, "mode" | "agreement">,
  ticked: boolean,
): AgreementGiven | null {
  if (quote.mode !== "charge_rest" || !quote.agreement || !ticked) return null;
  return { version: quote.agreement.version, agreed: true };
}

/** True while "Continue to card" must do nothing: Charge the rest with the box not ticked. */
export const needsTick = (
  quote: Pick<GuestQuote, "mode"> | null,
  ticked: boolean,
) => quote?.mode === "charge_rest" && !ticked;

/** The second charge of Charge the rest: the part of the bill above the hold. */
export type RestCharge = {
  amount: number;
  status: "pending" | "succeeded" | "failed";
  charged: number;
  refunded: number;
};

/** Both charges of a guest payment; `rest` is null when there is no second charge. */
export type GuestCharges = {
  hold: { held: number; charged: number; refunded: number };
  rest: RestCharge | null;
};

/**
 * The part of the bill charged to nobody, with the server's words for the guest. The
 * reasons of Charge the rest: `rest_refused`, `rest_needs_customer`, `rest_too_late`,
 * `rest_below_minimum`, `above_limit`, `rest_skipped_dispute`.
 */
export type GuestShortfall = {
  amount: number;
  reason: string | null;
  text: string | null;
};

/** What the guest sees of one charge while it starts. */
export type GuestChargeView = {
  id: string;
  createdAt: string;
  state: "card_step" | "starting" | "started" | "ended";
  /** When the card page closes (ISO). */
  cardStepEndsAt: string;
  declines: number;
  endReason: string | null;
  /** Only for the guest on its own device. */
  hasEmail?: boolean;
  /** The short reference the guest and support name it by. */
  reference?: string;
  command: CommandView | null;
  payment: {
    status: PaymentStatus;
    holdAmount: number;
    currency: string;
    settlementMode: SettlementMode | null;
    limitAmount: number | null;
  } | null;
};

/** What the app opens for the card step. */
export type CardStepOpen =
  | { kind: "checkout"; id: string; url: string }
  | {
      kind: "sheet";
      id: string;
      clientSecret: string;
      publishableKey: string | null;
    }
  | { kind: "demo" };

export type GuestStarted = {
  state: "created" | "replayed" | "busy";
  charge: GuestChargeView;
  cardStep: CardStepOpen | null;
};

/** `GET …/session`: the charge's page while it runs and after. */
export type GuestSession = {
  charge: GuestChargeView;
  via: "device" | "link";
  session: SessionView | null;
  live: LiveData;
  /** The operator's cost where it reports one, else the server's estimate (`reported` false). */
  cost: { amount: number; currency: string; reported: boolean } | null;
  payment: {
    status: PaymentStatus;
    currency: string;
    holdAmount: number;
    authorizedAmount: number;
    capturedAmount: number;
    refundedAmount: number;
    /** Both charges together. Not sent by a server older than Charge the rest. */
    totalCharged?: number;
    totalRefunded?: number;
    charges?: GuestCharges;
    shortfall?: GuestShortfall | null;
    sessionCost: number | null;
    settlementMode: SettlementMode | null;
    limitAmount: number | null;
    stopCode: StopCode;
    underReview: boolean;
    demo: boolean;
  } | null;
  stop: { allowed: boolean; requested: StopCode };
  /** True once the receipt can be read. */
  receipt: boolean;
  place: Place | null;
  demo: boolean;
};

export type GuestReceipt = Receipt & {
  reference: string;
  settlementMode: SettlementMode | null;
  limitAmount: number | null;
  /** Both charges and their totals. Not sent by a server older than Charge the rest. */
  charges?: GuestCharges;
  totalCharged?: number;
  totalRefunded?: number;
  shortfallReason?: string | null;
  /** The server's words for a shortfall, for the guest. */
  shortfallText?: string | null;
};

/**
 * The money rows of a guest's receipt, each figure as the server sent it: what came
 * from the hold, the second charge if there is one, and what the card paid in all.
 * An older server sends no `charges`: the receipt's own `charged` is then the total.
 */
export type ReceiptMoney = {
  fromHold: number;
  rest: RestCharge | null;
  total: number;
  refunded: number;
  /** The server's words for a shortfall; null when it sent none. */
  shortfallText: string | null;
};

export function receiptMoney(
  r: Pick<
    GuestReceipt,
    | "charged"
    | "refunded"
    | "charges"
    | "totalCharged"
    | "totalRefunded"
    | "shortfallText"
  >,
): ReceiptMoney {
  return {
    fromHold: r.charges?.hold.charged ?? r.charged,
    rest: r.charges?.rest ?? null,
    total: r.totalCharged ?? r.charged,
    refunded: r.totalRefunded ?? r.refunded,
    shortfallText: r.shortfallText?.trim() || null,
  };
}

/**
 * True while a second charge is still on its way: it is `pending`, or the hold was
 * captured in Charge the rest for a bill above it and the server has said neither a
 * second charge nor a shortfall yet. The charge's page keeps asking until it is known.
 */
export function restOpen(p: GuestSession["payment"]): boolean {
  if (!p?.charges) return false;
  if (p.charges.rest) return p.charges.rest.status === "pending";
  return (
    p.settlementMode === "charge_rest" &&
    p.status === "captured" &&
    p.sessionCost !== null &&
    p.sessionCost > p.capturedAmount &&
    !p.shortfall
  );
}

export type GuestLink = {
  link: {
    state: "on" | "no_hold" | "off" | "expired" | "no_address";
    url: string | null;
    expiresAt: string | null;
  };
  hasEmail: boolean;
  demo: boolean;
};

/** The buttons of the labelled demo card step (server demo mode and the offline demo). */
export type DemoCardAction = "approve" | "decline" | "bank" | "leave";

/**
 * Where a guest's charge page is, as one word the screen's headline and buttons come
 * from. `card` and `checking` are the card step ([mockups] status.html#waiting,
 * #confirming); `starting` waits for the charger; `plugin` is accepted but no session
 * yet; `charging` and `finished` are the session; `ended` is a start that ended without
 * charging (`endKind` says how).
 */
export type Stage =
  | "card"
  | "checking"
  | "starting"
  | "plugin"
  | "charging"
  | "finished"
  | "ended";

export function stageOf(
  view: Pick<GuestChargeView, "state">,
  session: Pick<GuestSession, "session"> | null,
  checking = false,
): Stage {
  if (view.state === "card_step") return checking ? "checking" : "card";
  if (view.state === "starting") return "starting";
  if (view.state === "ended") return "ended";
  const s = session?.session;
  if (!s) return "plugin";
  return s.open ? "charging" : "finished";
}

/** How a start that ended without charging ended, for the words under its headline. */
export type EndKind =
  "declined" | "expired" | "cancelled" | "noAnswer" | "refused" | "late";

export function endKind(view: Pick<GuestChargeView, "endReason" | "command">): {
  kind: EndKind;
  problem: StartProblem | null;
} {
  if (view.endReason === "card_declined")
    return { kind: "declined", problem: null };
  if (view.endReason === "card_step_expired")
    return { kind: "expired", problem: null };
  if (view.endReason === "card_step_cancelled")
    return { kind: "cancelled", problem: null };
  const c = view.command;
  const problem = c ? startProblem(c) : null;
  if (problem === "timedOut") return { kind: "noAnswer", problem };
  if (c?.status === "hold_failed") return { kind: "late", problem };
  return { kind: "refused", problem };
}

/** Seconds left on the card page, never below zero. */
export const cardSecondsLeft = (endsAt: string, now = Date.now()) =>
  Math.max(0, Math.round((Date.parse(endsAt) - now) / 1000));

/**
 * Whether the guest's hold is placed: after that the link is offered (README, "Keep
 * this link"). Same rule as the server's: any payment but one still pending or failed.
 */
export const holdPlaced = (p: GuestChargeView["payment"]) =>
  !!p && p.status !== "pending" && p.status !== "failed";

/** True once the charge's page has nothing more to wait for. */
export function settled(s: GuestSession): boolean {
  if (s.charge.state === "ended") return true;
  const p = s.payment;
  return (
    !!p &&
    s.session !== null &&
    !s.session.open &&
    (p.status === "captured" ||
      p.status === "released" ||
      p.status === "expired")
  );
}

/**
 * The token of a charge link, from the address's fragment (`/c/<id>#<token>`): the
 * browser sends a fragment to no server. Only the web build has one; the text
 * after `#` must look like a token, so a stray fragment never becomes a header.
 */
export function linkTokenFrom(hash: string | undefined | null): string | null {
  const v = (hash ?? "").replace(/^#/, "");
  return /^[A-Za-z0-9_-]{20,200}$/.test(v) ? v : null;
}

/** Normalises an email the way the server's checks do before it is sent. */
export const EMAIL =
  /^[^\s@<>()",;:\\[\]]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/;

/** The email the guest typed, trimmed and lowercased; "" when none; null when it is not one. */
export function typedEmail(raw: string): string | "" | null {
  const v = raw.trim().toLowerCase();
  if (!v) return "";
  return EMAIL.test(v) && v.length <= 254 ? v : null;
}

/** Why a guest start was refused before any card page, for the app's own words. */
export type Refusal =
  | "off"
  | "paused"
  | "currency"
  | "noPrice"
  | "priceUnconfirmed"
  | "limit"
  | "blocked"
  | "notSupported"
  | "settings"
  | "agreement"
  | "cardPage"
  | "noStorage"
  | "notFound"
  | "unreachable"
  | "failed";

/** The server's codes (`detail` of an ApiError) and statuses, as a refusal. */
export function refusalOf(e: unknown): Refusal {
  const err = e as { name?: string; code?: string; detail?: string } | null;
  if (err?.name !== "ApiError") return "failed";
  if (err.code === "unreachable") return "unreachable";
  if (err.code === "no_storage") return "noStorage";
  switch (err.detail) {
    case "off":
      return "off";
    case "paused":
    case "not_set_up":
      return "paused";
    case "currency":
      return "currency";
    case "no_price":
      return "noPrice";
    case "price_unconfirmed":
      return "priceUnconfirmed";
    case "limit":
      return "limit";
    case "blocked":
      return "blocked";
    case "not_supported":
      return "notSupported";
    case "settings_changed":
    case "mode_not_available":
      return "settings";
    case "agreement_required":
      return "agreement";
    case "card_step_failed":
      return "cardPage";
  }
  if (err.code === "rate_limited") return "limit";
  if (err.code === "not_found") return "notFound";
  return "failed";
}
