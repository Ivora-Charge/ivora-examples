import { expect, test, type Page, type Route } from "@playwright/test";
import { DEMO } from "../playwright.one-domain.config";

/**
 * The one-domain server runs in demo mode, where every driver has the demo cards. To
 * show the app a live network whose driver has no card yet, the page's API answers
 * are rewritten here: "demo" becomes "live", and the card endpoints answer from
 * `state`. Stripe's hosted page is a stand-in page on its own origin, served by the
 * test: nothing leaves the machine.
 */
export type SavedCard = {
  id: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  isDefault: boolean;
};

export type LiveState = {
  cards: SavedCard[];
  /** The bodies the app sent to POST /api/v1/cards/checkout. */
  checkouts?: Record<string, unknown>[];
  /** The bodies the app sent to POST /api/v1/cards/checkout/confirm. */
  confirms?: Record<string, unknown>[];
};

/** Where the stand-in for Stripe's hosted page lives. */
export const CHECKOUT_PAGE = "https://checkout.stripe.com/c/pay/cs_test_e2e";
export const CHECKOUT_ID = "cs_test_e2e";
export const TEST_CARD: SavedCard = {
  id: "pm_e2e4242",
  brand: "visa",
  last4: "4242",
  expMonth: 12,
  expYear: 2034,
  isDefault: true,
};

const asLive = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(asLive)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v).map(([k, x]) => [
            k,
            k === "mode" && x === "demo"
              ? "live"
              : k === "demo" && x === true
                ? false
                : asLive(x),
          ]),
        )
      : v;

const answer = (route: Route, body: unknown, status = 200) =>
  route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });

export async function asLiveNetwork(page: Page, state: LiveState) {
  const hasCard = () => state.cards.some((c) => c.isDefault);
  await page.route(/tiles\.openfreemap\.org/, (r) => r.abort());
  await page.route(`${DEMO.url}/api/v1/**`, async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "OPTIONS") return route.fallback();
    if (path === "/api/v1/cards" && req.method() === "GET")
      return answer(route, { cards: state.cards, mode: "live" });
    if (path === "/api/v1/cards/checkout" && req.method() === "POST") {
      const body = req.postDataJSON() as { returnTo?: string };
      (state.checkouts ??= []).push(body);
      const back = `${DEMO.url}${body.returnTo ?? "/wallet"}`;
      const sep = back.includes("?") ? "&" : "?";
      // What the server gives Stripe as success_url and cancel_url (lib/payments).
      const url = new URL(CHECKOUT_PAGE);
      url.searchParams.set(
        "success",
        `${back}${sep}card=added&checkout=${CHECKOUT_ID}`,
      );
      url.searchParams.set("cancel", `${back}${sep}card=cancelled`);
      return answer(route, { mode: "live", url: url.toString() });
    }
    if (path === "/api/v1/cards/checkout/confirm" && req.method() === "POST") {
      (state.confirms ??= []).push(req.postDataJSON());
      return answer(route, {
        state: state.cards.length ? "saved" : "open",
        defaultPaymentMethodId:
          state.cards.find((c) => c.isDefault)?.id ?? null,
      });
    }
    const res = await route.fetch();
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      return route.fulfill({ response: res });
    }
    const live = asLive(json) as Record<string, unknown>;
    // The driver: a card only once the state has one.
    for (const d of [live, live.driver])
      if (d && typeof d === "object" && "hasCard" in d)
        (d as Record<string, unknown>).hasCard = hasCard();
    return route.fulfill({ response: res, json: live });
  });
  // Stripe's hosted page, drawn: a button that saves the test card and returns.
  await page.route(/^https:\/\/checkout\.stripe\.com\//, (route) => {
    const url = new URL(route.request().url());
    const success = url.searchParams.get("success") ?? "";
    const cancel = url.searchParams.get("cancel") ?? "";
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="en"><title>Stripe test page</title>
<main><h1>Stand-in for Stripe's hosted page (test mode)</h1>
<a id="save" href="${success}">Save card 4242</a>
<a id="back" href="${cancel}">Back</a></main></html>`,
    });
  });
}

/**
 * Signs in with the demo server's code, as a driver of this test's own: the server
 * allows a few codes per address an hour, and every test here signs in.
 */
export async function signInDriver(page: Page) {
  const info = test.info();
  const name = `${info.project.name}-${info.titlePath.join("-")}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(-40)
    .replace(/^-+|-+$/g, "");
  const email = `driver-${name}@example.com`;
  await page.goto("/account");
  await page.getByTestId("email-input").fill(email);
  await page.getByTestId("send-code").click();
  await page.getByTestId("code-input").fill("000000");
  await page.getByTestId("verify-code").click();
  await expect(page.getByTestId("signed-in-email")).toHaveText(email);
}
