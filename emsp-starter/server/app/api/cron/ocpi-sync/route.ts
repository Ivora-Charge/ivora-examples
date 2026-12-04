import { createHash, timingSafeEqual } from "node:crypto";
import { expireCommands } from "@/lib/commands/manage";
import { commandStore } from "@/lib/commands/registry";
import { locationStore } from "@/lib/locations/registry";
import { installDriverAppListeners } from "@/lib/driver-app/listen";
import { guestStore } from "@/lib/guests/registry";
import { guestRetention } from "@/lib/guests/settings";
import { guestDeps, sweepGuestCharges } from "@/lib/guests/start";
import { guestPushTargets } from "@/lib/guests/token";
import { paymentDeps } from "@/lib/payments/registry";
import { sweepPayments } from "@/lib/payments/settle";
import { recordJobRun } from "@/lib/setup/log";
import { syncAllPeers } from "@/lib/locations/sync";
import { peerStore } from "@/lib/ocpi/registry";
import { pullAllSessions } from "@/lib/sessions/pull";
import { sessionStore } from "@/lib/sessions/registry";
import { config } from "@/lib/server/config";
import { isDemo } from "@/lib/server/demo";
import { logText } from "@/lib/server/log-error";
import { expireTokens } from "@/lib/tokens/manage";
import { retryPendingPushes } from "@/lib/tokens/push";
import { tokenStore } from "@/lib/tokens/registry";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Pulled CDRs settle their payments too; timed-out commands tell the driver.
installDriverAppListeners();

const NO_STORE = { "Cache-Control": "no-store" };

function authorised(header: string | null): boolean {
  const secret = config.cronSecret;
  const m = /^Bearer (.+)$/.exec(header ?? "");
  if (!secret || !m) return false;
  const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
  return timingSafeEqual(digest(m[1]), digest(secret));
}

/**
 * The scheduled OCPI jobs, for a cron job (for example Vercel Cron, which sends
 * `Authorization: Bearer $CRON_SECRET`):
 *
 * 1. Tokens: marks tokens past their expiry as expired and pushes that, then retries
 *    the token pushes peers missed (at most 100 of each per call). A guest token's
 *    push, owed once its charge's push before the start began, goes to that charge's
 *    peer alone, by the route stored on the charge.
 * 2. Guest charges (lib/guests/start.ts), before the commands' timeouts so a card step
 *    first asks Stripe: confirms each open card step from Stripe (a hold that came in
 *    time starts the charge) or ends it after its 10 minutes, closes on Stripe the card
 *    steps of starts that ended, ends guest tokens whose charge is final (queuing the
 *    invalid push to their start's peer), and asks the charger to stop a guest session
 *    near its hold or at its session limit. Nothing to do while guest charging is off.
 * 3. Commands: ends the commands past their deadline (at most 100 per call), so a
 *    driver's start that never got an answer times out and releases its payment hold
 *    even when the app stops asking. The app's own reads end them too.
 * 4. The pull of every registered peer's tariffs and locations, then of its sessions and
 *    CDRs (changes since the last pull). Each call pulls at most 20 pages per peer and
 *    module; a larger pull resumes on the next call.
 * 5. Payments: settles held payments whose start has a CDR, releases holds queued for
 *    release (an uncertain start with no session), releases the hold of a start that
 *    ended 30 minutes ago with no session, no CDR and no release queued, ends payments
 *    still pending that long after their start ended, and marks expired holds (at most
 *    100 of each per call). Session events do this as CDRs arrive; this catches what
 *    they missed.
 *
 * 6. Guest data: the retention pass of guest charging (lib/guests/settings.ts, README
 *    "Guest charging"). It deletes guests that never had a hold after 7 days and clears
 *    secrets, emails and hashes on their schedule; payments and every other record of
 *    money stay. It runs once a day (the database keeps when it last ran): a call
 *    within 23 hours of the last run answers `ran: false`. A no-op before the migration.
 *
 * A failure of one job does not stop the others.
 *
 * Some runs are recorded for the Setup page (when, and whether everything got through:
 * lib/setup/log.ts), so it can say how often the job really runs.
 */
export async function GET(request: Request) {
  if (!config.cronSecret)
    return Response.json(
      { error: "Disabled: set CRON_SECRET (at least 32 characters)" },
      { status: 503, headers: NO_STORE },
    );
  if (!authorised(request.headers.get("Authorization")))
    return Response.json(
      { error: "Unauthorized" },
      { status: 401, headers: NO_STORE },
    );
  if (isDemo())
    return Response.json(
      { mode: "demo", results: [], message: "Demo mode: nothing pulled" },
      { headers: NO_STORE },
    );
  const failed = (job: string, e: unknown) =>
    console.error(`Scheduled ${job} failed: ${logText(e)}`);
  const startedAt = new Date();
  // When the payment sweep last finished, before this run: how long the job was away.
  // Read on its own: a failure here must not stop the jobs below.
  let sweptBefore: string | null = null;
  try {
    sweptBefore = await paymentDeps("cron").payments.lastSweptAt();
  } catch (e) {
    failed("read of the last payment sweep", e);
  }
  let ok = true;
  let tokens: { expired: number; pushes: unknown } | undefined;
  try {
    const deps = {
      tokens: tokenStore(),
      peers: peerStore(),
      actor: "cron",
      // A guest token's push goes to its charge's peer alone, by the stored route.
      guestTargets: guestPushTargets({
        guests: guestStore(),
        commands: commandStore(),
      }),
    };
    const expired = await expireTokens(deps);
    tokens = { expired, pushes: await retryPendingPushes(deps) };
  } catch (e) {
    ok = false;
    failed("token jobs", e);
  }
  let guestStarts: unknown;
  try {
    guestStarts = await sweepGuestCharges(guestDeps(paymentDeps("cron")));
  } catch (e) {
    ok = false;
    failed("guest card steps", e);
  }
  let commands: number | undefined;
  try {
    commands = await expireCommands({
      commands: commandStore(),
      peers: peerStore(),
      tokens: tokenStore(),
      locations: locationStore(),
      actor: "cron",
    });
  } catch (e) {
    ok = false;
    failed("command timeouts", e);
  }
  let results: unknown;
  try {
    results = await syncAllPeers(
      { peers: peerStore(), locations: locationStore() },
      { maxPages: 20 },
    );
  } catch (e) {
    ok = false;
    failed("OCPI pull", e);
  }
  let sessions: unknown;
  try {
    sessions = await pullAllSessions(
      {
        sessions: sessionStore(),
        commands: commandStore(),
        tokens: tokenStore(),
        peers: peerStore(),
        syncState: locationStore(),
        actor: "cron",
      },
      { maxPages: 20 },
    );
  } catch (e) {
    ok = false;
    failed("sessions and CDRs pull", e);
  }
  let payments: unknown;
  try {
    payments = await sweepPayments(paymentDeps("cron"));
  } catch (e) {
    ok = false;
    failed("payment sweep", e);
  }
  let guests: unknown;
  try {
    guests = await guestRetention(startedAt);
  } catch (e) {
    ok = false;
    failed("guest retention", e);
  }
  await recordJobRun({ peers: peerStore() }, { ok, startedAt, sweptBefore });
  return Response.json(
    ok
      ? {
          mode: "live",
          results,
          sessions,
          tokens,
          commands: { ended: commands },
          payments,
          guests,
          guestStarts,
        }
      : {
          error: "Something went wrong",
          results,
          sessions,
          tokens,
          commands: { ended: commands },
          payments,
          guests,
          guestStarts,
        },
    { status: ok ? 200 : 500, headers: NO_STORE },
  );
}
