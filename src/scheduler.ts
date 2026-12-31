import { isGotifyConfigured, type AppConfig } from "./config.ts";
import { gotifyNotifier, type Notifier } from "./gotify.ts";
import type { HubClientLike } from "./hub.ts";
import { LoginMonitor, type LoginsReport } from "./logins.ts";
import type { Pinger, PingOptions } from "./pinger.ts";
import type { Router } from "./router.ts";
import {
  computeSchedule,
  doesScheduleMatch,
  findNextScheduledRun,
  getLocalTimeParts,
  type NextRunInfo,
} from "./schedule.ts";
import type { Store } from "./store.ts";
import type { AccountScheduleMode, ComputedSchedule, HubAccount, PingRunResult } from "./types.ts";

export interface EnrichedAccount extends HubAccount {
  lastPingAt: string | null;
  scheduleMode: AccountScheduleMode | null;
  computedSchedule: ComputedSchedule | null;
  nextRun: NextRunInfo | null;
}

export class SchedulerService {
  private accounts: HubAccount[] = [];
  private lastRefreshAt: string | null = null;
  private hubError: string | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private readonly logins: LoginMonitor;

  constructor(
    private readonly config: AppConfig,
    private readonly hub: HubClientLike,
    private readonly store: Store,
    private readonly pinger: Pinger,
    private readonly router: Router,
    notify?: Notifier
  ) {
    this.logins = new LoginMonitor(
      store,
      notify ?? gotifyNotifier(config),
      config.timeZone,
      config.hubPanelUrl
    );
  }

  start(): void {
    // Initial hub fetch immediately (non-blocking)
    void this.refreshAccounts();

    // Refresh accounts from hub every ~1 min
    this.refreshTimer = setInterval(() => {
      void this.refreshAccounts();
    }, this.config.refreshIntervalMs);

    // Check schedule every 15s (fires once per matching minute once second >= 5, deduplicated in SQLite)
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, 15_000);
  }

  stop(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.refreshTimer = null;
    this.tickTimer = null;
  }

  async refreshAccounts(): Promise<HubAccount[]> {
    try {
      const fresh = await this.hub.fetchAccounts();
      this.accounts = fresh;
      this.lastRefreshAt = new Date().toISOString();
      this.hubError = null;
      // Pings level priorities on purpose; leave them alone until the run ends.
      if (!this.pinger.isInFlight()) {
        await this.applyRouting();
      }
      try {
        await this.logins.check(fresh);
      } catch (err) {
        console.warn("[early-bird] login check failed:", err);
      }
      return fresh;
    } catch (err) {
      this.hubError = err instanceof Error ? err.message : String(err);
      return this.accounts;
    }
  }

  /** Update hub priorities from the latest account list and the current setting. */
  async applyRouting(): Promise<void> {
    const settings = this.store.getSettings(this.config.defaultMaxTries);
    await this.router.apply(this.accounts, { enabled: settings.routingEnabled });
  }

  /**
   * Run a ping with priorities levelled, so the hub's round-robin can reach every
   * Claude account (a boosted account would otherwise catch every ping).
   */
  private async runPing(options: PingOptions): Promise<PingRunResult> {
    const settings = this.store.getSettings(this.config.defaultMaxTries);
    const level = settings.routingEnabled && !options.dryRun;
    if (level) {
      if (this.accounts.length === 0) await this.refreshAccounts();
      await this.router.apply(this.accounts, { enabled: true, level: true });
    }
    try {
      return await this.pinger.run(options);
    } finally {
      if (level) await this.refreshAccounts();
    }
  }

  private setAccountsFromPing(fresh: HubAccount[]): void {
    this.accounts = fresh;
    this.lastRefreshAt = new Date().toISOString();
    this.hubError = null;
  }

  async tick(now = new Date()): Promise<void> {
    const settings = this.store.getSettings(this.config.defaultMaxTries);
    if (!settings.schedulerEnabled) return;
    if (this.pinger.isInFlight()) return;

    const parts = getLocalTimeParts(now, this.config.timeZone);
    // Wait until at least 5 seconds past the minute so windows resetting at HH:MM:00 have reset <= now
    if (parts.second < 5) return;

    const slotKey = `${parts.dateKey} ${parts.hhmm}`;
    const firedSlots = this.store.getFiredSlots();

    const matchedScopes: string[] = [];
    const targetClaudeIds = new Set<string>();
    let includeAntigravity = false;

    // Ensure we know current accounts if cache is empty
    if (this.accounts.length === 0) {
      await this.refreshAccounts();
    }

    const enabledClaude = this.accounts.filter((a) => a.provider === "claude" && !a.disabled);

    // 1. Check shared schedule
    const sharedComputed = computeSchedule(settings.sharedSchedule);
    if (
      firedSlots["shared"] !== slotKey &&
      doesScheduleMatch(sharedComputed, parts.weekday, parts.minuteOfDay)
    ) {
      matchedScopes.push("shared");
      for (const acc of enabledClaude) {
        const ov = settings.accountOverrides[acc.id];
        if (!ov || ov.mode === "shared") {
          targetClaudeIds.add(acc.id);
        }
      }
      if (settings.antigravityPingEnabled) {
        includeAntigravity = true;
      }
    }

    // 2. Check per-account custom schedules
    for (const acc of enabledClaude) {
      const ov = settings.accountOverrides[acc.id];
      if (ov?.mode === "custom" && ov.schedule) {
        const scopeKey = `account:${acc.id}`;
        if (firedSlots[scopeKey] === slotKey) continue;
        const accComputed = computeSchedule(ov.schedule);
        if (doesScheduleMatch(accComputed, parts.weekday, parts.minuteOfDay)) {
          matchedScopes.push(scopeKey);
          targetClaudeIds.add(acc.id);
        }
      }
    }

    if (matchedScopes.length === 0) return;

    // Mark fired before running so overlapping ticks never double-fire
    this.store.markSlotsFired(matchedScopes, slotKey);

    if (targetClaudeIds.size === 0 && !includeAntigravity) return;

    await this.runPing({
      action: "scheduled",
      dryRun: false,
      claudeAccountIds: Array.from(targetClaudeIds),
      includeAntigravity,
      onAccountsRefreshed: (fresh) => this.setAccountsFromPing(fresh),
    });
  }

  async triggerManualPing(params: {
    dryRun?: boolean;
    accountId?: string;
    includeAntigravity?: boolean;
  }): Promise<PingRunResult> {
    const settings = this.store.getSettings(this.config.defaultMaxTries);

    if (params.accountId) {
      if (this.accounts.length === 0) {
        await this.refreshAccounts();
      }
      const acc = this.accounts.find((a) => a.id === params.accountId);
      if (acc && acc.provider === "antigravity") {
        return this.runPing({
          action: "manual",
          dryRun: Boolean(params.dryRun),
          claudeAccountIds: [],
          includeAntigravity: true,
          antigravityLabel: acc.email,
          onAccountsRefreshed: (fresh) => this.setAccountsFromPing(fresh),
        });
      }
      return this.runPing({
        action: "manual",
        dryRun: Boolean(params.dryRun),
        claudeAccountIds: [params.accountId],
        includeAntigravity: false,
        onAccountsRefreshed: (fresh) => this.setAccountsFromPing(fresh),
      });
    }

    return this.runPing({
      action: "manual",
      dryRun: Boolean(params.dryRun),
      includeAntigravity: params.includeAntigravity ?? settings.antigravityPingEnabled,
      onAccountsRefreshed: (fresh) => this.setAccountsFromPing(fresh),
    });
  }

  /** True once the hub has answered and its last refresh worked. */
  isHubOk(): boolean {
    return this.hubError === null && this.lastRefreshAt !== null;
  }

  /** Login health, judged as of the last successful refresh so stale data isn't misread. */
  getLoginsReport(): LoginsReport & { hubOk: boolean; checkedAt: string | null } {
    const asOfMs = this.lastRefreshAt ? Date.parse(this.lastRefreshAt) : Date.now();
    return {
      ...this.logins.report(this.accounts, asOfMs),
      hubOk: this.isHubOk(),
      checkedAt: this.lastRefreshAt,
    };
  }

  getDashboardState() {
    const now = new Date();
    const nowSec = Math.floor(now.getTime() / 1000);
    const settings = this.store.getSettings(this.config.defaultMaxTries);
    const lastPings = this.store.getLastPings();
    const sharedComputed = computeSchedule(settings.sharedSchedule);
    const sharedNextRun = settings.schedulerEnabled
      ? findNextScheduledRun(sharedComputed, now, this.config.timeZone)
      : null;

    const accounts: EnrichedAccount[] = this.accounts.map((acc) => {
      // Re-evaluate windowRunning against current clock so UI stays accurate between refreshes
      let quota = acc.quota;
      if (quota.kind === "claude") {
        quota = {
          ...quota,
          windowRunning: quota.reset5h !== null && quota.reset5h > nowSec,
        };
      }

      if (acc.provider === "claude") {
        const ov = settings.accountOverrides[acc.id];
        const mode: AccountScheduleMode = ov?.mode ?? "shared";
        let computed: ComputedSchedule | null = null;
        let nextRun: NextRunInfo | null = null;
        if (mode === "shared") {
          computed = sharedComputed;
          nextRun = sharedNextRun;
        } else if (mode === "custom" && ov?.schedule) {
          computed = computeSchedule(ov.schedule);
          nextRun = settings.schedulerEnabled
            ? findNextScheduledRun(computed, now, this.config.timeZone)
            : null;
        }
        return {
          ...acc,
          quota,
          lastPingAt: lastPings[acc.id] ?? null,
          scheduleMode: mode,
          computedSchedule: computed,
          nextRun,
        };
      }

      return {
        ...acc,
        quota,
        lastPingAt: lastPings[acc.id] ?? null,
        scheduleMode: null,
        computedSchedule: null,
        nextRun: null,
      };
    });

    // Compute overall earliest next run across shared + custom enabled accounts
    let nextOverallRun: NextRunInfo | null = sharedNextRun;
    for (const acc of accounts) {
      if (acc.provider === "claude" && !acc.disabled && acc.nextRun) {
        if (!nextOverallRun || acc.nextRun.inMinutes < nextOverallRun.inMinutes) {
          nextOverallRun = acc.nextRun;
        }
      }
    }

    const localNow = getLocalTimeParts(now, this.config.timeZone);

    return {
      now: now.toISOString(),
      localTime: localNow.hhmm,
      localMinuteOfDay: localNow.minuteOfDay,
      localWeekday: localNow.weekday,
      timeZone: this.config.timeZone,
      hubUrl: this.config.hubUrl,
      hubConfigured: Boolean(this.config.hubManagementKey && this.config.hubApiKey),
      gotifyConfigured: isGotifyConfigured(this.config),
      claudeModel: this.config.claudeModel,
      geminiModel: this.config.geminiModel,
      lastRefreshAt: this.lastRefreshAt,
      hubError: this.hubError,
      pingInFlight: this.pinger.isInFlight(),
      routing: this.router.getStatus(),
      logins: this.getLoginsReport(),
      settings,
      sharedComputed,
      nextRun: nextOverallRun,
      accounts,
      events: this.store.getEvents(200),
    };
  }
}
