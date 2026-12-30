// Stored timestamps are ISO 8601 in UTC; these format them for people.

/** The IANA time zone if Intl knows it, else UTC. */
export function timeZoneOr(timeZone: string | null | undefined): string {
  if (!timeZone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

function format(
  iso: string | Date,
  options: Intl.DateTimeFormatOptions,
): string {
  const date = new Date(iso);
  // Show an unreadable value as it is rather than fail the page or the report.
  if (Number.isNaN(date.getTime())) return String(iso);
  return (
    new Intl.DateTimeFormat("en-US", options)
      .format(date)
      // Some ICU versions put no-break spaces here; the PDF fonts lack U+202F.
      .replace(/[\u00a0\u2009\u202f]/g, " ")
  );
}

/** "Dec 11, 2026". Without a time zone, the runtime's own (the browser's). */
export function formatDate(iso: string | Date, timeZone?: string): string {
  return format(iso, {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone,
  });
}

/** "Dec 11, 2026, 11:42 AM EST". */
export function formatDateTime(iso: string | Date, timeZone?: string): string {
  return format(iso, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone,
  });
}
