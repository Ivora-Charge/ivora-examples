import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

/**
 * Charging without an account from the app's web build, in its offline demo (the mock
 * CPO's sample chargers and the labelled demo card step, nothing sent anywhere): the
 * charger's page offers "Charge here", the guest confirm screen has "Sign in instead"
 * under it, the demo card page approves, declines or is cancelled, and the charge goes
 * on to its live figures, "Keep this link", the stop and the receipt. Map tiles are
 * blocked, as in home.spec.ts.
 */
const TILES = /tiles\.openfreemap\.org/;

async function offline(page: Page) {
  const external: string[] = [];
  page.on("request", (r) => {
    const url = r.url();
    if (
      !url.startsWith("http://localhost:") &&
      !TILES.test(url) &&
      !url.startsWith("blob:") &&
      !url.startsWith("data:")
    )
      external.push(url);
  });
  await page.route(TILES, (r) => r.abort());
  // `expo serve` has no rewrite for deep links: start at the root.
  await page.goto("/");
  return external;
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

async function confirmAt(page: Page, code: string) {
  await page.getByTestId("tab-charging").click();
  await page.getByTestId("charging-start").click();
  await page.getByTestId("charger-code").fill(code);
  await page.getByTestId("charger-find").click();
  await expect(page.getByTestId("confirm-screen")).toBeVisible();
}

async function toCardPage(page: Page, code = "zz-mck-e11") {
  await confirmAt(page, code);
  await page.getByTestId("guest-continue").click();
  await expect(page.getByTestId("guest-demo-card")).toBeVisible();
}

test("the charger's page offers Charge here without an account", async ({
  page,
}) => {
  await offline(page);
  await page.getByTestId("place-Station Square").click();
  await expect(page.getByTestId("charge")).toContainText("Charge here");
  await page.getByTestId("charge").click();
  await expect(page.getByTestId("guest-continue")).toBeVisible();
  await expect(page.getByTestId("guest-sign-in")).toHaveText(/Sign in instead/);
});

test("the confirm screen says what is held and what is paid, before the card", async ({
  page,
}) => {
  await offline(page);
  await confirmAt(page, "zz-mck-e11");
  await expect(page.getByTestId("confirm-place")).toHaveText("Station Square");
  // Every decimal of the price, the hold with its currency, the ceiling, the stop and
  // that the card is not saved: all on screen before "Continue to card".
  await expect(page.getByTestId("confirm-price")).toContainText("€0.7139");
  await expect(page.getByTestId("guest-price-time")).toContainText(
    "The operator's price as listed at",
  );
  await expect(page.getByTestId("guest-hold")).toContainText(
    "€25.00 held on your card now, in Euro (EUR)",
  );
  await expect(page.getByTestId("guest-ceiling")).toContainText(
    "never more than €25.00. The rest is released.",
  );
  await expect(page.getByTestId("guest-stop")).toContainText(
    "We ask the charger to stop as the cost nears €25.00",
  );
  await expect(page.getByTestId("guest-not-saved")).toHaveText(
    "Your card is not saved.",
  );
  await expect(page.getByTestId("guest-under-button")).toContainText(
    "Nothing is held until your bank approves. The card page stays open for 10 minutes.",
  );
  // "Sign in instead" is below the button.
  const button = await page.getByTestId("guest-continue").boundingBox();
  const signIn = await page.getByTestId("guest-sign-in").boundingBox();
  expect(signIn!.y).toBeGreaterThan(button!.y);
  expect(await scan(page)).toEqual([]);
});

test("a bad email is caught before any card page opens", async ({ page }) => {
  await offline(page);
  await confirmAt(page, "zz-mck-e11");
  await page.getByTestId("guest-email").fill("not an email");
  await page.getByTestId("guest-continue").click();
  await expect(page.getByTestId("guest-demo-card")).toHaveCount(0);
  await expect(page.getByText("Check the email address.")).toBeVisible();
});

test("card step, charge, keep this link, stop and receipt, sending nothing", async ({
  page,
}) => {
  const external = await offline(page);
  await toCardPage(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Card page open",
  );
  await expect(page.getByTestId("guest-hold-line")).toContainText("€25.00");
  await expect(page.getByTestId("guest-time-left")).toContainText("left");
  expect(await scan(page)).toEqual([]);

  // A bank check changes nothing; Approve holds the card and the charge starts.
  await page.getByTestId("demo-bank").click();
  await expect(page.getByTestId("guest-note")).toContainText("bank");
  await page.getByTestId("demo-approve").click();
  await expect(page.getByTestId("live-stop")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Charging");
  await expect(page.getByTestId("guest-hold-note")).toContainText("€25.00");

  // Keep this link: a QR code, the address, copy and email.
  const keep = page.getByTestId("keep-link");
  await expect(keep).toBeVisible();
  await expect(page.getByTestId("keep-qr")).toBeVisible();
  await expect(page.getByTestId("keep-url")).toContainText("/c/");
  await page.getByTestId("keep-email").fill("driver@example.com");
  await page.getByTestId("keep-email-send").click();
  await expect(page.getByTestId("keep-note")).toContainText("Demo");
  expect(await scan(page)).toEqual([]);

  await expect
    .poll(async () => (await page.getByTestId("live-kwh").textContent()) ?? "")
    .not.toBe("0 kWh");
  await page.getByTestId("live-stop").click();
  await expect(page.getByTestId("receipt-charged")).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Charging finished",
  );
  await expect(page.getByTestId("receipt-email")).toBeVisible();
  await page.getByTestId("receipt-email").click();
  await expect(page.getByTestId("receipt-email-result")).toContainText("Demo");
  expect(await scan(page)).toEqual([]);

  // The Charging tab lists it, on this device.
  await page.getByTestId("live-done").click();
  await page.getByTestId("tab-charging").click();
  await expect(page.getByTestId("guest-row").first()).toContainText(
    "Station Square",
  );
  expect(external).toEqual([]);
});

test("three declines close the card page; nothing is held", async ({
  page,
}) => {
  await offline(page);
  await toCardPage(page);
  await page.getByTestId("demo-decline").click();
  await expect(page.getByTestId("guest-declines")).toContainText("1 of 3");
  await page.getByTestId("demo-decline").click();
  await page.getByTestId("demo-decline").click();
  await expect(page.getByTestId("guest-ended")).toContainText(
    "Your card was declined three times",
  );
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Charge not started",
  );
  await expect(page.getByTestId("guest-try-again")).toBeVisible();
  expect(await scan(page)).toEqual([]);
});

test("cancelling the card page never starts a charge", async ({ page }) => {
  await offline(page);
  await toCardPage(page);
  await page.getByTestId("guest-cancel").click();
  await expect(page.getByTestId("guest-ended")).toContainText(
    "Nothing was held or charged",
  );
  await expect(page.getByTestId("live-stop")).toHaveCount(0);
  expect(await scan(page)).toEqual([]);
});

test("a guest has one open charge: starting another shows it", async ({
  page,
}) => {
  await offline(page);
  await toCardPage(page);
  await page.getByTestId("demo-leave").click();
  // Back on the Charging tab, the open charge is listed and rescanning resumes it.
  await expect(page.getByTestId("guest-open-card")).toBeVisible();
  await page.getByTestId("guest-open-charge").click();
  await expect(page.getByTestId("guest-demo-card")).toBeVisible();
  await page.getByTestId("page-back").click();
  await page.getByTestId("charging-start").click();
  await page.getByTestId("charger-code").fill("zz-mck-e11");
  await page.getByTestId("charger-find").click();
  await expect(page.getByTestId("guest-demo-card")).toBeVisible();
});

test("the link can be replaced and turned off", async ({ page }) => {
  await offline(page);
  await toCardPage(page);
  await page.getByTestId("demo-approve").click();
  await expect(page.getByTestId("keep-url")).toBeVisible({ timeout: 15_000 });
  const first = await page.getByTestId("keep-url").textContent();
  await page.getByTestId("keep-replace").click();
  await expect(page.getByTestId("keep-note")).toContainText("New link made");
  expect(await page.getByTestId("keep-url").textContent()).not.toBe(first);
  await page.getByTestId("keep-off-button").click();
  await expect(page.getByTestId("keep-off")).toBeVisible();
  await expect(page.getByTestId("keep-url")).toHaveCount(0);
});

test("a signed-in driver keeps today's confirm screen", async ({ page }) => {
  await offline(page);
  await page.getByTestId("tab-account").click();
  await page.getByTestId("email-input").fill("driver@example.com");
  await page.getByTestId("send-code").click();
  await page.getByTestId("code-input").fill("000000");
  await page.getByTestId("verify-code").click();
  await expect(page.getByTestId("signed-in-email")).toBeVisible();
  await confirmAt(page, "zz-mck-e11");
  await expect(page.getByTestId("confirm-start")).toBeVisible();
  await expect(page.getByTestId("guest-continue")).toHaveCount(0);
});

for (const scheme of ["light", "dark"] as const)
  for (const percent of [100, 130])
    test(`every guest screen passes axe and fits the window, ${scheme}, ${percent}% text`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await offline(page);
      await page.addStyleTag({
        content: `html { font-size: ${percent}% !important; }`,
      });
      const fits = async () =>
        expect(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth,
          ),
        ).toBe(true);
      await confirmAt(page, "zz-mck-e11");
      expect(await scan(page)).toEqual([]);
      await fits();
      await page.getByTestId("guest-continue").click();
      await expect(page.getByTestId("guest-demo-card")).toBeVisible();
      expect(await scan(page)).toEqual([]);
      await fits();
      await page.getByTestId("demo-approve").click();
      await expect(page.getByTestId("keep-url")).toBeVisible({
        timeout: 15_000,
      });
      expect(await scan(page)).toEqual([]);
      await fits();
      await page.getByTestId("live-stop").click();
      await expect(page.getByTestId("receipt-charged")).toBeVisible({
        timeout: 15_000,
      });
      expect(await scan(page)).toEqual([]);
      await fits();
      await page.getByTestId("live-done").click();
      await expect(page.getByTestId("guest-row").first()).toBeVisible();
      expect(await scan(page)).toEqual([]);
      await fits();
    });
