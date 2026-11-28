import type {
  AutoSchedule,
  ComputedPingSlot,
  ComputedSchedule,
  ManualSchedule,
  ScheduleConfig,
  TimelineSegment,
  Weekday,
} from "./types.ts";

export const WINDOW_MINUTES = 300; // 5 hours
export const DAY_MINUTES = 1440;   // 24 hours
export const SNAP_MINUTES = 10;    // Claude windows reset on 10-minute marks
export const MAX_DAILY_WINDOWS = 4; // 4 * 5h = 20h <= 24h (5 * 5h = 25h would overlap next day)

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseHHMM(value: string): number {
  const m = HHMM_RE.exec(value.trim());
  if (!m) {
    throw new Error(`Invalid HH:MM time: "${value}"`);
  }
  return Number.parseInt(m[1], 10) * 60 + Number.parseInt(m[2], 10);
}

export function formatHHMM(minutes: number): string {
  const norm = ((Math.round(minutes) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  const h = Math.floor(norm / 60);
  const m = norm % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function formatUnixHHMM(unixSeconds: number | null, timeZone: string): string {
  if (!unixSeconds || unixSeconds <= 0) return "none";
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = fmt.formatToParts(new Date(unixSeconds * 1000));
  const hour = Number.parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10) % 24;
  const minute = Number.parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export interface LocalTimeParts {
  year: number;
  month: number;
  day: number;
  dateKey: string; // YYYY-MM-DD
  weekday: Weekday;
  hour: number;
  minute: number;
  second: number;
  minuteOfDay: number;
  hhmm: string;
}

const WEEKDAY_MAP: Record<string, Weekday> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getLocalTimeParts(date: Date, timeZone: string): LocalTimeParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = fmt.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const year = Number.parseInt(get("year"), 10);
  const month = Number.parseInt(get("month"), 10);
  const day = Number.parseInt(get("day"), 10);
  const weekday = WEEKDAY_MAP[get("weekday")] ?? 0;
  const hour = Number.parseInt(get("hour"), 10) % 24;
  const minute = Number.parseInt(get("minute"), 10);
  const second = Number.parseInt(get("second"), 10);
  const minuteOfDay = hour * 60 + minute;
  return {
    year,
    month,
    day,
    dateKey: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    weekday,
    hour,
    minute,
    second,
    minuteOfDay,
    hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

function splitIntervalAcrossDay(
  startMin: number,
  durationMin: number,
  extra: Omit<TimelineSegment, "startMin" | "endMin"> = {}
): TimelineSegment[] {
  const s = ((startMin % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  const d = Math.min(DAY_MINUTES, Math.max(0, durationMin));
  if (d === 0) return [];
  if (s + d <= DAY_MINUTES) {
    return [{ startMin: s, endMin: s + d, ...extra }];
  }
  return [
    { startMin: s, endMin: DAY_MINUTES, ...extra },
    { startMin: 0, endMin: s + d - DAY_MINUTES, ...extra },
  ];
}

function buildWindowSegments(pings: ComputedPingSlot[]): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  pings.forEach((ping, idx) => {
    const label = `${ping.time}–${ping.resetTime}`;
    segments.push(...splitIntervalAcrossDay(ping.minuteOfDay, WINDOW_MINUTES, { label, windowIndex: idx }));
  });
  return segments;
}

/**
 * Auto-scheduling algorithm for Claude's 5-hour rolling windows:
 *
 * Given working hours [start, end] of duration D minutes (supports crossing midnight):
 * - Without pre-pinging, starting work at `start` yields ceil(D / 300) windows.
 * - By starting an initial window BEFORE `start` so its first reset lands inside
 *   (start, end), we fit up to `n = min(4, floor((D - 20) / 300) + 2)` consecutive
 *   5h windows overlapping working hours (capped at 4 because 4 * 5h = 20h <= 24h;
 *   5 windows = 25h would collide with the next day's first ping).
 * - The (n - 1) internal window boundaries span (n - 2) * 300 minutes, leaving
 *   `slack = D - (n - 2) * 300` minutes shared between the first and last partial
 *   windows. We split the slack evenly (capped at 300 min if D > 20h) and snap the
 *   first reset boundary to a 10-minute mark (matching Claude's 10-minute reset grid).
 * - Ping times are then spaced 5 hours apart starting 5 hours before that first reset.
 *
 * Example: 10:00–22:00 (D = 720 min):
 *   n = 4, span = 600, slack = 120, lead = 60 -> first reset at 11:00
 *   -> pings at 06:00, 11:00, 16:00, 21:00 (4 windows overlapping work instead of 3).
 */
export function computeAutoSchedule(schedule: AutoSchedule): ComputedSchedule {
  const startMin = parseHHMM(schedule.workStart);
  const endMin = parseHHMM(schedule.workEnd);
  const rawDiff = (endMin - startMin + DAY_MINUTES) % DAY_MINUTES;
  const durationMinutes = rawDiff === 0 ? DAY_MINUTES : rawDiff;
  const crossesMidnight = endMin <= startMin;
  const baselineWindows = Math.ceil(durationMinutes / WINDOW_MINUTES);

  const pings: ComputedPingSlot[] = [];

  if (durationMinutes < SNAP_MINUTES * 2) {
    // Very tiny working window (< 20 min): single ping snapped to 10-min mark
    const snapped = Math.floor(startMin / SNAP_MINUTES) * SNAP_MINUTES;
    pings.push({
      time: formatHHMM(snapped),
      minuteOfDay: snapped,
      dayOffset: 0,
      resetTime: formatHHMM(snapped + WINDOW_MINUTES),
    });
  } else {
    const maxFitting = Math.floor((durationMinutes - SNAP_MINUTES * 2) / WINDOW_MINUTES) + 2;
    const n = Math.min(MAX_DAILY_WINDOWS, Math.max(1, maxFitting));
    const boundarySpan = (n - 2) * WINDOW_MINUTES;
    const slack = durationMinutes - boundarySpan;

    let firstResetRaw: number;
    if (durationMinutes > MAX_DAILY_WINDOWS * WINDOW_MINUTES) {
      // > 20h work day: start the 4-window (20h) block right at workStart
      const snappedStart = Math.floor(startMin / SNAP_MINUTES) * SNAP_MINUTES;
      firstResetRaw = snappedStart + WINDOW_MINUTES;
    } else {
      const targetFirstReset = startMin + slack / 2;
      firstResetRaw = Math.round(targetFirstReset / SNAP_MINUTES) * SNAP_MINUTES;

      // Clamp strictly inside working hours so both first and last windows overlap work
      const minFirstReset = Math.ceil((startMin + 1) / SNAP_MINUTES) * SNAP_MINUTES;
      const maxFirstReset = Math.floor((startMin + durationMinutes - 1 - boundarySpan) / SNAP_MINUTES) * SNAP_MINUTES;
      if (firstResetRaw < minFirstReset) firstResetRaw = minFirstReset;
      if (firstResetRaw > maxFirstReset) firstResetRaw = maxFirstReset;
    }

    const firstPingRaw = firstResetRaw - WINDOW_MINUTES;
    for (let i = 0; i < n; i++) {
      const rawPing = firstPingRaw + i * WINDOW_MINUTES;
      const dayOffset = Math.floor(rawPing / DAY_MINUTES);
      const minuteOfDay = ((rawPing % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
      pings.push({
        time: formatHHMM(minuteOfDay),
        minuteOfDay,
        dayOffset,
        resetTime: formatHHMM(minuteOfDay + WINDOW_MINUTES),
      });
    }
  }

  return {
    mode: "auto",
    weekdays: normalizeWeekdays(schedule.weekdays),
    pings,
    workHours: {
      start: formatHHMM(startMin),
      end: formatHHMM(endMin),
      durationMinutes,
      crossesMidnight,
      workSegments: splitIntervalAcrossDay(startMin, durationMinutes, {
        label: `${formatHHMM(startMin)}–${formatHHMM(endMin)}`,
      }),
      baselineWindows,
      plannedWindows: pings.length,
    },
    windowSegments: buildWindowSegments(pings),
  };
}

export function computeManualSchedule(schedule: ManualSchedule): ComputedSchedule {
  const uniqueMinutes = Array.from(new Set(schedule.times.map(parseHHMM))).sort((a, b) => a - b);
  const pings: ComputedPingSlot[] = uniqueMinutes.map((minuteOfDay) => ({
    time: formatHHMM(minuteOfDay),
    minuteOfDay,
    dayOffset: 0,
    resetTime: formatHHMM(minuteOfDay + WINDOW_MINUTES),
  }));

  return {
    mode: "manual",
    weekdays: normalizeWeekdays(schedule.weekdays),
    pings,
    windowSegments: buildWindowSegments(pings),
  };
}

export function computeSchedule(schedule: ScheduleConfig): ComputedSchedule {
  return schedule.mode === "auto" ? computeAutoSchedule(schedule) : computeManualSchedule(schedule);
}

export function normalizeWeekdays(days: Weekday[]): Weekday[] {
  const set = new Set<Weekday>();
  for (const d of days) {
    if (Number.isInteger(d) && d >= 0 && d <= 6) {
      set.add(d as Weekday);
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

/**
 * Checks whether any ping slot fires at the given local (weekday, minuteOfDay),
 * respecting cross-midnight dayOffset so pre-midnight and post-midnight pings
 * fire relative to the configured working weekdays.
 */
export function doesScheduleMatch(
  computed: ComputedSchedule,
  currentWeekday: Weekday,
  currentMinuteOfDay: number
): boolean {
  if (computed.weekdays.length === 0 || computed.pings.length === 0) return false;
  for (const ping of computed.pings) {
    if (ping.minuteOfDay !== currentMinuteOfDay) continue;
    const anchorWeekday = (((currentWeekday - ping.dayOffset) % 7) + 7) % 7;
    if (computed.weekdays.includes(anchorWeekday as Weekday)) {
      return true;
    }
  }
  return false;
}

export interface NextRunInfo {
  hhmm: string;
  weekday: Weekday;
  inMinutes: number;
  atIso: string;
}

/**
 * Finds the next matching scheduled ping minute within the upcoming 7 days.
 */
export function findNextScheduledRun(
  computed: ComputedSchedule,
  now: Date,
  timeZone: string
): NextRunInfo | null {
  if (computed.weekdays.length === 0 || computed.pings.length === 0) return null;

  // Step minute-by-minute starting from the next full minute (up to 7 days = 10080 minutes).
  // Starting at the next minute is exact across DST transitions because we check Intl parts.
  const baseMs = Math.floor(now.getTime() / 60_000) * 60_000;
  for (let offset = 1; offset <= 7 * DAY_MINUTES; offset++) {
    const candidate = new Date(baseMs + offset * 60_000);
    const parts = getLocalTimeParts(candidate, timeZone);
    if (doesScheduleMatch(computed, parts.weekday, parts.minuteOfDay)) {
      return {
        hhmm: parts.hhmm,
        weekday: parts.weekday,
        inMinutes: offset,
        atIso: candidate.toISOString(),
      };
    }
  }
  return null;
}

export function validateScheduleConfig(input: unknown): ScheduleConfig {
  if (!input || typeof input !== "object") {
    throw new Error("Schedule must be an object");
  }
  const obj = input as Record<string, unknown>;
  const rawWeekdays = Array.isArray(obj.weekdays) ? obj.weekdays : [];
  const weekdays = normalizeWeekdays(
    rawWeekdays.filter((d): d is Weekday => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6)
  );

  if (obj.mode === "auto") {
    if (typeof obj.workStart !== "string" || typeof obj.workEnd !== "string") {
      throw new Error("Auto schedule requires workStart and workEnd in HH:MM format");
    }
    const startMin = parseHHMM(obj.workStart);
    const endMin = parseHHMM(obj.workEnd);
    return {
      mode: "auto",
      workStart: formatHHMM(startMin),
      workEnd: formatHHMM(endMin),
      weekdays,
    };
  }

  if (obj.mode === "manual") {
    if (!Array.isArray(obj.times)) {
      throw new Error("Manual schedule requires a times array");
    }
    const parsed = Array.from(
      new Set(
        obj.times
          .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          .map((t) => formatHHMM(parseHHMM(t)))
      )
    ).sort();
    return {
      mode: "manual",
      times: parsed,
      weekdays,
    };
  }

  throw new Error(`Unknown schedule mode: "${String(obj.mode)}"`);
}
