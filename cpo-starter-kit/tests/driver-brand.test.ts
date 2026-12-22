import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/theme-toggle", () => ({ default: () => null }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => undefined,
    getAll: () => [],
    set: () => undefined,
  }),
  headers: async () => new Headers(),
}));
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  connection: async () => undefined,
}));

import DriverLayout, { generateMetadata } from "@/app/(driver)/layout";
import { brand } from "@/brand/brand";
import { payHeading } from "@/lib/pay-heading";
import { createSupabaseChargerStore } from "@/lib/server/chargers/supabase";
import { getCheckout } from "@/lib/server/checkout";
import {
  loadChargePage,
  payAndCharge,
  type CheckoutDeps,
} from "@/lib/server/checkout/service";
import { loadDriverName } from "@/lib/server/driver-name";
import {
  config,
  DRIVER_FALLBACK_NAME,
  isUsableDriverName,
  liveDriverName,
  OPERATOR_PLACEHOLDER,
  SHIPPED_BRAND_NAME,
  sentenceName,
} from "@/lib/server/env";
import {
  createDemoPricingStore,
  memoryDemoPricing,
} from "@/lib/server/pricing/demo";
import { operatorNameInput } from "@/lib/server/team/input";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Live mode: Ivora and Supabase configured (never called for real: fetch is faked). */
function live() {
  vi.stubEnv("DEMO_MODE", "");
  vi.stubEnv("IVORA_API_KEY", "test-key");
  vi.stubEnv("IVORA_TENANT_ID", "42");
  vi.stubEnv("SUPABASE_URL", "https://supabase.example.test");
  vi.stubEnv("SUPABASE_ANON_KEY", "test-anon-key");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
}

/**
 * Supabase replaced at the HTTP boundary: PostgREST answers for the sticker code, its
 * charger, the operator's company profile and the operator row (name NOT NULL).
 */
function fakeDb(names: { profile: string | null; operator: string }) {
  const tables: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const table = new URL(new Request(input, init).url).pathname.split(
        "/",
      )[3];
      tables.push(table);
      const rows: Record<string, unknown[]> = {
        cpo_sticker_codes: [
          {
            code: "ABCD2345",
            operator_id: "demo-operator",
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
        cpo_operators: [{ id: "demo-operator", name: names.operator }],
      };
      return Response.json(rows[table] ?? []);
    }),
  );
  return tables;
}

/** Live checkout deps up to the name check: the real Supabase sticker resolution. */
function liveDeps() {
  const createBill = vi.fn();
  const d = {
    chargers: createSupabaseChargerStore(),
    pricing: createDemoPricingStore(memoryDemoPricing()),
    ivora: { createBill },
  } as unknown as CheckoutDeps;
  return { d, createBill };
}

const REQ = "30000000-0000-4000-8000-000000000001";

describe("the name rules", () => {
  it("never take the template brand or the placeholder, in any case", () => {
    for (const n of [
      undefined,
      null,
      "",
      "   ",
      SHIPPED_BRAND_NAME,
      ` ${SHIPPED_BRAND_NAME.toUpperCase()} `,
      OPERATOR_PLACEHOLDER,
      OPERATOR_PLACEHOLDER.toLowerCase(),
    ])
      expect(isUsableDriverName(n)).toBe(false);
    expect(isUsableDriverName("bp pulse")).toBe(true);
  });

  it("prefer the saved profile name, then the operator name, then OPERATOR_NAME", () => {
    vi.stubEnv("OPERATOR_NAME", "Env Co");
    expect(liveDriverName("Profile Co", "Operator Co")).toBe("Profile Co");
    expect(liveDriverName(null, "Operator Co")).toBe("Operator Co");
    expect(liveDriverName("ampleaf", OPERATOR_PLACEHOLDER)).toBe("Env Co");
    vi.stubEnv("OPERATOR_NAME", SHIPPED_BRAND_NAME);
    expect(liveDriverName(null, OPERATOR_PLACEHOLDER)).toBeNull();
  });

  it("capitalise only the neutral fallback", () => {
    expect(sentenceName(DRIVER_FALLBACK_NAME)).toBe("The site operator");
    expect(sentenceName("bp pulse")).toBe("bp pulse");
  });
});

describe("the default name drivers see", () => {
  it("is the brand name in demo mode when OPERATOR_NAME is unset", () => {
    vi.stubEnv("OPERATOR_NAME", "");
    expect(config.driverName).toBe(brand.name);
    vi.stubEnv("OPERATOR_NAME", "  Lakeside Charging ");
    expect(config.driverName).toBe("Lakeside Charging");
  });

  it("is never the brand or the placeholder in live mode", () => {
    live();
    vi.stubEnv("OPERATOR_NAME", "");
    expect(config.driverName).toBe(DRIVER_FALLBACK_NAME);
    vi.stubEnv("OPERATOR_NAME", SHIPPED_BRAND_NAME);
    expect(config.driverName).toBe(DRIVER_FALLBACK_NAME);
    vi.stubEnv("OPERATOR_NAME", "Lakeside Charging");
    expect(config.driverName).toBe("Lakeside Charging");
  });
});

describe("the live payee gate, through the real sticker resolution", () => {
  it("refuses a paid checkout before any bill when only the placeholder is saved", async () => {
    live();
    vi.stubEnv("OPERATOR_NAME", "");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const operator of [OPERATOR_PLACEHOLDER, ` ${SHIPPED_BRAND_NAME} `]) {
      fakeDb({ profile: null, operator });
      const { d, createBill } = liveDeps();
      expect((await d.chargers.resolveCode("ABCD2345"))?.operatorName).toBe(
        null,
      );
      await expect(
        payAndCharge(
          d,
          { code: "ABCD2345", requestId: REQ, source: "s1" },
          config.driverName,
        ),
      ).rejects.toMatchObject({ code: "payments_not_set_up" });
      expect(createBill).not.toHaveBeenCalled();
      const page = await loadChargePage(d, "ABCD2345", config.driverName);
      expect(page.closed?.code).toBe("payments_not_set_up");
      expect(page.operatorName).toBe(DRIVER_FALLBACK_NAME);
    }
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("set your business name"),
    );
    error.mockRestore();
  });

  it("uses the saved company name, then OPERATOR_NAME", async () => {
    live();
    vi.stubEnv("OPERATOR_NAME", "");
    fakeDb({ profile: "bp pulse", operator: OPERATOR_PLACEHOLDER });
    const store = createSupabaseChargerStore();
    expect((await store.resolveCode("ABCD2345"))?.operatorName).toBe(
      "bp pulse",
    );
    vi.stubEnv("OPERATOR_NAME", "Lakeside Charging");
    fakeDb({ profile: null, operator: OPERATOR_PLACEHOLDER });
    expect((await store.resolveCode("ABCD2345"))?.operatorName).toBe(
      "Lakeside Charging",
    );
  });

  it("is on in live getCheckout() and off in demo", () => {
    expect(getCheckout().brandFallback).toBe(true);
    live();
    expect(getCheckout().brandFallback).toBeUndefined();
  });
});

describe("the driver header and tab title", () => {
  const render = async () =>
    renderToStaticMarkup(
      (await DriverLayout({ children: "x" })) as ReactElement,
    );

  it("show the brand in demo mode, never the staff placeholder", async () => {
    vi.stubEnv("OPERATOR_NAME", "");
    expect((await generateMetadata()).title).toEqual({
      default: brand.name,
      template: `%s · ${brand.name}`,
    });
    const html = await render();
    expect(html).toContain(`<span>${brand.name}</span>`);
    expect(html).not.toContain(OPERATOR_PLACEHOLDER);
  });

  it("show the saved name as typed in live mode", async () => {
    live();
    vi.stubEnv("OPERATOR_NAME", "");
    fakeDb({ profile: "bp pulse", operator: OPERATOR_PLACEHOLDER });
    expect((await generateMetadata()).title).toEqual({
      default: "bp pulse",
      template: "%s · bp pulse",
    });
    expect(await render()).toContain("<span>bp pulse</span>");
  });

  it("show the neutral fallback, capitalised, in live mode with no usable name", async () => {
    live();
    vi.stubEnv("OPERATOR_NAME", "");
    fakeDb({ profile: null, operator: OPERATOR_PLACEHOLDER });
    expect((await generateMetadata()).title).toMatchObject({
      default: "The site operator",
    });
    const html = await render();
    expect(html).toContain("<span>The site operator</span>");
    expect(html).not.toContain(SHIPPED_BRAND_NAME);
    expect(html).not.toContain(OPERATOR_PLACEHOLDER);
  });

  it("read the operator's own row for a staff page", async () => {
    live();
    vi.stubEnv("OPERATOR_NAME", "");
    const tables = fakeDb({ profile: null, operator: "Harbour Co" });
    expect(await loadDriverName("demo-operator")).toBe("Harbour Co");
    expect(tables).toEqual(["cpo_operators", "cpo_company_profiles"]);
  });
});

describe("stickers and setup", () => {
  it("print the operator's resolved driver-facing name on stickers", () => {
    const src = readFileSync(
      "app/(staff)/chargers/[key]/stickers/page.tsx",
      "utf8",
    );
    expect(src).toContain("loadDriverName(me.operatorId)");
    expect(src).toContain("{driverName} · {c.label}");
    expect(src).not.toContain("config.operatorName");
    expect(src).not.toContain("config.driverName");
  });

  it("never prefill or accept the placeholder or the brand as the business name", () => {
    for (const n of [
      OPERATOR_PLACEHOLDER,
      "ampleaf",
      ` ${SHIPPED_BRAND_NAME} `,
    ])
      expect(operatorNameInput.safeParse(n).success).toBe(false);
    expect(operatorNameInput.parse(" bp pulse ")).toBe("bp pulse");
    const page = readFileSync("app/(staff)/setup/page.tsx", "utf8");
    expect(page).not.toContain("config.operatorName");
    expect(page).toContain('operatorName={liveDriverName() ?? ""}');
  });
});

describe("a blank brand name", () => {
  it("falls back to neutral wording for header and messages", async () => {
    vi.stubEnv("OPERATOR_NAME", "");
    vi.resetModules();
    vi.doMock("@/brand/brand", () => ({ brand: { name: "  " } }));
    const { config: c } = await import("@/lib/server/env");
    expect(c.driverName).toBe(DRIVER_FALLBACK_NAME);
    expect(`Please contact ${c.driverName}.`).toBe(
      "Please contact the site operator.",
    );
    const Layout = (await import("@/app/(driver)/layout")).default;
    const html = renderToStaticMarkup(
      (await Layout({ children: "x" })) as ReactElement,
    );
    expect(html).toContain("<span>The site operator</span>");
    vi.doUnmock("@/brand/brand");
    vi.resetModules();
  });
});

describe("the demo checkout heading", () => {
  it("names who is paid", () => {
    expect(payHeading("Ampleaf")).toBe("Pay Ampleaf");
  });

  it("has a grammatical fallback when the name is unset or blank", () => {
    for (const name of [undefined, null, "", "   "])
      expect(payHeading(name)).toBe("Pay for your charging session");
  });
});
