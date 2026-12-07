/**
 * The start the guest has open, kept so that "Back to the card page" can ask the server
 * for the same card step again (the same request ID returns it) after the browser came
 * back from Stripe's page or the page was reloaded. On the web it lives in this tab's
 * sessionStorage (gone when the tab closes); on phones in memory, as the sheet never
 * leaves the app. It holds no secret and no card detail; the typed email is dropped once
 * the card step is over.
 */
export type PendingStart = {
  requestId: string;
  locationId: string;
  evseUid: string;
  connectorId: string;
  email?: string;
  mode: string;
  limitMultiple: number;
  /** Charge the rest: the agreement the guest ticked, sent again with a replay. */
  agreement?: { version: string; agreed: true };
};

const memory = new Map<string, PendingStart>();
const key = (chargeId: string) => `guest-start:${chargeId}`;

export function rememberStart(chargeId: string, start: PendingStart) {
  memory.set(chargeId, start);
  try {
    globalThis.sessionStorage?.setItem(key(chargeId), JSON.stringify(start));
  } catch {}
}

export function recallStart(chargeId: string): PendingStart | null {
  const held = memory.get(chargeId);
  if (held) return held;
  try {
    const raw = globalThis.sessionStorage?.getItem(key(chargeId));
    return raw ? (JSON.parse(raw) as PendingStart) : null;
  } catch {
    return null;
  }
}

/**
 * Drops the typed email once no card step is left to replay; the charger stays, for
 * "Try again".
 */
export function forgetEmail(chargeId: string) {
  const start = recallStart(chargeId);
  if (start?.email === undefined) return;
  const { email: _email, ...rest } = start;
  rememberStart(chargeId, rest);
}

export function forgetStart(chargeId: string) {
  memory.delete(chargeId);
  try {
    globalThis.sessionStorage?.removeItem(key(chargeId));
  } catch {}
}
