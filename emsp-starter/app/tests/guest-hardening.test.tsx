import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuestCharge } from "../src/components/GuestCharge";
import { GuestAction } from "../src/components/GuestPay";
import type { GuestQuote } from "../src/lib/guest";
import { openCardStep } from "../src/lib/guest-card";
import { recallStart, rememberStart } from "../src/lib/guest-pending";

/**
 * Three guards of charging without an account on the web build: which card page the app
 * leaves for, when it says the guest accepts the terms, and how long it keeps the email
 * the guest typed.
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

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubEnv("EXPO_PUBLIC_API_URL", "https://emsp.example.com");
  vi.stubEnv("EXPO_PUBLIC_DEMO_MODE", "");
  vi.stubEnv("EXPO_PUBLIC_TERMS_URL", "");
  vi.stubEnv("EXPO_PUBLIC_PRIVACY_URL", "");
  vi.stubEnv("EXPO_PUBLIC_CHECKOUT_DOMAIN", "");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  page?.remove();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the card page the web build leaves for", () => {
  const open = async (url: string) => {
    const assign = vi
      .spyOn(window.location, "assign")
      .mockImplementation(() => {});
    const outcome = await openCardStep(
      { kind: "checkout", id: "cs_test_1", url },
      { amount: 2500, currency: "EUR" },
      "charge-1",
    );
    const went = assign.mock.calls.map(([to]) => String(to));
    assign.mockRestore();
    return { outcome, went };
  };

  it("is Stripe's Checkout, path and fragment kept", async () => {
    const url = "https://checkout.stripe.com/c/pay/cs_test_1#fid=a%2Fb";
    expect(await open(url)).toEqual({ outcome: "left", went: [url] });
  });

  it.each([
    "http://checkout.stripe.com/c/pay/cs_test_1",
    "https://example.com/c/pay/cs_test_1",
    "https://checkout.stripe.com.example.com/c/pay/cs_test_1",
    "https://evil-checkout.stripe.com/c/pay/cs_test_1",
    "https://checkout.stripe.com@example.com/c/pay/cs_test_1",
    "https://example.com\\@checkout.stripe.com/",
    "https://checkout.stripe.com:8443/c/pay/cs_test_1",
    // A user name or password in the address, on Stripe's own host.
    "https://user@checkout.stripe.com/c/pay/cs_test_1",
    "https://:secret@checkout.stripe.com/c/pay/cs_test_1",
    "https://user:secret@checkout.stripe.com/c/pay/cs_test_1",
    "https://checkout.stripe.com.evil.test/c/pay/cs_test_1",
    "javascript:alert(1)",
    "//checkout.stripe.com/c/pay/cs_test_1",
    "/c/pay/cs_test_1",
    "",
  ])("is never %j", async (url) => {
    expect(await open(url)).toEqual({ outcome: "failed", went: [] });
  });

  it("is the checked address even when the server's is oddly written", async () => {
    // Without the parsed form a browser would read this one as a path of this app.
    expect(await open("https:checkout.stripe.com/c/pay/x")).toEqual({
      outcome: "left",
      went: ["https://checkout.stripe.com/c/pay/x"],
    });
  });

  it("may be the deployer's own Checkout domain, and only that one", async () => {
    vi.stubEnv("EXPO_PUBLIC_CHECKOUT_DOMAIN", " Pay.Example.com ");
    const url = "https://pay.example.com/c/pay/cs_test_1";
    expect(await open(url)).toEqual({ outcome: "left", went: [url] });
    expect((await open("https://other.example.com/x")).outcome).toBe("failed");
    expect(
      (await open("https://checkout.stripe.com/c/pay/cs_test_1")).outcome,
    ).toBe("left");
  });

  it.each([
    "http://pay.example.com/c/pay/cs_test_1",
    "https://pay.example.com.evil.test/c/pay/cs_test_1",
    "https://evil-pay.example.com/c/pay/cs_test_1",
    "https://user@pay.example.com/c/pay/cs_test_1",
    "https://:secret@pay.example.com/c/pay/cs_test_1",
    "https://user:secret@pay.example.com/c/pay/cs_test_1",
  ])("is never %j on the deployer's own Checkout domain", async (url) => {
    vi.stubEnv("EXPO_PUBLIC_CHECKOUT_DOMAIN", "pay.example.com");
    expect(await open(url)).toEqual({ outcome: "failed", went: [] });
  });
});

describe('the "you accept" line', () => {
  const quote = (termsUrl?: string) =>
    ({
      mode: termsUrl ? "charge_rest" : "stop_at_hold",
      cardPageMinutes: 10,
      ...(termsUrl
        ? { agreement: { version: "1", text: "I agree.", termsUrl } }
        : {}),
    }) as unknown as GuestQuote;
  const action = (q: GuestQuote) =>
    render(
      <GuestAction
        email=""
        onEmail={() => {}}
        emailBad={false}
        quote={q}
        busy={false}
        onContinue={() => {}}
      />,
    );
  const links = () =>
    [...page.querySelectorAll('[role="link"]')].map((el) =>
      el.getAttribute("aria-label"),
    );

  it("is hidden with no terms and no privacy address", async () => {
    await action(quote());
    expect(byId("guest-under-button")).not.toBeNull();
    expect(byId("guest-accept")).toBeNull();
    expect(page.textContent).not.toContain("you accept");
    expect(links()).toEqual([]);
  });

  it("counts an address that is not https as not set", async () => {
    vi.stubEnv("EXPO_PUBLIC_TERMS_URL", "http://example.com/terms");
    await action(quote());
    expect(byId("guest-accept")).toBeNull();
  });

  it.each([
    ["EXPO_PUBLIC_TERMS_URL", ["Terms"]],
    ["EXPO_PUBLIC_PRIVACY_URL", ["Privacy notice"]],
  ])("shows with %s set", async (name, shown) => {
    vi.stubEnv(name, "https://example.com/page");
    await action(quote());
    expect(byId("guest-accept")).not.toBeNull();
    expect(links()).toEqual(shown);
  });

  it("shows with the terms address of the server's agreement", async () => {
    await action(quote("https://example.com/terms"));
    expect(byId("guest-accept")).not.toBeNull();
    expect(links()).toEqual(["Terms"]);
  });
});

describe("the email the guest typed", () => {
  const start = {
    requestId: "r1",
    locationId: "loc",
    evseUid: "e1",
    connectorId: "1",
    email: "driver@example.com",
    mode: "stop_at_hold",
    limitMultiple: 3,
  };
  const { email: _email, ...withoutEmail } = start;
  const stored = (id: string) => sessionStorage.getItem(`guest-start:${id}`);

  const show = async (id: string, state: string) => {
    const charge = {
      id,
      state,
      declines: 0,
      cardStepEndsAt: new Date(Date.now() + 600_000).toISOString(),
      endReason: state === "ended" ? "card_step_expired" : null,
      command: null,
      payment: null,
      reference: null,
    };
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(
        new URL(url).pathname.endsWith("/session")
          ? {
              charge,
              via: "device",
              session: null,
              live: null,
              cost: null,
              payment: null,
              stop: { allowed: false, requested: null },
              receipt: false,
              place: null,
              demo: false,
            }
          : charge,
      ),
    );
    await render(<GuestCharge id={id} link={null} onReturnSeen={() => {}} />);
    await vi.waitFor(() => expect(page.textContent).not.toContain("Loading"));
  };

  it("is kept while the card step is open, for Back to the card page", async () => {
    rememberStart("c-open", start);
    await show("c-open", "card_step");
    expect(byId("guest-card-step")).not.toBeNull();
    expect(recallStart("c-open")).toEqual(start);
    expect(JSON.parse(stored("c-open")!)).toEqual(start);
  });

  it.each(["starting", "started", "ended"])(
    "is dropped once the charge is %s; the charger stays",
    async (state) => {
      const id = `c-${state}`;
      rememberStart(id, start);
      await show(id, state);
      await vi.waitFor(() =>
        expect(JSON.parse(stored(id)!)).toEqual(withoutEmail),
      );
      expect(recallStart(id)).toEqual(withoutEmail);
    },
  );
});
