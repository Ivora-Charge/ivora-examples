import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

/**
 * A place in the offline demo: one card with its free count, one pin with the
 * number of its chargers, and the charger sub-list on its page. Market Hall has three
 * chargers (two free) under one location, so its card, pin and rows show it.
 */
const TILES = /tiles\.openfreemap\.org/;

async function open(page: Page) {
  await page.route(TILES, (r) => r.abort());
  await page.goto("/");
  await expect(page.getByTestId("demo-banner")).toBeVisible();
}

test("a place's card counts its free chargers", async ({ page }) => {
  await open(page);
  const card = page.getByTestId("place-Market Hall");
  await expect(card).toContainText("2 of 3 free");
  await expect(card.getByTestId("place-where")).toContainText("Market Street");
});

test("a place has one pin, with the number of its chargers", async ({
  page,
}) => {
  await open(page);
  await page.getByRole("searchbox", { name: "Search chargers" }).fill("Market");
  await expect(page.getByTestId("result-count")).toHaveText(/^1 place\b/);
  const pin = page.getByTestId("marker-Market Hall");
  await expect(pin).toBeVisible();
  await expect(pin.getByTestId("marker-count")).toHaveText("3");
  await expect(pin).toHaveAccessibleName(/^Market Hall: 22 kW, 3 chargers, /);
  // A place with one charger has no badge.
  await page
    .getByRole("searchbox", { name: "Search chargers" })
    .fill("Riverside");
  await expect(page.getByTestId("result-count")).toHaveText(/^1 place\b/);
  await expect(
    page.getByTestId("marker-Riverside Park").getByTestId("marker-count"),
  ).toHaveCount(0);
});

test("a place's page lists each charger with its own price and a way to charge", async ({
  page,
}) => {
  await open(page);
  await page.getByTestId("place-Market Hall").click();
  await expect(page.getByTestId("detail-name")).toHaveText("Market Hall");
  const rows = page.getByTestId("charger");
  await expect(rows).toHaveCount(3);
  for (const [i, reference, id] of [
    [0, "Reference B1", "ZZ*MCK*E21"],
    [1, "Reference B2", "ZZ*MCK*E22"],
    [2, "Reference B3", "ZZ*MCK*E23"],
  ] as const) {
    await expect(rows.nth(i)).toContainText(reference);
    await expect(rows.nth(i)).toContainText(id);
    await expect(rows.nth(i).getByTestId("charger-price")).toBeVisible();
  }
  // Labelled by the operator: no scan-or-type prompt, and the end of the ID is bold.
  await expect(page.getByTestId("charger-hint")).toHaveCount(0);
  await expect(rows.first().getByTestId("evse-id-end")).toHaveText("1");
  // The out-of-order charger cannot be started.
  await expect(rows.nth(2)).toContainText("Out of order");
  await expect(rows.nth(2).getByTestId("charger-charge")).toHaveCount(0);
  await expect(rows.first().getByTestId("charger-charge")).toBeVisible();
  const violations = (
    await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze()
  ).violations;
  expect(violations.map((v) => v.id)).toEqual([]);
});

test("a charger's own 'Charge here' goes to the confirm screen with that charger", async ({
  page,
}) => {
  await open(page);
  await page.getByTestId("tab-account").click();
  await page.getByTestId("email-input").fill("driver@example.com");
  await page.getByTestId("send-code").click();
  await page.getByTestId("code-input").fill("000000");
  await page.getByTestId("verify-code").click();
  await page.getByTestId("tab-index").click();
  await page.getByTestId("place-Market Hall").click();
  await page.getByTestId("charger-charge").nth(1).click();
  await expect(page.getByTestId("confirm-place")).toHaveText("Market Hall");
  await expect(
    page.getByRole("radio", { checked: true }).first(),
  ).toContainText("ZZ*MCK*E22");
  await expect(page.getByTestId("confirm-charger")).toContainText(
    "Reference B2",
  );
});
