export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6; // 0 = Sunday .. 6 = Saturday

export type ProviderKind = "claude" | "codex" | "antigravity" | string;

export interface ManualSchedule {
  mode: "manual";
  times: string[]; // ["06:00", "11:00", "16:00", "21:00"]
  weekdays: Weekday[];
}

export interface AutoSchedule {
  mode: "auto";
  workStart: string; // "HH:MM"
  workEnd: string;   // "HH:MM" (may be < workStart when crossing midnight)
  weekdays: Weekday[];
}

export type ScheduleConfig = ManualSchedule | AutoSchedule;

export type AccountScheduleMode = "shared" | "custom" | "excluded";

export interface AccountOverride {
  mode: AccountScheduleMode;
  schedule?: ScheduleConfig;
}

export interface AppSettings {
  schedulerEnabled: boolean;
  sharedSchedule: ScheduleConfig;
  accountOverrides: Record<string, AccountOverride>;
  antigravityPingEnabled: boolean;
  maxTries: number;
  /** Soonest-reset-first routing: boost the Claude account whose weekly limit resets first. */
  routingEnabled: boolean;
}

export interface RoutingStatus {
  enabled: boolean;
  preferredId: string | null;
  preferredEmail: string | null;
  reason: string;
  lastAppliedAt: string | null;
  error: string | null;
}

export interface ComputedPingSlot {
  time: string;        // "HH:MM"
  minuteOfDay: number; // 0..1439
  dayOffset: number;   // -1, 0, +1 relative to working weekday
  resetTime: string;   // "HH:MM" (5h after ping)
}

export interface TimelineSegment {
  startMin: number; // 0..1440
  endMin: number;   // 0..1440
  label?: string;
  windowIndex?: number;
}

export interface ComputedSchedule {
  mode: "auto" | "manual";
  weekdays: Weekday[];
  pings: ComputedPingSlot[];
  workHours?: {
    start: string;
    end: string;
    durationMinutes: number;
    crossesMidnight: boolean;
    workSegments: TimelineSegment[];
    baselineWindows: number;
    plannedWindows: number;
  };
  windowSegments: TimelineSegment[];
}

export interface ClaudeQuota {
  kind: "claude";
  reset5h: number | null;        // unix seconds
  utilization5h: number | null;  // 0..1
  status5h: string | null;
  reset7d: number | null;        // unix seconds
  utilization7d: number | null;  // 0..1
  status7d: string | null;
  observedAt: string | null;
  windowRunning: boolean;
}

export interface CodexQuota {
  kind: "codex";
  windowMinutes: number | null;
  usedPercent: number | null;    // 0..100
  resetAt: number | null;        // unix seconds
  planType: string | null;
  observedAt: string | null;
  note: string;
}

export interface AntigravityQuota {
  kind: "antigravity";
  observedAt: string | null;
  note: string;
}

export interface GenericQuota {
  kind: "other";
  observedAt: string | null;
  note: string;
}

export type AccountQuota = ClaudeQuota | CodexQuota | AntigravityQuota | GenericQuota;

export interface HubAccount {
  id: string;
  name: string;
  provider: ProviderKind;
  email: string;
  disabled: boolean;
  status: string;
  unavailable: boolean;
  /** Hub routing priority (higher goes first). 0 when unset. */
  priority: number;
  quota: AccountQuota;
  /** The hub can't renew this login anymore; only a new sign-in fixes it. */
  requiresSignIn?: boolean;
  /** The hub's word for how renewals are going, like "renewal_verified". */
  renewalState?: string | null;
  /** Why the last renewal failed, if it did. */
  refreshError?: string | null;
  /** When the current access token runs out (ISO). */
  tokenExpiresAt?: string | null;
  /** When the hub started using this login (ISO): a sign-in, or a hub restart. */
  adoptedAt?: string | null;
  /** Last successful renewal since then (ISO). */
  lastRenewedAt?: string | null;
  /** The hub's latest error message for this account, if any. */
  statusMessage?: string | null;
}

export type EventLevel = "info" | "success" | "warn" | "error";
export type EventAction = "scheduled" | "manual" | "dry-run" | "gotify" | "system";

export interface LogEvent {
  id: number;
  time: string; // ISO-8601
  account: string;
  action: EventAction;
  result: string;
  level: EventLevel;
}

export interface PingRunResult {
  ok: boolean;
  dryRun: boolean;
  action: "scheduled" | "manual" | "dry-run";
  tries: number;
  maxTries: number;
  targetAccounts: string[];
  dueBefore: string[];
  started: Array<{ id: string; email: string; reset5h: number | null; tryNumber: number }>;
  alreadyRunning: Array<{ id: string; email: string; reset5h: number | null }>;
  stillIdle: Array<{ id: string; email: string }>;
  antigravity: {
    attempted: boolean;
    wouldAttempt?: boolean;
    ok?: boolean;
    message?: string;
  };
  error?: string;
  summary: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  schedulerEnabled: true,
  sharedSchedule: {
    mode: "auto",
    workStart: "10:00",
    workEnd: "22:00",
    weekdays: [0, 1, 2, 3, 4, 5, 6],
  },
  accountOverrides: {},
  antigravityPingEnabled: false,
  maxTries: 6,
  routingEnabled: true,
};
