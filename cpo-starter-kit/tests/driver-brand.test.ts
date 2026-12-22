import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/theme-toggle", () => ({ default: () => null }));

import DriverLayout from "@/app/(driver)/layout";
import { brand } from "@/brand/brand";
import { payHeading } from "@/lib/pay-heading";
import { config } from "@/lib/server/env";

afterEach(() => vi.unstubAllEnvs());

describe("the name drivers see", () => {
  it("is the brand name, not the staff placeholder, when OPERATOR_NAME is unset", () => {
    vi.stubEnv("OPERATOR_NAME", "");
    expect(config.driverName).toBe(brand.name);
    expect(config.driverName).not.toBe("Your charging network");
  });

  it("is the operator's own name when set", () => {
    vi.stubEnv("OPERATOR_NAME", "  Lakeside Charging ");
    expect(config.driverName).toBe("Lakeside Charging");
  });

  it("shows in the driver header", () => {
    vi.stubEnv("OPERATOR_NAME", "");
    const html = renderToStaticMarkup(h(DriverLayout, null, "x"));
    expect(html).toContain(`<span>${brand.name}</span>`);
    expect(html).not.toContain("Your charging network");
  });
});

describe("the demo checkout heading", () => {
  it("names who is paid", () => {
    expect(payHeading("Ampleaf")).toBe("Pay Ampleaf");
  });

  it("has a grammatical fallback when the name is unset or blank", () => {
    for (const name of [undefined, null, "", "   "])
      expect(payHeading(name)).toBe("Pay for your charging session");
  });
});
