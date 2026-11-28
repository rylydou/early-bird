import { describe, expect, test } from "bun:test";
import {
  computeAutoSchedule,
  computeManualSchedule,
  doesScheduleMatch,
  findNextScheduledRun,
} from "../src/schedule.ts";

describe("computeAutoSchedule", () => {
  test("10:00-22:00 yields 06:00, 11:00, 16:00, 21:00 (4 windows vs 3 baseline)", () => {
    const res = computeAutoSchedule({
      mode: "auto",
      workStart: "10:00",
      workEnd: "22:00",
      weekdays: [0, 1, 2, 3, 4, 5, 6],
    });
    expect(res.pings.map((p) => p.time)).toEqual(["06:00", "11:00", "16:00", "21:00"]);
    expect(res.workHours?.plannedWindows).toBe(4);
    expect(res.workHours?.baselineWindows).toBe(3);
    expect(res.workHours?.crossesMidnight).toBe(false);
  });

  test("09:00-17:00 (8h) yields 3 windows: 05:30, 10:30, 15:30", () => {
    const res = computeAutoSchedule({
      mode: "auto",
      workStart: "09:00",
      workEnd: "17:00",
      weekdays: [1, 2, 3, 4, 5],
    });
    expect(res.pings.map((p) => p.time)).toEqual(["05:30", "10:30", "15:30"]);
    expect(res.workHours?.plannedWindows).toBe(3);
    expect(res.workHours?.baselineWindows).toBe(2);
  });

  test("cross-midnight shift 20:00-08:00 (12h) yields 16:00, 21:00, 02:00, 07:00 with dayOffset", () => {
    const res = computeAutoSchedule({
      mode: "auto",
      workStart: "20:00",
      workEnd: "08:00",
      weekdays: [1, 2, 3, 4, 5], // Mon-Fri night shifts
    });
    expect(res.workHours?.crossesMidnight).toBe(true);
    expect(res.pings.map((p) => p.time)).toEqual(["16:00", "21:00", "02:00", "07:00"]);
    expect(res.pings.map((p) => p.dayOffset)).toEqual([0, 0, 1, 1]);

    // Tuesday 02:00 belongs to Monday's night shift -> should match
    expect(doesScheduleMatch(res, 2, 2 * 60)).toBe(true);
    // Saturday 02:00 belongs to Friday's night shift -> should match
    expect(doesScheduleMatch(res, 6, 2 * 60)).toBe(true);
    // Monday 02:00 belongs to Sunday's night shift (not active) -> should NOT match
    expect(doesScheduleMatch(res, 1, 2 * 60)).toBe(false);
  });

  test("early morning start 02:00-14:00 wraps first pre-ping to previous evening (dayOffset -1)", () => {
    const res = computeAutoSchedule({
      mode: "auto",
      workStart: "02:00",
      workEnd: "14:00",
      weekdays: [1], // Monday only
    });
    expect(res.pings.map((p) => p.time)).toEqual(["22:00", "03:00", "08:00", "13:00"]);
    expect(res.pings[0].dayOffset).toBe(-1);

    // Sunday 22:00 fires to prepare for Monday 02:00
    expect(doesScheduleMatch(res, 0, 22 * 60)).toBe(true);
    // Monday 22:00 does NOT fire (Tuesday is not active)
    expect(doesScheduleMatch(res, 1, 22 * 60)).toBe(false);
  });

  test("caps daily windows at 4 even for 22h shift so windows never collide across days", () => {
    const res = computeAutoSchedule({
      mode: "auto",
      workStart: "06:00",
      workEnd: "04:00",
      weekdays: [0, 1, 2, 3, 4, 5, 6],
    });
    expect(res.pings.length).toBe(4);
    expect(res.pings.map((p) => p.time)).toEqual(["06:00", "11:00", "16:00", "21:00"]);
  });

  test("snaps all pings to 10-minute marks even for non-aligned working hours", () => {
    const res = computeAutoSchedule({
      mode: "auto",
      workStart: "09:15",
      workEnd: "17:15",
      weekdays: [1, 2, 3, 4, 5],
    });
    for (const p of res.pings) {
      expect(p.minuteOfDay % 10).toBe(0);
    }
  });
});

describe("computeManualSchedule & findNextScheduledRun", () => {
  test("deduplicates and sorts manual times and finds next run in timezone", () => {
    const computed = computeManualSchedule({
      mode: "manual",
      times: ["19:00", "04:00", "09:00", "14:00", "09:00"],
      weekdays: [0, 1, 2, 3, 4, 5, 6],
    });
    expect(computed.pings.map((p) => p.time)).toEqual(["04:00", "09:00", "14:00", "19:00"]);

    // 2026-11-28T10:30:00-06:00 (America/Chicago) -> next run is 14:00 in 210 minutes
    const now = new Date("2026-11-28T16:30:00.000Z");
    const next = findNextScheduledRun(computed, now, "America/Chicago");
    expect(next?.hhmm).toBe("14:00");
    expect(next?.inMinutes).toBe(210);
  });
});
