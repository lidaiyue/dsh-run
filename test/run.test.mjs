import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { detectWorkspaceApps } from "../lib/detect.js";
import { appleScriptString, buildAppleScript, buildRunnerScript, shellQuote } from "../lib/terminal.js";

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
  const script = buildAppleScript("sh '/tmp/a.sh'");
  assert.match(script, /keystroke "t" using command down/);
  assert.match(script, /window-fallback:/);
  const runner = buildRunnerScript({ appDir: "/tmp/my app", command: "npm run dev", label: "web", pidFile: "/tmp/a.pid" });
  assert.match(runner, /cd '\/tmp\/my app'/);
  assert.match(runner, /PID_FILE='\/tmp\/a\.pid'/);
  assert.match(runner, /trap 'rm -f "\$PID_FILE"' EXIT/);
});
