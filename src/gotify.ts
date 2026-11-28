import { isGotifyConfigured, type AppConfig } from "./config.ts";

export interface GotifyResult {
  sent: boolean;
  ok: boolean;
  error?: string;
}

export async function sendGotifyAlert(
  config: AppConfig,
  title: string,
  message: string,
  priority = 7
): Promise<GotifyResult> {
  if (!isGotifyConfigured(config)) {
    return { sent: false, ok: true };
  }

  try {
    const res = await fetch(`${config.gotifyUrl}/message`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gotify-Key": config.gotifyToken,
      },
      body: JSON.stringify({ title, message, priority }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return {
        sent: true,
        ok: false,
        error: `HTTP ${res.status}: ${body.slice(0, 160)}`,
      };
    }

    await res.text().catch(() => "");
    return { sent: true, ok: true };
  } catch (err) {
    return {
      sent: true,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
