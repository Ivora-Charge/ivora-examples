import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

/**
 * The web build adds a card on Stripe's hosted page (the server's own e2e follows
 * that page and the way back: server/e2e-one-domain/add-card.spec.ts). Here, the
 * offline demo: no page opens, the demo cards are used, and nothing says a card must
 * be saved in the phone app any more. Map tiles blocked.
 */
const TILES = /tiles\.openfreemap\.org/;
const PLACE = "Town Hall Garage";

/** `expo serve` has no rewrite for deep links: answer one with the app's page. */
async function deepLink(page: Page, path: string) {
  await page.route(TILES, (r) => r.abort());
  await page.route(`**${path}`, async (r) =>
    r.fulfill({ response: await page.request.get("/") }),
  );
  await page.goto(path);
}

async function signIn(page: Page) {
  await page.getByTestId("tab-account").click();
  await page.getByTestId("email-input").fill("driver@example.com");
  await page.getByTestId("send-code").click();
  await page.getByTestId("code-input").fill("000000");
  await page.getByTestId("verify-code").click();
  await expect(page.getByTestId("signed-in-email")).toBeVisible();
}

async function scan(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .exclude(".maplibregl-canvas")
    .analyze();
  return violations
    .filter((v) => v.impact !== "minor")
    .map(
      (v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`,
    );
}

test("signed out, no screen sends a driver to the phone app for a card", async ({
  page,
}) => {
  await page.route(TILES, (r) => r.abort());
  await page.goto("/");
  await page.getByTestId(`place-${PLACE}`).click();
  // The offline demo lets a driver charge without an account (e2e/guest.spec.ts).
  await expect(page.getByTestId("charge")).toHaveText("Charge here");
  await expect(page.getByText(/phone app/i)).toHaveCount(0);
  await page.goto("/");
  await page.getByTestId("tab-charging").click();
  await expect(page.getByTestId("charging-sign-in")).toBeVisible();
  await expect(page.getByText(/phone app/i)).toHaveCount(0);
});

test("a link to /start lets a guest enter a charger's ID", async ({ page }) => {
  await deepLink(page, "/start");
  await expect(page.getByTestId("charger-code")).toBeVisible();
  await expect(page.getByText(/phone app/i)).toHaveCount(0);
});

test("a link to a charger that does not exist says so, and sends nobody to the phone app", async ({
  page,
}) => {
  await deepLink(page, "/charge/any-charger");
  await expect(
    page.getByText("This charger is no longer listed."),
  ).toBeVisible();
  await expect(page.getByText(/phone app/i)).toHaveCount(0);
});

for (const scheme of ["light", "dark"] as const)
  test(`Wallet's "Add a card" in the demo uses the demo cards (${scheme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.route(TILES, (r) => r.abort());
    await page.goto("/");
    await signIn(page);
    await page.getByTestId("tab-wallet").click();
    const add = page.getByTestId("add-card");
    await expect(add).toHaveText("Add a card");
    await expect(page.getByText(/phone app/i)).toHaveCount(0);
    await add.click();
    await expect(page.getByTestId("wallet-message")).toHaveText(
      "Demo: no card is saved. Use the demo cards.",
    );
    // Still here: the demo opens no page.
    await expect(page).toHaveURL(/\/wallet$/);
    expect(await scan(page)).toEqual([]);
  });

test("a signed-in driver with a card goes straight to Start charging", async ({
  page,
}) => {
  await page.route(TILES, (r) => r.abort());
  await page.goto("/");
  await signIn(page);
  await page.getByTestId("tab-index").click();
  await page.getByTestId(`place-${PLACE}`).click();
  await expect(page.getByTestId("charge")).toHaveText("Charge here");
  await page.getByTestId("charge").click();
  await expect(page.getByTestId("confirm-start")).toHaveText("Start charging");
  await expect(page.getByTestId("add-card")).toHaveCount(0);
});
