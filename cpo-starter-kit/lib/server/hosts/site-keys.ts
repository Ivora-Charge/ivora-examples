import "server-only";
import type { IvoraClient, Location, Metadata } from "../ivora/types";

// Attribution by site. Ivora copies a location's metadata onto every session and bill
// when it starts (`location_metadata`) and never changes that copy. So the kit gives
// each site its own key (cpo_sites.id: a random UUID, never a host's name or email,
// because metadata is readable by everyone with access to the project and is copied
// onto bills), writes it into the Ivora location's metadata as `cpo_site_id`, and shows
// a host user only the sessions and bills whose copy carries the key of one of their
// sites. A session at another site carries another key, or none, whatever the kit
// knew about the charger at the time.
//
// The key is written only when an owner or manager assigns a site to a host or asks
// for it on the Hosts page, never by a page view, and only to a location that carries
// no other `cpo_site_id`. Every other key in the location's metadata is left as it is:
// the kit sends only its own pair and Ivora merges it.

/** The kit's one key in an Ivora location's metadata. */
export const SITE_KEY = "cpo_site_id";

/** The site key in a metadata object (a location's, or a session's or bill's copy). */
export function siteKeyOf(m: Metadata | null | undefined): string | null {
  const v = m && typeof m === "object" ? m[SITE_KEY] : undefined;
  return typeof v === "string" && v !== "" ? v : null;
}

/** Demo mode: every sample site carries a key from the start; nothing is stored. */
export const demoSiteKey = (locationId: number) => `demo-site-${locationId}`;

/**
 * ok: the Ivora location carries the kit's key, and no other location does.
 * missing: the location carries no key yet.
 * conflict: it carries another key (another installation's, or one changed by hand),
 * or another location carries the same key (a copied location). Host users see no
 * sessions, bills, commands or checkouts of a site that is not ok.
 */
export type SiteKeyState = "ok" | "missing" | "conflict";

/** How many locations carry each key. */
function carriers(locations: Location[]): Map<string, number> {
  const n = new Map<string, number>();
  for (const l of locations) {
    const k = siteKeyOf(l.metadata);
    if (k) n.set(k, (n.get(k) ?? 0) + 1);
  }
  return n;
}

/**
 * The state of each of these sites: `keys` is the kit's key per location ID (no entry:
 * the kit has none for it), `locations` every location Ivora lists now. A site Ivora
 * does not list is left out.
 */
export function siteKeyStates(
  keys: Record<number, string | undefined>,
  locations: Location[],
): Map<number, SiteKeyState> {
  const count = carriers(locations);
  const out = new Map<number, SiteKeyState>();
  for (const l of locations) {
    const mine = keys[l.id] ?? null;
    const theirs = siteKeyOf(l.metadata);
    out.set(
      l.id,
      theirs === null
        ? "missing"
        : mine === null || theirs !== mine || (count.get(theirs) ?? 0) > 1
          ? "conflict"
          : "ok",
    );
  }
  return out;
}

/**
 * The sites in order among `keys`, with their key: what a host user's rows may be
 * attributed to. Everything else (no key in Ivora, another key, a key two locations
 * share) is left out, so its rows are hidden.
 */
export function sitesInOrder(
  keys: Record<number, string | undefined>,
  locations: Location[],
): Map<number, string> {
  const states = siteKeyStates(keys, locations);
  const out = new Map<number, string>();
  for (const [id, key] of Object.entries(keys)) {
    if (key && states.get(Number(id)) === "ok") out.set(Number(id), key);
  }
  return out;
}

/** Thrown when the location is not in the Ivora project (any more). */
export class SiteNotFound extends Error {
  constructor() {
    super("That site is not in your Ivora project. Reload the page.");
    this.name = "SiteNotFound";
  }
}

/**
 * Writes the kit's key into one Ivora location's metadata, unless it is there already.
 * `key` is the site's key from the kit's database (HostStore.ensureSite, which checks
 * the actor's role). Reads the locations first: a location that carries another key, or
 * whose key another location carries too, is left untouched ("conflict"). The write
 * sends only the one pair (Ivora merges it and keeps every other key), and the
 * location is read again after it: if another writer's key is there instead, that is a
 * conflict too.
 */
export async function writeSiteKey(
  ivora: Pick<
    IvoraClient,
    "listAllLocations" | "getLocation" | "mergeLocationMetadata"
  >,
  locationId: number,
  key: string,
  /** A new value for each attempt (see below). */
  attempt: string = Date.now().toString(36),
): Promise<SiteKeyState> {
  const all = (await ivora.listAllLocations()).data;
  if (!all.some((l) => l.id === locationId)) throw new SiteNotFound();
  const before = siteKeyStates({ [locationId]: key }, all).get(locationId);
  if (before !== "missing") return before ?? "missing";
  // Another location already carries this key: writing it here would make two.
  if (all.some((l) => l.id !== locationId && siteKeyOf(l.metadata) === key))
    return "conflict";
  // Setting the same pair twice is harmless, and a key removed by hand must be
  // writable again, so the Idempotency-Key is per attempt, not per site: Ivora answers
  // a replayed key with the current location without applying it.
  await ivora.mergeLocationMetadata(
    locationId,
    { [SITE_KEY]: key },
    `cpo-site-${key}-key-${attempt}`.slice(0, 128),
  );
  const after = siteKeyOf((await ivora.getLocation(locationId)).metadata);
  return after === key ? "ok" : after === null ? "missing" : "conflict";
}
