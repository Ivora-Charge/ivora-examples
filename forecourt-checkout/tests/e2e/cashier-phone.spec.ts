import { expect, test } from "@playwright/test";

// The cashier console on a phone, in demo mode: the chargers stack in one
// column, so tapping one must bring its panel into view and move focus to it.
// No credentials, and no request leaves the machine.

// Logins are rate-limited per client, and store.spec.ts and a11y.spec.ts use
// their own quotas. Sign in here as a separate client.
test.use({
  viewport: { width: 390, height: 844 },
  extraHTTPHeaders: { "x-forwarded-for": "192.0.2.12" },
});

test("tapping a charger opens its panel in view, with focus", async ({
  page,
}) => {
  const external: string[] = [];
  const posts: string[] = [];
  page.on("request", (r) => {
    if (!r.url().startsWith("http://localhost:3110")) external.push(r.url());
    else if (r.method() !== "GET") posts.push(new URL(r.url()).pathname);
  });

  await page.goto("/cashier/login");
  await page.getByLabel("Cashier password").fill("demo");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("list", { name: "Chargers" })).toBeVisible();
  posts.length = 0;

  // A tile near the top: most chargers sit between it and the panel.
  await page
    .getByRole("listitem", { name: "Charger 3: Plugged in" })
    .getByRole("button")
    .tap();
  const panel = page.getByRole("region", { name: "Charger 3" });
  await expect(panel).toBeInViewport({ ratio: 0.5 });
  await expect(panel).toBeFocused();
  await expect(
    panel.getByRole("button", { name: "Authorise: pay after charging" }),
  ).toBeVisible();

  // The keyboard carries on inside the panel.
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("button", { name: "Close" })).toBeFocused();

  // Back up to another charger: its panel comes into view in turn.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page
    .getByRole("listitem", { name: "Charger 1-1: Available" })
    .getByRole("button")
    .tap();
  const first = page.getByRole("region", { name: "Charger 1-1" });
  await expect(first).toBeInViewport({ ratio: 0.5 });
  await expect(first).toBeFocused();

  // Opening a panel only reads state: no sale, payment or charger call.
  expect(posts).toEqual([]);
  expect(external).toEqual([]);
});

// At 601-700 px the grid shows about three chargers per row, not one, but the
// panel still opens below the whole grid and out of sight. The console's
// 700 px cutoff focuses the panel and scrolls it into view here too; with the
// old 600 px cutoff this test fails.
test.describe("a small tablet, 680 px wide", () => {
  test.use({ viewport: { width: 680, height: 844 } });

  test("tapping a charger still brings its panel into view", async ({
    page,
  }) => {
    await page.goto("/cashier/login");
    await page.getByLabel("Cashier password").fill("demo");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("list", { name: "Chargers" })).toBeVisible();
    await page
      .getByRole("listitem", { name: "Charger 3: Plugged in" })
      .getByRole("button")
      .tap();
    const panel = page.getByRole("region", { name: "Charger 3" });
    await expect(panel).toBeInViewport({ ratio: 0.5 });
    await expect(panel).toBeFocused();
  });
});
