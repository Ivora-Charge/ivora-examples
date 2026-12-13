import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SampleStrip } from "@/components/sample-strip";
import { sampleStripUrl } from "@/lib/sample-strip";

// next/font only works inside a Next build; the layout just needs class names.
vi.mock("../brand/fonts", () => ({ fontVariables: "" }));

const URL_SET = "https://example.com/talk";

/** The whole root layout around a stand-in page, as a fork or demo would render it. */
async function renderLayout() {
  const { default: RootLayout } = await import("@/app/layout");
  return renderToStaticMarkup(
    RootLayout({ children: createElement("main", null, "Receipt") }),
  );
}

afterEach(() => vi.unstubAllEnvs());

describe("sampleStripUrl", () => {
  it("is off when DEMO_STRIP_URL is unset or blank", () => {
    expect(sampleStripUrl({})).toBeNull();
    expect(sampleStripUrl({ DEMO_STRIP_URL: "  " })).toBeNull();
  });

  it("takes an https or mailto link", () => {
    expect(sampleStripUrl({ DEMO_STRIP_URL: ` ${URL_SET} ` })).toBe(URL_SET);
    expect(sampleStripUrl({ DEMO_STRIP_URL: "mailto:hi@example.com" })).toBe(
      "mailto:hi@example.com",
    );
  });

  it("treats anything else as unset", () => {
    for (const bad of [
      "http://example.com",
      "javascript:alert(1)",
      "example.com",
      "true",
      "mailto:",
    ])
      expect(sampleStripUrl({ DEMO_STRIP_URL: bad }), bad).toBeNull();
  });
});

describe("sample strip in the root layout", () => {
  it("unset: no strip and no Ivora reference on the page", async () => {
    vi.stubEnv("DEMO_STRIP_URL", "");
    const html = await renderLayout();
    expect(html).toContain("Receipt");
    expect(html).not.toContain("sample-strip");
    expect(html).not.toMatch(/ivora/i);
  });

  it("set: the strip follows the page content with the configured link", async () => {
    vi.stubEnv("DEMO_STRIP_URL", URL_SET);
    const html = await renderLayout();
    expect(html).toMatch(/Receipt[\s\S]*class="sample-strip no-print"/);
    expect(html).toContain("This is a sample app from Ivora.");
    expect(html).toContain(`<a href="${URL_SET}">talk to us</a>`);
  });

  it("renders nothing for a null link", () => {
    expect(
      renderToStaticMarkup(createElement(SampleStrip, { url: null })),
    ).toBe("");
  });
});
