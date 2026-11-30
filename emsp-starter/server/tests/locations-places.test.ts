import { beforeEach, describe, expect, it } from "vitest";
import { sampleLocations, sampleTariffs } from "@/lib/mock-cpo/sample-data";
import type { Location } from "@/lib/ocpi/locations";
import { MemoryLocationStore } from "@/lib/locations/store";
import { parseSearchQuery, searchLocations } from "@/lib/locations/search";
import {
  groupLocations,
  placeIsStarred,
  searchPlaces,
} from "@/lib/locations/places";
import { isOpenAt } from "@/lib/locations/hours";

const HUB = "peer-hub";
const OTHER = "peer-other";
const party = { countryCode: "ZZ", partyId: "HUB" };
const base = sampleLocations(party, 1)[0];
const at = "2026-10-21T10:00:00Z";
const NOW = new Date("2026-10-21T10:00:00Z");

/** One Location with one EVSE, at a coordinate and address. */
function loc(
  id: string,
  o: {
    lat?: number;
    lng?: number;
    address?: string;
    postal?: string;
    name?: string;
    operator?: string;
    party?: { countryCode: string; partyId: string };
    status?: "AVAILABLE" | "CHARGING";
    ref?: string;
    kw?: number;
  } = {},
): Location {
  const evse = structuredClone(base.evses![0]);
  evse.uid = `${id}-E`;
  evse.evse_id = `ZZ*HUB*E${id}`;
  evse.status = o.status ?? "AVAILABLE";
  if (o.ref) evse.physical_reference = o.ref;
  else delete evse.physical_reference;
  delete evse.floor_level;
  if (o.kw) for (const c of evse.connectors) c.max_electric_power = o.kw * 1000;
  return {
    ...structuredClone(base),
    country_code: o.party?.countryCode ?? party.countryCode,
    party_id: o.party?.partyId ?? party.partyId,
    id,
    name: o.name ?? `Charger ${id}`,
    address: o.address ?? "1 Main Street",
    postal_code: o.postal ?? "1234 AB",
    coordinates: {
      latitude: (o.lat ?? 52.0907).toFixed(6),
      longitude: (o.lng ?? 5.1214).toFixed(6),
    },
    operator: { name: o.operator ?? "Hub Operator" },
    opening_times: { twentyfourseven: true },
    evses: [evse],
  } as Location;
}

let store: MemoryLocationStore;
const q = (params: Record<string, string> = {}) =>
  parseSearchQuery(
    new URLSearchParams({ lat: "52.0907", lng: "5.1214", ...params }),
  );

async function seed(locations: Location[], peer = HUB) {
  await store.saveLocations(peer, locations, at);
  await store.saveTariffs(peer, sampleTariffs(party), at);
}
beforeEach(() => {
  store = new MemoryLocationStore();
});

/** The roaming hub case: 17 Locations, one EVSE each, 16 at one spot. */
const hubSite = () => [
  ...Array.from({ length: 16 }, (_, i) =>
    loc(`H${i + 1}`, {
      // Within a few metres of each other.
      lat: 52.0907 + i * 0.000002,
      name: i < 10 ? "Hub Plaza" : `Bay ${i}`,
      ref: i === 0 ? "A1" : undefined,
    }),
  ),
  loc("H17", {
    lat: 52.1,
    address: "99 Other Road",
    postal: "9999 ZZ",
    name: "Elsewhere",
  }),
];

describe("grouping co-located locations", () => {
  it("shows 17 locations as two places, counting places, with the legacy list unchanged", async () => {
    await seed(hubSite());
    const legacy = await searchLocations(store, [HUB], q({ limit: "100" }));
    expect(legacy.total).toBe(17);
    expect(legacy.items).toHaveLength(17);
    expect(legacy).not.toHaveProperty("grouped");

    const r = await searchPlaces(store, [HUB], q({ group: "place" }), NOW);
    expect(r).toMatchObject({
      total: 2,
      total_chargers: 17,
      grouped: "place",
      limit: 20,
      offset: 0,
    });
    const [plaza, far] = r.items;
    expect(plaza).toMatchObject({
      place: true,
      member_count: 16,
      name: "Hub Plaza",
      address: "1 Main Street",
      operator: "Hub Operator",
      evse_count: 16,
      available_count: 16,
      matching_evse_count: 16,
    });
    expect(plaza.id).toMatch(/^pl_[A-Za-z0-9_-]{22}$/);
    expect(far).toMatchObject({ name: "Elsewhere", member_count: 1 });
    expect(plaza.distance_m).toBeLessThan(far.distance_m!);
  });

  it("keeps each member's location ID and EVSE in the order the operator lists", async () => {
    await seed(hubSite());
    const [plaza] = (await searchPlaces(store, [HUB], q(), NOW)).items;
    expect(plaza.members.map((m) => m.locationId)).toHaveLength(16);
    const first = plaza.members[0];
    expect(first.evses[0]).toMatchObject({
      uid: "H1-E",
      evse_id: "ZZ*HUB*EH1",
      physical_reference: "A1",
      order: 1,
      status: "AVAILABLE",
      matches: true,
    });
    expect(plaza.members[1].evses[0].physical_reference).toBeUndefined();
    expect(plaza.members.flatMap((m) => m.evses).map((e) => e.order)).toEqual(
      Array.from({ length: 16 }, (_, i) => i + 1),
    );
  });

  it("names the place by its most common member name", async () => {
    await seed([
      loc("N1", { name: "Odd" }),
      loc("N2", { name: "Common" }),
      loc("N3", { name: "Common" }),
    ]);
    const [p] = (await searchPlaces(store, [HUB], q(), NOW)).items;
    expect(p.name).toBe("Common");
  });

  it("names a tie by the address", async () => {
    await seed([loc("T1", { name: "One" }), loc("T2", { name: "Two" })]);
    const [p] = (await searchPlaces(store, [HUB], q(), NOW)).items;
    expect(p.name).toBe("1 Main Street");
    expect(p.member_count).toBe(2);
  });

  it("groups by coordinates within 25 m, or by the same normalised address", async () => {
    await seed([
      loc("C1", { lat: 52.0907, address: "A Street 1", postal: "1000 AA" }),
      // 20 m north, another address: same place by coordinates.
      loc("C2", { lat: 52.0907 + 0.00018, address: "B Street 2" }),
      // 60 m away, same address spelled differently: same place by address.
      loc("C3", {
        lat: 52.0907 + 0.00054,
        address: "a  STREET 1",
        postal: "1000aa",
      }),
      // 60 m away, another address: its own place.
      loc("C4", { lat: 52.0907 - 0.00054, address: "C Street 3" }),
    ]);
    const r = await searchPlaces(store, [HUB], q(), NOW);
    expect(r.items.map((p) => p.member_count).sort()).toEqual([1, 3]);
  });

  it("never groups across parties or operators, or peers", async () => {
    await seed([
      loc("P1"),
      loc("P2", { operator: "Another Operator" }),
      loc("P3", { party: { countryCode: "ZZ", partyId: "OTH" } }),
    ]);
    await seed([loc("P1")], OTHER);
    const r = await searchPlaces(store, [HUB, OTHER], q(), NOW);
    expect(r.total).toBe(4);
    expect(new Set(r.items.map((p) => p.id)).size).toBe(4);
  });

  it("gives a place the same ID when it gains a member", async () => {
    await seed([loc("S1"), loc("S2")]);
    const before = (await searchPlaces(store, [HUB], q(), NOW)).items[0].id;
    await seed([loc("S3", { name: "Charger S3" })]);
    const after = await searchPlaces(store, [HUB], q(), NOW);
    expect(after.items[0].member_count).toBe(3);
    expect(after.items[0].id).toBe(before);
  });

  it("counts total, limit and offset in places", async () => {
    await seed([
      ...hubSite(),
      loc("X1", { lat: 52.11, address: "X 1", postal: "1" }),
      loc("X2", { lat: 52.12, address: "X 2", postal: "2" }),
    ]);
    const page = await searchPlaces(
      store,
      [HUB],
      q({ limit: "2", offset: "1" }),
      NOW,
    );
    expect(page.total).toBe(4);
    expect(page.items).toHaveLength(2);
    expect(page.items.map((p) => p.name)).toEqual(["Elsewhere", "Charger X1"]);
  });
});

describe("place summary", () => {
  it("sums chargers, takes the highest power and merges statuses", async () => {
    await seed([
      loc("M1", { kw: 50, status: "CHARGING" }),
      loc("M2", { kw: 150 }),
    ]);
    const [p] = (await searchPlaces(store, [HUB], q(), NOW)).items;
    expect(p).toMatchObject({
      evse_count: 2,
      available_count: 1,
      status_counts: { AVAILABLE: 1, CHARGING: 1 },
      max_power_kw: 150,
    });
    expect(p.price).not.toBeNull();
  });

  it("says 'from' when the members' prices differ", async () => {
    const a = loc("F1");
    const b = loc("F2");
    const t = sampleTariffs(party);
    // Point the second EVSE's connectors at another tariff of the sample set.
    const other = t.find(
      (x) => x.id !== a.evses![0].connectors[0].tariff_ids![0],
    );
    for (const c of b.evses![0].connectors) c.tariff_ids = [other!.id];
    await seed([a, b]);
    const [p] = (await searchPlaces(store, [HUB], q(), NOW)).items;
    const one = (await searchPlaces(store, [HUB], q(), NOW)).items[0].price!;
    expect(one.from).toBe(true);
    expect(p.price!.free ? true : p.price!.summary.startsWith("from ")).toBe(
      true,
    );
  });

  it("does not say 'from' when every member costs the same", async () => {
    await seed([loc("F1"), loc("F2")]);
    const [p] = (await searchPlaces(store, [HUB], q(), NOW)).items;
    expect(p.price).not.toHaveProperty("from");
    expect(p.price!.summary).not.toMatch(/^from/);
  });

  it("is open now when any member is", () => {
    const hours = (h: Location["opening_times"]) =>
      isOpenAt(h, "Europe/Amsterdam", NOW);
    expect(hours({ twentyfourseven: true })).toBe(true);
    expect(
      hours({
        twentyfourseven: false,
        regular_hours: [
          { weekday: 3, period_begin: "00:00", period_end: "08:00" },
        ],
      }),
    ).toBe(false);
    expect(hours(undefined)).toBeUndefined();
  });

  it("reports open_now true when one member is open and another closed", async () => {
    const closed = loc("O2");
    closed.opening_times = { twentyfourseven: false, regular_hours: [] };
    await seed([loc("O1"), closed]);
    const [p] = (await searchPlaces(store, [HUB], q(), NOW)).items;
    expect(p.open_now).toBe(true);
    expect(p).not.toHaveProperty("opening_times");
    expect(p.members.map((m) => m.opening_times?.twentyfourseven)).toEqual([
      true,
      false,
    ]);
  });
});

describe("search over places", () => {
  it("matches any member by words and still lists every member", async () => {
    await seed([
      loc("W1", { name: "Alpha Bay" }),
      loc("W2", { name: "Beta Bay" }),
    ]);
    const r = await searchPlaces(store, [HUB], q({ q: "alpha" }), NOW);
    expect(r.total).toBe(1);
    expect(r.items[0].member_count).toBe(2);
    expect(r.items[0].members.map((m) => m.name)).toEqual([
      "Alpha Bay",
      "Beta Bay",
    ]);
  });

  it("finds a place by one charger's EVSE ID and marks which chargers match", async () => {
    await seed([loc("E1"), loc("E2")]);
    const r = await searchPlaces(
      store,
      [HUB],
      q({ evse_id: "ZZ*HUB*EE2" }),
      NOW,
    );
    expect(r).toMatchObject({ total: 1, total_chargers: 1 });
    const [p] = r.items;
    expect(p.matching_evse_count).toBe(1);
    expect(p.evse_count).toBe(2);
    expect(p.members.flatMap((m) => m.evses).map((e) => e.matches)).toEqual([
      false,
      true,
    ]);
  });

  it("filters per EVSE: 'n of m match', and drops places with none", async () => {
    await seed([
      loc("V1", { status: "CHARGING" }),
      loc("V2"),
      loc("V3", {
        lat: 52.1,
        address: "Far 1",
        postal: "5",
        status: "CHARGING",
      }),
    ]);
    const r = await searchPlaces(store, [HUB], q({ status: "AVAILABLE" }), NOW);
    expect(r).toMatchObject({ total: 1, total_chargers: 1 });
    expect(r.items[0]).toMatchObject({
      matching_evse_count: 1,
      evse_count: 2,
    });
  });

  it("applies the radius to the nearest member", async () => {
    await seed([loc("R1", { lat: 52.2, address: "R", postal: "R" })]);
    const r = await searchPlaces(store, [HUB], q({ radius_m: "1000" }), NOW);
    expect(r.total).toBe(0);
  });

  it("rejects an unknown group value", () => {
    expect(() => q({ group: "city" })).toThrow(/group must be place/);
    expect(q({}).group).toBeUndefined();
    expect(q({ group: "PLACE" }).group).toBe("place");
  });
});

describe("favourites", () => {
  it("a place is starred if any member's location is", async () => {
    await seed([loc("K1"), loc("K2")]);
    const [p] = (await searchPlaces(store, [HUB], q(), NOW)).items;
    const [first, second] = p.members.map((m) => m.locationId);
    expect(placeIsStarred(p, [])).toBe(false);
    expect(placeIsStarred(p, ["other"])).toBe(false);
    expect(placeIsStarred(p, [second])).toBe(true);
    expect(placeIsStarred(p, new Set([first]))).toBe(true);
  });
});
