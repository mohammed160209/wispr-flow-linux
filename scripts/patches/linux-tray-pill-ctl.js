/*WISPR_LINUX_TRAY_PILL_CTL*/
// Injected at the top of .webpack/main/index.js by linux-tray-pill-ctl.sh.
//
// 1. Cleans up the Linux system tray menu by removing "Help center",
//    "Talk to support", and "Share feedback" (and collapsing redundant separators).
// 2. Adds a global "Show / Hide Wispr Flow Status Pill" toggle plus a
//    "Status Pill Timer & Schedule" submenu (quick presets + custom timer &
//    daily quiet-hours dialog) persisted to
//    ~/.config/Wispr Flow/status-pill-visibility.json.
// 3. Globally enforces hidden state across ALL Wispr Flow features (including
//    Notetaker, dictation, reminders, tooltips, and surface recovery) by
//    suppressing show/showInactive/setOpacity on Flow Status Indicator windows
//    and clearing X11 ShapeInput while hidden — restoring cleanly when shown
//    or when the configured timer/schedule ends.
;(function () {
	if (process.platform !== "linux") return;
	try {
		const electron = require("electron");
		const { app, BrowserWindow, Menu, Tray, powerMonitor } = electron;
		const fs = require("fs");
		const path = require("path");
		const os = require("os");
		if (!app || !BrowserWindow || !Menu) return;

		const CONFIG_DIR = path.join(
			process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
			"Wispr Flow"
		);
		const CONFIG_FILE = path.join(CONFIG_DIR, "status-pill-visibility.json");
		const HIDDEN_LABELS = new Set([
			"help center",
			"talk to support",
			"share feedback",
		]);
		const STATUS_TITLES = new Set(["Status", "Flow Status Indicator"]);
		const OUR_FLAG = "__wisprLinuxPillCtlItem";

		const defaultState = () => ({
			mode: "visible", // "visible" | "hidden" | "timer"
			hideUntil: 0,
			schedule: {
				enabled: false,
				start: "14:00",
				end: "16:00",
			},
			scheduleBypassUntil: 0,
		});

		const parseHHMM = (str) => {
			if (typeof str !== "string") return null;
			const m = str.trim().match(/^(\d{1,2}):(\d{2})$/);
			if (!m) return null;
			const h = Number(m[1]);
			const min = Number(m[2]);
			if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59)
				return null;
			return h * 60 + min;
		};

		const fmtHHMM = (str, fallback) => {
			const mins = parseHHMM(str);
			if (mins === null) return fallback;
			const h = String(Math.floor(mins / 60)).padStart(2, "0");
			const m = String(mins % 60).padStart(2, "0");
			return `${h}:${m}`;
		};

		const fmtClock = (ts) => {
			try {
				const d = new Date(ts);
				const now = new Date();
				const sameDay =
					d.getFullYear() === now.getFullYear() &&
					d.getMonth() === now.getMonth() &&
					d.getDate() === now.getDate();
				const timeStr = d.toLocaleTimeString([], {
					hour: "numeric",
					minute: "2-digit",
				});
				return sameDay ? timeStr : `Tomorrow ${timeStr}`;
			} catch {
				return "";
			}
		};

		const loadState = () => {
			const base = defaultState();
			try {
				const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
				if (raw && typeof raw === "object") {
					if (["visible", "hidden", "timer"].includes(raw.mode))
						base.mode = raw.mode;
					if (Number.isFinite(raw.hideUntil) && raw.hideUntil > 0)
						base.hideUntil = raw.hideUntil;
					if (raw.schedule && typeof raw.schedule === "object") {
						base.schedule.enabled = Boolean(raw.schedule.enabled);
						base.schedule.start = fmtHHMM(raw.schedule.start, "14:00");
						base.schedule.end = fmtHHMM(raw.schedule.end, "16:00");
					}
					if (Number.isFinite(raw.scheduleBypassUntil) && raw.scheduleBypassUntil > 0)
						base.scheduleBypassUntil = raw.scheduleBypassUntil;
				}
			} catch {}
			return base;
		};

		let state = loadState();
		let tickTimer = null;
		let lastHidden = null;
		let lastTray = null;
		let lastRawTemplate = null;
		let dialogWin = null;
		const statusWindows = new Map(); // webContents.id -> record

		const saveState = () => {
			try {
				fs.mkdirSync(CONFIG_DIR, { recursive: true });
				const tmp = `${CONFIG_FILE}.tmp-${process.pid}`;
				fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
				fs.renameSync(tmp, CONFIG_FILE);
			} catch {}
		};

		// Compute whether `now` falls inside the daily quiet-hours schedule,
		// and if so return the exact timestamp when the current quiet window ends.
		const activeScheduleWindowEnd = (sched, nowMs) => {
			if (!sched || !sched.enabled) return 0;
			const startMin = parseHHMM(sched.start);
			const endMin = parseHHMM(sched.end);
			if (startMin === null || endMin === null || startMin === endMin) return 0;

			const d = new Date(nowMs);
			const curMin = d.getHours() * 60 + d.getMinutes();
			const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();

			if (startMin < endMin) {
				// Same-day window (e.g. 14:00 -> 16:00)
				if (curMin >= startMin && curMin < endMin) {
					return dayStart + endMin * 60000;
				}
				return 0;
			}
			// Overnight window (e.g. 22:00 -> 08:00)
			if (curMin >= startMin) {
				return dayStart + (24 * 60 + endMin) * 60000;
			}
			if (curMin < endMin) {
				return dayStart + endMin * 60000;
			}
			return 0;
		};

		const evaluateState = (nowMs = Date.now()) => {
			let mutated = false;
			if (state.mode === "timer" && (!state.hideUntil || nowMs >= state.hideUntil)) {
				state.mode = "visible";
				state.hideUntil = 0;
				mutated = true;
			}
			if (state.scheduleBypassUntil && nowMs >= state.scheduleBypassUntil) {
				state.scheduleBypassUntil = 0;
				mutated = true;
			}
			if (mutated) saveState();

			if (state.mode === "hidden") {
				return { hidden: true, reason: "manual", until: 0 };
			}
			if (state.mode === "timer" && nowMs < state.hideUntil) {
				return { hidden: true, reason: "timer", until: state.hideUntil };
			}
			const schedEnd = activeScheduleWindowEnd(state.schedule, nowMs);
			if (schedEnd > 0 && nowMs >= (state.scheduleBypassUntil || 0)) {
				return { hidden: true, reason: "schedule", until: schedEnd };
			}
			return { hidden: false, reason: "visible", until: 0 };
		};

		const isPillHiddenNow = () => evaluateState().hidden;
		globalThis.__wisprIsStatusPillHidden = isPillHiddenNow;

		const describeStatus = (ev = evaluateState()) => {
			if (!ev.hidden) {
				if (state.schedule.enabled) {
					return `Visible (Daily quiet ${state.schedule.start}–${state.schedule.end})`;
				}
				return "Visible";
			}
			if (ev.reason === "timer") {
				return `Hidden until ${fmtClock(ev.until)}`;
			}
			if (ev.reason === "schedule") {
				return `Hidden (Daily ${state.schedule.start}–${state.schedule.end})`;
			}
			return "Hidden indefinitely";
		};

		const applyVisibilityToWindow = (rec, hidden) => {
			const win = rec.win;
			if (!win || win.isDestroyed()) return;
			if (hidden) {
				try { rec.origSetOpacity(0); } catch {}
				try { rec.origHide(); } catch {}
			} else {
				try { rec.origSetOpacity(1); } catch {}
				try { rec.origShowInactive(); } catch {}
				try { win.setAlwaysOnTop(true, "screen-saver"); } catch {}
				try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
				try {
					if (!win.webContents.isDestroyed()) {
						win.webContents
							.executeJavaScript(
								"document.dispatchEvent(new Event('status-window-shape-remeasure',{bubbles:true}))"
							)
							.catch(() => {});
					}
				} catch {}
			}
		};

		const refreshTrayMenu = () => {
			if (!lastTray || !lastRawTemplate) return;
			try {
				if (typeof lastTray.isDestroyed === "function" && lastTray.isDestroyed()) return;
				const stripped = lastRawTemplate.filter(
					(it) => !it || it.label !== "Notetaker Audio Input"
				);
				const rebuilt = Menu.buildFromTemplate(stripped);
				origSetContextMenu.call(lastTray, rebuilt);
			} catch {}
		};
		globalThis.__wisprRefreshTrayMenu = refreshTrayMenu;

		const pushDialogStatus = () => {
			if (!dialogWin || dialogWin.isDestroyed()) return;
			try {
				const payload = JSON.stringify({
					state,
					evalInfo: evaluateState(),
					statusText: describeStatus(),
				});
				dialogWin.webContents
					.executeJavaScript(`window.__updatePillState && window.__updatePillState(${payload})`)
					.catch(() => {});
			} catch {}
		};

		const scheduleNextTick = () => {
			if (tickTimer) {
				clearTimeout(tickTimer);
				tickTimer = null;
			}
			const now = Date.now();
			let nextMs = 30000;
			if (state.mode === "timer" && state.hideUntil > now) {
				nextMs = Math.min(nextMs, Math.max(250, state.hideUntil - now + 150));
			}
			if (state.schedule.enabled) {
				// Align to the next minute boundary (capped at 30s) so quiet hours trigger promptly
				const msToNextMin = 60000 - (now % 60000) + 200;
				nextMs = Math.min(nextMs, msToNextMin);
			}
			tickTimer = setTimeout(() => {
				tickTimer = null;
				reconcileVisibility(false);
			}, nextMs);
		};

		const reconcileVisibility = (forceRefreshMenu = false) => {
			const ev = evaluateState();
			const changed = lastHidden !== ev.hidden;
			lastHidden = ev.hidden;

			for (const rec of statusWindows.values()) {
				if (changed || ev.hidden) {
					applyVisibilityToWindow(rec, ev.hidden);
				}
			}
			try {
				globalThis.__wisprSyncStatusShape?.(true);
			} catch {}

			if (changed || forceRefreshMenu) {
				refreshTrayMenu();
				pushDialogStatus();
			}
			scheduleNextTick();
		};

		const showNow = () => {
			const now = Date.now();
			state.mode = "visible";
			state.hideUntil = 0;
			const schedEnd = activeScheduleWindowEnd(state.schedule, now);
			state.scheduleBypassUntil = schedEnd > 0 ? schedEnd : 0;
			saveState();
			reconcileVisibility(true);
		};

		const hideIndefinitely = () => {
			state.mode = "hidden";
			state.hideUntil = 0;
			state.scheduleBypassUntil = 0;
			saveState();
			reconcileVisibility(true);
		};

		const hideForMinutes = (mins) => {
			if (!Number.isFinite(mins) || mins <= 0) return;
			state.mode = "timer";
			state.hideUntil = Date.now() + Math.round(mins * 60000);
			state.scheduleBypassUntil = 0;
			saveState();
			reconcileVisibility(true);
		};

		const hideUntilClock = (hhmm) => {
			const targetMin = parseHHMM(hhmm);
			if (targetMin === null) return;
			const now = new Date();
			const target = new Date(
				now.getFullYear(),
				now.getMonth(),
				now.getDate(),
				Math.floor(targetMin / 60),
				targetMin % 60,
				0,
				0
			);
			if (target.getTime() <= now.getTime() + 5000) {
				target.setDate(target.getDate() + 1);
			}
			state.mode = "timer";
			state.hideUntil = target.getTime();
			state.scheduleBypassUntil = 0;
			saveState();
			reconcileVisibility(true);
		};

		const hideUntilTomorrow9AM = () => {
			const now = new Date();
			const target = new Date(
				now.getFullYear(),
				now.getMonth(),
				now.getDate() + 1,
				9,
				0,
				0,
				0
			);
			state.mode = "timer";
			state.hideUntil = target.getTime();
			state.scheduleBypassUntil = 0;
			saveState();
			reconcileVisibility(true);
		};

		const setDailySchedule = (enabled, start, end) => {
			state.schedule = {
				enabled: Boolean(enabled),
				start: fmtHHMM(start, state.schedule.start || "14:00"),
				end: fmtHHMM(end, state.schedule.end || "16:00"),
			};
			state.scheduleBypassUntil = 0;
			saveState();
			reconcileVisibility(true);
		};

		const attachStatusWindow = (win) => {
			if (!win || win.isDestroyed()) return;
			const wcId = win.webContents.id;
			if (statusWindows.has(wcId)) return;
			const title = win.getTitle() || "";
			if (!STATUS_TITLES.has(title)) return;

			const origShow = win.show.bind(win);
			const origShowInactive = win.showInactive.bind(win);
			const origHide = win.hide.bind(win);
			const origSetOpacity = win.setOpacity.bind(win);

			const rec = {
				win,
				origShow,
				origShowInactive,
				origHide,
				origSetOpacity,
			};
			statusWindows.set(wcId, rec);

			// Intercept EVERY show/opacity path (Notetaker, dictation, reminders,
			// surface recovery, dock reveal) so the pill can NEVER pop up while hidden.
			win.show = function () {
				if (isPillHiddenNow()) return;
				return origShow();
			};
			win.showInactive = function () {
				if (isPillHiddenNow()) return;
				return origShowInactive();
			};
			win.setOpacity = function (val) {
				if (isPillHiddenNow()) return origSetOpacity(0);
				return origSetOpacity(val);
			};

			win.on("show", () => {
				if (isPillHiddenNow()) {
					try { origSetOpacity(0); } catch {}
					try { origHide(); } catch {}
					try { globalThis.__wisprSyncStatusShape?.(true); } catch {}
				}
			});
			win.webContents.on("did-finish-load", () => {
				if (isPillHiddenNow()) {
					applyVisibilityToWindow(rec, true);
				}
			});
			win.on("closed", () => {
				statusWindows.delete(wcId);
			});

			if (isPillHiddenNow()) {
				applyVisibilityToWindow(rec, true);
			}
		};

		app.on("browser-window-created", (_ev, win) => {
			attachStatusWindow(win);
			// In case title is set right after creation:
			try {
				win.once("page-title-updated", () => attachStatusWindow(win));
			} catch {}
		});
		for (const win of BrowserWindow.getAllWindows()) attachStatusWindow(win);

		try {
			powerMonitor?.on("resume", () => reconcileVisibility(true));
		} catch {}

		// Build the custom Timer & Schedule configuration dialog HTML.
		const buildDialogHtml = () => {
			const initPayload = JSON.stringify({
				state,
				evalInfo: evaluateState(),
				statusText: describeStatus(),
			}).replace(/</g, "\\u003c");
			return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Status Pill Settings</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f6f8;
    --card: #ffffff;
    --fg: #18181b;
    --muted: #64748b;
    --border: rgba(0, 0, 0, 0.11);
    --accent: #6d28d9;
    --accent-hover: #5b21b6;
    --ok-bg: rgba(16, 185, 129, 0.14);
    --ok-fg: #047857;
    --warn-bg: rgba(245, 158, 11, 0.16);
    --warn-fg: #b45309;
    --btn-bg: rgba(0, 0, 0, 0.06);
    --btn-hover: rgba(0, 0, 0, 0.11);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #16141d;
      --card: #211e2b;
      --fg: #f4f4f6;
      --muted: #a1a1aa;
      --border: rgba(255, 255, 255, 0.12);
      --accent: #8b5cf6;
      --accent-hover: #7c3aed;
      --ok-bg: rgba(16, 185, 129, 0.18);
      --ok-fg: #6ee7b7;
      --warn-bg: rgba(245, 158, 11, 0.2);
      --warn-fg: #fcd34d;
      --btn-bg: rgba(255, 255, 255, 0.08);
      --btn-hover: rgba(255, 255, 255, 0.14);
    }
  }
  * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  body {
    margin: 0; padding: 16px; background: var(--bg); color: var(--fg);
    font-size: 13px; line-height: 1.45; user-select: none;
  }
  h1 { font-size: 16px; margin: 0 0 10px 0; font-weight: 650; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin: 0 0 8px 0; }
  .card {
    background: var(--card); border: 1px solid var(--border);
    border-radius: 12px; padding: 12px 14px; margin-bottom: 12px;
  }
  .status-pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 4px 10px; border-radius: 999px; font-weight: 600; font-size: 12px;
    margin-bottom: 10px;
  }
  .status-pill.visible { background: var(--ok-bg); color: var(--ok-fg); }
  .status-pill.hidden { background: var(--warn-bg); color: var(--warn-fg); }
  .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .row + .row { margin-top: 8px; }
  label { color: var(--muted); font-size: 12px; }
  input[type="number"], input[type="time"] {
    background: var(--bg); color: var(--fg); border: 1px solid var(--border);
    border-radius: 8px; padding: 5px 8px; font-size: 13px;
  }
  input[type="number"] { width: 64px; }
  button {
    border: 0; border-radius: 8px; padding: 6px 12px; font-size: 12.5px;
    font-weight: 600; cursor: pointer; background: var(--btn-bg); color: var(--fg);
  }
  button:hover { background: var(--btn-hover); }
  button.primary { background: var(--accent); color: #fff; }
  button.primary:hover { background: var(--accent-hover); }
  .check { display: flex; align-items: center; gap: 8px; color: var(--fg); font-size: 13px; cursor: pointer; }
  .note { color: var(--muted); font-size: 11.5px; margin-top: 6px; }
</style>
</head>
<body>
  <h1>Wispr Flow Status Pill</h1>

  <div class="card">
    <div id="statusBadge" class="status-pill visible">Status: Visible</div>
    <div class="row">
      <button class="primary" onclick="send({action:'show'})">Show Pill Now</button>
      <button onclick="send({action:'hide'})">Hide Indefinitely</button>
    </div>
    <div class="note">Applies everywhere, including during Notetaker meetings and dictation.</div>
  </div>

  <div class="card">
    <h2>One-Time Hide Timer</h2>
    <div class="row">
      <label>For</label>
      <input id="durH" type="number" min="0" max="24" value="0" />
      <label>hr</label>
      <input id="durM" type="number" min="0" max="59" value="30" />
      <label>min</label>
      <button class="primary" onclick="applyDuration()">Start Timer</button>
    </div>
    <div class="row">
      <label>Or hide until</label>
      <input id="untilTime" type="time" value="18:00" />
      <button class="primary" onclick="applyUntil()">Hide Until Time</button>
    </div>
  </div>

  <div class="card">
    <h2>Daily Quiet Hours</h2>
    <label class="check">
      <input id="schedEnabled" type="checkbox" />
      <span>Automatically hide pill every day</span>
    </label>
    <div class="row" style="margin-top:8px;">
      <label>From</label>
      <input id="schedStart" type="time" value="14:00" />
      <label>to</label>
      <input id="schedEnd" type="time" value="16:00" />
      <button class="primary" onclick="saveSchedule()">Save Schedule</button>
    </div>
    <div class="note">Supports overnight ranges (e.g. 22:00 to 08:00). Pill reappears automatically at the end time.</div>
  </div>

<script>
  function send(payload) {
    window.location.href = "wispr-pill-ctl://cmd?data=" + encodeURIComponent(JSON.stringify(payload));
  }
  function applyDuration() {
    const h = Math.max(0, Math.min(24, Number(document.getElementById("durH").value) || 0));
    const m = Math.max(0, Math.min(59, Number(document.getElementById("durM").value) || 0));
    const total = h * 60 + m;
    if (total > 0) send({ action: "duration", minutes: total });
  }
  function applyUntil() {
    const t = document.getElementById("untilTime").value;
    if (t) send({ action: "until", time: t });
  }
  function saveSchedule() {
    send({
      action: "schedule",
      enabled: document.getElementById("schedEnabled").checked,
      start: document.getElementById("schedStart").value,
      end: document.getElementById("schedEnd").value
    });
  }
  window.__updatePillState = function(info) {
    const badge = document.getElementById("statusBadge");
    badge.textContent = "Status: " + info.statusText;
    badge.className = "status-pill " + (info.evalInfo.hidden ? "hidden" : "visible");
    document.getElementById("schedEnabled").checked = Boolean(info.state.schedule.enabled);
    document.getElementById("schedStart").value = info.state.schedule.start || "14:00";
    document.getElementById("schedEnd").value = info.state.schedule.end || "16:00";
  };
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") send({ action: "close" });
  });
  window.__updatePillState(${initPayload});
</script>
</body>
</html>`;
		};

		const openTimerDialog = () => {
			if (dialogWin && !dialogWin.isDestroyed()) {
				try {
					if (dialogWin.isMinimized()) dialogWin.restore();
					dialogWin.show();
					dialogWin.focus();
					pushDialogStatus();
				} catch {}
				return;
			}
			dialogWin = new BrowserWindow({
				width: 450,
				height: 490,
				resizable: false,
				minimizable: false,
				maximizable: false,
				autoHideMenuBar: true,
				title: "Status Pill Settings",
				show: false,
				webPreferences: {
					nodeIntegration: false,
					contextIsolation: true,
					sandbox: true,
				},
			});
			dialogWin.setMenuBarVisibility(false);
			dialogWin.webContents.on("will-navigate", (ev, url) => {
				if (!url.startsWith("wispr-pill-ctl://")) return;
				ev.preventDefault();
				try {
					const parsed = new URL(url);
					const data = JSON.parse(parsed.searchParams.get("data") || "{}");
					if (data.action === "show") showNow();
					else if (data.action === "hide") hideIndefinitely();
					else if (data.action === "duration") hideForMinutes(Number(data.minutes));
					else if (data.action === "until") hideUntilClock(String(data.time || ""));
					else if (data.action === "schedule")
						setDailySchedule(Boolean(data.enabled), data.start, data.end);
					else if (data.action === "close") dialogWin?.close();
				} catch {}
			});
			dialogWin.once("ready-to-show", () => {
				if (dialogWin && !dialogWin.isDestroyed()) {
					dialogWin.center();
					dialogWin.show();
					dialogWin.focus();
				}
			});
			dialogWin.on("closed", () => {
				dialogWin = null;
			});
			dialogWin.loadURL(
				"data:text/html;charset=utf-8," + encodeURIComponent(buildDialogHtml())
			);
		};

		// Wrap Tray.prototype.setContextMenu to capture the live Tray instance so
		// we can refresh the menu immediately on toggle/timer/schedule transitions.
		const origSetContextMenu =
			Tray && Tray.prototype && typeof Tray.prototype.setContextMenu === "function"
				? Tray.prototype.setContextMenu
				: null;
		if (origSetContextMenu) {
			Tray.prototype.setContextMenu = function (menu) {
				lastTray = this;
				return origSetContextMenu.call(this, menu);
			};
		}

		// Clean redundant separators (leading, trailing, or back-to-back).
		const cleanSeparators = (items) => {
			const out = [];
			for (const item of items) {
				if (!item) continue;
				const isSep = item.type === "separator";
				if (isSep && (out.length === 0 || out[out.length - 1].type === "separator"))
					continue;
				out.push(item);
			}
			while (out.length > 0 && out[out.length - 1].type === "separator") out.pop();
			return out;
		};

		const buildPillMenuItems = () => {
			const ev = evaluateState();
			const toggleLabel = ev.hidden
				? ev.reason === "timer"
					? `Show Wispr Flow Status Pill (Hidden until ${fmtClock(ev.until)})`
					: ev.reason === "schedule"
					? `Show Wispr Flow Status Pill (Quiet ${state.schedule.start}–${state.schedule.end})`
					: "Show Wispr Flow Status Pill (Hidden)"
				: "Hide Wispr Flow Status Pill";

			const timerSubmenu = [
				{ label: `Status: ${describeStatus(ev)}`, enabled: false },
				{ type: "separator" },
				{
					label: "Show Status Pill",
					type: "radio",
					checked: !ev.hidden,
					click: () => showNow(),
				},
				{
					label: "Hide Indefinitely",
					type: "radio",
					checked: ev.hidden && ev.reason === "manual",
					click: () => hideIndefinitely(),
				},
				{ type: "separator" },
				{ label: "Hide for 15 minutes", click: () => hideForMinutes(15) },
				{ label: "Hide for 30 minutes", click: () => hideForMinutes(30) },
				{ label: "Hide for 1 hour", click: () => hideForMinutes(60) },
				{ label: "Hide for 2 hours", click: () => hideForMinutes(120) },
				{ label: "Hide for 4 hours", click: () => hideForMinutes(240) },
				{
					label: "Hide until Tomorrow (9:00 AM)",
					click: () => hideUntilTomorrow9AM(),
				},
				{ type: "separator" },
				{
					label: "Custom Timer & Daily Schedule...",
					click: () => openTimerDialog(),
				},
			];

			if (state.schedule.enabled) {
				timerSubmenu.push({
					label: `Disable Daily Quiet Hours (${state.schedule.start}–${state.schedule.end})`,
					click: () => setDailySchedule(false, state.schedule.start, state.schedule.end),
				});
			}

			return [
				{
					[OUR_FLAG]: true,
					label: toggleLabel,
					click: () => (ev.hidden ? showNow() : hideIndefinitely()),
				},
				{
					[OUR_FLAG]: true,
					label: "Status Pill Timer & Schedule",
					submenu: timerSubmenu,
				},
				{ [OUR_FLAG]: true, type: "separator" },
			];
		};

		const origBuildFromTemplate = Menu.buildFromTemplate.bind(Menu);
		Menu.buildFromTemplate = function (template) {
			if (
				Array.isArray(template) &&
				template.some((item) => item && item.role === "quit")
			) {
				// Strip any previous injection of our items and remove Help/Support/Feedback.
				const cleanedBase = template.filter((item) => {
					if (!item) return false;
					if (item[OUR_FLAG]) return false;
					const lbl = typeof item.label === "string" ? item.label.trim().toLowerCase() : "";
					if (HIDDEN_LABELS.has(lbl)) return false;
					return true;
				});
				lastRawTemplate = cleanedBase;

				// Insert Status Pill toggle + Timer submenu right before Notetaker Audio Input or Quit.
				let insertIdx = cleanedBase.findIndex(
					(item) => item && item.label === "Notetaker Audio Input"
				);
				if (insertIdx < 0) {
					insertIdx = cleanedBase.findIndex((item) => item && item.role === "quit");
				}
				if (insertIdx < 0) insertIdx = cleanedBase.length;

				const combined = cleanSeparators([
					...cleanedBase.slice(0, insertIdx),
					{ [OUR_FLAG]: true, type: "separator" },
					...buildPillMenuItems(),
					...cleanedBase.slice(insertIdx),
				]);
				return origBuildFromTemplate(combined);
			}
			return origBuildFromTemplate(template);
		};

		// Start the timer/schedule loop once Electron is ready.
		if (app.isReady()) {
			reconcileVisibility(false);
		} else {
			app.once("ready", () => reconcileVisibility(false));
		}
	} catch {}
})();
