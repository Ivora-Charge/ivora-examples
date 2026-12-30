import { expect, test, type Page } from "@playwright/test";

// Loading the main pages logs no 404 in the browser console. The headless
// shell never asks for a tab icon, so this runs the full Chromium build, which
// fetches /favicon.ico (or the declared icon) like a desktop browser does.
test.use({ channel: "chromium" });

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

/** Asks for every icon the page declares, plus /favicon.ico. */
async function requestIcons(page: Page, missing: string[]) {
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

  await page.goto("/");
  await expect(page.getByRole("link", { name: "Try the demo" })).toBeVisible();
  await requestIcons(page, missing);

  // The wizard, up to the one-time credentials and their QR code.
  await page.goto("/commission");
  await expect(page.getByLabel("Existing location")).toBeVisible();
  await requestIcons(page, missing);
  await page.getByLabel("Existing location").selectOption({ index: 1 });
  await page.getByRole("button", { name: "Use this location" }).click();
  const created = page.waitForResponse("**/api/chargers");
  await page.getByRole("button", { name: "Add charger" }).click();
  const { charger } = await (await created).json();
  await expect(page.getByTestId("password")).toBeVisible();
  await expect(page.getByRole("img", { name: /connection URL/ })).toBeVisible();
  await page.waitForLoadState("networkidle");

  // The sticker page the QR code points at.
  await expect(page.getByText("Charger connected and booted")).toBeVisible({
    timeout: 15_000,
  });
  const booted = await (
    await page.request.get(`/api/chargers/${charger.id}`)
  ).json();
  await page.goto(`/s/${booted.connectors[0].code}`);
  await expect(page.getByText(/connector\s+1/)).toBeVisible();
  await requestIcons(page, missing);

  expect(missing).toEqual([]);
});
