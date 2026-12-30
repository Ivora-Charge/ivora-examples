import { expect, test, type Page } from "@playwright/test";

// Demo mode: signed in as the labelled demo owner. The switches live in the visitor's
// cookie, so each test starts from the deployment's defaults (this server has the Cards
// module on through MODULE_FLEET's old name, FLEET_MODULE) and nothing is saved anywhere.

async function openModules(page: Page, isMobile: boolean) {
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Main" });
  if (isMobile) await nav.getByRole("button", { name: "Menu" }).click();
  await nav.getByRole("link", { name: /^Settings/ }).click();
  // The card on the Settings page (the section list above it has a link too).
  await page.locator("main a.button", { hasText: "Modules" }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Modules" }),
  ).toBeVisible();
}

const card = (page: Page, name: string) =>
  page.getByRole("region", { name: new RegExp(`^${name}`) });

test("demo owner: turn a module on, off and back to the deployment default", async ({
  page,
  isMobile,
}) => {
  await openModules(page, isMobile);
  await expect(
    page.getByText("Turning a module off changes nothing in Ivora"),
  ).toBeVisible();
  // Eight modules, every one with its scopes and what stays active.
  await expect(page.getByText("API key scopes")).toHaveCount(8);
  await expect(page.getByText("Stays active when off")).toHaveCount(8);

  const roaming = card(page, "Roaming");
  await expect(roaming).toContainText("Off");
  await expect(roaming).toContainText("Built-in default");
  await roaming.getByRole("button", { name: "Turn on Roaming" }).click();
  await expect(roaming).toContainText("Module turned on.");
  await expect(roaming.getByText("On", { exact: true })).toBeVisible();
  await expect(roaming).toContainText("Set by an owner");

  await roaming.getByRole("button", { name: "Turn off Roaming" }).click();
  await expect(roaming).toContainText("Module turned off");
  await expect(roaming.getByText("Off", { exact: true })).toBeVisible();

  await roaming
    .getByRole("button", { name: "Use the deployment default for Roaming" })
    .click();
  await expect(roaming).toContainText("Back to the deployment default.");
  await expect(roaming).toContainText("Built-in default");
  await expect(
    roaming.getByRole("button", { name: /Use the deployment default/ }),
  ).toHaveCount(0);
});

test("demo owner: Host payouts waits for Site hosts, and Cards follows its switch", async ({
  page,
  isMobile,
}) => {
  await openModules(page, isMobile);
  const payouts = card(page, "Host payouts");
  await payouts.getByRole("button", { name: "Turn on Host payouts" }).click();
  await expect(payouts).toContainText("Off because Site hosts is off");
  // Site hosts states its limits, and is not turned on until they are confirmed.
  const hosts = card(page, "Site hosts");
  await expect(hosts).toContainText("Limits");
  await hosts.getByRole("button", { name: "Turn on Site hosts" }).click();
  await expect(hosts).toContainText("Read the limits of Site hosts");
  await hosts
    .getByRole("checkbox", { name: /I have read the limits of Site hosts/ })
    .check();
  await hosts.getByRole("button", { name: "Turn on Site hosts" }).click();
  await expect(hosts).toContainText("Module turned on.");
  await expect(payouts.getByText("On", { exact: true })).toBeVisible();
  await expect(payouts).not.toContainText("Off because");

  // Cards starts on (the deployment default) and leaves the menu when turned off.
  const nav = page.getByRole("navigation", { name: "Main" });
  const cards = card(page, "Fleet and RFID cards");
  await expect(cards).toContainText("Deployment default");
  await cards.getByRole("button", { name: /^Turn off/ }).click();
  await expect(cards).toContainText("Module turned off");
  if (isMobile) await nav.getByRole("button", { name: "Menu" }).click();
  await expect(nav.getByRole("link", { name: /^Cards/ })).toHaveCount(0);
  expect((await page.goto("/cards"))?.status()).toBe(404);

  // Reset puts every switch back to the deployment defaults.
  await page.goto("/settings/modules");
  await page.getByRole("button", { name: "Reset the demo modules" }).click();
  await expect(
    card(page, "Fleet and RFID cards").getByText("On", { exact: true }),
  ).toBeVisible();
  await expect(card(page, "Site hosts")).toContainText("Built-in default");
  expect((await page.goto("/cards"))?.status()).toBe(200);
});

test("demo: a host user does not see the Modules page", async ({ page }) => {
  await page.goto("/hosts");
  const item = page
    .getByRole("list", { name: "Hosts" })
    .getByRole("listitem")
    .first();
  await item.locator("summary").click();
  await item
    .getByRole("button", { name: /^View as / })
    .first()
    .click();
  await expect(page.getByText("viewing the app as a user of")).toBeVisible();
  expect((await page.goto("/settings/modules"))?.status()).toBe(404);
});
