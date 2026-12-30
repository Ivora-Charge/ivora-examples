import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getIvora, resetIvoraForTests } from "@/lib/server/ivora";
import { stationName } from "@/lib/server/ivora/station-name";
import { loadOverview } from "@/lib/server/overview";
import { getLive } from "@/lib/server/live";
import { resetDemoLiveForTests } from "@/lib/server/live/demo-cookie";
import { loadLive, loadStation } from "@/lib/server/live/service";
import { notifyFault } from "@/lib/server/hosts/faults";
import type { HostStore } from "@/lib/server/hosts/types";
import type { Email } from "@/lib/server/mail";
import {
  loadStats,
  parseReportQuery,
  stationContext,
} from "@/lib/server/reports/service";
import type { Staff } from "@/lib/server/team/types";

// Ivora names a station registered with charger_id p<project id>-<charger_id>. The
// demo models that (project 9000), so every place that shows or e-mails a station's
// name must show the charger ID instead.
const API_PREFIX = /^p\d+-/;

const VARS = [
  "IVORA_API_KEY",
  "IVORA_TENANT_ID",
  "DEMO_MODE",
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
];

const tech: Staff = {
  userId: "00000000-0000-4000-8000-0000000000d1",
  email: "demo-tech@example.com",
  role: "technician",
  operatorId: "demo",
  operatorName: "Demo",
  demo: true,
};

describe("station display name (charger_id ?? name)", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    for (const k of VARS) delete process.env[k];
    resetIvoraForTests();
    resetDemoLiveForTests();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("demo mode must not call fetch");
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...saved };
  });

  it("prefers charger_id, and falls back to the name of a station registered by name", () => {
    expect(stationName({ name: "p42-CP-1", charger_id: "CP-1" })).toBe("CP-1");
    expect(stationName({ name: "LEGACY-1", charger_id: null })).toBe(
      "LEGACY-1",
    );
    expect(stationName({ name: "LEGACY-2" })).toBe("LEGACY-2");
  });

  it("the demo returns the API's name, p<project id>-<charger_id>", async () => {
    const stations = (await getIvora().listAllStations()).data;
    expect(stations.length).toBeGreaterThan(0);
    for (const s of stations) {
      expect(s.charger_id).toBeTruthy();
      expect(s.name).toBe(`p9000-${s.charger_id}`);
    }
  });

  it("Overview lists the plain charger ID", async () => {
    const r = await loadOverview(tech);
    if (!r.ok) throw new Error(r.error);
    const stations = (await getIvora().listAllStations()).data;
    expect(r.overview.stations.map((s) => s.name).sort()).toEqual(
      stations.map((s) => s.charger_id).sort(),
    );
    expect(r.overview.stations.some((s) => API_PREFIX.test(s.name))).toBe(
      false,
    );
  });

  it("Live shows the plain charger ID on sessions, faults, the site list and a charger's page", async () => {
    const d = getLive();
    const r = await loadLive(d, tech);
    if (!r.ok) throw new Error(r.error);
    expect(r.live.faults).toMatchObject([{ stationName: "DEMO-HARBOUR-02" }]);
    expect(r.live.sessions[0]).toMatchObject({
      stationName: "DEMO-HARBOUR-02",
    });
    const names = r.live.sites.flatMap((x) => x.stations.map((s) => s.name));
    expect(names).toContain("DEMO-HARBOUR-01");
    expect(names.some((n) => API_PREFIX.test(n))).toBe(false);
    const detail = await loadStation(d, tech, r.live.sessions[0].stationId);
    if (!detail.ok || !detail.detail) throw new Error("no station detail");
    expect(detail.detail.station.name).toBe("DEMO-HARBOUR-02");
  });

  it("the host fault e-mail names the charger by its charger ID", async () => {
    const ivora = getIvora();
    const station = (await ivora.listAllStations()).data[0];
    expect(station.name).toMatch(API_PREFIX);
    const sent: Email[] = [];
    const n = await notifyFault(
      {
        ivora,
        store: {
          faultRecipients: async () => [
            {
              userId: "00000000-0000-4000-8000-0000000000e1",
              email: "host@example.test",
              hostName: "Sample Host",
            },
          ],
        } as unknown as HostStore,
        mailer: {
          send: async (e) => {
            sent.push(e);
          },
        },
        appUrl: "https://cpo.example.test",
      },
      {
        id: "evt_1",
        type: "station.fault_opened",
        tenant_id: 42,
        station_id: station.id,
        data: { fault: { error_code: "GroundFailure" } },
      },
    );
    expect(n).toBe(1);
    expect(sent[0].subject).toBe(`Fault on ${station.charger_id}`);
    expect(sent[0].text).toContain(`${station.charger_id}, at a site of`);
    expect(sent[0].text).not.toContain(station.name);
    expect(sent[0].html).not.toContain(station.name);
  });

  it("Reports' top chargers show the charger ID, not Ivora's top-list name", async () => {
    const ivora = getIvora();
    const [stations, locations] = await Promise.all([
      ivora.listAllStations(),
      ivora.listAllLocations(),
    ]);
    const { query } = parseReportQuery({ get: () => null }, "UTC", Date.now());
    const raw = await loadStats(ivora, query);
    if (!raw.ok) throw new Error(raw.error);
    // Ivora's own list carries the API name.
    expect(raw.stats.top_stations.length).toBeGreaterThan(0);
    expect(raw.stats.top_stations[0].name).toMatch(API_PREFIX);
    const shown = await loadStats(
      ivora,
      query,
      stationContext(stations.data, locations.data, "UTC"),
    );
    if (!shown.ok) throw new Error(shown.error);
    for (const x of shown.stats.top_stations) {
      expect(x.name).not.toMatch(API_PREFIX);
      expect(x.name).toBe(
        stations.data.find((s) => s.id === x.station_id)?.charger_id,
      );
    }
  });
});
