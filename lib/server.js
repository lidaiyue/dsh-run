import fs from "node:fs/promises";
import path from "node:path";
import { json, parseJson as parseJsonBody, safeMessage } from "./http.js";
import { applyTrustDecision } from "./request-trust.js";
import { detectWorkspaceApps } from "./detect.js";
import {
  COMMAND_CONTROL_RE,
  JAVA_VERSION_RE,
  MAIN_CLASS_RE,
  MAX_COMMAND_LENGTH,
  getStatuses,
  isPlatformSupported,
  restartApp,
  startApp,
  stopApps,
  validateModuleRel,
} from "./terminal.js";

export const PREFIX = "/plugins/dsh-run";
const MAX_BODY = 64 * 1024;
const MAX_ITEMS = 10;

const STATUS_BY_CODE = {
  "bad-request": 400,
  "cwd-required": 400,
  "command-required": 400,
  "command-too-long": 400,
  "invalid-command": 400,
  "too-many-items": 400,
  "invalid-main-class": 400,
  "invalid-module-rel": 400,
  "invalid-java-version": 400,
  "bad-dir": 400,
  "cwd-not-workspace": 403,
  "workspace-not-trusted": 403,
  "outside": 403,
  "request-not-trusted": 403,
  "unsupported-platform": 400,
  "too-large": 413,
  "not-found": 404,
};

async function isDirectory(dir) {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function isInsideReal(base, target) {
  try {
    const realBase = await fs.realpath(base);
    const realTarget = await fs.realpath(target);
    const rel = path.relative(realBase, realTarget);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

async function cwdAllowed(gate, cwd, res) {
  const verdict = gate === undefined ? { ok: false, error: "workspace-not-trusted" } : await gate.check(cwd);
  if (!verdict.ok) {
    json(res, verdict.error === "cwd-required" ? 400 : 403, { error: verdict.error });
    return false;
  }
  return true;
}

async function parseJson(ctx, req, res, peer) {
  return parseJsonBody(req, res, {
    limit: MAX_BODY,
    fence: (r, w) => applyTrustDecision(r, w, ctx, json, peer),
  });
}

async function dispatch(ctx, req, res, gate, peer) {
  let url;
  try {
    url = new URL(req.url || "/", "http://127.0.0.1");
  } catch {
    json(res, 400, { error: "bad-request" });
    return;
  }
  const route = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) || "/" : url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Cache-Control": "no-store" });
    res.end();
    return;
  }

  const body = await parseJson(ctx, req, res, peer);
  if (!body) return;

  const cwd = typeof body.cwd === "string" ? body.cwd : "";
  if (!(await cwdAllowed(gate, cwd, res))) return;
  if (!(await isDirectory(cwd))) {
    json(res, 400, { error: "bad-dir" });
    return;
  }

  try {
    if (route === "/detect") {
      const apps = await detectWorkspaceApps(cwd);
      const statuses = await getStatuses(cwd, apps.map((a) => a.id));
      json(res, 200, { apps, statuses, platformSupported: isPlatformSupported() });
      return;
    }

    if (route === "/status") {
      const appIds = Array.isArray(body.appIds)
        ? body.appIds.filter((id) => typeof id === "string" && id !== "").slice(0, 100)
        : [];
      const statuses = await getStatuses(cwd, appIds);
      json(res, 200, { statuses });
      return;
    }

    if (route === "/start" || route === "/restart") {
      if (Array.isArray(body.items) && body.items.length > MAX_ITEMS) {
        json(res, 400, { error: "too-many-items" });
        return;
      }
      const items = Array.isArray(body.items) && body.items.length > 0
        ? body.items
        : [{
            appId: body.appId,
            appDir: body.appDir,
            command: body.command,
            defaultCommand: body.defaultCommand,
            fastSpring: body.fastSpring,
            appType: body.appType,
            label: body.label,
            mainClass: body.mainClass,
            moduleRel: body.moduleRel,
            javaVersion: body.javaVersion,
          }];

      const validated = [];
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i] || {};
        const command = typeof item.command === "string" ? item.command : "";
        if (!command.trim()) {
          json(res, 400, { error: "command-required" });
          return;
        }
        if (command.length > MAX_COMMAND_LENGTH) {
          json(res, 400, { error: "command-too-long" });
          return;
        }
        if (COMMAND_CONTROL_RE.test(command)) {
          json(res, 400, { error: "invalid-command" });
          return;
        }
        const appDir = typeof item.appDir === "string" && item.appDir.trim() ? item.appDir : cwd;
        if (!(await isInsideReal(cwd, appDir))) {
          json(res, 403, { error: "outside" });
          return;
        }
        if (!(await isDirectory(appDir))) {
          json(res, 400, { error: "bad-dir" });
          return;
        }
        let mainClass = "";
        if (item.mainClass !== undefined && item.mainClass !== null && item.mainClass !== "") {
          if (typeof item.mainClass !== "string" || !MAIN_CLASS_RE.test(item.mainClass)) {
            json(res, 400, { error: "invalid-main-class" });
            return;
          }
          mainClass = item.mainClass;
        }
        let moduleRel = ".";
        if (item.moduleRel !== undefined && item.moduleRel !== null && item.moduleRel !== "") {
          if (typeof item.moduleRel !== "string" || !(await validateModuleRel(item.moduleRel, appDir))) {
            json(res, 400, { error: "invalid-module-rel" });
            return;
          }
          moduleRel = item.moduleRel;
        }
        let javaVersion = "";
        if (item.javaVersion !== undefined && item.javaVersion !== null && item.javaVersion !== "") {
          if (typeof item.javaVersion !== "string" || !JAVA_VERSION_RE.test(item.javaVersion)) {
            json(res, 400, { error: "invalid-java-version" });
            return;
          }
          javaVersion = item.javaVersion;
        }
        const rawAppId = typeof item.appId === "string" ? item.appId.trim() : "";
        validated.push({
          cwd,
          appId: rawAppId || ".",
          appDir,
          command,
          defaultCommand: typeof item.defaultCommand === "string" ? item.defaultCommand : "",
          fastSpring: typeof item.fastSpring === "boolean" ? item.fastSpring : undefined,
          appType: typeof item.appType === "string" ? item.appType : "",
          label: typeof item.label === "string" ? item.label : "",
          mainClass,
          moduleRel,
          javaVersion,
        });
      }

      const fn = route === "/restart" ? restartApp : startApp;
      const results = [];
      let warning = "";
      for (let i = 0; i < validated.length; i += 1) {
        const resItem = await fn(validated[i]);
        if (resItem.warning && !warning) warning = resItem.warning;
        results.push(resItem);
        // Tiny pause between tabs so macOS Terminal Cmd+T doesn't race
        if (i < validated.length - 1) await new Promise((r) => setTimeout(r, 250));
      }
      const statuses = await getStatuses(cwd, validated.map((it) => it.appId).filter(Boolean));
      json(res, 200, { results, warning, statuses });
      return;
    }

    if (route === "/stop") {
      const appIds = Array.isArray(body.appIds)
        ? body.appIds.filter((x) => typeof x === "string" && x)
        : (typeof body.appId === "string" && body.appId ? [body.appId] : []);
      const results = await stopApps(cwd, appIds);
      const statuses = await getStatuses(cwd, appIds);
      json(res, 200, { results, statuses });
      return;
    }

    json(res, 404, { error: "not-found" });
  } catch (error) {
    const code = error && typeof error.message === "string" && STATUS_BY_CODE[error.message] ? error.message : "";
    if (code) {
      const payload = { error: code };
      if (error.detail) payload.detail = error.detail;
      json(res, STATUS_BY_CODE[code], payload);
      return;
    }
    json(res, 500, { error: safeMessage(error) });
  }
}

export function apply(ctx, gate) {
  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(() => {
      const handler = (req, res, peer) => dispatch(ctx, req, res, gate, peer);
      const dispose = webCtx.webServer.register({
        kind: "prefix",
        path: PREFIX,
        handler,
      });
      return () => {
        try { dispose(); } catch {}
      };
    }, "dsh-run: routes");
  });
}
