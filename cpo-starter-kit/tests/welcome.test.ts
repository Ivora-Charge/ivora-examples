import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { MODULES } from "@/lib/modules";

// The landing page and the root layout around it, rendered as a signed-out visitor
// sees them. They must read no session and no operator data beyond the public
// operator name: the session and onboarding modules throw if anything calls them.
let demo = false;

vi.mock("@/lib/server/env", () => ({
  isDemo: () => demo,
  config: { operatorName: "Harbour Charging Co" },
}));
const touched = vi.fn();
vi.mock("@/lib/server/auth", () => ({
  currentStaff: () => touched("currentStaff"),
  requireRole: () => touched("requireRole"),
}));
vi.mock("@/lib/server/onboarding", () => ({
  getOnboarding: () => touched("getOnboarding"),
}));
vi.mock("next/font/local", () => ({ default: () => ({ variable: "font" }) }));
vi.mock("next/link", () => ({
  default: ({ href, ...p }: { href: string; children: ReactNode }) =>
    createElement("a", { href, ...p }),
}));
vi.mock("@/brand/tokens.css", () => ({}));
vi.mock("@/app/globals.css", () => ({}));

const { default: Welcome } = await import("@/app/welcome/page");
const { default: RootLayout } = await import("@/app/layout");

function render() {
  return renderToStaticMarkup(
    createElement(RootLayout, { children: createElement(Welcome) }),
  );
}

beforeEach(() => {
  demo = false;
  touched.mockClear();
});

describe("/welcome", () => {
  it("live mode: asks staff to sign in and reads no session or operator data", () => {
    const html = render();
    expect(html).toContain('href="/login"');
    expect(html).toContain("Sign in");
    expect(html).not.toContain("Try the demo");
    expect(html).not.toContain("Demo data");
    expect(html).toContain("Harbour Charging Co");
    // No staff shell: no sidebar, workspace chip or signed-in user.
    expect(html).not.toContain('aria-label="Main"');
    expect(html).not.toContain("Workspace</span>");
    expect(touched).not.toHaveBeenCalled();
  });

  it("demo mode: offers the demo and keeps the Demo banner", () => {
    demo = true;
    const html = render();
    expect(html).toContain("Try the demo");
    expect(html).not.toContain('href="/login"');
    expect(html).toContain("Demo data");
    expect(html).toContain('href="/setup"');
    expect(touched).not.toHaveBeenCalled();
  });

  it("says what the app is: headline, Overview picture, three steps, who and what", () => {
    const html = render();
    expect(html).toContain("The back office for your charging network");
    expect(html).not.toContain("without a developer");
    expect(html.match(/>Sign in</g)).toHaveLength(2); // header and hero: the same link
    expect(html).toContain("Figures are illustrative"); // the picture says its figures are invented
    expect(html).toContain("Three steps from fork to first payment");
    expect(html).toContain("Who it is for");
    expect(html).toContain("What is inside");
    for (const t of ["Set up in an afternoon", "Run your chargers", "Get paid"])
      expect(html).toContain(t);
    expect(html).toContain("<dt>Drivers</dt>");
    // "See how it works" jumps to the steps; the picture is hidden from screen readers.
    expect(html).toContain('href="#flows"');
    expect(html).toContain('id="flows"');
    expect(html).toContain('<div class="shot-frame" aria-hidden="true">');
  });

  it("lists only the always-on sections, and says the optional ones live in Settings", () => {
    const html = render();
    const labels = [
      "Overview",
      "Onboarding",
      "Chargers",
      "Live",
      "Pricing",
      "Reports",
      "Team",
      "Settings",
    ];
    for (const t of labels) expect(html).toContain(`<strong>${t}</strong>`);
    expect(html.match(/<strong>/g)).toHaveLength(labels.length);
    // Every listed section is always on: none carries an optional flag in lib/modules.ts.
    for (const t of labels) {
      const m = MODULES.find((x) => x.label === t);
      expect(m, t).toBeDefined();
      expect(m!.optional, t).toBeUndefined();
    }
    // The Live line does not promise remote commands, which are an optional module.
    expect(html).not.toContain("start, stop, reset and unlock");
    // Hosts and Cards are optional modules, off by default: not listed as inside.
    expect(html).not.toContain("<strong>Hosts</strong>");
    expect(html).not.toContain("<strong>Cards</strong>");
    expect(html).toContain(
      "Optional modules (site hosts, fleet and RFID cards, roaming, remote commands and more) are turned on in Settings.",
    );
    // Its own list class: .module-list belongs to Settings > Modules.
    expect(html).toContain('<ul class="inside-list">');
    expect(html).not.toContain("module-list");
  });

  it("leaves the Settings > Modules list styles alone", () => {
    const css = readFileSync("app/globals.css", "utf8");
    // One .module-list rule (Settings > Modules), and no landing rule on its items.
    expect(css.match(/^\.module-list\b[^{]*{/gm)).toEqual([".module-list {"]);
  });
});

describe("error state", () => {
  it("says what happened, how to check a change, and offers a retry", async () => {
    const { ErrorState } = await import("@/app/states");
    const html = renderToStaticMarkup(
      createElement(ErrorState, {
        error: Object.assign(new Error("secret detail"), { digest: "abc123" }),
        reset: () => {},
      }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("abc123");
    expect(html).toContain(
      "If you had just saved or sent something, reload and check before",
    );
    expect(html).not.toContain("did not start");
    expect(html).not.toContain("payment");
    expect(html).toContain("Try again");
    expect(html).not.toContain("secret detail");
  });
});
