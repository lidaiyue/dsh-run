// dsh-run — Minimal multi-app Terminal runner in the conversation header (browser bundle).
window.__ModuleLoader__.load({
  id: "@lidaiyue/dsh-run",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    let React = require("react");
    if (React === null || typeof React !== "object") throw new Error("dsh-run: client: react is unavailable");
    if (React.useState === undefined && React.default !== undefined && typeof React.default === "object") React = React.default;
    const h = React.createElement;

    const API = "/plugins/dsh-run";
    const STYLE_ID = "dsh-run-styles";
    const SEL_PREFIX = "dsh.run.selected.";
    const CMD_PREFIX = "dsh.run.commands.";

    const I18N = {
      zh: {
        run: "运行",
        running: "运行中",
        runningCount: "{n} 个运行中",
        selectedCount: "已选 {n} 个",
        notRunning: "未运行",
        triggerTitle: "点击选择要运行的应用（支持多选，Ctrl+D 启动/重启）",
        start: "启动",
        startCount: "启动 ({n})",
        startTitle: "启动勾选的应用（每个单独开终端标签页/窗口）",
        restart: "重启",
        restartTitle: "重启勾选的应用",
        stop: "停止",
        stopSelectedTitle: "停止勾选的运行中应用",
        stopAllTitle: "停止全部运行中应用",
        dialogLabel: "应用运行配置",
        dialogTitle: "终端运行 · Ctrl+D 启动/重启",
        appList: "应用列表（已选 {sel}/{total}）",
        noApps: "未检测到应用，可手动输入命令",
        selectAll: "全选",
        unselectAll: "取消全选",
        redetect: "重新检测",
        stopThis: "停止此应用",
        startThis: "单独启动此应用",
        restartThis: "重启此应用",
        commandLabel: "启动命令",
        commandFor: "启动命令（{name}）",
        resetDefault: "恢复默认",
        commandPlaceholder: "例如 pnpm dev / mvn spring-boot:run",
        detectFailed: "检测失败：{msg}",
        remoteHostHint: "当前会话使用远程 SSH 主机，运行器仅支持本机目录",
        selectOneWarn: "请先勾选至少一个应用",
        stoppedMsg: "已停止 {n} 个应用",
        openedMsg: "已在终端打开 {n} 个标签页/窗口",
      },
      en: {
        run: "Run",
        running: "Running",
        runningCount: "{n} running",
        selectedCount: "{n} selected",
        notRunning: "Stopped",
        triggerTitle: "Select apps to run (multi-select, Ctrl+D to start/restart)",
        start: "Start",
        startCount: "Start ({n})",
        startTitle: "Start checked apps (each in a terminal tab/window)",
        restart: "Restart",
        restartTitle: "Restart checked apps",
        stop: "Stop",
        stopSelectedTitle: "Stop checked running apps",
        stopAllTitle: "Stop all running apps",
        dialogLabel: "App runner configuration",
        dialogTitle: "Terminal Run · Ctrl+D Start/Restart",
        appList: "Apps ({sel}/{total} selected)",
        noApps: "No apps detected; enter a command manually",
        selectAll: "Select all",
        unselectAll: "Clear",
        redetect: "Re-detect",
        stopThis: "Stop this app",
        startThis: "Start this app",
        restartThis: "Restart this app",
        commandLabel: "Command",
        commandFor: "Command ({name})",
        resetDefault: "Reset",
        commandPlaceholder: "e.g. pnpm dev / mvn spring-boot:run",
        detectFailed: "Detection failed: {msg}",
        remoteHostHint: "This session runs on a remote SSH host; App Runner only supports local directories",
        selectOneWarn: "Select at least one app first",
        stoppedMsg: "Stopped {n} app(s)",
        openedMsg: "Opened {n} terminal tab(s)/window(s)",
      },
    };

    function detectLang(ctx) {
      try {
        const loc = ctx && typeof ctx.get === "function" ? (ctx.get("locale") || ctx.locale) : undefined;
        const snap = loc && typeof loc.getSnapshot === "function" ? loc.getSnapshot() : undefined;
        const id = snap && (snap.id || snap.locale || snap.language);
        if (typeof id === "string" && id.toLowerCase().startsWith("en")) return "en";
        if (typeof id === "string" && id.toLowerCase().startsWith("zh")) return "zh";
      } catch {}
      try {
        if (typeof navigator !== "undefined" && String(navigator.language || "").toLowerCase().startsWith("zh")) return "zh";
        if (typeof navigator !== "undefined" && String(navigator.language || "").trim() !== "") return "en";
      } catch {}
      return "zh";
    }

    function translate(lang, key, vars) {
      let text = (I18N[lang] || I18N.zh)[key] || I18N.en[key] || key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) {
          text = text.split("{" + k + "}").join(String(v));
        }
      }
      return text;
    }

    const CSS = `
.drun-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  font-size: 12px;
  color: var(--text-primary, inherit);
}
.drun-pill {
  display: inline-flex;
  align-items: center;
  height: 26px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle, rgba(128,128,128,0.28));
  background: var(--bg-subtle, rgba(128,128,128,0.06));
  overflow: hidden;
  white-space: nowrap;
}
.drun-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 100%;
  padding: 0 8px 0 9px;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
  max-width: 176px;
}
.drun-trigger:hover {
  background: rgba(128,128,128,0.1);
}
.drun-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.drun-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #9ca3af;
  flex: 0 0 auto;
}
.drun-dot.on {
  background: #22c55e;
  box-shadow: 0 0 0 2px rgba(34,197,94,0.2);
}
.drun-sep {
  width: 1px;
  height: 14px;
  background: var(--border-subtle, rgba(128,128,128,0.25));
  flex: 0 0 auto;
}
.drun-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  opacity: 0.85;
}
.drun-icon-btn:hover:not(:disabled) {
  background: rgba(128,128,128,0.14);
  opacity: 1;
}
.drun-icon-btn:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}
.drun-icon-btn.play:not(:disabled) {
  color: #16a34a;
}
.drun-icon-btn.stop:not(:disabled) {
  color: #ef4444;
}
.drun-pop {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 60;
  width: 340px;
  max-width: calc(100vw - 24px);
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--border-subtle, rgba(128,128,128,0.28));
  background: var(--bg-elevated, var(--bg-primary, #1f1f23));
  box-shadow: 0 10px 28px rgba(0,0,0,0.28);
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-sizing: border-box;
}
.drun-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.drun-title {
  font-size: 12px;
  font-weight: 600;
}
.drun-status-text {
  font-size: 11px;
  opacity: 0.72;
}
.drun-cwd {
  font-size: 11px;
  opacity: 0.55;
  word-break: break-all;
}
.drun-label {
  font-size: 11px;
  opacity: 0.72;
}
.drun-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 220px;
  overflow-y: auto;
}
.drun-item {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid var(--border-subtle, rgba(128,128,128,0.22));
  background: transparent;
  cursor: pointer;
}
.drun-item:hover {
  background: rgba(128,128,128,0.08);
}
.drun-item.active {
  border-color: var(--accent, #3b82f6);
  background: rgba(59,130,246,0.08);
}
.drun-check {
  margin: 0;
  cursor: pointer;
  flex: 0 0 auto;
}
.drun-item-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
}
.drun-item-pid {
  font-size: 10px;
  opacity: 0.6;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  flex: 0 0 auto;
}
.drun-mini-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid var(--border-subtle, rgba(128,128,128,0.28));
  border-radius: 5px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  flex: 0 0 auto;
}
.drun-mini-btn:hover:not(:disabled) {
  background: rgba(128,128,128,0.14);
}
.drun-mini-btn.play:not(:disabled) {
  color: #16a34a;
}
.drun-mini-btn.stop:not(:disabled) {
  color: #ef4444;
}
.drun-input {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle, rgba(128,128,128,0.32));
  background: var(--bg-input, transparent);
  color: inherit;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  outline: none;
}
.drun-input:focus {
  border-color: var(--accent, #3b82f6);
}
.drun-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
}
.drun-btn {
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle, rgba(128,128,128,0.3));
  background: transparent;
  color: inherit;
  font-size: 11px;
  cursor: pointer;
}
.drun-btn:hover:not(:disabled) {
  background: rgba(128,128,128,0.12);
}
.drun-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.drun-actions {
  display: flex;
  gap: 6px;
}
.drun-actions .drun-btn {
  flex: 1;
  padding: 6px 8px;
  font-size: 12px;
  font-weight: 500;
}
.drun-btn.primary {
  background: #22c55e;
  border-color: #22c55e;
  color: #fff;
}
.drun-btn.primary:hover:not(:disabled) {
  background: #16a34a;
}
.drun-btn.danger {
  border-color: #ef4444;
  color: #ef4444;
}
.drun-btn.danger:hover:not(:disabled) {
  background: rgba(239,68,68,0.12);
}
.drun-msg {
  font-size: 11px;
  line-height: 1.45;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle, rgba(128,128,128,0.24));
  background: rgba(128,128,128,0.08);
}
.drun-msg.warn {
  border-color: rgba(245,158,11,0.5);
  color: #d97706;
}
.drun-msg.err {
  border-color: rgba(239,68,68,0.5);
  color: #ef4444;
}
`;

    function ensureStyle(ctx) {
      if (typeof document === "undefined") return;
      if (document.getElementById(STYLE_ID)) return;
      const el = document.createElement("style");
      el.id = STYLE_ID;
      el.textContent = CSS;
      document.head.appendChild(el);
      ctx.effect(() => () => { if (el.isConnected) el.remove(); }, "dsh-run: styles");
    }

    async function apiPost(route, payload, opts) {
      const res = await fetch(API + route, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: opts && opts.signal ? opts.signal : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.detail || data.error || `HTTP ${res.status}`);
        err.code = data.error || "";
        throw err;
      }
      return data;
    }

    function shortName(app, fallback) {
      if (!app) return fallback || "Run";
      const m = String(app.name || "").match(/\(([^)]+)\)\s*$/);
      if (m && m[1]) return m[1];
      return app.name || app.label || fallback || "Run";
    }

    function loadSavedIds(cwd) {
      try {
        const raw = window.localStorage.getItem(SEL_PREFIX + cwd);
        const parsed = raw ? JSON.parse(raw) : null;
        return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
      } catch {
        return [];
      }
    }

    function saveIds(cwd, ids) {
      try {
        window.localStorage.setItem(SEL_PREFIX + cwd, JSON.stringify(ids));
      } catch {}
    }

    function loadSavedCommands(cwd) {
      try {
        const raw = window.localStorage.getItem(CMD_PREFIX + cwd);
        const parsed = raw ? JSON.parse(raw) : null;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const out = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") out[k] = v;
        }
        return out;
      } catch {
        return {};
      }
    }

    function saveCommandOverride(cwd, appId, command, defaultCommand) {
      if (!cwd) return;
      try {
        const current = loadSavedCommands(cwd);
        const trimmedCmd = String(command ?? "");
        const trimmedDefault = String(defaultCommand ?? "");
        if (trimmedCmd.trim() === "" || (trimmedDefault !== "" && trimmedCmd.trim() === trimmedDefault.trim())) {
          delete current[appId];
        } else {
          current[appId] = trimmedCmd;
        }
        if (Object.keys(current).length === 0) {
          window.localStorage.removeItem(CMD_PREFIX + cwd);
        } else {
          window.localStorage.setItem(CMD_PREFIX + cwd, JSON.stringify(current));
        }
      } catch {}
    }

    function IconPlay() {
      return h("svg", { width: 11, height: 11, viewBox: "0 0 12 12", fill: "currentColor", "aria-hidden": "true" },
        h("path", { d: "M3 2.2v7.6c0 .4.44.64.78.42l5.8-3.8a.5.5 0 0 0 0-.84l-5.8-3.8A.5.5 0 0 0 3 2.2z" })
      );
    }

    function IconRestart() {
      return h("svg", { width: 11, height: 11, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
        h("path", { d: "M13.5 8a5.5 5.5 0 1 1-1.6-3.9" }),
        h("path", { d: "M13.5 2.5v3h-3" })
      );
    }

    function IconStop() {
      return h("svg", { width: 10, height: 10, viewBox: "0 0 12 12", fill: "currentColor", "aria-hidden": "true" },
        h("rect", { x: 2.2, y: 2.2, width: 7.6, height: 7.6, rx: 1.4 })
      );
    }

    function activeSessionInfo(ctx) {
      let sessionId = "";
      try {
        const ui = ctx.get("uiSession");
        const current = ui && ui.adapter ? ui.adapter.current : undefined;
        if (current && typeof current.getSnapshot === "function") {
          const snap = current.getSnapshot();
          if (snap && typeof snap.key === "string" && snap.key) sessionId = snap.key;
        }
      } catch {}
      if (!sessionId) {
        try {
          const sidebar = ctx.get("sidebarRight");
          const mounted = sidebar && sidebar.mounted;
          const id = mounted && typeof mounted.getSnapshot === "function" ? mounted.getSnapshot() : "";
          if (typeof id === "string" && id) sessionId = id;
        } catch {}
      }
      if (!sessionId) return { id: "", cwd: "", hostId: undefined };
      try {
        const sessions = ctx.get("sessions");
        const snap = sessions && sessions.list && typeof sessions.list.getSnapshot === "function"
          ? sessions.list.getSnapshot()
          : undefined;
        const entry = snap && snap.byId ? snap.byId[sessionId] : undefined;
        let hostId;
        try {
          const live = sessions && typeof sessions.get === "function" ? sessions.get(sessionId) : undefined;
          const face = live && live.projections && typeof live.projections.faceOf === "function"
            ? live.projections.faceOf("workingDirectoryHost")
            : undefined;
          const host = face && typeof face.getSnapshot === "function" ? face.getSnapshot() : undefined;
          if (host && typeof host === "object" && typeof host.id === "string" && host.id !== "") hostId = host.id;
        } catch {}
        return { id: sessionId, cwd: entry && typeof entry.cwd === "string" ? entry.cwd : "", hostId };
      } catch {
        return { id: sessionId, cwd: "", hostId: undefined };
      }
    }

    function resolveWorkspaceCwd(ctx) {
      return activeSessionInfo(ctx).cwd;
    }

    function apply(ctx) {
      const slots = ctx.get("slots");
      if (!slots) return;
      ensureStyle(ctx);

      function RunHeaderWidget() {
        const wrapRef = React.useRef(null);
        const [lang, setLang] = React.useState(() => detectLang(ctx));
        const t = React.useCallback((key, vars) => translate(lang, key, vars), [lang]);
        const [open, setOpen] = React.useState(false);
        const [cwd, setCwd] = React.useState(() => resolveWorkspaceCwd(ctx));
        const [apps, setApps] = React.useState([]);
        const [checkedIds, setCheckedIds] = React.useState([]);
        const [activeId, setActiveId] = React.useState("");
        const [commands, setCommands] = React.useState({});
        const [manualCmd, setManualCmd] = React.useState("");
        const [statuses, setStatuses] = React.useState({});
        const [platformSupported, setPlatformSupported] = React.useState(true);
        const [busy, setBusy] = React.useState(false);
        const [msg, setMsg] = React.useState(null);

        React.useEffect(() => {
          try {
            const loc = ctx && typeof ctx.get === "function" ? (ctx.get("locale") || ctx.locale) : undefined;
            if (loc && typeof loc.subscribe === "function") {
              return loc.subscribe(() => setLang(detectLang(ctx)));
            }
          } catch {}
          return undefined;
        }, []);

        const detectSeqRef = React.useRef(0);
        const detectAbortRef = React.useRef(null);
        const batchSeqRef = React.useRef(0);
        const cwdRef = React.useRef(cwd);
        cwdRef.current = cwd;
        const mountedRef = React.useRef(true);

        React.useEffect(() => {
          mountedRef.current = true;
          return () => {
            mountedRef.current = false;
            if (detectAbortRef.current) {
              try { detectAbortRef.current.abort(); } catch {}
              detectAbortRef.current = null;
            }
          };
        }, []);

        const detect = React.useCallback(async (targetCwd) => {
          const dir = targetCwd !== undefined ? targetCwd : resolveWorkspaceCwd(ctx);
          const seq = ++detectSeqRef.current;
          if (detectAbortRef.current) {
            try { detectAbortRef.current.abort(); } catch {}
            detectAbortRef.current = null;
          }
          setCwd(dir);
          if (!dir) {
            setApps([]);
            setCheckedIds([]);
            setActiveId("");
            setCommands({});
            setManualCmd("");
            setStatuses({});
            setBusy(false);
            setMsg(null);
            return;
          }
          const ctrl = typeof AbortController === "function" ? new AbortController() : null;
          detectAbortRef.current = ctrl;
          setBusy(true);
          setMsg(null);
          try {
            const data = await apiPost("/detect", { cwd: dir }, ctrl ? { signal: ctrl.signal } : undefined);
            if (!mountedRef.current || seq !== detectSeqRef.current) return;
            const list = Array.isArray(data.apps) ? data.apps : [];
            const savedCmds = loadSavedCommands(dir);
            setApps(list);
            setStatuses(data.statuses || {});
            setPlatformSupported(data.platformSupported !== false);
            const nextCmds = {};
            for (const app of list) {
              nextCmds[app.id] = typeof savedCmds[app.id] === "string" && savedCmds[app.id].trim() !== ""
                ? savedCmds[app.id]
                : app.command;
            }
            setCommands(nextCmds);
            setManualCmd(typeof savedCmds.__manual__ === "string" ? savedCmds.__manual__ : "");

            if (list.length > 0) {
              const saved = loadSavedIds(dir).filter((id) => list.some((a) => a.id === id));
              const initial = saved.length > 0 ? saved : [list[0].id];
              setCheckedIds(initial);
              setActiveId(initial[0]);
            } else {
              setCheckedIds([]);
              setActiveId("");
            }
          } catch (err) {
            if (!mountedRef.current || seq !== detectSeqRef.current) return;
            if (err && err.name === "AbortError") return;
            const errMsg = err && err.message ? String(err.message) : "";
            const isRemote = Boolean(activeSessionInfo(ctx).hostId);
            const text = (isRemote && (errMsg === "cwd-not-workspace" || errMsg === "cwd-required"))
              ? translate(detectLang(ctx), "remoteHostHint")
              : translate(detectLang(ctx), "detectFailed", { msg: errMsg });
            setMsg({ type: "err", text });
          } finally {
            if (detectAbortRef.current === ctrl) detectAbortRef.current = null;
            if (mountedRef.current && seq === detectSeqRef.current) setBusy(false);
          }
        }, []);

        React.useEffect(() => {
          detect(resolveWorkspaceCwd(ctx));
        }, [detect]);

        // Poll running statuses every 3s (paused when hidden, non-overlapping, guarded by seq + AbortController)
        React.useEffect(() => {
          if (!cwd || !platformSupported) return;
          let cancelled = false;
          let inFlight = false;
          let pollSeq = 0;
          let activeCtrl = null;
          const appIds = apps.map((a) => a.id);

          const poll = async () => {
            if (cancelled || inFlight) return;
            if (typeof document !== "undefined" && document.hidden) return;
            inFlight = true;
            const seq = ++pollSeq;
            const ctrl = typeof AbortController === "function" ? new AbortController() : null;
            activeCtrl = ctrl;
            try {
              const next = await apiPost("/status", { cwd, appIds }, ctrl ? { signal: ctrl.signal } : undefined);
              if (!cancelled && seq === pollSeq && next && next.statuses) {
                setStatuses(next.statuses);
              }
            } catch {}
            finally {
              if (activeCtrl === ctrl) activeCtrl = null;
              inFlight = false;
            }
          };

          const onVisibility = () => {
            if (typeof document !== "undefined" && !document.hidden) poll();
          };

          const timer = window.setInterval(poll, 3000);
          if (typeof document !== "undefined") {
            document.addEventListener("visibilitychange", onVisibility);
          }
          return () => {
            cancelled = true;
            window.clearInterval(timer);
            if (typeof document !== "undefined") {
              document.removeEventListener("visibilitychange", onVisibility);
            }
            if (activeCtrl) {
              try { activeCtrl.abort(); } catch {}
              activeCtrl = null;
            }
          };
        }, [cwd, apps, platformSupported]);

        // Track session / workspace changes (including clearing when nextCwd === "")
        React.useEffect(() => {
          const timer = window.setInterval(() => {
            const nextCwd = resolveWorkspaceCwd(ctx);
            if (nextCwd !== cwd) detect(nextCwd);
          }, 1500);
          return () => window.clearInterval(timer);
        }, [cwd, detect]);

        // Close popover on outside click or Escape
        React.useEffect(() => {
          if (!open) return;
          const onDocDown = (event) => {
            if (wrapRef.current && !wrapRef.current.contains(event.target)) setOpen(false);
          };
          const onKey = (event) => {
            if (event.key === "Escape") setOpen(false);
          };
          document.addEventListener("mousedown", onDocDown);
          document.addEventListener("keydown", onKey);
          return () => {
            document.removeEventListener("mousedown", onDocDown);
            document.removeEventListener("keydown", onKey);
          };
        }, [open]);

        const toggleCheck = (id) => {
          setCheckedIds((prev) => {
            const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
            saveIds(cwd, next);
            return next;
          });
          setActiveId(id);
        };

        const allSelected = apps.length > 0 && apps.every((a) => checkedIds.includes(a.id));
        const toggleSelectAll = () => {
          const next = allSelected ? [] : apps.map((a) => a.id);
          setCheckedIds(next);
          saveIds(cwd, next);
          if (next.length > 0 && !activeId) setActiveId(next[0]);
        };

        const toItem = (app) => ({
          appId: app.id,
          appDir: app.dir,
          appType: app.type,
          label: app.name,
          mainClass: app.mainClass || "",
          moduleRel: app.moduleRel || ".",
          javaVersion: app.javaVersion || "",
          defaultCommand: String(app.command || "").trim(),
          command: String(commands[app.id] ?? app.command ?? "").trim(),
        });

        const selectedApps = apps.filter((a) => checkedIds.includes(a.id));
        const runningIds = Object.keys(statuses).filter((id) => statuses[id] && statuses[id].running);
        const anyRunning = runningIds.length > 0;
        const selectedRunningCount = selectedApps.filter((a) => statuses[a.id] && statuses[a.id].running).length;
        const activeApp = apps.find((a) => a.id === activeId) || selectedApps[0] || apps[0] || null;

        const runBatch = async (route, customItems) => {
          const reqCwd = cwd;
          if (!reqCwd) return;
          let items = customItems;
          if (!items) {
            if (apps.length > 0) {
              items = selectedApps.map(toItem).filter((it) => it.command);
            } else if (manualCmd.trim()) {
              items = [{ appId: ".", appDir: reqCwd, appType: "", label: "Manual", command: manualCmd.trim() }];
            } else {
              items = [];
            }
          }
          if (route !== "/stop" && items.length === 0) {
            setMsg({ type: "warn", text: t("selectOneWarn") });
            setOpen(true);
            return;
          }

          const seq = ++batchSeqRef.current;
          setBusy(true);
          setMsg(null);
          try {
            const payload = route === "/stop"
              ? { cwd: reqCwd, appIds: items.length > 0 ? items.map((it) => it.appId) : runningIds }
              : { cwd: reqCwd, items };
            const res = await apiPost(route, payload);
            if (!mountedRef.current || seq !== batchSeqRef.current || cwdRef.current !== reqCwd) return;
            if (res.statuses) setStatuses((prev) => ({ ...prev, ...res.statuses }));
            if (route === "/stop") {
              setMsg({ type: "info", text: t("stoppedMsg", { n: res.results ? res.results.filter((r) => r.stopped).length : 0 }) });
            } else if (res.warning) {
              setMsg({ type: "warn", text: res.warning });
              setOpen(true);
            } else {
              const count = Array.isArray(res.results) ? res.results.length : items.length;
              setMsg({ type: "info", text: t("openedMsg", { n: count }) });
            }
          } catch (err) {
            if (!mountedRef.current || seq !== batchSeqRef.current || cwdRef.current !== reqCwd) return;
            setMsg({ type: "err", text: err.message });
            setOpen(true);
          } finally {
            if (mountedRef.current && seq === batchSeqRef.current && cwdRef.current === reqCwd) {
              setBusy(false);
            }
          }
        };

        const runActionRef = React.useRef(null);
        runActionRef.current = () => {
          if (busy) return;
          if (!cwd) return;
          const hasSelection = apps.length > 0 ? selectedApps.length > 0 : !!manualCmd.trim();
          if (!hasSelection && !anyRunning) {
            setOpen(true);
            setMsg({ type: "warn", text: t("selectOneWarn") });
            return;
          }
          if (selectedRunningCount > 0) {
            runBatch("/restart");
          } else if (hasSelection) {
            runBatch("/start");
          } else if (anyRunning) {
            runBatch("/restart", apps.filter((a) => statuses[a.id] && statuses[a.id].running).map(toItem));
          }
        };

        // Ctrl+D shortcut: start/restart selected apps
        React.useEffect(() => {
          const onKeyDown = (event) => {
            if (!event || event.defaultPrevented || event.repeat || event.isComposing === true || event.keyCode === 229) return;
            if (window.__dshShortcutCapture === true) return;
            if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
            const isD = event.code === "KeyD" || String(event.key || "").toLowerCase() === "d";
            if (!isD) return;
            const target = event.target;
            if (
              target &&
              (target.tagName === "INPUT" ||
                target.tagName === "TEXTAREA" ||
                target.tagName === "SELECT" ||
                target.isContentEditable ||
                (typeof target.closest === "function" && target.closest('[contenteditable="true"],[role="textbox"]')))
            ) return;
            event.preventDefault();
            if (typeof event.stopPropagation === "function") event.stopPropagation();
            if (typeof runActionRef.current === "function") runActionRef.current();
          };
          window.addEventListener("keydown", onKeyDown, true);
          return () => window.removeEventListener("keydown", onKeyDown, true);
        }, []);

        if (!cwd) return null;

        let displayName = t("run");
        if (runningIds.length > 1) {
          displayName = t("runningCount", { n: runningIds.length });
        } else if (runningIds.length === 1) {
          const runApp = apps.find((a) => a.id === runningIds[0]);
          displayName = runApp ? shortName(runApp, t("run")) : t("running");
        } else if (selectedApps.length > 1) {
          displayName = t("selectedCount", { n: selectedApps.length });
        } else if (selectedApps.length === 1) {
          displayName = shortName(selectedApps[0], t("run"));
        }

        const canStart = !busy && (apps.length > 0 ? selectedApps.length > 0 : !!manualCmd.trim());
        const canStop = !busy && (selectedRunningCount > 0 || anyRunning);
        const activeCmd = activeApp ? String(commands[activeApp.id] ?? activeApp.command ?? "") : manualCmd;
        const activeCmdModified = Boolean(activeApp && activeCmd.trim() !== String(activeApp.command || "").trim());

        return h("div", { className: "drun-wrap", ref: wrapRef },
          h("div", { className: "drun-pill" },
            h("button", {
              type: "button",
              className: "drun-trigger",
              title: t("triggerTitle"),
              "aria-expanded": open,
              onClick: () => setOpen((v) => !v),
            },
              h("span", { className: "drun-dot" + (anyRunning ? " on" : ""), "aria-hidden": "true" }),
              h("span", { className: "drun-name" }, displayName)
            ),
            h("span", { className: "drun-sep", "aria-hidden": "true" }),
            h("button", {
              type: "button",
              className: "drun-icon-btn play",
              title: t("startTitle"),
              "aria-label": t("start"),
              disabled: !canStart,
              onClick: () => runBatch("/start"),
            }, h(IconPlay)),
            h("button", {
              type: "button",
              className: "drun-icon-btn",
              title: t("restartTitle"),
              "aria-label": t("restart"),
              disabled: !canStart,
              onClick: () => runBatch("/restart"),
            }, h(IconRestart)),
            h("button", {
              type: "button",
              className: "drun-icon-btn stop",
              title: selectedRunningCount > 0 ? t("stopSelectedTitle") : t("stopAllTitle"),
              "aria-label": t("stop"),
              disabled: !canStop,
              onClick: () => runBatch("/stop", selectedRunningCount > 0 ? selectedApps.map(toItem) : []),
            }, h(IconStop))
          ),
          open
            ? h("div", { className: "drun-pop", role: "dialog", "aria-label": t("dialogLabel") },
                h("div", { className: "drun-row" },
                  h("span", { className: "drun-title" }, t("dialogTitle")),
                  h("span", { className: "drun-status-text" },
                    anyRunning ? t("runningCount", { n: runningIds.length }) : t("notRunning")
                  )
                ),
                h("div", { className: "drun-cwd" }, cwd),
                h("div", { className: "drun-row" },
                  h("span", { className: "drun-label" }, apps.length > 0 ? t("appList", { sel: selectedApps.length, total: apps.length }) : t("noApps")),
                  h("div", { className: "drun-head-actions" },
                    apps.length > 0
                      ? h("button", {
                          type: "button",
                          className: "drun-btn",
                          disabled: busy,
                          onClick: toggleSelectAll,
                        }, allSelected ? t("unselectAll") : t("selectAll"))
                      : null,
                    h("button", {
                      type: "button",
                      className: "drun-btn",
                      disabled: busy,
                      onClick: () => detect(cwd),
                    }, t("redetect"))
                  )
                ),
                apps.length > 0
                  ? h("div", { className: "drun-list" },
                      apps.map((app) => {
                        const st = statuses[app.id] || {};
                        const checked = checkedIds.includes(app.id);
                        const isActive = activeApp && activeApp.id === app.id;
                        return h("div", {
                          key: app.id,
                          className: "drun-item" + (isActive ? " active" : ""),
                          onClick: () => toggleCheck(app.id),
                        },
                          h("input", {
                            type: "checkbox",
                            className: "drun-check",
                            checked,
                            onChange: () => toggleCheck(app.id),
                            onClick: (e) => e.stopPropagation(),
                          }),
                          h("span", { className: "drun-dot" + (st.running ? " on" : ""), "aria-hidden": "true" }),
                          h("span", { className: "drun-item-name", title: app.name }, app.name),
                          st.running && st.pid ? h("span", { className: "drun-item-pid" }, String(st.pid)) : null,
                          st.running
                            ? h("button", {
                                type: "button",
                                className: "drun-mini-btn stop",
                                title: t("stopThis"),
                                disabled: busy,
                                onClick: (e) => { e.stopPropagation(); runBatch("/stop", [toItem(app)]); },
                              }, h(IconStop))
                            : h("button", {
                                type: "button",
                                className: "drun-mini-btn play",
                                title: t("startThis"),
                                disabled: busy,
                                onClick: (e) => { e.stopPropagation(); runBatch("/start", [toItem(app)]); },
                              }, h(IconPlay)),
                          h("button", {
                            type: "button",
                            className: "drun-mini-btn",
                            title: t("restartThis"),
                            disabled: busy,
                            onClick: (e) => { e.stopPropagation(); runBatch("/restart", [toItem(app)]); },
                          }, h(IconRestart))
                        );
                      })
                    )
                  : null,
                h("div", { className: "drun-row" },
                  h("span", { className: "drun-label" }, activeApp ? t("commandFor", { name: shortName(activeApp, t("run")) }) : t("commandLabel")),
                  activeCmdModified
                    ? h("button", {
                        type: "button",
                        className: "drun-btn",
                        disabled: busy,
                        onClick: () => {
                          setCommands((prev) => ({ ...prev, [activeApp.id]: activeApp.command }));
                          saveCommandOverride(cwd, activeApp.id, activeApp.command, activeApp.command);
                        },
                      }, t("resetDefault"))
                    : null
                ),
                h("input", {
                  type: "text",
                  className: "drun-input",
                  value: activeCmd,
                  placeholder: t("commandPlaceholder"),
                  onChange: (e) => {
                    const val = e.target.value;
                    if (activeApp) {
                      setCommands((prev) => ({ ...prev, [activeApp.id]: val }));
                      saveCommandOverride(cwd, activeApp.id, val, activeApp.command);
                    } else {
                      setManualCmd(val);
                      saveCommandOverride(cwd, "__manual__", val, "");
                    }
                  },
                  disabled: busy,
                }),
                h("div", { className: "drun-actions" },
                  h("button", {
                    type: "button",
                    className: "drun-btn primary",
                    disabled: !canStart,
                    onClick: () => runBatch("/start"),
                  }, selectedApps.length > 1 ? t("startCount", { n: selectedApps.length }) : t("start")),
                  h("button", {
                    type: "button",
                    className: "drun-btn",
                    disabled: !canStart,
                    onClick: () => runBatch("/restart"),
                  }, t("restart")),
                  h("button", {
                    type: "button",
                    className: "drun-btn danger",
                    disabled: !canStop,
                    onClick: () => runBatch("/stop", selectedRunningCount > 0 ? selectedApps.map(toItem) : []),
                  }, t("stop"))
                ),
                msg ? h("div", { className: "drun-msg" + (msg.type === "warn" ? " warn" : msg.type === "err" ? " err" : "") }, msg.text) : null
              )
            : null
        );
      }

      ctx.effect(() => slots.inject("conversation.session.header.utilities", () => slots.register(
        { name: "conversation.session.header.utilities", id: "dsh-run", order: -12, label: () => translate(detectLang(ctx), "run") },
        RunHeaderWidget,
      )), "dsh-run: slot");
    }

    exports.apply = apply;
    exports.inject = ["slots"];
    exports.name = "dsh-run-client";
    exports.loadSavedCommands = loadSavedCommands;
    exports.saveCommandOverride = saveCommandOverride;
    exports.translate = translate;
    return module.exports;
  },
});
