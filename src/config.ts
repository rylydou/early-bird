export interface AppConfig {
  port: number;
  host: string;
  hubUrl: string;
  hubManagementKey: string;
  hubApiKey: string;
  timeZone: string;
  gotifyUrl: string;
  gotifyToken: string;
  /** The hub's web panel, opened when a login alert is tapped. */
  hubPanelUrl: string;
  dataDir: string;
  claudeModel: string;
  geminiModel: string;
  defaultMaxTries: number;
  pingRecheckDelayMs: number;
  refreshIntervalMs: number;
}

function stripTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadConfig(): AppConfig {
  const env = Bun.env;
  const timeZone = (env.TZ || "America/Chicago").trim();

  // Validate IANA timezone early; fall back cleanly if invalid
  let validTz = timeZone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    console.warn(`[config] Invalid TZ "${timeZone}", falling back to America/Chicago`);
    validTz = "America/Chicago";
  }

  return {
    port: parsePositiveInt(env.PORT, 8318),
    host: (env.HOST || "0.0.0.0").trim(),
    hubUrl: stripTrailingSlash(env.HUB_URL || "http://127.0.0.1:8317"),
    hubManagementKey: (env.HUB_MANAGEMENT_KEY || "").trim(),
    hubApiKey: (env.HUB_API_KEY || "").trim(),
    timeZone: validTz,
    gotifyUrl: stripTrailingSlash(env.GOTIFY_URL || ""),
    gotifyToken: (env.GOTIFY_TOKEN || "").trim(),
    hubPanelUrl: (env.HUB_PANEL_URL || "").trim(),
    dataDir: (env.DATA_DIR || "./data").trim(),
    claudeModel: (env.CLAUDE_MODEL || "claude-haiku-5-5").trim(),
    geminiModel: (env.GEMINI_MODEL || "gemini-4-neon").trim(),
    defaultMaxTries: parsePositiveInt(env.MAX_PING_TRIES, 6),
    pingRecheckDelayMs: parsePositiveInt(env.PING_RECHECK_DELAY_MS, 2000),
    refreshIntervalMs: parsePositiveInt(env.REFRESH_INTERVAL_MS, 60_000),
  };
}

export function isGotifyConfigured(config: AppConfig): boolean {
  return Boolean(config.gotifyUrl && config.gotifyToken);
}
