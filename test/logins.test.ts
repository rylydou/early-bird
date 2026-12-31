import { describe, expect, test } from "bun:test";
import type { AppConfig } from "../src/config.ts";
import { sendGotifyAlert, type GotifyResult, type Notifier } from "../src/gotify.ts";
import { parseAuthFiles } from "../src/hub.ts";
import { detectProblem, LoginMonitor, REJECTED_CONFIRM_MS, RENEWING_CONFIRM_MS } from "../src/logins.ts";
import { Store } from "../src/store.ts";
import type { HubAccount } from "../src/types.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-30T11:30:00Z"); // 5:30 AM in Chicago
const iso = (ms: number) => new Date(ms).toISOString();

function account(over: Partial<HubAccount> = {}): HubAccount {
  return {
    id: "claude-a.json",
    name: "claude-a.json",
    provider: "claude",
    email: "a@example.com",
    disabled: false,
    status: "active",
    unavailable: false,
    priority: 0,
    quota: { kind: "other", observedAt: null, note: "" },
    statusMessage: null,
    requiresSignIn: false,
    renewalState: "renewal_verified",
    refreshError: null,
    tokenExpiresAt: iso(NOW + 4 * HOUR),
    adoptedAt: iso(NOW - 3 * DAY),
    lastRenewedAt: iso(NOW - 4 * HOUR),
    ...over,
  };
}

const signInNeeded = (over: Partial<HubAccount> = {}) =>
  account({
    requiresSignIn: true,
    renewalState: "sign_in_required",
    refreshError: "invalid_grant: Refresh token expired",
    lastRenewedAt: null,
    ...over,
  });

function setup(result: GotifyResult = { sent: true, ok: true }) {
  const store = new Store(":memory:");
  const calls: Array<{ title: string; message: string; priority: number; clickUrl?: string }> = [];
  const box = { result };
  const notify: Notifier = async (title, message, priority, clickUrl) => {
    calls.push({ title, message, priority, clickUrl });
    return box.result;
  };
  const make = () => new LoginMonitor(store, notify, "America/Chicago", "https://hub.example/management.html");
  return { store, calls, box, make, monitor: make() };
}

describe("parseAuthFiles login fields", () => {
  test("reads the hub's login state", () => {
    const [acc] = parseAuthFiles([
      {
        id: "claude-1.json",
        provider: "claude",
        email: "a@example.com",
        requires_sign_in: true,
        renewal_state: "sign_in_required",
        refresh_error: { code: "invalid_grant", message: "Refresh token expired" },
        access_token_expires_at: "2026-12-30T15:29:04Z",
        adopted_at: "2026-12-24T20:26:08Z",
      },
    ]);
    expect(acc.requiresSignIn).toBe(true);
    expect(acc.renewalState).toBe("sign_in_required");
    expect(acc.refreshError).toBe("invalid_grant: Refresh token expired");
    expect(acc.tokenExpiresAt).toBe("2026-12-30T15:29:04Z");
    expect(acc.adoptedAt).toBe("2026-12-24T20:26:08Z");
    expect(acc.lastRenewedAt).toBeNull();
  });
});

describe("detectProblem", () => {
  test("healthy, limited, and switched-off accounts are fine", () => {
    expect(detectProblem(account())).toBeNull();
    expect(detectProblem(account({ renewalState: "awaiting_first_renewal", lastRenewedAt: null }))).toBeNull();
    for (const statusMessage of ["quota exhausted", "cooldown", "rate_limit_error: quota exceeded"]) {
      expect(detectProblem(account({ status: "error", unavailable: true, statusMessage }))).toBeNull();
    }
    expect(detectProblem(signInNeeded({ disabled: true, statusMessage: "disabled (invalid grant)" }))).toBeNull();
  });

  test("tells the problems apart, for every provider", () => {
    for (const provider of ["claude", "codex", "antigravity"]) {
      expect(detectProblem(signInNeeded({ provider }))?.kind).toBe("sign-in");
      expect(detectProblem(account({ provider, renewalState: "retry_scheduled" }))?.kind).toBe("renewing");
    }
    expect(detectProblem(account({ statusMessage: "unauthorized" }))?.kind).toBe("sign-in");
    expect(detectProblem(account({ statusMessage: "payment_required", unavailable: true }))?.kind).toBe("refused");
    // Only some models refused: the account still works.
    expect(detectProblem(account({ statusMessage: "payment_required" }))).toBeNull();
    expect(detectProblem(account({ disabled: true, statusMessage: "account_on_hold" }))?.kind).toBe("blocked");
    expect(detectProblem(account({ disabled: true, statusMessage: "tos_violation" }))?.kind).toBe("blocked");
  });
});

describe("LoginMonitor", () => {
  test("alerts once when a sign-in is needed, and once when it's done", async () => {
    const { calls, monitor } = setup();
    await monitor.check([account()], NOW - MINUTE);
    await monitor.check([signInNeeded()], NOW);
    await monitor.check([signInNeeded()], NOW + MINUTE);
    await monitor.check([signInNeeded({ statusMessage: "unauthorized" })], NOW + 5 * HOUR);
    expect(calls).toEqual([
      {
        title: "Sign in to Claude again: a@example.com",
        message: "The hub can't renew this login anymore. It works until about Wed 9:30 AM.",
        priority: 8,
        clickUrl: "https://hub.example/management.html",
      },
    ]);
    expect(monitor.report([signInNeeded()], NOW + MINUTE).problems).toBe(1);

    const later = NOW + 14 * HOUR;
    const fresh = account({
      renewalState: "awaiting_first_renewal",
      lastRenewedAt: null,
      adoptedAt: iso(later),
      tokenExpiresAt: iso(later + 8 * HOUR),
    });
    await monitor.check([fresh], later);
    await monitor.check([fresh], later + MINUTE);
    expect(calls.length).toBe(2);
    expect(calls[1].title).toBe("Claude login working again: a@example.com");
    expect(monitor.report([fresh], later).problems).toBe(0);
    expect(monitor.report([fresh], later).accounts[0].signedInAt).toBe(iso(later));
  });

  test("a hub restart doesn't count as fixed", async () => {
    const { calls, monitor } = setup();
    await monitor.check([signInNeeded()], NOW);
    const restarted = account({
      renewalState: "awaiting_first_renewal",
      lastRenewedAt: null,
      adoptedAt: iso(NOW + HOUR),
    });
    await monitor.check([restarted], NOW + HOUR);
    await monitor.check([signInNeeded({ adoptedAt: iso(NOW + HOUR) })], NOW + 2 * HOUR);
    expect(calls.length).toBe(1);
  });

  test("an Early Bird restart doesn't repeat alerts", async () => {
    const { calls, make } = setup();
    await make().check([signInNeeded()], NOW);
    await make().check([signInNeeded()], NOW + MINUTE);
    expect(calls.length).toBe(1);
  });

  test("two accounts get their own alerts", async () => {
    const { calls, monitor } = setup();
    const b = { id: "codex-b.json", provider: "codex", email: "b@example.com" };
    await monitor.check([signInNeeded(), account(b)], NOW);
    await monitor.check([signInNeeded(), signInNeeded(b)], NOW + HOUR);
    expect(calls.map((c) => c.title)).toEqual([
      "Sign in to Claude again: a@example.com",
      "Sign in to ChatGPT again: b@example.com",
    ]);
  });

  test("short renewal trouble stays quiet, longer trouble alerts", async () => {
    const { calls, monitor } = setup();
    const failing = account({ renewalState: "retry_scheduled", refreshError: "timeout" });
    await monitor.check([failing], NOW);
    await monitor.check([account()], NOW + 10 * MINUTE);
    await monitor.check([failing], NOW + 20 * MINUTE);
    await monitor.check([failing], NOW + 40 * MINUTE);
    expect(calls.length).toBe(0);
    expect(monitor.report([failing], NOW + 40 * MINUTE).problems).toBe(0);

    await monitor.check([failing], NOW + 20 * MINUTE + RENEWING_CONFIRM_MS);
    expect(calls.length).toBe(1);
    expect(calls[0].title).toContain("having trouble renewing");
    expect(calls[0].priority).toBe(5);

    // Then the login dies for good: worse, so it gets its own alert.
    await monitor.check([signInNeeded()], NOW + 2 * HOUR);
    expect(calls.length).toBe(2);
    expect(calls[1].title).toContain("Sign in to Claude again");
  });

  test("a rejected request has to last before it counts", async () => {
    const { calls, monitor } = setup();
    const rejected = account({ statusMessage: "unauthorized" });
    await monitor.check([rejected], NOW);
    expect(calls.length).toBe(0);
    await monitor.check([rejected], NOW + REJECTED_CONFIRM_MS);
    expect(calls.length).toBe(1);
    expect(calls[0].message).toContain("It has stopped working.");
  });

  test("a blocked account alerts even though the hub turns it off", async () => {
    const { calls, monitor } = setup();
    const held = account({ disabled: true, status: "disabled", statusMessage: "account_on_hold" });
    await monitor.check([held], NOW);
    expect(calls[0].title).toBe("Claude account blocked: a@example.com");
    expect(monitor.report([held], NOW).problems).toBe(1);

    // The reason can get lost in a hub restart.
    await monitor.check([account({ disabled: true, status: "disabled" })], NOW + HOUR);
    expect(calls.length).toBe(1);
    await monitor.check([account()], NOW + DAY);
    expect(calls.length).toBe(2);
    expect(calls[1].title).toContain("working again");
  });

  test("turning off or removing an account is quiet", async () => {
    const { calls, monitor } = setup();
    const other = account({ id: "other.json", email: "other@example.com" });
    await monitor.check([signInNeeded(), other], NOW);
    await monitor.check([signInNeeded({ disabled: true }), other], NOW + MINUTE);
    await monitor.check([other], NOW + 2 * MINUTE);
    expect(calls.length).toBe(1);
  });

  test("retries when Gotify is down, without filling the log", async () => {
    const { calls, box, store, monitor } = setup({ sent: true, ok: false, error: "refused" });
    await monitor.check([signInNeeded()], NOW);
    await monitor.check([signInNeeded()], NOW + MINUTE);
    expect(calls.length).toBe(1);
    expect(store.getEvents().length).toBe(1);
    box.result = { sent: true, ok: true };
    await monitor.check([signInNeeded()], NOW + 6 * MINUTE);
    await monitor.check([signInNeeded()], NOW + 12 * MINUTE);
    expect(calls.length).toBe(2);
  });

  test("an empty account list changes nothing", async () => {
    const { calls, monitor } = setup();
    await monitor.check([signInNeeded()], NOW);
    await monitor.check([], NOW + MINUTE);
    await monitor.check([signInNeeded()], NOW + 2 * MINUTE);
    expect(calls.length).toBe(1);
  });
});

describe("sign-in dates and reminders", () => {
  test("reminds once at 25 days, using the real sign-in date", async () => {
    const { calls, monitor } = setup();
    const signedIn = NOW;
    const first = account({
      adoptedAt: iso(signedIn),
      tokenExpiresAt: iso(signedIn + 8 * HOUR),
      lastRenewedAt: null,
      renewalState: "awaiting_first_renewal",
    });
    await monitor.check([first], signedIn);

    // The hub restarts on day 10: its date moves, the sign-in doesn't.
    const day10 = signedIn + 10 * DAY;
    const renewed = account({ adoptedAt: iso(signedIn), tokenExpiresAt: iso(day10 + 8 * HOUR), lastRenewedAt: iso(day10) });
    await monitor.check([renewed], day10);
    const restarted = { ...renewed, adoptedAt: iso(day10 + HOUR), lastRenewedAt: null };
    await monitor.check([restarted], day10 + HOUR);
    expect(monitor.report([restarted], day10 + HOUR).accounts[0].signedInAt).toBe(iso(signedIn));

    await monitor.check([restarted], signedIn + 24 * DAY);
    expect(calls.length).toBe(0);
    await monitor.check([restarted], signedIn + 25 * DAY);
    await monitor.check([restarted], signedIn + 26 * DAY);
    expect(calls.length).toBe(1);
    expect(calls[0].title).toBe("Sign in to Claude again soon: a@example.com");
    expect(calls[0].message).toContain("Dec 30");
    expect(calls[0].message).toContain("Jan 29");
    expect(calls[0].priority).toBe(4);

    // Signed in early: quiet until that one is old too.
    const day27 = signedIn + 27 * DAY;
    const again = { ...first, adoptedAt: iso(day27), tokenExpiresAt: iso(day27 + 8 * HOUR) };
    await monitor.check([again], day27);
    expect(monitor.report([again], day27).signInDue).toBe(0);
    await monitor.check([again], day27 + 25 * DAY);
    expect(calls.length).toBe(2);
  });

  test("only Claude logins get reminders", async () => {
    const { calls, monitor } = setup();
    await monitor.check([account({ provider: "antigravity", adoptedAt: iso(NOW - 40 * DAY) })], NOW);
    expect(calls.length).toBe(0);
  });
});

describe("sendGotifyAlert", () => {
  test("sends the tap link", async () => {
    let body: unknown;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        body = await req.json();
        return Response.json({ id: 1 });
      },
    });
    const config = { gotifyUrl: `http://127.0.0.1:${server.port}`, gotifyToken: "t" } as AppConfig;
    await sendGotifyAlert(config, "Title", "Message", 8, "https://hub.example/");
    expect(body).toEqual({
      title: "Title",
      message: "Message",
      priority: 8,
      extras: { "client::notification": { click: { url: "https://hub.example/" } } },
    });
    await sendGotifyAlert(config, "Title", "Message", 8);
    expect(body).toEqual({ title: "Title", message: "Message", priority: 8 });
    server.stop(true);
  });
});
