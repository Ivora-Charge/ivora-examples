import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as searchRoute from "@/app/api/v1/locations/route";
import { API_LIMITS } from "@/lib/locations/api";
import { parseSearchQuery, searchLocations } from "@/lib/locations/search";
import { MemoryLocationStore } from "@/lib/locations/store";
import { sampleLocations, sampleTariffs } from "@/lib/mock-cpo/sample-data";
import type { Location } from "@/lib/ocpi/locations";

/**
 * A search without `group=place` answers byte for byte what it answered before places
 * were added. The golden file was written by this test run against the search code of
 * the commit before places (UPDATE_GOLDEN=1 writes it again); it must not change.
 */
const GOLDEN = join(__dirname, "fixtures", "locations-search-unflagged.json");
const NOW = new Date("2026-10-21T10:00:00Z");

const PATHS = [
  "/api/v1/locations?lat=52.09074&lng=5.12142&radius_m=3000",
  "/api/v1/locations?lat=52.09074&lng=5.12142&limit=3&offset=2",
  "/api/v1/locations?q=town+hall",
  "/api/v1/locations?lat=52.09074&lng=5.12142&status=available&min_power_kw=50",
  "/api/v1/locations?lat=52.09074&lng=5.12142&price=free",
  "/api/v1/locations?limit=100",
];

/** The roaming hub's shape: 17 Locations with one EVSE each, 16 at one address. */
function hubLocations(): Location[] {
  const party = { countryCode: "ZZ", partyId: "HUB" };
  const base = sampleLocations(party, 1)[0];
  return Array.from({ length: 17 }, (_, i) => {
    const l = structuredClone(base);
    const e = structuredClone(base.evses![0]);
    l.id = `H${i + 1}`;
    l.name = i < 10 ? "Hub Plaza" : `Bay ${i}`;
    e.uid = `H${i + 1}-E`;
    e.evse_id = `ZZ*HUB*EH${i + 1}`;
    l.evses = [e];
    l.coordinates = {
      latitude: (i === 16 ? 52.1 : 52.0907 + i * 0.000002).toFixed(6),
      longitude: "5.121400",
    };
    if (i === 16) l.address = "99 Other Road";
    return l;
  });
}

async function answers(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const path of PATHS) {
    API_LIMITS.read.reset();
    const res = await searchRoute.GET(
      new Request(`http://localhost:3000${path}`, { method: "GET" }),
    );
    out[`demo ${path}`] = `${res.status} ${await res.text()}`;
  }
  const store = new MemoryLocationStore();
  const party = { countryCode: "ZZ", partyId: "HUB" };
  await store.saveLocations("peer-hub", hubLocations(), NOW.toISOString());
  await store.saveTariffs("peer-hub", sampleTariffs(party), NOW.toISOString());
  for (const params of [
    "lat=52.0907&lng=5.1214&limit=100",
    "lat=52.0907&lng=5.1214&q=hub+plaza",
    "lat=52.0907&lng=5.1214&evse_id=ZZ*HUB*EH2",
    "lat=52.0907&lng=5.1214&limit=5&offset=10",
  ]) {
    const r = await searchLocations(
      store,
      ["peer-hub"],
      parseSearchQuery(new URLSearchParams(params)),
      NOW,
    );
    out[`hub ${params}`] = JSON.stringify(r);
  }
  return out;
}

describe("a search without group=place", () => {
  const saved = { ...process.env };
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    for (const k of [
      "EMSP_COUNTRY_CODE",
      "EMSP_PARTY_ID",
      "PUBLIC_BASE_URL",
      "SUPABASE_URL",
      "SUPABASE_SERVICE_ROLE_KEY",
      "SUPABASE_SECRET_KEY",
      "VERCEL",
      "OCPI_TOKEN_ENCRYPTION_KEY",
    ])
      delete process.env[k];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("demo mode must not call fetch");
      }),
    );
  });
  afterAll(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    process.env = { ...saved };
  });

  it("answers byte for byte as before places were added", async () => {
    // The golden is refreshed by hand, never in CI: a refresh there would record a
    // regression of the unflagged response as the new expected answer.
    if (process.env.UPDATE_GOLDEN && process.env.CI)
      throw new Error(
        "UPDATE_GOLDEN is set in CI (CI=true). The unflagged search golden can only be refreshed locally; unset UPDATE_GOLDEN.",
      );
    const now = await answers();
    if (process.env.UPDATE_GOLDEN === "1")
      writeFileSync(GOLDEN, `${JSON.stringify(now, null, 2)}\n`);
    const before = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<
      string,
      string
    >;
    expect(Object.keys(now)).toEqual(Object.keys(before));
    for (const k of Object.keys(before)) expect(now[k], k).toBe(before[k]);
    // The fixtures are not trivial: the demo answers have items, the hub 17 rows.
    expect(now[`demo ${PATHS[0]}`]).toMatch(/^200 .*"items":\[\{/);
    expect(JSON.parse(now["hub lat=52.0907&lng=5.1214&limit=100"]).total).toBe(
      17,
    );
  });
});
