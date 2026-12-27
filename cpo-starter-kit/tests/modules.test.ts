import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  MODULE_DEFS,
  MODULE_KEYS,
  modulesFor,
  parseModuleFlag,
  resolveSwitches,
  type ModuleKey,
} from "@/lib/modules";
import type { Staff } from "@/lib/server/team/types";
import {
  createDemoModuleStore,
  decodeDemoModules,
  encodeDemoModules,
  type DemoModules,
} from "@/lib/server/modules/demo";
import { modulesView, setModule } from "@/lib/server/modules";
import { AccessDeniedError } from "@/lib/server/auth";
import { ModulesBody } from "@/app/(staff)/settings/modules/view";

const role = vi.hoisted(() => ({ current: "owner" as string }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: () => {
    throw new Error("NEXT_REDIRECT");
  },
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: unknown }) =>
    h("a", { href }, children as never),
}));
vi.mock("@/lib/server/auth", () => ({
  AccessDeniedError: class extends Error {},
  currentStaff: async () => null,
  requireRole: async () => ({ role: role.current, userId: "u1" }),
}));
vi.mock("@/app/(staff)/settings/modules/actions", () => ({
  setModuleAction: async () => ({}),
  resetDemoModulesAction: async () => {},
}));
vi.mock("@/lib/server/env", () => ({
  isDemo: () => true,
  config: { moduleDefaults: { defaults: {}, warnings: [] } },
}));

const staff = (role: Staff["role"]): Staff => ({
  userId: "u1",
  operatorId: "op1",
  email: "a@example.com",
  role,
  operatorName: "Sample Operator",
  demo: false,
});

describe("module list", () => {
  it("names each module once, with its own variable, and rewards are not offered", () => {
    expect(MODULE_DEFS.map((d) => d.key)).toEqual([...MODULE_KEYS]);
    expect(new Set(MODULE_DEFS.map((d) => d.envVar)).size).toBe(
      MODULE_KEYS.length,
    );
    for (const d of MODULE_DEFS)
      expect(d.envVar).toBe(`MODULE_${d.key.toUpperCase()}`);
    expect(MODULE_KEYS).not.toContain("rewards" as never);
  });
});

describe("parseModuleFlag", () => {
  it.each([
    ["on", "on"],
    ["ON", "on"],
    [" 1 ", "on"],
    ["true", "on"],
    ["Yes", "on"],
    ["off", "off"],
    ["0", "off"],
    ["FALSE", "off"],
    ["no", "off"],
  ])("%s is %s", (raw, value) =>
    expect(parseModuleFlag(raw)).toEqual({ value, invalid: false }),
  );
  it.each([undefined, "", "  ", "demo", "DEMO"])("%s is no default", (raw) =>
    expect(parseModuleFlag(raw)).toEqual({ value: null, invalid: false }),
  );
  it("flags anything else as invalid and gives no default", () => {
    expect(parseModuleFlag("enabled")).toEqual({ value: null, invalid: true });
  });
});

describe("resolution", () => {
  it("is off everywhere when nothing is set", () => {
    expect(Object.values(resolveSwitches({}, {}))).toEqual(
      MODULE_KEYS.map(() => false),
    );
  });

  it("takes the stored row first, then the environment, then off", () => {
    const r = resolveSwitches(
      { roaming: false, firmware: true },
      { roaming: "on", firmware: "off", promotions: "on", fleet: "off" },
    );
    expect(r.roaming).toBe(false); // the row beats an "on" variable
    expect(r.firmware).toBe(true); // the row beats an "off" variable
    expect(r.promotions).toBe(true); // the variable alone
    expect(r.fleet).toBe(false);
    expect(r.remote_commands).toBe(false); // the built-in default
  });

  it("switches Host payouts off while Site hosts is off, and back on with it", () => {
    const stored = { host_payouts: true };
    expect(resolveSwitches(stored, {}).host_payouts).toBe(false);
    expect(
      resolveSwitches({ ...stored, network: false }, {}).host_payouts,
    ).toBe(false);
    const on = resolveSwitches({ ...stored, network: true }, {});
    expect(on.network && on.host_payouts).toBe(true);
    // The dependency can come from the environment too.
    expect(resolveSwitches(stored, { network: "on" }).host_payouts).toBe(true);
    // And Host payouts alone never turns Site hosts on.
    expect(resolveSwitches(stored, {}).network).toBe(false);
  });

  it("leaves the other modules alone when one is off", () => {
    const r = resolveSwitches({ network: false, fleet: true }, {});
    expect(r.fleet).toBe(true);
  });
});

describe("modulesFor on resolved switches", () => {
  it("shows Cards only when the Fleet switch is on, for the operator's staff", () => {
    const slugs = (s: ReturnType<typeof resolveSwitches>) =>
      modulesFor(staff("owner"), s).map((m) => m.slug);
    expect(slugs(resolveSwitches({}, {}))).not.toContain("cards");
    expect(slugs(resolveSwitches({}, { fleet: "on" }))).toContain("cards");
    expect(
      slugs(resolveSwitches({ fleet: false }, { fleet: "on" })),
    ).not.toContain("cards");
  });
});

describe("the demo store", () => {
  const memory = (initial: DemoModules = {}) => {
    let state = initial;
    return {
      load: async () => state,
      save: async (s: DemoModules) => {
        state = s;
      },
      get: () => state,
    };
  };

  it("lets the owner set, change and clear a switch, with revisions", async () => {
    const m = memory();
    const store = createDemoModuleStore(m);
    await store.set(staff("owner"), "roaming", true, 0);
    expect((await store.rows("op1"))[0]).toMatchObject({
      module: "roaming",
      enabled: true,
      rev: 1,
      source: "owner",
    });
    await store.set(staff("owner"), "roaming", false, 1);
    expect((await store.rows("op1"))[0]).toMatchObject({
      enabled: false,
      rev: 2,
    });
    await store.set(staff("owner"), "roaming", null, 2);
    expect(await store.rows("op1")).toEqual([]);
  });

  it("refuses a stale revision and anyone but an owner", async () => {
    const store = createDemoModuleStore(memory({ fleet: [true, 3] }));
    await expect(
      store.set(staff("owner"), "fleet", false, 2),
    ).rejects.toMatchObject({ code: "stale" });
    await expect(
      store.set(staff("owner"), "firmware", true, 1),
    ).rejects.toMatchObject({ code: "stale" });
    for (const role of ["manager", "technician", "viewer", "host"] as const)
      await expect(
        store.set(staff(role), "fleet", false, 3),
      ).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("reads a damaged cookie as nothing set", () => {
    expect(decodeDemoModules("%%%")).toEqual({});
    expect(decodeDemoModules(undefined)).toEqual({});
    const good = encodeDemoModules({ fleet: [true, 1] });
    expect(decodeDemoModules(good)).toEqual({ fleet: [true, 1] });
    const unknown = Buffer.from(
      JSON.stringify({ v: 1, m: { rewards: [true, 1], fleet: [false, 2] } }),
    ).toString("base64url");
    expect(decodeDemoModules(unknown)).toEqual({ fleet: [false, 2] });
  });
});

describe("setModule", () => {
  const input = (module: unknown, rev: unknown = 0) => ({
    module,
    enabled: true,
    rev,
  });
  const store = () => ({
    mode: "demo" as const,
    rows: vi.fn(),
    allRows: vi.fn(),
    set: vi.fn(async () => {}),
    notices: vi.fn(async () => []),
    acknowledge: vi.fn(async () => {}),
  });

  it("checks the role before touching the store", async () => {
    for (const role of ["manager", "technician", "viewer", "host"] as const) {
      const s = store();
      await expect(
        setModule(s, staff(role), input("fleet")),
      ).rejects.toBeInstanceOf(AccessDeniedError);
      expect(s.set).not.toHaveBeenCalled();
    }
  });

  it("refuses an unknown module or revision, and logs the user ID, not the email", async () => {
    const s = store();
    await expect(
      setModule(s, staff("owner"), input("rewards")),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      setModule(s, staff("owner"), input("fleet", "-1")),
    ).rejects.toMatchObject({ code: "stale" });
    expect(s.set).not.toHaveBeenCalled();
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    await setModule(s, staff("owner"), input("fleet", "2"));
    expect(s.set).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1" }),
      "fleet" satisfies ModuleKey,
      true,
      2,
    );
    expect(JSON.stringify(log.mock.calls)).toContain("u1");
    expect(JSON.stringify(log.mock.calls)).not.toContain("example.com");
    log.mockRestore();
  });
});

describe("turning on a module that states limits", () => {
  const store = () => ({
    mode: "demo" as const,
    rows: vi.fn(),
    allRows: vi.fn(),
    set: vi.fn(async () => {}),
    notices: vi.fn(async () => []),
    acknowledge: vi.fn(async () => {}),
  });
  const on = (module: ModuleKey, acknowledged?: boolean) => ({
    module,
    enabled: true,
    rev: 0,
    acknowledged,
  });

  it("Site hosts is off unless someone turned it on, and says what host users can't see", () => {
    expect(resolveSwitches({}, {}).network).toBe(false);
    const limits = MODULE_DEFS.find((d) => d.key === "network")?.limits ?? "";
    for (const text of [
      "only what the kit can attribute",
      "RFID and roaming sessions at a site without a key",
      "still running from before the site was theirs",
      "cleared faults",
      "Operator staff always see everything",
    ])
      expect(limits).toContain(text);
  });

  it("refuses Site hosts until the owner confirms having read its limits", async () => {
    const s = store();
    for (const ack of [undefined, false])
      await expect(
        setModule(s, staff("owner"), on("network", ack)),
      ).rejects.toMatchObject({
        code: "invalid",
        message: expect.stringContaining("limits of Site hosts"),
      });
    expect(s.set).not.toHaveBeenCalled();
    vi.spyOn(console, "info").mockImplementation(() => {});
    expect(s.acknowledge).not.toHaveBeenCalled();
    await setModule(s, staff("owner"), on("network", true));
    expect(s.set).toHaveBeenCalledTimes(1);
    // The tick box is the acknowledgement of its notice, recorded before the switch.
    expect(s.acknowledge).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1" }),
      "network",
    );
    expect(s.acknowledge.mock.invocationCallOrder[0]).toBeLessThan(
      s.set.mock.invocationCallOrder[0],
    );
    // Turning it off, and a module without stated limits, need no confirmation.
    await setModule(s, staff("owner"), { ...on("network"), enabled: false });
    await setModule(s, staff("owner"), on("fleet"));
    expect(s.set).toHaveBeenCalledTimes(3);
    expect(s.acknowledge).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});

describe("modulesView", () => {
  const rows = (...r: [ModuleKey, boolean][]) =>
    r.map(([module, enabled]) => ({
      module,
      enabled,
      rev: 1,
      source: "owner" as const,
      updatedAt: "2026-01-01T00:00:00.000Z",
    }));
  const store = (read: () => Promise<ReturnType<typeof rows>>) => ({
    mode: "live" as const,
    rows: vi.fn(read),
    allRows: vi.fn(),
    set: vi.fn(),
    notices: vi.fn(async () => []),
    acknowledge: vi.fn(),
  });

  it("resolves an operator's rows", async () => {
    const v = await modulesView(
      "op1",
      store(async () => rows(["roaming", true], ["host_payouts", true])),
    );
    expect(v.switches.roaming).toBe(true);
    expect(v.switches.host_payouts).toBe(false); // Site hosts is off
    expect(v.unreadable).toBe(false);
  });

  it("falls back to the environment when the rows cannot be read, without leaking details", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const v = await modulesView(
      "op1",
      store(async () => {
        throw new Error("secret detail");
      }),
    );
    expect(v.unreadable).toBe(true);
    expect(Object.values(v.switches).every((on) => !on)).toBe(true);
    expect(JSON.stringify(err.mock.calls)).not.toContain("secret detail");
    err.mockRestore();
  });

  it("reads nothing without an operator", async () => {
    const s = store(async () => []);
    await modulesView(null, s);
    expect(s.rows).not.toHaveBeenCalled();
  });
});

describe("Settings → Modules", () => {
  const view = (...r: [ModuleKey, boolean, "owner" | "upgrade"][]) => {
    const rows = r.map(([module, enabled, source]) => ({
      module,
      enabled,
      rev: 4,
      source,
      updatedAt: "2026-01-01T00:00:00.000Z",
    }));
    return {
      switches: resolveSwitches(
        Object.fromEntries(rows.map((x) => [x.module, x.enabled])),
        {},
      ),
      rows,
      warnings: ["MODULE_FIRMWARE is not on or off, so it is ignored."],
      unreadable: false,
      notices: [],
      pending: [],
    };
  };

  it("gives an owner a button per module, the revision and the off warning", () => {
    const out = renderToStaticMarkup(
      h(ModulesBody, {
        canEdit: true,
        demo: false,
        view: view(
          ["roaming", true, "upgrade"],
          ["host_payouts", true, "owner"],
        ),
      }),
    );
    for (const d of MODULE_DEFS) expect(out).toContain(d.label);
    expect(out).toContain("On since the upgrade");
    expect(out).toContain("changes nothing in Ivora");
    expect(out).toContain('value="4"'); // the revision the change is based on
    expect(out).toContain("Turn off");
    expect(out).toContain("Turn on");
    expect(out).toContain("Use the deployment default");
    expect(out).toContain("MODULE_FIRMWARE is not on or off");
    // Host payouts is wanted but Site hosts is off.
    expect(out).toContain("Off because Site hosts is off");
    // Site hosts is off: its card states the limits, and the form asks the owner to
    // confirm them before it is turned on (in demo mode too: the same component).
    expect(out).toContain("<dt>Limits</dt>");
    expect(out).toContain("RFID and roaming sessions at a site without a key");
    expect(out).toContain("I have read the limits of Site hosts above");
    expect(out.match(/name="acknowledged"/g)).toHaveLength(1);
    // Once it is on there is nothing left to confirm.
    const on = renderToStaticMarkup(
      h(ModulesBody, {
        canEdit: true,
        demo: true,
        view: view(["network", true, "owner"]),
      }),
    );
    expect(on).toContain("<dt>Limits</dt>");
    expect(on).not.toContain('name="acknowledged"');
  });

  it("shows a manager the same facts and no way to change them", () => {
    const out = renderToStaticMarkup(
      h(ModulesBody, {
        canEdit: false,
        demo: false,
        view: view(["roaming", true, "upgrade"]),
      }),
    );
    expect(out).toContain("Only an owner can change modules");
    expect(out).toContain("API key scopes");
    expect(out).not.toContain("<form");
    expect(out).not.toContain("<button");
  });

  it("answers 404 to technicians and viewers, and renders for managers and owners", async () => {
    const { default: Page } =
      await import("@/app/(staff)/settings/modules/page");
    for (const r of ["technician", "viewer"]) {
      role.current = r;
      await expect(Page()).rejects.toThrow("NEXT_NOT_FOUND");
    }
    for (const r of ["manager", "owner"]) {
      role.current = r;
      await expect(Page()).resolves.toBeTruthy();
    }
  });
});
