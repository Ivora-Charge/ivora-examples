import { expect, test, type Page } from "@playwright/test";

/**
 * Screenshots of charging without an account, on demand only:
 *
 *   npm run build && SCREENSHOT=1 npm run test:e2e -- guest-screenshots --project=desktop --workers=1
 *
 * The main path (confirm and pay, the card page, charging, keep this link, the receipt,
 * the Charging tab) at 390 x 664 (100% and 130% text) and on a desktop, light and dark;
 * the other states (declined, cancelled) in light. The app runs its offline demo; map
 * tiles stay blocked, so no network is needed. Files go to docs/guest-*.jpg.
 */
test.skip(!process.env.SCREENSHOT, "only with SCREENSHOT=1");

const TILES = /tiles\.openfreemap\.org/;
const SIZES = [
  { name: "390-100", width: 390, height: 664, percent: 100 },
  { name: "390-130", width: 390, height: 664, percent: 130 },
  { name: "desktop", width: 1280, height: 800, percent: 100 },
];
const SCHEMES = ["light", "dark"] as const;

async function open(
  page: Page,
  size: (typeof SIZES)[number],
  scheme: "light" | "dark",
) {
  await page.emulateMedia({ colorScheme: scheme });
  await page.route(TILES, (r) => r.abort());
  await page.setViewportSize({ width: size.width, height: size.height });
  await page.goto("/");
  await page.addStyleTag({
    content: `html { font-size: ${size.percent}% !important; }`,
  });
}

async function save(
  page: Page,
  state: string,
  size: string,
  scheme: string,
  focus?: string,
) {
  if (focus)
    await page
      .getByTestId(focus)
      .first()
      .evaluate((el) => el.scrollIntoView({ block: "start" }));
  else await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
  await page.screenshot({
    path: `docs/guest-${state}-${size}-${scheme}.jpg`,
    type: "jpeg",
    quality: 72,
  });
}

async function toConfirm(page: Page) {
  await page.getByTestId("tab-charging").click();
  await page.getByTestId("charging-start").click();
  await page.getByTestId("charger-code").fill("zz-mck-e11");
  await page.getByTestId("charger-find").click();
  await expect(page.getByTestId("guest-continue")).toBeVisible();
}

for (const size of SIZES)
  for (const scheme of SCHEMES)
    test(`main path at ${size.name}, ${scheme}`, async ({ page }) => {
      test.skip(test.info().project.name !== "desktop", "sized here");
      await open(page, size, scheme);
      await save(page, "tab-empty", size.name, scheme);

      await toConfirm(page);
      await save(page, "confirm", size.name, scheme, "guest-terms");
      await save(page, "confirm-action", size.name, scheme, "guest-continue");

      await page.getByTestId("guest-continue").click();
      await expect(page.getByTestId("guest-demo-card")).toBeVisible();
      await save(page, "card-page", size.name, scheme);

      await page.getByTestId("demo-approve").click();
      await expect(page.getByTestId("live-stop")).toBeVisible({
        timeout: 15_000,
      });
      await page.waitForTimeout(2500);
      await save(page, "charging", size.name, scheme);
      await save(page, "keep-link", size.name, scheme, "keep-link");

      await page.getByTestId("live-stop").click();
      await expect(page.getByTestId("receipt-charged")).toBeVisible({
        timeout: 15_000,
      });
      await save(page, "receipt", size.name, scheme, "receipt-charged");

      await page.getByTestId("live-done").click();
      await expect(page.getByTestId("guest-row").first()).toBeVisible();
      await save(page, "tab-list", size.name, scheme);
    });

for (const size of SIZES)
  test(`other states at ${size.name}`, async ({ page }) => {
    test.skip(test.info().project.name !== "desktop", "sized here");
    await open(page, size, "light");
    await toConfirm(page);
    await page.getByTestId("guest-continue").click();
    await expect(page.getByTestId("guest-demo-card")).toBeVisible();
    await page.getByTestId("demo-decline").click();
    await expect(page.getByTestId("guest-declines")).toBeVisible();
    await save(page, "declined-once", size.name, "light", "guest-declines");
    await page.getByTestId("demo-decline").click();
    await page.getByTestId("demo-decline").click();
    await expect(page.getByTestId("guest-ended")).toBeVisible();
    await save(page, "declined", size.name, "light");

    await page.getByTestId("guest-try-again").click();
    await expect(page.getByTestId("guest-continue")).toBeVisible();
    await page.getByTestId("guest-continue").click();
    await expect(page.getByTestId("guest-demo-card")).toBeVisible();
    await page.getByTestId("guest-cancel").click();
    await expect(page.getByTestId("guest-ended")).toBeVisible();
    await save(page, "cancelled", size.name, "light");
  });
