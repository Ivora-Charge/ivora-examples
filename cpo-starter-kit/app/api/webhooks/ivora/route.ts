import { hostStore } from "@/lib/server/hosts";
import { notifyFault } from "@/lib/server/hosts/faults";
import {
  getStationWatch,
  recordStationSite,
} from "@/lib/server/hosts/station-watch";
import { getTeam } from "@/lib/server/team";
import { after } from "next/server";
import { getCheckout, settleOpenCheckouts } from "@/lib/server/checkout";
import { config, isDemo } from "@/lib/server/env";
import {
  eventStation,
  eventTransaction,
  getLive,
  handleEvent,
} from "@/lib/server/live";
import {
  MAX_BODY_BYTES,
  parseEvent,
  verifyIvoraSignature,
} from "@/lib/server/live/webhook";

export const dynamic = "force-dynamic";

const reply = (status: number, error?: string) =>
  Response.json(error ? { error } : { ok: true }, { status });

/**
 * Ivora webhook endpoint (register it with `npm run ivora:webhook -- register`).
 * Verifies Ivora-Signature over the raw body before parsing, checks the tenant,
 * deduplicates by event ID, acknowledges at once and does the work after the response
 * (Ivora allows 15 seconds per attempt). The event is only a cue: the work re-reads
 * state from the API (commands, and the station's driver checkouts), and open Live
 * pages re-read it too.
 */
export async function POST(req: Request) {
  if (isDemo()) return reply(404, "Demo mode does not accept webhooks");
  if (!config.webhookSecret)
    return reply(503, "IVORA_WEBHOOK_SECRET is not set");
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES)
    return reply(413, "too large");
  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return reply(413, "too large");
  const v = verifyIvoraSignature(
    raw,
    req.headers.get("ivora-signature"),
    config.webhookSecret,
  );
  if (!v.ok) return reply(401, `invalid signature (${v.reason})`);
  const evt = parseEvent(raw);
  if (!evt) return reply(400, "malformed event");
  if (String(evt.tenant_id) !== config.tenantId)
    return reply(400, "wrong tenant");

  const d = getLive();
  let fresh: boolean;
  try {
    fresh = await d.store.recordEvent({
      id: evt.id,
      type: evt.type,
      stationId: eventStation(evt),
    });
  } catch (e) {
    // Not stored, so not acknowledged: Ivora delivers it again later.
    console.error("cpo-starter-kit: webhook store failed:", {
      error: e instanceof Error ? e.name : "error",
    });
    return reply(500, "not stored");
  }
  if (!fresh) return Response.json({ ok: true, duplicate: true });

  after(async () => {
    // First, the site the event's charger is at now: an event about a charger is how
    // the kit learns it is at another host's site when nobody has opened a page since
    // it moved. Not for meter.sampled, which only follows a session whose own events
    // came first. Best effort, and never in the way of the settlement below (a host
    // user's history fails closed on a missing record).
    const moved = eventStation(evt);
    if (moved && evt.type !== "meter.sampled")
      await recordStationSite(getStationWatch(), moved).catch((e: unknown) => {
        console.error("cpo-starter-kit: station site not recorded:", {
          error: e instanceof Error ? e.name : "error",
        });
      });
    try {
      await handleEvent(d, evt);
      // A charger event is also a cue for that station's driver checkouts: a session
      // that ended is settled, one near its card hold is stopped (re-read from the API).
      // A transaction ID in the event helps find a new free session; it is read first.
      const station = eventStation(evt);
      if (station)
        await settleOpenCheckouts(getCheckout(), {
          stationId: station,
          transactionId: eventTransaction(evt) ?? undefined,
        });
      // A new fault: email the site's host users, if their host has fault emails on.
      // Best effort, and never in the way of the settlement above.
      if (evt.type === "station.fault_opened")
        await notifyFault(
          {
            store: hostStore(),
            ivora: d.ivora,
            mailer: getTeam().mailer,
            appUrl: config.appUrl,
          },
          evt,
        ).catch((e: unknown) => {
          console.error("cpo-starter-kit: fault emails failed:", {
            error: e instanceof Error ? e.name : "error",
          });
        });
    } catch (e) {
      // The next page load or check re-reads the API anyway.
      console.error("cpo-starter-kit: webhook processing failed:", {
        type: evt.type,
        error: e instanceof Error ? e.name : "error",
      });
    }
  });
  return reply(200);
}
