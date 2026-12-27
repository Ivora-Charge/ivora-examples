import { expect, test, type Locator, type Page } from "@playwright/test";

// Narrow phones (320 and 390 px wide): the charger password and addresses, shown only
// once, are readable in full, and each Copy button copies the exact value. Also the
// Site hosts limits tick box on Modules, beside its label at normal size. Demo mode.

const WIDTHS = [320, 390];

/** The whole value is inside its box: nothing scrolled or cut off. */
async function expectWhole(box: Locator, what: string) {
  await expect(box).toBeVisible();
  const m = await box.evaluate((el) => ({
    scrollW: el.scrollWidth,
    clientW: el.clientWidth,
    scrollH: el.scrollHeight,
    clientH: el.clientHeight,
    right: el.getBoundingClientRect().right,
    viewport: document.documentElement.clientWidth,
  }));
  expect(m.scrollW, `${what}: no sideways overflow`).toBeLessThanOrEqual(
    m.clientW,
  );
  expect(m.scrollH, `${what}: no hidden lines`).toBeLessThanOrEqual(m.clientH);
  expect(m.right, `${what}: inside the screen`).toBeLessThanOrEqual(m.viewport);
}

async function expectNoPageScroll(page: Page) {
  const m = await page.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    viewport: document.documentElement.clientWidth,
  }));
  expect(m.scrollW, "no sideways page scroll").toBeLessThanOrEqual(m.viewport);
}

/** Every value in the box is whole, and its Copy button copies exactly it. */
async function checkSettings(page: Page, labels: (string | RegExp)[]) {
  const box = page.getByRole("region", { name: "Charger connection settings" });
  await expect(box).toBeVisible();
  for (const name of labels) {
    const field = box.getByRole("textbox", { name });
    await expectWhole(field, String(name));
    const value = await field.inputValue();
    expect(value.length).toBeGreaterThan(0);
    const label = await field.evaluate(
      (el) => (el as HTMLTextAreaElement).labels?.[0]?.textContent ?? "",
    );
    const copy = box.getByRole("button", {
      name: `Copy ${label.toLowerCase()}`,
      exact: true,
    });
    await copy.click();
    await expect(copy).toHaveText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      value,
    );
  }
  await expectNoPageScroll(page);
}

for (const width of WIDTHS) {
  test(`${width} px: a new charger's connection settings are readable and copy exactly`, async ({
    page,
    context,
    browserName,
  }) => {
    test.skip(browserName !== "chromium", "clipboard permissions: Chromium");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/chargers");

    // A long ID, so the full address is longer than the screen is wide.
    const name = "DEMO-NARROW-WIDTH-CHECK-01";
    await page.getByLabel("Connection name (charge point ID)").fill(name);
    await page.getByLabel("Site", { exact: true }).selectOption("new");
    await page.getByLabel("Site name").fill("Narrow Site");
    await page.getByRole("button", { name: "Add charger" }).click();
    await expect(page.getByText(/is registered/)).toBeVisible();

    const box = page.getByRole("region", {
      name: "Charger connection settings",
    });
    const base = box.getByRole("textbox", { name: /^Address to enter/ });
    const full = box.getByRole("textbox", { name: /^Full address/ });
    await checkSettings(page, [
      /^Address to enter/,
      /^Full address/,
      "Charge point ID (username)",
      "Password",
    ]);
    // The two addresses look different: the full one visibly ends with the ID.
    expect(await full.inputValue()).toBe(`${await base.inputValue()}${name}`);
    const [b, f] = [(await base.boundingBox())!, (await full.boundingBox())!];
    expect(f.height).toBeGreaterThan(b.height);

    // The new password on the charger page uses the same box.
    await page
      .getByRole("link", { name: "Open the charger to test it" })
      .click();
    await page.getByRole("tab", { name: "Configuration" }).click();
    const card = page.getByRole("region", { name: "Charger password" });
    await card.getByRole("checkbox").check();
    await card.getByRole("button", { name: "Set a new password" }).click();
    await expect(card.getByText(/New password set/)).toBeVisible();
    await checkSettings(page, ["Password"]);
  });
}

for (const width of [...WIDTHS, 1280]) {
  test(`${width} px: the Site hosts limits tick box is normal size, beside its label`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/settings/modules");
    const card = page.getByRole("region", { name: /^Site hosts/ });
    const tick = card.getByRole("checkbox", {
      name: "I have read the limits of Site hosts above",
    });
    const t = (await tick.boundingBox())!;
    const l = (await card
      .getByText("I have read the limits of Site hosts above")
      .boundingBox())!;
    // The same size as the kit's other tick boxes (24 px), on the label's line.
    expect(Math.round(t.width)).toBeLessThanOrEqual(24);
    expect(Math.round(t.height)).toBeLessThanOrEqual(24);
    expect(t.x + t.width).toBeLessThanOrEqual(l.x);
    expect(t.y).toBeLessThan(l.y + l.height);
    expect(t.y + t.height).toBeGreaterThan(l.y);
    // The label still toggles it.
    await card.getByText("I have read the limits of Site hosts above").click();
    await expect(tick).toBeChecked();
    await expectNoPageScroll(page);
  });
}
