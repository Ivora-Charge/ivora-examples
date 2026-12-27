import { renderToReadableStream } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "@/lib/roles";
import type { ChargerDeps } from "@/lib/server/chargers";
import type { Station } from "@/lib/server/ivora";
import type { Staff } from "@/lib/server/team/types";

// The real charger page and the real view of a charger; only the signed-in user, the
// stations Ivora lists and the kit's records are replaced.

const state = vi.hoisted(() => ({
  staff: null as unknown,
  deps: null as unknown,
}));
vi.mock("@/lib/server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/auth")>()),
  requireNetworkReader: async () => state.staff,
}));
vi.mock("@/lib/server/chargers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/chargers")>()),
  getChargers: () => state.deps,
}));
vi.mock("@/app/(staff)/chargers/zone", () => ({
  companyZone: async () => null,
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "cpo.example.test" }),
}));

const { default: Page } = await import("@/app/(staff)/chargers/[key]/page");

const USERNAME_LINE =
  "The charger must send the username as well as the password.";
const MOVE_BUTTON = "Move to the project address";

const onProject = {
  name: "p42-CPO-DEPOT-01",
  charger_id: "CPO-DEPOT-01",
  connection_url: "wss://ocpp.example.test/42/CPO-DEPOT-01",
  connection_base_url: "wss://ocpp.example.test/42/",
  username: "CPO-DEPOT-01",
};
const byName = {
  name: "CPO-DEPOT-01",
  charger_id: null,
  connection_url: "wss://legacy.example.test/sp1/CPO-DEPOT-01",
  connection_base_url: null,
  username: "CPO-DEPOT-01",
};
const connected = {
  protocol: "ocpp1.6",
  last_seen: "2026-10-01T00:00:00.000Z",
};

/** The page's HTML; `station` null: the kit has a record, Ivora no longer has it. */
async function page(role: Role, station: Partial<Station> | null, url: string) {
  state.staff = {
    userId: "00000000-0000-4000-8000-0000000000a1",
    email: "staff@example.com",
    role,
    operatorId: "op-1",
    operatorName: "Sample Operator",
    demo: false,
  } satisfies Staff;
  state.deps = {
    ivora: {
      mode: "live",
      listAllStations: async () => ({
        data: station
          ? [
              {
                id: 70,
                location_id: 5,
                online: false,
                connectors: [],
                ...station,
              },
            ]
          : [],
        truncated: false,
      }),
      listAllLocations: async () => ({
        data: [{ id: 5, name: "Depot" }],
        truncated: false,
      }),
    },
    store: {
      list: async () => [
        {
          id: "rec-1",
          name: "CPO-DEPOT-01",
          label: null,
          locationId: 5,
          newSite: null,
          connectors: 1,
          stationId: 70,
          connectionUrl: url,
          passwordSetAt: "2026-10-01T00:00:00.000Z",
          removedAt: null,
          codes: [],
          connectionTest: null,
          remoteTest: null,
        },
      ],
    },
  } as unknown as ChargerDeps;
  // The page has an async part (the stickers), so it is streamed to the end.
  const stream = await renderToReadableStream(
    await Page({
      params: Promise.resolve({ key: "rec-1" }),
      searchParams: Promise.resolve({ tab: "configuration" }),
    }),
  );
  return new Response(stream).text();
}

describe("the charger page's address", () => {
  beforeEach(() => {
    state.staff = null;
    state.deps = null;
  });

  it("does not call a deleted project-address charger's address legacy, and says its station is gone", async () => {
    const out = await page("owner", null, onProject.connection_url);
    expect(out).toContain(onProject.connection_url);
    expect(out).toContain("Ivora no longer has this charger&#x27;s station");
    expect(out).not.toContain("legacy address");
    expect(out).not.toContain(USERNAME_LINE);
  });

  it("says a connected charger registered by name must send the username", async () => {
    const out = await page(
      "owner",
      { ...byName, ...connected },
      byName.connection_url,
    );
    expect(out).toContain("(legacy address)");
    expect(out).toContain(USERNAME_LINE);
    expect(out).not.toContain(MOVE_BUTTON);
  });

  it("tells a viewer the same, without a move button they can't use", async () => {
    const out = await page("viewer", byName, byName.connection_url);
    expect(out).toContain(USERNAME_LINE);
    expect(out).not.toContain(MOVE_BUTTON);
    // The same charger, for someone who can move it.
    const editor = await page("technician", byName, byName.connection_url);
    expect(editor).toContain(USERNAME_LINE);
    expect(editor).toContain(MOVE_BUTTON);
  });

  it.each([
    ["with project addresses on", {}],
    [
      "with project addresses off",
      {
        connection_url:
          "wss://legacy.example.test/sp1/p42-CPO-DEPOT-01/CPO-DEPOT-01",
        connection_base_url: null,
      },
    ],
  ])(
    "does not ask a charger registered with charger_id for the username (%s)",
    async (_, o) => {
      const out = await page(
        "owner",
        { ...onProject, ...o },
        onProject.connection_url,
      );
      expect(out).toContain("Username (charge point ID)");
      expect(out).not.toContain(USERNAME_LINE);
    },
  );
});
