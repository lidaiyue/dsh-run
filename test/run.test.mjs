import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import { detectWorkspaceApps } from "../lib/detect.js";
import {
  appleScriptString,
  buildAppleScript,
  buildRunnerScript,
  isPidAlive,
  killTree,
  parseProcessTree,
  shellQuote,
  shouldUseFastSpring,
} from "../lib/terminal.js";
import { apply as applyServer } from "../lib/server.js";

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
