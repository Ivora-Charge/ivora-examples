import "server-only";
import { z } from "zod";
import { atLeast } from "@/lib/roles";
import { isModuleKey, MODULE_KEYS, type ModuleKey } from "@/lib/modules";
import {
  modulesNotAllowed,
  modulesStale,
  type ModuleRow,
  type ModuleStore,
} from "./types";

// Demo mode keeps the switches in the visitor's own cookie (see demo-cookie.ts), like
// the demo team and hosts: nothing is written anywhere else.

const stateSchema = z.object({
  v: z.literal(1),
  // module -> [enabled, rev]
  m: z.record(z.string(), z.tuple([z.boolean(), z.number().int().positive()])),
});

export type DemoModules = Partial<Record<ModuleKey, [boolean, number]>>;

export interface DemoModuleStore {
  load(): Promise<DemoModules>;
  save(state: DemoModules): Promise<void>;
}

export const encodeDemoModules = (s: DemoModules) =>
  Buffer.from(JSON.stringify({ v: 1, m: s })).toString("base64url");

/** Whatever the cookie holds, back to switches; anything unreadable is "none set". */
export function decodeDemoModules(raw: string | undefined): DemoModules {
  if (!raw) return {};
  try {
    const p = stateSchema.parse(
      JSON.parse(Buffer.from(raw, "base64url").toString("utf8")),
    );
    const out: DemoModules = {};
    for (const [k, v] of Object.entries(p.m)) if (isModuleKey(k)) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

const SEEDED = "2026-01-01T00:00:00.000Z";

export function createDemoModuleStore(store: DemoModuleStore): ModuleStore {
  const rows = async (): Promise<ModuleRow[]> => {
    const s = await store.load();
    return MODULE_KEYS.flatMap((k) =>
      s[k]
        ? [
            {
              module: k,
              enabled: s[k][0],
              rev: s[k][1],
              source: "owner" as const,
              updatedAt: SEEDED,
            },
          ]
        : [],
    );
  };
  return {
    mode: "demo",
    rows,
    async allRows() {
      return new Map();
    },
    async set(actor, key, enabled, expectedRev) {
      if (!atLeast(actor.role, "owner") || actor.host)
        throw modulesNotAllowed();
      const s = await store.load();
      if ((s[key]?.[1] ?? 0) !== expectedRev) throw modulesStale();
      if (enabled === null) delete s[key];
      else s[key] = [enabled, (s[key]?.[1] ?? 0) + 1];
      await store.save(s);
    },
  };
}
