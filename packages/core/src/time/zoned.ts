// Zoned date/time helpers built on Intl only (no tz library).
// A "local date" is a `YYYY-MM-DD` string interpreted in an IANA time zone.

const formatters = new Map<string, Intl.DateTimeFormat>();
const dayMs = 86_400_000;

/** Throws `RangeError` for an unknown time zone (Intl's behaviour). */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function wallClock(instant: Date, timeZone: string): WallClock {
  if (Number.isNaN(instant.getTime())) throw new RangeError("Invalid Date");
  const out: WallClock = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const p of formatterFor(timeZone).formatToParts(instant)) {
    if (p.type in out) out[p.type as keyof WallClock] = Number(p.value);
  }
  return out;
}

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/** Offset (local - UTC) in ms at the given instant, at whole-second resolution. */
function offsetMs(instant: Date, timeZone: string): number {
  const w = wallClock(instant, timeZone);
  // setUTCFullYear avoids Date.UTC interpreting local years 0–99 as 1900–1999.
  const asUtc = new Date(0);
  asUtc.setUTCFullYear(w.year, w.month - 1, w.day);
  asUtc.setUTCHours(w.hour, w.minute, w.second);
  return asUtc.getTime() - Math.floor(instant.getTime() / 1000) * 1000;
}

function parseLocalDate(localDate: string): { y: number; m: number; d: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  if (!match) throw new RangeError(`Invalid local date (expected YYYY-MM-DD): ${localDate}`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    throw new RangeError(`Invalid local date: ${localDate}`);
  }
  return { y, m, d };
}

/** The calendar date (`YYYY-MM-DD`) of `instant` in `timeZone`. */
export function toLocalDate(instant: Date, timeZone: string): string {
  const w = wallClock(instant, timeZone);
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}`;
}

/**
 * The first instant of the local date in `timeZone`. If midnight repeats, use
 * the earlier occurrence; if it is skipped, use the transition instant. An
 * entirely skipped date has the same boundary as the first date after the gap.
 */
export function startOfLocalDay(localDate: string, timeZone: string): Date {
  return localInstant(localDate, timeZone, 0);
}

/**
 * Resolve a wall-clock minute to an instant. Use the earlier occurrence of a
 * repeated minute, or the transition instant if the requested minute is skipped.
 */
export function localInstant(localDate: string, timeZone: string, minuteOfDay: number): Date {
  const { y, m, d } = parseLocalDate(localDate);
  const wall = Date.UTC(y, m - 1, d, Math.floor(minuteOfDay / 60), minuteOfDay % 60);
  // The instant falls within a day of its UTC wall-time representation. Sample
  // both sides to get the offsets on either side of any nearby IANA transition.
  const before = offsetMs(new Date(wall - dayMs), timeZone);
  const after = offsetMs(new Date(wall + dayMs), timeZone);
  if (before === after) return new Date(wall - before);

  let earlier = wall - Math.max(before, after);
  let later = wall - Math.min(before, after);
  if (earlier + offsetMs(new Date(earlier), timeZone) === wall) return new Date(earlier);
  if (later + offsetMs(new Date(later), timeZone) === wall) return new Date(later);

  // Neither candidate matches: the wall time is in a forward jump's gap.
  // Find the jump itself, not the old-offset projection past the transition.
  while (later - earlier > 1) {
    const mid = earlier + Math.floor((later - earlier) / 2);
    if (mid + offsetMs(new Date(mid), timeZone) >= wall) later = mid;
    else earlier = mid;
  }
  return new Date(later);
}

/** Half-open interval in epoch milliseconds. */
export interface InstantSpan {
  start: number;
  end: number;
}

/** All instants belonging to a civil date, as sorted, disjoint half-open spans. */
export function localDaySpans(localDate: string, timeZone: string): InstantSpan[] {
  const { y, m, d } = parseLocalDate(localDate);
  const wallStart = Date.UTC(y, m - 1, d);
  const wallEnd = wallStart + dayMs;
  // IANA offsets are smaller than a day in magnitude. Find constant-offset
  // eras in the padded UTC range and intersect each with the projected date.
  let eraStart = wallStart - dayMs;
  const limit = wallEnd + dayMs;
  let offset = offsetMs(new Date(eraStart), timeZone);
  const spans: InstantSpan[] = [];

  const appendEra = (eraEnd: number) => {
    const start = Math.max(eraStart, wallStart - offset);
    const end = Math.min(eraEnd, wallEnd - offset);
    if (start >= end) return;
    const last = spans.at(-1);
    if (last?.end === start) last.end = end;
    else spans.push({ start, end });
  };

  // Intl cannot enumerate transitions. Six-hour samples bracket individual
  // IANA transitions (which are spaced farther apart); bisect to the actual
  // instant instead of rounding to a sample or wall-clock minute.
  const step = dayMs / 4;
  for (let sample = eraStart + step; sample <= limit; sample += step) {
    const nextOffset = offsetMs(new Date(sample), timeZone);
    if (nextOffset === offset) continue;
    let lo = sample - step;
    let hi = sample;
    while (hi - lo > 1) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (offsetMs(new Date(mid), timeZone) === offset) lo = mid;
      else hi = mid;
    }
    appendEra(hi);
    eraStart = hi;
    offset = nextOffset;
  }
  appendEra(limit);
  return spans;
}

/** Add (or subtract) whole calendar days to a `YYYY-MM-DD` date. Zone-independent. */
export function addLocalDays(localDate: string, days: number): string {
  if (!Number.isInteger(days)) throw new RangeError(`days must be an integer: ${days}`);
  const { y, m, d } = parseLocalDate(localDate);
  const out = new Date(Date.UTC(y, m - 1, d + days));
  return `${pad(out.getUTCFullYear(), 4)}-${pad(out.getUTCMonth() + 1)}-${pad(out.getUTCDate())}`;
}

/** Weekday of a `YYYY-MM-DD` date: 0=Sun ... 6=Sat. */
export function localWeekdayIndex(localDate: string): number {
  const { y, m, d } = parseLocalDate(localDate);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Minutes since local midnight (0-1439) for `instant` in `timeZone`. */
export function localMinutes(instant: Date, timeZone: string): number {
  const w = wallClock(instant, timeZone);
  return w.hour * 60 + w.minute;
}
