import { expect, test, type Page } from "@playwright/test";

/** Site and charger in the demo, up to the one-time credentials. */
async function addCharger(page: Page) {
  await page.goto("/commission");
  await page.getByLabel("Existing location").selectOption({ index: 1 });
  await page.getByRole("button", { name: "Use this location" }).click();
  const created = page.waitForResponse("**/api/chargers");
  await page.getByRole("button", { name: "Add charger" }).click();
  const { password } = (await (await created).json()) as { password: string };
  await expect(page.getByTestId("password")).toBeVisible();
  return password;
}

// A revealed 40-character password is never cut off on a phone.
for (const width of [360, 390]) {
  test(`phone ${width}px: the revealed password shows all 40 characters`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const password = await addCharger(page);
    expect(password).toMatch(/^[0-9a-f]{40}$/);
    await page.getByRole("button", { name: "Reveal" }).click();

    const code = page.getByTestId("password");
    // The text is still the raw value: groups are spaced by CSS, not spaces.
    await expect(code).toHaveText(password);
    const groups = code.locator("span");
    await expect(groups).toHaveCount(10);
    await expect(groups.first()).toHaveText(password.slice(0, 4));

    // Nothing clipped: no ellipsis, every group inside the box and the screen.
    const layout = await code.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        clipped: el.scrollWidth > el.clientWidth + 0.5,
        ellipsis: style.textOverflow === "ellipsis",
        outside: [...el.querySelectorAll("span")].filter((s) => {
          const r = s.getBoundingClientRect();
          return (
            r.left < box.left - 0.5 ||
            r.right > box.right + 0.5 ||
            r.right > window.innerWidth
          );
        }).length,
      };
    });
    expect(layout).toEqual({ clipped: false, ellipsis: false, outside: 0 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);

    // Copy still writes the raw 40-character value, without group spacing.
    await page.context().grantPermissions(["clipboard-write"]);
    await page.evaluate(() => {
      (window as unknown as { copied: string }).copied = "";
      navigator.clipboard.writeText = async (text: string) => {
        (window as unknown as { copied: string }).copied = text;
      };
    });
    await page.getByRole("button", { name: "Copy password" }).click();
    await expect(
      page.getByRole("button", { name: "Copy password" }),
    ).toHaveText("Copied");
    expect(
      await page.evaluate(
        () => (window as unknown as { copied: string }).copied,
      ),
    ).toBe(password);

    if (process.env.PASSWORD_SCREENSHOT && width === 390)
      await page.screenshot({ path: process.env.PASSWORD_SCREENSHOT });
  });
}

// An error while setting a new password gets the password path's
// next step, never "Check the value you entered".
for (const [code, status, expected] of [
  [
    "password_unconfirmed",
    503,
    /didn't confirm the new password, so don't use it/,
  ],
  ["something_new", 409, /didn't confirm the new password\. Choose/],
] as const) {
  test(`a failed new password (${code}) says what to do next`, async ({
    page,
  }) => {
    await addCharger(page);
    await page.getByRole("button", { name: "Hide" }).click();
    await page.route("**/api/chargers/*/credentials", (route) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify({ error: code, message: `${code} message` }),
      }),
    );
    await page.getByRole("button", { name: "Set a new password" }).click();
    const alert = page.getByRole("alert").filter({ hasText: code });
    await expect(alert).toContainText(expected);
    await expect(alert).not.toContainText("Check the value you entered");
    await expect(alert).toContainText("Set a new password");
    // The operator can try again straight away.
    await expect(
      page.getByRole("button", { name: "Set a new password" }),
    ).toBeEnabled();
  });
}

// Adding a charger whose first password fails: say the password wasn't set,
// never that the charger (which was never asked) didn't confirm it.
for (const [code, expected] of [
  ["something_new", /The new password wasn't set\. Choose/],
  ["password_unconfirmed", /Ivora didn't confirm the new password/],
] as const) {
  test(`a failed first password (${code}) while adding a charger`, async ({
    page,
  }) => {
    await page.goto("/commission");
    await page.getByLabel("Existing location").selectOption({ index: 1 });
    await page.getByRole("button", { name: "Use this location" }).click();
    await page.route("**/api/chargers", async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      await route.fulfill({
        response: res,
        json: {
          ...body,
          password: null,
          qr: { ...body.qr, password: null },
          passwordError: { error: code, message: `${code} message` },
        },
      });
    });
    await page.getByRole("button", { name: "Add charger" }).click();
    const alert = page.getByRole("alert").filter({ hasText: code });
    await expect(alert).toContainText(expected);
    await expect(alert).not.toContainText("charger didn't confirm");
    await expect(alert).not.toContainText("Check the value you entered");
    await expect(
      page.getByRole("button", { name: "Set a new password" }),
    ).toBeEnabled();
  });
}
