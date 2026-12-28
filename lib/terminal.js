import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function resolveStateUid() {
  if (typeof process.getuid === "function") return String(process.getuid());
  try {
    const raw = os.userInfo().username || process.env.USERNAME || "user";
    const clean = String(raw).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
    return clean || "user";
  } catch {
    return "user";
  }
}

const STATE_UID = resolveStateUid();
export const STATE_DIR = path.join(os.tmpdir(), `dsh-run-${STATE_UID}`);

export function isPlatformSupported(platform = process.platform) {
  return platform === "darwin" || platform === "win32";
}

export const MAIN_CLASS_RE = /^[A-Za-z_$][A-Za-z0-9_$.]*$/;
export const JAVA_VERSION_RE = /^(?:1\.8|\d{1,2})$/;
export const MAX_COMMAND_LENGTH = 4096;

export const COMMAND_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const appLocks = new Map();

export function stripControlChars(value) {
  return String(value ?? "").replace(CONTROL_CHARS_RE, "");
}

export async function validateModuleRel(moduleRel, appDir) {
  if (typeof moduleRel !== "string") return false;
  if (moduleRel === "" || moduleRel === ".") return true;
  if (/[\x00-\x1f\x7f-\x9f]/.test(moduleRel)) return false;
  if (path.isAbsolute(moduleRel) || moduleRel.startsWith("/") || moduleRel.startsWith("\\") || /^[A-Za-z]:/.test(moduleRel)) {
    return false;
  }
  const parts = moduleRel.split(/[/\\]+/);
  if (parts.some((part) => part === "..")) return false;
  if (appDir) {
    const resolvedBase = path.resolve(appDir);
    const resolvedTarget = path.resolve(resolvedBase, moduleRel);
    const relLex = path.relative(resolvedBase, resolvedTarget);
    if (relLex !== "" && (relLex.startsWith("..") || path.isAbsolute(relLex))) return false;
    let realBase;
    try {
      realBase = await fs.realpath(resolvedBase);
    } catch {
      return false;
    }
    let probe = resolvedTarget;
    let realProbe = null;
    while (true) {
      try {
        realProbe = await fs.realpath(probe);
        break;
      } catch {
        const parent = path.dirname(probe);
        if (parent === probe) return false;
        probe = parent;
      }
    }
    const relReal = path.relative(realBase, realProbe);
    if (relReal !== "" && (relReal.startsWith("..") || path.isAbsolute(relReal))) return false;
  }
  return true;
}

function withAppLock(cwd, appId, fn) {
  const key = stateKey(cwd, appId);
  const prev = appLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  const tail = prev.then(() => next);
  appLocks.set(key, tail);
  return prev.then(
    () => fn(),
    () => fn(),
  ).finally(() => {
    release();
    if (appLocks.get(key) === tail) {
      appLocks.delete(key);
    }
  });
}

export async function ensureSafeStateDir(dir = STATE_DIR, platform = process.platform) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error("unsafe-state-dir");
  }
  if (platform === "win32") return;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error("unsafe-state-dir");
  }
  const mode = st.mode & 0o777;
  if (mode !== 0o700) {
    await fs.chmod(dir, 0o700);
    const st2 = await fs.lstat(dir);
    if (st2.isSymbolicLink() || !st2.isDirectory() || (st2.mode & 0o777) !== 0o700) {
      throw new Error("unsafe-state-dir");
    }
  }
}

export async function isExistingSafeStateDir(dir = STATE_DIR, platform = process.platform) {
  try {
    const st = await fs.lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (platform === "win32") return true;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o777) !== 0o700) return false;
    return true;
  } catch {
    return false;
  }
}

async function writeFileAtomic(targetPath, content, mode) {
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const handle = await fs.open(tmpPath, "wx", mode);
  try {
    await handle.writeFile(content, "utf8");
    if (process.platform !== "win32") {
      await handle.chmod(mode);
    }
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    try { await fs.unlink(tmpPath); } catch {}
    throw err;
  }
}

export function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

export function psQuote(value) {
  return "'" + String(value).replace(/['\u2018\u2019\u201a\u201b]/g, (ch) => ch + ch) + "'";
}

export function cmdQuote(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}

export function escapeWtArg(value) {
  return String(value).replace(/;/g, "\\;");
}

export function appleScriptString(value) {
  const parts = String(value).replace(/\r\n/g, "\n").split(/([\r\n])/);
  const encoded = parts
    .filter((part) => part !== "")
    .map((part) => {
      if (part === "\r") return "return";
      if (part === "\n") return "linefeed";
      return '"' + part.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
    });
  return encoded.length > 0 ? encoded.join(" & ") : '""';
}

export function shouldUseFastSpring({ appType, mainClass, command, defaultCommand = "", fastSpring } = {}) {
  if (fastSpring === false) return false;
  if (appType !== "spring-maven" || !mainClass) return false;
  if (fastSpring === true) return true;
  const cleanCmd = String(command || "").trim();
  const cleanDefault = String(defaultCommand || "").trim();
  return cleanDefault !== "" && cleanCmd === cleanDefault;
}

function normalizeCwd(cwd, platform = process.platform) {
  const resolved = path.resolve(cwd);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function stateKey(cwd, appId = "", platform = process.platform) {
  const id = String(appId || "").trim() || ".";
  return crypto.createHash("sha256").update(normalizeCwd(cwd, platform) + "\0" + id).digest("hex").slice(0, 16);
}

function statePaths(cwd, appId = "", platform = process.platform) {
  const key = stateKey(cwd, appId, platform);
  const runnerExt = platform === "win32" ? ".ps1" : ".sh";
  return {
    metaFile: path.join(STATE_DIR, `${key}.json`),
    pidFile: path.join(STATE_DIR, `${key}.pid`),
    ttyFile: path.join(STATE_DIR, `${key}.tty`),
    cpFile: path.join(STATE_DIR, `${key}.cp`),
    stampFile: path.join(STATE_DIR, `${key}.stamp`),
    argFile: path.join(STATE_DIR, `${key}.argfile`),
    runnerFile: path.join(STATE_DIR, `${key}${runnerExt}`),
  };
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readProcessCommand(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return "";
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop).CommandLine`,
        ],
        { timeout: 5000, windowsHide: true },
      );
      return String(stdout || "").trim();
    } catch {
      if (!isPidAlive(pid)) return "";
      return null;
    }
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "command=", "-p", String(pid)], { timeout: 3000 });
    return String(stdout || "").trim();
  } catch (err) {
    if (
      err &&
      err.code === 1 &&
      !err.killed &&
      !err.signal &&
      !String(err.stderr || "").trim() &&
      !isPidAlive(pid)
    ) {
      return "";
    }
    return null;
  }
}

export function isExpectedRunnerCommand(psCommand, runnerFile, altPaths = [], platform = process.platform) {
  const rawCmd = String(psCommand || "").trim();
  if (!rawCmd || !runnerFile) return false;
  const isWin = platform === "win32";
  const cmd = isWin ? rawCmd.toLowerCase() : rawCmd;
  const candidates = [runnerFile, ...altPaths]
    .filter(Boolean)
    .map((c) => (isWin ? String(c).toLowerCase() : String(c)));
  for (const candidate of candidates) {
    let from = 0;
    while (from <= cmd.length - candidate.length) {
      const idx = cmd.indexOf(candidate, from);
      if (idx < 0) break;
      const end = idx + candidate.length;
      const leftChar = idx > 0 ? cmd[idx - 1] : "";
      const rightChar = end < cmd.length ? cmd[end] : "";
      const unquotedOk = (idx === 0 || /\s/.test(leftChar)) && (end === cmd.length || /\s/.test(rightChar));
      const quotedOk =
        ((leftChar === '"' && rightChar === '"') || (leftChar === "'" && rightChar === "'")) &&
        (idx - 1 === 0 || /\s/.test(cmd[idx - 2])) &&
        (end + 1 === cmd.length || /\s/.test(cmd[end + 1]));
      if (unquotedOk || quotedOk) return true;
      from = idx + 1;
    }
  }
  return false;
}

export async function isOwnedRunnerPid(pid, runnerFile, meta = null) {
  if (!isPidAlive(pid)) return false;
  const psCmd = await readProcessCommand(pid);
  if (psCmd === null) return null;
  if (!psCmd) return false;
  const altPaths = [];
  try {
    const real = await fs.realpath(runnerFile);
    if (real && real !== runnerFile) altPaths.push(real);
  } catch {}
  if (meta && typeof meta.runnerFile === "string" && meta.runnerFile) {
    altPaths.push(meta.runnerFile);
  }
  return isExpectedRunnerCommand(psCmd, runnerFile, altPaths);
}

function invalidateMetaCache(metaFile) {
  if (metaFile) metaCache.delete(path.basename(metaFile));
  stateDirHydratedAt = 0;
}

async function clearMetaPid(metaFile, meta) {
  if (!meta || meta.pid == null) return;
  try {
    await writeFileAtomic(metaFile, JSON.stringify({ ...meta, pid: null }, null, 2), 0o600);
    invalidateMetaCache(metaFile);
  } catch {}
}

async function readMeta(metaFile) {
  try {
    return JSON.parse(await fs.readFile(metaFile, "utf8"));
  } catch {
    return null;
  }
}

async function readPid(pidFile) {
  try {
    const raw = (await fs.readFile(pidFile, "utf8")).trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

export async function getStatus(cwd, appId = "") {
  const { metaFile, pidFile, runnerFile } = statePaths(cwd, appId);
  const safeDir = await isExistingSafeStateDir(STATE_DIR);
  const meta = safeDir ? await readMeta(metaFile) : null;
  const pid = safeDir ? await readPid(pidFile) : 0;
  const running = pid > 0 ? await isOwnedRunnerPid(pid, runnerFile, meta) : false;
  const isRunning = running === true;
  if (running === false && safeDir && meta && meta.pid != null) {
    await clearMetaPid(metaFile, meta);
  }
  return {
    appId: String(appId || meta?.appId || "."),
    running: isRunning,
    pid: isRunning ? pid : null,
    command: meta?.command || "",
    appDir: meta?.appDir || cwd,
    appType: meta?.appType || "",
    startedAt: isRunning ? meta?.startedAt || null : null,
  };
}

const STALE_STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const metaCache = new Map(); // filename -> { mtimeMs, meta }
let stateDirHydratedAt = 0;

async function readMetaCached(filePath, fileName) {
  try {
    const st = await fs.stat(filePath);
    const hit = metaCache.get(fileName);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.meta;
    const meta = await readMeta(filePath);
    metaCache.set(fileName, { mtimeMs: st.mtimeMs, meta });
    if (meta && (!meta.pid) && (Date.now() - st.mtimeMs > STALE_STATE_MAX_AGE_MS)) {
      fs.unlink(filePath).catch(() => {});
      metaCache.delete(fileName);
    }
    return meta;
  } catch {
    metaCache.delete(fileName);
    return null;
  }
}

export async function getStatuses(cwd, appIds = []) {
  const out = {};
  const uniqueIds = new Set(Array.isArray(appIds) ? appIds.filter(Boolean) : []);
  try {
    if (await isExistingSafeStateDir(STATE_DIR)) {
      const resolvedCwd = normalizeCwd(cwd);
      const now = Date.now();
      if (stateDirHydratedAt === 0 || now - stateDirHydratedAt > 30_000) {
        stateDirHydratedAt = now;
        const files = await fs.readdir(STATE_DIR);
        const liveNames = new Set();
        for (const f of files) {
          if (!f.endsWith(".json")) continue;
          liveNames.add(f);
          const meta = await readMetaCached(path.join(STATE_DIR, f), f);
          if (meta && typeof meta.cwd === "string" && normalizeCwd(meta.cwd) === resolvedCwd && meta.appId) uniqueIds.add(meta.appId);
        }
        for (const k of metaCache.keys()) {
          if (!liveNames.has(k)) metaCache.delete(k);
        }
      } else {
        for (const [f, entry] of metaCache.entries()) {
          if (entry.meta && typeof entry.meta.cwd === "string" && normalizeCwd(entry.meta.cwd) === resolvedCwd && entry.meta.appId) {
            uniqueIds.add(entry.meta.appId);
          }
        }
      }
    }
  } catch {}
  for (const id of uniqueIds) {
    out[id] = await getStatus(cwd, id);
  }
  return out;
}

async function waitForPidFile(pidFile, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pid = await readPid(pidFile);
    if (pid > 0) return pid;
    await new Promise((r) => setTimeout(r, 80));
  }
  return 0;
}

async function waitForExit(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isPidAlive(pid);
}

export function parseProcessTree(psOutput, rootPid) {
  const childrenByParent = new Map();
  for (const line of String(psOutput || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const pid = Number.parseInt(parts[0], 10);
    const ppid = Number.parseInt(parts[1], 10);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || pid <= 0) continue;
    let list = childrenByParent.get(ppid);
    if (!list) {
      list = [];
      childrenByParent.set(ppid, list);
    }
    list.push(pid);
  }
  const ordered = [];
  const visited = new Set([rootPid]);
  function walk(parent) {
    const kids = childrenByParent.get(parent) || [];
    for (const kid of kids) {
      if (visited.has(kid)) continue;
      visited.add(kid);
      walk(kid);
      ordered.push(kid);
    }
  }
  walk(rootPid);
  return ordered;
}

async function listDescendantPids(rootPid) {
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid="], { timeout: 3000 });
    return parseProcessTree(stdout, rootPid);
  } catch {
    return [];
  }
}

export async function killTree(pid, signal) {
  const raw = String(signal || "TERM").toUpperCase();
  const shortSig = raw.startsWith("SIG") ? raw.slice(3) : raw;
  const nodeSig = raw.startsWith("SIG") ? raw : `SIG${raw}`;
  if (process.platform === "win32") {
    const args = ["/PID", String(pid), "/T"];
    if (shortSig === "KILL") args.push("/F");
    try {
      await execFileAsync("taskkill.exe", args, { timeout: 5000, windowsHide: true });
      return;
    } catch {
      if (shortSig === "KILL") {
        try { process.kill(pid); } catch {}
      }
      return;
    }
  }
  const descendants = await listDescendantPids(pid);
  for (const childPid of descendants) {
    try { process.kill(childPid, nodeSig); } catch {}
  }
  try {
    await execFileAsync("pkill", [`-${shortSig}`, "-P", String(pid)], { timeout: 3000 });
  } catch {}
  try {
    process.kill(pid, nodeSig);
  } catch {}
}

async function stopAppUnlocked(cwd, appId = "") {
  const { metaFile, pidFile, runnerFile } = statePaths(cwd, appId);
  const safeDir = await isExistingSafeStateDir(STATE_DIR);
  const meta = safeDir ? await readMeta(metaFile) : null;
  const pid = safeDir ? await readPid(pidFile) : 0;

  if (!pid) {
    if (safeDir) {
      try { await fs.unlink(pidFile); } catch {}
      await clearMetaPid(metaFile, meta);
    }
    return { appId: String(appId || "."), stopped: false, alreadyStopped: true, pid: null };
  }

  const owned = await isOwnedRunnerPid(pid, runnerFile, meta);
  if (owned === null) {
    return {
      appId: String(appId || "."),
      stopped: false,
      alreadyStopped: false,
      error: "ps-failed",
      pid,
    };
  }
  if (!owned) {
    if (safeDir) {
      try { await fs.unlink(pidFile); } catch {}
      await clearMetaPid(metaFile, meta);
    }
    return { appId: String(appId || "."), stopped: false, alreadyStopped: true, pid: null };
  }

  await killTree(pid, "TERM");
  let exited = await waitForExit(pid, process.platform === "win32" ? 1000 : 3000);
  let forced = false;
  if (!exited) {
    const ownedAfterTerm = await isOwnedRunnerPid(pid, runnerFile, meta);
    if (ownedAfterTerm === null) {
      return {
        appId: String(appId || "."),
        stopped: false,
        alreadyStopped: false,
        error: "ps-failed",
        pid,
        forced,
      };
    }
    if (ownedAfterTerm) {
      forced = true;
      await killTree(pid, "KILL");
      exited = await waitForExit(pid, 1500);
    } else {
      exited = true;
    }
  }
  if (!exited) {
    const ownedAfterKill = await isOwnedRunnerPid(pid, runnerFile, meta);
    if (ownedAfterKill === null) {
      return {
        appId: String(appId || "."),
        stopped: false,
        alreadyStopped: false,
        error: "ps-failed",
        pid,
        forced,
      };
    }
    if (ownedAfterKill) {
      return {
        appId: String(appId || "."),
        stopped: false,
        alreadyStopped: false,
        error: "still-running",
        pid,
        forced,
      };
    }
  }

  try { await fs.unlink(pidFile); } catch {}
  await clearMetaPid(metaFile, meta);
  return { appId: String(appId || "."), stopped: true, alreadyStopped: false, pid, forced };
}

export async function stopApp(cwd, appId = "") {
  return withAppLock(cwd, appId, () => stopAppUnlocked(cwd, appId));
}

export async function stopApps(cwd, appIds = []) {
  const results = [];
  if (Array.isArray(appIds) && appIds.length > 0) {
    for (const id of appIds) {
      results.push(await stopApp(cwd, id));
    }
    return results;
  }
  const statuses = await getStatuses(cwd, []);
  for (const [id, st] of Object.entries(statuses)) {
    if (st.running) results.push(await stopApp(cwd, id));
  }
  return results;
}

async function readTextTrim(filePath) {
  try {
    return (await fs.readFile(filePath, "utf8")).trim();
  } catch {
    return "";
  }
}

export function buildAppleScript(shellCommand, reuseTty = "", tabTitle = "") {
  const escaped = appleScriptString(shellCommand);
  const cleanTitle = stripControlChars(tabTitle);
  const cleanTty = stripControlChars(reuseTty);
  const titleLines = cleanTitle
    ? [
        `set title displays custom title of _t to true`,
        `set custom title of _t to ${appleScriptString(cleanTitle)}`,
      ]
    : [];
  const lines = [
    'tell application "Terminal"',
    "  activate",
  ];
  if (cleanTty) {
    const escapedTty = appleScriptString(cleanTty);
    lines.push(
      "  repeat with w in windows",
      "    repeat with _t in tabs of w",
      "      try",
      `        if (tty of _t) is ${escapedTty} and (busy of _t) is false then`,
      "          set selected tab of w to _t",
      "          set index of w to 1",
      ...titleLines.map((l) => "          " + l),
      `          do script ${escaped} in _t`,
      '          return "reused"',
      "        end if",
      "      end try",
      "    end repeat",
      "  end repeat",
    );
  }
  lines.push(
    "  set winCount to count of windows",
    "  if winCount > 0 then",
    "    try",
    '      tell application "System Events" to tell process "Terminal" to keystroke "t" using command down',
    "      delay 0.3",
    "      set _t to selected tab of front window",
    ...titleLines.map((l) => "      " + l),
    `      do script ${escaped} in _t`,
    '      return "tab"',
    "    on error errMsg",
    `      set _t to do script ${escaped}`,
    ...titleLines.map((l) => "      " + l),
    '      return "window-fallback:" & errMsg',
    "    end try",
    "  else",
    `    set _t to do script ${escaped}`,
    ...titleLines.map((l) => "    " + l),
    '    return "window"',
    "  end if",
    "end tell",
  );
  return lines.join("\n");
}

export function buildFastSpringBody({ appDir, moduleRel = ".", mainClass, javaVersion = "", cpFile, stampFile }) {
  if (typeof mainClass !== "string" || !MAIN_CLASS_RE.test(mainClass)) {
    throw new Error("invalid-main-class");
  }
  if (javaVersion && (typeof javaVersion !== "string" || !JAVA_VERSION_RE.test(javaVersion))) {
    throw new Error("invalid-java-version");
  }
  const safeModRel = typeof moduleRel === "string" && moduleRel ? moduleRel : ".";
  if (
    safeModRel !== "." &&
    (/[\x00-\x1f\x7f-\x9f]/.test(safeModRel) ||
      path.isAbsolute(safeModRel) ||
      safeModRel.startsWith("/") ||
      safeModRel.startsWith("\\") ||
      /^[A-Za-z]:/.test(safeModRel) ||
      safeModRel.split(/[/\\]+/).some((part) => part === ".."))
  ) {
    throw new Error("invalid-module-rel");
  }
  const isMulti = safeModRel !== ".";
  const plArg = isMulti ? ` -pl ${shellQuote(safeModRel)}` : "";
  const amArg = isMulti ? " -am" : "";
  const targetClasses = isMulti ? `${safeModRel}/target/classes` : "target/classes";
  const lines = [
    `CP_FILE=${shellQuote(cpFile)}`,
    `STAMP_FILE=${shellQuote(stampFile)}`,
    `MAIN_CLASS=${shellQuote(mainClass)}`,
    `MOD_DIR=${shellQuote(path.join(appDir, safeModRel))}`,
    `MOD_CLASSES=${shellQuote(path.join(appDir, targetClasses))}`,
    'MVN_BIN="mvn"',
    'if [ -x "./mvnw" ]; then MVN_BIN="./mvnw"; fi',
  ];
  if (javaVersion && process.platform === "darwin") {
    lines.push(
      `JDK_HOME="$(/usr/libexec/java_home -v ${shellQuote(javaVersion)} 2>/dev/null || true)"`,
      'if [ -n "$JDK_HOME" ]; then export JAVA_HOME="$JDK_HOME"; export PATH="$JAVA_HOME/bin:$PATH"; fi',
    );
  }
  const relModPrefix = isMulti ? `./${safeModRel.replace(/^\.\/+/, "").replace(/\/+$/, "")}` : ".";
  lines.push(
    "NEED_DEPS=0",
    "NEED_SHARED=0",
    "NEED_COMPILE=0",
    'if [ ! -s "$CP_FILE" ] || [ ! -f "$STAMP_FILE" ]; then',
    "  NEED_DEPS=1",
    'elif find . -maxdepth 6 -name "pom.xml" -not -path "*/target/*" -not -path "*/node_modules/*" -not -path "*/.git/*" -not -path "*/.venv/*" -newer "$STAMP_FILE" -print -quit 2>/dev/null | grep -q .; then',
    "  NEED_DEPS=1",
    "fi",
    'if [ "$NEED_DEPS" = "0" ]; then',
    `  if find . -path "*/src/main/*" -not -path ${shellQuote(`${relModPrefix}/src/main/*`)} \\( -name "*.java" -o -name "*.xml" -o -name "*.yml" -o -name "*.yaml" -o -name "*.properties" \\) -not -path "*/target/*" -not -path "*/node_modules/*" -not -path "*/.git/*" -not -path "*/.venv/*" -newer "$STAMP_FILE" -print -quit 2>/dev/null | grep -q .; then`,
    "    NEED_SHARED=1",
    '  elif [ ! -d "$MOD_CLASSES" ] || find "$MOD_DIR/src/main" \\( -name "*.java" -o -name "*.xml" -o -name "*.yml" -o -name "*.yaml" -o -name "*.properties" \\) -newer "$STAMP_FILE" -print -quit 2>/dev/null | grep -q .; then',
    "    NEED_COMPILE=1",
    "  fi",
    "fi",
    'if [ "$NEED_DEPS" = "1" ]; then',
    "  printf '\\033[33m[dsh-run] 首次或 pom.xml 变更，构建依赖与 classpath...\\033[0m\\n'",
    `  "$MVN_BIN"${plArg}${amArg} install -Dmaven.test.skip=true || { CODE=$?; printf '\\n\\033[31m[dsh-run] 构建失败 (%s)\\033[0m\\n' "$CODE"; exit "$CODE"; }`,
    `  "$MVN_BIN"${plArg} dependency:build-classpath -Dmdep.outputFile="$CP_FILE" -DincludeScope=runtime -Dmaven.test.skip=true || { CODE=$?; printf '\\n\\033[31m[dsh-run] 生成 classpath 失败 (%s)\\033[0m\\n' "$CODE"; exit "$CODE"; }`,
    '  touch "$STAMP_FILE"',
    'elif [ "$NEED_SHARED" = "1" ]; then',
    "  printf '\\033[33m[dsh-run] 检测到公共模块变更，同步依赖...\\033[0m\\n'",
    `  "$MVN_BIN" -o${plArg}${amArg} install -Dmaven.test.skip=true || { CODE=$?; printf '\\n\\033[31m[dsh-run] 构建失败 (%s)\\033[0m\\n' "$CODE"; exit "$CODE"; }`,
    '  touch "$STAMP_FILE"',
    'elif [ "$NEED_COMPILE" = "1" ]; then',
    "  printf '\\033[33m[dsh-run] 检测到代码变更，增量编译中...\\033[0m\\n'",
    `  "$MVN_BIN" -o${plArg} compile -Dmaven.test.skip=true || { CODE=$?; printf '\\n\\033[31m[dsh-run] 编译失败 (%s)\\033[0m\\n' "$CODE"; exit "$CODE"; }`,
    '  touch "$STAMP_FILE"',
    "else",
    "  printf '\\033[32m[dsh-run] ⚡ 未检测到改动，跳过 Maven 直接启动\\033[0m\\n'",
    "fi",
    'FULL_CP="$MOD_CLASSES:$(cat "$CP_FILE")"',
    'java -XX:TieredStopAtLevel=1 -cp "$FULL_CP" "$MAIN_CLASS"',
  );
  return lines;
}

export function buildRunnerScript({ appDir, command, label, pidFile, ttyFile, fastSpring }) {
  const title = stripControlChars(label || path.basename(appDir));
  const rawDisplayCmd = fastSpring
    ? `java -XX:TieredStopAtLevel=1 -cp <cached> ${fastSpring.mainClass}`
    : command;
  const displayCmd = stripControlChars(rawDisplayCmd);
  const lines = [
    "#!/bin/sh",
    `cd ${shellQuote(appDir)} || exit 1`,
    `printf '\\033]0;%s\\007' ${shellQuote(title)}`,
    `printf '\\033[36m[dsh-run] %s\\033[0m\\n' ${shellQuote(title)}`,
    `printf '\\033[90m$ %s\\033[0m\\n\\n' ${shellQuote(displayCmd)}`,
    `PID_FILE=${shellQuote(pidFile)}`,
    'printf \'%s\\n\' "$$" > "$PID_FILE"',
  ];
  if (ttyFile) {
    lines.push(
      `TTY_FILE=${shellQuote(ttyFile)}`,
      'tty 2>/dev/null > "$TTY_FILE" || true',
    );
  }
  lines.push('trap \'rm -f "$PID_FILE"\' EXIT');
  if (fastSpring && fastSpring.mainClass) {
    lines.push(...buildFastSpringBody({ appDir, ...fastSpring }));
  } else {
    lines.push(command);
  }
  lines.push(
    'CODE=$?',
    `printf '\\n\\033[90m[dsh-run] exited (%s)\\033[0m\\n' "$CODE"`,
    'exit "$CODE"',
    "",
  );
  return lines.join("\n");
}

export function buildWindowsTerminalArgs(runnerFile, tabTitle = "") {
  const cleanTitle = stripControlChars(tabTitle);
  const args = ["-w", "0", "new-tab"];
  if (cleanTitle) {
    args.push("--title", escapeWtArg(cleanTitle));
  }
  args.push(
    "powershell.exe",
    "-NoLogo",
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    escapeWtArg(runnerFile),
  );
  return args;
}

export function buildFastSpringBodyWin({ appDir, moduleRel = ".", mainClass, javaVersion = "", cpFile, stampFile, argFile }) {
  if (typeof mainClass !== "string" || !MAIN_CLASS_RE.test(mainClass)) {
    throw new Error("invalid-main-class");
  }
  if (javaVersion && (typeof javaVersion !== "string" || !JAVA_VERSION_RE.test(javaVersion))) {
    throw new Error("invalid-java-version");
  }
  const safeModRel = typeof moduleRel === "string" && moduleRel ? moduleRel : ".";
  if (
    safeModRel !== "." &&
    (/[\x00-\x1f\x7f-\x9f]/.test(safeModRel) ||
      path.isAbsolute(safeModRel) ||
      safeModRel.startsWith("/") ||
      safeModRel.startsWith("\\") ||
      /^[A-Za-z]:/.test(safeModRel) ||
      safeModRel.split(/[/\\]+/).some((part) => part === ".."))
  ) {
    throw new Error("invalid-module-rel");
  }
  const isMulti = safeModRel !== ".";
  const normModRel = safeModRel.replace(/\\/g, "/");
  const winModRel = safeModRel.replace(/\//g, "\\");
  const modDir = isMulti ? path.win32.join(appDir, winModRel) : appDir;
  const modClasses = isMulti ? path.win32.join(appDir, winModRel, "target", "classes") : path.win32.join(appDir, "target", "classes");
  const plArg = isMulti ? ` -pl ${cmdQuote(normModRel)}` : "";
  const amArg = isMulti ? " -am" : "";
  const resolvedArgFile = argFile || `${cpFile}.argfile`;
  const lines = [
    `$cpFile = ${psQuote(cpFile)}`,
    `$stampFile = ${psQuote(stampFile)}`,
    `$argFile = ${psQuote(resolvedArgFile)}`,
    `$mainClass = ${psQuote(mainClass)}`,
    `$javaVersion = ${psQuote(javaVersion)}`,
    `$modDir = ${psQuote(modDir)}`,
    `$modClasses = ${psQuote(modClasses)}`,
    `$mvnBin = if (Test-Path -LiteralPath '.\\mvnw.cmd') { '.\\mvnw.cmd' } else { 'mvn' }`,
    `function Test-DshNewerFiles {`,
    `  param([string]$Root, [datetime]$SinceUtc, [string[]]$Patterns, [int]$MaxDepth = 64, [string]$ExcludePrefix = '', [bool]$OnlySrcMain = $false)`,
    `  if (-not (Test-Path -LiteralPath $Root)) { return $false }`,
    `  $ignore = @('target', 'node_modules', '.git', '.venv')`,
    `  $queue = [System.Collections.Generic.Queue[object]]::new()`,
    `  $queue.Enqueue(@{ Path = $Root; Depth = 0 })`,
    `  while ($queue.Count -gt 0) {`,
    `    $cur = $queue.Dequeue()`,
    `    try {`,
    `      foreach ($f in [System.IO.Directory]::EnumerateFiles($cur.Path)) {`,
    `        if ($ExcludePrefix -and $f.StartsWith($ExcludePrefix, [System.StringComparison]::OrdinalIgnoreCase)) { continue }`,
    `        if ($OnlySrcMain -and ($f -notmatch '(?i)[\\\\/]src[\\\\/]main[\\\\/]')) { continue }`,
    `        $name = [System.IO.Path]::GetFileName($f)`,
    `        $matched = $false`,
    `        foreach ($pat in $Patterns) { if ($name -like $pat) { $matched = $true; break } }`,
    `        if ($matched -and ([System.IO.File]::GetLastWriteTimeUtc($f) -gt $SinceUtc)) { return $true }`,
    `      }`,
    `      if ($cur.Depth -lt $MaxDepth) {`,
    `        foreach ($d in [System.IO.Directory]::EnumerateDirectories($cur.Path)) {`,
    `          $dname = [System.IO.Path]::GetFileName($d)`,
    `          if ($ignore -contains $dname) { continue }`,
    `          if ($ExcludePrefix -and (($d + '\\').StartsWith($ExcludePrefix, [System.StringComparison]::OrdinalIgnoreCase))) { continue }`,
    `          $queue.Enqueue(@{ Path = $d; Depth = $cur.Depth + 1 })`,
    `        }`,
    `      }`,
    `    } catch {}`,
    `  }`,
    `  return $false`,
    `}`,
    `$needDeps = $false`,
    `$needShared = $false`,
    `$needCompile = $false`,
    `$srcPatterns = @('*.java', '*.xml', '*.yml', '*.yaml', '*.properties')`,
    `$cpExists = (Test-Path -LiteralPath $cpFile) -and ((Get-Item -LiteralPath $cpFile).Length -gt 0)`,
    `$stampExists = Test-Path -LiteralPath $stampFile`,
    `if (-not $cpExists -or -not $stampExists) {`,
    `  $needDeps = $true`,
    `} else {`,
    `  $stampTime = [System.IO.File]::GetLastWriteTimeUtc($stampFile)`,
    `  if (Test-DshNewerFiles -Root $appDir -SinceUtc $stampTime -Patterns @('pom.xml') -MaxDepth 6) {`,
    `    $needDeps = $true`,
    `  } else {`,
    `    $modSrcMain = [System.IO.Path]::Combine($modDir, 'src', 'main')`,
    `    $excludeSelf = $modSrcMain + '\\'`,
    `    if (Test-DshNewerFiles -Root $appDir -SinceUtc $stampTime -Patterns $srcPatterns -ExcludePrefix $excludeSelf -OnlySrcMain $true) {`,
    `      $needShared = $true`,
    `    } elseif ((-not (Test-Path -LiteralPath $modClasses)) -or (Test-DshNewerFiles -Root $modSrcMain -SinceUtc $stampTime -Patterns $srcPatterns)) {`,
    `      $needCompile = $true`,
    `    }`,
    `  }`,
    `}`,
    `if ($needDeps) {`,
    `  Write-Host '[dsh-run] 首次或 pom.xml 变更，构建依赖与 classpath...' -ForegroundColor Yellow`,
    `  $exitCode = Invoke-DshCmd -CommandText ("$mvnBin" + ${psQuote(`${plArg}${amArg} install -Dmaven.test.skip=true`)}) -WorkDir $appDir`,
    `  if ($exitCode -ne 0) { Write-Host "\`n[dsh-run] 构建失败 ($exitCode)" -ForegroundColor Red }`,
    `  if ($exitCode -eq 0) {`,
    `    $exitCode = Invoke-DshCmd -CommandText ("$mvnBin" + ${psQuote(`${plArg} dependency:build-classpath -DincludeScope=runtime -Dmaven.test.skip=true "-Dmdep.outputFile=`)} + $cpFile + '"') -WorkDir $appDir`,
    `    if ($exitCode -ne 0) { Write-Host "\`n[dsh-run] 生成 classpath 失败 ($exitCode)" -ForegroundColor Red }`,
    `  }`,
    `  if ($exitCode -eq 0) { [System.IO.File]::WriteAllText($stampFile, [DateTime]::UtcNow.ToString('o'), $utf8NoBom) }`,
    `} elseif ($needShared) {`,
    `  Write-Host '[dsh-run] 检测到公共模块变更，同步依赖...' -ForegroundColor Yellow`,
    `  $exitCode = Invoke-DshCmd -CommandText ("$mvnBin" + ${psQuote(` -o${plArg}${amArg} install -Dmaven.test.skip=true`)}) -WorkDir $appDir`,
    `  if ($exitCode -ne 0) { Write-Host "\`n[dsh-run] 构建失败 ($exitCode)" -ForegroundColor Red }`,
    `  if ($exitCode -eq 0) { [System.IO.File]::WriteAllText($stampFile, [DateTime]::UtcNow.ToString('o'), $utf8NoBom) }`,
    `} elseif ($needCompile) {`,
    `  Write-Host '[dsh-run] 检测到代码变更，增量编译中...' -ForegroundColor Yellow`,
    `  $exitCode = Invoke-DshCmd -CommandText ("$mvnBin" + ${psQuote(` -o${plArg} compile -Dmaven.test.skip=true`)}) -WorkDir $appDir`,
    `  if ($exitCode -ne 0) { Write-Host "\`n[dsh-run] 编译失败 ($exitCode)" -ForegroundColor Red }`,
    `  if ($exitCode -eq 0) { [System.IO.File]::WriteAllText($stampFile, [DateTime]::UtcNow.ToString('o'), $utf8NoBom) }`,
    `} else {`,
    `  Write-Host '[dsh-run] ⚡ 未检测到改动，跳过 Maven 直接启动' -ForegroundColor Green`,
    `}`,
    `if ($exitCode -eq 0) {`,
    `  $cpText = ([System.IO.File]::ReadAllText($cpFile, $utf8NoBom)).Trim()`,
    `  $fullCp = if ($cpText) { "$modClasses;$cpText" } else { $modClasses }`,
    `  $javaPsi = [System.Diagnostics.ProcessStartInfo]::new('java')`,
    `  $javaPsi.WorkingDirectory = $appDir`,
    `  $javaPsi.UseShellExecute = $false`,
    `  if ($fullCp.Length -le 24000) {`,
    `    $javaPsi.Arguments = '-XX:TieredStopAtLevel=1 -cp "' + $fullCp + '" ' + $mainClass`,
    `  } elseif ($javaVersion -eq '1.8') {`,
    `    $javaPsi.EnvironmentVariables['CLASSPATH'] = $fullCp`,
    `    $javaPsi.Arguments = '-XX:TieredStopAtLevel=1 ' + $mainClass`,
    `  } else {`,
    `    $escapedCp = $fullCp.Replace('\\', '\\\\').Replace('"', '\\"')`,
    `    [System.IO.File]::WriteAllText($argFile, "-cp\`n\`"$escapedCp\`"\`n", $utf8NoBom)`,
    `    $javaPsi.Arguments = '-XX:TieredStopAtLevel=1 "@' + $argFile + '" ' + $mainClass`,
    `  }`,
    `  $javaProc = [System.Diagnostics.Process]::Start($javaPsi)`,
    `  $javaProc.WaitForExit()`,
    `  $exitCode = $javaProc.ExitCode`,
    `}`,
  ];
  return lines;
}

export function buildWindowsRunnerScript({ appDir, command, label, pidFile, fastSpring }) {
  const title = stripControlChars(label || path.basename(appDir));
  const rawDisplayCmd = fastSpring
    ? `java -XX:TieredStopAtLevel=1 -cp <cached> ${fastSpring.mainClass}`
    : command;
  const displayCmd = stripControlChars(rawDisplayCmd);
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "$utf8NoBom = [System.Text.UTF8Encoding]::new($false)",
    "try { [Console]::OutputEncoding = $utf8NoBom } catch {}",
    "try { [Console]::InputEncoding = $utf8NoBom } catch {}",
    "try { $OutputEncoding = $utf8NoBom } catch {}",
    "try { & chcp.com 65001 | Out-Null } catch {}",
    `$appDir = ${psQuote(appDir)}`,
    `$title = ${psQuote(title)}`,
    `$displayCmd = ${psQuote(displayCmd)}`,
    `$pidFile = ${psQuote(pidFile)}`,
    "Set-Location -LiteralPath $appDir",
    "try { $Host.UI.RawUI.WindowTitle = $title } catch {}",
    'Write-Host "[dsh-run] $title" -ForegroundColor Cyan',
    'Write-Host "`$ $displayCmd" -ForegroundColor DarkGray',
    'Write-Host ""',
    '[System.IO.File]::WriteAllText($pidFile, "$PID`n", $utf8NoBom)',
    "function Invoke-DshCmd {",
    "  param([string]$CommandText, [string]$WorkDir)",
    "  $comspec = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' }",
    "  $psi = [System.Diagnostics.ProcessStartInfo]::new($comspec)",
    "  $psi.Arguments = '/d /s /c \"' + $CommandText + '\"'",
    "  $psi.WorkingDirectory = $WorkDir",
    "  $psi.UseShellExecute = $false",
    "  $proc = [System.Diagnostics.Process]::Start($psi)",
    "  $proc.WaitForExit()",
    "  return $proc.ExitCode",
    "}",
    "$exitCode = 0",
    "try {",
  ];
  if (fastSpring && fastSpring.mainClass) {
    const bodyLines = buildFastSpringBodyWin({ appDir, ...fastSpring });
    for (const l of bodyLines) lines.push("  " + l);
  } else {
    lines.push(`  $userCmd = ${psQuote(command)}`);
    lines.push("  $exitCode = Invoke-DshCmd -CommandText $userCmd -WorkDir $appDir");
  }
  lines.push(
    "} catch {",
    '  Write-Host "[dsh-run] $($_.Exception.Message)" -ForegroundColor Red',
    "  if ($exitCode -eq 0) { $exitCode = 1 }",
    "} finally {",
    "  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue",
    ...(fastSpring && fastSpring.argFile ? [`  Remove-Item -LiteralPath ${psQuote(fastSpring.argFile)} -Force -ErrorAction SilentlyContinue`] : []),
    "}",
    'Write-Host ""',
    'Write-Host "[dsh-run] exited ($exitCode)" -ForegroundColor DarkGray',
    "if ($exitCode -ne 0 -and -not $env:WT_SESSION) {",
    "  try { [void](Read-Host 'Press Enter to close') } catch {}",
    "}",
    "exit $exitCode",
    "",
  );
  // Prepend UTF-8 BOM so Windows PowerShell 5.1 always parses UTF-8 correctly on any locale
  return "\uFEFF" + lines.join("\r\n");
}

async function launchWindowsTerminal(runnerFile, appDir, tabTitle) {
  const wtArgs = buildWindowsTerminalArgs(runnerFile, tabTitle);
  try {
    await execFileAsync("wt.exe", wtArgs, { timeout: 10000, windowsHide: false });
    return { mode: "tab", warning: "" };
  } catch {
    const launchPs =
      "Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoLogo','-NoProfile','-ExecutionPolicy','Bypass','-File',$env:DSH_RUN_RUNNER) -WorkingDirectory $env:DSH_RUN_CWD";
    await execFileAsync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", launchPs],
      {
        timeout: 10000,
        windowsHide: true,
        env: {
          ...process.env,
          DSH_RUN_RUNNER: runnerFile,
          DSH_RUN_CWD: appDir,
        },
      },
    );
    return { mode: "window-fallback", warning: "" };
  }
}

async function startAppUnlocked({
  cwd,
  appId = "",
  appDir,
  command,
  defaultCommand = "",
  fastSpring,
  appType,
  label,
  mainClass = "",
  moduleRel = ".",
  javaVersion = "",
  reuseTty = "",
}) {
  if (!isPlatformSupported()) {
    const err = new Error("unsupported-platform");
    err.detail = "仅支持 macOS (Terminal.app) 和 Windows (Windows Terminal / PowerShell)";
    throw err;
  }
  const rawCmd = typeof command === "string" ? command : "";
  const cleanCmd = rawCmd.trim();
  if (!cleanCmd) throw new Error("command-required");
  if (rawCmd.length > MAX_COMMAND_LENGTH) throw new Error("command-too-long");
  if (COMMAND_CONTROL_RE.test(rawCmd)) throw new Error("invalid-command");

  const resolvedDir = path.resolve(appDir || cwd);
  if (mainClass && (typeof mainClass !== "string" || !MAIN_CLASS_RE.test(mainClass))) {
    throw new Error("invalid-main-class");
  }
  if (javaVersion && (typeof javaVersion !== "string" || !JAVA_VERSION_RE.test(javaVersion))) {
    throw new Error("invalid-java-version");
  }
  if (!(await validateModuleRel(moduleRel || ".", resolvedDir))) {
    throw new Error("invalid-module-rel");
  }

  const resolvedAppId = String(appId || "").trim() || ".";
  const { metaFile, pidFile, ttyFile, cpFile, stampFile, argFile, runnerFile } = statePaths(cwd, resolvedAppId);
  await ensureSafeStateDir(STATE_DIR);

  const current = await getStatus(cwd, resolvedAppId);
  if (current.running) {
    return { started: false, alreadyRunning: true, ...current };
  }
  try { await fs.unlink(pidFile); } catch {}

  const useFastSpring = shouldUseFastSpring({
    appType,
    mainClass,
    command: cleanCmd,
    defaultCommand,
    fastSpring,
  });
  const tabTitle = stripControlChars(String(label || appType || path.basename(resolvedDir)).trim());

  let mode = "window";
  let warning = "";
  const isWin = process.platform === "win32";

  if (isWin) {
    const script = buildWindowsRunnerScript({
      appDir: resolvedDir,
      command: cleanCmd,
      label: tabTitle,
      pidFile,
      fastSpring: useFastSpring ? { mainClass, moduleRel, javaVersion, cpFile, stampFile, argFile } : null,
    });
    await writeFileAtomic(runnerFile, script, 0o600);
    const launched = await launchWindowsTerminal(runnerFile, resolvedDir, tabTitle);
    mode = launched.mode;
    warning = launched.warning;
  } else {
    const script = buildRunnerScript({
      appDir: resolvedDir,
      command: cleanCmd,
      label: tabTitle,
      pidFile,
      ttyFile,
      fastSpring: useFastSpring ? { mainClass, moduleRel, javaVersion, cpFile, stampFile } : null,
    });
    await writeFileAtomic(runnerFile, script, 0o700);

    const launchCmd = `sh ${shellQuote(runnerFile)}`;
    const appleScript = buildAppleScript(launchCmd, reuseTty, tabTitle);

    const { stdout } = await execFileAsync("osascript", ["-e", appleScript], { timeout: 10000 });
    const result = String(stdout || "").trim();
    if (result === "reused") {
      mode = "reused";
    } else if (result === "tab") {
      mode = "tab";
    } else if (result.startsWith("window-fallback:")) {
      mode = "window-fallback";
      warning = "未开启 macOS 辅助功能权限，已回退为新窗口（可在 系统设置 → 隐私与安全性 → 辅助功能 中授权以启用 ⌘T 新标签页）";
    } else {
      mode = "window";
    }
  }

  const pid = await waitForPidFile(pidFile, isWin ? 6000 : 2500);
  const tty = isWin ? "" : ((await readTextTrim(ttyFile)) || reuseTty || "");
  const meta = {
    appId: resolvedAppId,
    pid: pid || null,
    runnerFile,
    tty,
    cwd: path.resolve(cwd),
    appDir: resolvedDir,
    command: cleanCmd,
    appType: appType || "",
    startedAt: new Date().toISOString(),
  };
  await writeFileAtomic(metaFile, JSON.stringify(meta, null, 2), 0o600);
  invalidateMetaCache(metaFile);

  const running = pid > 0 && (await isOwnedRunnerPid(pid, runnerFile, meta)) === true;
  if (pid <= 0 && !warning) {
    warning = "终端已打开，但未在预期时间内检测到进程 PID，请检查终端窗口状态";
  }

  return {
    appId: resolvedAppId,
    started: true,
    running,
    pid: running ? pid : null,
    tty,
    mode,
    warning,
    command: cleanCmd,
    appDir: resolvedDir,
    appType: appType || "",
    startedAt: meta.startedAt,
  };
}

export async function startApp(params) {
  return withAppLock(params.cwd, params.appId, () => startAppUnlocked(params));
}

export async function restartApp(params) {
  return withAppLock(params.cwd, params.appId, async () => {
    const { metaFile, ttyFile } = statePaths(params.cwd, params.appId);
    const safeDir = await isExistingSafeStateDir(STATE_DIR);
    const prevMeta = safeDir ? await readMeta(metaFile) : null;
    const prevTty = safeDir ? ((await readTextTrim(ttyFile)) || prevMeta?.tty || "") : "";
    const stopRes = await stopAppUnlocked(params.cwd, params.appId);
    if (stopRes && stopRes.error) {
      return {
        appId: params.appId,
        started: false,
        running: stopRes.error === "still-running",
        pid: stopRes.pid ?? null,
        error: stopRes.error,
      };
    }
    if (prevTty) await new Promise((r) => setTimeout(r, 150));
    return startAppUnlocked({ ...params, reuseTty: prevTty });
  });
}
