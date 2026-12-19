import type { Commitment, LocalDate, Meeting } from "@emos/api-contract";
import { addLocalDays, localWeekdayIndex } from "../time/zoned.js";
import { busyIntervals, clipIntervals, workingWindows } from "./free-blocks.js";

export interface DayLoad {
  date: LocalDate;
  meetingMinutes: number;
  workingMinutes: number;
  loadRatio: number;
  overloaded: boolean;
  due: { commitmentId: string; title: string }[];
}

/**
 * Resolve the local dates in a configured workweek.
 *
 * `workWeek` is a list of weekday indexes (0 = Sunday, 6 = Saturday). It is not
 * required to be contiguous, sorted, or unique. The week starts on the first
 * `workWeek` day on or before `weekOf`, where `workWeek[0]` defines the first
 * day. The result has one entry per distinct `workWeek` day, in listed order,
 * with duplicates collapsed by resolved date.
 */
export function workWeekDates(weekOf: LocalDate, workWeek: readonly number[]): LocalDate[] {
  const firstDay = workWeek[0];
  if (firstDay == null) return [];

  const daysBack = (localWeekdayIndex(weekOf) - firstDay + 7) % 7;
  const weekStart = addLocalDays(weekOf, -daysBack);
  const dates = new Set<LocalDate>();
  for (const weekday of workWeek) {
    if (weekday == null) continue;
    dates.add(addLocalDays(weekStart, (weekday - firstDay + 7) % 7));
  }
  return [...dates];
}

/** Compute per-day meeting load for a workweek. */
export function weekLoad(i: {
  weekOf: LocalDate;
  workWeek: number[];
  timeZone: string;
  workingHours: { start: string; end: string };
  meetings: Meeting[];
  commitments: Commitment[];
}): DayLoad[] {
  const dates = workWeekDates(i.weekOf, i.workWeek);
  if (dates.length === 0) return [];

  const result: DayLoad[] = [];
  const busy = busyIntervals(i.meetings);
  for (const date of dates) {
    const windows = workingWindows(date, i.timeZone, i.workingHours);
    const workingMinutes = windows.reduce(
      (sum, interval) => sum + Math.round((interval.end - interval.start) / 60000),
      0,
    );
    const meetingMinutes = windows
      .flatMap((window) => clipIntervals(busy, window))
      .reduce((sum, interval) => sum + Math.round((interval.end - interval.start) / 60000), 0);

    const loadRatio = workingMinutes === 0 ? 0 : meetingMinutes / workingMinutes;
    const overloaded = loadRatio >= 0.75;

    const due = i.commitments
      .filter(
        (c) =>
          c.status === "active" && c.direction === "mine" && c.due != null && c.due.date === date,
      )
      .map((c) => ({ commitmentId: c.id, title: c.title }));

    result.push({ date, meetingMinutes, workingMinutes, loadRatio, overloaded, due });
  }

  return result;
}
