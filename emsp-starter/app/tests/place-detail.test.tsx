import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../src/components/AuthProvider";
import ConfirmCharge from "../src/app/charge/[id]";
import { ChargerDetail } from "../src/components/ChargerDetail";
import { SAMPLE_LOCATIONS } from "../src/lib/api";
import type { LocationDetail } from "../src/lib/types";

/**
 * A place of three OCPI Locations from a roaming hub, one EVSE each, with no
 * physical reference and EVSE IDs that differ in the last digit. The page, its
 * favourites and its starts are the app's own; only the network is stood in for.
 */
const API = "https://emsp.example.com";
const BASE = SAMPLE_LOCATIONS.find((l) => l.name === "Station Square")!;

const hub = (n: number, over: Partial<LocationDetail["evses"][0]> = {}) => {
  const e = BASE.evses[0];
  const { physical_reference: _ref, floor_level: _floor, ...evse } = e;
  return {
    ...BASE,
    id: `loc-${n}`,
    name: `Quay ${n}`,
    evses: [{ ...evse, uid: `uid-${n}`, evse_id: `NL*HUB*E10${n}`, ...over }],
  } as LocationDetail;
};
let locations: Record<string, LocationDetail>;

const router = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  canGoBack: () => false,
}));
const params = vi.hoisted(() => ({ current: {} as Record<string, string> }));
vi.mock("expo-router", () => ({
  router,
  useLocalSearchParams: () => params.current,
}));
vi.mock("expo-localization", () => ({
  getLocales: () => [{ languageTag: "en-GB", languageCode: "en" }],
}));
vi.mock("react-native-svg", () => ({
  default: () => null,
  Circle: () => null,
  Path: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

let sent: string[] = [];
let starred: string[] = [];
let root: Root;
let page: HTMLElement;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const all = (id: string) => [
  ...page.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
];
const byId = (id: string) => all(id)[0];

async function show(ids: string[]) {
  await act(async () =>
    root.render(
      <AuthProvider>
        <ChargerDetail ids={ids} variant="page" onClose={() => {}} />
      </AuthProvider>,
    ),
  );
  await vi.waitFor(() => expect(all("charger").length).toBeGreaterThan(0));
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubEnv("EXPO_PUBLIC_API_URL", API);
  vi.stubEnv("EXPO_PUBLIC_DEMO_MODE", "");
  locations = { "loc-1": hub(1), "loc-2": hub(2), "loc-3": hub(3) };
  sent = [];
  starred = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url);
    const method = init?.method ?? "GET";
    sent.push(`${method} ${pathname}`);
    const loc = /^\/api\/v1\/locations\/(.+)$/.exec(pathname);
    if (loc) return json({ location: locations[decodeURIComponent(loc[1])] });
    if (pathname === "/api/v1/cards")
      return json({
        cards: [
          {
            id: "pm",
            brand: "visa",
            last4: "4242",
            expMonth: 12,
            expYear: 2099,
            isDefault: true,
          },
        ],
      });
    if (pathname === "/api/v1/charges/quote")
      return json({
        currency: "EUR",
        holdAmount: 2500,
        mayRaise: false,
        demo: false,
        hasCard: true,
      });
    if (pathname === "/api/v1/favourites" && method === "GET")
      return json({
        favourites: starred.map((locationId) => ({ locationId })),
      });
    const fav = /^\/api\/v1\/favourites\/(.+)$/.exec(pathname);
    if (fav) {
      const id = decodeURIComponent(fav[1]);
      starred =
        method === "PUT"
          ? [...new Set([...starred, id])]
          : starred.filter((s) => s !== id);
      return json({});
    }
    throw new Error(`Unexpected request: ${method} ${pathname}`);
  });
  sessionStorage.setItem(
    "driver-session",
    JSON.stringify({
      session: {
        accessToken: "test-access-token",
        refreshToken: "test-refresh-token",
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      },
      driver: {
        id: "d1",
        email: "driver@example.com",
        status: "active",
        hasCard: true,
        mode: "live",
      },
    }),
  );
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
});

afterEach(async () => {
  await act(async () => root.unmount());
  page.remove();
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("a place of chargers the operator does not label", () => {
  it("numbers them in the operator's order and shows each full EVSE ID", async () => {
    await show(["loc-1", "loc-2", "loc-3"]);
    expect(all("charger-title").map((e) => e.textContent)).toEqual([
      "Charger 1",
      "Charger 2",
      "Charger 3",
    ]);
    expect(all("evse-id").map((e) => e.textContent)).toEqual([
      "NL*HUB*E101",
      "NL*HUB*E102",
      "NL*HUB*E103",
    ]);
    // Only the digit that differs is emphasised.
    expect(all("evse-id-end").map((e) => e.textContent)).toEqual([
      "1",
      "2",
      "3",
    ]);
    // Nothing reads as the operator's own label.
    expect(page.textContent).not.toMatch(/Reference/);
    // The primary way to pick one is to scan or type the ID.
    expect(byId("charger-hint")?.textContent).toContain("scan the code");
    expect(byId("charger-scan")).toBeTruthy();
    // A plug, power and status are in each row.
    expect(byId("charger-connectors")?.textContent).toMatch(/kW/);
    expect(page.textContent).not.toMatch(/all chargers here/i);
  });

  it("starts at the member's location and the charger's own EVSE", async () => {
    await show(["loc-1", "loc-2", "loc-3"]);
    await act(async () => all("charger-charge")[1].click());
    expect(router.push).toHaveBeenCalledWith({
      pathname: "/charge/[id]",
      params: {
        id: "loc-2",
        evse: "uid-2",
        base: "1",
        ids: "NL*HUB*E101,NL*HUB*E102,NL*HUB*E103",
      },
    });
    // The first member has base 0, and still passes it so its title shows.
    await act(async () => all("charger-charge")[0].click());
    expect(router.push).toHaveBeenLastCalledWith({
      pathname: "/charge/[id]",
      params: expect.objectContaining({ id: "loc-1", base: "0" }),
    });
    await act(async () => byId("charger-scan")!.click());
    expect(router.push).toHaveBeenLastCalledWith("/start");
  });

  it("shows an operator's reference as the operator's, not as a number", async () => {
    locations["loc-2"] = hub(2, { physical_reference: "B7" });
    await show(["loc-1", "loc-2", "loc-3"]);
    expect(all("charger-title").map((e) => e.textContent)).toEqual([
      "Charger 1",
      "Reference B7",
      "Charger 3",
    ]);
  });
});

describe("favourites of a place", () => {
  it("stars every member, by location, and unstars them together", async () => {
    await show(["loc-1", "loc-2", "loc-3"]);
    await vi.waitFor(() => expect(byId("favourite-toggle")).toBeTruthy());
    await act(async () => byId("favourite-toggle")!.click());
    await vi.waitFor(() =>
      expect(starred.sort()).toEqual(["loc-1", "loc-2", "loc-3"]),
    );
    expect(sent.filter((s) => s.startsWith("PUT")).sort()).toEqual([
      "PUT /api/v1/favourites/loc-1",
      "PUT /api/v1/favourites/loc-2",
      "PUT /api/v1/favourites/loc-3",
    ]);
    // No request names a place ID.
    expect(sent.join(" ")).not.toContain("pl_");
    await act(async () => byId("favourite-toggle")!.click());
    await vi.waitFor(() => expect(starred).toEqual([]));
  });

  it("reads a place as starred when any member is", async () => {
    starred = ["loc-3"];
    await show(["loc-1", "loc-2", "loc-3"]);
    await vi.waitFor(() =>
      expect(byId("favourite-toggle")?.getAttribute("aria-checked")).toBe(
        "true",
      ),
    );
  });
});

describe("prices", () => {
  it("shows each charger's own price when members price differently", async () => {
    const other = structuredClone(locations["loc-2"]);
    other.evses[0].connectors[0].price = {
      ...other.evses[0].connectors[0].price!,
      tariffId: "OTHER",
      currency: "GBP",
      components: [
        {
          type: "ENERGY",
          unit: "kWh",
          priceE4: 3000,
          vatIncluded: true,
          text: "£0.30 per kWh",
          conditions: [],
        },
      ],
      now: undefined,
      summary: "£0.30 per kWh",
    };
    locations["loc-2"] = other;
    await show(["loc-1", "loc-2", "loc-3"]);
    const prices = all("charger-price").map((e) => e.textContent);
    expect(prices[1]).toContain("£0.30");
    expect(prices[0]).toContain("€");
    // No one price stands for the place.
    expect(byId("detail-price")).toBeUndefined();
    expect(byId("detail-price-per-charger")?.textContent).toBe(
      "Price shown per charger",
    );
  });

  it("keeps the price section when every charger has one tariff", async () => {
    await show(["loc-1", "loc-2", "loc-3"]);
    expect(byId("detail-price")).toBeTruthy();
  });
});

describe("many chargers with different tariffs", () => {
  it("groups the rows under their tariff's price", async () => {
    for (let n = 4; n <= 6; n++) locations[`loc-${n}`] = hub(n);
    for (const n of [4, 5, 6]) {
      const l = structuredClone(locations[`loc-${n}`]);
      l.evses[0].connectors[0].price = {
        ...l.evses[0].connectors[0].price!,
        tariffId: "OTHER",
        summary: "other",
      };
      locations[`loc-${n}`] = l;
    }
    await show(["loc-1", "loc-2", "loc-3", "loc-4", "loc-5", "loc-6"]);
    const groups = all("charger-group").map((e) => e.textContent);
    expect(groups).toHaveLength(2);
    expect(groups.every((g) => g!.endsWith("3 chargers"))).toBe(true);
    expect(all("charger")).toHaveLength(6);
  });
});

describe("the confirm screen", () => {
  it("shows which charger it is: our number, and the EVSE ID with its end in bold", async () => {
    params.current = { id: "loc-2", evse: "uid-2", base: "1" };
    await act(async () =>
      root.render(
        <AuthProvider>
          <ConfirmCharge />
        </AuthProvider>,
      ),
    );
    await vi.waitFor(() => expect(byId("confirm-charger")).toBeTruthy());
    expect(byId("confirm-charger-title")?.textContent).toBe("Charger 2");
    expect(byId("confirm-charger")?.textContent).toContain("NL*HUB*E102");
    expect(
      byId("confirm-charger")!.querySelector('[data-testid="evse-id-end"]')
        ?.textContent,
    ).toMatch(/2$/);
    params.current = {};
  });

  it("titles the place's first member and bolds the end the list bolds", async () => {
    params.current = {
      id: "loc-1",
      evse: "uid-1",
      base: "0",
      ids: "NL*HUB*E101,NL*HUB*E102,NL*HUB*E103",
    };
    await act(async () =>
      root.render(
        <AuthProvider>
          <ConfirmCharge />
        </AuthProvider>,
      ),
    );
    await vi.waitFor(() => expect(byId("confirm-charger")).toBeTruthy());
    expect(byId("confirm-charger-title")?.textContent).toBe("Charger 1");
    expect(
      byId("confirm-charger")!.querySelector('[data-testid="evse-id-end"]')
        ?.textContent,
    ).toBe("1");
    expect(
      byId("confirm-charger")!
        .querySelector('[data-testid="evse-id"]')
        ?.getAttribute("aria-label"),
    ).toBe("N L, H U B, E 1 0 1");
    params.current = {};
  });
});

describe("an hourly rate", () => {
  /** Energy plus an hourly charge of `type`, with no condition on either. */
  const hourly = (type: "TIME" | "PARKING_TIME") => {
    for (const id of Object.keys(locations)) {
      const l = structuredClone(locations[id]);
      l.evses[0].connectors[0].price = {
        ...l.evses[0].connectors[0].price!,
        components: [
          {
            type: "ENERGY",
            unit: "kWh",
            priceE4: 4235,
            vatIncluded: true,
            text: "",
            conditions: [],
          },
          {
            type,
            unit: "hour",
            priceE4: 24200,
            vatIncluded: true,
            text: "",
            conditions: [],
          },
        ],
        now: undefined,
      };
      locations[id] = l;
    }
  };

  it.each([
    ["PARKING_TIME", "€2.42 per hour of parking"],
    ["TIME", "€2.42 per hour of charging time"],
  ] as const)(
    "reads %s the same in the sub-list, on the charger's page and on the confirm screen",
    async (type, words) => {
      hourly(type);
      await show(["loc-1", "loc-2", "loc-3"]);
      const line = `€0.4235 per kWh + ${words}`;
      expect(all("charger-price").map((e) => e.textContent)).toEqual([
        line,
        line,
        line,
      ]);
      expect(byId("detail-price-now")?.textContent).toBe(line);

      params.current = { id: "loc-1", evse: "uid-1", base: "0" };
      await act(async () =>
        root.render(
          <AuthProvider>
            <ConfirmCharge />
          </AuthProvider>,
        ),
      );
      await vi.waitFor(() => expect(byId("confirm-price")).toBeTruthy());
      expect(byId("confirm-price")?.textContent).toContain(line);
      // Said in words: no "/h" for a screen reader to read as "slash h".
      expect(page.textContent).not.toMatch(/\/\s*h\b/);
      params.current = {};
    },
  );
});
