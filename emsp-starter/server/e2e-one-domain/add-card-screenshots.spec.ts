import { expect, test, type Page } from "@playwright/test";
import {
  asLiveNetwork,
  signInDriver,
  TEST_CARD,
  type LiveState,
} from "./live-network";

/**
 * Screenshots of where a signed-in web driver without a card is sent to add one: the
 * Wallet, the Account tab and the confirm screen. On demand only:
 *
 *   SCREENSHOT=1 SHOT=after npm run test:e2e:one-domain -- add-card-screenshots
 *
 * (SHOT names the file suffix: before or after.) The server is in demo mode; the page
 * is shown a live network whose driver has no card yet (live-network.ts).
 */
test.skip(!process.env.SCREENSHOT, "only with SCREENSHOT=1");

const shot = process.env.SHOT ?? "after";
const SIZES = [
  { name: "390-100", width: 390, height: 664, percent: 100 },
  { name: "390-130", width: 390, height: 664, percent: 130 },
  { name: "desktop", width: 1280, height: 800, percent: 100 },
];

async function save(page: Page, name: string, size: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
  await page.screenshot({
    path: `../app/docs/add-card-${name}-${size}-${shot}.jpg`,
    type: "jpeg",
    quality: 82,
  });
}

for (const size of SIZES)
  test(`screenshots at ${size.name}`, async ({ page }) => {
    test.skip(test.info().project.name !== "desktop", "sized here");
    await page.setViewportSize({ width: size.width, height: size.height });
    const state: LiveState = { cards: [] };
    await asLiveNetwork(page, state);
    await signInDriver(page);
    const bigger = () =>
      page.addStyleTag({
        content: `html { font-size: ${size.percent}% !important; }`,
      });

    await bigger();
    await save(page, "account", size.name);

    await page.getByTestId("tab-wallet").click();
    await expect(page.getByTestId("wallet-cards")).toBeVisible();
    await save(page, "wallet", size.name);

    await page.getByTestId("tab-index").click();
    await page.getByTestId("place-Town Hall Garage").click();
    await page.getByTestId("charge").click();
    await expect(page.getByTestId("confirm-card")).toBeVisible();
    await bigger();
    const end = page.getByTestId("confirm-card");
    await end.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await save(page, "confirm", size.name);

    // After this change only: back from Stripe's page with the card saved.
    if (shot !== "after") return;
    await page.getByTestId("confirm-screen").getByTestId("add-card").click();
    state.cards = [TEST_CARD];
    await page.locator("#save").click();
    await expect(page.getByTestId("confirm-start")).toBeVisible();
    await bigger();
    await page
      .getByTestId("confirm-card-return")
      .evaluate((el) => el.scrollIntoView({ block: "start" }));
    await save(page, "confirm-saved", size.name);
  });
