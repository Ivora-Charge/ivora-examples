import "server-only";
import { config } from "@/lib/server/config";
import { logText } from "@/lib/server/log-error";
import { clientAddress, rateLimit } from "@/lib/server/rate-limit";
import { guestStore } from "./registry";
import { guestSecretOf, hashGuestSecret, type SecretSource } from "./secret";
import type { Guest, GuestStore } from "./store";

/**
 * The guest API's plumbing: its own CORS, the guest's secret, and the gate.
 *
 * Guest routes are an explicit list under /api/v1/guest: no account route accepts a
 * guest (they read `Authorization: Bearer` only, and the cookie's Path keeps it away
 * from them), and no guest route accepts an account.
 *
 * - **Off by default.** Every guest route answers 404 unless GUEST_CHARGING is on.
 * - **CORS** allows credentials on guest routes only, and only for APP_ORIGINS.
 * - **A request that changes something with the cookie** must carry an allowed Origin
 *   (APP_ORIGINS, or this server's own) and a JSON content type. Phones send no Origin
 *   and use `Authorization: Guest <secret>` instead.
 * - **Wrong secrets** are counted per client, failures only: at most 20 per client in 15
 *   minutes, then 429, and a ceiling of 500 in all that a client's own further tries
 *   never add to once it is refused. A right secret is always accepted.
 */
const NO_STORE = { "Cache-Control": "no-store" };

/** Wrong secrets (and link tokens) allowed per client, and in total, per window. */
export const WRONG_SECRET_WINDOW_MS = 15 * 60_000;
export const WRONG_SECRETS_PER_CLIENT = 20;
export const WRONG_SECRETS_TOTAL = 500;
/**
 * A client with a known address is refused by the total ceiling only after this many
 * wrong secrets of its own in the window: others' failures never refuse a device that
 * slipped once or twice.
 */
export const WRONG_SECRETS_BEFORE_CEILING = 3;

const holder = globalThis as unknown as {
  __emspGuestWrong?: {
    client: ReturnType<typeof rateLimit>;
    grace: ReturnType<typeof rateLimit>;
    total: ReturnType<typeof rateLimit>;
  };
};
const wrong = () =>
  (holder.__emspGuestWrong ??= {
    client: rateLimit({
      limit: WRONG_SECRETS_PER_CLIENT,
      windowMs: WRONG_SECRET_WINDOW_MS,
    }),
    grace: rateLimit({
      limit: WRONG_SECRETS_BEFORE_CEILING,
      windowMs: WRONG_SECRET_WINDOW_MS,
    }),
    total: rateLimit({
      limit: WRONG_SECRETS_TOTAL,
      windowMs: WRONG_SECRET_WINDOW_MS,
    }),
  });

export function resetGuestLimitsForTests() {
  wrong().client.reset();
  wrong().grace.reset();
  wrong().total.reset();
}

/**
 * Counts one wrong secret or link token; the seconds to wait when the limit is reached,
 * else null. Keyed per client (its trusted address): a client over its own limit is
 * refused without counting towards the total, so one client cannot use up the total for
 * everyone; the total ceiling refuses a client only after its own first few failures.
 * Without a trusted address clients cannot be told apart, and only the total applies.
 */
export function countWrongSecret(request: Request): number | null {
  const client = clientAddress(request.headers);
  const w = wrong();
  if (!client) return w.total.check("all");
  const own = w.client.check(client);
  if (own !== null) return own;
  const graced = w.grace.check(client) === null;
  const total = w.total.check("all");
  return graced ? null : total;
}

/** True while the wrong-secret limit stands for this client (or for everyone). */
export function wrongSecretsBlocked(request: Request): number | null {
  const client = clientAddress(request.headers);
  const w = wrong();
  if (!client) return w.total.peek("all");
  return (
    w.client.peek(client) ??
    (w.grace.peek(client) !== null ? w.total.peek("all") : null)
  );
}

export function guestCorsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  return origin && config.appOrigins.includes(origin)
    ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Credentials": "true",
        Vary: "Origin",
      }
    : { Vary: "Origin" };
}

export function guestJson(
  request: Request,
  body: unknown,
  status = 200,
  extra: Record<string, string> = {},
) {
  return Response.json(body, {
    status,
    headers: { ...NO_STORE, ...guestCorsHeaders(request), ...extra },
  });
}

/**
 * The answer to a CORS preflight of a guest endpoint: 404, like the route itself, while
 * guest charging is off.
 */
export function guestPreflight(request: Request, methods: string) {
  if (!guestRoutesOn()) return notFound(request);
  return new Response(null, {
    status: 204,
    headers: {
      ...guestCorsHeaders(request),
      "Access-Control-Allow-Methods": `${methods}, OPTIONS`,
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "600",
    },
  });
}

/** The 404 every guest route answers while guest charging is off. */
export const notFound = (request: Request) =>
  guestJson(request, { error: "Not found." }, 404);

/** True when this server would answer guest routes (GUEST_CHARGING is on). */
export const guestRoutesOn = () => config.guestCharging;

/** This server's own origin, for the one-domain case. */
function ownOrigin(): string | null {
  try {
    return new URL(config.publicBaseUrl).origin;
  } catch {
    return null;
  }
}

/** True when a browser request comes from the app (APP_ORIGINS) or this server's own pages. */
export function allowedOrigin(origin: string): boolean {
  return config.appOrigins.includes(origin) || origin === ownOrigin();
}

/**
 * Null when a request that changes something may go on; else the answer refusing it.
 * A browser (any Origin) must be an allowed origin and send JSON; a phone sends no
 * Origin and must use the Authorization header, never the cookie.
 */
export function changeRefused(
  request: Request,
  source: SecretSource | null,
): Response | null {
  const origin = request.headers.get("origin");
  if (origin !== null) {
    if (!allowedOrigin(origin))
      return guestJson(request, { error: "Not allowed from this site." }, 403);
    const type = request.headers.get("content-type") ?? "";
    if (!/^application\/json\s*(;|$)/i.test(type))
      return guestJson(request, { error: "Send JSON." }, 415);
    return null;
  }
  if (source === "cookie")
    return guestJson(request, { error: "Not allowed from this site." }, 403);
  return null;
}

/** How often a guest's last_seen_at is written. */
const SEEN_EVERY_MS = 60 * 60_000;

export type GuestCaller = { guest: Guest; source: SecretSource };

/**
 * The guest a request's secret belongs to. `null` when it carries none; `"wrong"` for
 * a secret that matches no guest (counted by the caller).
 */
export async function guestOf(
  request: Request,
  store: GuestStore = guestStore(),
  now = new Date(),
): Promise<GuestCaller | "wrong" | null> {
  const found = guestSecretOf(request);
  if (found === undefined) return null;
  if (found === null) return "wrong";
  const guest = await store.findBySecretHash(hashGuestSecret(found.secret));
  if (!guest || guest.secretHash === null) return "wrong";
  if (now.getTime() - Date.parse(guest.lastSeenAt) > SEEN_EVERY_MS)
    await store.seen(guest.id, now.toISOString()).catch(() => {});
  return { guest, source: found.source };
}

/**
 * Runs `fn` for the request's guest, or answers: 404 while guest charging is off, 401
 * without a guest, 429 after too many wrong secrets. `change`: the request changes
 * something, so the origin rule applies.
 */
export async function withGuest(
  request: Request,
  fn: (caller: GuestCaller) => Promise<Response>,
  opts: { change?: boolean; store?: GuestStore } = {},
): Promise<Response> {
  if (!guestRoutesOn()) return notFound(request);
  try {
    const caller = await guestOf(request, opts.store);
    if (caller === "wrong") {
      const wait = countWrongSecret(request);
      if (wait !== null)
        return guestJson(request, { error: "Too many tries." }, 429, {
          "Retry-After": String(wait),
        });
    }
    if (caller === null || caller === "wrong")
      return guestJson(request, { error: "No guest on this device." }, 401, {
        "WWW-Authenticate": "Guest",
      });
    if (opts.change) {
      const refused = changeRefused(request, caller.source);
      if (refused) return refused;
    }
    return await fn(caller);
  } catch (e) {
    return guestFailed(request, "request", e);
  }
}

/** Logs an unexpected error (its message only when known-safe) and answers 500. */
export function guestFailed(request: Request, what: string, e: unknown) {
  console.error(`Guest API ${what} failed: ${logText(e)}`);
  return guestJson(request, { error: "Something went wrong" }, 500);
}
