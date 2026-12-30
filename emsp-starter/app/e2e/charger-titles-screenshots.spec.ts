import { expect, test, type Page } from "@playwright/test";

/**
 * Screenshots of the confirm and report screens for the charger-title wording, on
 * demand only: SCREENSHOT=1 SHOT=after npm run test:e2e -- charger-titles-screenshots
 * (SHOT names the file suffix: before or after). The offline demo labels every
 * charger: to show the numbered titles, build with `physical_reference` removed from
 * the Market Hall members in src/demo/locations.json, and do not commit that.
 */
test.skip(!process.env.SCREENSHOT, "only with SCREENSHOT=1");

const TILES = /tiles\.openfreemap\.org/;
const shot = process.env.SHOT ?? "after";

async function signedIn(page: Page, percent: number) {
  await page.route(TILES, (r) => r.abort());
  await page.setViewportSize({ width: 390, height: 664 });
  await page.goto("/");
  await page.getByTestId("tab-account").click();
  await page.getByTestId("email-input").fill("driver@example.com");
  await page.getByTestId("send-code").click();
  await page.getByTestId("code-input").fill("000000");
  await page.getByTestId("verify-code").click();
  await expect(page.getByTestId("signed-in-email")).toBeVisible();
  await page.getByTestId("tab-index").click();
  await page.addStyleTag({
    content: `html { font-size: ${percent}% !important; }`,
  });
}

// The demo has no place of several locations: the first charger of Market Hall is the
// place's first member (base 0), the second its later charger (the number 2).
for (const percent of [100, 130])
  for (const [which, at] of [
    ["first", 0],
    ["later", 1],
  ] as const)
    test(`screenshot: the confirm screen, ${which} charger at ${percent}%`, async ({
      page,
    }) => {
      test.skip((page.viewportSize()?.width ?? 0) >= 900, "phone only");
      await signedIn(page, percent);
      await page.getByTestId("place-Market Hall").click();
      await expect(page.getByTestId("charger")).toHaveCount(3);
      await page.getByTestId("charger-charge").nth(at).scrollIntoViewIfNeeded();
      await page.getByTestId("charger-charge").nth(at).click();
      await expect(page.getByTestId("confirm-charger")).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(600);
      await page.screenshot({
        path: `docs/confirm-title-${which}-390-${percent}-${shot}.jpg`,
        type: "jpeg",
        quality: 82,
      });
    });

test("screenshot: the report screen with an operator reference", async ({
  page,
}) => {
  test.skip((page.viewportSize()?.width ?? 0) >= 900, "phone only");
  await signedIn(page, 100);
  await page.getByTestId("place-Station Square").click();
  await page.getByTestId("detail-report").click();
  await expect(page.getByTestId("report-screen")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
  await page.screenshot({
    path: `docs/report-reference-390-100-${shot}.jpg`,
    type: "jpeg",
    quality: 82,
  });
});
