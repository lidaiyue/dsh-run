import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const STATE_UID = typeof process.getuid === "function" ? String(process.getuid()) : "user";
const STATE_DIR = path.join(os.tmpdir(), `dsh-run-${STATE_UID}`);

export function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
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
  if (cleanDefault !== "") return cleanCmd === cleanDefault;
  return /(?:^|\s)(?:\.\/)?mvnw?(?:\s|$)/.test(cleanCmd);
}

function stateKey(cwd, appId = "") {
  const id = String(appId || "").trim() || ".";
  return crypto.createHash("sha256").update(path.resolve(cwd) + "\0" + id).digest("hex").slice(0, 16);
}

function statePaths(cwd, appId = "") {
  const key = stateKey(cwd, appId);
  return {
    metaFile: path.join(STATE_DIR, `${key}.json`),
    pidFile: path.join(STATE_DIR, `${key}.pid`),
    ttyFile: path.join(STATE_DIR, `${key}.tty`),
    cpFile: path.join(STATE_DIR, `${key}.cp`),
    stampFile: path.join(STATE_DIR, `${key}.stamp`),
    runnerFile: path.join(STATE_DIR, `${key}.sh`),
  };
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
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
  const { metaFile, pidFile } = statePaths(cwd, appId);
  const meta = await readMeta(metaFile);
  const pid = (await readPid(pidFile)) || (meta && Number.isInteger(meta.pid) ? meta.pid : 0);
  const running = isPidAlive(pid);
  return {
    appId: String(appId || meta?.appId || "."),
    running,
    pid: running ? pid : null,
    command: meta?.command || "",
    appDir: meta?.appDir || cwd,
    appType: meta?.appType || "",
    startedAt: running ? meta?.startedAt || null : null,
  };
}

export async function getStatuses(cwd, appIds = []) {
  const out = {};
  const uniqueIds = new Set(Array.isArray(appIds) ? appIds.filter(Boolean) : []);
  // Also include any previously tracked apps for this cwd
  try {
    const resolvedCwd = path.resolve(cwd);
    const files = await fs.readdir(STATE_DIR);
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const meta = await readMeta(path.join(STATE_DIR, f));
      if (meta && meta.cwd === resolvedCwd && meta.appId) uniqueIds.add(meta.appId);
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
  const descendants = await listDescendantPids(pid);
  for (const childPid of descendants) {
    try { process.kill(childPid, nodeSig); } catch {}
  }
  try {
    await execFileAsync("pkill", [`-${shortSig}`, "-P", String(pid)]);
  } catch {}
  try {
    process.kill(pid, nodeSig);
  } catch {}
}

export async function stopApp(cwd, appId = "") {
  const { metaFile, pidFile } = statePaths(cwd, appId);
  const meta = await readMeta(metaFile);
  const pid = (await readPid(pidFile)) || (meta && Number.isInteger(meta.pid) ? meta.pid : 0);

  if (!isPidAlive(pid)) {
    try { await fs.unlink(pidFile); } catch {}
    return { appId: String(appId || "."), stopped: false, alreadyStopped: true, pid: null };
  }

  await killTree(pid, "TERM");
  const exited = await waitForExit(pid, 3000);
  if (!exited) {
    await killTree(pid, "KILL");
    await waitForExit(pid, 1500);
  }

  try { await fs.unlink(pidFile); } catch {}
  return { appId: String(appId || "."), stopped: true, alreadyStopped: false, pid, forced: !exited };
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
  const titleLines = tabTitle
    ? [
        `set title displays custom title of _t to true`,
        `set custom title of _t to ${appleScriptString(tabTitle)}`,
      ]
    : [];
  const lines = [
    'tell application "Terminal"',
    "  activate",
  ];
  if (reuseTty) {
    const escapedTty = appleScriptString(reuseTty);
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
  const isMulti = moduleRel && moduleRel !== ".";
  const plArg = isMulti ? ` -pl ${shellQuote(moduleRel)}` : "";
  const amArg = isMulti ? " -am" : "";
  const targetClasses = isMulti ? `${moduleRel}/target/classes` : "target/classes";
  const lines = [
    `CP_FILE=${shellQuote(cpFile)}`,
    `STAMP_FILE=${shellQuote(stampFile)}`,
    `MAIN_CLASS=${shellQuote(mainClass)}`,
    `MOD_DIR=${shellQuote(path.join(appDir, moduleRel))}`,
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
  lines.push(
    "NEED_DEPS=0",
    "NEED_COMPILE=0",
    'if [ ! -s "$CP_FILE" ] || [ ! -f "$STAMP_FILE" ]; then',
    "  NEED_DEPS=1",
    'elif find . -maxdepth 4 -name "pom.xml" -not -path "*/target/*" -newer "$STAMP_FILE" -print -quit 2>/dev/null | grep -q .; then',
    "  NEED_DEPS=1",
    "fi",
    'if [ "$NEED_DEPS" = "1" ]; then',
    "  printf '\\033[33m[dsh-run] 首次或 pom.xml 变更，构建依赖与 classpath...\\033[0m\\n'",
    `  "$MVN_BIN"${plArg}${amArg} install -Dmaven.test.skip=true || { CODE=$?; printf '\\n\\033[31m[dsh-run] 构建失败 (%s)\\033[0m\\n' "$CODE"; exit "$CODE"; }`,
    `  "$MVN_BIN" -o${plArg} dependency:build-classpath -Dmdep.outputFile="$CP_FILE" -DincludeScope=runtime -Dmaven.test.skip=true || { CODE=$?; printf '\\n\\033[31m[dsh-run] 生成 classpath 失败 (%s)\\033[0m\\n' "$CODE"; exit "$CODE"; }`,
    '  touch "$STAMP_FILE"',
    'elif [ ! -d "$MOD_CLASSES" ] || find "$MOD_DIR/src/main" \\( -name "*.java" -o -name "*.xml" -o -name "*.yml" -o -name "*.yaml" -o -name "*.properties" \\) -newer "$STAMP_FILE" -print -quit 2>/dev/null | grep -q .; then',
    "  NEED_COMPILE=1",
    'elif find . -path "*/src/main/*" \\( -name "*.java" -o -name "*.xml" -o -name "*.yml" -o -name "*.yaml" -o -name "*.properties" \\) -not -path "*/target/*" -newer "$STAMP_FILE" -print -quit 2>/dev/null | grep -q .; then',
    "  printf '\\033[33m[dsh-run] 检测到公共模块变更，同步依赖...\\033[0m\\n'",
    `  "$MVN_BIN" -o${plArg}${amArg} install -Dmaven.test.skip=true || { CODE=$?; printf '\\n\\033[31m[dsh-run] 构建失败 (%s)\\033[0m\\n' "$CODE"; exit "$CODE"; }`,
    '  touch "$STAMP_FILE"',
    "fi",
    'if [ "$NEED_COMPILE" = "1" ]; then',
    "  printf '\\033[33m[dsh-run] 检测到代码变更，增量编译中...\\033[0m\\n'",
    `  "$MVN_BIN" -o${plArg} compile -Dmaven.test.skip=true || { CODE=$?; printf '\\n\\033[31m[dsh-run] 编译失败 (%s)\\033[0m\\n' "$CODE"; exit "$CODE"; }`,
    '  touch "$STAMP_FILE"',
    'elif [ "$NEED_DEPS" = "0" ]; then',
    "  printf '\\033[32m[dsh-run] ⚡ 未检测到改动，跳过 Maven 直接启动\\033[0m\\n'",
    "fi",
    'FULL_CP="$MOD_CLASSES:$(cat "$CP_FILE")"',
    'java -XX:TieredStopAtLevel=1 -cp "$FULL_CP" "$MAIN_CLASS"',
  );
  return lines;
}

export function buildRunnerScript({ appDir, command, label, pidFile, ttyFile, fastSpring }) {
  const title = label || path.basename(appDir);
  const displayCmd = fastSpring
    ? `java -XX:TieredStopAtLevel=1 -cp <cached> ${fastSpring.mainClass}`
    : command;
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

export async function startApp({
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
  if (process.platform !== "darwin") {
    const err = new Error("unsupported-platform");
    err.detail = "仅支持 macOS Terminal.app";
    throw err;
  }
  const cleanCmd = String(command || "").trim();
  if (!cleanCmd) throw new Error("command-required");

  const resolvedDir = path.resolve(appDir || cwd);
  const resolvedAppId = String(appId || "").trim() || ".";
  const { metaFile, pidFile, ttyFile, cpFile, stampFile, runnerFile } = statePaths(cwd, resolvedAppId);
  await fs.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });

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
  const tabTitle = String(label || appType || path.basename(resolvedDir)).trim();
  const script = buildRunnerScript({
    appDir: resolvedDir,
    command: cleanCmd,
    label: tabTitle,
    pidFile,
    ttyFile,
    fastSpring: useFastSpring ? { mainClass, moduleRel, javaVersion, cpFile, stampFile } : null,
  });
  await fs.writeFile(runnerFile, script, { mode: 0o700 });

  const launchCmd = `sh ${shellQuote(runnerFile)}`;
  const appleScript = buildAppleScript(launchCmd, reuseTty, tabTitle);

  let mode = "window";
  let warning = "";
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

  const pid = await waitForPidFile(pidFile, 2500);
  const tty = (await readTextTrim(ttyFile)) || reuseTty || "";
  const meta = {
    appId: resolvedAppId,
    pid: pid || null,
    tty,
    cwd: path.resolve(cwd),
    appDir: resolvedDir,
    command: cleanCmd,
    appType: appType || "",
    startedAt: new Date().toISOString(),
  };
  await fs.writeFile(metaFile, JSON.stringify(meta, null, 2), { mode: 0o600 });

  return {
    appId: resolvedAppId,
    started: true,
    running: pid > 0 ? isPidAlive(pid) : true,
    pid: pid || null,
    tty,
    mode,
    warning,
    command: cleanCmd,
    appDir: resolvedDir,
    appType: appType || "",
    startedAt: meta.startedAt,
  };
}

export async function restartApp(params) {
  const { metaFile, ttyFile } = statePaths(params.cwd, params.appId);
  const prevMeta = await readMeta(metaFile);
  const prevTty = (await readTextTrim(ttyFile)) || prevMeta?.tty || "";
  await stopApp(params.cwd, params.appId);
  if (prevTty) await new Promise((r) => setTimeout(r, 150));
  return startApp({ ...params, reuseTty: prevTty });
}
