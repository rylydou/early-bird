import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { isGotifyConfigured, type AppConfig } from "./config.ts";
import { sendGotifyAlert } from "./gotify.ts";
import { computeSchedule, validateScheduleConfig } from "./schedule.ts";
import type { SchedulerService } from "./scheduler.ts";
import type { Store } from "./store.ts";
import type { AccountOverride, AppSettings } from "./types.ts";

export function createApp(deps: {
  config: AppConfig;
  store: Store;
  scheduler: SchedulerService;
  startedAtMs: number;
}): Hono {
  const { config, store, scheduler, startedAtMs } = deps;
  const app = new Hono();

  app.get("/healthz", (c) => {
    const state = scheduler.getDashboardState();
    return c.json({
      ok: true,
      status: "ok",
      uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
      timeZone: config.timeZone,
      hubConfigured: state.hubConfigured,
      hubOk: scheduler.isHubOk(),
      lastRefreshAt: state.lastRefreshAt,
      hubError: state.hubError,
    });
  });

  // Login health for monitoring: broken logins and failing renewals.
  app.get("/api/logins", (c) => {
    return c.json(scheduler.getLoginsReport());
  });

  app.get("/api/state", (c) => {
    return c.json(scheduler.getDashboardState());
  });

  app.post("/api/refresh", async (c) => {
    await scheduler.refreshAccounts();
    return c.json(scheduler.getDashboardState());
  });

  app.post("/api/schedule/preview", async (c) => {
    try {
      const body = await c.req.json();
      const validated = validateScheduleConfig(body);
      return c.json({ ok: true, schedule: validated, computed: computeSchedule(validated) });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : "Invalid schedule" },
        400
      );
    }
  });

  app.put("/api/settings", async (c) => {
    try {
      const raw = (await c.req.json()) as Record<string, unknown>;
      const current = store.getSettings(config.defaultMaxTries);

      const sharedSchedule =
        raw.sharedSchedule !== undefined
          ? validateScheduleConfig(raw.sharedSchedule)
          : current.sharedSchedule;

      const accountOverrides: Record<string, AccountOverride> = {};
      if (raw.accountOverrides !== undefined) {
        if (!raw.accountOverrides || typeof raw.accountOverrides !== "object") {
          throw new Error("accountOverrides must be an object");
        }
        for (const [accId, ovRaw] of Object.entries(raw.accountOverrides as Record<string, unknown>)) {
          if (!ovRaw || typeof ovRaw !== "object") continue;
          const ov = ovRaw as Record<string, unknown>;
          const mode = ov.mode;
          if (mode === "shared") {
            // Default mode, no need to store override
            continue;
          } else if (mode === "excluded") {
            accountOverrides[accId] = { mode: "excluded" };
          } else if (mode === "custom") {
            const sched = ov.schedule
              ? validateScheduleConfig(ov.schedule)
              : structuredClone(sharedSchedule);
            accountOverrides[accId] = { mode: "custom", schedule: sched };
          } else {
            throw new Error(`Invalid account schedule mode "${String(mode)}" for ${accId}`);
          }
        }
      } else {
        Object.assign(accountOverrides, current.accountOverrides);
      }

      const maxTriesRaw = raw.maxTries !== undefined ? Number(raw.maxTries) : current.maxTries;
      if (!Number.isInteger(maxTriesRaw) || maxTriesRaw < 1 || maxTriesRaw > 20) {
        throw new Error("maxTries must be an integer between 1 and 20");
      }

      const updated: AppSettings = {
        schedulerEnabled:
          typeof raw.schedulerEnabled === "boolean"
            ? raw.schedulerEnabled
            : current.schedulerEnabled,
        sharedSchedule,
        accountOverrides,
        antigravityPingEnabled:
          typeof raw.antigravityPingEnabled === "boolean"
            ? raw.antigravityPingEnabled
            : current.antigravityPingEnabled,
        maxTries: maxTriesRaw,
        routingEnabled:
          typeof raw.routingEnabled === "boolean" ? raw.routingEnabled : current.routingEnabled,
      };

      store.saveSettings(updated);
      store.addEvent({
        account: "settings",
        action: "system",
        result: `Updated settings (scheduler ${updated.schedulerEnabled ? "on" : "off"}, mode ${updated.sharedSchedule.mode}, gemini ping ${updated.antigravityPingEnabled ? "on" : "off"}, routing ${updated.routingEnabled ? "on" : "off"})`,
        level: "info",
      });
      if (updated.routingEnabled !== current.routingEnabled) {
        await scheduler.applyRouting();
      }

      return c.json({ ok: true, state: scheduler.getDashboardState() });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : "Invalid settings" },
        400
      );
    }
  });

  app.post("/api/ping", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        dryRun?: boolean;
        accountId?: string;
        includeAntigravity?: boolean;
      };
      const result = await scheduler.triggerManualPing({
        dryRun: Boolean(body.dryRun),
        accountId: typeof body.accountId === "string" && body.accountId ? body.accountId : undefined,
        includeAntigravity:
          typeof body.includeAntigravity === "boolean" ? body.includeAntigravity : undefined,
      });
      return c.json({ result, state: scheduler.getDashboardState() });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes("already in progress") ? 409 : 500;
      return c.json({ ok: false, error: msg }, status);
    }
  });

  app.post("/api/gotify/test", async (c) => {
    if (!isGotifyConfigured(config)) {
      return c.json({ ok: false, error: "Gotify is not configured" }, 400);
    }
    const res = await sendGotifyAlert(
      config,
      "early-bird: test notification",
      `Test alert from early-bird (${config.timeZone}).`,
      4
    );
    store.addEvent({
      account: "gotify",
      action: "gotify",
      result: res.ok ? "Test notification sent" : `Test notification failed: ${res.error}`,
      level: res.ok ? "success" : "error",
    });
    return c.json({ ok: res.ok, error: res.error, state: scheduler.getDashboardState() });
  });

  app.delete("/api/events", (c) => {
    store.clearEvents();
    return c.json({ ok: true, state: scheduler.getDashboardState() });
  });

  // Static frontend assets served by Hono/Bun
  app.use("/*", serveStatic({ root: "./public" }));

  return app;
}
