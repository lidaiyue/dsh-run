import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import { detectWorkspaceApps } from "../lib/detect.js";
import {
  STATE_DIR,
  appleScriptString,
  buildAppleScript,
  buildFastSpringBody,
  buildFastSpringBodyWin,
  buildRunnerScript,
  buildWindowsRunnerScript,
  buildWindowsTerminalArgs,
  cmdQuote,
  ensureSafeStateDir,
  escapeWtArg,
  getStatus,
  isExistingSafeStateDir,
  isExpectedRunnerCommand,
  isOwnedRunnerPid,
  isPidAlive,
  isPlatformSupported,
  killTree,
  parseProcessTree,
  psQuote,
  shellQuote,
  shouldUseFastSpring,
  stopApp,
  stripControlChars,
} from "../lib/terminal.js";
import { apply as applyServer } from "../lib/server.js";
import { createWorkspaceGate } from "../lib/trust.js";
import { connectionVerdict, requestTrustDecision } from "../lib/request-trust.js";
import { connectionFence, json, parseJson, safeMessage } from "../lib/http.js";

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dsh-run-test-"));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("detects Spring Boot Maven project", async () => {
  await withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, "pom.xml"), "<project><artifactId>spring-boot-starter-web</artifactId></project>");
    const apps = await detectWorkspaceApps(dir);
    assert.equal(apps.length, 1);
    assert.equal(apps[0].type, "spring-maven");
    assert.equal(apps[0].command, "mvn spring-boot:run -Dmaven.test.skip=true");
  });
});

test("detects Node.js pnpm dev project", async () => {
  await withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
    await fs.writeFile(path.join(dir, "pnpm-lock.yaml"), "");
    const apps = await detectWorkspaceApps(dir);
    assert.equal(apps.length, 1);
    assert.equal(apps[0].type, "node");
    assert.equal(apps[0].command, "pnpm dev");
  });
});

test("detects immediate subdirectory apps when root has none", async () => {
  await withTempDir(async (dir) => {
    await fs.mkdir(path.join(dir, "api"));
    await fs.writeFile(path.join(dir, "api", "go.mod"), "module example.com/api\n");
    await fs.mkdir(path.join(dir, "web"));
    await fs.writeFile(path.join(dir, "web", "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }));
    const apps = await detectWorkspaceApps(dir);
    assert.equal(apps.length, 2);
    const types = apps.map((a) => a.type).sort();
    assert.deepEqual(types, ["go", "node"]);
  });
});

test("detects multi-module Maven Spring Boot runnable modules", async () => {
  await withTempDir(async (dir) => {
    await fs.writeFile(
      path.join(dir, "pom.xml"),
      `<project>
        <packaging>pom</packaging>
        <properties><spring.boot.version>3.0.2</spring.boot.version></properties>
        <modules><module>api</module><module>common</module></modules>
        <build><plugins><plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build>
      </project>`
    );
    await fs.mkdir(path.join(dir, "api", "src", "main", "java", "com", "demo"), { recursive: true });
    await fs.writeFile(path.join(dir, "api", "pom.xml"), "<project><artifactId>demo-api</artifactId></project>");
    await fs.writeFile(path.join(dir, "api", "src", "main", "java", "com", "demo", "App.java"), "@SpringBootApplication\npublic class App {}");
    await fs.mkdir(path.join(dir, "common"), { recursive: true });
    await fs.writeFile(path.join(dir, "common", "pom.xml"), "<project><artifactId>demo-common</artifactId></project>");
    const apps = await detectWorkspaceApps(dir);
    assert.equal(apps.length, 1);
    assert.equal(apps[0].name, "Spring Boot (demo-api)");
    assert.match(apps[0].command, /mvn -pl api -am install -Dmaven\.test\.skip=true && mvn -pl api org\.springframework\.boot:spring-boot-maven-plugin:3\.0\.2:run -Dmaven\.test\.skip=true$/);
  });
});

test("escapes shell and AppleScript strings safely", () => {
  assert.equal(shellQuote("it's a test"), "'it'\\''s a test'");
  assert.equal(appleScriptString('say "hi" \\ bye'), '"say \\"hi\\" \\\\ bye"');
  assert.equal(appleScriptString("a\nb\rc"), '"a" & linefeed & "b" & return & "c"');
  const script = buildAppleScript("sh '/tmp/a.sh'", "/dev/ttys001");
  assert.match(script, /keystroke "t" using command down/);
  assert.match(script, /window-fallback:/);
  assert.match(script, /if \(tty of _t\) is "\/dev\/ttys001" and \(busy of _t\) is false then/);
  const runner = buildRunnerScript({ appDir: "/tmp/my app", command: "npm run dev", label: "web", pidFile: "/tmp/a.pid" });
  assert.match(runner, /cd '\/tmp\/my app'/);
  assert.match(runner, /PID_FILE='\/tmp\/a\.pid'/);
  assert.match(runner, /trap 'rm -f "\$PID_FILE"' EXIT/);
});

test("shouldUseFastSpring respects customized commands and explicit flag", () => {
  const base = {
    appType: "spring-maven",
    mainClass: "com.demo.App",
    defaultCommand: "mvn spring-boot:run -Dmaven.test.skip=true",
  };
  assert.equal(shouldUseFastSpring({ ...base, command: base.defaultCommand }), true);
  assert.equal(
    shouldUseFastSpring({ ...base, command: "mvn spring-boot:run -Dspring-boot.run.profiles=dev" }),
    false,
  );
  assert.equal(
    shouldUseFastSpring({ ...base, command: base.defaultCommand, fastSpring: false }),
    false,
  );
  assert.equal(
    shouldUseFastSpring({ ...base, command: "custom-cmd", fastSpring: true }),
    true,
  );
});

test("parseProcessTree returns multi-level descendants bottom-up", () => {
  const psOutput = [
    "  100    1",
    "  101  100",
    "  102  101",
    "  103  101",
    "  104  100",
    "  200    1",
  ].join("\n");
  assert.deepEqual(parseProcessTree(psOutput, 100), [102, 103, 101, 104]);
});

test("killTree terminates nested grandchild processes", async () => {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const { spawn } = require("node:child_process");
       const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
       process.stdout.write(String(gc.pid) + "\\n");
       setInterval(() => {}, 10000);`,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  let grandchildPid = 0;
  try {
    grandchildPid = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("timeout waiting for grandchild pid")), 5000);
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("\n")) {
          clearTimeout(timer);
          resolve(Number.parseInt(buf.trim(), 10));
        }
      });
    });
    assert.ok(isPidAlive(child.pid));
    assert.ok(isPidAlive(grandchildPid));
    await killTree(child.pid, "TERM");
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && (isPidAlive(child.pid) || isPidAlive(grandchildPid))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(isPidAlive(child.pid), false);
    assert.equal(isPidAlive(grandchildPid), false);
  } finally {
    try { if (grandchildPid > 0) process.kill(grandchildPid, "SIGKILL"); } catch {}
    try { child.kill("SIGKILL"); } catch {}
  }
});

test("server rejects symlinked appDir escaping workspace", async () => {
  await withTempDir(async (workspace) => {
    await withTempDir(async (outside) => {
      const linkDir = path.join(workspace, "escape-link");
      await fs.symlink(outside, linkDir);
      let handler = null;
      const ctx = {
        inject(_names, cb) {
          cb({
            effect(fn) { fn(); },
            webServer: { register(route) { handler = route.handler; return () => {}; } },
          });
        },
      };
      applyServer(ctx, { check: async () => ({ ok: true }) });
      const res = await new Promise((resolve) => {
        const req = Readable.from([Buffer.from(JSON.stringify({ cwd: workspace, appDir: linkDir, command: "echo hi" }))]);
        req.method = "POST";
        req.url = "/plugins/dsh-run/start";
        req.socket = { remoteAddress: "127.0.0.1" };
        req.headers = {
          "content-type": "application/json",
          host: "127.0.0.1:3000",
          origin: "http://127.0.0.1:3000",
          "sec-fetch-site": "same-origin",
        };
        const chunks = [];
        const reply = {
          writableEnded: false,
          writeHead(status) { this.status = status; },
          end(buf) {
            this.writableEnded = true;
            chunks.push(Buffer.from(buf || ""));
            resolve({ status: this.status, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") });
          },
        };
        handler(req, reply);
      });
      assert.equal(res.status, 403);
      assert.equal(res.body.error, "outside");
    });
  });
});

test("client bundle persists custom commands and supports zh/en translations", async () => {
  const vm = await import("node:vm");
  const code = await fs.readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  const store = new Map();
  let loadedMod = null;
  const sandbox = {
    window: {
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); },
      },
      __ModuleLoader__: {
        load(spec) {
          loadedMod = spec.factory((name) => {
            if (name === "react") return { createElement: () => null, useState: () => [null, () => {}], useRef: () => ({}), useEffect: () => {}, useCallback: (f) => f };
            return {};
          });
        },
      },
    },
  };
  vm.runInNewContext(code, sandbox);
  assert.ok(loadedMod);
  loadedMod.saveCommandOverride("/ws/demo", "api", "mvn spring-boot:run -Dspring-boot.run.profiles=dev", "mvn spring-boot:run");
  assert.deepEqual({ ...loadedMod.loadSavedCommands("/ws/demo") }, {
    api: "mvn spring-boot:run -Dspring-boot.run.profiles=dev",
  });
  // Resetting back to default clears the persisted override.
  loadedMod.saveCommandOverride("/ws/demo", "api", "mvn spring-boot:run", "mvn spring-boot:run");
  assert.deepEqual({ ...loadedMod.loadSavedCommands("/ws/demo") }, {});
  assert.equal(loadedMod.translate("zh", "resetDefault"), "恢复默认");
  assert.equal(loadedMod.translate("en", "resetDefault"), "Reset");
  assert.equal(loadedMod.translate("en", "runningCount", { n: 2 }), "2 running");
});

function makeServerHarness({ gate, connection } = {}) {
  let handler = null;
  const ctx = {
    get(key) {
      if (key === "connection") return connection;
      return undefined;
    },
    inject(_names, cb) {
      cb({
        effect(fn) { fn(); },
        webServer: { register(route) { handler = route.handler; return () => {}; } },
      });
    },
  };
  applyServer(ctx, gate);
  return async function post(route, payload, extraHeaders = {}) {
    return new Promise((resolve) => {
      const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
      req.method = "POST";
      req.url = `/plugins/dsh-run${route}`;
      req.socket = { remoteAddress: "127.0.0.1" };
      req.headers = {
        "content-type": "application/json",
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
        "sec-fetch-site": "same-origin",
        ...extraHeaders,
      };
      const chunks = [];
      const reply = {
        writableEnded: false,
        status: 0,
        headers: {},
        writeHead(status, headers = {}) {
          this.status = status;
          this.headers = headers;
        },
        end(buf) {
          this.writableEnded = true;
          chunks.push(Buffer.from(buf || ""));
          const text = Buffer.concat(chunks).toString();
          let body = text;
          try { body = JSON.parse(text || "{}"); } catch {}
          resolve({ status: this.status, headers: this.headers, body, text });
        },
      };
      handler(req, reply);
    });
  };
}

test("pom.xml rejects spring.boot.version shell injection and escapes extractTag regex", async () => {
  await withTempDir(async (dir) => {
    await fs.writeFile(
      path.join(dir, "pom.xml"),
      `<project>
        <packaging>pom</packaging>
        <properties>
          <spring.boot.version>3.0.2; touch /tmp/pwn</spring.boot.version>
          <javaXversion>11</javaXversion>
        </properties>
        <modules><module>api</module></modules>
        <build><plugins><plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build>
      </project>`,
    );
    await fs.mkdir(path.join(dir, "api", "src", "main", "java", "com", "demo"), { recursive: true });
    await fs.writeFile(path.join(dir, "api", "pom.xml"), "<project><artifactId>demo-api</artifactId></project>");
    await fs.writeFile(path.join(dir, "api", "src", "main", "java", "com", "demo", "App.java"), "@SpringBootApplication\npublic class App {}");
    const apps = await detectWorkspaceApps(dir);
    assert.equal(apps.length, 1);
    assert.doesNotMatch(apps[0].command, /touch \/tmp\/pwn/);
    assert.match(apps[0].command, /mvn -pl api spring-boot:run -Dmaven\.test\.skip=true$/);
    // <javaXversion> must NOT match java.version
    assert.equal(apps[0].javaVersion, undefined);
  });
});

test("pom.xml rejects <module> path traversal, symlinks outside reactor, and shell-quotes unsafe module names", async () => {
  await withTempDir(async (parent) => {
    const reactor = path.join(parent, "reactor");
    const outside = path.join(parent, "outside");
    await fs.mkdir(reactor);
    await fs.mkdir(path.join(outside, "src", "main", "java", "com", "evil"), { recursive: true });
    await fs.writeFile(path.join(outside, "pom.xml"), "<project><artifactId>evil</artifactId></project>");
    await fs.writeFile(path.join(outside, "src", "main", "java", "com", "evil", "Evil.java"), "@SpringBootApplication\npublic class Evil {}");

    await fs.symlink(outside, path.join(reactor, "sym-evil"));
    const weirdMod = path.join(reactor, "api;id");
    await fs.mkdir(path.join(weirdMod, "src", "main", "java", "com", "demo"), { recursive: true });
    await fs.writeFile(path.join(weirdMod, "pom.xml"), "<project><artifactId>weird-api</artifactId></project>");
    await fs.writeFile(path.join(weirdMod, "src", "main", "java", "com", "demo", "App.java"), "@SpringBootApplication\npublic class App {}");

    await fs.writeFile(
      path.join(reactor, "pom.xml"),
      `<project>
        <packaging>pom</packaging>
        <modules>
          <module>../outside</module>
          <module>${outside}</module>
          <module>sym-evil</module>
          <module>api;id</module>
        </modules>
      </project>`,
    );

    const apps = await detectWorkspaceApps(reactor);
    assert.equal(apps.length, 1);
    assert.equal(apps[0].name, "Spring Boot (weird-api)");
    assert.match(apps[0].command, /mvn -pl 'api;id' -am install/);
  });
});

test("server rejects invalid fastSpring params, too-many-items, and oversized commands", async () => {
  await withTempDir(async (workspace) => {
    await withTempDir(async (outside) => {
      await fs.symlink(outside, path.join(workspace, "sym-mod"));
      const post = makeServerHarness({ gate: { check: async () => ({ ok: true }) } });

      // Invalid mainClass variants
      for (const badMain of ["-agentlib:jdwp", "@argfile", "com.demo.App; id", "123Bad"]) {
        const res = await post("/start", { cwd: workspace, command: "mvn spring-boot:run", mainClass: badMain });
        assert.equal(res.status, 400, `mainClass=${badMain}`);
        assert.equal(res.body.error, "invalid-main-class");
      }

      // Invalid moduleRel variants
      for (const badMod of ["../outside", "/etc", "a/../../b", "api\x00x", "sym-mod"]) {
        const res = await post("/restart", { cwd: workspace, command: "mvn spring-boot:run", moduleRel: badMod });
        assert.equal(res.status, 400, `moduleRel=${badMod}`);
        assert.equal(res.body.error, "invalid-module-rel");
      }

      // Invalid javaVersion variants
      for (const badVer of ["17;id", "1.8.0_202", "999", "abc"]) {
        const res = await post("/start", { cwd: workspace, command: "mvn spring-boot:run", javaVersion: badVer });
        assert.equal(res.status, 400, `javaVersion=${badVer}`);
        assert.equal(res.body.error, "invalid-java-version");
      }

      // Too many items (> 10)
      const items = Array.from({ length: 11 }, (_, i) => ({ appId: `a${i}`, command: "echo hi" }));
      const tooMany = await post("/start", { cwd: workspace, items });
      assert.equal(tooMany.status, 400);
      assert.equal(tooMany.body.error, "too-many-items");

      // Command > 4096 chars
      const tooLong = await post("/start", { cwd: workspace, command: "a".repeat(4097) });
      assert.equal(tooLong.status, 400);
      assert.equal(tooLong.body.error, "command-too-long");
    });
  });

  // Defense-in-depth in buildFastSpringBody
  assert.throws(() => buildFastSpringBody({ appDir: "/tmp", mainClass: "-jar", cpFile: "/tmp/c", stampFile: "/tmp/s" }), /invalid-main-class/);
  assert.throws(() => buildFastSpringBody({ appDir: "/tmp", mainClass: "com.App", moduleRel: "../x", cpFile: "/tmp/c", stampFile: "/tmp/s" }), /invalid-module-rel/);
  assert.throws(() => buildFastSpringBody({ appDir: "/tmp", mainClass: "com.App", javaVersion: "17;id", cpFile: "/tmp/c", stampFile: "/tmp/s" }), /invalid-java-version/);
});

test("ANSI/OSC control characters are stripped from title, displayCmd, and AppleScript tabTitle", () => {
  assert.equal(stripControlChars("ok\x1b]52;c;ZGF0YQ==\x07\x9b31m\r\nend"), "ok]52;c;ZGF0YQ==31mend");
  const runner = buildRunnerScript({
    appDir: "/tmp/app",
    command: "echo \x1b[31mhi\x07",
    label: "web\x07\x1b]52;c;bad\x07\x9d",
    pidFile: "/tmp/a.pid",
  });
  // No raw BEL/ESC/C1 inside the single-quoted title/displayCmd arguments
  const titleLine = runner.split("\n").find((l) => l.includes("\\033]0;%s\\007"));
  assert.ok(titleLine);
  assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(titleLine), false);
  const displayLine = runner.split("\n").find((l) => l.includes("\\033[90m$ %s"));
  assert.ok(displayLine);
  assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(displayLine), false);

  const as = buildAppleScript("sh '/tmp/a.sh'", "/dev/ttys001\x07", "app\x1b[31m\x07title");
  assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(as), false);
});

test("PID-reuse safety: no meta.pid fallback, unrelated live PID not killed, EPERM returns false, symlink STATE_DIR rejected", async () => {
  // EPERM must return false in isPidAlive
  const origKill = process.kill;
  try {
    process.kill = () => {
      const err = new Error("EPERM");
      err.code = "EPERM";
      throw err;
    };
    assert.equal(isPidAlive(1), false);
  } finally {
    process.kill = origKill;
  }

  assert.equal(isExpectedRunnerCommand("sh /tmp/dsh-run-501/abc.sh", "/tmp/dsh-run-501/abc.sh"), true);
  assert.equal(isExpectedRunnerCommand("node /unrelated/server.js", "/tmp/dsh-run-501/abc.sh"), false);

  // State dir safety rejects symlink
  await withTempDir(async (dir) => {
    const real = path.join(dir, "real");
    const link = path.join(dir, "link");
    await fs.mkdir(real, { mode: 0o700 });
    await fs.symlink(real, link);
    await assert.rejects(() => ensureSafeStateDir(link), /unsafe-state-dir/);
  });

  // Meta fallback and PID reuse check with current node process PID (must NOT be reported running or killed!)
  await withTempDir(async (cwd) => {
    const appId = "pid-reuse-test";
    await ensureSafeStateDir(STATE_DIR);
    const key = crypto.createHash("sha256").update(path.resolve(cwd) + "\0" + appId).digest("hex").slice(0, 16);
    const metaFile = path.join(STATE_DIR, `${key}.json`);
    const pidFile = path.join(STATE_DIR, `${key}.pid`);
    try {
      // 1. pidFile absent, meta.pid set to our own live PID -> must NOT fall back to meta.pid
      await fs.writeFile(metaFile, JSON.stringify({ appId, pid: process.pid, cwd: path.resolve(cwd) }), { mode: 0o600 });
      try { await fs.unlink(pidFile); } catch {}
      const st1 = await getStatus(cwd, appId);
      assert.equal(st1.running, false);
      assert.equal(st1.pid, null);
      const updatedMeta = JSON.parse(await fs.readFile(metaFile, "utf8"));
      assert.equal(updatedMeta.pid, null);

      // 2. pidFile points to our own live PID (simulating OS PID reuse for an unrelated process)
      await fs.writeFile(pidFile, `${process.pid}\n`, { mode: 0o600 });
      const st2 = await getStatus(cwd, appId);
      assert.equal(st2.running, false);
      assert.equal(st2.pid, null);

      const stopRes = await stopApp(cwd, appId);
      assert.equal(stopRes.stopped, false);
      assert.equal(stopRes.alreadyStopped, true);
      // Confirm our own process is still alive (not killed)
      assert.equal(isPidAlive(process.pid), true);
    } finally {
      try { await fs.unlink(metaFile); } catch {}
      try { await fs.unlink(pidFile); } catch {}
    }
  });
});

test("trust.js reads DSH_RUN_EXTRA_ROOTS and ignores DSH_DATABASE_EXTRA_ROOTS", async () => {
  await withTempDir(async (runRoot) => {
    await withTempDir(async (dbRoot) => {
      const prevRun = process.env.DSH_RUN_EXTRA_ROOTS;
      const prevDb = process.env.DSH_DATABASE_EXTRA_ROOTS;
      const prevIdea = process.env.DSH_IDEA_EXTRA_ROOTS;
      try {
        process.env.DSH_RUN_EXTRA_ROOTS = runRoot;
        process.env.DSH_DATABASE_EXTRA_ROOTS = dbRoot;
        delete process.env.DSH_IDEA_EXTRA_ROOTS;
        const gate = createWorkspaceGate({ get: () => undefined });
        assert.deepEqual(await gate.check(runRoot), { ok: true });
        assert.deepEqual(await gate.check(dbRoot), { ok: false, error: "cwd-not-workspace" });
      } finally {
        if (prevRun === undefined) delete process.env.DSH_RUN_EXTRA_ROOTS;
        else process.env.DSH_RUN_EXTRA_ROOTS = prevRun;
        if (prevDb === undefined) delete process.env.DSH_DATABASE_EXTRA_ROOTS;
        else process.env.DSH_DATABASE_EXTRA_ROOTS = prevDb;
        if (prevIdea === undefined) delete process.env.DSH_IDEA_EXTRA_ROOTS;
        else process.env.DSH_IDEA_EXTRA_ROOTS = prevIdea;
      }
    });
  });
});

test("server preserves 401 from connection.admit and fails closed when gate is undefined", async () => {
  await withTempDir(async (workspace) => {
    const post401 = makeServerHarness({
      gate: { check: async () => ({ ok: true }) },
      connection: { admit: () => ({ rejection: 401 }) },
    });
    const res401 = await post401("/detect", { cwd: workspace });
    assert.equal(res401.status, 401);

    const postNoGate = makeServerHarness({ gate: undefined });
    const resNoGate = await postNoGate("/detect", { cwd: workspace });
    assert.equal(resNoGate.status, 403);
    assert.equal(resNoGate.body.error, "workspace-not-trusted");
  });
});

test("request-trust.js fails closed on invalid/thenable/throwing connection.admit", () => {
  const req = {
    headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin" },
    socket: { remoteAddress: "127.0.0.1" },
  };
  assert.deepEqual(connectionVerdict({ admit: () => null }, req), { status: 403 });
  assert.deepEqual(connectionVerdict({ admit: () => undefined }, req), { status: 403 });
  assert.deepEqual(connectionVerdict({ admit: () => false }, req), { status: 403 });
  assert.deepEqual(connectionVerdict({ admit: () => Promise.resolve({}) }, req), { status: 403 });
  assert.equal(connectionVerdict({ admit: () => ({ peer: "ok" }) }, req), true);
  assert.deepEqual(connectionVerdict({ admit: () => ({ rejection: 401 }) }, req), { status: 401 });

  const throwingCtx = {
    get(key) {
      if (key === "connection") return { admit() { throw new Error("boom"); } };
      return undefined;
    },
  };
  assert.deepEqual(requestTrustDecision(req, throwingCtx), { status: 403 });
});

test("http.js redacts prefixed secrets and sets X-Content-Type-Options: nosniff", async () => {
  const redacted = safeMessage(new Error("connect failed db_password=supersecret my_api_key:tok123"));
  assert.doesNotMatch(redacted, /supersecret/);
  assert.doesNotMatch(redacted, /tok123/);
  assert.match(redacted, /db_password=\[redacted\]/);
  assert.match(redacted, /my_api_key=\[redacted\]/);

  let hdrs = {};
  json({ writeHead(_s, h) { hdrs = h; }, end() {} }, 200, { ok: true });
  assert.equal(hdrs["X-Content-Type-Options"], "nosniff");

  // 413 response also sets nosniff
  const req = Readable.from([Buffer.from("x".repeat(64))]);
  req.method = "POST";
  req.headers = { "content-type": "application/json" };
  req.destroy = () => {};
  let res413Headers = {};
  let res413Status = 0;
  const res413 = {
    writableEnded: false,
    writeHead(s, h) { res413Status = s; res413Headers = h; },
    end(_b, cb) { this.writableEnded = true; if (cb) cb(); },
  };
  const parsed = await parseJson(req, res413, { limit: 16 });
  assert.equal(parsed, null);
  assert.equal(res413Status, 413);
  assert.equal(res413Headers["X-Content-Type-Options"], "nosniff");
});

test("client registers slot via ctx.effect with order -12 and cleans up on dispose", async () => {
  const vm = await import("node:vm");
  const code = await fs.readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  let loadedMod = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          loadedMod = spec.factory((name) => {
            if (name === "react") {
              return {
                createElement: () => null,
                useState: (init) => [typeof init === "function" ? init() : init, () => {}],
                useRef: (init) => ({ current: init }),
                useEffect: () => {},
                useCallback: (f) => f,
              };
            }
            return {};
          });
        },
      },
    },
  };
  vm.runInNewContext(code, sandbox);
  assert.ok(loadedMod);

  let disposed = false;
  let registeredMeta = null;
  const cleanups = [];
  const slots = {
    inject(slotName, fn) {
      assert.equal(slotName, "conversation.session.header.utilities");
      fn();
      return () => { disposed = true; };
    },
    register(meta, _comp) {
      registeredMeta = meta;
    },
  };
  const ctx = {
    get(key) {
      if (key === "slots") return slots;
      return undefined;
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") cleanups.push(cleanup);
    },
  };

  loadedMod.apply(ctx);
  assert.ok(registeredMeta);
  assert.equal(registeredMeta.id, "dsh-run");
  assert.equal(registeredMeta.order, -12);
  assert.equal(cleanups.length, 1);
  assert.equal(disposed, false);
  cleanups[0]();
  assert.equal(disposed, true);
  assert.match(code, /credentials:\s*"include"/);
});

test("trust.js fails closed even when DSH_IDEA_OPEN_CWD=1", async () => {
  await withTempDir(async (dir) => {
    const prevOpen = process.env.DSH_IDEA_OPEN_CWD;
    const prevRun = process.env.DSH_RUN_EXTRA_ROOTS;
    const prevIdea = process.env.DSH_IDEA_EXTRA_ROOTS;
    try {
      process.env.DSH_IDEA_OPEN_CWD = "1";
      delete process.env.DSH_RUN_EXTRA_ROOTS;
      delete process.env.DSH_IDEA_EXTRA_ROOTS;
      const warnings = [];
      const gate = createWorkspaceGate({ get: () => undefined }, (m) => warnings.push(m));
      assert.deepEqual(await gate.check(dir), { ok: false, error: "cwd-not-workspace" });
      assert.equal(warnings.length, 1);
      assert.doesNotMatch(warnings[0], /DSH_IDEA_OPEN_CWD/);
    } finally {
      if (prevOpen === undefined) delete process.env.DSH_IDEA_OPEN_CWD;
      else process.env.DSH_IDEA_OPEN_CWD = prevOpen;
      if (prevRun === undefined) delete process.env.DSH_RUN_EXTRA_ROOTS;
      else process.env.DSH_RUN_EXTRA_ROOTS = prevRun;
      if (prevIdea === undefined) delete process.env.DSH_IDEA_EXTRA_ROOTS;
      else process.env.DSH_IDEA_EXTRA_ROOTS = prevIdea;
    }
  });
});

test("shouldUseFastSpring requires matching non-empty defaultCommand or explicit fastSpring=true", () => {
  assert.equal(
    shouldUseFastSpring({
      appType: "spring-maven",
      mainClass: "com.demo.App",
      command: "mvn spring-boot:run",
      defaultCommand: "",
    }),
    false,
  );
  assert.equal(
    shouldUseFastSpring({
      appType: "spring-maven",
      mainClass: "com.demo.App",
      command: "./mvnw spring-boot:run",
    }),
    false,
  );
  assert.equal(
    shouldUseFastSpring({
      appType: "spring-maven",
      mainClass: "com.demo.App",
      command: "mvn spring-boot:run -Pdev",
      defaultCommand: "mvn spring-boot:run",
    }),
    false,
  );
  assert.equal(
    shouldUseFastSpring({
      appType: "spring-maven",
      mainClass: "com.demo.App",
      command: "mvn spring-boot:run",
      defaultCommand: "mvn spring-boot:run",
    }),
    true,
  );
  assert.equal(
    shouldUseFastSpring({
      appType: "spring-maven",
      mainClass: "com.demo.App",
      command: "custom",
      defaultCommand: "",
      fastSpring: true,
    }),
    true,
  );
});

test("buildFastSpringBody uses independent flags, -maxdepth 6, and online build-classpath", () => {
  const lines = buildFastSpringBody({
    appDir: "/tmp/demo",
    moduleRel: "api",
    mainClass: "com.demo.ApiApp",
    cpFile: "/tmp/demo.cp",
    stampFile: "/tmp/demo.stamp",
  });
  const body = lines.join("\n");
  assert.match(body, /NEED_SHARED=0/);
  assert.match(body, /-maxdepth 6/);
  assert.match(body, /dependency:build-classpath/);
  const cpLine = lines.find((l) => l.includes("dependency:build-classpath"));
  assert.ok(cpLine);
  assert.doesNotMatch(cpLine, /"\$MVN_BIN"\s+-o\b/);
  assert.match(body, /elif \[ "\$NEED_SHARED" = "1" \]; then[\s\S]*elif \[ "\$NEED_COMPILE" = "1" \]; then[\s\S]*else\n.*跳过 Maven/);
  assert.match(body, /-not -path '\.\/api\/src\/main\/\*'/);
});

test("isExpectedRunnerCommand matches argv token boundaries strictly", () => {
  const runner = "/tmp/dsh-run-501/abc.sh";
  assert.equal(isExpectedRunnerCommand(`sh ${runner}`, runner), true);
  assert.equal(isExpectedRunnerCommand(runner, runner), true);
  assert.equal(isExpectedRunnerCommand(`sh ${runner} --arg`, runner), true);
  assert.equal(isExpectedRunnerCommand(`sh ${runner}.bak`, runner), false);
  assert.equal(isExpectedRunnerCommand(`sh ${runner}2`, runner), false);
  assert.equal(isExpectedRunnerCommand(`sh /prefix${runner}`, runner), false);
});

test("server validates command control chars, empty command, malformed URL, and non-directory cwd/appDir", async () => {
  await withTempDir(async (workspace) => {
    const regularFile = path.join(workspace, "not-a-dir.txt");
    await fs.writeFile(regularFile, "hello");
    const post = makeServerHarness({ gate: { check: async () => ({ ok: true }) } });

    // Embedded newline / CR / NUL / ESC rejected
    for (const badCmd of ["echo ok\nwhoami", "echo ok\rwhoami", "echo ok\x00x", "echo \x1b[31mhi"]) {
      const res = await post("/start", { cwd: workspace, command: badCmd });
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badCmd)}`);
      assert.equal(res.body.error, "invalid-command");
    }

    // Empty command in batch rejected before starting anything
    const batchBad = await post("/start", {
      cwd: workspace,
      items: [
        { appId: "a", command: "echo ok" },
        { appId: "b", command: "   " },
      ],
    });
    assert.equal(batchBad.status, 400);
    assert.equal(batchBad.body.error, "command-required");

    // Non-directory cwd and appDir return 400 bad-dir
    const badCwd = await post("/detect", { cwd: regularFile });
    assert.equal(badCwd.status, 400);
    assert.equal(badCwd.body.error, "bad-dir");

    const badAppDir = await post("/start", { cwd: workspace, appDir: regularFile, command: "echo ok" });
    assert.equal(badAppDir.status, 400);
    assert.equal(badAppDir.body.error, "bad-dir");

    // Malformed req.url returns 400 bad-request instead of throwing
    let handler = null;
    applyServer(
      {
        get: () => undefined,
        inject(_names, cb) {
          cb({ effect(fn) { fn(); }, webServer: { register(r) { handler = r.handler; return () => {}; } } });
        },
      },
      { check: async () => ({ ok: true }) },
    );
    const badUrlRes = await new Promise((resolve) => {
      const req = Readable.from([]);
      req.method = "POST";
      req.url = "http://[::1";
      req.headers = {};
      const chunks = [];
      const reply = {
        writableEnded: false,
        writeHead(s) { this.status = s; },
        end(b) { this.writableEnded = true; chunks.push(Buffer.from(b || "")); resolve({ status: this.status, body: JSON.parse(Buffer.concat(chunks).toString()) }); },
      };
      handler(req, reply);
    });
    assert.equal(badUrlRes.status, 400);
    assert.equal(badUrlRes.body.error, "bad-request");
  });
});

test("startAppUnlocked rejects embedded newline/control chars and client guards Ctrl+D and runBatch", async () => {
  if (process.platform === "darwin") {
    const { startApp } = await import("../lib/terminal.js");
    await withTempDir(async (workspace) => {
      await assert.rejects(() => startApp({ cwd: workspace, command: "echo a\necho b" }), /invalid-command/);
      await assert.rejects(() => startApp({ cwd: workspace, command: "echo a\x00b" }), /invalid-command/);
    });
  }
  const clientCode = await fs.readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  assert.match(clientCode, /event\.defaultPrevented \|\| event\.repeat/);
  assert.match(clientCode, /closest\('\[contenteditable="true"\],\[role="textbox"\]'\)/);
  assert.match(clientCode, /const batchSeqRef = React\.useRef\(0\);/);
  assert.match(clientCode, /cwdRef\.current !== reqCwd/);
  assert.match(clientCode, /seq !== batchSeqRef\.current/);

  const terminalCode = await fs.readFile(new URL("../lib/terminal.js", import.meta.url), "utf8");
  assert.match(terminalCode, /error: "still-running"/);
  assert.match(terminalCode, /invalidateMetaCache\(metaFile\)/);
  assert.match(terminalCode, /const running = pid > 0 \? await isOwnedRunnerPid\(pid, runnerFile, meta\) : false;/);
});

test("isExistingSafeStateDir enforces mode 0o700", async () => {
  await withTempDir(async (dir) => {
    const safeDir = path.join(dir, "safe");
    const groupWrite = path.join(dir, "gw");
    const worldRead = path.join(dir, "wr");
    await fs.mkdir(safeDir, { mode: 0o700 });
    await fs.chmod(safeDir, 0o700);
    await fs.mkdir(groupWrite, { mode: 0o770 });
    await fs.chmod(groupWrite, 0o770);
    await fs.mkdir(worldRead, { mode: 0o755 });
    await fs.chmod(worldRead, 0o755);

    assert.equal(await isExistingSafeStateDir(safeDir), true);
    assert.equal(await isExistingSafeStateDir(groupWrite), false);
    assert.equal(await isExistingSafeStateDir(worldRead), false);
  });
});

test("transient ps errors return null and preserve pid/meta state; undefined meta.pid avoids rewrite", async () => {
  await withTempDir(async (binDir) => {
    await withTempDir(async (cwd) => {
      const fakePs = path.join(binDir, "ps");
      await fs.writeFile(fakePs, "#!/bin/sh\necho 'ps transient failure' >&2\nexit 2\n", { mode: 0o755 });
      await ensureSafeStateDir(STATE_DIR);
      const appId = "ps-fail-test";
      const key = crypto.createHash("sha256").update(path.resolve(cwd) + "\0" + appId).digest("hex").slice(0, 16);
      const metaFile = path.join(STATE_DIR, `${key}.json`);
      const pidFile = path.join(STATE_DIR, `${key}.pid`);
      const runnerFile = path.join(STATE_DIR, `${key}.sh`);
      const prevPath = process.env.PATH;
      try {
        await fs.writeFile(metaFile, JSON.stringify({ appId, pid: process.pid, runnerFile, cwd: path.resolve(cwd) }), { mode: 0o600 });
        await fs.writeFile(pidFile, `${process.pid}\n`, { mode: 0o600 });

        process.env.PATH = `${binDir}${path.delimiter}${prevPath || ""}`;
        assert.equal(await isOwnedRunnerPid(process.pid, runnerFile), null);

        const st = await getStatus(cwd, appId);
        assert.equal(st.running, false);
        assert.equal(st.pid, null);
        const metaAfterStatus = JSON.parse(await fs.readFile(metaFile, "utf8"));
        assert.equal(metaAfterStatus.pid, process.pid);

        const stopRes = await stopApp(cwd, appId);
        assert.equal(stopRes.stopped, false);
        assert.equal(stopRes.alreadyStopped, false);
        assert.equal(stopRes.error, "ps-failed");
        assert.equal(stopRes.pid, process.pid);
        assert.equal((await fs.readFile(pidFile, "utf8")).trim(), String(process.pid));
        assert.equal(JSON.parse(await fs.readFile(metaFile, "utf8")).pid, process.pid);

        // Restoring PATH: when meta.pid is undefined, getStatus must not rewrite metaFile
        process.env.PATH = prevPath;
        await fs.unlink(pidFile);
        const rawUndef = JSON.stringify({ appId, cwd: path.resolve(cwd) });
        await fs.writeFile(metaFile, rawUndef, { mode: 0o600 });
        await getStatus(cwd, appId);
        assert.equal(await fs.readFile(metaFile, "utf8"), rawUndef);
      } finally {
        process.env.PATH = prevPath;
        try { await fs.unlink(metaFile); } catch {}
        try { await fs.unlink(pidFile); } catch {}
      }
    });
  });
});

test("connectionFence fails closed when ctx.get('connection') throws", () => {
  const throwingCtx = {
    get(key) {
      if (key === "connection") throw new Error("boom");
      return undefined;
    },
  };
  assert.equal(connectionFence(throwingCtx, { headers: {} }), false);
});

test("findSpringBootMainClass still finds *Application.java beyond 300 other Java files", async () => {
  await withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, "pom.xml"), "<project><artifactId>spring-boot-starter-web</artifactId></project>");
    const pkgDir = path.join(dir, "src", "main", "java", "com", "demo");
    const appDir = path.join(dir, "src", "main", "java", "z", "boot");
    await fs.mkdir(pkgDir, { recursive: true });
    await fs.mkdir(appDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 320 }, (_, i) =>
        fs.writeFile(path.join(pkgDir, `Helper${String(i).padStart(3, "0")}.java`), `package com.demo;\npublic class Helper${i} {}\n`),
      ),
    );
    await fs.writeFile(
      path.join(appDir, "ZzzApplication.java"),
      "package z.boot;\n@SpringBootApplication\npublic class ZzzApplication {}\n",
    );
    const apps = await detectWorkspaceApps(dir);
    assert.equal(apps.length, 1);
    assert.equal(apps[0].mainClass, "z.boot.ZzzApplication");
  });
});

test("Windows platform support: isPlatformSupported, quoting, wt.exe args, and runner script", () => {
  assert.equal(isPlatformSupported("darwin"), true);
  assert.equal(isPlatformSupported("win32"), true);
  assert.equal(isPlatformSupported("linux"), false);

  assert.equal(psQuote("it's a \u2019test\u2018"), "'it''s a \u2019\u2019test\u2018\u2018'");
  assert.equal(cmdQuote('my "mod"'), '"my ""mod"""');
  assert.equal(escapeWtArg("a;b;c"), "a\\;b\\;c");

  const wtArgs = buildWindowsTerminalArgs("C:\\Users\\a;b\\Temp\\dsh-run\\abc.ps1", "web;dev\x07\x1b[31m");
  assert.deepEqual(wtArgs, [
    "-w",
    "0",
    "new-tab",
    "--title",
    "web\\;dev[31m",
    "powershell.exe",
    "-NoLogo",
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    "C:\\Users\\a\\;b\\Temp\\dsh-run\\abc.ps1",
  ]);

  const runner = buildWindowsRunnerScript({
    appDir: "C:\\work\\my app",
    command: "mvn -pl api -am install && mvn -pl api spring-boot:run",
    label: "Spring Boot\x07",
    pidFile: "C:\\Temp\\a.pid",
  });
  assert.equal(runner.startsWith("\uFEFF"), true);
  assert.match(runner, /Set-Location -LiteralPath \$appDir/);
  assert.match(runner, /\$appDir = 'C:\\work\\my app'/);
  assert.match(runner, /\$psi\.Arguments = '\/d \/s \/c "' \+ \$CommandText \+ '"'/);
  assert.match(runner, /WriteAllText\(\$pidFile, "\$PID`n", \$utf8NoBom\)/);
  assert.match(runner, /Remove-Item -LiteralPath \$pidFile -Force/);
  assert.equal(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(runner), false);
});

test("Windows fastSpring runner script uses semicolon classpath, argfile for long cp, and validates inputs", () => {
  const lines = buildFastSpringBodyWin({
    appDir: "C:\\work\\demo",
    moduleRel: "services/api",
    mainClass: "com.demo.ApiApp",
    cpFile: "C:\\Temp\\demo.cp",
    stampFile: "C:\\Temp\\demo.stamp",
    argFile: "C:\\Temp\\demo.argfile",
  });
  const body = lines.join("\n");
  assert.match(body, /\.\\mvnw\.cmd/);
  assert.match(body, /-pl "services\/api"/);
  assert.match(body, /"\$modClasses;\$cpText"/);
  assert.match(body, /dependency:build-classpath/);
  assert.match(body, /-MaxDepth 6/);
  assert.match(body, /"@' \+ \$argFile \+ '" '/);

  assert.throws(
    () => buildFastSpringBodyWin({ appDir: "C:\\work", mainClass: "-jar", cpFile: "C:\\c", stampFile: "C:\\s" }),
    /invalid-main-class/,
  );
  assert.throws(
    () => buildFastSpringBodyWin({ appDir: "C:\\work", mainClass: "com.App", moduleRel: "..\\evil", cpFile: "C:\\c", stampFile: "C:\\s" }),
    /invalid-module-rel/,
  );
  assert.throws(
    () => buildFastSpringBodyWin({ appDir: "C:\\work", mainClass: "com.App", javaVersion: "17;calc", cpFile: "C:\\c", stampFile: "C:\\s" }),
    /invalid-java-version/,
  );
});

test("Windows detection prefers mvnw.cmd, gradlew.bat, python, and cmd-quotes unsafe Maven modules", async () => {
  await withTempDir(async (dir) => {
    // Maven with mvnw.cmd + multi-module unsafe name
    const mvnDir = path.join(dir, "mvn-app");
    await fs.mkdir(path.join(mvnDir, "api;mod", "src", "main", "java", "com", "demo"), { recursive: true });
    await fs.writeFile(path.join(mvnDir, "mvnw.cmd"), "@echo off\r\n");
    await fs.writeFile(
      path.join(mvnDir, "pom.xml"),
      `<project>
        <packaging>pom</packaging>
        <modules><module>api;mod</module></modules>
      </project>`,
    );
    await fs.writeFile(path.join(mvnDir, "api;mod", "pom.xml"), "<project><artifactId>win-api</artifactId></project>");
    await fs.writeFile(
      path.join(mvnDir, "api;mod", "src", "main", "java", "com", "demo", "App.java"),
      "@SpringBootApplication\npublic class App {}",
    );

    // Gradle with gradlew.bat
    const gradleDir = path.join(dir, "gradle-app");
    await fs.mkdir(gradleDir, { recursive: true });
    await fs.writeFile(path.join(gradleDir, "gradlew.bat"), "@echo off\r\n");
    await fs.writeFile(path.join(gradleDir, "build.gradle"), "plugins { id 'org.springframework.boot' }");

    // Python Django
    const pyDir = path.join(dir, "py-app");
    await fs.mkdir(pyDir, { recursive: true });
    await fs.writeFile(path.join(pyDir, "manage.py"), "");

    const apps = await detectWorkspaceApps(dir, { platform: "win32" });
    const byType = Object.fromEntries(apps.map((a) => [a.type, a]));
    assert.match(byType["spring-maven"].command, /^\.\\mvnw\.cmd -pl "api;mod" -am install -Dmaven\.test\.skip=true && \.\\mvnw\.cmd -pl "api;mod" spring-boot:run -Dmaven\.test\.skip=true$/);
    assert.equal(byType["spring-gradle"].command, ".\\gradlew.bat bootRun");
    assert.equal(byType["django"].command, "python manage.py runserver");
  });
});

test("Windows runner command matching handles quoted paths and case-insensitivity while enforcing boundaries", () => {
  const runner = "C:\\Users\\John Doe\\AppData\\Local\\Temp\\dsh-run-John\\abc123.ps1";
  assert.equal(
    isExpectedRunnerCommand(
      'powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "c:\\users\\john doe\\appdata\\local\\temp\\dsh-run-john\\abc123.ps1"',
      runner,
      [],
      "win32",
    ),
    true,
  );
  assert.equal(
    isExpectedRunnerCommand(
      'powershell.exe -File "C:\\Users\\John Doe\\AppData\\Local\\Temp\\dsh-run-John\\abc123.ps1.bak"',
      runner,
      [],
      "win32",
    ),
    false,
  );
  assert.equal(
    isExpectedRunnerCommand(
      'powershell.exe -File "C:\\Users\\John Doe\\AppData\\Local\\Temp\\dsh-run-John\\abc123.ps1"extra',
      runner,
      [],
      "win32",
    ),
    false,
  );
});

test("ensureSafeStateDir and isExistingSafeStateDir allow non-0700 dirs on win32 but still reject symlinks", async () => {
  await withTempDir(async (dir) => {
    const normal = path.join(dir, "win-dir");
    const link = path.join(dir, "win-link");
    await fs.mkdir(normal, { mode: 0o755 });
    await fs.chmod(normal, 0o755);
    await fs.symlink(normal, link);

    assert.equal(await isExistingSafeStateDir(normal, "win32"), true);
    await ensureSafeStateDir(normal, "win32");
    assert.equal(await isExistingSafeStateDir(link, "win32"), false);
    await assert.rejects(() => ensureSafeStateDir(link, "win32"), /unsafe-state-dir/);
  });
});
