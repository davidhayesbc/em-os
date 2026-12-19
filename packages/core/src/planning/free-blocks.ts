import type { LocalDate, Meeting } from "@emos/api-contract";
import { addLocalDays, localInstant, startOfLocalDay, toLocalDate } from "../time/zoned.js";

export interface Block {
  start: string;
  end: string;
  minutes: number;
}

export interface Interval {
  start: number;
  end: number;
}

export function parseWallTime(s: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!match) throw new RangeError(`Invalid wall time (expected HH:MM): ${s}`);
  const h = Number(match[1]);
  const min = Number(match[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) {
    throw new RangeError(`Invalid wall time: ${s}`);
  }
  return h * 60 + min;
}

/** Physical working window intersected with the civil day. Empty windows have start === end. */
export function workingWindow(
  localDate: LocalDate,
  timeZone: string,
  hours: { start: string; end: string },
): Interval {
  const workStart = parseWallTime(hours.start);
  const workEnd = parseWallTime(hours.end);
  if (workEnd <= workStart) throw new RangeError("Working hours end must be after start");

  const dayStart = startOfLocalDay(localDate, timeZone).getTime();
  const dayEnd = startOfLocalDay(addLocalDays(localDate, 1), timeZone).getTime();
  if (dayEnd <= dayStart) return { start: dayStart, end: dayStart };

  const resolvedStart = localInstant(localDate, timeZone, workStart).getTime();
  const resolvedEnd = localInstant(localDate, timeZone, workEnd).getTime();
  const start = Math.min(dayEnd, Math.max(dayStart, resolvedStart));
  const end = Math.max(start, Math.min(dayEnd, resolvedEnd));
  return { start, end };
}

export function isBusy(meeting: Meeting): boolean {
  if (meeting.allDay) return false;
  if (meeting.status !== "confirmed") return false;
  if (meeting.selfResponse === "declined") return false;
  return true;
}

export function mergeIntervals(intervals: Interval[]): Interval[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  let current = sorted[0];
  if (!current) return [];
  const merged: Interval[] = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i];
    if (!next) continue;
    if (next.start <= current.end) {
      current = { start: current.start, end: Math.max(current.end, next.end) };
    } else {
      merged.push(current);
      current = next;
    }
  }
  merged.push(current);
  return merged;
}

export function freeBlocks(i: {
  localDate: LocalDate;
  timeZone: string;
  workingHours: { start: string; end: string };
  meetings: Meeting[];
  now: Date;
  minMinutes: number;
}): Block[] {
  const zone = i.timeZone;
  const { start: workStartMs, end: workEndMs } = workingWindow(i.localDate, zone, i.workingHours);

  const busyIntervals: Interval[] = [];
  for (const meeting of i.meetings) {
    if (!isBusy(meeting)) continue;

    const startInstant = new Date(meeting.start);
    const endInstant = new Date(meeting.end);
    if (Number.isNaN(startInstant.getTime()) || Number.isNaN(endInstant.getTime())) {
      throw new RangeError("Invalid meeting start/end");
    }
    if (endInstant.getTime() < startInstant.getTime()) {
      throw new RangeError("Meeting end before start");
    }

    const clippedStart = Math.max(startInstant.getTime(), workStartMs);
    const clippedEnd = Math.min(endInstant.getTime(), workEndMs);
    if (clippedEnd > clippedStart) {
      busyIntervals.push({ start: clippedStart, end: clippedEnd });
    }
  }

  const merged = mergeIntervals(busyIntervals);

  const isToday = i.localDate === toLocalDate(i.now, zone);
  const nowMs = isToday ? i.now.getTime() : Number.NEGATIVE_INFINITY;

  const free: Block[] = [];
  let cursor = workStartMs;
  for (const busy of merged) {
    if (busy.start > cursor) {
      let blockStart = cursor;
      if (isToday && nowMs > blockStart) {
        blockStart = nowMs;
      }
      const blockEnd = busy.start;
      const minutes = Math.round((blockEnd - blockStart) / 60000);
      if (minutes >= i.minMinutes) {
        free.push({
          start: new Date(blockStart).toISOString(),
          end: new Date(blockEnd).toISOString(),
          minutes,
        });
      }
    }
    cursor = Math.max(cursor, busy.end);
  }
  if (cursor < workEndMs) {
    let blockStart = cursor;
    if (isToday && nowMs > blockStart) {
      blockStart = nowMs;
    }
    const blockEnd = workEndMs;
    const minutes = Math.round((blockEnd - blockStart) / 60000);
    if (minutes >= i.minMinutes) {
      free.push({
        start: new Date(blockStart).toISOString(),
        end: new Date(blockEnd).toISOString(),
        minutes,
      });
    }
  }

  return free;
}
