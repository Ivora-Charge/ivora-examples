import { beforeEach, describe, expect, it, vi } from "vitest";

// SQD-236: the Site hosts module is off by default, and while it is off a host user
// is not signed in at all (their login is kept, not deleted). Operator staff are not
// affected, and neither are the demo's sample hosts, which are sample data in the
// visitor's own cookie.

const state = vi.hoisted(() => ({
  mode: "live" as "live" | "demo",
  role: "host" as string,
  network: false,
  asked: [] as string[],
}));

vi.mock("@/lib/server/team", () => ({
  getTeam: () => ({
    backend: {
      mode: state.mode,
      staffForUser: async (userId: string) => ({
        userId,
        email: "someone@example.com",
        role: state.role,
        operatorId: "op-1",
        operatorName: "Sample Operator",
        demo: state.mode === "demo",
        host: state.role === "host" ? { id: "host-1" } : null,
      }),
    },
    accounts: { currentUser: async () => ({ id: "user-1" }) },
  }),
}));
vi.mock("@/lib/server/hosts/demo-cookie", () => ({
  demoViewAs: async () => "demo-host-user",
}));
vi.mock("@/lib/server/modules", () => ({
  modulesView: async (operatorId: string) => {
    state.asked.push(operatorId);
    return { switches: { network: state.network } };
  },
}));

import { currentStaff } from "@/lib/server/auth";

beforeEach(() => {
  Object.assign(state, { mode: "live", role: "host", network: false });
  state.asked.length = 0;
});

describe("host logins and the Site hosts module", () => {
  it("refuses a host user while the module is off, as if they were not on the team", async () => {
    expect(await currentStaff()).toBeNull();
    expect(state.asked).toEqual(["op-1"]);
  });

  it("signs a host user in once the operator turned the module on", async () => {
    state.network = true;
    expect(await currentStaff()).toMatchObject({ role: "host" });
  });

  it("never asks for operator staff: their sign-in does not depend on the module", async () => {
    state.role = "viewer";
    expect(await currentStaff()).toMatchObject({ role: "viewer" });
    expect(state.asked).toEqual([]);
  });

  it("keeps the demo's sample hosts whatever the switch says", async () => {
    state.mode = "demo";
    expect(await currentStaff()).toMatchObject({ role: "host", demo: true });
    expect(state.asked).toEqual([]);
  });
});
