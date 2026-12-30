import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import {
  ensureGuest,
  getGuestSession,
  startGuestCharge,
  stopGuestCharge,
} from "../src/lib/guest-api";

/**
 * The guest calls as the web build makes them (`.web` files, so no keychain): the
 * guest's cookie travels with `credentials: include` and no Authorization header; a
 * charge link's token travels as `Authorization: Guest-Link` and no cookie; the server's
 * own code for a refusal is kept; and the offline demo sends nothing.
 */
const BASE = "https://emsp.example.test";
const fetchSpy = vi.spyOn(globalThis, "fetch");
const saved = { ...process.env };

const sent = () =>
  fetchSpy.mock.calls.map(([url, init]) => ({
    url: String(url).replace(BASE, ""),
    method: init?.method ?? "GET",
    headers: (init?.headers ?? {}) as Record<string, string>,
    credentials: init?.credentials,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  }));

beforeEach(() => {
  process.env.EXPO_PUBLIC_API_URL = BASE;
  delete process.env.EXPO_PUBLIC_DEMO_MODE;
  fetchSpy.mockReset();
});
afterEach(() => {
  process.env = { ...saved };
});

describe("the guest's own calls", () => {
  it("make or find the guest with the cookie, then read it back", async () => {
    fetchSpy.mockImplementation(async () => Response.json({ id: "g1" }));
    await ensureGuest();
    const calls = sent();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/v1/guest",
      "GET /api/v1/guest",
    ]);
    for (const c of calls) {
      expect(c.credentials).toBe("include");
      expect(c.headers.Authorization).toBeUndefined();
    }
    expect(calls[0].body).toEqual({});
  });

  it("says no_storage when the browser did not keep the guest", async () => {
    fetchSpy
      .mockImplementationOnce(async () =>
        Response.json({ id: "g1" }, { status: 201 }),
      )
      .mockImplementationOnce(async () => new Response("{}", { status: 401 }));
    await expect(ensureGuest()).rejects.toMatchObject({ code: "no_storage" });
  });

  it("sends the start's request ID, the mode and the limit the guest was shown", async () => {
    fetchSpy.mockImplementation(async () =>
      Response.json(
        { state: "created", charge: {}, cardStep: null },
        { status: 201 },
      ),
    );
    await startGuestCharge({
      requestId: "r1",
      locationId: "loc",
      evseUid: "e",
      connectorId: "1",
      mode: "stop_at_hold",
      limitMultiple: 3,
    });
    const [call] = sent();
    expect(call.url).toBe("/api/v1/guest/charges");
    expect(call.body).toMatchObject({
      requestId: "r1",
      mode: "stop_at_hold",
      limitMultiple: 3,
    });
    expect(call.credentials).toBe("include");
  });

  it("keeps the server's own code for a refusal", async () => {
    fetchSpy.mockImplementation(async () =>
      Response.json({ error: "x", code: "no_price" }, { status: 409 }),
    );
    const err = await startGuestCharge({
      requestId: "r1",
      locationId: "loc",
      evseUid: "e",
      connectorId: "1",
      mode: "stop_at_hold",
      limitMultiple: 3,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: "http_409", detail: "no_price" });
  });
});

describe("a charge link's calls", () => {
  const token = "t".repeat(43);
  it("carry the token as a header and never the cookie", async () => {
    fetchSpy.mockImplementation(async () => Response.json({}));
    await getGuestSession("c1", token);
    await stopGuestCharge("c1", "stop-1", token);
    for (const c of sent()) {
      expect(c.headers.Authorization).toBe(`Guest-Link ${token}`);
      expect(c.credentials).toBeUndefined();
    }
    expect(sent()[1].body).toEqual({ requestId: "stop-1" });
  });
});

describe("the offline demo", () => {
  it("sends nothing at all", async () => {
    delete process.env.EXPO_PUBLIC_API_URL;
    await ensureGuest();
    await expect(
      startGuestCharge({
        requestId: "r1",
        locationId: "nope",
        evseUid: "e",
        connectorId: "1",
        mode: "stop_at_hold",
        limitMultiple: 3,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
