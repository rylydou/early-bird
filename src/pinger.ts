import type { AppConfig } from "./config.ts";
import { gotifyNotifier, type Notifier } from "./gotify.ts";
import type { HubClientLike } from "./hub.ts";
import { windowBlocked } from "./router.ts";
import { formatUnixHHMM } from "./schedule.ts";
import type { Store } from "./store.ts";
import type { HubAccount, PingRunResult } from "./types.ts";

/** Alert when the same account stays idle this many scheduled runs in a row. */
export const IDLE_ALERT_RUNS = 2;

interface IdleStreak {
  email: string;
  count: number;
  alerted: boolean;
}

export interface PingOptions {
  dryRun?: boolean;
  action: "scheduled" | "manual";
  /** Specific Claude account IDs to ensure are running. If omitted, all enabled non-excluded Claude accounts. */
  claudeAccountIds?: string[];
  /** Whether to send the optional best-effort Gemini ping. */
  includeAntigravity?: boolean;
  /** Optional single Antigravity account label if manually pinging an Antigravity row. */
  antigravityLabel?: string;
  /** Optional custom sleep function for testing (defaults to Bun.sleep). */
  sleepFn?: (ms: number) => Promise<void>;
  /** Optional callback whenever fresh accounts are fetched from hub. */
  onAccountsRefreshed?: (accounts: HubAccount[]) => void;
}

function isClaudeRunning(acc: HubAccount, nowSec: number): boolean {
  if (acc.quota.kind !== "claude") return false;
  return acc.quota.reset5h !== null && acc.quota.reset5h > nowSec;
}

/** At its weekly limit, so a ping can't start a window until the weekly reset. */
function isWeeklyLimited(acc: HubAccount, nowSec: number): boolean {
  const q = acc.quota;
  return q.kind === "claude" && windowBlocked(q.reset7d, q.utilization7d, q.status7d, nowSec);
}

/** The hub can't renew this login, and its last access token has run out. */
function isSignedOut(acc: HubAccount, nowSec: number): boolean {
  if (!acc.requiresSignIn) return false;
  const expiresMs = Date.parse(acc.tokenExpiresAt ?? "");
  return !Number.isFinite(expiresMs) || expiresMs <= nowSec * 1000;
}

export class Pinger {
  private inFlight = false;
  private readonly notify: Notifier;

  constructor(
    private readonly config: AppConfig,
    private readonly hub: HubClientLike,
    private readonly store: Store,
    notify?: Notifier
  ) {
    this.notify = notify ?? gotifyNotifier(config);
  }

  isInFlight(): boolean {
    return this.inFlight;
  }

  async run(options: PingOptions): Promise<PingRunResult> {
    if (this.inFlight) {
      throw new Error("A ping run is already in progress");
    }

    const dryRun = Boolean(options.dryRun);
    const logAction = dryRun ? "dry-run" : options.action;
    const settings = this.store.getSettings(this.config.defaultMaxTries);
    const maxTries = Math.max(1, Math.min(20, settings.maxTries || this.config.defaultMaxTries));
    const sleep = options.sleepFn ?? ((ms: number) => Bun.sleep(ms));

    this.inFlight = true;
    try {
      let accounts = await this.hub.fetchAccounts();
      options.onAccountsRefreshed?.(accounts);

      const nowSec = Math.floor(Date.now() / 1000);
      const claudeEnabled = accounts.filter((a) => a.provider === "claude" && !a.disabled);

      // Resolve which Claude accounts we want running
      let targets: HubAccount[];
      if (options.claudeAccountIds !== undefined) {
        const want = new Set(options.claudeAccountIds);
        targets = claudeEnabled.filter((a) => want.has(a.id));
      } else {
        targets = claudeEnabled.filter((a) => {
          const override = settings.accountOverrides[a.id];
          return !override || override.mode !== "excluded";
        });
      }

      const targetIds = new Set(targets.map((t) => t.id));
      const alreadyRunning: PingRunResult["alreadyRunning"] = [];
      let due = targets.filter((a) => !isClaudeRunning(a, nowSec));

      for (const acc of targets) {
        if (isClaudeRunning(acc, nowSec)) {
          const reset5h = acc.quota.kind === "claude" ? acc.quota.reset5h : null;
          alreadyRunning.push({ id: acc.id, email: acc.email, reset5h });
        }
      }

      // A ping can't start a window on an account at its weekly limit, so leave those out.
      const weeklyLimited = due.filter((a) => isWeeklyLimited(a, nowSec));
      // Neither can one whose login has died. The login alert covers those.
      const signedOut = due.filter((a) => !weeklyLimited.includes(a) && isSignedOut(a, nowSec));
      const skippedIds = new Set([...weeklyLimited, ...signedOut].map((a) => a.id));
      due = due.filter((a) => !skippedIds.has(a.id));

      const dueBeforeEmails = due.map((a) => a.email);
      const started: PingRunResult["started"] = [];
      const startedIds = new Set<string>();

      // Track which Claude accounts were idle before the loop so we also notice incidental wakeups
      const idleBeforeAll = new Set(
        claudeEnabled.filter((a) => !isClaudeRunning(a, nowSec)).map((a) => a.id)
      );

      if (dryRun) {
        const parts: string[] = [];
        if (due.length > 0) {
          parts.push(`Would ping up to ${maxTries}x for: ${due.map((a) => a.email).join(", ")}`);
        } else if (targets.length > 0) {
          parts.push(`All ${targets.length} target Claude account(s) already running`);
        } else if (!options.includeAntigravity) {
          parts.push("No eligible Claude accounts selected");
        }
        if (alreadyRunning.length > 0 && due.length > 0) {
          parts.push(`already running: ${alreadyRunning.map((a) => a.email).join(", ")}`);
        }
        if (weeklyLimited.length > 0) {
          parts.push(`at weekly limit, skipped: ${weeklyLimited.map((a) => a.email).join(", ")}`);
        }
        if (signedOut.length > 0) {
          parts.push(`needs a new sign-in, skipped: ${signedOut.map((a) => a.email).join(", ")}`);
        }
        if (options.includeAntigravity) {
          parts.push(`would send 1 best-effort Gemini ping (${this.config.geminiModel})`);
        }
        const summary = parts.join(" · ");

        this.store.addEvent({
          account: targets.length === 1 ? targets[0].email : options.antigravityLabel ?? "all",
          action: "dry-run",
          result: summary,
          level: "info",
        });

        return {
          ok: true,
          dryRun: true,
          action: "dry-run",
          tries: 0,
          maxTries,
          targetAccounts: targets.map((a) => a.email),
          dueBefore: dueBeforeEmails,
          started: [],
          alreadyRunning,
          stillIdle: due.map((a) => ({ id: a.id, email: a.email })),
          antigravity: {
            attempted: false,
            wouldAttempt: Boolean(options.includeAntigravity),
            message: options.includeAntigravity
              ? `Would ping ${this.config.geminiModel} (best-effort)`
              : undefined,
          },
          summary,
        };
      }

      for (const acc of weeklyLimited) {
        const reset7d = acc.quota.kind === "claude" ? acc.quota.reset7d : null;
        this.store.addEvent({
          account: acc.email,
          action: logAction,
          result: `At its weekly limit until ${formatUnixHHMM(reset7d, this.config.timeZone)}, skipped`,
          level: "info",
        });
      }

      for (const acc of signedOut) {
        this.store.addEvent({
          account: acc.email,
          action: logAction,
          result: "Needs a new sign-in on the hub, skipped",
          level: "warn",
        });
      }

      // Real ping loop: rotate-and-recheck
      let tries = 0;
      while (due.length > 0 && tries < maxTries) {
        tries += 1;
        await this.hub.pingClaude();
        await sleep(this.config.pingRecheckDelayMs);

        accounts = await this.hub.fetchAccounts();
        options.onAccountsRefreshed?.(accounts);

        const checkNowSec = Math.floor(Date.now() / 1000);
        const nowIso = new Date().toISOString();

        for (const acc of accounts) {
          if (acc.provider !== "claude" || acc.disabled) continue;
          if (idleBeforeAll.has(acc.id) && !startedIds.has(acc.id) && isClaudeRunning(acc, checkNowSec)) {
            startedIds.add(acc.id);
            const reset5h = acc.quota.kind === "claude" ? acc.quota.reset5h : null;
            this.store.setLastPing(acc.id, nowIso);
            const resetLabel = formatUnixHHMM(reset5h, this.config.timeZone);
            this.store.addEvent({
              account: acc.email,
              action: logAction,
              result: `Window started on try ${tries}/${maxTries} (resets ${resetLabel})`,
              level: "success",
            });
            if (targetIds.has(acc.id)) {
              started.push({ id: acc.id, email: acc.email, reset5h, tryNumber: tries });
            }
          }
        }

        due = accounts.filter(
          (a) =>
            targetIds.has(a.id) &&
            !skippedIds.has(a.id) &&
            a.provider === "claude" &&
            !a.disabled &&
            !isClaudeRunning(a, checkNowSec)
        );
      }

      // Log skipped-already-running when nothing needed pinging
      if (dueBeforeEmails.length === 0 && alreadyRunning.length > 0) {
        this.store.addEvent({
          account: targets.length === 1 ? targets[0].email : "all",
          action: logAction,
          result: `Already running (${alreadyRunning
            .map((a) => `${a.email} resets ${formatUnixHHMM(a.reset5h, this.config.timeZone)}`)
            .join(", ")})`,
          level: "info",
        });
      }

      // Log any still-idle targets
      const stillIdle = due.map((a) => ({ id: a.id, email: a.email }));
      for (const acc of stillIdle) {
        this.store.addEvent({
          account: acc.email,
          action: logAction,
          result: `Still not running after ${tries}/${maxTries} ping(s)`,
          level: "error",
        });
      }

      // Optional best-effort Gemini (Antigravity) ping
      const antigravityResult: PingRunResult["antigravity"] = { attempted: false };
      if (options.includeAntigravity) {
        antigravityResult.attempted = true;
        try {
          await this.hub.pingGemini();
          const nowIso = new Date().toISOString();
          for (const acc of accounts) {
            if (acc.provider === "antigravity" && !acc.disabled) {
              this.store.setLastPing(acc.id, nowIso);
            }
          }
          antigravityResult.ok = true;
          antigravityResult.message = `Pinged ${this.config.geminiModel} (best-effort)`;
          this.store.addEvent({
            account: options.antigravityLabel ?? "antigravity",
            action: logAction,
            result: antigravityResult.message,
            level: "success",
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          antigravityResult.ok = false;
          antigravityResult.message = `Best-effort ping failed: ${msg}`;
          this.store.addEvent({
            account: options.antigravityLabel ?? "antigravity",
            action: logAction,
            result: antigravityResult.message,
            level: "warn",
          });
        }
      }

      if (options.action === "scheduled") {
        const healthyIds = [...started.map((s) => s.id), ...alreadyRunning.map((a) => a.id)];
        await this.trackIdleStreaks(stillIdle, healthyIds, tries);
        await this.trackRunFailure(null);
      }

      const summaryParts: string[] = [];
      if (started.length > 0) {
        summaryParts.push(
          `Started ${started.length} window(s) in ${tries} ping(s): ${started
            .map((s) => `${s.email} (resets ${formatUnixHHMM(s.reset5h, this.config.timeZone)})`)
            .join(", ")}`
        );
      }
      if (stillIdle.length > 0) {
        summaryParts.push(`Still idle after ${tries} ping(s): ${stillIdle.map((s) => s.email).join(", ")}`);
      }
      if (started.length === 0 && stillIdle.length === 0 && alreadyRunning.length > 0) {
        summaryParts.push(`All ${alreadyRunning.length} target Claude account(s) already running`);
      }
      if (antigravityResult.attempted && antigravityResult.message) {
        summaryParts.push(`Gemini: ${antigravityResult.message}`);
      }
      if (summaryParts.length === 0) {
        summaryParts.push("Nothing to ping");
      }

      return {
        ok: stillIdle.length === 0,
        dryRun: false,
        action: options.action,
        tries,
        maxTries,
        targetAccounts: targets.map((a) => a.email),
        dueBefore: dueBeforeEmails,
        started,
        alreadyRunning,
        stillIdle,
        antigravity: antigravityResult,
        summary: summaryParts.join(" · "),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.store.addEvent({
        account: "hub",
        action: logAction,
        result: `Ping run failed: ${msg}`,
        level: "error",
      });

      if (!dryRun && options.action === "scheduled") {
        await this.trackRunFailure(msg);
      }

      return {
        ok: false,
        dryRun,
        action: logAction,
        tries: 0,
        maxTries,
        targetAccounts: [],
        dueBefore: [],
        started: [],
        alreadyRunning: [],
        stillIdle: [],
        antigravity: { attempted: false },
        error: msg,
        summary: `Failed: ${msg}`,
      };
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * Alert once when an account stays idle IDLE_ALERT_RUNS scheduled runs in a row,
   * and once more when it starts a window again.
   */
  private async trackIdleStreaks(
    stillIdle: Array<{ id: string; email: string }>,
    healthyIds: string[],
    tries: number
  ): Promise<void> {
    const streaks = this.store.getJson<Record<string, IdleStreak>>("idle_streaks", {});
    for (const acc of stillIdle) {
      const streak = streaks[acc.id] ?? { email: acc.email, count: 0, alerted: false };
      streak.email = acc.email;
      streak.count += 1;
      if (streak.count >= IDLE_ALERT_RUNS && !streak.alerted) {
        streak.alerted = await this.alert(
          "Claude window not starting",
          `${acc.email} stayed idle after ${tries} ping(s) at the last ${streak.count} scheduled times. ` +
            `Check its login and cooldowns in the hub's web panel.`,
          5
        );
      }
      streaks[acc.id] = streak;
    }
    for (const id of healthyIds) {
      const streak = streaks[id];
      if (!streak) continue;
      if (streak.alerted) {
        await this.alert("Claude window starting again", `${streak.email} started a window again.`, 4);
      }
      delete streaks[id];
    }
    this.store.setJson("idle_streaks", streaks);
  }

  /** Alert on the first failed scheduled run in a row, and once when runs work again. */
  private async trackRunFailure(error: string | null): Promise<void> {
    const alerted = this.store.getJson<boolean>("run_failure_alerted", false);
    if (error !== null && !alerted) {
      if (await this.alert("Scheduled ping failed", error, 8)) {
        this.store.setJson("run_failure_alerted", true);
      }
    } else if (error === null && alerted) {
      await this.alert("Scheduled pings working again", "The last scheduled ping run reached the hub.", 4);
      this.store.setJson("run_failure_alerted", false);
    }
  }

  /** Send an alert and log it. True if it was delivered. */
  private async alert(title: string, message: string, priority: number): Promise<boolean> {
    const res = await this.notify(title, message, priority);
    if (res.sent) {
      this.store.addEvent({
        account: "gotify",
        action: "gotify",
        result: res.ok ? `Sent alert: ${title}. ${message}` : `Alert failed: ${res.error}`,
        level: !res.ok ? "error" : priority >= 5 ? "warn" : "info",
      });
    }
    return res.sent && res.ok;
  }
}
