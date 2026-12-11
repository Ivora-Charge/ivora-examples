import { expect, test, type Page } from "@playwright/test";

// Loading the main pages logs no 404 in the browser console. The headless
// shell never asks for a tab icon, so this runs the full Chromium build, which
// fetches /favicon.ico (or the declared icon) like a desktop browser does.
test.use({
  channel: "chromium",
  // A separate login quota from store.spec.ts and a11y.spec.ts.
  extraHTTPHeaders: { "x-forwarded-for": "192.0.2.12" },
});

/** Records every 404, whether Playwright sees the response or only the console does. */
function record404s(page: Page) {
  const missing: string[] = [];
  page.on("response", (r) => {
    if (r.status() === 404) missing.push(`404 ${r.url()}`);
  });
  page.on("console", (m) => {
    if (m.type() === "error" && /status of 404/.test(m.text()))
      missing.push(`console: ${m.location().url || m.text()}`);
  });
  return missing;
}

/** Opens the page and asks for every icon it declares, plus /favicon.ico. */
async function load(page: Page, path: string, missing: string[]) {
  await page.goto(path);
  await page.waitForLoadState("networkidle");
  const icons = await page
    .locator('link[rel~="icon"], link[rel="apple-touch-icon"]')
    .evaluateAll((links) => links.map((l) => l.getAttribute("href") ?? ""));
  for (const href of [...icons, "/favicon.ico"]) {
    const res = await page.request.get(href);
    if (res.status() !== 200) missing.push(`${res.status()} ${res.url()}`);
  }
}

test("main pages load with no 404", async ({ page }) => {
  const missing = record404s(page);
  for (const path of [
    "/",
    "/c/DEMO-1/1",
    "/c/DEMO-1/1/counter",
    "/operator/login",
    "/cashier/login",
  ])
    await load(page, path, missing);

  await page.goto("/operator/login");
  await page.getByLabel("Password").fill("demo");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: /today/ })).toBeVisible();
  for (const path of ["/operator", "/operator/prices", "/operator/faults"])
    await load(page, path, missing);

  await page.goto("/cashier/login");
  await page.getByLabel("Cashier password").fill("demo");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("list", { name: "Chargers" })).toBeVisible();
  await load(page, "/cashier", missing);

  expect(missing).toEqual([]);
});
