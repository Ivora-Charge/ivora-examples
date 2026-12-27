import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canMoveToProjectAddress,
  LEGACY_ADDRESS_NOTICE,
  PASSWORD_ONLY_LINE,
} from "@/lib/address";
import type { Backend } from "@/lib/server/backend";
import { demoBackend } from "@/lib/server/demo-backend";
import { reportPdf } from "@/lib/pdf";
import { HttpError } from "@/lib/server/errors";
import { IvoraClient, liveBackend } from "@/lib/server/ivora";
import {
  addCharger,
  chargerWithSite,
  createSite,
  moveToProjectAddress,
  setBackendForTests,
} from "@/lib/server/service";
import { resetStoreForTests } from "@/lib/server/store";
import type { Charger } from "@/lib/types";

// New chargers register with charger_id (the project address, which takes a password
// alone). Only Ivora's own project_urls_disabled makes the kit register by name; the
// move to the project address is offered only before the charger first connects.
// The Ivora API is mocked at the HTTP boundary: no network, no credentials.

type Call = { method: string; path: string; key: string | null; body: unknown };
type Reply = { status: number; body: unknown };

const apiError = (code: string) => ({
  error: { code, message: `${code} message` },
  request_id: "req_1",
});
const op = (status: string) => ({
  id: "op_1",
  tenant_id: 42,
  status,
  result: { applied: "stored" },
  created_at: "",
  updated_at: "",
});

type FakeStation = {
  id: number;
  name: string;
  charger_id: string | null;
  online: boolean;
  protocol: string | null;
  vendor: string | null;
  model: string | null;
  last_seen: string | null;
  connection_url: string;
  connection_base_url: string | null;
  username: string;
  connectors: { id: number; number: number }[];
};

const onProject = (id: string) => ({
  name: `p42-${id}`,
  charger_id: id,
  connection_url: `wss://ocpp.example.test/42/${id}`,
  connection_base_url: "wss://ocpp.example.test/42/",
  username: id,
});
const onLegacy = (name: string) => ({
  name,
  charger_id: null,
  connection_url: `wss://legacy.example.test/sp1/${name}`,
  connection_base_url: null,
  username: name,
});

const isCreateWithChargerId = (c: Call) =>
  c.method === "POST" &&
  c.path.endsWith("/stations") &&
  (c.body as { charger_id?: string }).charger_id !== undefined;

/** A small fake of the stations API; `override` answers first. */
function fakeIvora() {
  const calls: Call[] = [];
  const state = {
    station: null as FakeStation | null,
    override: null as null | ((c: Call) => Reply | undefined),
  };
  const route = (c: Call): Reply => {
    if (c.method === "POST" && c.path.endsWith("/stations")) {
      const b = c.body as { charger_id?: string; name?: string };
      state.station = {
        id: 7,
        online: false,
        protocol: null,
        vendor: null,
        model: null,
        last_seen: null,
        connectors: [{ id: 701, number: 1 }],
        ...(b.charger_id ? onProject(b.charger_id) : onLegacy(b.name!)),
      };
      return { status: 201, body: state.station };
    }
    if (c.path.endsWith("/stations/7/credentials"))
      return { status: 202, body: op("succeeded") };
    if (c.method === "PATCH" && c.path.endsWith("/stations/7")) {
      const s = state.station!;
      if (s.protocol || s.last_seen)
        return { status: 409, body: apiError("station_connected") };
      Object.assign(
        s,
        onProject((c.body as { charger_id: string }).charger_id),
      );
      return { status: 202, body: op("succeeded") };
    }
    if (c.method === "GET" && c.path.endsWith("/stations/7"))
      return { status: 200, body: state.station };
    throw new Error(`Unexpected ${c.method} ${c.path}`);
  };
  const fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      path: new URL(String(input)).pathname,
      key: new Headers(init?.headers).get("idempotency-key"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const r = state.override?.(call) ?? route(call);
    return new Response(JSON.stringify(r.body), {
      status: r.status,
      headers: { "Content-Type": "application/json" },
    });
  });
  const live = liveBackend(
    new IvoraClient({
      apiKey: "test-key",
      tenantId: "42",
      origin: "https://api.ivoracharge.com",
      fetch: fetch as unknown as typeof globalThis.fetch,
      sleep: async () => {},
    }),
  );
  const backend: Backend = {
    ...live,
    async createLocation() {
      return "5";
    },
  };
  setBackendForTests(backend);
  return { calls, state };
}

const stationPosts = (calls: Call[]) =>
  calls.filter((c) => c.method === "POST" && c.path.endsWith("/stations"));

async function add(name = "ik-depot-1") {
  const site = await createSite({ name: "Site", address: "1 Main St" });
  return addCharger({ siteId: site.id, name });
}

describe("registering new chargers on the project address", () => {
  beforeEach(() => resetStoreForTests());
  afterEach(() => setBackendForTests(null));

  it("sends charger_id, not name, and keeps the project address", async () => {
    const api = fakeIvora();
    const r = await add();
    const [post] = stationPosts(api.calls);
    expect(post.key).toBe(`${r.charger.id}:station`);
    expect(post.body).toMatchObject({
      charger_id: "ik-depot-1",
      location_id: 5,
      connectors: 1,
      external_reference: `installer-kit:charger:${r.charger.id}`,
    });
    expect(post.body).not.toHaveProperty("name");
    expect(r.notice).toBeUndefined();
    expect(r.charger).toMatchObject({
      connectionUrl: "wss://ocpp.example.test/42/ik-depot-1",
      connectionBaseUrl: "wss://ocpp.example.test/42/",
      username: "ik-depot-1",
      registeredByName: false,
    });
    expect(canMoveToProjectAddress(r.charger)).toBe(false);
  });

  it("registers by name only after project_urls_disabled, and says so", async () => {
    const api = fakeIvora();
    api.state.override = (c) =>
      isCreateWithChargerId(c)
        ? { status: 409, body: apiError("project_urls_disabled") }
        : undefined;
    const r = await add();
    const posts = stationPosts(api.calls);
    expect(posts).toHaveLength(2);
    expect(posts[0].body).toMatchObject({ charger_id: "ik-depot-1" });
    expect(posts[1].key).toBe(`${r.charger.id}:station-by-name`);
    expect(posts[1].body).toMatchObject({ name: "ik-depot-1" });
    expect(posts[1].body).not.toHaveProperty("charger_id");
    expect(r.notice).toBe(LEGACY_ADDRESS_NOTICE);
    expect(r.notice).toMatch(/Project addresses are turned off/);
    expect(r.charger).toMatchObject({
      connectionBaseUrl: null,
      registeredByName: true,
      username: "ik-depot-1",
    });
    expect(r.password).not.toBeNull();
  });

  it.each([
    [409, "station_name_taken"],
    [409, "project_urls_unavailable"],
    [409, "global_charger_url_retired"],
    [400, "invalid_request"],
    [422, "invalid_request"],
    [402, "payment_method_required"],
  ])("never falls back to name on %s %s", async (status, code) => {
    const api = fakeIvora();
    api.state.override = (c) =>
      c.method === "POST" && c.path.endsWith("/stations")
        ? { status, body: apiError(code) }
        : undefined;
    await expect(add()).rejects.toMatchObject({ code });
    const posts = stationPosts(api.calls);
    expect(posts).toHaveLength(1);
    expect(posts[0].body).not.toHaveProperty("name");
  });

  it.each([
    [
      "a lost answer (503 outcome_unknown)",
      (): Reply => ({ status: 503, body: apiError("outcome_unknown") }),
    ],
    [
      "a network failure or timeout",
      (): Reply => {
        throw new TypeError("fetch failed");
      },
    ],
  ])(
    "never falls back to name on an uncertain outcome: %s",
    async (_, reply) => {
      const api = fakeIvora();
      api.state.override = (c) =>
        c.method === "POST" && c.path.endsWith("/stations")
          ? reply()
          : undefined;
      await expect(add()).rejects.toBeTruthy();
      const posts = stationPosts(api.calls);
      expect(posts.length).toBeGreaterThan(0);
      // Every attempt (the client may retry with the same key) asked for charger_id.
      for (const p of posts) {
        expect(p.key).not.toMatch(/station-by-name$/);
        expect(p.body).toMatchObject({ charger_id: "ik-depot-1" });
        expect(p.body).not.toHaveProperty("name");
      }
    },
  );
});

describe("the name the kit shows (charger_id ?? name)", () => {
  beforeEach(() => resetStoreForTests());
  afterEach(() => setBackendForTests(null));

  it("shows the charger ID, not Ivora's p<project id>- name, in the wizard and the report", async () => {
    const api = fakeIvora();
    const r = await add();
    // Ivora's own name for the station carries the project prefix.
    expect(api.state.station?.name).toBe("p42-ik-depot-1");
    // What the wizard shows (the charger it gets back from the kit).
    expect(r.charger.name).toBe("ik-depot-1");
    const { charger, site } = chargerWithSite(r.charger.id);
    const pdf = await PDFDocument.load(
      await reportPdf({ charger, site, stickerBase: null }),
    );
    expect(pdf.getTitle()).toBe("Commissioning report ik-depot-1");
  });

  it("keeps the name of a charger registered by name", async () => {
    const api = fakeIvora();
    api.state.override = (c) =>
      isCreateWithChargerId(c)
        ? { status: 409, body: apiError("project_urls_disabled") }
        : undefined;
    const r = await add();
    expect(api.state.station?.name).toBe("ik-depot-1");
    expect(r.charger.name).toBe("ik-depot-1");
  });

  it("keeps the name of a charger registered by name, and shows the charger ID after a move", async () => {
    const api = fakeIvora();
    api.state.override = (c) =>
      isCreateWithChargerId(c)
        ? { status: 409, body: apiError("project_urls_disabled") }
        : undefined;
    const r = await add();
    expect(r.charger.name).toBe("ik-depot-1");
    api.state.override = null;
    const moved = await moveToProjectAddress(r.charger.id);
    expect(api.state.station?.name).toBe("p42-ik-depot-1");
    expect(moved.charger.name).toBe("ik-depot-1");
  });
});

describe("moving a charger registered by name to the project address", () => {
  beforeEach(() => resetStoreForTests());
  afterEach(() => setBackendForTests(null));

  async function byName() {
    const api = fakeIvora();
    api.state.override = (c) =>
      isCreateWithChargerId(c)
        ? { status: 409, body: apiError("project_urls_disabled") }
        : undefined;
    const r = await add();
    api.state.override = null;
    return { api, r };
  }

  it("is offered only before the first connection", () => {
    const c: Pick<
      Charger,
      "registeredByName" | "connectionBaseUrl" | "state" | "boot"
    > = {
      registeredByName: true,
      connectionBaseUrl: null,
      state: "waiting",
      boot: undefined,
    };
    expect(canMoveToProjectAddress(c)).toBe(true);
    for (const state of ["connected", "booted", "offline"] as const)
      expect(canMoveToProjectAddress({ ...c, state })).toBe(false);
    expect(
      canMoveToProjectAddress({
        ...c,
        boot: { vendor: "V", model: null, firmware: null },
      }),
    ).toBe(false);
    // Registered with charger_id: nothing to move.
    expect(canMoveToProjectAddress({ ...c, registeredByName: false })).toBe(
      false,
    );
    expect(
      canMoveToProjectAddress({
        ...c,
        connectionBaseUrl: "wss://ocpp.example.test/42/",
      }),
    ).toBe(false);
  });

  it("PATCHes charger_id before the first connection; the password moves with it", async () => {
    const { api, r } = await byName();
    expect(canMoveToProjectAddress(r.charger)).toBe(true);
    const moved = await moveToProjectAddress(r.charger.id);
    const patches = api.calls.filter((c) => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({
      key: `${r.charger.id}:address:1`,
      body: { charger_id: "ik-depot-1" },
    });
    // No new password: the one set at registration moves with the station.
    expect(
      api.calls.filter((c) => c.path.endsWith("/credentials")),
    ).toHaveLength(1);
    expect(moved.charger).toMatchObject({
      connectionUrl: "wss://ocpp.example.test/42/ik-depot-1",
      connectionBaseUrl: "wss://ocpp.example.test/42/",
      registeredByName: false,
    });
    expect(canMoveToProjectAddress(moved.charger)).toBe(false);
  });

  it("refuses after the first connection without sending a PATCH", async () => {
    const { api, r } = await byName();
    api.state.station!.last_seen = "2026-12-01T00:00:00Z";
    const e = await moveToProjectAddress(r.charger.id).catch((x) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect(e).toMatchObject({ code: "station_connected" });
    expect(e.message).toMatch(/already connected/);
    expect(api.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it.each([
    ["project_urls_disabled", /Project addresses are turned off/],
    ["station_connected", /already connected/],
  ])("explains a move Ivora refuses with %s", async (code, message) => {
    const { api, r } = await byName();
    api.state.override = (c) =>
      c.method === "PATCH" ? { status: 409, body: apiError(code) } : undefined;
    const e = await moveToProjectAddress(r.charger.id).catch((x) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect(e).toMatchObject({ code });
    expect(e.message).toMatch(message);
  });

  it("names the password-only rule for the project address", () => {
    expect(PASSWORD_ONLY_LINE).toBe("Password only is fine on this address.");
  });
});

describe("demo mode shows the project address shape", () => {
  it("registers with charger_id on a sample project address", async () => {
    const s = await demoBackend.createStation({
      key: "k",
      reference: "r",
      chargerId: "DEMO-1",
      locationId: "demo",
      connectors: 1,
    });
    expect(s).toMatchObject({
      // The demo keeps Ivora's name (p9000-DEMO-1); the kit shows the charger ID.
      name: "DEMO-1",
      connectionBaseUrl: "wss://ocpp.demo.invalid/9000/",
      connectionUrl: "wss://ocpp.demo.invalid/9000/DEMO-1",
      username: "DEMO-1",
    });
  });
});
