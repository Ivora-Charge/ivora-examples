import "server-only";
import type { HostFilter } from "@/lib/hosts";
import { HOST_ROLE } from "@/lib/roles";
import { IvoraError, type IvoraClient } from "./ivora";
import type {
  SeenStation,
  StationSite,
  StationSiteStore,
} from "./hosts/station-sites";
import { siteKeyOf, sitesInOrder } from "./hosts/site-keys";
import type { SiteAssignment } from "./hosts/types";
import type { Staff } from "./team/types";

// Network mode: which sites the signed-in user sees. Every charger stays in the
// operator's one Ivora project, so a host user's view is the operator's Ivora client
// narrowed to the sites of their host, which the server read from the kit's database.
// Station and location IDs from a browser are never trusted: a read or command on a
// station outside the scope answers 404, as if it did not exist.

/** A set of sites (Ivora location IDs). */
export interface SiteScope {
  /** True for a site in the scope. A station without a site is the operator's own. */
  allows(locationId: number | null | undefined): boolean;
}

/** Exactly these sites. */
export const sitesScope = (ids: Iterable<number>): SiteScope => {
  const set = new Set(ids);
  return { allows: (id) => typeof id === "number" && set.has(id) };
};

/** Every site except these (the operator's own sites: none of a host's). */
const exceptScope = (ids: Iterable<number>): SiteScope => {
  const set = new Set(ids);
  return { allows: (id) => typeof id !== "number" || !set.has(id) };
};

/**
 * The host filter of an operator page as a scope: null for every site (no filter),
 * the operator's own sites, or one host's sites.
 */
export function filterScope(
  f: HostFilter,
  sites: SiteAssignment[],
): SiteScope | null {
  if (f.kind === "all") return null;
  if (f.kind === "own") return exceptScope(sites.map((s) => s.locationId));
  return sitesScope(
    sites.filter((s) => s.hostId === f.hostId).map((s) => s.locationId),
  );
}

/** A host user's scope: their host's sites. Null for operator staff (every site). */
export function staffScope(staff: Staff): SiteScope | null {
  if (staff.role !== HOST_ROLE) return null;
  // A host user always has a host here (staffForUser refuses one without); if not,
  // they see nothing.
  return sitesScope(staff.host?.siteIds ?? []);
}

/**
 * A host user's start time (ms) per charger: the later of when the charger's site was
 * assigned to their host and when the charger joined that site (`joined`, as the kit
 * recorded it: see hosts/station-sites.ts). Null for operator staff only: a host user
 * always gets a map, and a charger it has no entry for shows no history (see
 * afterSince). That is every charger without an assignment time, without a record, or
 * recorded at another site than the one it is at now.
 */
export function stationSinceOf(
  staff: Staff,
  stations: SeenStation[],
  joined: Record<number, StationSite>,
): Record<number, number> | null {
  if (staff.role !== HOST_ROLE) return null;
  const since = staff.host?.siteSince ?? {};
  const out: Record<number, number> = {};
  for (const s of stations) {
    if (typeof s.location_id !== "number") continue;
    const assigned = Date.parse(since[s.location_id]);
    const j = joined[s.id];
    if (!j || j.locationId !== s.location_id) continue;
    const at = Math.max(assigned, j.sinceMs);
    if (Number.isFinite(at)) out[s.id] = at;
  }
  return out;
}

/**
 * Records where these chargers are now and answers a host user's start per charger
 * (stationSinceOf); null for operator staff, whose view has no start. Every staff page
 * that lists chargers calls it, also for operator staff, so a move is recorded soon
 * after it happens whoever looks first.
 *
 * Fail closed for a host user: without the store, or when it can't be read or written,
 * they see no history at all. For operator staff the record is best effort and a
 * failure changes nothing they see.
 */
export async function observeStationSince(
  d: { stationSites?: StationSiteStore },
  staff: Staff,
  stations: SeenStation[],
): Promise<Record<number, number> | null> {
  const host = staff.role === HOST_ROLE;
  let joined: Record<number, StationSite> = {};
  try {
    if (d.stationSites)
      joined = await d.stationSites.observe(staff.operatorId, stations);
    else if (host)
      console.error("cpo-starter-kit: no station site store; history hidden");
  } catch (e) {
    console.error(
      "cpo-starter-kit: station sites not recorded:",
      e instanceof Error ? e.message : "error",
    );
  }
  return stationSinceOf(staff, stations, joined);
}

/**
 * Whether something dated `at` on this charger is in a host user's history: from its
 * start in `since` on. No map (operator staff): everything. A charger without an
 * entry, or a time that can't be read, is left out.
 */
export function afterSince(
  since: Record<number, number> | null,
  stationId: number | null | undefined,
  at: string | null | undefined,
): boolean {
  if (!since) return true;
  const start = typeof stationId === "number" ? since[stationId] : undefined;
  if (start === undefined) return false;
  const t = Date.parse(at ?? "");
  return Number.isFinite(t) && t >= start;
}

const outOfScope = () =>
  new IvoraError(404, "not_found", "Not found.", undefined, undefined, {
    scope: "site",
  });

const refused = (method: string) =>
  new IvoraError(
    403,
    "not_in_scope",
    `This is not available to host users (${method}).`,
  );

/** Marks a narrowed client, so the same scope is not applied twice. */
const SCOPED = Symbol("cpo-scoped");
/** A host user's client: its sites in order (see hostSitesOf). */
const HOST_SITES = Symbol("cpo-host-sites");

/** A host user's client: the session tracker's reader (see trackerIvora). */
const TRACKER = Symbol("cpo-tracker");

/**
 * The client the session tracker reads with (lib/server/live/active.ts). The tracker
 * fills the kit's own table of running sessions, which every viewer shares and which
 * records each session's site key; what a host user is shown from it is filtered by
 * that key afterwards (atHostSite). So for a host user this is their client without
 * the site-key filter: still only chargers at their sites, and only the three session
 * reads. For anyone else it is the client itself. Never show its rows directly.
 */
export function trackerIvora(c: IvoraClient): IvoraClient {
  const t = (c as unknown as Record<symbol, unknown>)[TRACKER];
  return (t as IvoraClient | undefined) ?? c;
}

/**
 * A host user's sites whose rows may be shown: location ID to site key, for the sites
 * whose Ivora location carries the kit's key now (hosts/site-keys.ts).
 */
export type HostSites = Map<number, string>;

/**
 * The sites in order of a host user's client, read once per client; null for operator
 * staff (no site filter). The kit's own rows (commands, tracked sessions, checkouts)
 * are filtered with it, as the client filters Ivora's sessions and bills.
 */
export function hostSitesOf(c: IvoraClient): Promise<HostSites> | null {
  const f = (c as unknown as Record<symbol, unknown>)[HOST_SITES];
  return typeof f === "function" ? (f as () => Promise<HostSites>)() : null;
}

/**
 * Whether a row attributed to the site key `key` is in a host user's view. No sites
 * (operator staff): everything. A row without a key is never a host user's.
 */
export function atHostSite(
  sites: HostSites | null,
  key: string | null | undefined,
): boolean {
  if (!sites) return true;
  if (!key) return false;
  for (const k of sites.values()) if (k === key) return true;
  return false;
}

/**
 * The client narrowed to `scope`. List reads return only what is in it; a read or
 * command on one station, transaction or bill outside it answers 404.
 *
 * `strict` (host users): every other method is refused, so a module that was not
 * written for hosts can't reach the rest of the project through this client, and the
 * project-wide figures (`GET /stats`, which has no site filter) are refused too.
 * Without it (an operator's host filter, a display choice), other methods pass through.
 *
 * `siteKeys` (host users: the kit's key per site of their host): sessions and bills
 * are shown only when the copy of the location's metadata they carry
 * (`location_metadata.cpo_site_id`) is the key of one of those sites, and that site's
 * Ivora location still carries it. A row without the key, or with another site's, is
 * hidden: a session the charger had at another site, an RFID or roaming session at a
 * site without a key, anything from before the key was written. This is on top of the
 * charger being at one of their sites now. Strict without `siteKeys` shows none.
 */
export function scopedIvora(
  inner: IvoraClient,
  scope: SiteScope,
  strict: boolean,
  siteKeys?: Record<number, string> | null,
  /** Internal: the tracker's reader of a strict client (trackerIvora). */
  tracker = false,
): IvoraClient {
  /** Sessions and bills are filtered by the site key they carry. */
  const byKey = strict && !tracker;
  let reader: IvoraClient | null = null;
  let inOrder: Promise<HostSites> | null = null;
  /** The host's sites in order, read once per client (one request). */
  const hostSites = (): Promise<HostSites> =>
    (inOrder ??= inner.listAllLocations().then((l) => {
      const mine = Object.fromEntries(
        Object.entries(siteKeys ?? {}).filter(([id]) =>
          scope.allows(Number(id)),
        ),
      );
      return sitesInOrder(mine, l.data);
    }));
  /** A session or bill a host user may see, by the site key it carries. */
  const attributed = async (row: {
    location_metadata?: Record<string, string> | null;
  }) =>
    !byKey || atHostSite(await hostSites(), siteKeyOf(row.location_metadata));
  const onlyAttributed = async <
    T extends { location_metadata?: Record<string, string> | null },
  >(
    rows: T[],
  ): Promise<T[]> => {
    if (!byKey) return rows;
    const sites = await hostSites();
    return rows.filter((r) =>
      atHostSite(sites, siteKeyOf(r.location_metadata)),
    );
  };
  let allowed: Promise<Set<number>> | null = null;
  /** The stations in scope, read once per client (one request). */
  const stations = () =>
    (allowed ??= inner
      .listAllStations()
      .then(
        (l) =>
          new Set(
            l.data.filter((s) => scope.allows(s.location_id)).map((s) => s.id),
          ),
      ));
  const inScope = async (stationId: number | null | undefined) =>
    typeof stationId === "number" && (await stations()).has(stationId);
  const assertStation = async (stationId: number) => {
    if (!(await inScope(stationId))) throw outOfScope();
  };

  const own: Partial<IvoraClient> = {
    async listLocations(o) {
      return (await inner.listLocations(o)).filter((l) => scope.allows(l.id));
    },
    async listAllLocations() {
      const l = await inner.listAllLocations();
      return { ...l, data: l.data.filter((x) => scope.allows(x.id)) };
    },
    async listStations(o) {
      return (await inner.listStations(o)).filter((s) =>
        scope.allows(s.location_id),
      );
    },
    async listAllStations(limits) {
      const l = await inner.listAllStations(limits);
      return { ...l, data: l.data.filter((s) => scope.allows(s.location_id)) };
    },
    async getStation(stationId) {
      // Read fresh: the station's site decides, as Ivora reports it now.
      const s = await inner.getStation(stationId);
      if (!scope.allows(s.location_id)) throw outOfScope();
      return s;
    },
    async sendCommand(stationId, command, key) {
      const s = await inner.getStation(stationId);
      if (!scope.allows(s.location_id)) throw outOfScope();
      return inner.sendCommand(stationId, command, key);
    },
    async listFaults(stationId, o) {
      await assertStation(stationId);
      return inner.listFaults(stationId, o);
    },
    async listTransactions(o = {}) {
      if (o.station_id != null) {
        await assertStation(o.station_id);
        return onlyAttributed(await inner.listTransactions(o));
      }
      const ok = await stations();
      return onlyAttributed(
        (await inner.listTransactions(o)).filter(
          (t) => t.station_id != null && ok.has(t.station_id),
        ),
      );
    },
    async listTransactionsAfter(o, limits) {
      // Pages by transaction ID with a short page as the end: it can't be filtered by
      // site without breaking that, and no host screen uses it.
      if (strict) throw refused("listTransactionsAfter");
      await assertStation(o.station_id);
      return inner.listTransactionsAfter(o, limits);
    },
    async listSessions(q, limits) {
      if (q.station_id != null) await assertStation(q.station_id);
      const page = await inner.listSessions(q, limits);
      const ok = q.station_id != null ? null : await stations();
      return {
        ...page,
        // The page's size before the filters tells whether it was the last one.
        unfiltered: page.unfiltered ?? page.data.length,
        data: await onlyAttributed(
          ok
            ? page.data.filter(
                (t) => t.station_id != null && ok.has(t.station_id),
              )
            : page.data,
        ),
      };
    },
    async listBills(q, limits) {
      if (q.station_id != null) await assertStation(q.station_id);
      const page = await inner.listBills(q, limits);
      const ok = q.station_id != null ? null : await stations();
      return {
        ...page,
        data: await onlyAttributed(
          ok ? page.data.filter((b) => ok.has(b.station_id)) : page.data,
        ),
      };
    },
    async getTransaction(transactionId, limits) {
      const t = await inner.getTransaction(transactionId, limits);
      // Not a 404: session tracking reads a 404 as "Ivora no longer has it" and
      // forgets the session (lib/server/live/active.ts), which must never follow from
      // a host user's view.
      if (!(await inScope(t.station_id)) || !(await attributed(t)))
        throw refused("getTransaction");
      return t;
    },
  };

  // Host users also use these, on records the kit already scoped: an operation of a
  // command on one of their chargers, and the operator's staff token for a remote
  // start (looked up and registered once per operator).
  const passStrict = new Set<keyof IvoraClient>([
    "getOperation",
    "findToken",
    "createToken",
  ]);
  const trackerReads = new Set<PropertyKey>([
    "listSessions",
    "listTransactions",
    "getTransaction",
  ]);

  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === SCOPED) return strict;
      if (prop === HOST_SITES) return byKey ? hostSites : undefined;
      if (prop === TRACKER)
        return byKey
          ? (reader ??= scopedIvora(inner, scope, true, siteKeys, true))
          : undefined;
      const v = Reflect.get(target, prop, receiver);
      if (tracker && typeof v === "function" && !trackerReads.has(prop))
        return () => Promise.reject(refused(String(prop)));
      if (prop in own) return own[prop as keyof typeof own];
      if (typeof v !== "function") return v;
      if (!strict || passStrict.has(prop as keyof IvoraClient))
        return v.bind(target);
      return () => Promise.reject(refused(String(prop)));
    },
  });
}

/** True when the client is already narrowed strictly (by forStaff). */
export const isScoped = (c: IvoraClient) =>
  Boolean((c as unknown as Record<symbol, unknown>)[SCOPED]);

/**
 * The service dependencies as `staff` may use them: unchanged for operator staff,
 * the Ivora client narrowed (strictly) to their host's sites for a host user. Every
 * service that reads or acts on the network applies this first, whatever page or
 * route called it, so a host user's scope never depends on a page hiding a link.
 */
export function forStaff<D extends { ivora: IvoraClient }>(
  d: D,
  staff: Staff,
): D {
  const scope = staffScope(staff);
  if (!scope || isScoped(d.ivora)) return d;
  return {
    ...d,
    ivora: scopedIvora(d.ivora, scope, true, staff.host?.siteKeys ?? {}),
  };
}

/** An operator's host filter, applied to the dependencies (display only). */
export function withFilter<D extends { ivora: IvoraClient }>(
  d: D,
  scope: SiteScope | null,
): D {
  if (!scope) return d;
  return { ...d, ivora: scopedIvora(d.ivora, scope, false) };
}

/**
 * The dependencies and scope a service reads with: a host user's own sites (strict,
 * whatever filter was asked for), else the operator's filter, else everything.
 */
export function narrow<D extends { ivora: IvoraClient }>(
  d: D,
  staff: Staff,
  filter: SiteScope | null = null,
): { d: D; scope: SiteScope | null } {
  const own = staffScope(staff);
  if (own) return { d: forStaff(d, staff), scope: own };
  return { d: withFilter(d, filter), scope: filter };
}
