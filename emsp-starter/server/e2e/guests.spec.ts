import { expect, test } from "@playwright/test";
import { expectAccessible, goTo, signIn } from "./support";

// Demo mode: the guest charging pages of the admin web. GUEST_CHARGING is unset in
// this build's servers, so nothing here starts a guest charge: the pages are the
// admin's own, behind sign-in.
const schemes = ["light", "dark"] as const;

test("demo: the guest charging pages show only a sign-in prompt when nobody is signed in", async ({
  page,
}) => {
  for (const [path, title, what] of [
    ["/admin/settings", "Guest charging", "change guest charging"],
    ["/admin/guests", "Guest support", "support guest charges"],
  ]) {
    await page.goto(path);
    await expect(
      page.getByRole("heading", { name: title, level: 1 }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: `Sign in as an admin to ${what}` }),
    ).toBeVisible();
    await expect(page.getByRole("radio")).toHaveCount(0);
    await expect(page.getByLabel("Reference")).toHaveCount(0);
    for (const colorScheme of schemes) {
      await page.emulateMedia({ colorScheme });
      await expectAccessible(page, `${what}, signed out, ${colorScheme}`);
    }
  }
});

test("demo: Settings offers all three modes, Charge the rest among them", async ({
  page,
}) => {
  await signIn(page);
  await goTo(page, "Settings");
  const rest = page.getByRole("radio", { name: /Charge the rest/ });
  const stop = page.getByRole("radio", { name: /Stop at the hold/ });
  const cover = page.getByRole("radio", { name: /Cover the rest/ });
  // The second charge is built: the mode can be chosen, and nothing says otherwise.
  await expect(rest).toBeEnabled();
  await expect(page.getByText("Not available in this version")).toHaveCount(0);
  await expect(stop).toBeEnabled();
  await expect(
    page.getByText("Available from the first charge."),
  ).toBeVisible();
  for (const colorScheme of schemes) {
    await page.emulateMedia({ colorScheme });
    await expectAccessible(page, `Settings, ${colorScheme}`);
  }
});

test("demo: Settings saves a mode and asks before changing it, Charge the rest too", async ({
  page,
}) => {
  // One settings row, saved by compare-and-set: two projects saving at once would be
  // refused as "another admin saved first". The saves run in one project.
  test.skip(test.info().project.name !== "desktop", "one settings row");
  await signIn(page);
  await goTo(page, "Settings");
  const rest = page.getByRole("radio", { name: /Charge the rest/ });
  const stop = page.getByRole("radio", { name: /Stop at the hold/ });
  const cover = page.getByRole("radio", { name: /Cover the rest/ });
  // The demo server keeps what an earlier run saved: start from Stop at the hold.
  const save = page.getByRole("button", { name: "Save", exact: true });
  const saved = page.getByText("Saved. It applies to guest charges started");
  const change = page.getByRole("button", { name: "Change the mode" });
  await stop.check();
  await save.click();
  await expect(saved.or(change)).toBeVisible();
  if (await change.isVisible()) await change.click();
  await expect(saved).toBeVisible();
  await expect(
    page.getByRole("radio", { name: /Stop at the hold \(in use\)/ }),
  ).toBeChecked();

  await cover.check();
  await save.click();
  await expect(page.getByText("Change to Cover the rest?")).toBeVisible();
  await expectAccessible(page, "Settings, asking before a change");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(change).toHaveCount(0);
  await cover.check();
  await save.click();
  await change.click();
  await expect(
    page.getByRole("radio", { name: /Cover the rest \(in use\)/ }),
  ).toBeChecked();

  // Charge the rest is saved like the other two, after the same question.
  await rest.check();
  await save.click();
  await expect(page.getByText("Change to Charge the rest?")).toBeVisible();
  await expectAccessible(page, "Settings, asking before Charge the rest");
  await change.click();
  await expect(
    page.getByRole("radio", { name: /Charge the rest \(in use\)/ }),
  ).toBeChecked();
});

test("demo: Guest support searches and lists the blocks; Payments shows what was borne", async ({
  page,
}) => {
  await signIn(page);
  await goTo(page, "Guest support");
  await expect(
    page.getByText("Nothing is blocked from guest charging."),
  ).toBeVisible();
  await page.getByLabel("Reference", { exact: true }).fill("0000-0000");
  await page.getByRole("button", { name: "Find charges" }).click();
  await expect(page.getByText("No guest charge matches.")).toBeVisible();
  for (const colorScheme of schemes) {
    await page.emulateMedia({ colorScheme });
    await expectAccessible(page, `Guest support, ${colorScheme}`);
  }

  await goTo(page, "Payments");
  await page.getByRole("button", { name: "Show what you bore" }).click();
  await expect(
    page.getByText("Nothing borne in the last 30 days."),
  ).toBeVisible();
  await expectAccessible(page, "Payments, Borne by you");
});
