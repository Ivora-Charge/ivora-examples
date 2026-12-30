import { expect, test } from "@playwright/test";
import { DEMO } from "../playwright.one-domain.config";
import {
  asLiveNetwork,
  CHECKOUT_ID,
  signInDriver,
  TEST_CARD,
  type LiveState,
} from "./live-network";

/**
 * "Add a card" in the web app, for a signed-in driver with no card: to Stripe's hosted
 * page (setup mode) and back. The page and the live card answers are stand-ins
 * (live-network.ts); the app, its build and this server are the real ones. The
 * server's side of the card step, Stripe's answers and who may see which step, is
 * covered by tests/card-checkout.test.ts.
 */
const PLACE = "Town Hall Garage";

test("from Wallet: Stripe's page, then back with the card saved", async ({
  page,
}) => {
  const state: LiveState = { cards: [] };
  await asLiveNetwork(page, state);
  await signInDriver(page);
  await page.getByTestId("tab-wallet").click();
  await expect(page.getByTestId("wallet-cards")).toContainText(
    "No card saved yet. Add one to charge.",
  );
  await page.getByTestId("add-card").click();
  await expect(page).toHaveURL(/^https:\/\/checkout\.stripe\.com\//);
  expect(state.checkouts).toEqual([
    { requestId: expect.any(String), returnTo: "/wallet" },
  ]);

  // The driver types the test card on Stripe's page; Stripe saves it and returns.
  state.cards = [TEST_CARD];
  await page.locator("#save").click();
  await expect(page.getByTestId("wallet-message")).toHaveText(
    "Your card was saved.",
  );
  await expect(page.getByTestId("card-4242")).toBeVisible();
  expect(state.confirms).toEqual([{ checkoutId: CHECKOUT_ID }]);
  // The return's query is gone: a reload asks nothing again.
  await expect(page).toHaveURL(`${DEMO.url}/wallet`);
  await page.reload();
  await expect(page.getByTestId("card-4242")).toBeVisible();
  expect(state.confirms).toHaveLength(1);
});

test("from the confirm screen: back to the same charger, ready to start", async ({
  page,
}) => {
  const state: LiveState = { cards: [] };
  await asLiveNetwork(page, state);
  await signInDriver(page);
  await page.getByTestId("tab-index").click();
  await page.getByTestId(`place-${PLACE}`).click();
  await page.getByTestId("charge").click();
  await expect(page.getByTestId("confirm-card")).toContainText("No card yet");
  await expect(page.getByTestId("confirm-start")).toHaveCount(0);
  await expect(page.getByText(/phone app/i)).toHaveCount(0);
  const confirm = new URL(page.url());
  await page.getByTestId("add-card").click();
  await expect(page).toHaveURL(/^https:\/\/checkout\.stripe\.com\//);
  expect(state.checkouts![0].returnTo).toBe(
    `${confirm.pathname}${confirm.search}`,
  );

  state.cards = [TEST_CARD];
  await page.locator("#save").click();
  await expect(page.getByTestId("confirm-card-return")).toHaveText(
    "Your card was saved.",
  );
  await expect(page.getByTestId("confirm-card")).toContainText("4242");
  await expect(page.getByTestId("confirm-start")).toHaveText("Start charging");
  await expect(page.getByTestId("confirm-place")).toHaveText(PLACE);
  // The same screen as before, without the return's query.
  await expect(page).toHaveURL(
    `${DEMO.url}${confirm.pathname}${confirm.search}`,
  );
});

test("leaving Stripe's page without a card says so", async ({ page }) => {
  const state: LiveState = { cards: [] };
  await asLiveNetwork(page, state);
  await signInDriver(page);
  await page.getByTestId("tab-wallet").click();
  await page.getByTestId("add-card").click();
  await page.locator("#back").click();
  await expect(page.getByTestId("wallet-message")).toHaveText(
    "No card was added.",
  );
  await expect(page.getByTestId("add-card")).toBeVisible();
  expect(state.confirms ?? []).toEqual([]);
});

test("in demo mode the server opens no page: the demo cards are used", async ({
  page,
}) => {
  await page.route(/tiles\.openfreemap\.org/, (r) => r.abort());
  const asked: string[] = [];
  page.on("request", (r) => asked.push(r.url()));
  await signInDriver(page);
  await page.getByTestId("tab-wallet").click();
  await page.getByTestId("add-card").click();
  await expect(page.getByTestId("wallet-message")).toHaveText(
    "Demo: no card is saved. Use the demo cards.",
  );
  await expect(page).toHaveURL(`${DEMO.url}/wallet`);
  expect(asked).toContain(`${DEMO.url}/api/v1/cards/checkout`);
  expect(asked.filter((u) => !u.startsWith(DEMO.url))).toEqual([]);
});
