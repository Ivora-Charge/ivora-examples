import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuestCharge } from "../src/components/GuestCharge";
import { LiveCharge } from "../src/components/LiveCharge";
import type { Charge } from "../src/lib/charging";

/**
 * A status poll sent before a stop (or a cancel) and answered after it must not put the
 * old state back on screen: no "Charging", no Stop button, no card step. The answers are
 * held back by hand, so the order is exact and nothing waits on a clock.
 */
vi.mock("expo-router", () => ({
  router: { push: vi.fn(), replace: vi.fn(), dismissTo: vi.fn() },
}));
vi.mock("expo-localization", () => ({
  getLocales: () => [{ languageTag: "en-GB", languageCode: "en" }],
}));
vi.mock("react-native-svg", () => ({
  default: () => null,
  Circle: () => null,
  Path: () => null,
}));

let root: Root | undefined;
let page: HTMLElement;

async function render(children: ReactNode) {
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
  await act(async () => root!.render(children));
}

const byId = (id: string) =>
  page.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = (id: string) =>
  act(async () => {
    byId(id)!.click();
  });

type Call = { method: string; path: string; answer: (body: unknown) => void };
let calls: Call[];

/** Every request waits until the test answers it. */
function holdRequests() {
  calls = [];
  vi.stubGlobal(
    "fetch",
    (url: string, init?: { method?: string }) =>
      new Promise<Response>((resolve) => {
        calls.push({
          method: init?.method ?? "GET",
          path: new URL(url).pathname,
          answer: (body) => resolve(Response.json(body)),
        });
      }),
  );
}
const next = async (method: string, suffix: string) => {
  await vi.waitFor(() =>
    expect(
      calls.some((c) => c.method === method && c.path.endsWith(suffix)),
    ).toBe(true),
  );
  const i = calls.findIndex(
    (c) => c.method === method && c.path.endsWith(suffix),
  );
  return calls.splice(i, 1)[0];
};
const answer = (call: Call, body: unknown) =>
  act(async () => {
    call.answer(body);
    await Promise.resolve();
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubEnv("EXPO_PUBLIC_API_URL", "https://emsp.example.com");
  vi.stubEnv("EXPO_PUBLIC_DEMO_MODE", "");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  page?.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const tick = () => act(async () => void vi.advanceTimersByTime(3000));

const sessionView = (open: boolean) => ({
  id: "s1",
  status: open ? "ACTIVE" : "COMPLETED",
  open,
  kwh: open ? 4.2 : 6.5,
  startedAt: "2026-12-22T10:00:00Z",
  endedAt: open ? null : "2026-12-22T10:30:00Z",
  currency: "EUR",
  cost: null,
  stopCode: null,
});
const done = {
  state: "stopping",
  command: { pending: false, status: "succeeded" },
};

describe("a signed-in driver's live charge", () => {
  const first: Charge = {
    command: {
      id: "cmd-1",
      type: "START_SESSION",
      requestId: "r1",
      status: "succeeded",
      pending: false,
      result: "ACCEPTED",
      message: "",
    },
    payment: null,
    place: null,
  } as Charge;
  const state = (open: boolean) => ({
    session: sessionView(open),
    live: {},
    payment: null,
    place: null,
  });

  it("keeps the finished charge when a poll sent before Stop is answered after it", async () => {
    holdRequests();
    await render(<LiveCharge token="t" charge={first} onDone={() => {}} />);
    await answer(await next("GET", "/session"), state(true));
    expect(byId("live-phase")!.textContent).toBe("Charging");

    await tick();
    const stale = await next("GET", "/session");
    await press("live-stop");
    await answer(await next("POST", "/stop"), done);
    await answer(await next("GET", "/session"), state(false));
    expect(byId("live-phase")!.textContent).toBe("Charging finished");

    await answer(stale, state(true));
    expect(byId("live-phase")!.textContent).toBe("Charging finished");
    expect(byId("live-stop")).toBeNull();
  });

  it("shows the newest of two polls when the older one is answered last", async () => {
    holdRequests();
    await render(<LiveCharge token="t" charge={first} onDone={() => {}} />);
    await answer(await next("GET", "/session"), state(true));

    await tick();
    const older = await next("GET", "/session");
    await tick();
    const newer = await next("GET", "/session");
    await answer(newer, state(false));
    expect(byId("live-phase")!.textContent).toBe("Charging finished");
    await answer(older, state(true));
    expect(byId("live-phase")!.textContent).toBe("Charging finished");
  });
});

describe("a guest's charge page", () => {
  const charge = (state: string) => ({
    id: "g1",
    createdAt: "2026-12-22T09:55:00Z",
    state,
    declines: 0,
    cardStepEndsAt: "2099-01-01T00:00:00Z",
    endReason: state === "ended" ? "card_step_cancelled" : null,
    command: null,
    payment: null,
  });
  const guest = (state: string, open: boolean | null) => ({
    charge: charge(state),
    via: "device",
    session: open === null ? null : sessionView(open),
    live: null,
    cost: null,
    payment: null,
    stop: { allowed: true, requested: null },
    receipt: false,
    place: null,
    demo: false,
  });
  const show = () =>
    render(<GuestCharge id="g1" link={null} onReturnSeen={() => {}} />);

  it("keeps the finished charge when a poll sent before Stop is answered after it", async () => {
    holdRequests();
    await show();
    await answer(await next("GET", "/session"), guest("started", true));
    expect(byId("live-stop")).not.toBeNull();

    await tick();
    const stale = await next("GET", "/session");
    await press("live-stop");
    await answer(await next("POST", "/stop"), done);
    await answer(await next("GET", "/session"), guest("started", false));
    expect(byId("live-stop")).toBeNull();

    await answer(stale, guest("started", true));
    expect(byId("live-stop")).toBeNull();
  });

  it("does not bring the card step back after Cancel", async () => {
    holdRequests();
    await show();
    // The card step's second reading is the charge itself.
    const open = async (call: Call) => {
      await answer(call, guest("card_step", null));
      await answer(await next("GET", "/charges/g1"), charge("card_step"));
    };
    await open(await next("GET", "/session"));
    expect(byId("guest-card-step")).not.toBeNull();

    await tick();
    const stale = await next("GET", "/session");
    await press("guest-cancel");
    await answer(await next("POST", "/card-step/cancel"), {});
    await answer(await next("GET", "/session"), guest("ended", null));
    expect(byId("guest-card-step")).toBeNull();
    expect(byId("guest-ended")).not.toBeNull();

    await open(stale);
    expect(byId("guest-card-step")).toBeNull();
    expect(byId("guest-ended")).not.toBeNull();
  });
});
