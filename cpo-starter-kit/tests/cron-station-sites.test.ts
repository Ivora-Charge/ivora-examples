import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The settlement sweep also records where every charger is now, so a charger that
// moved between two hosts' sites is noticed without anyone opening a page (SQD-236).
// The route is the real one; what it calls is replaced. The record itself is tested on
// a real Postgres in station-moves.test.ts.

const calls = vi.hoisted(() => ({
  order: [] as string[],
  deadline: null as number | null,
  fail: false,
}));
vi.mock("@/lib/server/checkout", () => ({
  getCheckout: () => ({}),
  settleOpenCheckouts: async () => {
    calls.order.push("settle");
    return 3;
  },
}));
vi.mock("@/lib/server/hosts/station-watch", () => ({
  getStationWatch: () => ({}),
  recordAllStationSites: async (_d: unknown, o: { deadline?: number }) => {
    calls.order.push("station sites");
    calls.deadline = o.deadline ?? null;
    if (calls.fail) throw new Error("no database");
    return { stations: 4, truncated: false };
  },
}));
vi.mock("@/lib/server/reports", () => ({
  getReports: () => ({}),
  refreshReportRecords: async () => {
    calls.order.push("reports");
    return { details: 0, payments: 0 };
  },
}));
vi.mock("@/lib/server/fleet", () => ({
  getFleet: () => ({}),
  refreshCardSessions: async () => null,
}));
vi.mock("@/lib/server/modules", () => ({
  moduleOnForSweep: async () => false,
}));

const SECRET = "test-cron-secret-0123456789abcdef-not-real";

describe("the settlement sweep records the chargers' sites", () => {
  const saved = { ...process.env };
  let GET: (req: Request) => Promise<Response>;
  beforeEach(async () => {
    Object.assign(process.env, {
      IVORA_API_KEY: "test-key-not-real",
      IVORA_TENANT_ID: "42",
      SUPABASE_URL: "https://supabase.example.test",
      SUPABASE_ANON_KEY: "test-anon",
      SUPABASE_SERVICE_ROLE_KEY: "test-service",
      CRON_SECRET: SECRET,
    });
    delete process.env.DEMO_MODE;
    calls.order = [];
    calls.deadline = null;
    calls.fail = false;
    ({ GET } = await import("@/app/api/cron/settle/route"));
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  const run = (authorization?: string) =>
    GET(
      new Request("https://ops.example.test/api/cron/settle", {
        headers: authorization ? { authorization } : {},
      }),
    );

  it("after settlement, on every authorized run, inside the sweep's time", async () => {
    const before = Date.now();
    const r = await run(`Bearer ${SECRET}`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      ok: true,
      checked: 3,
      stationSites: { stations: 4, truncated: false },
    });
    expect(calls.order).toEqual(["settle", "station sites", "reports"]);
    // The station list read ends well inside the route's 60 seconds.
    expect(calls.deadline).toBeGreaterThan(before);
    expect(calls.deadline).toBeLessThanOrEqual(Date.now() + 40_000);
  });

  it("needs the same secret as settlement: nothing is read or recorded without it", async () => {
    expect((await run()).status).toBe(401);
    expect((await run("Bearer wrong")).status).toBe(401);
    expect(calls.order).toEqual([]);
  });

  it("does nothing in demo mode", async () => {
    process.env.DEMO_MODE = "true";
    expect((await run(`Bearer ${SECRET}`)).status).toBe(404);
    expect(calls.order).toEqual([]);
  });

  it("a record that can't be written never stops the sweep", async () => {
    calls.fail = true;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await run(`Bearer ${SECRET}`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      ok: true,
      checked: 3,
      stationSites: null,
    });
    expect(calls.order).toEqual(["settle", "station sites", "reports"]);
    // The log line has the error's name only.
    expect(JSON.stringify(log.mock.calls)).not.toContain("no database");
    log.mockRestore();
  });
});
