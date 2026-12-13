import { defineConfig, devices } from "@playwright/test";

// Runs the demo end to end against `next dev` with no credentials: no network
// calls leave the machine.
export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 120_000,
  use: {
    baseURL: "http://localhost:3110",
    trace: "retain-on-failure",
  },
  projects: [
    // Pay at the charger: the driver's phone. Also the cashier console on a
    // phone (390 px), where a tapped charger's panel must come into view.
    {
      name: "mobile",
      testMatch: ["demo.spec.ts", "cashier-phone.spec.ts"],
      use: { ...devices["Pixel 7"] },
    },
    // Pay in store: the cashier console on a desktop and a tablet.
    {
      name: "desktop",
      testMatch: ["store.spec.ts", "a11y.spec.ts", "no-404.spec.ts"],
      use: { ...devices["Desktop Chrome"] },
    },
    // README screenshots (npm run screenshots); skipped otherwise.
    {
      name: "screens",
      testMatch: "screens.spec.ts",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "tablet",
      testMatch: "store.spec.ts",
      use: { ...devices["Galaxy Tab S9 landscape"] },
    },
  ],
  webServer: {
    command: "npm run dev -- --port 3110",
    url: "http://localhost:3110",
    // The specs send their own x-forwarded-for to get separate login quotas.
    env: { DEMO_MODE: "1", TRUSTED_PROXY_HEADER: "x-forwarded-for" },
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
