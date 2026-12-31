# early-bird

A small Docker web app (Bun + TypeScript + Hono) that keeps Claude 5-hour usage windows rolling ahead of working hours through a [CLIProxyAPI](https://help.router-for.me/) hub.

## Why

Claude's rate limits run in 5-hour windows that start on the first message. By sending a tiny 1-token Haiku ping ahead of your working hours (with a fresh random session UUID on each ping so CLIProxyAPI round-robins across accounts), more 5-hour windows overlap your actual workday.

## Features

- **Accounts dashboard** (auto-refreshes every 60s): shows Claude accounts (5h window status, reset time, 5h & 7d utilization bars, last ping), Codex accounts (`30-day window, not pinged`), and Google/Antigravity accounts (`No quota signals`, optional off-by-default best-effort Gemini ping).
- **Auto & Manual scheduling** (per-minute check in `TZ`):
  - **Auto mode:** enter working hours (supports crossing midnight) and weekdays; computes optimal ping times and renders a 24h timeline against your working hours.
  - **Manual mode:** fixed `HH:MM` list + weekdays.
  - Shared default schedule for all Claude accounts, with per-account overrides (**Shared**, **Custom**, or **Excluded**).
- **Rotate-and-recheck loop:** sends a new random UUID in `X-Session-ID`, `X-Claude-Code-Session-Id`, and `metadata.user_id`, waits 2s, re-checks the accounts, and repeats up to `maxTries` (default 6) until every due target account has a running window.
- **Ping now & Dry run** (all accounts or a single account).
- **Activity log** (last 200 events) persisted in SQLite (`bun:sqlite`) under `DATA_DIR`.
- **Optional Gotify alerts**, each sent once with a follow-up when it clears:
  - A scheduled run can't reach the hub (priority 8).
  - The same Claude account stays idle 2 scheduled runs in a row (priority 5). Accounts at their weekly limit are skipped, not pinged.
  - A login needs signing in again (priority 8).
  - A provider blocked an account or is refusing it (priority 8).
  - A login's renewals keep failing for 30 minutes (priority 5).
  - A Claude login is 25 days old and should be signed in again soon (priority 4). Hub logins have stopped renewing about 30 days after sign-in.
- **`GET /healthz`** endpoint for container healthchecks. `hubOk` says whether the last hub refresh worked.
- **`GET /api/logins`** for monitoring: how many accounts have `problems`, plus each account's problem (`sign-in`, `blocked`, `refused`, or `renewing`) and sign-in age. Accounts turned off on purpose and usage limits don't count.

## Environment Variables

Copy `.env.example` to `.env` and fill in your keys:

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` (`127.0.0.1` in `compose.yaml`) | Listen address. `127.0.0.1` keeps the UI on this machine only |
| `PORT` | `8318` | Web UI / HTTP listen port |
| `HUB_URL` | `http://127.0.0.1:8317` | CLIProxyAPI hub base URL (no trailing slash) |
| `HUB_MANAGEMENT_KEY` | *(required)* | Hub management Bearer token (`GET /v8/management/credentials`, so the hub must be v8 or newer) |
| `HUB_API_KEY` | *(required)* | Hub API Bearer token (`POST /v1/messages`, `/v1/chat/completions`) |
| `TZ` | `America/Chicago` | IANA timezone for scheduling and timestamps |
| `DATA_DIR` | `./data` (`/data` in Docker) | Persistent volume path for `early-bird.sqlite` |
| `GOTIFY_URL` | *(optional)* | Gotify server base URL (e.g. `https://gotify.example.com`) |
| `GOTIFY_TOKEN` | *(optional)* | Gotify application token |
| `HUB_PANEL_URL` | *(optional)* | Opened when a login alert is tapped, like `https://<hub>/management.html` |

## Running

### Locally with Bun

```bash
cp .env.example .env
# edit .env with your hub URL and keys
bun install
bun run dev
```

### With Docker Compose (Dockge on TrueNAS)

GitHub Actions builds and publishes `ghcr.io/rylydou/early-bird` on every push to `main` (tags `latest` and `sha-<commit>`). `compose.yaml` pulls that image and uses `network_mode: host`, so it can reach a hub that only listens on `127.0.0.1:8317`. By default the UI also only listens on `127.0.0.1:8318`, so put Tailscale Serve (or another proxy) in front of it, or set `HOST=0.0.0.0`.

```bash
cp .env.example .env   # fill in keys
docker compose up -d
```

To update, pull the new image (Dockge: "Update"). To roll back, swap `latest` for a `sha-<commit>` tag.

To build locally instead: `podman build -t early-bird . && podman run --rm --network host --env-file .env -v ./data:/data early-bird`

## How Auto Scheduling Works

Claude usage windows are **5 hours (300 minutes)** long and reset on **10-minute marks**.

Given working hours `[start, end]` of duration `D` minutes (crossing midnight is supported when `end <= start`):

1. **Without early-bird**, starting at `start` gives `ceil(D / 300)` windows overlapping work.
2. **Maximum overlapping windows:** To fit `n` consecutive 5-hour windows overlapping `[start, end]`, their `n - 1` internal reset boundaries span `(n - 2) * 300` minutes and must all land strictly inside `(start, end)` with at least 10 minutes on each side (`(n - 2) * 300 + 20 <= D`). Because 5 windows = 25 hours > 24 hours (which would collide with the next day's first ping on a daily schedule), `n` is capped at **4** (`4 * 5h = 20h`).
3. **Centering the slack:** The remaining `slack = D - (n - 2) * 300` minutes is split evenly between the first partial window and the last partial window, placing the first reset boundary at `start + slack / 2`, snapped to the nearest 10-minute mark.
4. **Ping times:** Pings are placed 5 hours apart starting 5 hours before that first reset (`firstReset - 300`, `firstReset`, `firstReset + 300`, ...). Any pre-midnight (`dayOffset = -1`) or post-midnight (`dayOffset = +1`) ping is tracked relative to your chosen working weekdays so weekday filters still fire at the right times.

**Example (`10:00–22:00`, 12 hours):**
- Without early-bird: `10:00–15:00`, `15:00–20:00`, `20:00–01:00` → **3 windows**.
- With early-bird: `n = 4`, `span = 600m`, `slack = 120m`, `lead = 60m` → first reset at `11:00` → pings at **`06:00`, `11:00`, `16:00`, `21:00`** → windows `06:00–11:00`, `11:00–16:00`, `16:00–21:00`, `21:00–02:00` → **4 windows** overlapping your workday.
