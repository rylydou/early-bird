import type { AppConfig } from "./config.ts";
import type { AccountQuota, HubAccount } from "./types.ts";

interface RawAuthFile {
  id?: string;
  name?: string;
  provider?: string;
  email?: string;
  account?: string;
  label?: string;
  disabled?: boolean;
  status?: string;
  status_message?: string;
  unavailable?: boolean;
  priority?: number | string;
  requires_sign_in?: boolean;
  renewal_state?: string;
  refresh_error?: { code?: string; message?: string };
  access_token_expires_at?: string;
  adopted_at?: string;
  last_renewal_verified_at?: string;
  quota?: {
    observed_at?: string;
    signals?: Record<string, string | number | boolean | undefined>;
  };
}

interface RawAuthFilesResponse {
  files?: RawAuthFile[];
  observed_at?: string;
}

function parseOptionalInt(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) ? n : null;
}

function parseOptionalFloat(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = Number.parseFloat(String(value));
  return Number.isFinite(n) ? n : null;
}

function parseOptionalString(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  return String(value);
}

export function parseAuthFiles(rawFiles: RawAuthFile[], nowSec = Math.floor(Date.now() / 1000)): HubAccount[] {
  const accounts: HubAccount[] = [];

  for (const file of rawFiles) {
    const provider = (file.provider || "unknown").toLowerCase();
    const email = file.email || file.account || file.label || file.name || "unknown";
    const id = file.id || file.name || `${provider}:${email}`;
    const signals = file.quota?.signals ?? {};
    const observedAt = parseOptionalString(file.quota?.observed_at);

    let quota: AccountQuota;
    if (provider === "claude") {
      const reset5h = parseOptionalInt(signals["Anthropic-Ratelimit-Unified-5h-Reset"]);
      const utilization5h = parseOptionalFloat(signals["Anthropic-Ratelimit-Unified-5h-Utilization"]);
      const status5h = parseOptionalString(signals["Anthropic-Ratelimit-Unified-5h-Status"]);
      const reset7d = parseOptionalInt(signals["Anthropic-Ratelimit-Unified-7d-Reset"]);
      const utilization7d = parseOptionalFloat(signals["Anthropic-Ratelimit-Unified-7d-Utilization"]);
      const status7d = parseOptionalString(signals["Anthropic-Ratelimit-Unified-7d-Status"]);
      const windowRunning = reset5h !== null && reset5h > nowSec;
      quota = {
        kind: "claude",
        reset5h,
        utilization5h,
        status5h,
        reset7d,
        utilization7d,
        status7d,
        observedAt,
        windowRunning,
      };
    } else if (provider === "codex") {
      const windowMinutes = parseOptionalInt(signals["X-Codex-Primary-Window-Minutes"]);
      const usedPercent = parseOptionalFloat(signals["X-Codex-Primary-Used-Percent"]);
      const resetAt = parseOptionalInt(signals["X-Codex-Primary-Reset-At"]);
      const planType = parseOptionalString(signals["X-Codex-Plan-Type"]);
      const note =
        windowMinutes === 43200 || planType === "free"
          ? "30-day window, not pinged"
          : "Not pinged";
      quota = {
        kind: "codex",
        windowMinutes,
        usedPercent,
        resetAt,
        planType,
        observedAt,
        note,
      };
    } else if (provider === "antigravity") {
      quota = {
        kind: "antigravity",
        observedAt,
        note: "No quota signals",
      };
    } else {
      quota = {
        kind: "other",
        observedAt,
        note: "Unsupported provider",
      };
    }

    accounts.push({
      id,
      name: file.name || id,
      provider,
      email,
      disabled: Boolean(file.disabled),
      status: file.status || (file.disabled ? "disabled" : "active"),
      unavailable: Boolean(file.unavailable),
      priority: parseOptionalInt(file.priority) ?? 0,
      quota,
      requiresSignIn: Boolean(file.requires_sign_in),
      renewalState: parseOptionalString(file.renewal_state),
      refreshError: file.refresh_error
        ? [file.refresh_error.code, file.refresh_error.message].filter(Boolean).join(": ") || "unknown"
        : null,
      tokenExpiresAt: parseOptionalString(file.access_token_expires_at),
      adoptedAt: parseOptionalString(file.adopted_at),
      lastRenewedAt: parseOptionalString(file.last_renewal_verified_at),
      statusMessage: parseOptionalString(file.status_message),
    });
  }

  // Sort: claude first, then antigravity, then codex, then alphabetical by email
  const order: Record<string, number> = { claude: 0, antigravity: 1, codex: 2 };
  accounts.sort((a, b) => {
    const oa = order[a.provider] ?? 99;
    const ob = order[b.provider] ?? 99;
    if (oa !== ob) return oa - ob;
    if (a.disabled !== b.disabled) return a.disabled ? 1 : -1;
    return a.email.localeCompare(b.email);
  });

  return accounts;
}

export interface HubClientLike {
  fetchAccounts(): Promise<HubAccount[]>;
  pingClaude(): Promise<{ sessionId: string; status: number }>;
  pingGemini(): Promise<{ sessionId: string; status: number }>;
  setPriority(name: string, priority: number): Promise<void>;
}

export class HubClient implements HubClientLike {
  constructor(private readonly config: AppConfig) {}

  async fetchAccounts(): Promise<HubAccount[]> {
    if (!this.config.hubManagementKey) {
      throw new Error("HUB_MANAGEMENT_KEY is not configured");
    }
    const res = await fetch(`${this.config.hubUrl}/v8/management/credentials`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.config.hubManagementKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(20_000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Hub account list failed (${res.status}): ${body.slice(0, 200)}`);
    }

    const data = (await res.json()) as RawAuthFilesResponse;
    return parseAuthFiles(data.files ?? []);
  }

  /** Set an account's routing priority. Applies right away and is saved in its auth file. */
  async setPriority(name: string, priority: number): Promise<void> {
    if (!this.config.hubManagementKey) {
      throw new Error("HUB_MANAGEMENT_KEY is not configured");
    }
    const res = await fetch(`${this.config.hubUrl}/v0/management/auth-files/fields`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${this.config.hubManagementKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name, priority }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Hub priority update failed (${res.status}): ${body.slice(0, 200)}`);
    }
    await res.text().catch(() => "");
  }

  async pingClaude(): Promise<{ sessionId: string; status: number }> {
    if (!this.config.hubApiKey) {
      throw new Error("HUB_API_KEY is not configured");
    }
    const sessionId = crypto.randomUUID();
    const res = await fetch(`${this.config.hubUrl}/v1/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.hubApiKey}`,
        "Content-Type": "application/json",
        "X-Session-ID": sessionId,
        "X-Claude-Code-Session-Id": sessionId,
      },
      body: JSON.stringify({
        model: this.config.claudeModel,
        max_tokens: 1,
        metadata: {
          user_id: `user_early_bird_account__session_${sessionId}`,
        },
        messages: [{ role: "user", content: "hi" }],
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Claude ping failed (${res.status}): ${body.slice(0, 200)}`);
    }
    // Consume response body to free connection cleanly
    await res.text().catch(() => "");
    return { sessionId, status: res.status };
  }

  async pingGemini(): Promise<{ sessionId: string; status: number }> {
    if (!this.config.hubApiKey) {
      throw new Error("HUB_API_KEY is not configured");
    }
    const sessionId = crypto.randomUUID();
    const res = await fetch(`${this.config.hubUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.hubApiKey}`,
        "Content-Type": "application/json",
        "X-Session-ID": sessionId,
      },
      body: JSON.stringify({
        model: this.config.geminiModel,
        max_tokens: 64,
        reasoning_effort: "low",
        messages: [{ role: "user", content: "hi" }],
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Gemini ping failed (${res.status}): ${body.slice(0, 200)}`);
    }
    await res.text().catch(() => "");
    return { sessionId, status: res.status };
  }
}
