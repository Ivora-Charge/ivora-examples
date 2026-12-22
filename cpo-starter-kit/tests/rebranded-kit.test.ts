import { afterEach, describe, expect, it, vi } from "vitest";

// A kit whose operator renamed the brand to their own business in brand/brand.ts, as
// the README asks. Every module below sees this brand, as in such a deployment.
vi.mock("@/brand/brand", async (orig) => ({
  brand: {
    ...(await orig<typeof import("@/brand/brand")>()).brand,
    name: "Harbour Charging",
  },
}));

import { brand } from "@/brand/brand";
import { createSupabaseChargerStore } from "@/lib/server/chargers/supabase";
import {
  createDemoCheckoutStore,
  memoryDemoCheckout,
} from "@/lib/server/checkout/demo";
import {
  loadChargePage,
  payAndCharge,
  type CheckoutDeps,
} from "@/lib/server/checkout/service";
import { loadDriverName } from "@/lib/server/driver-name";
import {
  config,
  isUsableDriverName,
  liveDriverName,
  OPERATOR_PLACEHOLDER,
  SHIPPED_BRAND_NAME,
} from "@/lib/server/env";
import type { IvoraClient } from "@/lib/server/ivora/types";
import { createDemoLiveStore, memoryDemoLive } from "@/lib/server/live/demo";
import { setupChecklist } from "@/lib/server/onboarding/checklist";
import {
  createDemoOnboardingStore,
  memoryDemoOnboarding,
} from "@/lib/server/onboarding/demo";
import {
  loadOnboarding,
  loadStripe,
  saveCompany,
} from "@/lib/server/onboarding/service";
import {
  createDemoPricingStore,
  memoryDemoPricing,
} from "@/lib/server/pricing/demo";
import { createMemoryLimiter } from "@/lib/server/rate-limit";
import { operatorNameInput } from "@/lib/server/team/input";
import type { Staff } from "@/lib/server/team/types";

const NAME = "Harbour Charging";
const OPERATOR = "demo-operator";
const CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_test_sample";
const BILL = `bill_${"c".repeat(32)}`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Live mode: Ivora and Supabase configured (never called for real: fetch is faked). */
function live() {
  vi.stubEnv("DEMO_MODE", "");
  vi.stubEnv("OPERATOR_NAME", "");
  vi.stubEnv("IVORA_API_KEY", "test-key");
  vi.stubEnv("IVORA_TENANT_ID", "42");
  vi.stubEnv("SUPABASE_URL", "https://supabase.example.test");
  vi.stubEnv("SUPABASE_ANON_KEY", "test-anon-key");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
}

/**
 * Supabase replaced at the HTTP boundary: PostgREST answers for the sticker code, its
 * charger, the operator's company profile and the operator row (the Setup name).
 */
function fakeDb(names: { profile: string | null; operator: string }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const table = new URL(new Request(input, init).url).pathname.split(
        "/",
      )[3];
      const rows: Record<string, unknown[]> = {
        cpo_sticker_codes: [
          {
            code: "ABCD2345",
            operator_id: OPERATOR,
            charger_id: "c-1",
            connector_number: 1,
            connector_id: 91011,
          },
        ],
        cpo_chargers: [
          { name: "CP-1", label: "Bay 1", removed_at: null, station_id: 9101 },
        ],
        cpo_company_profiles:
          names.profile === null ? [] : [{ name: names.profile }],
        cpo_operators: [{ id: OPERATOR, name: names.operator }],
      };
      return Response.json(rows[table] ?? []);
    }),
  );
}

/** A fake Ivora at the client boundary: a free connector and a ready Stripe account. */
function fakeIvora() {
  const api = {
    mode: "live" as const,
    getTariff: vi.fn(async (id: number) => ({
      id,
      currency: "USD",
      rate_minor_per_kwh: 35,
      authorization_minor: 2500,
    })),
    getStation: vi.fn(async (id: number) => ({
      id,
      name: "CP-1",
      online: true,
      connectors: [{ id: 91011, number: 1, status: "Available" }],
    })),
    getPaymentAccount: vi.fn(async () => ({
      status: "active",
      charges_enabled: true,
    })),
    // Company details push the driver pages' branding (name, support links).
    putBranding: vi.fn(async (b: object) => ({
      ...b,
      logo_url: null,
      is_default: false,
    })),
    listReturnDomains: vi.fn(async () => []),
    createBill: vi.fn(async () => ({
      id: BILL,
      station_id: 9101,
      connector_id: 91011,
      tariff_id: 1,
      hold_minor: 2500,
      currency: "USD",
      status: "open",
      total_minor: null,
      transaction_id: null,
      created_at: "2026-12-22T10:00:00Z",
      finalized_at: null,
      usage: null,
      start_operation: null,
      progress: "awaiting_payment",
    })),
    createPayment: vi.fn(async () => ({
      id: "pay_sample_1",
      bill_id: BILL,
      status: "pending",
      hold_minor: 2500,
      captured_minor: 0,
      payment_mode: "test",
      next_action: {
        type: "redirect_to_url",
        redirect_to_url: { url: CHECKOUT_URL },
      },
    })),
  };
  const unexpected = () => {
    throw new Error("unexpected Ivora call");
  };
  const client = new Proxy(api, {
    get: (t, k) => (k in t ? t[k as keyof typeof t] : unexpected),
  }) as unknown as IvoraClient;
  return { api, client };
}

/** Live checkout deps with the real Supabase sticker and name resolution. */
function checkoutDeps() {
  const ivora = fakeIvora();
  const d: CheckoutDeps = {
    store: createDemoCheckoutStore(memoryDemoCheckout()),
    ivora: ivora.client,
    chargers: createSupabaseChargerStore(),
    pricing: createDemoPricingStore(memoryDemoPricing()),
    tokens: createDemoLiveStore(memoryDemoLive()),
    limiter: createMemoryLimiter(),
    secret: "test-secret",
    cache: new Map(),
  };
  return { d, api: ivora.api };
}

const owner: Staff = {
  userId: "00000000-0000-4000-8000-000000000005",
  email: "owner@example.com",
  role: "owner",
  operatorId: OPERATOR,
  operatorName: NAME,
  demo: false,
};

const COMPANY = {
  name: NAME,
  supportEmail: "help@example.com",
  supportUrl: "",
  website: "",
  timeZone: "Europe/London",
  currency: "GBP",
};

function onboardingDeps() {
  const { client } = fakeIvora();
  return {
    store: createDemoOnboardingStore(memoryDemoOnboarding()),
    ivora: client,
  };
}

let n = 0;
const req = () => `30000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

describe("a rebranded kit whose business name is its brand", () => {
  it("runs with the renamed brand", () => {
    expect(brand.name).toBe(NAME);
  });

  it("accepts the name at Setup and in Company details", async () => {
    expect(isUsableDriverName(NAME)).toBe(true);
    expect(operatorNameInput.parse(` ${NAME} `)).toBe(NAME);
    const d = onboardingDeps();
    await saveCompany(d, owner, COMPANY);
    expect((await loadOnboarding(d, owner)).profile.name).toBe(NAME);
  });

  it("marks the checklist's payee done, through the live name resolution", async () => {
    live();
    const d = onboardingDeps();
    await saveCompany(d, owner, COMPANY);
    const o = await loadOnboarding(d, owner);
    // As the Overview page resolves it in live mode.
    const payee = setupChecklist(
      o,
      await loadStripe(d),
      1,
      { tariffs: 1, assigned: 1 },
      liveDriverName(o.profile.name, owner.operatorName),
    ).find((i) => i.key === "payee")!;
    expect(payee).toMatchObject({
      state: "done",
      detail: `Drivers see and pay ${NAME}.`,
    });
    // The staff pages' resolution, from the saved rows.
    fakeDb({ profile: NAME, operator: NAME });
    expect(await loadDriverName(OPERATOR)).toBe(NAME);
    expect(config.driverName).toBe("the site operator");
  });

  it("takes a paid checkout through to the bill and the payment", async () => {
    live();
    for (const names of [
      { profile: NAME, operator: OPERATOR_PLACEHOLDER },
      { profile: null, operator: NAME },
    ]) {
      fakeDb(names);
      const { d, api } = checkoutDeps();
      expect((await d.chargers.resolveCode("ABCD2345"))?.operatorName).toBe(
        NAME,
      );
      const page = await loadChargePage(d, "ABCD2345", config.driverName);
      expect(page.closed).toBeNull();
      expect(page.operatorName).toBe(NAME);
      const r = await payAndCharge(
        d,
        { code: "ABCD2345", requestId: req(), source: "s1" },
        config.driverName,
      );
      expect(r.url).toBe(CHECKOUT_URL);
      expect(api.createBill).toHaveBeenCalledTimes(1);
      expect(api.createPayment).toHaveBeenCalledTimes(1);
    }
  });

  it("still refuses the shipped names, in any case or spacing", async () => {
    for (const name of [
      SHIPPED_BRAND_NAME,
      " AMPLEAF ",
      OPERATOR_PLACEHOLDER,
      "  your charging NETWORK ",
    ]) {
      expect(isUsableDriverName(name)).toBe(false);
      expect(operatorNameInput.safeParse(name).success).toBe(false);
      await expect(
        saveCompany(onboardingDeps(), owner, { ...COMPANY, name }),
      ).rejects.toMatchObject({ code: "invalid" });
    }
    live();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    fakeDb({ profile: "Ampleaf", operator: OPERATOR_PLACEHOLDER });
    const { d, api } = checkoutDeps();
    await expect(
      payAndCharge(
        d,
        { code: "ABCD2345", requestId: req(), source: "s1" },
        config.driverName,
      ),
    ).rejects.toMatchObject({ code: "payments_not_set_up" });
    expect(api.createBill).not.toHaveBeenCalled();
    expect(api.createPayment).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("set your business name in Company details"),
    );
    error.mockRestore();
  });
});
