import "server-only";
import type {
  CheckoutAlert,
  CheckoutKind,
  CheckoutPhase,
} from "../checkout/types";
import type { Database } from "../database.types";
import { serviceClient } from "../supabase";
import type {
  ReportCheckout,
  ReportFilter,
  ReportsStore,
  ReportTotals,
} from "./types";

type DbError = { message: string; code?: string } | null;
type Row = Database["public"]["Tables"]["cpo_checkouts"]["Row"];

function check<R extends { error: DbError }>(r: R): R {
  if (!r.error) return r;
  // Not the message: it can quote values. The Postgres code is enough to debug.
  throw new Error(
    `Supabase request failed (${r.error.code ?? "unknown"}). Check the migrations and keys.`,
  );
}

const DAY_MS = 86_400_000;
/** The sweep copies details of sessions settled in the last 30 days. */
const DETAILS_DAYS = 30;

export const toReportCheckout = (r: Row): ReportCheckout => ({
  id: r.id,
  reference: r.reference,
  kind: r.kind as CheckoutKind,
  stationId: r.station_id,
  connectorId: r.connector_id,
  phase: r.phase as CheckoutPhase,
  alert: r.alert as CheckoutAlert | null,
  createdAt: new Date(r.created_at).toISOString(),
  // As PostgREST returns it (microseconds and offset): sent back unchanged as the
  // export's keyset, so rows in the same millisecond are not skipped.
  cursor: r.created_at,
  settledAt: r.settled_at,
  transactionId: r.transaction_id,
  billId: r.bill_id,
  holdMinor: r.hold_minor,
  currency: r.currency,
  finalMinor: r.final_minor,
  capturedMinor: r.captured_minor,
  refundedMinor: r.refunded_minor,
  refundCheckedAt: r.refund_checked_at,
  meterWh: r.meter_wh,
  sessionStartedAt: r.session_started_at,
  sessionEndedAt: r.session_ended_at,
  energyWh: r.energy_wh,
  connectorNumber: r.connector_number,
  stopReason: r.stop_reason,
  detailAt: r.detail_at,
});

const int = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) ? v : 0;

/** cpo_report_totals' JSON as ReportTotals. */
export function toReportTotals(j: unknown): ReportTotals {
  const o = (j ?? {}) as Record<string, unknown>;
  const list = Array.isArray(o.currencies) ? o.currencies : [];
  return {
    checkouts: int(o.checkouts),
    paid: int(o.paid),
    free: int(o.free),
    withSession: int(o.with_session),
    byStatus: {
      in_progress: int(o.in_progress),
      charged: int(o.charged),
      no_charge: int(o.no_charge),
      attention: int(o.attention),
    },
    energyWh: int(o.energy_wh),
    detailsPending: int(o.details_pending),
    refundsUnchecked: int(o.refunds_unchecked),
    currencies: list.map((x) => {
      const c = x as Record<string, unknown>;
      return {
        currency: String(c.currency),
        charged: int(c.charged),
        billedMinor: int(c.billed_minor),
        capturedMinor: int(c.captured_minor),
        refundedMinor: int(c.refunded_minor),
      };
    }),
  };
}

/**
 * A host user's filter (it carries their start per charger) as the arguments of the
 * cpo_host_report_* functions: their host, its sites in order, their chargers and each
 * charger's start. Null when anything is missing: the filter then matches nothing.
 */
const hostArgs = (f: ReportFilter) =>
  f.stationSince &&
  f.stationIds?.length &&
  f.host &&
  /^[0-9a-f-]{36}$/i.test(f.host.id) &&
  f.host.locationIds.length
    ? {
        ...range(f),
        p_host_id: f.host.id,
        p_location_ids: f.host.locationIds,
        p_station_ids: f.stationIds,
        p_station_since: f.stationIds.map((id) => {
          const ms = f.stationSince?.[id];
          return ms === undefined ? "infinity" : new Date(ms).toISOString();
        }),
      }
    : null;

const range = (f: ReportFilter) => ({
  p_operator_id: f.operatorId,
  p_from: new Date(f.fromMs).toISOString(),
  p_to: new Date(f.toMs).toISOString(),
  p_station_id: f.stationId,
  p_status: f.status,
});

/** The kit's checkouts for reports, service role only, through cpo_report_*. */
export function createSupabaseReportsStore(
  now: () => number = Date.now,
): ReportsStore {
  const svc = () => serviceClient();
  return {
    mode: "live",
    async list(f, page) {
      const args = {
        ...range(f),
        p_limit: page.limit,
        p_offset: page.offset ?? 0,
        p_after_created_at: page.after?.at ?? null,
        p_after_id: page.after?.id ?? null,
      };
      // A host user: only checkouts recorded for their host at one of its sites.
      if (f.stationSince) {
        const host = hostArgs(f);
        if (!host) return [];
        const { data } = check(
          await svc().rpc("cpo_host_report_checkouts", {
            ...host,
            p_limit: args.p_limit,
            p_offset: args.p_offset,
            p_after_created_at: args.p_after_created_at,
            p_after_id: args.p_after_id,
          }),
        );
        return ((data ?? []) as Row[]).map(toReportCheckout);
      }
      const { data } = check(
        f.stationIds
          ? await svc().rpc("cpo_report_checkouts_at", {
              ...args,
              p_station_ids: f.stationIds,
            })
          : await svc().rpc("cpo_report_checkouts", args),
      );
      return ((data ?? []) as Row[]).map(toReportCheckout);
    },
    async totals(f) {
      if (f.stationSince) {
        const host = hostArgs(f);
        if (!host) return toReportTotals(null);
        return toReportTotals(
          check(await svc().rpc("cpo_host_report_totals", host)).data,
        );
      }
      const { data } = check(
        f.stationIds
          ? await svc().rpc("cpo_report_totals_at", {
              ...range(f),
              p_station_ids: f.stationIds,
            })
          : await svc().rpc("cpo_report_totals", range(f)),
      );
      return toReportTotals(data);
    },
    async detailsDue(limit) {
      const since = new Date(now() - DETAILS_DAYS * DAY_MS).toISOString();
      const { data } = check(
        await svc()
          .from("cpo_checkouts")
          .select("id, operator_id, transaction_id")
          .is("detail_at", null)
          .not("transaction_id", "is", null)
          .in("phase", ["settled", "attention"])
          .gte("settled_at", since)
          .order("detail_checked_at", { ascending: true, nullsFirst: true })
          .limit(limit),
      );
      return (data ?? []).map((r) => ({
        operatorId: r.operator_id,
        id: r.id,
        transactionId: r.transaction_id!,
      }));
    },
    async recordDetails(operatorId, id, d) {
      const { data } = check(
        await svc().rpc("cpo_record_checkout_details", {
          p_operator_id: operatorId,
          p_id: id,
          p_started_at: d.startedAt,
          p_ended_at: d.endedAt,
          p_energy_wh: d.energyWh,
          p_connector_number: d.connectorNumber,
          p_stop_reason: d.stopReason,
        }),
      );
      return data === true;
    },
    async paymentsDue(limit) {
      const { data } = check(
        await svc().rpc("cpo_report_payments_due", { p_limit: limit }),
      );
      return (data ?? []).map((r) => ({
        operatorId: r.operator_id,
        id: r.id,
        paymentId: r.payment_id,
      }));
    },
    async recordPayment(operatorId, id, p) {
      const { data } = check(
        await svc().rpc("cpo_record_checkout_payment", {
          p_operator_id: operatorId,
          p_id: id,
          p_captured_minor: p.capturedMinor,
          p_refunded_minor: p.refundedMinor,
        }),
      );
      return data === true;
    },
  };
}
