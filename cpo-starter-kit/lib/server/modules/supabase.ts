import "server-only";
import { isModuleKey } from "@/lib/modules";
import { serviceClient } from "../supabase";
import {
  ModuleError,
  modulesNotAllowed,
  modulesStale,
  type ModuleRow,
  type ModuleStore,
} from "./types";

type DbError = { message: string; code?: string } | null;

function check<R extends { error: DbError }>(r: R): R {
  if (!r.error) return r;
  const m = r.error.message;
  if (m.includes("cpo_not_allowed")) throw modulesNotAllowed();
  if (m.includes("cpo_stale")) throw modulesStale();
  if (m.includes("cpo_invalid_module"))
    throw new ModuleError("invalid", "That module does not exist.");
  // Not the message: it can quote values. The Postgres code is enough to debug.
  throw new Error(
    `Supabase request failed (${r.error.code ?? "unknown"}). Check the migrations and keys.`,
  );
}

interface Row {
  operator_id: string;
  module: string;
  enabled: boolean;
  rev: number;
  source: string;
  updated_at: string;
}

const COLUMNS = "operator_id, module, enabled, rev, source, updated_at";

const toRow = (r: Row): ModuleRow | null =>
  isModuleKey(r.module)
    ? {
        module: r.module,
        enabled: r.enabled,
        rev: r.rev,
        source: r.source === "upgrade" ? "upgrade" : "owner",
        updatedAt: r.updated_at,
      }
    : null;

export function createSupabaseModuleStore(): ModuleStore {
  return {
    mode: "live",
    async rows(operatorId) {
      const { data } = check(
        await serviceClient()
          .from("cpo_operator_modules")
          .select(COLUMNS)
          .eq("operator_id", operatorId),
      );
      return ((data ?? []) as Row[]).flatMap((r) => toRow(r) ?? []);
    },
    async allRows() {
      const { data } = check(
        await serviceClient().from("cpo_operator_modules").select(COLUMNS),
      );
      const out = new Map<string, ModuleRow[]>();
      for (const r of (data ?? []) as Row[]) {
        const row = toRow(r);
        if (row)
          out.set(r.operator_id, [...(out.get(r.operator_id) ?? []), row]);
      }
      return out;
    },
    async set(actor, key, enabled, expectedRev) {
      check(
        await serviceClient().rpc("cpo_set_module", {
          p_actor: actor.userId,
          p_operator: actor.operatorId,
          p_module: key,
          // null clears the row (back to the deployment's default).
          p_enabled: enabled as boolean,
          p_expected_rev: expectedRev,
        }),
      );
    },
  };
}
