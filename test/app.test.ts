import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import type { AppConfig } from "../src/config.ts";
import type { HubClientLike } from "../src/hub.ts";
import { Router } from "../src/router.ts";
import { Pinger } from "../src/pinger.ts";
import { SchedulerService } from "../src/scheduler.ts";
import { Store } from "../src/store.ts";

const CFG: AppConfig = {
  port: 8318,
  host: "127.0.0.1",
  hubUrl: "http://127.0.0.1:8317",
  hubManagementKey: "mgmt",
  hubApiKey: "api",
  timeZone: "America/Chicago",
  gotifyUrl: "",
  gotifyToken: "",
  dataDir: ":memory:",
  claudeModel: "claude-haiku-5-5",
  geminiModel: "gemini-4-neon",
  defaultMaxTries: 6,
  pingRecheckDelayMs: 1,
  refreshIntervalMs: 60_000,
};

function setupApp() {
  const store = new Store(":memory:");
  const nowSec = Math.floor(Date.now() / 1000);
  const hub: HubClientLike = {
    async fetchAccounts() {
      return [
        {
          id: "claude-1",
          name: "claude-1.json",
          provider: "claude",
          email: "alice@example.com",
          disabled: false,
          status: "active",
          unavailable: false,
          priority: 0,
          quota: {
            kind: "claude",
            reset5h: nowSec + 3600,
            utilization5h: 0.12,
            status5h: "allowed",
            reset7d: nowSec + 86400 * 3,
            utilization7d: 0.5,
            status7d: "allowed",
            observedAt: new Date().toISOString(),
            windowRunning: true,
          },
        },
        {
          id: "codex-1",
          name: "codex-1.json",
          provider: "codex",
          email: "alice@example.com",
          disabled: false,
          status: "active",
          unavailable: false,
          priority: 0,
          quota: {
            kind: "codex",
            windowMinutes: 43200,
            usedPercent: 2,
            resetAt: nowSec + 86400 * 20,
            planType: "free",
            observedAt: new Date().toISOString(),
            note: "30-day window, not pinged",
          },
        },
      ];
    },
    async pingClaude() {
      return { sessionId: "s", status: 200 };
    },
    async setPriority() {},
    async pingGemini() {
      return { sessionId: "g", status: 200 };
    },
  };
  const pinger = new Pinger(CFG, hub, store);
  const scheduler = new SchedulerService(CFG, hub, store, pinger, new Router(hub, store));
  const app = createApp({ config: CFG, store, scheduler, startedAtMs: Date.now() });
  return { app, store, scheduler };
}

describe("HTTP API", () => {
  test("GET /healthz returns ok", async () => {
    const { app, store } = setupApp();
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; status: string };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("ok");
    store.close();
  });

  test("hubOk and /api/logins follow the hub", async () => {
    const { app, store, scheduler } = setupApp();
    let health = (await (await app.request("/healthz")).json()) as { hubOk: boolean };
    expect(health.hubOk).toBe(false); // Hub not asked yet

    await scheduler.refreshAccounts();
    health = (await (await app.request("/healthz")).json()) as { hubOk: boolean };
    expect(health.hubOk).toBe(true);

    const res = await app.request("/api/logins");
    expect(res.status).toBe(200);
    const logins = (await res.json()) as { hubOk: boolean; broken: number; renewalOverdue: number; accounts: unknown[] };
    expect(logins.hubOk).toBe(true);
    expect(logins.broken).toBe(0);
    expect(logins.renewalOverdue).toBe(0);
    expect(logins.accounts.length).toBe(2);
    store.close();
  });

  test("POST /api/schedule/preview computes auto schedule", async () => {
    const { app, store } = setupApp();
    const res = await app.request("/api/schedule/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "auto",
        workStart: "10:00",
        workEnd: "22:00",
        weekdays: [1, 2, 3, 4, 5],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; computed: { pings: Array<{ time: string }> } };
    expect(body.ok).toBe(true);
    expect(body.computed.pings.map((p) => p.time)).toEqual(["06:00", "11:00", "16:00", "21:00"]);
    store.close();
  });

  test("PUT /api/settings persists and updates per-account override + POST /api/ping dryRun", async () => {
    const { app, store, scheduler } = setupApp();
    await scheduler.refreshAccounts();

    const saveRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schedulerEnabled: true,
        antigravityPingEnabled: false,
        maxTries: 5,
        sharedSchedule: {
          mode: "auto",
          workStart: "09:00",
          workEnd: "17:00",
          weekdays: [1, 2, 3, 4, 5],
        },
        accountOverrides: {
          "claude-1": {
            mode: "custom",
            schedule: { mode: "manual", times: ["07:00", "12:00"], weekdays: [1, 2, 3, 4, 5] },
          },
        },
      }),
    });
    expect(saveRes.status).toBe(200);

    const pingRes = await app.request("/api/ping", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(pingRes.status).toBe(200);
    const pingBody = (await pingRes.json()) as { result: { ok: boolean; dryRun: boolean; alreadyRunning: unknown[] } };
    expect(pingBody.result.ok).toBe(true);
    expect(pingBody.result.dryRun).toBe(true);
    expect(pingBody.result.alreadyRunning.length).toBe(1);
    store.close();
  });
});
