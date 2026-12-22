import "server-only";

import { brand } from "@/brand/brand";
import { MODULE_DEFS, parseModuleFlag, type EnvDefaults } from "../modules";

export const DEFAULT_API_BASE_URL = "https://api.ivoracharge.com";
export const DEFAULT_DASHBOARD_URL = "https://platform.ivoracharge.com";

/** An empty value counts as unset, so `FOO=` in .env behaves like a missing variable. */
function env(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

/**
 * A live credential. The Deploy to Vercel button asks for each one and Vercel won't
 * take an empty field, so `demo` stands for "not yet": it counts as unset and the
 * deployment stays in demo mode until a real value replaces it.
 */
function credential(name: string): string {
  const v = env(name);
  return v && v.toLowerCase() !== "demo" ? v : "";
}

/**
 * The one rule for an on/off variable: true, 1, yes or on (any case, trimmed) is on;
 * anything else, including empty, is off. Every template parses DEMO_MODE this way.
 */
export function isFlagOn(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "on";
}

let warnedLegacyApiUrl = false;

/**
 * The Ivora API origin: IVORA_API_URL. The old name IVORA_API_BASE_URL still works
 * for one release and logs a warning once.
 */
function apiUrl(): string | undefined {
  const current = env("IVORA_API_URL");
  if (current) return current;
  const old = env("IVORA_API_BASE_URL");
  if (old && !warnedLegacyApiUrl) {
    warnedLegacyApiUrl = true;
    console.warn(
      "IVORA_API_BASE_URL is deprecated and will be removed in the next release: rename it to IVORA_API_URL.",
    );
  }
  return old;
}

/**
 * What drivers read when there is no usable business name: fits both "Please contact
 * the site operator." and "You pay the site operator by card". Capitalise it at the
 * start of a sentence or on its own (see `sentenceName`).
 */
export const DRIVER_FALLBACK_NAME = "the site operator";

/** The staff header's stand-in when OPERATOR_NAME is unset. Never a business name. */
export const OPERATOR_PLACEHOLDER = "Your charging network";

/**
 * The brand name the kit ships with (brand/brand.ts before an operator renames it).
 * A literal on purpose: an operator who renames the brand to their own business
 * ("Harbour Charging") may use that same name as who drivers pay.
 */
export const SHIPPED_BRAND_NAME = "Ampleaf";

/** The names the kit ships with, which never count as a business name. */
const SHIPPED_NAMES = [SHIPPED_BRAND_NAME, OPERATOR_PLACEHOLDER].map((n) =>
  n.toLowerCase(),
);

/**
 * Whether a name can be shown to drivers as who they pay: not blank, and not one of
 * the names the kit ships with (the template brand "Ampleaf" or the staff placeholder),
 * trimmed and compared case-insensitively. Never compared with the current brand.name:
 * a rebranded kit's own name is a real business name.
 */
export function isUsableDriverName(
  name: string | null | undefined,
): name is string {
  const n = name?.trim().toLowerCase();
  return Boolean(n) && !SHIPPED_NAMES.includes(n!);
}

/**
 * The live driver-facing name: the operator's saved company name (profile name, then
 * the operator's own name), then OPERATOR_NAME; the first usable one, trimmed. Null
 * when none is: live card payments are then refused and the setup checklist says so.
 */
export function liveDriverName(
  ...saved: (string | null | undefined)[]
): string | null {
  for (const n of [...saved, env("OPERATOR_NAME")])
    if (isUsableDriverName(n)) return n.trim();
  return null;
}

/**
 * A driver-facing name at the start of a sentence, on a header or on a sticker: only
 * the neutral fallback is capitalised. A real name stays as typed ("bp pulse").
 */
export function sentenceName(name: string): string {
  return name === DRIVER_FALLBACK_NAME
    ? name.charAt(0).toUpperCase() + name.slice(1)
    : name;
}

/** Server-side settings. Read on every call so tests and restarts see the current env. */
export const config = {
  get apiBaseUrl() {
    return (apiUrl() ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  },
  get apiKey() {
    return credential("IVORA_API_KEY");
  },
  get tenantId() {
    return credential("IVORA_TENANT_ID");
  },
  /** Shown in the header and page titles. */
  get operatorName() {
    return env("OPERATOR_NAME") ?? OPERATOR_PLACEHOLDER;
  },
  /**
   * The name drivers see when no charger is known (a sticker code that isn't found, a
   * session page): in demo mode OPERATOR_NAME, else the kit's brand name; in live mode
   * a usable OPERATOR_NAME only (never the template brand or the placeholder). Else
   * the neutral DRIVER_FALLBACK_NAME. A known charger uses its operator's saved name
   * (`liveDriverName`).
   */
  get driverName() {
    if (!isDemo()) return liveDriverName() ?? DRIVER_FALLBACK_NAME;
    return env("OPERATOR_NAME") ?? (brand.name.trim() || DRIVER_FALLBACK_NAME);
  },
  /**
   * Your Ivora dashboard, where Stripe is connected (API keys can't create Stripe
   * onboarding links). Only an https origin is used.
   */
  get dashboardUrl() {
    const v = env("IVORA_DASHBOARD_URL");
    try {
      if (v && new URL(v).protocol === "https:") return new URL(v).origin;
    } catch {
      // Not a URL: fall back to the default.
    }
    return DEFAULT_DASHBOARD_URL;
  },
  /**
   * Where the "connect Stripe" link goes: the dashboard plus IVORA_DASHBOARD_STRIPE_PATH
   * when set (a path such as /projects/{tenant_id}/settings, with {tenant_id} filled
   * in), else the dashboard home. Only a plain path is used, never another host.
   */
  get stripeSettingsUrl() {
    const path = env("IVORA_DASHBOARD_STRIPE_PATH");
    if (!path || !/^\/[A-Za-z0-9/_.~{}-]*$/.test(path) || path.startsWith("//"))
      return this.dashboardUrl;
    const tenant = /^\d+$/.test(this.tenantId) ? this.tenantId : "";
    if (path.includes("{tenant_id}") && !tenant) return this.dashboardUrl;
    return `${this.dashboardUrl}${path.replaceAll("{tenant_id}", tenant)}`;
  },
  /**
   * Signing secret of this deployment's Ivora webhook endpoint, printed once by
   * `npm run ivora:webhook -- register`. Without it the endpoint refuses deliveries
   * and the Live view relies on polling.
   */
  get webhookSecret() {
    return env("IVORA_WEBHOOK_SECRET") ?? "";
  },
  /**
   * Map tiles for the Live view: an https URL template with {z}, {x} and {y}, needing
   * no API key. Defaults to OpenStreetMap's; MAP_TILE_URL=off shows no tiles.
   */
  get mapTiles(): { url: string; attribution: string; link: string } | null {
    const url = env("MAP_TILE_URL");
    if (url?.toLowerCase() === "off") return null;
    if (!url)
      return {
        url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
        attribution: "© OpenStreetMap contributors",
        link: "https://www.openstreetmap.org/copyright",
      };
    if (
      !/^https:\/\/[^\s"'<>]+$/.test(url) ||
      !["{z}", "{x}", "{y}"].every((p) => url.includes(p))
    )
      return null;
    return {
      url,
      attribution: (env("MAP_TILE_ATTRIBUTION") ?? "").slice(0, 200),
      link: /^https:\/\/[^\s"'<>]+$/.test(env("MAP_TILE_ATTRIBUTION_URL") ?? "")
        ? env("MAP_TILE_ATTRIBUTION_URL")!
        : "",
    };
  },
  get supabaseUrl() {
    return credential("SUPABASE_URL");
  },
  /** The project's anon (or publishable) key. Used on the server only, with RLS. */
  get supabaseAnonKey() {
    return credential("SUPABASE_ANON_KEY");
  },
  /** Bypasses RLS. Server-only, for writes that the server has already authorized. */
  get supabaseServiceRoleKey() {
    return credential("SUPABASE_SERVICE_ROLE_KEY");
  },
  /**
   * Bearer secret of the settlement sweep (/api/cron/settle), which a scheduler calls
   * every minute. Vercel Cron sends it as `Authorization: Bearer <CRON_SECRET>`.
   */
  get cronSecret() {
    return env("CRON_SECRET") ?? "";
  },
  /**
   * The module switches' starting state from MODULE_* (see docs/modules.md): `on`,
   * `off` or null (no default, so the built-in default, off, applies). A stored switch
   * on the Modules page overrides it. FLEET_MODULE stays an alias of MODULE_FLEET;
   * MODULE_FLEET wins when it holds a value. `warnings` names each variable with a
   * value that is neither on nor off (never the value itself).
   */
  get moduleDefaults(): { defaults: EnvDefaults; warnings: string[] } {
    const defaults: EnvDefaults = {};
    const warnings: string[] = [];
    for (const def of MODULE_DEFS) {
      const names =
        def.key === "fleet" ? [def.envVar, "FLEET_MODULE"] : [def.envVar];
      for (const name of names) {
        const { value, invalid } = parseModuleFlag(env(name));
        if (invalid)
          warnings.push(
            `${name} is not on or off, so it is ignored (the built-in default, off, applies).`,
          );
        if (value && !defaults[def.key]) defaults[def.key] = value;
      }
    }
    return { defaults, warnings };
  },
  /** One-time secret that unlocks the setup screen for the first owner. */
  get setupSecret() {
    return credential("SETUP_SECRET");
  },
  get resendApiKey() {
    return env("RESEND_API_KEY") ?? "";
  },
  /** Sender for invite and sign-in emails, for example `Team <team@example.com>`. */
  get emailFrom() {
    return env("EMAIL_FROM") ?? "";
  },
  /**
   * Public origin of this deployment, used in invite and sign-in links. A Vercel
   * preview deployment always links to itself, never to production's APP_URL.
   */
  get appUrl() {
    const preview =
      env("VERCEL_ENV") === "preview"
        ? (env("VERCEL_BRANCH_URL") ?? env("VERCEL_URL"))
        : undefined;
    if (preview) return `https://${preview}`.replace(/\/+$/, "");
    const vercel = env("VERCEL_PROJECT_PRODUCTION_URL");
    return (
      env("APP_URL") ?? (vercel ? `https://${vercel}` : "http://localhost:3000")
    ).replace(/\/+$/, "");
  },
};

/** Supabase is configured: staff sign-in, roles and the team live there. */
export function supabaseConfigured(): boolean {
  return Boolean(
    config.supabaseUrl &&
    config.supabaseAnonKey &&
    config.supabaseServiceRoleKey,
  );
}

/**
 * Demo mode: forced with DEMO_MODE set to true, 1, yes or on (any case; see
 * isFlagOn), and on whenever live credentials are missing. Live mode needs both
 * Ivora and Supabase, so live charger data is never served without staff sign-in.
 */
export function isDemo(): boolean {
  if (isFlagOn(env("DEMO_MODE"))) return true;
  return !(config.apiKey && config.tenantId && supabaseConfigured());
}
