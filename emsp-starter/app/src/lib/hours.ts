import type { LocationSummary, OpeningTimes } from "./types";

/** Weekday (1 is Monday, as in OCPI) and minutes since midnight at `now` in `timeZone`. */
export function localTime(
  now: Date,
  timeZone: string,
): { weekday: number; minutes: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
  } catch {
    // An unknown time zone: the device's own clock is the best guess.
    return {
      weekday: ((now.getDay() + 6) % 7) + 1,
      minutes: now.getHours() * 60 + now.getMinutes(),
    };
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekday =
    ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(get("weekday")) +
    1;
  return {
    weekday,
    minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")),
  };
}

const mins = (hhmm: string) => {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

/** An OCPI DateTime in milliseconds; one without a zone is UTC. NaN when unreadable. */
const dateTimeMs = (value: string) =>
  Date.parse(/(Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value}Z`);

const within = (
  now: Date,
  ranges?: { period_begin: string; period_end: string }[],
) =>
  (ranges ?? []).some(
    (r) =>
      dateTimeMs(r.period_begin) <= now.getTime() &&
      now.getTime() < dateTimeMs(r.period_end),
  );

/**
 * Whether a location is open at `now`: true, false, or undefined when it publishes no
 * opening times (OCPI leaves that unknown; the app does not hide such places).
 * A period may run past midnight (22:00 to 06:00); an end of 00:00 means midnight.
 */
export function isOpenAt(
  opening: OpeningTimes | undefined,
  timeZone: string,
  now = new Date(),
): boolean | undefined {
  if (!opening) return undefined;
  if (within(now, opening.exceptional_closings)) return false;
  if (within(now, opening.exceptional_openings)) return true;
  if (opening.twentyfourseven) return true;
  const { weekday, minutes } = localTime(now, timeZone);
  const yesterday = weekday === 1 ? 7 : weekday - 1;
  return (opening.regular_hours ?? []).some((h) => {
    const begin = mins(h.period_begin);
    let end = mins(h.period_end);
    if (Number.isNaN(begin) || Number.isNaN(end)) return false;
    if (end === 0) end = 24 * 60;
    if (end > begin)
      return h.weekday === weekday && minutes >= begin && minutes < end;
    // Past midnight: the evening of its own day, or the early hours of the next.
    return (
      (h.weekday === weekday && minutes >= begin) ||
      (h.weekday === yesterday && minutes < end)
    );
  });
}

/**
 * What a driver is told about a place at `now`: open, closed, or closed while a charge
 * in progress can continue past closing time (OCPI `charging_when_closed` is true; it
 * does not mean a driver can arrive and start). Undefined when the hours are unknown.
 * An exceptional closing is always plain "closed", whatever the flag. The "Open now"
 * filter hides both closed states.
 */
export type OpenState = "open" | "closed" | "closedCanCharge";

export function openState(
  place: Pick<
    LocationSummary,
    "opening_times" | "time_zone" | "charging_when_closed" | "open_now"
  >,
  now = new Date(),
): OpenState | undefined {
  // A place whose members keep different hours has none of its own: the server says.
  if (place.opening_times === undefined && place.open_now !== undefined)
    return place.open_now ? "open" : "closed";
  const open = isOpenAt(place.opening_times, place.time_zone, now);
  if (open === undefined) return undefined;
  if (open) return "open";
  if (within(now, place.opening_times?.exceptional_closings)) return "closed";
  return place.charging_when_closed === true ? "closedCanCharge" : "closed";
}

export type HoursRow = {
  /** First and last weekday of a run of days with the same hours (1 is Monday). */
  from: number;
  to: number;
  /** Empty: closed. */
  periods: { begin: string; end: string }[];
};

/** Regular hours as rows, days with the same hours grouped: "Mon–Sat 07:00–23:00", "Sun closed". */
export function hoursRows(opening: OpeningTimes | undefined): HoursRow[] {
  if (!opening || opening.twentyfourseven) return [];
  const byDay = [1, 2, 3, 4, 5, 6, 7].map((d) =>
    (opening.regular_hours ?? [])
      .filter((h) => h.weekday === d)
      .map((h) => ({ begin: h.period_begin, end: h.period_end }))
      .sort((a, b) => a.begin.localeCompare(b.begin)),
  );
  const rows: HoursRow[] = [];
  byDay.forEach((periods, i) => {
    const last = rows.at(-1);
    if (last && JSON.stringify(last.periods) === JSON.stringify(periods))
      last.to = i + 1;
    else rows.push({ from: i + 1, to: i + 1, periods });
  });
  return rows;
}

/** An exceptional opening or closing, its ends in milliseconds. */
export type ExceptionalHours = { open: boolean; begin: number; end: number };

/** At most this many exceptional periods are listed. */
export const MAX_EXCEPTIONS = 5;

/**
 * The exceptional openings and closings that are not over at `now` (one in progress is
 * included) and begin within the next 12 months, soonest first: at most
 * `MAX_EXCEPTIONS` of them. Unreadable and empty periods are left out, and a period
 * sent twice is listed once.
 */
export function upcomingExceptions(
  opening: OpeningTimes | undefined,
  now = new Date(),
): ExceptionalHours[] {
  const horizon = new Date(now);
  horizon.setUTCFullYear(horizon.getUTCFullYear() + 1);
  const read = (ranges: OpeningTimes["exceptional_openings"], open: boolean) =>
    (ranges ?? []).map((r) => ({
      open,
      begin: dateTimeMs(r.period_begin),
      end: dateTimeMs(r.period_end),
    }));
  const seen = new Set<string>();
  return [
    ...read(opening?.exceptional_closings, false),
    ...read(opening?.exceptional_openings, true),
  ]
    .filter(
      (p) =>
        p.begin < p.end && now.getTime() < p.end && p.begin < horizon.getTime(),
    )
    .sort((a, b) => a.begin - b.begin || a.end - b.end)
    .filter((p) => {
      const key = `${p.open} ${p.begin} ${p.end}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_EXCEPTIONS);
}
