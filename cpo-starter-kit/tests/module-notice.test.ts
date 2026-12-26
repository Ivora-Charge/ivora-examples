import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  moduleDef,
  NOTICE_MODULES,
  pendingNotices,
  resolveSwitches,
  type EnvDefaults,
} from "@/lib/modules";
import { HOST_ROLE } from "@/lib/roles";
import { NO_PERMISSIONS } from "@/lib/hosts";
import type { Location } from "@/lib/server/ivora";
import type { HostRecord, HostStore } from "@/lib/server/hosts/types";
import type {
  ModuleNotice,
  ModuleRow,
  ModuleStore,
} from "@/lib/server/modules/types";
import type { Staff } from "@/lib/server/team/types";

// Site hosts switched on without the Modules page's tick box (seeded on by the
// upgrade, 202611300001_modules.sql, or MODULE_NETWORK=on) shows its notice ("Writes
// to Ivora" and "Limits") to owners and managers until one of them acknowledges it, and
// writes no site key to Ivora before that. Host users' access is not touched: the
// module switch they depend on resolves the same before and after.
//
// The wiring is the real one: getHosts() -> currentModules() -> modulesView() over
// getModules(); only the stores, the signed-in user and the Ivora client are fakes.

const OP = "op-1";
const SITE = 501;
const OTHER_SITE = 502;
const HOST_ID = "demo-host-a";

const env = vi.hoisted(() => ({
  demo: false,
  defaults: {} as Record<string, "on" | "off" | null>,
}));
const who = vi.hoisted(() => ({ current: null as unknown }));
const fakes = vi.hoisted(() => ({
  modules: null as unknown,
  hosts: null as unknown,
  ivora: null as unknown,
}));

vi.mock("@/lib/server/env", () => ({
  isDemo: () => env.demo,
  config: {
    get moduleDefaults() {
      return { defaults: env.defaults, warnings: [] };
    },
    appUrl: "http://localhost:3000",
  },
}));
vi.mock("@/lib/server/auth", () => ({
  AccessDeniedError: class extends Error {},
  currentStaff: async () => who.current,
  requireRole: async () => who.current,
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: unknown }) =>
    h("a", { href }, children as never),
}));
vi.mock("@/lib/server/modules/supabase", () => ({
  createSupabaseModuleStore: () => fakes.modules,
}));
vi.mock("@/lib/server/hosts/supabase", () => ({
  createSupabaseHostStore: () => fakes.hosts,
}));
vi.mock("@/lib/server/ivora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/ivora")>()),
  getIvora: () => fakes.ivora,
}));
vi.mock("@/lib/server/team", () => ({
  getTeam: () => ({ accounts: null }),
}));
vi.mock("@/app/(staff)/module-notice-actions", () => ({
  acknowledgeModuleAction: async () => ({}),
}));

const {
  acknowledgeModule,
  currentModules,
  getModules,
  moduleOn,
  modulesView,
  siteKeysAllowed,
} = await import("@/lib/server/modules");
const { assignSite, getHosts, SITE_KEYS_OFF, writeSiteKeys } =
  await import("@/lib/server/hosts");
const { ModuleNotices } = await import("@/app/(staff)/module-notices");
const {
  createDemoModuleStore,
  decodeDemoNotices,
  encodeDemoNotices,
  memoryDemoNotices,
} = await import("@/lib/server/modules/demo");

const staff = (role: Staff["role"], userId = `user-${role}`): Staff => ({
  userId,
  email: `${role}@example.com`,
  role,
  operatorId: OP,
  operatorName: "Sample Operator",
  demo: false,
  ...(role === HOST_ROLE
    ? {
        host: {
          id: HOST_ID,
          name: "Sample Host A",
          siteIds: [SITE],
          siteKeys: {},
          siteSince: {},
          permissions: { ...NO_PERMISSIONS },
        },
      }
    : {}),
});

/** The module store as Supabase keeps it: rows (possibly seeded) and notices. */
function moduleStore(rows: ModuleRow[]) {
  const notices: ModuleNotice[] = [];
  const store: ModuleStore = {
    mode: "live",
    rows: async () => rows,
    allRows: async () => new Map([[OP, rows]]),
    set: async () => {},
    notices: async () => [...notices],
    // Same rule as cpo_acknowledge_module: owners and managers; the first one kept.
    acknowledge: async (actor, key) => {
      if (actor.role !== "owner" && actor.role !== "manager")
        throw new Error("cpo_not_allowed");
      if (!notices.some((n) => n.module === key))
        notices.push({
          module: key,
          acknowledgedBy: actor.userId,
          acknowledgedAt: new Date().toISOString(),
        });
    },
  };
  return { store, notices };
}

/** One host, its sites, and the keys the kit made for them. */
function hostStore(): HostStore & { assigned: Map<number, string> } {
  const assigned = new Map<number, string>();
  const host: HostRecord = {
    id: HOST_ID,
    name: "Sample Host A",
    contactName: null,
    contactEmail: null,
    contactPhone: null,
    permissions: { ...NO_PERMISSIONS },
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
  };
  return {
    mode: "live",
    assigned,
    list: async () => [host],
    sites: async () =>
      [...assigned].map(([locationId, hostId]) => ({ locationId, hostId })),
    save: async () => HOST_ID,
    archive: async () => [],
    assign: async (_a: Staff, locationId: number, hostId: string | null) => {
      if (hostId) assigned.set(locationId, hostId);
      else assigned.delete(locationId);
    },
    ensureSite: async (_a: Staff, locationId: number) => `key-${locationId}`,
    siteKeys: async () => ({}),
    faultRecipients: async () => [],
  } as unknown as HostStore & { assigned: Map<number, string> };
}

/** Two Ivora locations; records every metadata write. */
function ivora() {
  const locations: Location[] = [
    { id: SITE, name: "Sample Site", metadata: {} },
    { id: OTHER_SITE, name: "Sample Site 2", metadata: {} },
  ];
  const writes: { id: number; metadata: Record<string, string> }[] = [];
  return {
    writes,
    listAllLocations: async () => ({ data: locations, truncated: false }),
    getLocation: async (id: number) => locations.find((l) => l.id === id)!,
    mergeLocationMetadata: async (
      id: number,
      metadata: Record<string, string>,
    ) => {
      writes.push({ id, metadata });
      const l = locations.find((x) => x.id === id)!;
      l.metadata = { ...(l.metadata ?? {}), ...metadata };
      return l;
    },
  };
}

const banner = async (me: Staff) =>
  renderToStaticMarkup(h(ModuleNotices, { me, view: await currentModules() }));

const SEEDED: ModuleRow = {
  module: "network",
  enabled: true,
  rev: 1,
  source: "upgrade",
  updatedAt: "2026-11-30T00:00:00.000Z",
};

const PATHS: [string, ModuleRow[], EnvDefaults, string][] = [
  [
    "seeded on by the upgrade",
    [SEEDED],
    {},
    "by the upgrade that added modules",
  ],
  [
    "MODULE_NETWORK=on",
    [],
    { network: "on" },
    "by this deployment&#x27;s MODULE_NETWORK variable",
  ],
];

describe.each(PATHS)(
  "Site hosts %s, before and after a manager acknowledges",
  (_name, rows, defaults, why) => {
    let m: ReturnType<typeof moduleStore>;
    let iv: ReturnType<typeof ivora>;
    let hs: ReturnType<typeof hostStore>;
    beforeEach(() => {
      env.demo = false;
      env.defaults = defaults as typeof env.defaults;
      m = moduleStore(rows);
      iv = ivora();
      hs = hostStore();
      fakes.modules = m.store;
      fakes.ivora = iv;
      fakes.hosts = hs;
      who.current = staff("manager");
      vi.spyOn(console, "info").mockImplementation(() => {});
    });

    it("shows owners and managers the notice, refuses key writes, then allows them once acknowledged", async () => {
      const manager = staff("manager");
      // The module is on; its notice is pending.
      expect(await moduleOn("network")).toBe(true);
      expect((await currentModules()).pending).toEqual(["network"]);

      // The banner: the same "Writes to Ivora" and "Limits" as the Modules card, and an
      // Acknowledge action, for owners and managers only.
      for (const role of ["owner", "manager"] as const) {
        who.current = staff(role);
        const out = await banner(staff(role));
        expect(out).toContain("<dt>Writes to Ivora</dt>");
        expect(out).toContain(`<dd>${moduleDef("network").ivoraWrites}</dd>`);
        expect(out).toContain("<dt>Limits</dt>");
        expect(out).toContain(
          "RFID and roaming sessions at a site without a key",
        );
        expect(out).toContain(">Acknowledge</button>");
        expect(out).toContain(why);
      }
      for (const role of ["technician", "viewer", HOST_ROLE] as const)
        expect(await banner(staff(role))).toBe("");

      // Before: no site key is written, with the module-off path's result and message.
      who.current = manager;
      const before = await getHosts();
      expect(before.siteKeys).toBe(false);
      expect(await assignSite(before, manager, String(SITE), HOST_ID)).toEqual({
        siteKey: "missing",
      });
      expect(hs.assigned.get(SITE)).toBe(HOST_ID); // the site is still assigned
      await expect(writeSiteKeys(before, manager)).rejects.toThrow(
        SITE_KEYS_OFF,
      );
      expect(iv.writes).toEqual([]);

      // Technicians, viewers and host users can't acknowledge it.
      for (const role of ["technician", "viewer", HOST_ROLE] as const)
        await expect(
          acknowledgeModule(getModules(), staff(role), "network"),
        ).rejects.toMatchObject({ code: "not_allowed" });
      await expect(
        acknowledgeModule(getModules(), manager, "fleet"),
      ).rejects.toMatchObject({ code: "invalid" });
      expect(m.notices).toEqual([]);

      // A manager acknowledges: who and when are kept, for this operator.
      await acknowledgeModule(getModules(), manager, "network");
      expect(m.notices).toEqual([
        {
          module: "network",
          acknowledgedBy: manager.userId,
          acknowledgedAt: expect.any(String),
        },
      ]);
      // A second acknowledgement (another owner) keeps the first.
      await acknowledgeModule(getModules(), staff("owner"), "network");
      expect(m.notices).toHaveLength(1);
      expect(m.notices[0].acknowledgedBy).toBe(manager.userId);

      // After: the banner is gone and the keys are written.
      expect((await currentModules()).pending).toEqual([]);
      for (const role of ["owner", "manager"] as const)
        expect(await banner(staff(role))).toBe("");
      const after = await getHosts();
      expect(after.siteKeys).toBe(true);
      expect(await writeSiteKeys(after, manager)).toEqual({
        ok: 1,
        conflicts: 0,
        failed: 0,
      });
      expect(
        await assignSite(after, manager, String(OTHER_SITE), HOST_ID),
      ).toEqual({ siteKey: "ok" });
      expect(iv.writes).toEqual([
        { id: SITE, metadata: { cpo_site_id: `key-${SITE}` } },
        { id: OTHER_SITE, metadata: { cpo_site_id: `key-${OTHER_SITE}` } },
      ]);
      // The switch host users' sign-in depends on is the same before and after.
      expect(await moduleOn("network")).toBe(true);
    });
  },
);

describe("the notice is not asked for", () => {
  beforeEach(() => {
    env.demo = false;
    fakes.ivora = ivora();
    fakes.hosts = hostStore();
    who.current = staff("owner");
  });

  it("while Site hosts is off, which refuses key writes with the same message", async () => {
    env.defaults = {};
    fakes.modules = moduleStore([]).store;
    const v = await currentModules();
    expect(v.pending).toEqual([]);
    expect(await banner(staff("owner"))).toBe("");
    const d = await getHosts();
    expect(d.siteKeys).toBe(false);
    await expect(writeSiteKeys(d, staff("owner"))).rejects.toThrow(
      SITE_KEYS_OFF,
    );
  });

  it("when an owner turned it on with the tick box: that is the acknowledgement", async () => {
    env.defaults = {};
    const { store, notices } = moduleStore([]);
    fakes.modules = store;
    const { setModule } = await import("@/lib/server/modules");
    vi.spyOn(console, "info").mockImplementation(() => {});
    await setModule(store, staff("owner"), {
      module: "network",
      enabled: true,
      rev: 0,
      acknowledged: true,
    });
    expect(notices.map((n) => n.module)).toEqual(["network"]);
  });

  it("is pending when the notices can't be read: the banner shows and nothing is written", async () => {
    env.defaults = { network: "on" };
    const { store } = moduleStore([]);
    store.notices = async () => {
      throw new Error("secret detail");
    };
    fakes.modules = store;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const v = await modulesView(OP, store);
    expect(v.pending).toEqual(["network"]);
    expect(siteKeysAllowed(v)).toBe(false);
    expect(JSON.stringify(err.mock.calls)).not.toContain("secret detail");
    err.mockRestore();
  });
});

describe("pendingNotices", () => {
  it("lists the modules with a notice that are on and not acknowledged", () => {
    expect(NOTICE_MODULES).toEqual(["network"]);
    const on = resolveSwitches({ network: true }, {});
    expect(pendingNotices(on, [])).toEqual(["network"]);
    expect(pendingNotices(on, ["network"])).toEqual([]);
    expect(pendingNotices(resolveSwitches({}, {}), [])).toEqual([]);
  });
});

describe("demo mode", () => {
  it("keeps the acknowledgement in the visitor's own cookie, owners and managers only", async () => {
    const notices = memoryDemoNotices();
    const store = createDemoModuleStore(
      { load: async () => ({}), save: async () => {} },
      notices,
    );
    await expect(
      store.acknowledge(staff("technician"), "network"),
    ).rejects.toMatchObject({ code: "not_allowed" });
    await expect(
      store.acknowledge(staff("manager"), "fleet"),
    ).rejects.toMatchObject({ code: "invalid" });
    await store.acknowledge(staff("manager"), "network");
    await store.acknowledge(staff("owner"), "network");
    expect(await store.notices(OP)).toEqual([
      {
        module: "network",
        acknowledgedBy: "user-manager",
        acknowledgedAt: expect.any(String),
      },
    ]);
  });

  it("reads back what it wrote and nothing it does not know", () => {
    const at = "2026-12-26T00:00:00.000Z";
    expect(
      decodeDemoNotices(encodeDemoNotices({ network: ["u1", at] })),
    ).toEqual({ network: ["u1", at] });
    expect(decodeDemoNotices("%%%")).toEqual({});
    expect(decodeDemoNotices(undefined)).toEqual({});
    const unknown = Buffer.from(
      JSON.stringify({ v: 1, a: { fleet: ["u1", at], rewards: ["u1", at] } }),
    ).toString("base64url");
    expect(decodeDemoNotices(unknown)).toEqual({});
  });
});

describe("where the banner shows", () => {
  it("is on Overview and Hosts", () => {
    for (const page of ["app/(staff)/page.tsx", "app/(staff)/hosts/page.tsx"])
      expect(readFileSync(page, "utf8")).toMatch(
        /<ModuleNotices me=\{me\} view=\{modules\} \/>/,
      );
  });
});
