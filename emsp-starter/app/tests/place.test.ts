import { describe, expect, it } from "vitest";
import { SAMPLE_LOCATIONS } from "../src/lib/api";
import { createI18n } from "../src/i18n/core";
import {
  badgeCount,
  chargersBefore,
  chargersOf,
  evseIdParts,
  memberIds,
  placeRoute,
  routeIds,
  selectionKey,
} from "../src/lib/place";
import { present } from "../src/lib/present";
import {
  NO_FILTERS,
  openNowFilter,
  searchParams,
  searchSample,
} from "../src/lib/search";
import type { LocationSummary, PlaceMember } from "../src/lib/types";

const p = present(createI18n("en-GB"));

const member = (locationId: string, ids: string[]): PlaceMember => ({
  locationId,
  name: "Quay",
  evse_count: ids.length,
  evses: ids.map((id, i) => ({
    uid: `${locationId}-${i + 1}`,
    evse_id: id,
    status: "AVAILABLE",
    order: i + 1,
    max_power_kw: 22,
    connector_standards: ["IEC_62196_T2"],
  })),
});

const place = (over: Partial<LocationSummary> = {}): LocationSummary => ({
  ...SAMPLE_LOCATIONS[0],
  id: "pl_aaaaaaaaaaaaaaaaaaaaaa",
  place: true,
  member_count: 2,
  evse_count: 3,
  members: [
    member("loc-a", ["NL*ABC*E100", "NL*ABC*E101"]),
    member("loc-b", ["NL*ABC*E102"]),
  ],
  ...over,
});

describe("the list's search", () => {
  it("asks for places, and a lookup by code does not", () => {
    expect(
      searchParams({ text: "", filters: NO_FILTERS, group: "place" }).get(
        "group",
      ),
    ).toBe("place");
    expect(
      searchParams({ text: "NL*ABC*E100", filters: NO_FILTERS }).has("group"),
    ).toBe(false);
  });

  it("gives the offline demo's places their members, one location each", () => {
    const r = searchSample(SAMPLE_LOCATIONS, {
      text: "",
      filters: NO_FILTERS,
      group: "place",
    });
    const market = r.items.find((i) => i.name === "Market Hall")!;
    expect(market.place).toBe(true);
    expect(market.members).toHaveLength(1);
    expect(market.members![0].locationId).toBe(market.id);
    expect(market.members![0].evses.map((e) => e.order)).toEqual([1, 2, 3]);
    // Without the option, the answer is what it was.
    const plain = searchSample(SAMPLE_LOCATIONS, {
      text: "",
      filters: NO_FILTERS,
    });
    expect(plain.items.every((i) => i.place === undefined)).toBe(true);
  });
});

describe("a place is never kept by its own ID", () => {
  it("names its members' location IDs for a link, a favourite and a start", () => {
    const item = place();
    expect(memberIds(item)).toEqual(["loc-a", "loc-b"]);
    expect(placeRoute(item)).toEqual({ id: "loc-a", also: "loc-b" });
    expect(routeIds("loc-a", "loc-b")).toEqual(["loc-a", "loc-b"]);
    expect(routeIds("loc-a")).toEqual(["loc-a"]);
    expect(JSON.stringify(placeRoute(item))).not.toContain("pl_");
  });

  it("treats a plain location as a place of one member", () => {
    const l = SAMPLE_LOCATIONS[0];
    expect(memberIds(l)).toEqual([l.id]);
    expect(placeRoute(l)).toEqual({ id: l.id });
  });

  it("keeps the selection when the place's ID changes with the next search", () => {
    const before = place();
    const after = place({ id: "pl_bbbbbbbbbbbbbbbbbbbbbb" });
    expect(selectionKey(before)).toBe(selectionKey(after));
  });
});

describe("telling chargers apart", () => {
  it("numbers chargers in the operator's order across members", () => {
    const members = place().members!;
    expect(chargersOf(members).map((c) => c.ordinal)).toEqual([1, 2, 3]);
    expect(chargersBefore(members, "loc-a")).toBe(0);
    expect(chargersBefore(members, "loc-b")).toBe(2);
  });

  it("puts the end that differs in bold, at least the last character", () => {
    const ids = ["NL*ABC*E100", "NL*ABC*E101", "NL*ABC*E102"];
    expect(evseIdParts("NL*ABC*E101", ids)).toEqual({
      head: "NL*ABC*E10",
      tail: "1",
    });
    // Alone: the last four characters.
    expect(evseIdParts("NL*ABC*E12345")).toEqual({
      head: "NL*ABC*E1",
      tail: "2345",
    });
    // Never nothing to show.
    expect(evseIdParts("AB", ["AB", "ABC"]).tail).toBe("B");
  });

  it("counts chargers on the pin of a place, not of a single charger", () => {
    expect(badgeCount(place())).toBe(3);
    expect(badgeCount(place({ evse_count: 1 }))).toBe(0);
    expect(badgeCount(SAMPLE_LOCATIONS[0])).toBe(0);
    expect(p.marker(place()).label).toContain("3 chargers");
  });
});

describe("a place's price", () => {
  const price = {
    free: false,
    summary: "from €0.35 per kWh",
    currency: "EUR",
    lead: {
      type: "ENERGY" as const,
      unit: "kWh" as const,
      priceE4: 3500,
      vatIncluded: true,
    },
  };

  it("says from when its members price differently", () => {
    expect(
      p.placeLead(place({ price: { ...price, from: true } })).amount,
    ).toMatch(/^from /);
    expect(p.placeLead(place({ price })).amount).not.toMatch(/^from/);
  });

  it("never prints from twice for a server without lead", () => {
    const { lead: _lead, ...older } = price;
    expect(p.placeLead(place({ price: { ...older, from: true } })).amount).toBe(
      "from €0.35 per kWh",
    );
  });

  it("never combines currencies: it sends the driver to each charger's own price", () => {
    const members = place().members!;
    members[0].evses[0].price_summary = "€0.35 per kWh";
    members[1].evses[0].price_summary = "£0.30 per kWh";
    const mixed = place({ price: null, members });
    expect(p.placeLead(mixed).amount).toBe("Price shown per charger");
    expect(p.placeLead(mixed).amount).not.toMatch(/from/i);
    // No price at all anywhere stays "not shared".
    expect(p.placeLead(place({ price: null })).amount).toBe("Price not shared");
  });
});

describe("open now", () => {
  it("uses the server's answer for a place whose members keep different hours", () => {
    const mixed = (open_now: boolean | undefined) =>
      place({ opening_times: undefined, open_now });
    const f = { ...NO_FILTERS, openNow: true };
    expect(openNowFilter([mixed(true)], f)).toHaveLength(1);
    expect(openNowFilter([mixed(false)], f)).toHaveLength(0);
    expect(openNowFilter([mixed(undefined)], f)).toHaveLength(1);
  });
});
