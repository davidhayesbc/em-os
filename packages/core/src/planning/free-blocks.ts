import type { LocalDate, Meeting } from "@emos/api-contract";
import { type InstantSpan, localDaySpans, localInstant, toLocalDate } from "../time/zoned.js";

export interface Block {
  start: string;
  end: string;
  minutes: number;
}

export type Interval = InstantSpan;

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

/** Resolve wall-clock endpoints, then retain only instants on this civil date. */
export function workingWindows(
  localDate: LocalDate,
  timeZone: string,
  hours: { start: string; end: string },
): Interval[] {
  const workStart = parseWallTime(hours.start);
  const workEnd = parseWallTime(hours.end);
  if (workEnd <= workStart) throw new RangeError("Working hours end must be after start");

  const spans = localDaySpans(localDate, timeZone);
  if (spans.length === 0) return [];
  return clipIntervals(spans, {
    start: localInstant(localDate, timeZone, workStart).getTime(),
    end: localInstant(localDate, timeZone, workEnd).getTime(),
  });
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

export function clipIntervals(intervals: readonly Interval[], window: Interval): Interval[] {
  const clipped: Interval[] = [];
  for (const interval of intervals) {
    const start = Math.max(interval.start, window.start);
    const end = Math.min(interval.end, window.end);
    if (start < end) clipped.push({ start, end });
  }
  return clipped;
}

export function busyIntervals(meetings: readonly Meeting[]): Interval[] {
  const busy: Interval[] = [];
  for (const meeting of meetings) {
    if (!isBusy(meeting)) continue;
    const start = Date.parse(meeting.start);
    const end = Date.parse(meeting.end);
    if (Number.isNaN(start) || Number.isNaN(end)) {
      throw new RangeError("Invalid meeting start/end");
    }
    if (end < start) throw new RangeError("Meeting end before start");
    if (start < end) busy.push({ start, end });
  }
  return mergeIntervals(busy);
}

export function freeBlocks(i: {
  localDate: LocalDate;
  timeZone: string;
  workingHours: { start: string; end: string };
  meetings: Meeting[];
  now: Date;
  minMinutes: number;
}): Block[] {
  const windows = workingWindows(i.localDate, i.timeZone, i.workingHours);
  const busy = busyIntervals(i.meetings);
  const nowMs =
    i.localDate === toLocalDate(i.now, i.timeZone) ? i.now.getTime() : Number.NEGATIVE_INFINITY;
  const free: Block[] = [];
  const appendFree = (start: number, end: number) => {
    if (start >= end) return;
    const minutes = Math.round((end - start) / 60000);
    if (minutes < i.minMinutes) return;
    free.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString(), minutes });
  };
  for (const window of windows) {
    let cursor = Math.max(nowMs, window.start);
    for (const interval of clipIntervals(busy, window)) {
      appendFree(cursor, interval.start);
      cursor = Math.max(cursor, interval.end);
    }
    appendFree(cursor, window.end);
  }
  return free;
}
