import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ConfirmCharge from "../src/app/charge/[id]";
import { AuthProvider } from "../src/components/AuthProvider";
import {
  StatusProvider,
  useGuestCharging,
  useStatus,
} from "../src/components/StatusProvider";
import { SAMPLE_LOCATIONS } from "../src/lib/api";

/**
 * Charging without an account is off unless the server's status says `guest_charging:
 * true`: the production default. The hook, and the confirm screen of a signed-out
 * driver, against a mocked server. Only the network, the router and the native-only
 * modules are stood in for.
 */
const PLACE = SAMPLE_LOCATIONS[0];
const API = "https://emsp.example.com";

const router = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  navigate: vi.fn(),
  dismissTo: vi.fn(),
  back: vi.fn(),
  setParams: vi.fn(),
  canGoBack: () => false,
}));
vi.mock("expo-router", () => ({
  router,
  useLocalSearchParams: () => ({ id: PLACE.id }),
}));
vi.mock("expo-localization", () => ({
  getLocales: () => [{ languageTag: "en-GB", languageCode: "en" }],
}));
vi.mock("react-native-svg", () => ({
  default: () => null,
  Circle: () => null,
  Path: () => null,
}));

const STATUS = {
  mode: "live",
  name: "Test network",
  ocpi: { version: "2.2.1", country_code: "ZZ", party_id: "TST" },
};

/** What `GET /api/v1/status` answers; tests change it before they render. */
let status: () => Response | Promise<Response>;
/** Every request the app sent, as "METHOD /path". */
let sent: string[] = [];
let root: Root;
let page: HTMLElement;
/** The hook's answer and the status it was read from, on every render. */
let seen: { state: string; guest: boolean }[] = [];

const json = (body: unknown, code = 200) =>
  new Response(JSON.stringify(body), { status: code });

function Probe() {
  const { state } = useStatus();
  seen.push({ state, guest: useGuestCharging() });
  return null;
}

async function render(children: ReactNode) {
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
  await act(async () =>
    root.render(
      <StatusProvider>
        <Probe />
        {children}
      </StatusProvider>,
    ),
  );
}

const settled = (state: "ready" | "error") =>
  vi.waitFor(() => expect(seen.at(-1)?.state).toBe(state));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubEnv("EXPO_PUBLIC_API_URL", API);
  vi.stubEnv("EXPO_PUBLIC_DEMO_MODE", "");
  status = () => json(STATUS);
  sent = [];
  seen = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url);
    const request = `${init?.method ?? "GET"} ${pathname}`;
    sent.push(request);
    if (request === "GET /api/v1/status") return status();
    if (request === `GET /api/v1/locations/${PLACE.id}`)
      return json({ location: PLACE });
    if (request === "GET /api/v1/guest/quote")
      return json({ error: "x", code: "paused" }, 409);
    throw new Error(`Unexpected request: ${request}`);
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  page?.remove();
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("useGuestCharging", () => {
  it("is off while the status loads", async () => {
    status = () => new Promise<Response>(() => {});
    await render(null);
    expect(seen.at(-1)).toEqual({ state: "loading", guest: false });
  });

  it.each([
    ["says false", { guest_charging: false }, false],
    ["says nothing (an older server)", {}, false],
    ["says a string, not true", { guest_charging: "true" }, false],
    ["says true", { guest_charging: true }, true],
  ])("when the server %s", async (_name, extra, guest) => {
    status = () => json({ ...STATUS, ...extra });
    await render(null);
    await settled("ready");
    expect(seen.at(-1)?.guest).toBe(guest);
  });

  it("is off when the server does not answer the status", async () => {
    status = () => json({ error: "down" }, 500);
    await render(null);
    await settled("error");
    expect(seen.at(-1)?.guest).toBe(false);
  });

  it("is on in the offline demo, which sends nothing", async () => {
    vi.stubEnv("EXPO_PUBLIC_API_URL", "");
    await render(null);
    await settled("ready");
    expect(seen.every((s) => s.guest)).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("the confirm screen, signed out", () => {
  const confirm = (
    <AuthProvider>
      <ConfirmCharge />
    </AuthProvider>
  );
  const guestCalls = () => sent.filter((s) => s.includes("/api/v1/guest"));

  it.each([
    ["false", { guest_charging: false }],
    ["absent", {}],
  ])(
    "with guest_charging %s: asks for sign-in, no guest start",
    async (_name, extra) => {
      status = () => json({ ...STATUS, ...extra });
      await render(confirm);
      await settled("ready");
      await vi.waitFor(() =>
        expect(page.textContent).toContain("Sign in to charge"),
      );
      expect(page.querySelector('[data-testid="guest-continue"]')).toBeNull();
      expect(page.querySelector('[data-testid="guest-email"]')).toBeNull();
      expect(guestCalls()).toEqual([]);

      const signIn = [
        ...page.querySelectorAll<HTMLElement>('button, [role="button"]'),
      ].find((el) => el.textContent === "Sign in to charge");
      await act(async () => signIn!.click());
      expect(router.push).toHaveBeenCalledWith("/account");
      expect(guestCalls()).toEqual([]);
    },
  );

  // The other side of the gate, so the tests above cannot pass on a screen that never
  // shows the guest's form.
  it("with guest_charging true: shows the guest's form instead", async () => {
    status = () => json({ ...STATUS, guest_charging: true });
    await render(confirm);
    await vi.waitFor(() =>
      expect(
        page.querySelector('[data-testid="confirm-screen"]'),
      ).not.toBeNull(),
    );
    await vi.waitFor(() =>
      expect(guestCalls()).toContain("GET /api/v1/guest/quote"),
    );
    expect(page.textContent).not.toContain("Sign in to charge");
  });
});
