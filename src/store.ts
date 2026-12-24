import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type EventAction,
  type EventLevel,
  type LogEvent,
} from "./types.ts";

const MAX_EVENTS = 200;

export class Store {
  private readonly db: Database;

  constructor(dataDir: string, dbFileName = "early-bird.sqlite") {
    if (dataDir !== ":memory:") {
      mkdirSync(dataDir, { recursive: true });
    }
    const dbPath = dataDir === ":memory:" ? ":memory:" : join(dataDir, dbFileName);
    this.db = new Database(dbPath, { create: true });
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA synchronous = NORMAL;");
    this.migrate();
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS last_pings (
        account_id TEXT PRIMARY KEY,
        pinged_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        time TEXT NOT NULL,
        account TEXT NOT NULL,
        action TEXT NOT NULL,
        result TEXT NOT NULL,
        level TEXT NOT NULL
      );
    `);
  }

  getSettings(defaultMaxTries = 6): AppSettings {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get("settings");
    if (!row) {
      return {
        ...structuredClone(DEFAULT_SETTINGS),
        maxTries: defaultMaxTries,
      };
    }
    try {
      const parsed = JSON.parse(row.value) as Partial<AppSettings>;
      return {
        schedulerEnabled: parsed.schedulerEnabled ?? DEFAULT_SETTINGS.schedulerEnabled,
        sharedSchedule: parsed.sharedSchedule ?? structuredClone(DEFAULT_SETTINGS.sharedSchedule),
        accountOverrides: parsed.accountOverrides ?? {},
        antigravityPingEnabled: parsed.antigravityPingEnabled ?? false,
        maxTries: typeof parsed.maxTries === "number" && parsed.maxTries >= 1 ? parsed.maxTries : defaultMaxTries,
        routingEnabled: parsed.routingEnabled ?? DEFAULT_SETTINGS.routingEnabled,
      };
    } catch {
      return {
        ...structuredClone(DEFAULT_SETTINGS),
        maxTries: defaultMaxTries,
      };
    }
  }

  saveSettings(settings: AppSettings): void {
    this.db
      .query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run("settings", JSON.stringify(settings));
  }

  /** Read a JSON value saved with setJson, or the fallback. */
  getJson<T>(key: string, fallback: T): T {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return fallback;
    }
  }

  setJson(key: string, value: unknown): void {
    this.db
      .query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }

  getLastPings(): Record<string, string> {
    const rows = this.db.query<{ account_id: string; pinged_at: string }, []>("SELECT account_id, pinged_at FROM last_pings").all();
    const out: Record<string, string> = {};
    for (const r of rows) {
      out[r.account_id] = r.pinged_at;
    }
    return out;
  }

  setLastPing(accountId: string, isoTime: string): void {
    this.db
      .query(
        "INSERT INTO last_pings (account_id, pinged_at) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET pinged_at = excluded.pinged_at"
      )
      .run(accountId, isoTime);
  }

  getFiredSlots(): Record<string, string> {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get("fired_slots");
    if (!row) return {};
    try {
      return JSON.parse(row.value) as Record<string, string>;
    } catch {
      return {};
    }
  }

  markSlotsFired(scopeKeys: string[], slotKey: string): void {
    const slots = this.getFiredSlots();
    for (const key of scopeKeys) {
      slots[key] = slotKey;
    }
    this.db
      .query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run("fired_slots", JSON.stringify(slots));
  }

  addEvent(entry: {
    account: string;
    action: EventAction;
    result: string;
    level: EventLevel;
    time?: string;
  }): LogEvent {
    const time = entry.time ?? new Date().toISOString();
    const res = this.db
      .query("INSERT INTO events (time, account, action, result, level) VALUES (?, ?, ?, ?, ?)")
      .run(time, entry.account, entry.action, entry.result, entry.level);

    // Retain only the newest MAX_EVENTS rows
    this.db
      .query(
        "DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT ?)"
      )
      .run(MAX_EVENTS);

    return {
      id: Number(res.lastInsertRowid),
      time,
      account: entry.account,
      action: entry.action,
      result: entry.result,
      level: entry.level,
    };
  }

  getEvents(limit = MAX_EVENTS): LogEvent[] {
    return this.db
      .query<LogEvent, [number]>(
        "SELECT id, time, account, action, result, level FROM events ORDER BY id DESC LIMIT ?"
      )
      .all(Math.min(limit, MAX_EVENTS));
  }

  clearEvents(): void {
    this.db.run("DELETE FROM events");
  }

  close(): void {
    this.db.close();
  }
}
