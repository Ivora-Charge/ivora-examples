import { expect, test, type Page } from "@playwright/test";

/**
 * Screenshots of the list card's "+" marker and the confirm screen's price, on demand
 * only: SCREENSHOT=1 SHOT=after npm run test:e2e -- fees-screenshots --project=mobile
 * (SHOT names the file suffix: before or after). Motorway Services North's sample
 * tariff has a minimum charge; Hospital Car Park's charges for parking by the hour.
 * Map tiles stay blocked, so they need no network.
 */
test.skip(!process.env.SCREENSHOT, "only with SCREENSHOT=1");

const TILES = /tiles\.openfreemap\.org/;
const shot = process.env.SHOT ?? "after";

async function open(page: Page, percent: number, signIn = false) {
  await page.route(TILES, (r) => r.abort());
  await page.setViewportSize({ width: 390, height: 664 });
  await page.goto("/");
  if (signIn) {
    await page.getByTestId("tab-account").click();
    await page.getByTestId("email-input").fill("driver@example.com");
    await page.getByTestId("send-code").click();
    await page.getByTestId("code-input").fill("000000");
    await page.getByTestId("verify-code").click();
    await expect(page.getByTestId("signed-in-email")).toBeVisible();
    await page.getByTestId("tab-index").click();
  }
  await page.addStyleTag({
    content: `html { font-size: ${percent}% !important; }`,
  });
  await page.evaluate(() => document.fonts.ready);
}

async function save(page: Page, name: string, percent: number) {
  await page.waitForTimeout(600);
  await page.screenshot({
    path: `docs/${name}-390-${percent}-${shot}.jpg`,
    type: "jpeg",
    quality: 82,
  });
}

const cards = [
  ["fees-minimum-card", "Motorway Services North", "Motorway"],
  ["fees-parking-card", "Hospital Car Park", "Hospital"],
] as const;

for (const percent of [100, 130]) {
  for (const [name, place, query] of cards)
    test(`screenshot: ${place}'s card at ${percent}%`, async ({ page }) => {
      test.skip((page.viewportSize()?.width ?? 0) >= 900, "phone only");
      await open(page, percent);
      await page
        .getByRole("searchbox", { name: "Search chargers" })
        .fill(query);
      const card = page.getByTestId(`place-${place}`);
      await expect(card).toBeVisible();
      await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await save(page, name, percent);
    });

  test(`screenshot: Hospital Car Park's confirm screen at ${percent}%`, async ({
    page,
  }) => {
    test.skip((page.viewportSize()?.width ?? 0) >= 900, "phone only");
    await open(page, percent, true);
    await page.getByTestId("place-Hospital Car Park").click();
    await page.getByTestId("charger-charge").first().scrollIntoViewIfNeeded();
    await page.getByTestId("charger-charge").first().click();
    const price = page.getByTestId("confirm-price");
    await expect(price).toBeVisible();
    await price.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await save(page, "fees-parking-confirm", percent);
  });
}
