import type { Meeting } from "@emos/api-contract";
import {
  buildToday,
  type InstantSpan,
  localDaySpans,
  type MeetingsRepo,
  mergeIntervals,
  type SyncState,
  toLocalDate,
  workWeekDates,
} from "@emos/core";
import type { Handler } from "../context.js";

function listOverlappingMeetings(repo: MeetingsRepo, spans: readonly InstantSpan[]): Meeting[] {
  const byId = new Map<string, Meeting>();
  for (const { start, end } of spans) {
    const meetings = repo.listRange(new Date(start).toISOString(), new Date(end).toISOString(), {
      mode: "overlap",
    });
    for (const meeting of meetings) byId.set(meeting.id, meeting);
  }
  return [...byId.values()];
}

function gatherToday(
  ctx: Parameters<Handler<"today.get">>[0],
  input: { localDate?: string },
  refresh: boolean,
) {
  const profile = ctx.store.settings.getProfile();
  const timeZone = profile.displayTimeZone;
  const now = ctx.clock.now();
  const localDate = input.localDate ?? toLocalDate(now, timeZone);

  const daySpans = localDaySpans(localDate, timeZone);
  const meetings = listOverlappingMeetings(ctx.store.meetings, daySpans);
  // Query the configured dates independently of the displayed day's schedule.
  // Coalesce adjacent spans to avoid extra queries in a contiguous workweek.
  const weekSpans = mergeIntervals(
    workWeekDates(localDate, profile.workWeek).flatMap((date) =>
      date === localDate ? daySpans : localDaySpans(date, timeZone),
    ),
  );
  const weekMeetings = listOverlappingMeetings(ctx.store.meetings, weekSpans);
  const commitments = ctx.store.commitments.list({});
  // Rank evaluates linked meetings against its elapsed-time window, not a civil day or workweek.
  const meetingIds = new Set(commitments.map((c) => c.meetingId));
  const rankingMeetings: Meeting[] = [];
  for (const id of meetingIds) {
    if (id == null) continue;
    const meeting = ctx.store.meetings.get(id);
    if (meeting != null) rankingMeetings.push(meeting);
  }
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
    rankingMeetings,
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
