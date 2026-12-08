import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ConfirmCharge from "../src/app/charge/[id]";
import { AuthProvider } from "../src/components/AuthProvider";
import { SAMPLE_LOCATIONS } from "../src/lib/api";

/**
 * The web build's confirm screen for a signed-in driver with no saved card: "Add a
 * card" opens Stripe's hosted page, which comes back to this screen. The offline demo
 * always has cards, so here the app talks to a mocked server whose driver has none.
 * The screen, sign-in, API client and `.web` files are the app's own; only the
 * network, the router and the native-only modules are stood in for.
 */
const PLACE = SAMPLE_LOCATIONS[0];
const API = "https://emsp.example.com";
const EMAIL = "driver@example.com";
const STRIPE = "https://checkout.stripe.com/c/pay/cs_test_1";

const router = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  navigate: vi.fn(),
  dismissTo: vi.fn(),
  back: vi.fn(),
  setParams: vi.fn(),
  canGoBack: () => false,
}));
/** The screen's query: a return from Stripe's page adds `card` and `checkout`. */
const query = vi.hoisted(() => ({ value: {} as Record<string, string> }));
vi.mock("expo-router", () => ({
  router,
  useLocalSearchParams: () => query.value,
}));
vi.mock("expo-localization", () => ({
  getLocales: () => [{ languageTag: "en-GB", languageCode: "en" }],
}));
// Icons are decoration: nothing here reads them.
vi.mock("react-native-svg", () => ({
  default: () => null,
  Circle: () => null,
  Path: () => null,
}));

const card = {
  id: "pm_test",
  brand: "visa",
  last4: "4242",
  expMonth: 12,
  expYear: 2099,
  isDefault: true,
};

/** What `GET /api/v1/cards` answers; tests change it before a check. */
let cards: () => Response | Promise<Response>;
/** What the two card-step endpoints answer, and what they were sent. */
let checkout: () => Response;
let confirmed: () => Response;
let bodies: Record<string, unknown>[] = [];
/** Every checkoutId the screen asked about, from its first render. */
let asked: unknown[] = [];
let assign: ReturnType<typeof vi.fn<(url: string | URL) => void>>;
/** Every request the app sent, as "METHOD /path". */
let sent: string[] = [];
let root: Root;
let page: HTMLElement;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const byId = (id: string) =>
  page.querySelector<HTMLElement>(`[data-testid="${id}"]`);

/** The names of everything on the screen that can be pressed as a button or link. */
const actions = () =>
  [...page.querySelectorAll('button, a, [role="button"], [role="link"]')].map(
    (el) => el.getAttribute("aria-label") ?? el.textContent,
  );

const press = (id: string) => act(async () => byId(id)!.click());

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubEnv("EXPO_PUBLIC_API_URL", API);
  vi.stubEnv("EXPO_PUBLIC_DEMO_MODE", "");
  cards = () => json({ cards: [] });
  checkout = () => json({ mode: "live", url: STRIPE });
  confirmed = () =>
    json({ state: "saved", card, defaultPaymentMethodId: card.id });
  sent = [];
  bodies = [];
  asked = [];
  assign = vi.fn<(url: string | URL) => void>();
  (
    window as unknown as { happyDOM: { setURL(url: string): void } }
  ).happyDOM.setURL(
    `https://app.example.com/charge/${PLACE.id}?evse=${PLACE.evses[0].uid}`,
  );
  vi.spyOn(window.location, "assign").mockImplementation(assign);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const { origin, pathname } = new URL(url);
    const request = `${init?.method ?? "GET"} ${pathname}`;
    sent.push(request);
    if (origin === API) {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      if (request === "GET /api/v1/cards") return cards();
      if (request === "POST /api/v1/cards/checkout") return checkout();
      if (request === "POST /api/v1/cards/checkout/confirm") {
        asked.push(JSON.parse(String(init!.body)).checkoutId);
        return confirmed();
      }
      if (request === `GET /api/v1/locations/${PLACE.id}`)
        return json({ location: PLACE });
      if (request === "GET /api/v1/charges/quote")
        return json({
          currency: "EUR",
          holdAmount: 2500,
          mayRaise: false,
          demo: false,
          hasCard: false,
        });
    }
    throw new Error(`Unexpected request: ${request} (${origin})`);
  });
  sessionStorage.setItem(
    "driver-session",
    JSON.stringify({
      session: {
        accessToken: "test-access-token",
        refreshToken: "test-refresh-token",
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      },
      driver: {
        id: "driver-without-card",
        email: EMAIL,
        status: "active",
        hasCard: false,
        mode: "live",
      },
    }),
  );

  query.value = { id: PLACE.id };
});

/** Opens the screen with this query; what is sent from then on is what it sent. */
async function open(extra: Record<string, string> = {}) {
  query.value = { id: PLACE.id, ...extra };
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
  await act(async () =>
    root.render(
      <AuthProvider>
        <ConfirmCharge />
      </AuthProvider>,
    ),
  );
  await vi.waitFor(() =>
    expect(byId("confirm-hold")?.textContent).toContain("€25.00"),
  );
  // The screen's own loading is over: what is sent from here on, a press sent.
  sent = [];
  bodies = [];
}

afterEach(async () => {
  await act(async () => root?.unmount());
  page?.remove();
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the web confirm screen without a saved card", () => {
  it('offers "Add a card" on Stripe\'s page, and no Start or Wallet button', async () => {
    await open();
    expect(byId("confirm-card")?.textContent).toContain("No card yet");
    expect(byId("add-card")?.textContent).toBe("Add a card");
    expect(byId("confirm-add-card-where")?.textContent).toBe(
      "You type it on Stripe's page and come back here. It is saved to your account.",
    );
    expect(byId("confirm-start")).toBeNull();
    expect(byId("confirm-change-card")).toBeNull();
    // No phone-app dead end, in words or links.
    expect(page.textContent).not.toMatch(/phone app/i);
    expect(actions()).toEqual(["Back", "Add a card"]);
  });

  it("opens Stripe's page, to come back to this very screen", async () => {
    await open();
    await press("add-card");
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(STRIPE));
    expect(sent).toEqual(["POST /api/v1/cards/checkout"]);
    expect(bodies).toEqual([
      {
        requestId: expect.any(String),
        returnTo: `/charge/${PLACE.id}?evse=${PLACE.evses[0].uid}`,
      },
    ]);
    for (const go of [router.push, router.replace, router.navigate])
      expect(go).not.toHaveBeenCalled();
  });

  it("says so when the page cannot be opened, and goes nowhere", async () => {
    checkout = () => json({ error: "Payments are not set up" }, 503);
    await open();
    await press("add-card");
    await vi.waitFor(() =>
      expect(byId("confirm-add-card-note")?.textContent).toBe(
        "Couldn't save the card. Try again.",
      ),
    );
    // Nor to anything but https.
    checkout = () => json({ mode: "live", url: "javascript:alert(1)" });
    await press("add-card");
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(assign).not.toHaveBeenCalled();
  });

  /** Presses "Add a card" with the server answering this address; where it went. */
  const addWith = async (url: string) => {
    checkout = () => json({ mode: "live", url });
    await open();
    await press("add-card");
    await vi.waitFor(() =>
      expect(sent).toEqual(["POST /api/v1/cards/checkout"]),
    );
  };

  it.each([
    "http://checkout.stripe.com/c/pay/cs_test_1",
    "https://example.com/c/pay/cs_test_1",
    "https://checkout.stripe.com.evil.test/c/pay/cs_test_1",
    "https://evil-checkout.stripe.com/c/pay/cs_test_1",
    "https://checkout.stripe.com:8443/c/pay/cs_test_1",
    "https://checkout.stripe.com@example.com/c/pay/cs_test_1",
    "https://user@checkout.stripe.com/c/pay/cs_test_1",
    "https://:secret@checkout.stripe.com/c/pay/cs_test_1",
    "https://user:secret@checkout.stripe.com/c/pay/cs_test_1",
  ])("never opens %j, and says so", async (url) => {
    await addWith(url);
    await vi.waitFor(() =>
      expect(byId("confirm-add-card-note")?.textContent).toBe(
        "Couldn't save the card. Try again.",
      ),
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it("opens the checked address even when the server's is oddly written", async () => {
    await addWith("https:checkout.stripe.com/c/pay/x");
    await vi.waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        "https://checkout.stripe.com/c/pay/x",
      ),
    );
  });

  describe("with the deployer's own Checkout domain", () => {
    beforeEach(() => {
      vi.stubEnv("EXPO_PUBLIC_CHECKOUT_DOMAIN", " Pay.Example.com ");
    });

    it.each([
      "https://pay.example.com/c/pay/cs_test_1",
      "https://checkout.stripe.com/c/pay/cs_test_1",
    ])("opens %j", async (url) => {
      await addWith(url);
      await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(url));
    });

    it.each([
      "http://pay.example.com/c/pay/cs_test_1",
      "https://other.example.com/c/pay/cs_test_1",
      "https://pay.example.com.evil.test/c/pay/cs_test_1",
      "https://evil-pay.example.com/c/pay/cs_test_1",
      "https://user@pay.example.com/c/pay/cs_test_1",
      "https://:secret@pay.example.com/c/pay/cs_test_1",
      "https://user:secret@pay.example.com/c/pay/cs_test_1",
    ])("never opens %j", async (url) => {
      await addWith(url);
      await vi.waitFor(() =>
        expect(byId("confirm-add-card-note")?.textContent).toBe(
          "Couldn't save the card. Try again.",
        ),
      );
      expect(assign).not.toHaveBeenCalled();
    });
  });

  it("in demo mode says the demo cards are used", async () => {
    checkout = () => json({ mode: "demo", url: null });
    await open();
    await press("add-card");
    await vi.waitFor(() =>
      expect(byId("confirm-add-card-note")?.textContent).toBe(
        "Demo: no card is saved. Use the demo cards.",
      ),
    );
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("back from Stripe's page", () => {
  it("with a card: says it was saved and offers the start", async () => {
    cards = () => json({ cards: [card] });
    await open({ card: "added", checkout: "cs_test_1" });
    await vi.waitFor(() =>
      expect(byId("confirm-start")?.textContent).toBe("Start charging"),
    );
    expect(byId("confirm-card-return")?.textContent).toBe(
      "Your card was saved.",
    );
    expect(byId("confirm-card")?.textContent).toContain("4242");
    expect(byId("add-card")).toBeNull();
    expect(byId("confirm-change-card")).not.toBeNull();
    // Asked once, though the screen rendered again and again.
    expect(asked).toEqual(["cs_test_1"]);
    // The query goes, so a reload does not ask again.
    expect(router.setParams).toHaveBeenCalledWith({
      card: undefined,
      checkout: undefined,
    });
    // Nothing started by itself.
    expect(sent).not.toContain("POST /api/v1/charges");
  });

  it("with a card the list read before it missed: shows the card anyway", async () => {
    // The first read of the cards answers after the return was checked, without it.
    await open({ card: "added", checkout: "cs_test_1" });
    await vi.waitFor(() =>
      expect(byId("confirm-start")?.textContent).toBe("Start charging"),
    );
    expect(byId("confirm-card")?.textContent).toContain("4242");
  });

  it("not finished at Stripe: says to look again, and still offers Add a card", async () => {
    confirmed = () =>
      json({ state: "open", card: null, defaultPaymentMethodId: null });
    await open({ card: "added", checkout: "cs_test_1" });
    await vi.waitFor(() =>
      expect(byId("confirm-card-return")?.textContent).toBe(
        "Stripe hasn't confirmed your card yet. Look again in a moment.",
      ),
    );
    expect(byId("add-card")).not.toBeNull();
    expect(byId("confirm-start")).toBeNull();
  });

  it("another driver's or an unknown card step: says it failed, nothing more", async () => {
    confirmed = () => json({ error: "No such card step." }, 404);
    await open({ card: "added", checkout: "cs_test_someone" });
    await vi.waitFor(() =>
      expect(byId("confirm-card-return")?.textContent).toBe(
        "Couldn't save the card. Try again.",
      ),
    );
    expect(byId("confirm-start")).toBeNull();
  });

  it("cancelled: says no card was added, and asks the server nothing", async () => {
    await open({ card: "cancelled" });
    await vi.waitFor(() =>
      expect(byId("confirm-card-return")?.textContent).toBe(
        "No card was added.",
      ),
    );
    expect(asked).toEqual([]);
    expect(router.setParams).toHaveBeenCalled();
  });
});
