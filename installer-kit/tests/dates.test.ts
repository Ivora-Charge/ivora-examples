import { describe, expect, it } from "vitest";
import { formatDate, formatDateTime, timeZoneOr } from "@/lib/dates";

describe("dates for people", () => {
  it("formats a stored timestamp in a time zone", () => {
    const iso = "2026-12-11T16:42:28.000Z";
    expect(formatDateTime(iso, "UTC")).toBe("Dec 11, 2026, 4:42 PM UTC");
    expect(formatDateTime(iso, "America/Toronto")).toBe(
      "Dec 11, 2026, 11:42 AM EST",
    );
    expect(formatDate(iso, "UTC")).toBe("Dec 11, 2026");
  });

  it("uses the local day, which can differ from the UTC one", () => {
    expect(formatDate("2026-12-12T03:00:00Z", "America/Vancouver")).toBe(
      "Dec 11, 2026",
    );
  });

  it("returns an unreadable value as it is", () => {
    expect(formatDateTime("not a date", "UTC")).toBe("not a date");
  });

  it("falls back to UTC for a missing or unknown time zone", () => {
    expect(timeZoneOr(null)).toBe("UTC");
    expect(timeZoneOr("")).toBe("UTC");
    expect(timeZoneOr("Mars/Olympus")).toBe("UTC");
    expect(timeZoneOr("Europe/Paris")).toBe("Europe/Paris");
  });
});
