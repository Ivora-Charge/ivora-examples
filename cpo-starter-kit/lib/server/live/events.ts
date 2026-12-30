import "server-only";
import { IvoraError } from "../ivora";
import { trackTransaction } from "./active";
import { fromOperation, type LiveDeps } from "./service";

// The webhook's side of the Live view: what a verified Ivora event does. Only the
// webhook route calls it, with the operator's own (unnarrowed) dependencies; nothing
// here is shown to a signed-in user. It is kept apart from ./service.ts so the reads
// that serve staff pages all go through ./view.ts (tests/host-readers.test.ts).

const nowOf = (d: LiveDeps) => (d.now ?? Date.now)();

function logIvora(what: string, e: unknown) {
  if (e instanceof IvoraError)
    console.error(
      `cpo-starter-kit: ${what} failed:`,
      `${e.code} (HTTP ${e.status}) ${e.requestId ?? ""}`,
    );
}

/** The delivery body: compact JSON with id, type, tenant_id, resource_id and data. */
export interface IvoraEvent {
  id: string;
  type: string;
  tenant_id: number;
  resource_id?: string;
  created_at?: string;
  station_id?: number | null;
  data: Record<string, unknown>;
}

/** The webhook events the kit subscribes to (scripts/ivora-webhook.mjs). */
export const WEBHOOK_EVENTS = [
  "station.connected",
  "station.disconnected",
  "station.booted",
  "connector.status_changed",
  "station.fault_opened",
  "station.fault_cleared",
  "charging_session.status_changed",
  "operation.completed",
  "meter.sampled",
] as const;

export function eventStation(e: IvoraEvent): number | null {
  const v = e.station_id ?? e.data.station_id;
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

/**
 * The transaction an event names, if it carries one: a charger event's
 * `transaction_id` (meter.sampled) or `transaction` object's `id`, or a
 * charging_session event's `session.usage.transaction_id` (its resource_id is the
 * session's own ID, not a transaction). Only a hint: it is read from the API before use.
 */
export function eventTransaction(e: IvoraEvent): number | null {
  const tx = e.data.transaction as { id?: unknown } | undefined;
  const session = e.data.session as
    { usage?: { transaction_id?: unknown } | null } | undefined;
  const v = e.data.transaction_id ?? tx?.id ?? session?.usage?.transaction_id;
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

/**
 * True for a meter.sampled about a session the kit read less than METER_REREAD_MS ago,
 * or one it knows ended: no read is needed.
 */
async function meterNewsOnly(
  d: LiveDeps,
  e: IvoraEvent,
  transactionId: number,
) {
  if (e.type !== "meter.sampled") return false;
  const t = await d.store.getTrackedSession(transactionId);
  return Boolean(
    t && (!t.active || nowOf(d) - Date.parse(t.checkedAt) < METER_REREAD_MS),
  );
}

/**
 * A meter.sampled (every minute or so per session) re-reads a session the kit already
 * tracks at most this often: the energy shown can lag by that much, the start and end
 * come with their own events.
 */
export const METER_REREAD_MS = 5 * 60_000;

/**
 * Processes a verified, new event after it was acknowledged. The event is only a cue:
 * an operation.completed re-reads its operation from the API before a command records
 * it, and every other event just tells open Live pages to re-read the API.
 */
export async function handleEvent(d: LiveDeps, e: IvoraEvent): Promise<void> {
  if (e.type === "operation.completed") {
    const op = e.data.operation as { id?: unknown } | undefined;
    const opId = typeof op?.id === "string" ? op.id : null;
    const found = opId ? await d.store.findByOperation(opId) : null;
    if (found) {
      const changes = fromOperation(await d.ivora.getOperation(opId!));
      if (changes.phase !== "pending")
        await d.store.record(found.operatorId, found.command.id, changes);
    }
  }
  // A session event is news about one session: read it and keep it (or its end).
  // Best effort: the next scan or refresh repairs a read that failed, and it must not
  // hold back the rest of the event's work.
  const transactionId = eventTransaction(e);
  if (transactionId) {
    try {
      if (await meterNewsOnly(d, e, transactionId)) {
        // Read recently, or ended: nothing new to learn.
      } else {
        const tx = await d.ivora.getTransaction(transactionId);
        const station = eventStation(e);
        if (station == null || tx.station_id === station)
          await trackTransaction(d, tx);
      }
    } catch (err) {
      if (!(err instanceof IvoraError && err.status === 404))
        logIvora("webhook session", err);
    }
  }
  await d.store.markProcessed(e.id);
}
