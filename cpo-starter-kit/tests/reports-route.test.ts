import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetIvoraForTests } from "@/lib/server/ivora";
import { resetDemoCheckoutForTests } from "@/lib/server/checkout/demo-cookie";
import { resetDemoLiveForTests } from "@/lib/server/live/demo-cookie";
import type { Staff } from "@/lib/server/team/types";

// The export route checks the role on the server. The signed-in staff member is
// replaced here; the role rule itself (checkRole) is the real one.
const who = vi.hoisted(() => ({ staff: null as Staff | null }));
vi.mock("@/lib/server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/auth")>();
  return { ...real, currentStaff: async () => who.staff };
});

// Wraps the reports store so a test can see which reads a request made. The store
// behind it is the real (demo) one.
const spies = vi.hoisted(() => ({
  totals: vi.fn(),
  list: vi.fn(),
}));
vi.mock("@/lib/server/reports", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/reports")>();
  return {
    ...real,
    getReports: () => {
      const d = real.getReports();
      return {
        ...d,
        store: {
          ...d.store,
          totals: (...a: Parameters<typeof d.store.totals>) => {
            spies.totals(...a);
            return d.store.totals(...a);
          },
          list: (...a: Parameters<typeof d.store.list>) => {
            spies.list(...a);
            return d.store.list(...a);
          },
        },
      };
    },
  };
});

const { GET, HEAD } = await import("@/app/(staff)/reports/export/route");

const staff = (role: Staff["role"]): Staff => ({
  userId: "00000000-0000-4000-8000-0000000000a1",
  email: "someone@example.com",
  role,
  operatorId: "demo",
  operatorName: "Demo",
  demo: true,
});

describe("GET /reports/export", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.DEMO_MODE = "true";
    resetIvoraForTests();
    resetDemoLiveForTests();
    resetDemoCheckoutForTests();
    spies.totals.mockClear();
    spies.list.mockClear();
    vi.stubGlobal("fetch", () => {
      throw new Error("demo mode must not call fetch");
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...saved };
  });

  it("refuses without a signed-in staff member", async () => {
    who.staff = null;
    const res = await GET(new Request("http://localhost/reports/export"));
    expect(res.status).toBe(401);
  });

  it("streams the CSV to a viewer, as an attachment that is never cached", async () => {
    who.staff = staff("viewer");
    const res = await GET(
      new Request("http://localhost/reports/export?period=90d"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="sessions-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const text = await res.text();
    expect(text.startsWith("session_ref,session_type,status,")).toBe(true);
    expect(text.split("\r\n").length).toBeGreaterThan(20);
  });

  // Pins the export's contents: the columns, the rows and every figure for one fixed
  // demo query at a fixed clock. A change to the CSV shows up as a snapshot diff.
  it("exports the same CSV for a fixed demo query (snapshot)", async () => {
    who.staff = staff("viewer");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.parse("2026-11-01T12:00:00Z"));
      const res = await GET(
        new Request(
          "http://localhost/reports/export?period=custom&from=2026-10-01&to=2026-10-31&bucket=day",
        ),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toBe(
        'attachment; filename="sessions-2026-10-01-to-2026-10-31.csv"',
      );
      const text = await res.text();
      expect(text.split("\r\n").length).toBeGreaterThan(20);
      expect(text).toMatchSnapshot();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a staff member without a role", async () => {
    who.staff = { ...staff("viewer"), role: "none" as Staff["role"] };
    const res = await GET(new Request("http://localhost/reports/export"));
    expect(res.status).toBe(403);
  });

  it("refuses filters it can't read instead of exporting another period", async () => {
    who.staff = staff("viewer");
    const res = await GET(
      new Request(
        "http://localhost/reports/export?period=custom&from=2026-02-30&to=2026-03-01",
      ),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/Enter both dates/);
  });

  it("reads the session store on GET: the row count, then the pages", async () => {
    who.staff = staff("viewer");
    const res = await GET(
      new Request("http://localhost/reports/export?period=90d"),
    );
    await res.text();
    expect(spies.totals).toHaveBeenCalled();
    expect(spies.list).toHaveBeenCalled();
  });
});

describe("HEAD /reports/export", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.DEMO_MODE = "true";
    resetIvoraForTests();
    resetDemoLiveForTests();
    resetDemoCheckoutForTests();
    spies.totals.mockClear();
    spies.list.mockClear();
    vi.stubGlobal("fetch", () => {
      throw new Error("demo mode must not call fetch");
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...saved };
  });

  it("HEAD refuses like GET when signed out or without a role", async () => {
    who.staff = null;
    expect(
      (await HEAD(new Request("http://localhost/reports/export"))).status,
    ).toBe(401);
    who.staff = { ...staff("viewer"), role: "none" as Staff["role"] };
    expect(
      (await HEAD(new Request("http://localhost/reports/export"))).status,
    ).toBe(403);
  });

  it("HEAD answers 200 with GET's headers and generates no body", async () => {
    who.staff = staff("viewer");
    const url = "http://localhost/reports/export?period=90d";
    const get = await GET(new Request(url));
    const res = await HEAD(new Request(url));
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(await res.text()).toBe("");
    for (const h of [
      "content-type",
      "content-disposition",
      "cache-control",
      "x-content-type-options",
    ])
      expect(res.headers.get(h)).toBe(get.headers.get(h));
    await get.body?.cancel();
  });

  it("HEAD never reads the session store (no row count, no pages)", async () => {
    who.staff = staff("viewer");
    const res = await HEAD(
      new Request("http://localhost/reports/export?period=90d"),
    );
    expect(res.status).toBe(200);
    expect(spies.totals).not.toHaveBeenCalled();
    expect(spies.list).not.toHaveBeenCalled();
  });

  it("HEAD refuses filters it can't read with 400, like GET", async () => {
    who.staff = staff("viewer");
    const res = await HEAD(
      new Request(
        "http://localhost/reports/export?period=custom&from=2026-02-30&to=2026-03-01",
      ),
    );
    expect(res.status).toBe(400);
    expect(spies.totals).not.toHaveBeenCalled();
    expect(spies.list).not.toHaveBeenCalled();
  });
});
