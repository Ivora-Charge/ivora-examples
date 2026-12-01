import type { Command, OpenStatus } from "./store";

/**
 * The open statuses, kept here because the admin's client components import this module
 * and the store is server-only: only its types may be imported. The Record type makes
 * the compiler fail if the store gains or loses an open status.
 */
const OPEN: Record<OpenStatus, true> = {
  claimed: true,
  sending: true,
  accepted: true,
};

/** Whether a request left this server, as the admin web says it. */
export type Delivery = "not_sent" | "waiting" | "answered" | "uncertain";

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
 * A value that looks like a credential rather than a word: 8 or more characters with
 * at least one that is not a letter. "Token rejected" keeps its word.
 */
const looksSecret = (v: string) => v.length >= 8 && /[^A-Za-z]/.test(v);

/** A quoted value (either quote), or an unquoted run up to a separator. */
const VALUE = `"[^"]*"|'[^']*'|[^\\s"',;&}]+`;

/** Puts the redaction inside the value's quotes, if it had any. */
const redactValue = (v: string) =>
  /^(["']).*\1$/s.test(v) ? `${v[0]}${REDACTED}${v[0]}` : REDACTED;

/**
 * Hides what looks like a secret in stored text: the value after `Token`, `Bearer` or
 * `Authorization`, `key=value` and `"key": "value"` pairs for credential-like keys,
 * and long opaque strings. The text is otherwise kept exactly.
 */
export function redactSecrets(text: string): string {
  return (
    text
      // Authorization: <scheme> <value>, also as a JSON or quoted pair.
      .replace(
        new RegExp(
          `\\b((?:proxy-)?authorization)(["']?)(\\s*[:=]\\s*|\\s+)(["']?)((?:token|bearer|basic)\\s+)?(${VALUE})`,
          "gi",
        ),
        (
          m,
          key: string,
          kq: string,
          sep: string,
          vq: string,
          scheme: string | undefined,
          value: string,
        ) => {
          // "Authorization failed": a bare word after a space is not a credential.
          if (!/[:=]/.test(sep) && !vq && !scheme && !looksSecret(value))
            return m;
          // An opening quote stays; its closing quote is after the match.
          return `${key}${kq}${sep}${vq}${vq ? REDACTED : redactValue(value)}`;
        },
      )
      // Token <value> / Bearer <value>: a quoted value always, a bare one when it
      // looks like a credential.
      .replace(
        new RegExp(`\\b(token|bearer)(\\s+)(${VALUE})`, "gi"),
        (m, key: string, sep: string, value: string) =>
          /^["']/.test(value) || looksSecret(value)
            ? `${key}${sep}${redactValue(value)}`
            : m,
      )
      // key=value, key: value, "key": "value" for credential-like keys.
      .replace(
        new RegExp(
          `\\b([\\w-]*(?:token|secret|password|passwd|api[_-]?key|credential)[\\w-]*)(["']?)(\\s*[:=]\\s*)(${VALUE})`,
          "gi",
        ),
        (_m, key: string, kq: string, sep: string, value: string) =>
          `${key}${kq}${sep}${redactValue(value)}`,
      )
      .replace(/[A-Za-z0-9+_=-]{32,}/g, (m) => (UUID.test(m) ? m : REDACTED))
  );
}

/** The client's own refusal of a peer address: "<METHOD> <host/path> refused: ...". */
const NOT_SENT_REFUSAL = /^[A-Z]+ \S+ refused: /;

/**
 * Not sent: nothing was recorded as sent, or the client refused the address before any
 * request went out. Waiting: sent, still open, and no answer yet.
 */
function delivery(c: Command): Delivery {
  if (c.outcomeUncertain) return "uncertain";
  if (c.sentAt === null) return "not_sent";
  if (c.responseResult === null && c.result === null) {
    if (/^Not sent\b/.test(c.error) || NOT_SENT_REFUSAL.test(c.error))
      return "not_sent";
    if (c.status in OPEN) return "waiting";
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
  waiting: "Sent, waiting for an answer",
  answered: "Sent: the CPO answered",
  uncertain: "Sent, outcome uncertain: no answer arrived",
};
