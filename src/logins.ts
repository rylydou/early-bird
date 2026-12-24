import type { Notifier } from "./gotify.ts";
import type { Store } from "./store.ts";
import type { HubAccount } from "./types.ts";

/**
 * Login health for the hub's accounts.
 *
 * The hub renews a Claude login's 8-hour access token when about 4 hours are left,
 * checking every 15 minutes. When renewal fails (for example "Refresh token expired"),
 * the hub keeps the account marked active until the access token runs out, so its
 * status alone gives no warning. A last renewal older than RENEWAL_OVERDUE_HOURS
 * means renewal is failing, with a few hours left before the login stops working.
 *
 * Quota cooldowns also show up as status "error" plus `unavailable` on the hub, so
 * those fields don't mean a login is broken. Only an unauthorized-style message does.
 */
export const RENEWAL_OVERDUE_HOURS = 5;
/** Claude logins on the hub have stopped renewing about 30 days after sign-in. */
export const LOGIN_LIFETIME_DAYS = 30;
export const SIGN_IN_REMINDER_DAYS = 25;

const BROKEN_MESSAGE = /unauthori[sz]ed|invalid_grant|refresh token (has )?expired|revoked/i;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type LoginState = "ok" | "broken" | "renewal-overdue";

export interface LoginHealth {
  id: string;
  email: string;
  provider: string;
  state: LoginState;
  reason: string | null;
  signedInAt: string | null;
  signedInDays: number | null;
  /** Claude only: old enough that it should be signed in again soon. */
  signInDue: boolean;
}

export interface LoginsReport {
  broken: number;
  renewalOverdue: number;
  signInDue: number;
  accounts: LoginHealth[];
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Judge each enabled account. `asOfMs` should be when the account data was fetched,
 * so stale data (hub unreachable) doesn't look like an overdue renewal.
 */
export function checkLogins(accounts: HubAccount[], asOfMs = Date.now()): LoginsReport {
  const out: LoginHealth[] = [];
  for (const acc of accounts) {
    if (acc.disabled) continue;

    let state: LoginState = "ok";
    let reason: string | null = null;
    const message = acc.statusMessage ?? "";
    if (BROKEN_MESSAGE.test(message)) {
      state = "broken";
      reason = `Hub says: ${message.slice(0, 160)}`;
    } else if (acc.provider === "claude") {
      const last = parseMs(acc.lastRefresh);
      if (last !== null) {
        const ageHours = (asOfMs - last) / HOUR_MS;
        if (ageHours > RENEWAL_OVERDUE_HOURS) {
          state = "renewal-overdue";
          reason = `Last renewed ${ageHours.toFixed(1)} hours ago`;
        }
      }
    }

    const signedMs = parseMs(acc.createdAt);
    const signedInDays = signedMs === null ? null : Math.floor((asOfMs - signedMs) / DAY_MS);
    out.push({
      id: acc.id,
      email: acc.email,
      provider: acc.provider,
      state,
      reason,
      signedInAt: acc.createdAt ?? null,
      signedInDays,
      signInDue: acc.provider === "claude" && signedInDays !== null && signedInDays >= SIGN_IN_REMINDER_DAYS,
    });
  }

  return {
    broken: out.filter((a) => a.state === "broken").length,
    renewalOverdue: out.filter((a) => a.state === "renewal-overdue").length,
    signInDue: out.filter((a) => a.signInDue).length,
    accounts: out,
  };
}

function formatDay(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone }).format(ms);
}

/** Sends one Gotify reminder per Claude sign-in once it's SIGN_IN_REMINDER_DAYS old. */
export class SignInReminder {
  /** Failed sends retry at most hourly, so the event log doesn't fill up. */
  private lastFailureMs = new Map<string, number>();

  constructor(
    private readonly store: Store,
    private readonly notify: Notifier,
    private readonly timeZone: string
  ) {}

  async check(report: LoginsReport, nowMs = Date.now()): Promise<void> {
    const sent = this.store.getJson<Record<string, string>>("signin_reminders", {});
    let changed = false;

    for (const acc of report.accounts) {
      if (!acc.signInDue || !acc.signedInAt) continue;
      if (sent[acc.id] === acc.signedInAt) continue;
      const lastFail = this.lastFailureMs.get(acc.id);
      if (lastFail !== undefined && nowMs - lastFail < HOUR_MS) continue;

      const signedMs = Date.parse(acc.signedInAt);
      const expectedEnd = formatDay(signedMs + LOGIN_LIFETIME_DAYS * DAY_MS, this.timeZone);
      const res = await this.notify(
        "Sign in to Claude again soon",
        `${acc.email}'s Claude login on the hub was signed in ${acc.signedInDays} days ago (${formatDay(signedMs, this.timeZone)}). ` +
          `Hub logins have stopped renewing about ${LOGIN_LIFETIME_DAYS} days after sign-in, so sign it in again before about ${expectedEnd}.`,
        4
      );
      if (!res.sent) continue; // Alerts not set up; try again once they are.
      if (res.ok) {
        sent[acc.id] = acc.signedInAt;
        changed = true;
        this.lastFailureMs.delete(acc.id);
      } else {
        this.lastFailureMs.set(acc.id, nowMs);
      }
      this.store.addEvent({
        account: acc.email,
        action: "gotify",
        result: res.ok ? "Sent sign-in reminder" : `Sign-in reminder failed: ${res.error}`,
        level: res.ok ? "info" : "error",
      });
    }

    if (changed) this.store.setJson("signin_reminders", sent);
  }
}
