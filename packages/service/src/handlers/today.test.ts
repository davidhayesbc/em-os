import type { ExternalMeeting, NewCommitment, NewPerson } from "@emos/api-contract";
import { createClient, httpTransport } from "@emos/api-contract";
import {
  createCommitmentsRepo,
  createMeetingsRepo,
  createPeopleRepo,
  dataLayout,
  openDb,
} from "@emos/store-sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  authHeaders,
  cleanup,
  request,
  startTestService,
  type TestService,
  tmpDir,
} from "../test-helpers.js";

afterEach(cleanup);

const at = "2026-10-25T12:00:00.000Z";
const localDate = "2026-10-25";
const todayOps = ["today.get", "today.refresh"] as const;

function todayRequest(svc: TestService, op: (typeof todayOps)[number], body: string) {
  return request(svc.port, { path: `/rpc/${op}`, headers: authHeaders(svc.token), body });
}

function storedPlans(dataDir: string) {
  const db = openDb(dataLayout(dataDir).dbFile);
  try {
    return db.prepare("SELECT local_date, commitment_ids FROM day_plans ORDER BY local_date").all();
  } finally {
    db.close();
  }
}

function personInput(displayName: string): NewPerson {
  return {
    displayName,
    relationship: displayName === "Self" ? "self" : "peer",
    pronouns: null,
    aliases: [],
    role: "Engineer",
    timeZone: null,
    archived: false,
    oneOnOneCadenceDays: null,
  };
}

function externalMeeting(start: string, end: string): ExternalMeeting {
  return {
    connectorId: "cal",
    externalId: `ext_${start}`,
    title: "Standup",
    start,
    end,
    allDay: false,
    status: "confirmed",
    selfResponse: "accepted",
    classification: "standup",
    classificationSource: "auto",
    personId: null,
    attendees: [],
    actionItems: [],
    url: null,
  };
}

async function todayClientWithMeeting(
  meeting: ExternalMeeting | ExternalMeeting[] | null,
  displayTimeZone: string,
  workWeek: number[],
  workingHours = { start: "09:00", end: "17:00" },
) {
  const dataDir = tmpDir();
  const clock = { now: () => new Date(at) };
  const seedDb = openDb(dataLayout(dataDir).dbFile);
  try {
    const repo = createMeetingsRepo(seedDb, clock);
    for (const entry of Array.isArray(meeting) ? meeting : meeting ? [meeting] : []) {
      repo.upsertExternal(entry);
    }
  } finally {
    seedDb.close();
  }
  const svc = await startTestService({ dataDir, clock });
  const client = createClient({
    transport: httpTransport(`http://127.0.0.1:${svc.port}`),
    token: svc.token,
  });
  await client.call("settings.update", {
    patch: { displayTimeZone, workWeek, workingHours },
  });
  return client;
}

function commitmentInput(overrides: Partial<NewCommitment> & { title: string }): NewCommitment {
  const { title, ...rest } = overrides;
  return {
    direction: "mine",
    status: "active",
    dropReason: null,
    urgency: null,
    priority: null,
    due: null,
    tags: [],
    createdBy: "user",
    ownerId: "per_self",
    counterpartId: null,
    goalId: null,
    meetingId: null,
    title,
    notes: "",
    pinned: false,
    pinProvenance: null,
    ticketId: null,
    effortMinutes: null,
    snoozedUntil: null,
    completedAt: null,
    recurrence: null,
    seriesId: null,
    confidence: null,
    ...rest,
  };
}

describe("today API", () => {
  describe.each(todayOps)("%s meeting ranking", (op) => {
    it.each([
      { label: "next workday", workWeek: [1, 2, 3, 4, 5], hours: 24, boosted: true, busy: 30 },
      {
        label: "outside the workweek",
        workWeek: [1, 3, 5],
        hours: 24,
        boosted: true,
        busy: undefined,
      },
      { label: "at the inclusive endpoint", workWeek: [1, 2], hours: 17, boosted: true, busy: 30 },
      {
        label: "just beyond the window",
        workWeek: [1, 2],
        hours: 16.99999,
        boosted: false,
        busy: 30,
      },
      { label: "with a negative window", workWeek: [1, 2], hours: -1, boosted: false, busy: 30 },
      {
        label: "with a window larger than Date can represent",
        workWeek: [1, 2],
        hours: 1e20,
        boosted: true,
        busy: 30,
      },
    ])(
      "ranks a linked next-day meeting $label independently of the calendar",
      async ({ workWeek, hours, boosted, busy }) => {
        const dataDir = tmpDir();
        const clock = { now: () => new Date("2026-10-19T16:00:00.000Z") };
        const db = openDb(dataLayout(dataDir).dbFile);
        let prepId: string;
        let regularId: string;
        try {
          const ownerId = createPeopleRepo(db, clock).create(personInput("Self")).id;
          const { meeting } = createMeetingsRepo(db, clock).upsertExternal(
            externalMeeting("2026-10-20T09:00:00.000Z", "2026-10-20T09:30:00.000Z"),
          );
          const commitments = createCommitmentsRepo(db, clock);
          prepId = commitments.create(
            commitmentInput({ title: "Prepare for tomorrow", ownerId, meetingId: meeting.id }),
          ).id;
          regularId = commitments.create(
            commitmentInput({ title: "Ordinary p1 task", ownerId, priority: 1 }),
          ).id;
        } finally {
          db.close();
        }

        const svc = await startTestService({ dataDir, clock });
        const client = createClient({
          transport: httpTransport(`http://127.0.0.1:${svc.port}`),
          token: svc.token,
        });
        await client.call("settings.update", {
          patch: { displayTimeZone: "UTC", workWeek, rank: { timeCriticalHours: hours, topN: 1 } },
        });
        const result = await client.call(op, { localDate: "2026-10-19" });

        expect(result.timeline.meetings).toEqual([]);
        expect(result.header.meetingCount).toBe(0);
        expect(result.weekLoad.find((bar) => bar.date === "2026-10-20")?.meetingMinutes).toBe(busy);
        expect(result.top.map((row) => row.item)).toMatchObject([
          boosted
            ? { commitmentId: prepId, dominant: "time_critical", why: "meeting 9am" }
            : { commitmentId: regularId, dominant: "priority" },
        ]);
      },
    );
  });

  it("returns empty state when store is empty", async () => {
    const svc = await startTestService();
    const client = createClient({
      transport: httpTransport(`http://127.0.0.1:${svc.port}`),
      token: svc.token,
    });

    const result = await client.call("today.get", { localDate });
    expect(result.onboarded).toBe(false);
    expect(result.top).toEqual([]);
    expect(result.timeline.meetings).toEqual([]);
    expect(result.waitingOn).toEqual([]);
    expect(result.progress).toEqual({ done: 0, total: 0 });
    expect(result.header.toTriage).toBe(0);
  });

  it("keeps the day plan stable and refreshes on demand", async () => {
    const dataDir = tmpDir();
    const seedDb = openDb(dataLayout(dataDir).dbFile);
    let selfId: string;
    let seedCount = 0;
    try {
      const people = createPeopleRepo(seedDb, {
        now: () => new Date(at),
        id: (prefix) => `${prefix}_self_${++seedCount}`,
      });
      selfId = people.create(personInput("Self")).id;

      const meetings = createMeetingsRepo(seedDb, {
        now: () => new Date(at),
        id: (prefix) => `${prefix}_mtg_${++seedCount}`,
      });
      meetings.upsertExternal(
        externalMeeting("2026-10-25T09:00:00.000Z", "2026-10-25T09:30:00.000Z"),
      );

      const commitments = createCommitmentsRepo(seedDb, {
        now: () => new Date(at),
        id: (prefix) => `${prefix}_cmt_${++seedCount}`,
      });
      commitments.create(
        commitmentInput({
          title: "one",
          ownerId: selfId,
          due: { date: localDate, time: null, timeZone: "UTC" },
        }),
      );
      commitments.create(
        commitmentInput({
          title: "two",
          ownerId: selfId,
          due: { date: localDate, time: null, timeZone: "UTC" },
        }),
      );
      commitments.create(
        commitmentInput({
          title: "three",
          ownerId: selfId,
          due: { date: localDate, time: null, timeZone: "UTC" },
        }),
      );
      commitments.create(
        commitmentInput({
          title: "four",
          ownerId: selfId,
          due: { date: localDate, time: null, timeZone: "UTC" },
        }),
      );
      commitments.create(
        commitmentInput({
          title: "five",
          ownerId: selfId,
          due: { date: localDate, time: null, timeZone: "UTC" },
        }),
      );
      commitments.create(
        commitmentInput({
          title: "six",
          ownerId: selfId,
          due: { date: "2026-10-26", time: null, timeZone: "UTC" },
        }),
      );
    } finally {
      seedDb.close();
    }

    const svc = await startTestService({ dataDir });
    const client = createClient({
      transport: httpTransport(`http://127.0.0.1:${svc.port}`),
      token: svc.token,
    });

    const first = await client.call("today.get", { localDate });
    const firstIds = first.top.map((t: { commitment: { id: string } }) => t.commitment.id);
    expect(firstIds).toHaveLength(5);
    expect(first.timeline.meetings).toHaveLength(1);

    // Mark the second item as done.
    const item2Id = firstIds[1];
    if (!item2Id) throw new Error("Expected a second top item");
    await client.call("commitments.complete", { id: item2Id });

    // Add a new high-priority due-today item.
    await client.call("commitments.create", {
      ...commitmentInput({ title: "seven", ownerId: selfId, priority: 0 }),
      due: { date: localDate, time: null, timeZone: "UTC" },
    });

    const second = await client.call("today.get", { localDate });
    const secondIds = second.top.map((t: { commitment: { id: string } }) => t.commitment.id);
    expect(secondIds).toEqual(firstIds);
    const item2 = second.top.find(
      (t: { commitment: { id: string } }) => t.commitment.id === firstIds[1],
    );
    expect(item2?.done).toBe(true);
    expect(item2?.item).toBeNull();
    expect(second.progress).toEqual({ done: 1, total: 5 });

    const refreshed = await client.call("today.refresh", { localDate });
    const refreshedIds = refreshed.top.map((t: { commitment: { id: string } }) => t.commitment.id);
    expect(refreshedIds).not.toEqual(firstIds);
  });

  it.each(todayOps)("%s includes Thursday's meeting in Monday's Week Load only", async (op) => {
    const monday = "2026-10-19";
    const thursday = "2026-10-22";
    const client = await todayClientWithMeeting(
      externalMeeting(`${thursday}T09:00:00.000Z`, `${thursday}T15:00:00.000Z`),
      "UTC",
      [1, 2, 3, 4, 5],
    );

    const mondayResult = await client.call(op, { localDate: monday });
    const thursdayResult = await client.call(op, { localDate: thursday });
    const expectedLoad = { meetingMinutes: 360, workingMinutes: 480, overloaded: true };
    expect(mondayResult.header.meetingCount).toBe(0);
    expect(mondayResult.timeline.meetings).toEqual([]);
    expect(thursdayResult.header.meetingCount).toBe(1);
    expect(thursdayResult.weekLoad.find((bar) => bar.date === thursday)).toMatchObject(
      expectedLoad,
    );
    expect(mondayResult.weekLoad.find((bar) => bar.date === thursday)).toMatchObject(expectedLoad);
  });

  it.each(todayOps)("%s includes a carry-in in Week Load and the overlapping day", async (op) => {
    const monday = "2026-10-19";
    const thursday = "2026-10-22";
    const start = "2026-10-18T23:00:00.000Z";
    const end = `${monday}T15:00:00.000Z`;
    const client = await todayClientWithMeeting(
      externalMeeting(start, end),
      "UTC",
      [1, 2, 3, 4, 5],
    );

    const thursdayResult = await client.call(op, { localDate: thursday });
    expect.soft(thursdayResult.weekLoad.find((bar) => bar.date === monday)).toMatchObject({
      meetingMinutes: 360,
      workingMinutes: 480,
      overloaded: true,
    });
    expect(thursdayResult.header).toMatchObject({ meetingCount: 0, freeMinutes: 480 });
    expect(thursdayResult.timeline.meetings).toEqual([]);

    const mondayResult = await client.call(op, { localDate: monday });
    expect(mondayResult.header.freeMinutes).toBe(120);
    expect(mondayResult.timeline.plan.freeBlocks).toEqual([
      { start: end, end: `${monday}T17:00:00.000Z`, minutes: 120 },
    ]);
    expect(mondayResult.header.meetingCount).toBe(1);
    expect(mondayResult.timeline.meetings).toMatchObject([{ start, end }]);
  });

  it.each(todayOps)("%s uses local boundaries and preserves sparse workweek order", async (op) => {
    const wednesday = "2026-10-21";
    const friday = "2026-10-23";
    const followingMonday = "2026-10-26";
    // Both instants are Tuesday UTC; in Auckland the meeting runs Tue 23:00–Wed 12:00.
    const client = await todayClientWithMeeting(
      externalMeeting("2026-10-20T10:00:00.000Z", "2026-10-20T23:00:00.000Z"),
      "Pacific/Auckland",
      [3, 1, 5, 1],
    );

    const fridayResult = await client.call(op, { localDate: friday });
    expect(fridayResult.weekLoad).toMatchObject([
      { date: wednesday, meetingMinutes: 180 },
      { date: followingMonday, meetingMinutes: 0 },
      { date: friday, meetingMinutes: 0 },
    ]);
    expect(fridayResult.header).toMatchObject({ meetingCount: 0, freeMinutes: 480 });
    expect(fridayResult.timeline.meetings).toEqual([]);

    const wednesdayResult = await client.call(op, { localDate: wednesday });
    expect(wednesdayResult.header).toMatchObject({ meetingCount: 1, freeMinutes: 300 });
  });

  describe.each(todayOps)("%s at Santiago's skipped midnight", (op) => {
    const saturday = "2026-09-05";
    const sunday = "2026-09-06";
    const boundary = `${sunday}T04:00:00.000Z`;
    const zone = "America/Santiago";

    it("excludes a previous-day meeting ending exactly at the day start", async () => {
      const client = await todayClientWithMeeting(
        externalMeeting(`${sunday}T02:45:00.000Z`, boundary),
        zone,
        [0],
      );
      const result = await client.call(op, { localDate: sunday });
      expect.soft(result.header.meetingCount).toBe(0);
      expect(result.timeline.meetings).toEqual([]);
    });

    it("includes a meeting crossing the actual boundary on both days", async () => {
      // 23:30 Saturday in Santiago, after the old, incorrect 03:00Z cutoff.
      const start = `${sunday}T03:30:00.000Z`;
      const end = `${sunday}T15:00:00.000Z`; // noon Sunday in Santiago
      const client = await todayClientWithMeeting(externalMeeting(start, end), zone, [6, 0]);

      const saturdayResult = await client.call(op, { localDate: saturday });
      expect.soft(saturdayResult.header.meetingCount).toBe(1);
      expect.soft(saturdayResult.timeline.meetings).toMatchObject([{ start, end }]);
      const sundayResult = await client.call(op, { localDate: sunday });
      expect(sundayResult.header).toMatchObject({ meetingCount: 1, freeMinutes: 300 });
      expect(sundayResult.timeline.meetings).toMatchObject([{ start, end }]);
      expect(saturdayResult.weekLoad).toMatchObject([
        { date: saturday, meetingMinutes: 0 },
        { date: sunday, meetingMinutes: 180 },
      ]);
    });
  });

  describe.each(todayOps)("%s working windows at civil-time transitions", (op) => {
    it("has zero capacity on Apia's skipped Friday", async () => {
      const date = "2011-12-30";
      const client = await todayClientWithMeeting(null, "Pacific/Apia", [5]);
      const result = await client.call(op, { localDate: date });

      expect.soft(result.header.freeMinutes).toBe(0);
      expect.soft(result.timeline.plan.freeBlocks).toEqual([]);
      expect(result.weekLoad).toMatchObject([
        { date, workingMinutes: 0, meetingMinutes: 0, loadRatio: 0, overloaded: false },
      ]);
    });

    it("starts work at the first valid instant in Santiago", async () => {
      const date = "2026-09-06";
      const client = await todayClientWithMeeting(null, "America/Santiago", [0], {
        start: "00:30",
        end: "03:00",
      });
      const result = await client.call(op, { localDate: date });

      expect.soft(result.header.freeMinutes).toBe(120);
      expect
        .soft(result.timeline.plan.freeBlocks)
        .toEqual([{ start: `${date}T04:00:00.000Z`, end: `${date}T06:00:00.000Z`, minutes: 120 }]);
      expect(result.weekLoad).toMatchObject([{ date, workingMinutes: 120, meetingMinutes: 0 }]);
    });

    it("counts the meeting in the first occurrence of Amman's repeated hour", async () => {
      const date = "2021-10-29";
      const start = "2021-10-28T21:15:00.000Z";
      const end = "2021-10-28T21:45:00.000Z";
      const client = await todayClientWithMeeting(externalMeeting(start, end), "Asia/Amman", [5], {
        start: "00:00",
        end: "02:00",
      });
      const result = await client.call(op, { localDate: date });

      expect.soft(result.timeline.meetings).toMatchObject([{ start, end }]);
      expect.soft(result.header).toMatchObject({ meetingCount: 1, freeMinutes: 150 });
      expect.soft(result.timeline.plan.freeBlocks).toEqual([
        { start: "2021-10-28T21:00:00.000Z", end: start, minutes: 15 },
        { start: end, end: `${date}T00:00:00.000Z`, minutes: 135 },
      ]);
      expect(result.weekLoad).toMatchObject([{ date, workingMinutes: 180, meetingMinutes: 30 }]);
    });
  });

  describe.each(todayOps)("%s across St. John's midnight rollback", (op) => {
    const saturday = "2010-11-06";
    const sunday = "2010-11-07";
    const zone = "America/St_Johns";
    const hours = { start: "00:00", end: "02:00" };
    const utc = (time: string) => `${sunday}T${time}:00.000Z`;

    it.each([
      {
        fragment: "45-second",
        now: "2010-11-07T02:30:15.000Z",
        blockIndex: 1,
        start: utc("03:30"),
        end: utc("03:31"),
      },
      {
        fragment: "60-second",
        now: utc("02:30"),
        blockIndex: 0,
        start: utc("02:30"),
        end: utc("02:31"),
      },
    ])("places one minute within a free block with a $fragment early span", async (testCase) => {
      const { now, blockIndex, start, end } = testCase;
      const svc = await startTestService({ clock: { now: () => new Date(now) } });
      const client = createClient({
        transport: httpTransport(`http://127.0.0.1:${svc.port}`),
        token: svc.token,
      });
      await client.call("settings.update", {
        patch: { displayTimeZone: zone, workWeek: [0], workingHours: hours, minFocusMinutes: 1 },
      });
      const self = await client.call("people.create", personInput("Self"));
      const commitment = await client.call(
        "commitments.create",
        commitmentInput({ title: "One minute", ownerId: self.id, effortMinutes: 1 }),
      );

      const { timeline } = await client.call(op, { localDate: sunday });
      const { freeBlocks, placements, unplaced } = timeline.plan;
      expect(timeline.meetings).toEqual([]);
      expect(freeBlocks).toEqual([
        { start: now, end: utc("02:31"), minutes: 1 },
        { start: utc("03:30"), end: utc("05:30"), minutes: 120 },
      ]);
      expect.soft(placements).toEqual([{ commitmentId: commitment.id, blockIndex, start, end }]);
      expect(unplaced).toEqual([]);
      for (const placement of placements) {
        const block = freeBlocks[placement.blockIndex];
        if (!block) throw new Error("placement references a missing block");
        expect(Date.parse(placement.start)).toBeGreaterThanOrEqual(Date.parse(block.start));
        expect(Date.parse(placement.end)).toBeLessThanOrEqual(Date.parse(block.end));
      }
    });

    it("assigns a meeting wholly in the rollback gap to Saturday only", async () => {
      const start = utc("02:45");
      const end = utc("03:15");
      const client = await todayClientWithMeeting(externalMeeting(start, end), zone, [0], hours);
      const sat = await client.call(op, { localDate: saturday });
      const sun = await client.call(op, { localDate: sunday });

      expect.soft(sat.header.meetingCount).toBe(1);
      expect.soft(sat.timeline.meetings).toMatchObject([{ start, end }]);
      expect.soft(sun.header).toMatchObject({ meetingCount: 0, freeMinutes: 120 });
      expect.soft(sun.timeline.meetings).toEqual([]);
      expect
        .soft(sun.timeline.plan.freeBlocks)
        .toEqual([{ start: utc("03:30"), end: utc("05:30"), minutes: 120 }]);
      expect(sun.weekLoad).toMatchObject([
        { date: sunday, meetingMinutes: 0, workingMinutes: 121 },
      ]);
    });

    it("deduplicates a crossing and treats split-span endpoints as half-open", async () => {
      const crossing = externalMeeting(utc("02:29"), utc("03:45"));
      const firstSunday = externalMeeting(utc("02:30"), utc("02:31"));
      const backOnSaturday = externalMeeting(utc("02:31"), utc("03:30"));
      const secondSunday = externalMeeting(utc("03:30"), utc("04:00"));
      const client = await todayClientWithMeeting(
        [crossing, firstSunday, backOnSaturday, secondSunday],
        zone,
        [6, 0],
        hours,
      );
      const sat = await client.call(op, { localDate: saturday });
      const sun = await client.call(op, { localDate: sunday });
      const bounds = ({ start, end }: ExternalMeeting) => ({ start, end });

      expect.soft(sat.header.meetingCount).toBe(2);
      expect.soft(sat.timeline.meetings).toMatchObject([crossing, backOnSaturday].map(bounds));
      expect.soft(sun.header).toMatchObject({ meetingCount: 3, freeMinutes: 90 });
      expect
        .soft(sun.timeline.meetings)
        .toMatchObject([crossing, firstSunday, secondSunday].map(bounds));
      expect
        .soft(sun.timeline.plan.freeBlocks)
        .toEqual([{ start: utc("04:00"), end: utc("05:30"), minutes: 90 }]);
      // Saturday's independently queried Week Load includes Sunday without leaking
      // Sunday-only meetings into Saturday's timeline or its own load bar.
      expect(sat.weekLoad).toMatchObject([
        { date: saturday, meetingMinutes: 0, workingMinutes: 120 },
        { date: sunday, meetingMinutes: 31, workingMinutes: 121 },
      ]);
    });
  });

  describe.each(todayOps)("%s day plan recovery", (op) => {
    it.each(["malformed", "non-array", "mixed/stale", "duplicate"] as const)(
      "replaces a %s plan in place",
      async (damage) => {
        const dataDir = tmpDir();
        const seedDb = openDb(dataLayout(dataDir).dbFile);
        let ids: string[];
        let seedCount = 0;
        try {
          const deps = {
            now: () => new Date(at),
            id: (prefix: string) => `${prefix}_seed_${++seedCount}`,
          };
          const self = createPeopleRepo(seedDb, deps).create(personInput("Self"));
          const commitments = createCommitmentsRepo(seedDb, deps);
          const active = commitments.create(commitmentInput({ title: "Active", ownerId: self.id }));
          const done = commitments.create(
            commitmentInput({
              title: "Done",
              ownerId: self.id,
              status: "done",
              completedAt: at,
            }),
          );
          const stored = {
            malformed: "[",
            "non-array": "null",
            "mixed/stale": JSON.stringify([done.id, null, "cmt_missing", 12, active.id]),
            duplicate: JSON.stringify([done.id, active.id, done.id]),
          }[damage];
          ids =
            op === "today.get" && (damage === "mixed/stale" || damage === "duplicate")
              ? [done.id, active.id]
              : [active.id];
          // Simulate damaged storage without weakening the service connection's constraints.
          if (damage === "malformed" || damage === "non-array") {
            seedDb.exec("PRAGMA ignore_check_constraints = ON");
          }
          seedDb.prepare("INSERT INTO day_plans VALUES (?, ?, ?)").run(localDate, stored, at);
        } finally {
          seedDb.close();
        }

        const svc = await startTestService({ dataDir });
        const assertRepaired = async (call: (typeof todayOps)[number]) => {
          const res = await todayRequest(svc, call, JSON.stringify({ localDate }));
          expect(res.status).toBe(200);
          expect(res.json).toMatchObject({
            ok: true,
            result: {
              top: ids.map((id) => ({ commitment: { id } })),
              progress: { done: ids.length === 2 ? 1 : 0, total: ids.length },
            },
          });
          expect(storedPlans(dataDir)).toEqual([
            { local_date: localDate, commitment_ids: JSON.stringify(ids) },
          ]);
        };
        await assertRepaired(op);
        await assertRepaired("today.get");
      },
    );
  });

  describe.each(todayOps)("%s date inputs", (op) => {
    it("rejects unsupported and malformed dates without persisting any plan", async () => {
      const svc = await startTestService();
      for (const date of [
        "0099-06-15",
        "0100-12-31",
        "9999-01-01",
        "9999-12-31",
        "2026-02-30",
        "2026-1-01",
        "2026-01-01T00:00:00Z",
        null,
        20260101,
      ]) {
        const res = await todayRequest(svc, op, JSON.stringify({ localDate: date }));
        expect(res.status, JSON.stringify(date)).toBe(400);
        expect(res.json).toMatchObject({ ok: false, error: { code: "invalid_input" } });
      }
      expect(storedPlans(svc.dataDir)).toEqual([]);
    });

    it("accepts both supported endpoints and dates crossing an ordinary year boundary", async () => {
      const svc = await startTestService();
      const dates = ["0101-01-01", "2026-12-31", "2027-01-01", "9998-12-31"];
      for (const date of dates) {
        const res = await todayRequest(svc, op, JSON.stringify({ localDate: date }));
        expect(res.status, date).toBe(200);
        expect(res.json).toMatchObject({ ok: true, result: { localDate: date } });
      }
      expect(storedPlans(svc.dataDir)).toEqual(
        dates.map((date) => ({ local_date: date, commitment_ids: "[]" })),
      );
    });
  });

  it.each(todayOps)("%s omits populated internal fields from the wire", async (op) => {
    const dataDir = tmpDir();
    const seedDb = openDb(dataLayout(dataDir).dbFile);
    let topId: string;
    let waitingId: string;
    let seedCount = 0;
    try {
      const people = createPeopleRepo(seedDb, {
        now: () => new Date(at),
        id: (prefix) => `${prefix}_self_${++seedCount}`,
      });
      const selfId = people.create(personInput("Self")).id;

      const commitments = createCommitmentsRepo(seedDb, {
        now: () => new Date(at),
        id: (prefix) => `${prefix}_cmt_${++seedCount}`,
      });
      topId = commitments.create(
        commitmentInput({
          title: "internal",
          createdBy: "extractor",
          ownerId: selfId,
          due: { date: localDate, time: null, timeZone: "UTC" },
          pinned: true,
          pinProvenance: "system",
          ticketId: "tkt_internal_2",
          confidence: 0.66,
        }),
      ).id;
      waitingId = commitments.create(
        commitmentInput({
          title: "waiting",
          createdBy: "extractor",
          ownerId: selfId,
          direction: "owed_to_me",
          due: { date: localDate, time: null, timeZone: "UTC" },
          pinned: true,
          pinProvenance: "system",
          ticketId: "tkt_internal_3",
          confidence: 0.75,
        }),
      ).id;
      expect(commitments.get(topId)).toMatchObject({
        pinProvenance: "system",
        ticketId: "tkt_internal_2",
        confidence: 0.66,
      });
      expect(commitments.get(waitingId)).toMatchObject({
        pinProvenance: "system",
        ticketId: "tkt_internal_3",
        confidence: 0.75,
      });
    } finally {
      seedDb.close();
    }

    const svc = await startTestService({ dataDir });
    const res = await todayRequest(svc, op, JSON.stringify({ localDate }));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      ok: true,
      result: {
        top: [{ commitment: { id: topId } }],
        waitingOn: [{ id: waitingId }],
      },
    });
    for (const field of ["pinProvenance", "ticketId", "confidence", "effectiveIds"]) {
      expect(res.json).not.toHaveProperty(["result", field]);
      expect(res.json).not.toHaveProperty(["result", "top", "0", "commitment", field]);
      expect(res.json).not.toHaveProperty(["result", "waitingOn", "0", field]);
      expect(res.text).not.toContain(`"${field}"`);
    }
  });
});
