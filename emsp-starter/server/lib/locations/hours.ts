import { dateTimeMs, type Hours } from "@/lib/ocpi/locations";

/**
 * Weekday (1 is Monday, as in OCPI) and minutes since midnight at `now` in `timeZone`.
 * An unknown time zone falls back to this machine's own clock, as the driver app's
 * isOpenAt falls back to the device's.
 */
function localTime(now: Date, timeZone: string) {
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
    return {
      weekday: ((now.getDay() + 6) % 7) + 1,
      minutes: now.getHours() * 60 + now.getMinutes(),
    };
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return {
    weekday:
      ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(
        get("weekday"),
      ) + 1,
    minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")),
  };
}

const mins = (hhmm: string) => {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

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
 * opening times. Same rules as the driver app's isOpenAt: exceptional closings first,
 * then exceptional openings, then 24/7, then the regular hours; a period may run past
 * midnight; an end of 00:00 means midnight; an unknown time zone uses the local clock.
 */
export function isOpenAt(
  opening: Hours | undefined,
  timeZone: string,
  now: Date,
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
    return (
      (h.weekday === weekday && minutes >= begin) ||
      (h.weekday === yesterday && minutes < end)
    );
  });
}
