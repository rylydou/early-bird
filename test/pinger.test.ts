import { describe, expect, test } from "bun:test";
import type { AppConfig } from "../src/config.ts";
import type { Notifier } from "../src/gotify.ts";
import { parseAuthFiles, type HubClientLike } from "../src/hub.ts";
import { Pinger } from "../src/pinger.ts";
import { Store } from "../src/store.ts";
import type { HubAccount } from "../src/types.ts";

const TEST_CONFIG: AppConfig = {
  port: 8318,
  host: "127.0.0.1",
  hubUrl: "http://127.0.0.1:8317",
  hubManagementKey: "mgmt",
  hubApiKey: "api",
  timeZone: "America/Chicago",
  gotifyUrl: "",
  gotifyToken: "",
  hubPanelUrl: "",
  dataDir: ":memory:",
  claudeModel: "claude-haiku-5-5",
  geminiModel: "gemini-4-neon",
  defaultMaxTries: 6,
  pingRecheckDelayMs: 1,
  refreshIntervalMs: 60_000,
};

function makeClaude(id: string, email: string, reset5h: number | null, disabled = false): HubAccount {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    id,
    name: id,
    provider: "claude",
    email,
    disabled,
    status: disabled ? "disabled" : "active",
    unavailable: false,
    priority: 0,
    quota: {
      kind: "claude",
      reset5h,
      utilization5h: 0.1,
      status5h: "allowed",
      reset7d: nowSec + 86400,
      utilization7d: 0.4,
      status7d: "allowed",
      observedAt: new Date().toISOString(),
      windowRunning: reset5h !== null && reset5h > nowSec,
    },
  };
}

describe("parseAuthFiles", () => {
  test("parses claude, codex, and antigravity records accurately", () => {
    const nowSec = 1_795_880_000;
    const parsed = parseAuthFiles(
      [
        {
          id: "codex-1.json",
          provider: "codex",
          email: "user@example.com",
          disabled: false,
          quota: {
            signals: {
              "X-Codex-Primary-Window-Minutes": "43200",
              "X-Codex-Primary-Used-Percent": "2",
              "X-Codex-Plan-Type": "free",
            },
          },
        },
        {
          id: "claude-1.json",
          provider: "claude",
          email: "a@example.com",
          disabled: false,
          quota: {
            observed_at: "2026-11-28T09:50:00-06:00",
            signals: {
              "Anthropic-Ratelimit-Unified-5h-Reset": String(nowSec + 3600),
              "Anthropic-Ratelimit-Unified-5h-Utilization": "0.06",
              "Anthropic-Ratelimit-Unified-7d-Utilization": "0.69",
            },
          },
        },
        {
          id: "ag-1.json",
          provider: "antigravity",
          email: "a@example.com",
          disabled: false,
          quota: { signals: {} },
        },
      ],
      nowSec
    );

    expect(parsed.map((p) => p.provider)).toEqual(["claude", "antigravity", "codex"]);
    expect(parsed[0].quota.kind).toBe("claude");
    if (parsed[0].quota.kind === "claude") {
      expect(parsed[0].quota.windowRunning).toBe(true);
      expect(parsed[0].quota.utilization5h).toBe(0.06);
      expect(parsed[0].quota.utilization7d).toBe(0.69);
    }
    expect(parsed[2].quota.kind).toBe("codex");
    if (parsed[2].quota.kind === "codex") {
      expect(parsed[2].quota.note).toBe("30-day window, not pinged");
    }
  });
});

describe("Pinger rotate-and-recheck loop", () => {
  test("dry-run never sends pings and reports due accounts", async () => {
    const store = new Store(":memory:");
    const nowSec = Math.floor(Date.now() / 1000);
    let claudePings = 0;
    let geminiPings = 0;

    const hub: HubClientLike = {
      async fetchAccounts() {
        return [
          makeClaude("c1", "one@example.com", nowSec - 60),
          makeClaude("c2", "two@example.com", nowSec + 7200),
        ];
      },
      async pingClaude() {
        claudePings += 1;
        return { sessionId: "s", status: 200 };
      },
      async setPriority() {},
      async pingGemini() {
        geminiPings += 1;
        return { sessionId: "g", status: 200 };
      },
    };

    const pinger = new Pinger(TEST_CONFIG, hub, store);
    const res = await pinger.run({
      action: "manual",
      dryRun: true,
      includeAntigravity: true,
      sleepFn: async () => {},
    });

    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(claudePings).toBe(0);
    expect(geminiPings).toBe(0);
    expect(res.dueBefore).toEqual(["one@example.com"]);
    expect(res.alreadyRunning.map((a) => a.email)).toEqual(["two@example.com"]);
    expect(res.antigravity.wouldAttempt).toBe(true);
    store.close();
  });

  test("loops until all due Claude accounts have running windows", async () => {
    const store = new Store(":memory:");
    const nowSec = Math.floor(Date.now() / 1000);
    let pingCount = 0;

    const hub: HubClientLike = {
      async fetchAccounts() {
        return [
          makeClaude("c1", "one@example.com", pingCount >= 1 ? nowSec + 18000 : nowSec - 10),
          makeClaude("c2", "two@example.com", pingCount >= 2 ? nowSec + 18000 : nowSec - 10),
        ];
      },
      async pingClaude() {
        pingCount += 1;
        return { sessionId: `sid-${pingCount}`, status: 200 };
      },
      async setPriority() {},
      async pingGemini() {
        return { sessionId: "g", status: 200 };
      },
    };

    const pinger = new Pinger(TEST_CONFIG, hub, store);
    const res = await pinger.run({
      action: "scheduled",
      dryRun: false,
      includeAntigravity: false,
      sleepFn: async () => {},
    });

    expect(res.ok).toBe(true);
    expect(res.tries).toBe(2);
    expect(res.started.map((s) => s.email)).toEqual(["one@example.com", "two@example.com"]);
    expect(res.stillIdle).toEqual([]);
    expect(Object.keys(store.getLastPings()).sort()).toEqual(["c1", "c2"]);
    store.close();
  });

  test("stops at maxTries and reports stillIdle accounts", async () => {
    const store = new Store(":memory:");
    const nowSec = Math.floor(Date.now() / 1000);
    let pingCount = 0;

    const hub: HubClientLike = {
      async fetchAccounts() {
        return [makeClaude("c1", "stuck@example.com", nowSec - 100)];
      },
      async pingClaude() {
        pingCount += 1;
        return { sessionId: `sid-${pingCount}`, status: 200 };
      },
      async setPriority() {},
      async pingGemini() {
        return { sessionId: "g", status: 200 };
      },
    };

    const pinger = new Pinger({ ...TEST_CONFIG, defaultMaxTries: 3 }, hub, store);
    const res = await pinger.run({
      action: "scheduled",
      dryRun: false,
      sleepFn: async () => {},
    });

    expect(res.ok).toBe(false);
    expect(res.tries).toBe(3);
    expect(pingCount).toBe(3);
    expect(res.stillIdle.map((a) => a.email)).toEqual(["stuck@example.com"]);
    store.close();
  });

  test("skips accounts at their weekly limit", async () => {
    const store = new Store(":memory:");
    const nowSec = Math.floor(Date.now() / 1000);
    let pingCount = 0;
    const limited = makeClaude("c1", "limited@example.com", nowSec - 100);
    if (limited.quota.kind === "claude") {
      limited.quota.status7d = "rejected";
      limited.quota.utilization7d = 1;
    }

    const hub: HubClientLike = {
      async fetchAccounts() {
        return [limited];
      },
      async pingClaude() {
        pingCount += 1;
        return { sessionId: "s", status: 200 };
      },
      async setPriority() {},
      async pingGemini() {
        return { sessionId: "g", status: 200 };
      },
    };

    const pinger = new Pinger(TEST_CONFIG, hub, store);
    const res = await pinger.run({ action: "scheduled", sleepFn: async () => {} });

    expect(pingCount).toBe(0);
    expect(res.ok).toBe(true);
    expect(res.stillIdle).toEqual([]);
    expect(store.getEvents().some((e) => e.result.includes("weekly limit"))).toBe(true);
    store.close();
  });
});

describe("Pinger alerts", () => {
  function setup(state: { running: boolean; fail?: boolean }) {
    const store = new Store(":memory:");
    const calls: Array<{ title: string; priority: number }> = [];
    const notify: Notifier = async (title, _message, priority) => {
      calls.push({ title, priority });
      return { sent: true, ok: true };
    };
    const hub: HubClientLike = {
      async fetchAccounts() {
        if (state.fail) throw new Error("hub unreachable");
        const nowSec = Math.floor(Date.now() / 1000);
        return [makeClaude("c1", "one@example.com", state.running ? nowSec + 3600 : nowSec - 100)];
      },
      async pingClaude() {
        return { sessionId: "s", status: 200 };
      },
      async setPriority() {},
      async pingGemini() {
        return { sessionId: "g", status: 200 };
      },
    };
    const pinger = new Pinger({ ...TEST_CONFIG, defaultMaxTries: 2 }, hub, store, notify);
    const run = () => pinger.run({ action: "scheduled", sleepFn: async () => {} });
    return { store, calls, run };
  }

  test("alerts once after 2 idle runs in a row, then once when it recovers", async () => {
    const state = { running: false };
    const { store, calls, run } = setup(state);

    await run();
    expect(calls.length).toBe(0);
    await run();
    expect(calls).toEqual([{ title: "Claude window not starting", priority: 5 }]);
    await run();
    expect(calls.length).toBe(1);

    state.running = true;
    await run();
    expect(calls[1]).toEqual({ title: "Claude window starting again", priority: 4 });
    await run();
    expect(calls.length).toBe(2);
    store.close();
  });

  test("a single idle run doesn't alert", async () => {
    const state = { running: false };
    const { store, calls, run } = setup(state);
    await run();
    state.running = true;
    await run();
    state.running = false;
    await run();
    expect(calls.length).toBe(0);
    store.close();
  });

  test("a failed run alerts once, and once more when runs work again", async () => {
    const state = { running: true, fail: true };
    const { store, calls, run } = setup(state);
    await run();
    await run();
    expect(calls).toEqual([{ title: "Scheduled ping failed", priority: 8 }]);
    state.fail = false;
    await run();
    expect(calls[1]).toEqual({ title: "Scheduled pings working again", priority: 4 });
    store.close();
  });

  test("manual pings never alert", async () => {
    const state = { running: false };
    const { store, calls } = setup(state);
    const pinger = new Pinger(TEST_CONFIG, {
      async fetchAccounts() {
        return [makeClaude("c1", "one@example.com", Math.floor(Date.now() / 1000) - 100)];
      },
      async pingClaude() {
        return { sessionId: "s", status: 200 };
      },
      async setPriority() {},
      async pingGemini() {
        return { sessionId: "g", status: 200 };
      },
    }, store, async (title, _m, priority) => {
      calls.push({ title, priority });
      return { sent: true, ok: true };
    });
    await pinger.run({ action: "manual", sleepFn: async () => {} });
    await pinger.run({ action: "manual", sleepFn: async () => {} });
    expect(calls.length).toBe(0);
    store.close();
  });

  test("skips an account whose login has died, without an idle alert", async () => {
    const store = new Store(":memory:");
    const dead = {
      ...makeClaude("dead", "dead@example.com", null),
      requiresSignIn: true,
      tokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    };
    let pings = 0;
    const hub: HubClientLike = {
      fetchAccounts: async () => [dead],
      pingClaude: async () => {
        pings += 1;
        return { sessionId: "s", status: 200 };
      },
      pingGemini: async () => ({ sessionId: "g", status: 200 }),
      setPriority: async () => {},
    };
    const alerts: string[] = [];
    const pinger = new Pinger(TEST_CONFIG, hub, store, async (title) => {
      alerts.push(title);
      return { sent: true, ok: true };
    });
    for (let i = 0; i < 3; i++) await pinger.run({ action: "scheduled", sleepFn: async () => {} });
    expect(pings).toBe(0);
    expect(alerts).toEqual([]);
    expect(store.getEvents()[0].result).toContain("Needs a new sign-in");
    store.close();
  });
});
