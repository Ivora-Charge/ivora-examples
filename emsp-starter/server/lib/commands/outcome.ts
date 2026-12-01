import type { Command } from "./store";

/** Whether a request left this server, as the admin web says it. */
export type Delivery = "not_sent" | "answered" | "uncertain";

/**
 * A command's outcome as the admin web shows it: read-only, built from the stored row
 * and nothing else. Never the request body, a header or a credential.
 */
export type CommandOutcome = {
  id: string;
  type: Command["type"];
  status: Command["status"];
  delivery: Delivery;
  /** The peer's label, or its ID when it has none. */
  peer: string;
  /** `country_code/party_id` the command was addressed to. */
  party: string;
  /** The stored error text, with token-like values redacted. */
  error: string;
  responseResult: Command["responseResult"];
  result: Command["result"];
  lateResult: Command["lateResult"];
  peerMessage: string;
  outcomeUncertain: boolean;
  sentAt: string | null;
  finishedAt: string | null;
};

export const REDACTED = "[redacted]";

/** A UUID (a command or peer ID) is not a secret: keep it. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Hides what looks like a secret in stored text: the value after `Token`, `Bearer` or
 * `Authorization`, `key=value` pairs for credential-like keys, and long opaque strings.
 * The text is otherwise kept exactly.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(
      /\b(authorization|proxy-authorization)(\s*[:=]\s*|\s+)(?:(?:token|bearer|basic)\s+)?\S+/gi,
      (_m, key: string, sep: string) => `${key}${sep}${REDACTED}`,
    )
    .replace(
      /\b(token|bearer)(\s+)(?!\[redacted\]|\()[^\s,;"']+/gi,
      (_m, key: string, sep: string) => `${key}${sep}${REDACTED}`,
    )
    .replace(
      /\b([\w-]*(?:token|secret|password|passwd|api[_-]?key|credential)[\w-]*)(\s*[:=]\s*)[^\s,;"'&]+/gi,
      (_m, key: string, sep: string) => `${key}${sep}${REDACTED}`,
    )
    .replace(/[A-Za-z0-9+_=-]{32,}/g, (m) => (UUID.test(m) ? m : REDACTED));
}

/**
 * Not sent: nothing was recorded as sent, or the client refused the address before any
 * request went out (client.ts words that "<request> refused: ...").
 */
function delivery(c: Command): Delivery {
  if (c.outcomeUncertain) return "uncertain";
  if (c.sentAt === null) return "not_sent";
  if (c.responseResult === null && c.result === null) {
    if (/^Not sent\b/.test(c.error) || /\brefused: /.test(c.error))
      return "not_sent";
    // Sent, no CommandResponse, and the deadline passed: whether it arrived is unknown.
    if (c.status === "timed_out") return "uncertain";
  }
  return "answered";
}

export function commandOutcome(c: Command, peer: string): CommandOutcome {
  return {
    id: c.id,
    type: c.type,
    status: c.status,
    delivery: delivery(c),
    peer,
    party: `${c.toCountryCode}/${c.toPartyId}`,
    error: redactSecrets(c.error),
    responseResult: c.responseResult,
    result: c.result,
    lateResult: c.lateResult,
    peerMessage: redactSecrets(c.peerMessage),
    outcomeUncertain: c.outcomeUncertain,
    sentAt: c.sentAt,
    finishedAt: c.finishedAt,
  };
}

export const DELIVERY_TEXT: Record<Delivery, string> = {
  not_sent: "Not sent: no request left this server",
  answered: "Sent: the CPO answered",
  uncertain: "Sent, outcome uncertain: no answer arrived",
};
