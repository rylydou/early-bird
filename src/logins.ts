import type { Notifier } from "./gotify.ts";
import type { Store } from "./store.ts";
import type { HubAccount } from "./types.ts";

/**
 * Watches the hub's logins and sends one alert per account when something needs
 * attention, plus one when it's fixed.
 *
 * The hub forgets its login state when it restarts (a dead login looks fine until the
 * next failed renewal), so a sign-in or renewal problem only counts as fixed once the
 * hub holds a newer access token than it did when the problem started.
 */

/** Claude logins on the hub have stopped renewing about 30 days after sign-in. */
export const LOGIN_LIFETIME_DAYS = 30;
export const SIGN_IN_REMINDER_DAYS = 25;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** The hub retries failed renewals every 5 minutes, so ignore short outages. */
export const RENEWING_CONFIRM_MS = 30 * MINUTE_MS;
/** One rejected request can clear up on its own. */
export const REJECTED_CONFIRM_MS = 10 * MINUTE_MS;
/** Wait between tries when Gotify can't be reached. */
const RESEND_MS = 5 * MINUTE_MS;

/** The hub turns these accounts off by itself. */
const BLOCKED = /tos_violation|account_on_hold/i;
const UNAUTHORIZED = /unauthori[sz]ed|invalid_grant|refresh token (has )?expired|revoked/i;
const REFUSED = /payment_required/i;

export type ProblemKind = "sign-in" | "blocked" | "refused" | "renewing";

/** A worse problem replaces a milder one, and sends its own alert. */
const RANK: Record<ProblemKind, number> = { renewing: 1, refused: 2, "sign-in": 2, blocked: 3 };

interface Detected {
  kind: ProblemKind;
  /** How long it has to last before it counts. */
  confirmMs: number;
  /** Only fixed once the hub gets a newer access token. */
  needsNewToken: boolean;
}

interface OpenProblem extends Detected {
  since: string;
  alerted: boolean;
  /** When the access token held at the start of the problem runs out. */
  tokenExpiresAt: string | null;
}

interface SignInRecord {
  signedInAt: string | null;
  adoptedAt: string | null;
  tokenExpiresAt: string | null;
}

export interface LoginHealth {
  id: string;
  email: string;
  provider: string;
  problem: ProblemKind | null;
  since: string | null;
  signedInAt: string | null;
  signedInDays: number | null;
  /** Claude only: old enough that it should be signed in again soon. */
  signInDue: boolean;
}

export interface LoginsReport {
  /** Accounts with a problem right now. */
  problems: number;
  signInDue: number;
  accounts: LoginHealth[];
}

const PROBLEMS_KEY = "login_problems";
const SIGN_INS_KEY = "signin_dates";
const REMINDERS_KEY = "signin_reminders";

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function providerLabel(provider: string): string {
  if (provider === "claude") return "Claude";
  if (provider === "codex") return "ChatGPT";
  if (provider === "antigravity") return "Google";
  return provider;
}

/** What the hub says is wrong with an account right now. Quota cooldowns don't count. */
export function detectProblem(acc: HubAccount): Detected | null {
  const message = acc.statusMessage ?? "";
  if (BLOCKED.test(message) || BLOCKED.test(acc.refreshError ?? "")) {
    return { kind: "blocked", confirmMs: 0, needsNewToken: false };
  }
  if (acc.disabled) return null; // Turned off on purpose
  if (acc.requiresSignIn) {
    return { kind: "sign-in", confirmMs: 0, needsNewToken: true };
  }
  if (UNAUTHORIZED.test(message)) {
    return { kind: "sign-in", confirmMs: REJECTED_CONFIRM_MS, needsNewToken: false };
  }
  if (REFUSED.test(message) && acc.unavailable) {
    return { kind: "refused", confirmMs: REJECTED_CONFIRM_MS, needsNewToken: false };
  }
  if (acc.refreshError || acc.renewalState === "retry_scheduled") {
    return { kind: "renewing", confirmMs: RENEWING_CONFIRM_MS, needsNewToken: true };
  }
  return null;
}

function hasNewerToken(acc: HubAccount, problem: OpenProblem): boolean {
  const now = parseMs(acc.tokenExpiresAt);
  const before = parseMs(problem.tokenExpiresAt);
  // Without both times there's nothing to compare, so trust the hub's state.
  return now === null || before === null || now > before;
}

function isConfirmed(problem: OpenProblem, nowMs: number): boolean {
  return nowMs - Date.parse(problem.since) >= problem.confirmMs;
}

export class LoginMonitor {
  private busy = false;
  /** When sending last failed, so an unreachable Gotify doesn't fill the event log. */
  private readonly lastFailureMs = new Map<string, number>();

  constructor(
    private readonly store: Store,
    private readonly notify: Notifier,
    private readonly timeZone: string,
    /** Opened when an alert is tapped. */
    private readonly panelUrl = ""
  ) {}

  /** Compare a fresh account list with what was known before, and send what's needed. */
  async check(accounts: HubAccount[], nowMs = Date.now()): Promise<void> {
    // An empty list is more likely a hub hiccup than every account being removed.
    if (this.busy || accounts.length === 0) return;
    this.busy = true;
    try {
      const before = this.store.getJson<Record<string, OpenProblem>>(PROBLEMS_KEY, {});
      const open: Record<string, OpenProblem> = {};
      const fixed: Array<{ acc: HubAccount; problem: OpenProblem }> = [];

      // Accounts gone from the hub drop out here without an alert.
      for (const acc of accounts) {
        const next = this.nextProblem(acc, before[acc.id], nowMs);
        if (next) open[acc.id] = next;
        else if (before[acc.id] && !acc.disabled) fixed.push({ acc, problem: before[acc.id] });
      }

      this.trackSignIns(accounts, new Set(fixed.filter((f) => f.problem.kind === "sign-in").map((f) => f.acc.id)));
      // Save before sending, so a crash in between can't repeat or lose the fixes above.
      this.store.setJson(PROBLEMS_KEY, open);

      for (const { acc, problem } of fixed) {
        this.lastFailureMs.delete(acc.id);
        if (!problem.alerted) continue;
        await this.send(acc, `${providerLabel(acc.provider)} login working again: ${acc.email}`, "Nothing left to do.", 4);
      }

      for (const acc of accounts) {
        const problem = open[acc.id];
        if (!problem || problem.alerted || !isConfirmed(problem, nowMs)) continue;
        const { title, message, priority } = this.describe(acc, problem, nowMs);
        if (await this.sendWithRetry(acc.id, acc, title, message, priority, nowMs)) {
          problem.alerted = true;
          this.store.setJson(PROBLEMS_KEY, open);
        }
      }

      await this.sendReminders(accounts, nowMs);
    } finally {
      this.busy = false;
    }
  }

  /** Current state for the web API. `asOfMs` is when the account list was fetched. */
  report(accounts: HubAccount[], asOfMs = Date.now()): LoginsReport {
    const open = this.store.getJson<Record<string, OpenProblem>>(PROBLEMS_KEY, {});
    const signIns = this.store.getJson<Record<string, SignInRecord>>(SIGN_INS_KEY, {});
    const out: LoginHealth[] = [];
    for (const acc of accounts) {
      const found = open[acc.id];
      const problem = found && isConfirmed(found, asOfMs) ? found : null;
      if (acc.disabled && !problem) continue;

      const signedInAt = signIns[acc.id]?.signedInAt ?? null;
      const signedMs = parseMs(signedInAt);
      const signedInDays = signedMs === null ? null : Math.floor((asOfMs - signedMs) / DAY_MS);
      out.push({
        id: acc.id,
        email: acc.email,
        provider: acc.provider,
        problem: problem?.kind ?? null,
        since: problem?.since ?? null,
        signedInAt,
        signedInDays,
        signInDue: acc.provider === "claude" && signedInDays !== null && signedInDays >= SIGN_IN_REMINDER_DAYS,
      });
    }
    return {
      problems: out.filter((a) => a.problem !== null).length,
      signInDue: out.filter((a) => a.signInDue).length,
      accounts: out,
    };
  }

  private nextProblem(acc: HubAccount, prev: OpenProblem | undefined, nowMs: number): OpenProblem | null {
    const found = detectProblem(acc);
    if (!found) {
      if (!prev) return null;
      // Still off after a hub restart that lost the reason: still blocked.
      if (prev.kind === "blocked") return acc.disabled ? prev : null;
      if (acc.disabled || !isConfirmed(prev, nowMs)) return null;
      return prev.needsNewToken && !hasNewerToken(acc, prev) ? prev : null;
    }
    if (prev && prev.kind === found.kind) {
      // Same problem. The hub may have become surer about it.
      return {
        ...prev,
        confirmMs: Math.min(prev.confirmMs, found.confirmMs),
        needsNewToken: prev.needsNewToken || found.needsNewToken,
      };
    }
    // A milder message doesn't clear a problem the hub hasn't recovered from.
    if (prev && RANK[found.kind] <= RANK[prev.kind] && !(prev.needsNewToken && hasNewerToken(acc, prev))) {
      return prev;
    }
    return {
      ...found,
      since: new Date(nowMs).toISOString(),
      alerted: false,
      tokenExpiresAt: acc.tokenExpiresAt ?? null,
    };
  }

  /**
   * Remember when each login was signed in. The hub's own date (`adoptedAt`) also moves
   * when the hub restarts, but only a sign-in brings a new token without a renewal.
   */
  private trackSignIns(accounts: HubAccount[], signedInAgain: Set<string>): void {
    const records = this.store.getJson<Record<string, SignInRecord>>(SIGN_INS_KEY, {});
    for (const acc of accounts) {
      const prev = records[acc.id];
      const adoptedAt = acc.adoptedAt ?? null;
      const tokenExpiresAt = acc.tokenExpiresAt ?? null;
      const adoptedChanged = parseMs(adoptedAt) !== parseMs(prev?.adoptedAt);
      const tokenChanged = parseMs(tokenExpiresAt) !== parseMs(prev?.tokenExpiresAt);
      const isNew = !prev || (adoptedChanged && (signedInAgain.has(acc.id) || (tokenChanged && !acc.lastRenewedAt)));
      records[acc.id] = {
        signedInAt: isNew ? adoptedAt : prev.signedInAt,
        adoptedAt,
        tokenExpiresAt,
      };
    }
    this.store.setJson(SIGN_INS_KEY, records);
  }

  /** One reminder per Claude sign-in, once it's SIGN_IN_REMINDER_DAYS old. */
  private async sendReminders(accounts: HubAccount[], nowMs: number): Promise<void> {
    const sent = this.store.getJson<Record<string, string>>(REMINDERS_KEY, {});
    for (const login of this.report(accounts, nowMs).accounts) {
      // Skip it if a sign-in is already being asked for.
      if (!login.signInDue || !login.signedInAt || login.problem || sent[login.id] === login.signedInAt) continue;
      const acc = accounts.find((a) => a.id === login.id)!;
      const signedMs = Date.parse(login.signedInAt);
      const ok = await this.sendWithRetry(
        `reminder:${login.id}`,
        acc,
        `Sign in to Claude again soon: ${login.email}`,
        `Signed in ${login.signedInDays} days ago (${this.formatDay(signedMs)}). Claude logins stop working after about ` +
          `${LOGIN_LIFETIME_DAYS} days, so do it before about ${this.formatDay(signedMs + LOGIN_LIFETIME_DAYS * DAY_MS)}.`,
        4,
        nowMs
      );
      if (ok) {
        sent[login.id] = login.signedInAt;
        this.store.setJson(REMINDERS_KEY, sent);
      }
    }
  }

  private describe(
    acc: HubAccount,
    problem: OpenProblem,
    nowMs: number
  ): { title: string; message: string; priority: number } {
    const name = providerLabel(acc.provider);
    const expires = parseMs(acc.tokenExpiresAt);
    // A rejected token is dead already, whatever its expiry time says.
    const rejected = UNAUTHORIZED.test(acc.statusMessage ?? "");
    const deadline =
      expires === null
        ? ""
        : expires > nowMs && !rejected
          ? ` It works until about ${this.formatTime(expires)}.`
          : " It has stopped working.";
    switch (problem.kind) {
      case "sign-in":
        return {
          title: `Sign in to ${name} again: ${acc.email}`,
          message: `The hub can't renew this login anymore.${deadline}`,
          priority: 8,
        };
      case "blocked":
        return {
          title: `${name} account blocked: ${acc.email}`,
          message: /account_on_hold/i.test(`${acc.statusMessage} ${acc.refreshError}`)
            ? `${name} put this account on hold, so the hub stopped using it. Check the account's email.`
            : `${name} says this account broke its terms, so the hub stopped using it. Check the account's email.`,
          priority: 8,
        };
      case "refused":
        return {
          title: `${name} is refusing an account: ${acc.email}`,
          message: "This is usually a payment or access problem. Check the account's subscription.",
          priority: 8,
        };
      case "renewing":
        return {
          title: `${name} login is having trouble renewing: ${acc.email}`,
          message: `The hub keeps trying, so this may fix itself.${deadline}`,
          priority: 5,
        };
    }
  }

  private async sendWithRetry(
    key: string,
    acc: HubAccount,
    title: string,
    message: string,
    priority: number,
    nowMs: number
  ): Promise<boolean> {
    const lastFail = this.lastFailureMs.get(key);
    if (lastFail !== undefined && nowMs - lastFail < RESEND_MS) return false;
    const ok = await this.send(acc, title, message, priority);
    if (ok) this.lastFailureMs.delete(key);
    else this.lastFailureMs.set(key, nowMs);
    return ok;
  }

  /** Send an alert and log it. True if it was delivered. */
  private async send(acc: HubAccount, title: string, message: string, priority: number): Promise<boolean> {
    const res = await this.notify(title, message, priority, this.panelUrl || undefined);
    if (res.sent) {
      this.store.addEvent({
        account: acc.email,
        action: "gotify",
        result: res.ok ? `Sent alert: ${title}. ${message}` : `Alert failed: ${res.error}`,
        level: !res.ok ? "error" : priority >= 5 ? "warn" : "info",
      });
    }
    return res.sent && res.ok;
  }

  private formatDay(ms: number): string {
    return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: this.timeZone }).format(ms);
  }

  private formatTime(ms: number): string {
    return new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
      timeZone: this.timeZone,
    }).format(ms);
  }
}
