import { isHostUser, type Member } from "./hosts";

/** The app's sections. Status changes to "ready" as each part of the kit lands. */
export interface Module {
  slug: string;
  href: `/${string}`;
  label: string;
  summary: string;
  status: "ready" | "coming-soon";
  /** Shown only when this module's switch resolves to on (see MODULE_DEFS). */
  optional?: ModuleKey;
}

export const MODULES: Module[] = [
  {
    slug: "overview",
    href: "/",
    label: "Overview",
    summary: "Your sites, chargers and recent sessions at a glance.",
    status: "ready",
  },
  {
    slug: "onboarding",
    href: "/onboarding",
    label: "Onboarding",
    summary:
      "Step-by-step setup: company details, your brand on the driver payment pages, and Stripe.",
    status: "ready",
  },
  {
    slug: "chargers",
    href: "/chargers",
    label: "Chargers",
    summary:
      "Add and test chargers, set their connection password and print QR stickers.",
    status: "ready",
  },
  {
    slug: "live",
    href: "/live",
    label: "Live",
    summary:
      "A map and list of chargers with live status, faults and sessions; start, stop, reset and unlock.",
    status: "ready",
  },
  {
    slug: "pricing",
    href: "/pricing",
    label: "Pricing",
    summary:
      "Tariffs per charger and connector: per-kWh, time-of-use, idle and session fees, free and private chargers.",
    status: "ready",
  },
  {
    slug: "reports",
    href: "/reports",
    label: "Reports",
    summary:
      "Sessions, energy, success rate and billed revenue over a period; a sessions table with CSV export; your Stripe payouts.",
    status: "ready",
  },
  {
    slug: "cards",
    href: "/cards",
    label: "Cards",
    summary:
      "RFID cards per driver or vehicle: add, import, block or expire them, with each card's sessions and energy.",
    status: "ready",
    optional: "fleet",
  },
  {
    slug: "team",
    href: "/team",
    label: "Team",
    summary: "Invite staff and choose what each person may do.",
    status: "ready",
  },
  {
    slug: "hosts",
    href: "/hosts",
    label: "Hosts",
    summary:
      "Site hosts (shops, hotels, car parks): their sites, their own logins and what each host may do.",
    status: "ready",
  },
  {
    slug: "settings",
    href: "/settings",
    label: "Settings",
    summary: "Company details, brand, card payments and roaming.",
    status: "ready",
  },
];

/** The sections a host user sees: their sites' network, and what their switches allow. */
const HOST_SECTIONS = ["overview", "live", "chargers", "reports"];

/**
 * The sections to show the signed-in user: optional ones only when their switch is on;
 * for a host user, their network's sections, Pricing with "edit prices" and Team with
 * "invite further users". Display only: every page checks access on the server.
 */
export function modulesFor(m: Member, switches: Switches): Module[] {
  const all = visibleModules(switches);
  if (!isHostUser(m)) return m.role === "host" ? [] : all;
  const p = m.host.permissions;
  return all.filter(
    (x) =>
      HOST_SECTIONS.includes(x.slug) ||
      (x.slug === "pricing" && p.editPrices) ||
      (x.slug === "team" && p.invite),
  );
}

/** The sections to show: optional ones only when their switch resolves to on. */
export function visibleModules(switches: Switches): Module[] {
  return MODULES.filter((m) => !m.optional || switches[m.optional]);
}

export function moduleBySlug(slug: string): Module {
  const m = MODULES.find((x) => x.slug === slug);
  if (!m) throw new Error(`Unknown module ${slug}`);
  return m;
}

// ---------------------------------------------------------------------------------
// Module switches (docs/modules.md): optional features an owner turns on or off.
// A switch hides screens and stops jobs. It is never a permission: the Ivora API key's
// scopes and the kit's staff roles still decide who may do what.
// ---------------------------------------------------------------------------------

/** The same list as the check constraint of cpo_operator_modules. */
export const MODULE_KEYS = [
  "network",
  "host_payouts",
  "fleet",
  "roaming",
  "status_emails",
  "remote_commands",
  "firmware",
  "promotions",
] as const;

export type ModuleKey = (typeof MODULE_KEYS)[number];

/** Whether each module is on, after the database, the environment and dependencies. */
export type Switches = Record<ModuleKey, boolean>;

export interface ModuleDef {
  key: ModuleKey;
  label: string;
  /** What it shows, for the Modules page. */
  shows: string;
  /** The environment variable that sets its starting state. */
  envVar: string;
  /** Another module that must be on for this one to be on. */
  requires?: ModuleKey;
  /** The Ivora API key scopes it needs. */
  scopes: string;
  /** What it adds to the operator's Ivora project, said before it is turned on. */
  ivoraWrites?: string;
  /**
   * What the module can't do or show. Shown on its card, and an owner confirms having
   * read it before the module is turned on (setModule refuses otherwise).
   */
  limits?: string;
  /** The kit role checks it keeps. */
  roles: string;
  /** What stays active when it is turned off. */
  staysActive: string;
}

/** Every module, in the order of docs/modules.md. Rewards are not offered at all. */
export const MODULE_DEFS: readonly ModuleDef[] = [
  {
    key: "network",
    label: "Site hosts",
    shows:
      "The Hosts page, host logins that see only their own sites, per-host switches, network fees, payout status and monthly statements.",
    envVar: "MODULE_NETWORK",
    scopes: "stations:read, stations:write (the site key), billing:read",
    ivoraWrites:
      "One metadata key, cpo_site_id (a random ID, no name), on the Ivora location of each site you assign to a host. Nothing else on the location changes.",
    limits:
      "A host user sees only what the kit can attribute to one of their sites: sessions and bills that started after the site's key was written to its Ivora location, commands sent from this app at their site, checkouts recorded for their host, and open faults. Hidden from them: anything from before the key was written or before a charger joined their site, RFID and roaming sessions at a site without a key, sessions still running from before the site was theirs, commands sent outside this app, and cleared faults. A charger moved between sites is noticed at the next settlement sweep, webhook event or page read. Operator staff always see everything. The key is readable by everyone with access to your Ivora project and is copied onto sessions and bills.",
    roles:
      "Owner and manager manage hosts; host users per their host's switches.",
    staysActive:
      "Host logins (kept, but refused: a host user can't sign in while it is off), hosts' connected Stripe accounts and the checkout's refusal of paid sessions at host sites.",
  },
  {
    key: "host_payouts",
    label: "Host payouts",
    shows:
      "Live direct charges: each host's own Stripe account is charged for sessions at its sites, with the network fee as the application fee.",
    envVar: "MODULE_HOST_PAYOUTS",
    requires: "network",
    scopes: "billing:read, billing:write, settlement:write, stations:control",
    roles:
      "Owner turns it on; owner and manager connect hosts and refund; host users read their own.",
    staysActive:
      "Payout sessions already started (they are finished and captured or released), and hosts' connected Stripe accounts.",
  },
  {
    key: "fleet",
    label: "Fleet and RFID cards",
    shows:
      "RFID cards per driver or vehicle: add, import, block or expire them, with each card's sessions and energy.",
    envVar: "MODULE_FLEET",
    scopes: "tokens:read, tokens:write, stations:read, billing:read",
    roles: "Everyone on the team reads; manager and owner change.",
    staysActive:
      "Cards that can still start a charge at your chargers. Blocking them needs the module on.",
  },
  {
    key: "roaming",
    label: "Roaming",
    shows:
      "Publish sites to Ivora's roaming partners, request your own party ID, and read the EVSE IDs.",
    envVar: "MODULE_ROAMING",
    scopes: "stations:read, stations:write",
    roles: "Manager and owner.",
    staysActive: "Anything already published to roaming partners.",
  },
  {
    key: "status_emails",
    label: "Station status emails",
    shows:
      "Email chosen staff, and host users whose host has the switch on, when a charger goes offline or faults.",
    envVar: "MODULE_STATUS_EMAILS",
    scopes: "stations:read (webhooks:write for the registration script only)",
    roles: "Manager and owner choose recipients.",
    staysActive:
      "Webhook registrations at Ivora (events are acknowledged and ignored).",
  },
  {
    key: "remote_commands",
    label: "Remote commands",
    shows:
      "Staff start, stop, reset, unlock and availability, and the chargers' remote start and stop test.",
    envVar: "MODULE_REMOTE_COMMANDS",
    scopes: "stations:control, tokens:read and tokens:write (the staff token)",
    roles:
      "Technician and above. Drivers' own start and stop at checkout stay on.",
    staysActive:
      "Driver checkout, which can still start and stop a paid session.",
  },
  {
    key: "firmware",
    label: "Firmware and diagnostics",
    shows:
      "Firmware update and diagnostics upload per charger, with the charger's reported status.",
    envVar: "MODULE_FIRMWARE",
    scopes: "stations:control",
    roles: "Manager and owner.",
    staysActive: "Updates and uploads already sent to chargers.",
  },
  {
    key: "promotions",
    label: "Promotions",
    shows:
      "Discounts on tariffs: percent off for listed cards, and merchant validation codes.",
    envVar: "MODULE_PROMOTIONS",
    scopes: "tariffs:write, billing:read, billing:write",
    roles: "Manager and owner.",
    staysActive: "Tariffs that already carry discounts keep applying them.",
  },
];

export function moduleDef(key: ModuleKey): ModuleDef {
  return MODULE_DEFS.find((d) => d.key === key)!;
}

export function isModuleKey(v: unknown): v is ModuleKey {
  return (
    typeof v === "string" && (MODULE_KEYS as readonly string[]).includes(v)
  );
}

export type EnvDefault = "on" | "off" | null;

/**
 * A MODULE_* value: on, 1, true or yes; off, 0, false or no (any case). Unset, empty
 * or "demo" (the deploy button's placeholder) means no default. Anything else is
 * ignored, and `invalid` lets the pages warn about it.
 */
export function parseModuleFlag(raw: string | undefined): {
  value: EnvDefault;
  invalid: boolean;
} {
  const v = raw?.trim().toLowerCase();
  if (!v || v === "demo") return { value: null, invalid: false };
  if (["on", "1", "true", "yes"].includes(v))
    return { value: "on", invalid: false };
  if (["off", "0", "false", "no"].includes(v))
    return { value: "off", invalid: false };
  return { value: null, invalid: true };
}

/** What the database stored for one operator, by module. */
export type StoredSwitches = Partial<Record<ModuleKey, boolean>>;
/** What the environment sets, by module. */
export type EnvDefaults = Partial<Record<ModuleKey, EnvDefault>>;

/**
 * Where each module's own state comes from, before dependencies: the stored row wins,
 * then the environment variable, then the built-in default (off).
 */
export function ownState(
  key: ModuleKey,
  stored: StoredSwitches,
  env: EnvDefaults,
): { on: boolean; from: "stored" | "env" | "default" } {
  const row = stored[key];
  if (row !== undefined) return { on: row, from: "stored" };
  const e = env[key];
  if (e) return { on: e === "on", from: "env" };
  return { on: false, from: "default" };
}

/**
 * The modules whose notice (their "Writes to Ivora" and "Limits", ModuleDef.ivoraWrites
 * and .limits) must be acknowledged by an owner or manager. The same list as the check
 * constraint of cpo_module_notices.
 */
export const NOTICE_MODULES = [
  "network",
] as const satisfies readonly ModuleKey[];

export const hasNotice = (key: ModuleKey): boolean =>
  (NOTICE_MODULES as readonly ModuleKey[]).includes(key);

/**
 * The modules that are on but whose notice no owner or manager of the operator has
 * acknowledged yet. That happens when the module was switched on without the Modules
 * page's tick box: by the upgrade (202611300001_modules.sql seeded Site hosts on for
 * every operator that existed then) or by its environment variable (MODULE_NETWORK=on).
 * Until it is acknowledged, staff see a banner with the notice and the module writes
 * nothing to Ivora (for Site hosts: no site key). It changes nobody's access.
 */
export function pendingNotices(
  switches: Switches,
  acknowledged: Iterable<ModuleKey>,
): ModuleKey[] {
  const done = new Set(acknowledged);
  return NOTICE_MODULES.filter((k) => switches[k] && !done.has(k));
}

/**
 * The resolved switches: each module's own state, then dependencies. A module whose
 * required module is off is off too, but its own row or variable is kept, so turning
 * the required one on again restores it.
 */
export function resolveSwitches(
  stored: StoredSwitches,
  env: EnvDefaults,
): Switches {
  const out = {} as Switches;
  const resolve = (key: ModuleKey): boolean => {
    if (key in out) return out[key];
    const need = moduleDef(key).requires;
    out[key] = ownState(key, stored, env).on && (!need || resolve(need));
    return out[key];
  };
  for (const key of MODULE_KEYS) resolve(key);
  return out;
}
