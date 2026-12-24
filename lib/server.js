import fs from "node:fs/promises";
import path from "node:path";
import { connectionFence, json, parseJson as parseJsonBody, safeMessage } from "./http.js";
import { applyTrustDecision } from "./request-trust.js";
import { detectWorkspaceApps } from "./detect.js";
import { getStatuses, restartApp, startApp, stopApps } from "./terminal.js";

export const PREFIX = "/plugins/dsh-run";
const MAX_BODY = 64 * 1024;

const STATUS_BY_CODE = {
  "cwd-required": 400,
  "command-required": 400,
  "bad-dir": 400,
  "cwd-not-workspace": 403,
  "outside": 403,
  "request-not-trusted": 403,
  "unsupported-platform": 400,
  "too-large": 413,
  "not-found": 404,
};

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
  const verdict = gate === undefined ? { ok: true } : await gate.check(cwd);
  if (!verdict.ok) {
    json(res, verdict.error === "cwd-required" ? 400 : 403, { error: verdict.error });
    return false;
  }
  return true;
}

async function parseJson(ctx, req, res) {
  return parseJsonBody(req, res, {
    limit: MAX_BODY,
    fence: (r, w) => applyTrustDecision(r, w, ctx, json),
  });
}

async function dispatch(ctx, req, res, gate) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const route = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) || "/" : url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Cache-Control": "no-store" });
    res.end();
    return;
  }

  if (connectionFence(ctx, req) === false) {
    json(res, 403, { error: "request-not-trusted" });
    return;
  }

  const body = await parseJson(ctx, req, res);
  if (!body) return;

  const cwd = typeof body.cwd === "string" ? body.cwd : "";
  if (!(await cwdAllowed(gate, cwd, res))) return;

  try {
    if (route === "/detect") {
      const apps = await detectWorkspaceApps(cwd);
      const statuses = await getStatuses(cwd, apps.map((a) => a.id));
      json(res, 200, { apps, statuses });
      return;
    }

    if (route === "/status") {
      const appIds = Array.isArray(body.appIds) ? body.appIds : [];
      const statuses = await getStatuses(cwd, appIds);
      json(res, 200, { statuses });
      return;
    }

    if (route === "/start" || route === "/restart") {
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

      const fn = route === "/restart" ? restartApp : startApp;
      const results = [];
      let warning = "";
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i] || {};
        const command = typeof item.command === "string" ? item.command : "";
        const appDir = typeof item.appDir === "string" && item.appDir.trim() ? item.appDir : cwd;
        if (!(await isInsideReal(cwd, appDir))) {
          json(res, 403, { error: "outside" });
          return;
        }
        const resItem = await fn({
          cwd,
          appId: typeof item.appId === "string" ? item.appId : "",
          appDir,
          command,
          defaultCommand: typeof item.defaultCommand === "string" ? item.defaultCommand : "",
          fastSpring: typeof item.fastSpring === "boolean" ? item.fastSpring : undefined,
          appType: typeof item.appType === "string" ? item.appType : "",
          label: typeof item.label === "string" ? item.label : "",
          mainClass: typeof item.mainClass === "string" ? item.mainClass : "",
          moduleRel: typeof item.moduleRel === "string" ? item.moduleRel : ".",
          javaVersion: typeof item.javaVersion === "string" ? item.javaVersion : "",
        });
        if (resItem.warning && !warning) warning = resItem.warning;
        results.push(resItem);
        // Tiny pause between tabs so macOS Terminal Cmd+T doesn't race
        if (i < items.length - 1) await new Promise((r) => setTimeout(r, 250));
      }
      const statuses = await getStatuses(cwd, items.map((it) => it && it.appId).filter(Boolean));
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
      const handler = (req, res) => dispatch(ctx, req, res, gate);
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
