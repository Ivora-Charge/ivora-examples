import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/theme-toggle", () => ({ default: () => null }));

import DriverLayout, { generateMetadata } from "@/app/(driver)/layout";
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

describe("driver page titles and stickers", () => {
  it("title the tab with the driver name, never the staff placeholder", () => {
    vi.stubEnv("OPERATOR_NAME", "");
    expect(generateMetadata().title).toEqual({
      default: brand.name,
      template: `%s · ${brand.name}`,
    });
    vi.stubEnv("OPERATOR_NAME", "Lakeside Charging");
    expect(generateMetadata().title).toMatchObject({
      default: "Lakeside Charging",
    });
  });

  it("print the driver name on stickers", () => {
    const src = readFileSync(
      "app/(staff)/chargers/[key]/stickers/page.tsx",
      "utf8",
    );
    expect(src).toContain("{config.driverName} · {c.label}");
    expect(src).not.toContain("config.operatorName");
  });
});

describe("a blank brand name", () => {
  it("falls back to neutral wording for header and messages", async () => {
    vi.stubEnv("OPERATOR_NAME", "");
    vi.resetModules();
    vi.doMock("@/brand/brand", () => ({ brand: { name: "  " } }));
    const { config: c, DRIVER_FALLBACK_NAME } =
      await import("@/lib/server/env");
    expect(c.driverName).toBe(DRIVER_FALLBACK_NAME);
    expect(`Please contact ${c.driverName}.`).toBe(
      "Please contact the site operator.",
    );
    const Layout = (await import("@/app/(driver)/layout")).default;
    const html = renderToStaticMarkup(h(Layout, null, "x"));
    expect(html).toContain("<span>The site operator</span>");
    vi.doUnmock("@/brand/brand");
    vi.resetModules();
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
