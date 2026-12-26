import { afterEach, describe, expect, it, vi } from "vitest";
import {
  currencyExponent,
  currencyOr,
  DEFAULT_CURRENCY,
  formatMinor,
  isCurrencyCode,
  majorToMinor,
  minorToMajorString,
  startingPrice,
} from "@/lib/money";
import { quoteMinor } from "@/lib/tariff";

describe("minor units follow the currency's exponent", () => {
  it.each([
    ["USD", 2, 1350, "13.50", "$13.50"],
    ["CAD", 2, 1350, "13.50", "CA$13.50"],
    ["EUR", 2, 1350, "13.50", "€13.50"],
    ["JPY", 0, 1350, "1350", "¥1,350"],
    ["KWD", 3, 1350, "1.350", "KWD 1.350"],
  ])("%s", (currency, exp, minor, major, shown) => {
    expect(currencyExponent(currency)).toBe(exp);
    expect(minorToMajorString(minor, currency)).toBe(major);
    expect(formatMinor(minor, currency).replace(/ /g, " ")).toBe(shown);
  });

  it("pads small and negative amounts exactly", () => {
    expect(minorToMajorString(5, "USD")).toBe("0.05");
    expect(minorToMajorString(5, "KWD")).toBe("0.005");
    expect(minorToMajorString(-250, "CAD")).toBe("-2.50");
    expect(() => minorToMajorString(1.5, "USD")).toThrow();
  });

  it("quotes a 20 kWh charge in the currency's minor units", () => {
    expect(formatMinor(quoteMinor(20_000, 40), "CAD")).toBe("CA$8.00");
    expect(formatMinor(quoteMinor(20_000, 40), "JPY")).toBe("¥800");
    expect(
      formatMinor(quoteMinor(20_000, 40), "KWD").replace(/\u00a0/g, " "),
    ).toBe("KWD 0.800");
  });

  it("accepts only real ISO 4217 codes", () => {
    expect(isCurrencyCode("CAD")).toBe(true);
    expect(isCurrencyCode("cad")).toBe(false);
    expect(isCurrencyCode("ZZZ1")).toBe(false);
  });
});

describe("typed prices become minor units without floats", () => {
  it.each([
    ["0.35", 35],
    ["0.3", 30],
    [".35", 35],
    ["1", 100],
    ["1.", 100],
    [" 0.40 ", 40],
    ["0", 0],
    // Each of these times 100 is not a whole number in floating point.
    ["0.29", 29],
    ["0.57", 57],
    ["1.15", 115],
    ["4.35", 435],
  ])("%j is %i cents", (text, minor) => {
    expect(majorToMinor(text, "USD")).toBe(minor);
  });

  it.each([
    "",
    " ",
    ".",
    "abc",
    "-1",
    "+1",
    "1e3",
    "0x10",
    "Infinity",
    "$1",
    "0,35",
    "1,000",
    "0.355",
    String(0.1 + 0.2), // "0.30000000000000004"
    "9".repeat(20),
  ])("refuses %j", (text) => {
    expect(majorToMinor(text, "USD")).toBeNull();
  });

  it("takes the decimals from the currency", () => {
    expect(majorToMinor("35", "JPY")).toBe(35);
    expect(majorToMinor("0.35", "JPY")).toBeNull();
    expect(majorToMinor("0.355", "KWD")).toBe(355);
  });

  it("reads every stored price back unchanged", () => {
    for (const currency of ["USD", "JPY", "KWD"])
      for (let minor = 0; minor <= 10_000; minor++)
        expect(
          majorToMinor(minorToMajorString(minor, currency), currency),
        ).toBe(minor);
  });
});

describe("the default currency", () => {
  afterEach(() => vi.restoreAllMocks());
  it("keeps a given currency without logging", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(currencyOr("CAD")).toBe("CAD");
    expect(warn).not.toHaveBeenCalled();
  });
  it("is USD and logs once at most", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(currencyOr(undefined)).toBe(DEFAULT_CURRENCY);
    expect(currencyOr(null)).toBe("USD");
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

describe("typed prices with trailing zeros", () => {
  it.each([
    ["0.350", "USD", 35],
    ["0.3500", "CAD", 35],
    ["1.500", "USD", 150],
    ["2.000", "EUR", 200],
    ["0.350", "KWD", 350],
    ["12.0", "JPY", 12],
    ["12.00", "JPY", 12],
  ])("%s in %s is %i minor units", (text, currency, minor) => {
    expect(majorToMinor(text, currency)).toBe(minor);
  });

  it("still refuses a non-zero digit past the currency's decimals", () => {
    expect(majorToMinor("0.351", "USD")).toBeNull();
    expect(majorToMinor("0.3501", "USD")).toBeNull();
    expect(majorToMinor("12.5", "JPY")).toBeNull();
    expect(majorToMinor("0.3505", "KWD")).toBeNull();
    expect(majorToMinor(".", "USD")).toBeNull();
  });
});

describe("the price field's starting text", () => {
  it("is the stored tariff in its own currency, else 35 minor units", () => {
    expect(startingPrice(40, "CAD", "CAD")).toBe("0.40");
    expect(startingPrice(0, "USD", "USD")).toBe("0.00");
    expect(startingPrice(350, "KWD", "KWD")).toBe("0.350");
    expect(startingPrice(undefined, undefined, "USD")).toBe("0.35");
    expect(majorToMinor(startingPrice(40, "CAD", "CAD"), "CAD")).toBe(40);
  });

  it("never rereads stored minor units in another currency", () => {
    // JPY -> USD: a stored 30 JPY is not 0.30 USD.
    expect(startingPrice(30, "JPY", "USD")).toBe("0.35");
    // CAD -> USD: a stored 40 CAD is not 0.40 USD.
    expect(startingPrice(40, "CAD", "USD")).toBe("0.35");
    // And back to the stored currency, the stored price returns.
    expect(startingPrice(30, "JPY", "JPY")).toBe("30");
    // A stored tariff with no currency is the documented default, USD.
    expect(startingPrice(40, undefined, "USD")).toBe("0.40");
    expect(startingPrice(40, undefined, "CAD")).toBe("0.35");
  });
});
