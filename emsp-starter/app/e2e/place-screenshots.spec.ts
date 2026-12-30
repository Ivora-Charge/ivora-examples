import { expect, test, type Page } from "@playwright/test";

/**
 * The README's place screenshots, on demand only:
 * SCREENSHOT=1 npm run test:e2e -- place-screenshots. Map tiles stay blocked, so they
 * need no network.
 */
test.skip(!process.env.SCREENSHOT, "only with SCREENSHOT=1");

const TILES = /tiles\.openfreemap\.org/;

async function open(page: Page, percent = 100) {
  await page.route(TILES, (r) => r.abort());
  await page.goto("/");
  await expect(page.getByTestId("place-Market Hall")).toBeVisible();
  await page.addStyleTag({
    content: `html { font-size: ${percent}% !important; }`,
  });
  await page.evaluate(() => document.fonts.ready);
}

const phone = (page: Page) => (page.viewportSize()?.width ?? 0) < 900;

for (const percent of [100, 130])
  test(`screenshot: a place's pin and card at ${percent}%`, async ({
    page,
  }, info) => {
    test.skip(!phone(page) && percent !== 100, "desktop once");
    if (phone(page)) await page.setViewportSize({ width: 390, height: 664 });
    await open(page, percent);
    await page
      .getByRole("searchbox", { name: "Search chargers" })
      .fill("Market");
    await expect(page.getByTestId("marker-Market Hall")).toBeVisible();
    await page.waitForTimeout(800);
    await page.screenshot({
      path: `docs/place-pin-${phone(page) ? `390-${percent}` : "desktop"}.jpg`,
      type: "jpeg",
      quality: 82,
    });
    void info;
  });

for (const percent of [100, 130])
  test(`screenshot: a place's charger sub-list at ${percent}%`, async ({
    page,
  }) => {
    test.skip(!phone(page) && percent !== 100, "desktop once");
    if (phone(page)) await page.setViewportSize({ width: 390, height: 664 });
    await open(page, percent);
    await page.getByTestId("place-Market Hall").click();
    await expect(page.getByTestId("charger")).toHaveCount(3);
    await page
      .getByRole("heading", { name: "Chargers" })
      .evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(800);
    await page.screenshot({
      path: `docs/place-chargers-${phone(page) ? `390-${percent}` : "desktop"}.jpg`,
      type: "jpeg",
      quality: 82,
    });
  });
