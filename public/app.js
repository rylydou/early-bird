const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

let appState = null;
let draftSettings = null;
let dirty = false;
let busy = false;
let customEditingAccountId = null;
let customDraftSchedule = null;

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function showBanner(text, kind = "info") {
  const el = $("banner");
  el.className = `banner banner-${kind}`;
  $("bannerText").textContent = text;
}

function hideBanner() {
  $("banner").classList.add("hidden");
}

function formatDateTimeInTz(isoOrSec, timeZone, includeDate = true) {
  if (!isoOrSec) return "—";
  const date = typeof isoOrSec === "number" ? new Date(isoOrSec * 1000) : new Date(isoOrSec);
  if (Number.isNaN(date.getTime())) return "—";
  const opts = {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  if (includeDate) {
    opts.month = "short";
    opts.day = "numeric";
  }
  return new Intl.DateTimeFormat("en-US", opts).format(date);
}

function formatLogTime(iso, timeZone) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(d);
}

function formatDurationMinutes(totalMin) {
  if (totalMin <= 0) return "<1m";
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  const parts = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  if (m > 0 || parts.length === 0) parts.push(`${m}m`);
  return parts.join(" ");
}

function formatCountdownUnix(unixSec) {
  if (!unixSec) return "";
  const diffMin = Math.round((unixSec * 1000 - Date.now()) / 60000);
  if (diffMin <= 0) return "ended";
  return `in ${formatDurationMinutes(diffMin)}`;
}

function formatRelativeIso(iso) {
  if (!iso) return "never";
  const diffSec = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function meterClass(pct) {
  if (pct >= 85) return "high";
  if (pct >= 60) return "warn";
  return "ok";
}

function setDirty(flag) {
  dirty = flag;
  $("unsavedTag").classList.toggle("hidden", !flag);
}

function renderTimeline(containerEl, computed, localMinuteOfDay) {
  const pct = (m) => `${((m / 1440) * 100).toFixed(3)}%`;
  const widthPct = (s, e) => `${(((e - s) / 1440) * 100).toFixed(3)}%`;

  const nowLine =
    typeof localMinuteOfDay === "number"
      ? `<div class="timeline-now" style="left:${pct(localMinuteOfDay)}" title="Current time"></div>`
      : "";

  let workRow = "";
  if (computed.workHours) {
    const segs = computed.workHours.workSegments
      .map(
        (s) =>
          `<div class="timeline-seg seg-work" style="left:${pct(s.startMin)};width:${widthPct(
            s.startMin,
            s.endMin
          )}" title="Working hours ${escapeHtml(s.label || "")}">${
            s.endMin - s.startMin >= 150 ? escapeHtml(s.label || "") : ""
          }</div>`
      )
      .join("");
    workRow = `
      <div class="timeline-row">
        <div class="timeline-row-label">Work hours</div>
        <div class="timeline-track">${segs}${nowLine}</div>
      </div>`;
  }

  const winSegs = computed.windowSegments
    .map((s) => {
      const cls = `seg-win-${(s.windowIndex ?? 0) % 4}`;
      const showLabel = s.endMin - s.startMin >= 150;
      return `<div class="timeline-seg ${cls}" style="left:${pct(s.startMin)};width:${widthPct(
        s.startMin,
        s.endMin
      )}" title="Window ${escapeHtml(s.label || "")}">${showLabel ? escapeHtml(s.label || "") : ""}</div>`;
    })
    .join("");

  const ticks = [0, 3, 6, 9, 12, 15, 18, 21, 24]
    .map((h) => `<span style="left:${((h / 24) * 100).toFixed(2)}%">${String(h).padStart(2, "0")}:00</span>`)
    .join("");

  containerEl.innerHTML = `
    ${workRow}
    <div class="timeline-row">
      <div class="timeline-row-label">5h windows</div>
      <div class="timeline-track">${winSegs}${nowLine}</div>
    </div>
    <div class="timeline-axis">
      <div></div>
      <div class="timeline-ticks">${ticks}</div>
    </div>
  `;
}

async function previewSchedule(schedule) {
  const res = await fetch("/api/schedule/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(schedule),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "Invalid schedule");
  return data.computed;
}

function renderWeekdayPills(container, selectedDays, onChange) {
  container.innerHTML = DAY_NAMES.map((name, idx) => {
    const active = selectedDays.includes(idx);
    return `<button type="button" class="day-pill ${active ? "active" : ""}" data-day="${idx}">${name}</button>`;
  }).join("");

  container.querySelectorAll(".day-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      const day = Number(btn.dataset.day);
      const next = selectedDays.includes(day)
        ? selectedDays.filter((d) => d !== day)
        : [...selectedDays, day].sort((a, b) => a - b);
      onChange(next);
    });
  });
}

function renderManualChips(container, times, onRemove) {
  if (!times.length) {
    container.innerHTML = `<span class="muted small">No ping times added yet.</span>`;
    return;
  }
  container.innerHTML = times
    .map(
      (t) =>
        `<span class="time-chip">${escapeHtml(t)} <button type="button" data-time="${escapeHtml(
          t
        )}" aria-label="Remove ${escapeHtml(t)}">&times;</button></span>`
    )
    .join("");

  container.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => onRemove(btn.dataset.time));
  });
}

async function updateSharedPreview() {
  if (!draftSettings || !appState) return;
  try {
    const computed = await previewSchedule(draftSettings.sharedSchedule);
    renderTimeline($("sharedTimeline"), computed, appState.localMinuteOfDay);

    if (computed.workHours) {
      const { plannedWindows, baselineWindows, durationMinutes, crossesMidnight } = computed.workHours;
      const hrs = (durationMinutes / 60).toFixed(durationMinutes % 60 === 0 ? 0 : 1);
      const delta = plannedWindows - baselineWindows;
      const deltaTxt = delta > 0 ? ` (+${delta} extra window)` : "";
      $("autoSummary").textContent = `${hrs}h work day${crossesMidnight ? " (crosses midnight)" : ""}: ${plannedWindows} windows overlap working hours vs ${baselineWindows} without early-bird${deltaTxt}.`;
      $("timelineCaption").textContent = `${plannedWindows} planned windows/day`;
    } else {
      $("timelineCaption").textContent = `${computed.pings.length} manual ping(s)/day`;
    }

    if (computed.pings.length) {
      $("plannedPingsList").innerHTML =
        `<span class="muted">Planned pings:</span>` +
        computed.pings
          .map((p) => {
            const offsetNote =
              p.dayOffset < 0 ? " (prev day)" : p.dayOffset > 0 ? " (next day)" : "";
            return `<span class="badge badge-info">${escapeHtml(p.time)}${offsetNote} → ${escapeHtml(
              p.resetTime
            )}</span>`;
          })
          .join("");
    } else {
      $("plannedPingsList").innerHTML = `<span class="muted">No pings scheduled.</span>`;
    }
  } catch (err) {
    $("timelineCaption").textContent = err.message;
  }
}

function renderSharedScheduleEditor() {
  if (!draftSettings) return;
  const sched = draftSettings.sharedSchedule;
  $("chkSchedulerEnabled").checked = draftSettings.schedulerEnabled;
  $("chkAntigravityEnabled").checked = draftSettings.antigravityPingEnabled;
  $("chkRoutingEnabled").checked = draftSettings.routingEnabled;
  $("inputMaxTries").value = String(draftSettings.maxTries);

  const isAuto = sched.mode === "auto";
  $("tabAuto").classList.toggle("active", isAuto);
  $("tabManual").classList.toggle("active", !isAuto);
  $("autoControls").classList.toggle("hidden", !isAuto);
  $("manualControls").classList.toggle("hidden", isAuto);

  if (isAuto) {
    $("inputWorkStart").value = sched.workStart;
    $("inputWorkEnd").value = sched.workEnd;
  } else {
    renderManualChips($("manualTimeChips"), sched.times, (t) => {
      draftSettings.sharedSchedule.times = draftSettings.sharedSchedule.times.filter((x) => x !== t);
      setDirty(true);
      renderSharedScheduleEditor();
    });
  }

  renderWeekdayPills($("sharedWeekdays"), sched.weekdays, (days) => {
    draftSettings.sharedSchedule.weekdays = days;
    setDirty(true);
    renderSharedScheduleEditor();
  });

  void updateSharedPreview();
}

function renderAccounts(state) {
  const wrap = $("accountsList");
  if (!state.accounts.length) {
    wrap.innerHTML = `<div class="empty-state">${
      state.hubError ? "Unable to fetch accounts from hub." : "No accounts returned by hub."
    }</div>`;
    return;
  }

  wrap.innerHTML = state.accounts
    .map((acc) => {
      const providerBadge =
        acc.provider === "claude"
          ? `<span class="badge badge-claude">Claude</span>`
          : acc.provider === "codex"
          ? `<span class="badge badge-codex">Codex</span>`
          : acc.provider === "antigravity"
          ? `<span class="badge badge-antigravity">Google</span>`
          : `<span class="badge badge-muted">${escapeHtml(acc.provider)}</span>`;

      const enabledBadge = acc.disabled
        ? `<span class="badge badge-muted">Disabled</span>`
        : acc.unavailable
        ? `<span class="badge badge-error">Unavailable</span>`
        : "";

      let statusBadge = "";
      let quotaHtml = "";
      let actionsHtml = "";

      if (acc.quota.kind === "claude") {
        const q = acc.quota;
        const pct5h = q.utilization5h !== null ? Math.round(q.utilization5h * 100) : null;
        const pct7d = q.utilization7d !== null ? Math.round(q.utilization7d * 100) : null;
        const reset5hLabel = q.reset5h
          ? `${formatDateTimeInTz(q.reset5h, state.timeZone, false)} (${formatCountdownUnix(q.reset5h)})`
          : "none";
        const reset7dLabel = q.reset7d ? formatDateTimeInTz(q.reset7d, state.timeZone, true) : "—";

        if (acc.disabled) {
          statusBadge = `<span class="badge badge-muted">Paused</span>`;
        } else if (q.windowRunning) {
          statusBadge = `<span class="badge badge-running"><span class="dot"></span>Running</span>`;
        } else {
          statusBadge = `<span class="badge badge-idle"><span class="dot"></span>Ended · due</span>`;
        }

        quotaHtml = `
          <div class="meter-row">
            <div class="meter-top">
              <span>5h window ${q.windowRunning ? "" : "<span class='muted'>(stale)</span>"}</span>
              <span class="stat-mono">${pct5h !== null ? pct5h + "%" : "—"} · resets ${escapeHtml(reset5hLabel)}</span>
            </div>
            <div class="meter-track">
              <div class="meter-fill ${pct5h !== null ? meterClass(pct5h) : ""}" style="width:${
          q.windowRunning && pct5h !== null ? Math.min(100, pct5h) : 0
        }%"></div>
            </div>
          </div>
          <div class="meter-row">
            <div class="meter-top">
              <span>7d usage</span>
              <span class="stat-mono">${pct7d !== null ? pct7d + "%" : "—"} · resets ${escapeHtml(reset7dLabel)}</span>
            </div>
            <div class="meter-track">
              <div class="meter-fill ${pct7d !== null ? meterClass(pct7d) : ""}" style="width:${
          pct7d !== null ? Math.min(100, pct7d) : 0
        }%"></div>
            </div>
          </div>
        `;

        const currentMode = (draftSettings?.accountOverrides?.[acc.id]?.mode) || acc.scheduleMode || "shared";
        const customBtn =
          currentMode === "custom"
            ? `<button type="button" class="btn btn-ghost btn-sm" data-edit-custom="${escapeHtml(acc.id)}">Edit</button>`
            : "";

        const nextLabel =
          currentMode === "excluded"
            ? "Excluded from schedule"
            : acc.nextRun
            ? `Next: ${acc.nextRun.hhmm} (${formatDurationMinutes(acc.nextRun.inMinutes)})`
            : "No upcoming run";

        actionsHtml = `
          <div class="action-row">
            <select class="select-sm" data-sched-select="${escapeHtml(acc.id)}" aria-label="Schedule mode for ${escapeHtml(
          acc.email
        )}">
              <option value="shared" ${currentMode === "shared" ? "selected" : ""}>Shared schedule</option>
              <option value="custom" ${currentMode === "custom" ? "selected" : ""}>Custom schedule</option>
              <option value="excluded" ${currentMode === "excluded" ? "selected" : ""}>Excluded</option>
            </select>
            ${customBtn}
          </div>
          <div class="action-row">
            <span class="muted small">${escapeHtml(nextLabel)}</span>
            <button type="button" class="btn btn-ghost btn-sm" data-dry-one="${escapeHtml(acc.id)}" ${
          acc.disabled || busy ? "disabled" : ""
        }>Dry</button>
            <button type="button" class="btn btn-secondary btn-sm" data-ping-one="${escapeHtml(acc.id)}" ${
          acc.disabled || busy ? "disabled" : ""
        }>Ping</button>
          </div>
        `;
      } else if (acc.quota.kind === "codex") {
        const q = acc.quota;
        const pct = q.usedPercent !== null ? Math.round(q.usedPercent) : null;
        const resetLabel = q.resetAt ? formatDateTimeInTz(q.resetAt, state.timeZone, true) : "—";
        statusBadge = `<span class="badge badge-muted">${escapeHtml(q.note)}</span>`;
        quotaHtml = `
          <div class="meter-row">
            <div class="meter-top">
              <span>30d quota (${escapeHtml(q.planType || "codex")})</span>
              <span class="stat-mono">${pct !== null ? pct + "%" : "—"} · resets ${escapeHtml(resetLabel)}</span>
            </div>
            <div class="meter-track">
              <div class="meter-fill ${pct !== null ? meterClass(pct) : ""}" style="width:${
          pct !== null ? Math.min(100, pct) : 0
        }%"></div>
            </div>
          </div>
        `;
        actionsHtml = `<span class="muted small">Not pinged</span>`;
      } else if (acc.quota.kind === "antigravity") {
        const enabledText = state.settings.antigravityPingEnabled
          ? "Best-effort ping ON"
          : "Best-effort ping OFF";
        statusBadge = `<span class="badge badge-muted">No quota signals</span>`;
        quotaHtml = `<div class="muted small">${escapeHtml(enabledText)} (${escapeHtml(
          state.geminiModel
        )}). Toggle in Shared Schedule below.</div>`;
        actionsHtml = `
          <div class="action-row">
            <button type="button" class="btn btn-ghost btn-sm" data-dry-one="${escapeHtml(acc.id)}" ${
          acc.disabled || busy ? "disabled" : ""
        }>Dry</button>
            <button type="button" class="btn btn-secondary btn-sm" data-ping-one="${escapeHtml(acc.id)}" ${
          acc.disabled || busy ? "disabled" : ""
        }>Ping Gemini</button>
          </div>
        `;
      }

      const lastPingText = acc.lastPingAt
        ? `Last ping: ${formatRelativeIso(acc.lastPingAt)} (${formatDateTimeInTz(
            acc.lastPingAt,
            state.timeZone,
            true
          )})`
        : "Last ping: never";
      const observedText = acc.quota.observedAt
        ? `Hub seen: ${formatRelativeIso(acc.quota.observedAt)}`
        : "";

      return `
        <div class="account-card ${acc.disabled ? "disabled" : ""}">
          <div class="account-id">
            <div class="account-title-row">
              ${providerBadge}
              <span class="account-email">${escapeHtml(acc.email)}</span>
              ${enabledBadge}
              ${statusBadge}
              ${
                state.settings.routingEnabled && state.routing && state.routing.preferredId === acc.id
                  ? `<span class="badge badge-info" title="${escapeHtml(state.routing.reason)}">Gets new chats first</span>`
                  : ""
              }
            </div>
            <div class="account-meta">
              <span>${escapeHtml(lastPingText)}</span>
              ${observedText ? `<span>${escapeHtml(observedText)}</span>` : ""}
            </div>
          </div>
          <div class="quota-col">${quotaHtml}</div>
          <div class="account-actions">${actionsHtml}</div>
        </div>
      `;
    })
    .join("");

  // Bind account action handlers
  wrap.querySelectorAll("[data-ping-one]").forEach((btn) => {
    btn.addEventListener("click", () => runPing({ accountId: btn.dataset.pingOne, dryRun: false }));
  });
  wrap.querySelectorAll("[data-dry-one]").forEach((btn) => {
    btn.addEventListener("click", () => runPing({ accountId: btn.dataset.dryOne, dryRun: true }));
  });
  wrap.querySelectorAll("[data-edit-custom]").forEach((btn) => {
    btn.addEventListener("click", () => openCustomModal(btn.dataset.editCustom));
  });
  wrap.querySelectorAll("[data-sched-select]").forEach((sel) => {
    sel.addEventListener("change", async () => {
      const accId = sel.dataset.schedSelect;
      const mode = sel.value;
      if (mode === "custom") {
        openCustomModal(accId);
        return;
      }
      if (!draftSettings) return;
      if (mode === "shared") {
        delete draftSettings.accountOverrides[accId];
      } else {
        draftSettings.accountOverrides[accId] = { mode: "excluded" };
      }
      await saveSettings(false);
    });
  });
}

function renderLogs(state) {
  const filter = $("logFilter").value;
  const rows = state.events.filter((ev) => {
    if (filter === "all") return true;
    if (filter === "errors") return ev.level === "warn" || ev.level === "error";
    return ev.action === filter;
  });

  if (!rows.length) {
    $("logBody").innerHTML = `<tr><td colspan="4" class="empty-cell">No matching events.</td></tr>`;
    return;
  }

  $("logBody").innerHTML = rows
    .map(
      (ev) => `
      <tr>
        <td class="log-time">${escapeHtml(formatLogTime(ev.time, state.timeZone))}</td>
        <td class="log-account">${escapeHtml(ev.account)}</td>
        <td><span class="badge badge-muted">${escapeHtml(ev.action)}</span></td>
        <td class="lvl-${escapeHtml(ev.level)}">${escapeHtml(ev.result)}</td>
      </tr>
    `
    )
    .join("");
}

function renderAll(state) {
  appState = state;
  if (!dirty) {
    draftSettings = structuredClone(state.settings);
  }

  $("headerMeta").textContent = `${state.hubUrl} · ${state.timeZone} (${state.localTime})`;
  $("legendNow").textContent = state.localTime;
  $("geminiModelLabel").textContent = state.geminiModel;

  $("statScheduler").innerHTML = state.settings.schedulerEnabled
    ? `<span class="lvl-success">Active</span> (${state.settings.sharedSchedule.mode})`
    : `<span class="muted">Paused</span>`;

  $("statNextRun").textContent = state.nextRun
    ? `${DAY_NAMES[state.nextRun.weekday]} ${state.nextRun.hhmm} (in ${formatDurationMinutes(
        state.nextRun.inMinutes
      )})`
    : "None scheduled";

  const claudeAccounts = state.accounts.filter((a) => a.provider === "claude" && !a.disabled);
  const runningCount = claudeAccounts.filter((a) => a.quota.kind === "claude" && a.quota.windowRunning).length;
  $("statWindows").textContent = `${runningCount} / ${claudeAccounts.length} running`;
  $("statTz").textContent = state.timeZone;

  const routing = state.routing;
  const routingEl = $("statRouting");
  if (!routing || !state.settings.routingEnabled) {
    routingEl.innerHTML = `<span class="muted">Off (even split)</span>`;
    routingEl.title = "";
  } else if (routing.error) {
    routingEl.innerHTML = `<span class="lvl-error">Error</span>`;
    routingEl.title = routing.error;
  } else if (routing.preferredEmail) {
    routingEl.innerHTML = `<span class="lvl-success">${escapeHtml(routing.preferredEmail)}</span> first`;
    routingEl.title = routing.reason;
  } else {
    routingEl.innerHTML = `<span class="muted">Even split</span>`;
    routingEl.title = routing.reason;
  }

  $("accountsSubtitle").textContent = state.lastRefreshAt
    ? `Updated ${formatRelativeIso(state.lastRefreshAt)} (${formatDateTimeInTz(
        state.lastRefreshAt,
        state.timeZone,
        false
      )}) · refreshes every 60s`
    : "Waiting for first hub refresh…";

  // Gotify badge
  $("gotifyBadgeWrap").innerHTML = state.gotifyConfigured
    ? `<span class="badge badge-running">Gotify on</span> <button type="button" id="btnTestGotify" class="btn btn-ghost btn-sm">Test alert</button>`
    : `<span class="badge badge-muted">Gotify off</span>`;
  const testBtn = $("btnTestGotify");
  if (testBtn) {
    testBtn.addEventListener("click", async () => {
      testBtn.disabled = true;
      try {
        const res = await fetch("/api/gotify/test", { method: "POST" });
        const data = await res.json();
        showBanner(data.ok ? "Gotify test alert sent." : `Gotify test failed: ${data.error}`, data.ok ? "success" : "error");
        if (data.state) renderAll(data.state);
      } finally {
        testBtn.disabled = false;
      }
    });
  }

  if (state.hubError) {
    $("hubErrorBanner").classList.remove("hidden");
    $("hubErrorText").textContent = `Hub error: ${state.hubError}`;
  } else {
    $("hubErrorBanner").classList.add("hidden");
  }

  renderAccounts(state);
  renderSharedScheduleEditor();
  renderLogs(state);
}

async function fetchState(forceRefresh = false) {
  const url = forceRefresh ? "/api/refresh" : "/api/state";
  const res = await fetch(url, { method: forceRefresh ? "POST" : "GET" });
  const data = await res.json();
  renderAll(data);
}

async function saveSettings(showToast = true) {
  if (!draftSettings) return;
  $("btnSaveSettings").disabled = true;
  try {
    const res = await fetch("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(draftSettings),
    });
    const data = await res.json();
    if (!data.ok) {
      showBanner(`Failed to save settings: ${data.error}`, "error");
      return;
    }
    setDirty(false);
    renderAll(data.state);
    if (showToast) showBanner("Settings saved.", "success");
  } catch (err) {
    showBanner(`Error saving settings: ${err.message}`, "error");
  } finally {
    $("btnSaveSettings").disabled = false;
  }
}

async function runPing({ dryRun = false, accountId = undefined } = {}) {
  if (busy) return;
  busy = true;
  $("btnPingAll").disabled = true;
  $("btnDryRun").disabled = true;
  showBanner(dryRun ? "Running dry run…" : "Pinging hub (rotate & recheck)…", "info");

  try {
    const res = await fetch("/api/ping", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun, accountId }),
    });
    const data = await res.json();
    if (!res.ok) {
      showBanner(`Ping error: ${data.error || res.statusText}`, "error");
    } else {
      const r = data.result;
      const prefix = r.dryRun ? "Dry run: " : "";
      const kind = !r.ok ? "error" : r.dryRun ? "info" : "success";
      showBanner(prefix + r.summary, kind);
      if (data.state) renderAll(data.state);
    }
  } catch (err) {
    showBanner(`Request failed: ${err.message}`, "error");
  } finally {
    busy = false;
    $("btnPingAll").disabled = false;
    $("btnDryRun").disabled = false;
    if (appState) renderAccounts(appState);
  }
}

// Custom Schedule Modal
function openCustomModal(accountId) {
  const acc = appState?.accounts.find((a) => a.id === accountId);
  if (!acc || !draftSettings) return;
  customEditingAccountId = accountId;
  const existing = draftSettings.accountOverrides[accountId];
  customDraftSchedule =
    existing?.mode === "custom" && existing.schedule
      ? structuredClone(existing.schedule)
      : structuredClone(draftSettings.sharedSchedule);

  $("customModalTitle").textContent = `Custom Schedule — ${acc.email}`;
  $("customModalSubtitle").textContent = acc.id;
  $("customModal").classList.remove("hidden");
  renderCustomModalEditor();
}

function closeCustomModal() {
  customEditingAccountId = null;
  customDraftSchedule = null;
  $("customModal").classList.add("hidden");
  if (appState) renderAccounts(appState);
}

async function updateCustomPreview() {
  if (!customDraftSchedule || !appState) return;
  try {
    const computed = await previewSchedule(customDraftSchedule);
    renderTimeline($("customTimeline"), computed, appState.localMinuteOfDay);
    if (computed.workHours) {
      $("customAutoSummary").textContent = `Pings: ${computed.pings.map((p) => p.time).join(", ")} (${
        computed.workHours.plannedWindows
      } windows vs ${computed.workHours.baselineWindows} baseline)`;
      $("customTimelineCaption").textContent = `${computed.pings.length} pings/day`;
    } else {
      $("customTimelineCaption").textContent = `${computed.pings.length} manual ping(s)`;
    }
  } catch (err) {
    $("customTimelineCaption").textContent = err.message;
  }
}

function renderCustomModalEditor() {
  if (!customDraftSchedule) return;
  const isAuto = customDraftSchedule.mode === "auto";
  $("customTabAuto").classList.toggle("active", isAuto);
  $("customTabManual").classList.toggle("active", !isAuto);
  $("customAutoControls").classList.toggle("hidden", !isAuto);
  $("customManualControls").classList.toggle("hidden", isAuto);

  if (isAuto) {
    $("customWorkStart").value = customDraftSchedule.workStart;
    $("customWorkEnd").value = customDraftSchedule.workEnd;
  } else {
    renderManualChips($("customManualTimeChips"), customDraftSchedule.times, (t) => {
      customDraftSchedule.times = customDraftSchedule.times.filter((x) => x !== t);
      renderCustomModalEditor();
    });
  }

  renderWeekdayPills($("customWeekdays"), customDraftSchedule.weekdays, (days) => {
    customDraftSchedule.weekdays = days;
    renderCustomModalEditor();
  });

  void updateCustomPreview();
}

// Event bindings
$("bannerClose").addEventListener("click", hideBanner);
$("btnRefresh").addEventListener("click", () => fetchState(true));
$("btnDryRun").addEventListener("click", () => runPing({ dryRun: true }));
$("btnPingAll").addEventListener("click", () => runPing({ dryRun: false }));
$("btnSaveSettings").addEventListener("click", () => saveSettings(true));
$("logFilter").addEventListener("change", () => appState && renderLogs(appState));
$("btnClearLog").addEventListener("click", async () => {
  const res = await fetch("/api/events", { method: "DELETE" });
  const data = await res.json();
  if (data.state) renderAll(data.state);
});

$("chkSchedulerEnabled").addEventListener("change", (e) => {
  draftSettings.schedulerEnabled = e.target.checked;
  setDirty(true);
});
$("chkRoutingEnabled").addEventListener("change", (e) => {
  draftSettings.routingEnabled = e.target.checked;
  setDirty(true);
});
$("chkAntigravityEnabled").addEventListener("change", (e) => {
  draftSettings.antigravityPingEnabled = e.target.checked;
  setDirty(true);
});
$("inputMaxTries").addEventListener("change", (e) => {
  const val = Math.max(1, Math.min(20, Number.parseInt(e.target.value, 10) || 6));
  draftSettings.maxTries = val;
  e.target.value = String(val);
  setDirty(true);
});

$("tabAuto").addEventListener("click", () => {
  if (draftSettings.sharedSchedule.mode === "auto") return;
  draftSettings.sharedSchedule = {
    mode: "auto",
    workStart: "10:00",
    workEnd: "22:00",
    weekdays: draftSettings.sharedSchedule.weekdays,
  };
  setDirty(true);
  renderSharedScheduleEditor();
});

$("tabManual").addEventListener("click", async () => {
  if (draftSettings.sharedSchedule.mode === "manual") return;
  let seedTimes = ["06:00", "11:00", "16:00", "21:00"];
  try {
    const computed = await previewSchedule(draftSettings.sharedSchedule);
    if (computed.pings.length) seedTimes = computed.pings.map((p) => p.time);
  } catch {}
  draftSettings.sharedSchedule = {
    mode: "manual",
    times: seedTimes,
    weekdays: draftSettings.sharedSchedule.weekdays,
  };
  setDirty(true);
  renderSharedScheduleEditor();
});

$("inputWorkStart").addEventListener("input", (e) => {
  if (draftSettings.sharedSchedule.mode !== "auto" || !e.target.value) return;
  draftSettings.sharedSchedule.workStart = e.target.value;
  setDirty(true);
  void updateSharedPreview();
});
$("inputWorkEnd").addEventListener("input", (e) => {
  if (draftSettings.sharedSchedule.mode !== "auto" || !e.target.value) return;
  draftSettings.sharedSchedule.workEnd = e.target.value;
  setDirty(true);
  void updateSharedPreview();
});

$("btnAddTime").addEventListener("click", () => {
  const val = $("inputAddTime").value;
  if (!val || draftSettings.sharedSchedule.mode !== "manual") return;
  if (!draftSettings.sharedSchedule.times.includes(val)) {
    draftSettings.sharedSchedule.times = [...draftSettings.sharedSchedule.times, val].sort();
    setDirty(true);
    renderSharedScheduleEditor();
  }
});

// Custom modal bindings
$("customModalBackdrop").addEventListener("click", closeCustomModal);
$("customModalClose").addEventListener("click", closeCustomModal);
$("customModalCancel").addEventListener("click", closeCustomModal);

$("customTabAuto").addEventListener("click", () => {
  if (!customDraftSchedule || customDraftSchedule.mode === "auto") return;
  customDraftSchedule = {
    mode: "auto",
    workStart: "10:00",
    workEnd: "22:00",
    weekdays: customDraftSchedule.weekdays,
  };
  renderCustomModalEditor();
});
$("customTabManual").addEventListener("click", async () => {
  if (!customDraftSchedule || customDraftSchedule.mode === "manual") return;
  let seedTimes = ["06:00", "11:00", "16:00", "21:00"];
  try {
    const computed = await previewSchedule(customDraftSchedule);
    if (computed.pings.length) seedTimes = computed.pings.map((p) => p.time);
  } catch {}
  customDraftSchedule = {
    mode: "manual",
    times: seedTimes,
    weekdays: customDraftSchedule.weekdays,
  };
  renderCustomModalEditor();
});
$("customWorkStart").addEventListener("input", (e) => {
  if (!customDraftSchedule || customDraftSchedule.mode !== "auto" || !e.target.value) return;
  customDraftSchedule.workStart = e.target.value;
  void updateCustomPreview();
});
$("customWorkEnd").addEventListener("input", (e) => {
  if (!customDraftSchedule || customDraftSchedule.mode !== "auto" || !e.target.value) return;
  customDraftSchedule.workEnd = e.target.value;
  void updateCustomPreview();
});
$("customBtnAddTime").addEventListener("click", () => {
  const val = $("customAddTime").value;
  if (!val || !customDraftSchedule || customDraftSchedule.mode !== "manual") return;
  if (!customDraftSchedule.times.includes(val)) {
    customDraftSchedule.times = [...customDraftSchedule.times, val].sort();
    renderCustomModalEditor();
  }
});
$("customModalSave").addEventListener("click", async () => {
  if (!customEditingAccountId || !customDraftSchedule || !draftSettings) return;
  draftSettings.accountOverrides[customEditingAccountId] = {
    mode: "custom",
    schedule: structuredClone(customDraftSchedule),
  };
  closeCustomModal();
  await saveSettings(true);
});

// Boot & auto-refresh every 60 seconds
void fetchState(false);
setInterval(() => {
  if (!busy) void fetchState(false);
}, 60_000);
