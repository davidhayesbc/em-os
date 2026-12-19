import {
  addLocalDays,
  buildToday,
  type SyncState,
  startOfLocalDay,
  toLocalDate,
  workWeekDates,
} from "@emos/core";
import type { Handler } from "../context.js";

function gatherToday(
  ctx: Parameters<Handler<"today.get">>[0],
  input: { localDate?: string },
  refresh: boolean,
) {
  const profile = ctx.store.settings.getProfile();
  const timeZone = profile.displayTimeZone;
  const now = ctx.clock.now();
  const localDate = input.localDate ?? toLocalDate(now, timeZone);

  const dayStart = startOfLocalDay(localDate, timeZone).toISOString();
  const dayEnd = startOfLocalDay(addLocalDays(localDate, 1), timeZone).toISOString();

  const meetings = ctx.store.meetings.listRange(dayStart, dayEnd, { mode: "overlap" });
  // Week Load displays configured days in profile order, not necessarily date order.
  const weekDates = workWeekDates(localDate, profile.workWeek).sort();
  const firstWorkDate = weekDates[0];
  const lastWorkDate = weekDates.at(-1);
  const weekMeetings =
    firstWorkDate != null && lastWorkDate != null
      ? ctx.store.meetings.listRange(
          startOfLocalDay(firstWorkDate, timeZone).toISOString(),
          startOfLocalDay(addLocalDays(lastWorkDate, 1), timeZone).toISOString(),
          { mode: "overlap" },
        )
      : [];
  const commitments = ctx.store.commitments.list({});
  const goals = ctx.store.goals.list();

  const ticketIds = commitments.map((c) => c.ticketId).filter((id): id is string => id != null);
  const sourceItems = ctx.store.sourceItems.byIds(ticketIds);

  const syncStates: SyncState[] = ctx.registry.map((entry) =>
    ctx.store.syncState.get(entry.def.id),
  );

  const cached = refresh ? null : ctx.store.dayPlans.get(localDate);

  const result = buildToday({
    localDate,
    timeZone,
    now,
    onboarded: profile.onboarded,
    profile: {
      workingHours: profile.workingHours,
      workWeek: profile.workWeek,
      rank: profile.rank,
      minFocusMinutes: profile.minFocusMinutes,
      defaultEffortMinutes: profile.defaultEffortMinutes,
    },
    commitments,
    meetings,
    weekMeetings,
    goals,
    sourceItems,
    syncStates,
    dayPlanIds: cached?.ids ?? null,
    refresh,
  });

  if (cached == null || cached.needsRepair || cached.ids.length !== result.effectiveIds.length) {
    ctx.store.dayPlans.set(localDate, result.effectiveIds);
  }

  return result;
}

export const todayGet: Handler<"today.get"> = (ctx, input) => gatherToday(ctx, input, false);

export const todayRefresh: Handler<"today.refresh"> = (ctx, input) => gatherToday(ctx, input, true);
