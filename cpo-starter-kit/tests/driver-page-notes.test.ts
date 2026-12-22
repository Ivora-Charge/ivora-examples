import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createElement,
  type FunctionComponent,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChargePage, DriverSession } from "@/lib/server/checkout";

// The sticker page's two notes about where the driver pays, as a driver reads them.
// Live mode: the payment page is run by Ivora, the charging platform, and Stripe
// processes the money; both notes say so. Demo mode: a simulated checkout stands in and
// no Ivora payment page is used, so the note about the page you return to is not shown.
// The page is the real one; what it reads is replaced.

let demo = false;
let sessions: DriverSession[] = [];
let page: ChargePage;

vi.mock("@/lib/server/env", () => ({
  isDemo: () => demo,
  config: { driverName: "Harbour Charging Co" },
}));
vi.mock("@/lib/server/checkout", () => ({
  EXAMPLE_SESSION: { energyKwh: 20 },
  getCheckout: () => ({}),
  driverSessions: async () => sessions,
  loadChargePage: async () => page,
}));
vi.mock("@/lib/server/checkout/demo", () => ({
  DEMO_CHECKOUT_SIMULATIONS: ["none"],
}));
vi.mock("@/lib/server/checkout/demo-cookie", () => ({
  cookieDemoCheckout: () => ({ load: async () => ({ simulate: "none" }) }),
}));
vi.mock("@/lib/server/checkout/driver-cookie", () => ({
  driverRequestIds: async () => [],
}));
vi.mock("next/link", () => ({
  default: ({ href, ...p }: { href: string; children: ReactNode }) =>
    createElement("a", { href, ...p }),
}));
const stub = (name: string) => () =>
  createElement("div", { "data-stub": name });
vi.mock("@/app/(driver)/c/[code]/actions", () => ({
  demoSimulateAction: async () => undefined,
}));
vi.mock("@/app/(driver)/c/[code]/forms", () => ({
  FreeForm: stub("free"),
  PayForm: stub("pay"),
  StartForm: stub("start"),
  StopForm: stub("stop"),
}));
vi.mock("@/app/(driver)/c/[code]/refresh", () => ({
  AutoRefresh: stub("refresh"),
}));

const { default: Page } = await import("@/app/(driver)/c/[code]/page");

/** The page's content, awaited as the server does, as HTML. */
async function render(): Promise<string> {
  const shell = Page({ params: Promise.resolve({ code: "ABCD2345" }) });
  const content = (shell.props as { children: ReactElement }).children;
  const Content = content.type as FunctionComponent<unknown>;
  return renderToStaticMarkup(
    (await Content(content.props)) as unknown as ReactElement,
  );
}

const text = (html: string, testId: string) =>
  new RegExp(`<p[^>]*data-testid="${testId}"[^>]*>(.*?)</p>`, "s")
    .exec(html)?.[1]
    ?.replaceAll("&#x27;", "'");

const PHRASE = "on a secure page run by Ivora, the charging platform we use";

const paidSession: DriverSession = {
  requestId: "00000000-0000-4000-8000-00000000000a",
  kind: "paid",
  createdAt: "2026-01-01T10:00:00Z",
  label: "Charging",
  detail: "Your session is running.",
  progress: null,
  energyKwh: null,
  estimate: null,
  receipt: null,
  note: null,
  canStart: false,
  canStop: false,
  live: false,
};

beforeEach(() => {
  demo = false;
  sessions = [paidSession];
  page = {
    state: "open",
    code: "ABCD2345",
    kind: "paid",
    operatorName: "Harbour Charging Co",
    chargerName: "Sample Charger 1",
    connectorNumber: 1,
    closed: null,
    mine: false,
    tariffName: null,
    priceText: null,
    hold: "$25.00",
    connector: null,
    example: null,
    readError: null,
  };
});

describe("the sticker page's notes about the payment page", () => {
  it("live mode: both notes say the page is run by Ivora, the charging platform", async () => {
    const html = await render();
    const back = text(html, "return-note");
    const pay = text(html, "pay-note");
    expect(back).toContain(`You pay ${PHRASE}`);
    expect(back).toContain("can't show this session yet");
    expect(pay).toBe(
      `You pay Harbour Charging Co by card, Apple Pay or Google Pay through Stripe, ${PHRASE}. Then come back to this page to follow your session.`,
    );
    // Stripe processes the money; Ivora is not called a payment partner anywhere.
    expect(html).not.toMatch(/payment partner/i);
  });

  it("live mode: the note about the return page is for paid sessions only", async () => {
    sessions = [{ ...paidSession, kind: "free" }];
    const html = await render();
    expect(text(html, "return-note")).toBeUndefined();
    expect(text(html, "pay-note")).toContain(PHRASE);
  });

  it("demo mode: no note about an Ivora payment page, which the demo does not use", async () => {
    demo = true;
    const html = await render();
    expect(text(html, "return-note")).toBeUndefined();
    expect(html).not.toContain("run by Ivora");
    expect(html).not.toMatch(/payment partner/i);
    expect(text(html, "pay-note")).toBe(
      "Demo: a simulated checkout stands in for Stripe. No card is needed and nothing is charged.",
    );
  });
});
