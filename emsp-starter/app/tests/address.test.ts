import { describe, expect, it } from "vitest";
import { cityLine } from "../src/lib/address";

describe("the order of postal code and city", () => {
  it.each([
    ["AUT", "1010", "Wien"],
    ["BEL", "1000", "Brussel"],
    ["CHE", "8001", "Zürich"],
    ["DEU", "10115", "Berlin"],
    ["DNK", "1050", "København"],
    ["ESP", "28013", "Madrid"],
    ["FIN", "00100", "Helsinki"],
    ["FRA", "75001", "Paris"],
    ["ITA", "00118", "Roma"],
    ["NLD", "1000 AA", "Sample City"],
    ["NOR", "0150", "Oslo"],
    ["POL", "00-001", "Warszawa"],
    ["PRT", "1100-148", "Lisboa"],
    ["SWE", "111 22", "Stockholm"],
  ])("puts the postal code first in %s", (country, postal_code, city) => {
    expect(cityLine({ country, postal_code, city })).toBe(
      `${postal_code} ${city}`,
    );
  });

  it.each([
    ["USA", "62701", "Springfield"],
    ["ASM", "96799", "Pago Pago"],
    ["GUM", "96910", "Hagatna"],
    ["MNP", "96950", "Saipan"],
    ["PRI", "00901", "San Juan"],
    ["VIR", "00802", "Charlotte Amalie"],
    ["GBR", "SW1A 1AA", "London"],
    ["GGY", "GY1 1AA", "St Peter Port"],
    ["IMN", "IM1 1AA", "Douglas"],
    ["JEY", "JE1 1AA", "St Helier"],
    ["GIB", "GX11 1AA", "Gibraltar"],
    ["IRL", "D02 X285", "Dublin"],
    ["LVA", "LV-1050", "Rīga"],
    ["MLT", "VLT 1117", "Valletta"],
    ["AUS", "2000", "Sydney"],
    ["CAN", "M5V 2T6", "Toronto"],
    ["IND", "560001", "Bengaluru"],
    ["NZL", "1010", "Auckland"],
    ["SGP", "238872", "Singapore"],
    ["ZAF", "8001", "Cape Town"],
    ["IDN", "40198", "Bandung"],
    ["THA", "10110", "Bangkok"],
  ])("puts the postal code after the city in %s", (country, code, city) => {
    expect(cityLine({ country, postal_code: code, city })).toBe(
      `${city} ${code}`,
    );
  });

  it.each(["BRA", "SAU"])(
    "keeps the postal code first in %s (not city-first in its UPU format)",
    (country) => {
      expect(cityLine({ country, postal_code: "12643", city: "Sample" })).toBe(
        "12643 Sample",
      );
    },
  );

  it.each(["ZZZ", "XKX", ""])(
    "puts the postal code first for the code %j",
    (country) => {
      expect(
        cityLine({ country, postal_code: "10000", city: "Sample City" }),
      ).toBe("10000 Sample City");
    },
  );

  it("reads the country code in either case", () => {
    expect(
      cityLine({ country: "gbr", postal_code: "SW1A 1AA", city: "London" }),
    ).toBe("London SW1A 1AA");
  });

  it.each(["NLD", "USA"])(
    "is the city alone without a postal code in %s",
    (country) => {
      expect(cityLine({ country, city: "Sample City" })).toBe("Sample City");
      expect(cityLine({ country, postal_code: "", city: "Sample City" })).toBe(
        "Sample City",
      );
    },
  );

  it("trims the country code before matching", () => {
    expect(
      cityLine({ country: " gbr\t", postal_code: "SW1A 1AA", city: "London" }),
    ).toBe("London SW1A 1AA");
    expect(
      cityLine({ country: " DEU ", postal_code: "10115", city: "Berlin" }),
    ).toBe("10115 Berlin");
  });

  it("leaves out an empty or missing city", () => {
    expect(cityLine({ country: "USA", postal_code: "62701", city: "" })).toBe(
      "62701",
    );
    expect(cityLine({ country: "DEU", postal_code: "10115", city: " " })).toBe(
      "10115",
    );
    expect(cityLine({ country: "GBR", postal_code: "SW1A 1AA" } as never)).toBe(
      "SW1A 1AA",
    );
    expect(cityLine({ country: "GBR", city: "" })).toBe("");
  });

  it.each([
    ["USA", "IL", "62701", "Springfield", "Springfield, IL 62701"],
    ["CAN", "ON", "M5V 2T6", "Toronto", "Toronto ON M5V 2T6"],
    ["AUS", "NSW", "2000", "Sydney", "Sydney NSW 2000"],
    ["usa", " IL ", "62701", "Springfield", "Springfield, IL 62701"],
  ])("writes the state in %s", (country, state, postal_code, city, line) => {
    expect(cityLine({ country, state, postal_code, city })).toBe(line);
  });

  it("keeps the state with what is left of the line", () => {
    expect(cityLine({ country: "USA", state: "IL", city: "Springfield" })).toBe(
      "Springfield, IL",
    );
    expect(
      cityLine({ country: "USA", state: "IL", postal_code: "62701", city: "" }),
    ).toBe("IL 62701");
  });

  it("leaves the state out where the country does not write it", () => {
    expect(
      cityLine({
        country: "DEU",
        state: "BE",
        postal_code: "10115",
        city: "Berlin",
      }),
    ).toBe("10115 Berlin");
    expect(
      cityLine({
        country: "GBR",
        state: "ENG",
        postal_code: "SW1A 1AA",
        city: "London",
      }),
    ).toBe("London SW1A 1AA");
  });

  it("is unchanged by an empty state", () => {
    expect(
      cityLine({
        country: "USA",
        state: " ",
        postal_code: "62701",
        city: "Springfield",
      }),
    ).toBe("Springfield 62701");
  });
});
