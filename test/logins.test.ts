import { describe, expect, test } from "bun:test";
import type { GotifyResult, Notifier } from "../src/gotify.ts";
import { parseAuthFiles } from "../src/hub.ts";
import { checkLogins, SignInReminder } from "../src/logins.ts";
import { Store } from "../src/store.ts";
import type { HubAccount } from "../src/types.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-24T19:00:00Z");

function account(over: Partial<HubAccount> & { id: string }): HubAccount {
  return {
    name: over.id,
    provider: "claude",
    email: `${over.id}@example.com`,
    disabled: false,
    status: "active",
    unavailable: false,
    priority: 0,
    quota: { kind: "other", observedAt: null, note: "" },
    createdAt: new Date(NOW - 3 * DAY).toISOString(),
    lastRefresh: new Date(NOW - 2 * HOUR).toISOString(),
    statusMessage: null,
    ...over,
  };
}

function spyNotifier(result: GotifyResult = { sent: true, ok: true }) {
  const calls: Array<{ title: string; message: string; priority: number }> = [];
  const notify: Notifier = async (title, message, priority) => {
    calls.push({ title, message, priority });
    return result;
  };
  return { calls, notify };
}

describe("parseAuthFiles login fields", () => {
  test("keeps sign-in time, last renewal, and status message", () => {
    const [acc] = parseAuthFiles([
      {
        id: "claude-1.json",
        provider: "claude",
        email: "a@example.com",
        created_at: "2026-12-21T14:53:12-06:00",
        last_refresh: "2026-12-24T12:10:14-06:00",
        status_message: "",
      },
    ]);
    expect(acc.createdAt).toBe("2026-12-21T14:53:12-06:00");
    expect(acc.lastRefresh).toBe("2026-12-24T12:10:14-06:00");
    expect(acc.statusMessage).toBeNull();
  });
});

describe("checkLogins", () => {
  test("a recently renewed login is fine", () => {
    const report = checkLogins([account({ id: "ok" })], NOW);
    expect(report.broken).toBe(0);
    expect(report.renewalOverdue).toBe(0);
    expect(report.accounts[0].state).toBe("ok");
    expect(report.accounts[0].signedInDays).toBe(3);
  });

  test("a Claude login not renewed for over 5 hours is overdue", () => {
    const report = checkLogins([account({ id: "stale", lastRefresh: new Date(NOW - 6 * HOUR).toISOString() })], NOW);
    expect(report.renewalOverdue).toBe(1);
    expect(report.accounts[0].state).toBe("renewal-overdue");
  });

  test("renewal age only applies to Claude", () => {
    const report = checkLogins(
      [account({ id: "g", provider: "antigravity", lastRefresh: new Date(NOW - 30 * HOUR).toISOString() })],
      NOW
    );
    expect(report.renewalOverdue).toBe(0);
  });

  test("an unauthorized message means broken, a quota cooldown doesn't", () => {
    const report = checkLogins(
      [
        account({ id: "dead", status: "error", unavailable: true, statusMessage: "unauthorized" }),
        account({ id: "grant", statusMessage: 'invalid_grant: "Refresh token expired"' }),
        account({ id: "busy", status: "error", unavailable: true, statusMessage: "rate_limit_error: quota exceeded" }),
      ],
      NOW
    );
    expect(report.broken).toBe(2);
    expect(report.accounts.find((a) => a.id === "busy")?.state).toBe("ok");
  });

  test("disabled accounts are left out", () => {
    const report = checkLogins([account({ id: "off", disabled: true, statusMessage: "unauthorized" })], NOW);
    expect(report.accounts).toEqual([]);
  });

  test("Claude logins 25+ days old are due for a new sign-in", () => {
    const report = checkLogins(
      [
        account({ id: "old", createdAt: new Date(NOW - 26 * DAY).toISOString() }),
        account({ id: "oldgoogle", provider: "antigravity", createdAt: new Date(NOW - 40 * DAY).toISOString() }),
      ],
      NOW
    );
    expect(report.signInDue).toBe(1);
    expect(report.accounts.find((a) => a.id === "old")?.signInDue).toBe(true);
  });
});

describe("SignInReminder", () => {
  test("sends one reminder per sign-in, and again after a new sign-in", async () => {
    const store = new Store(":memory:");
    const { calls, notify } = spyNotifier();
    const reminder = new SignInReminder(store, notify, "America/Chicago");
    const old = account({ id: "old", createdAt: new Date(NOW - 26 * DAY).toISOString() });

    await reminder.check(checkLogins([old], NOW), NOW);
    await reminder.check(checkLogins([old], NOW), NOW + HOUR);
    expect(calls.length).toBe(1);
    expect(calls[0].priority).toBe(4);
    expect(calls[0].message).toContain("old@example.com");

    // Signed in again: quiet until that sign-in is 25 days old too.
    const fresh = { ...old, createdAt: new Date(NOW).toISOString() };
    await reminder.check(checkLogins([fresh], NOW + DAY), NOW + DAY);
    expect(calls.length).toBe(1);
    await reminder.check(checkLogins([fresh], NOW + 26 * DAY), NOW + 26 * DAY);
    expect(calls.length).toBe(2);
    store.close();
  });

  test("waits quietly while alerts aren't set up", async () => {
    const store = new Store(":memory:");
    const { calls, notify } = spyNotifier({ sent: false, ok: true });
    const reminder = new SignInReminder(store, notify, "America/Chicago");
    const old = account({ id: "old", createdAt: new Date(NOW - 26 * DAY).toISOString() });

    await reminder.check(checkLogins([old], NOW), NOW);
    expect(calls.length).toBe(1);
    expect(store.getJson("signin_reminders", {})).toEqual({});
    expect(store.getEvents().length).toBe(0);
    store.close();
  });
});
