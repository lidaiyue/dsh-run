import fs from "node:fs/promises";
import path from "node:path";
import { cmdQuote, shellQuote } from "./terminal.js";

const IGNORE_DIRS = new Set([
  "node_modules", ".git", "target", "build", "dist", "out",
  ".idea", ".vscode", ".next", ".nuxt", "venv", ".venv", "__pycache__",
]);

const MAIN_CLASS_RE = /^[A-Za-z_$][A-Za-z0-9_$.]*$/;
const SPRING_BOOT_VERSION_RE = /^\d+\.\d+\.\d+(?:[.-][A-Za-z0-9._-]+)?$/;
const SAFE_SHELL_TOKEN_RE = /^[A-Za-z0-9_./:-]+$/;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shellArg(value, platform = process.platform) {
  const str = String(value);
  if (SAFE_SHELL_TOKEN_RE.test(str) && !str.startsWith("-")) return str;
  return platform === "win32" ? cmdQuote(str) : shellQuote(str);
}

function isSafeModuleEntry(sub) {
  if (typeof sub !== "string") return false;
  const trimmed = sub.trim();
  if (!trimmed) return false;
  if (/[\x00-\x1f\x7f-\x9f]/.test(trimmed)) return false;
  if (path.isAbsolute(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/.test(trimmed)) {
    return false;
  }
  const parts = trimmed.split(/[/\\]+/);
  return !parts.some((part) => part === "..");
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readText(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

async function detectPackageManager(dir) {
  if (await exists(path.join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (await exists(path.join(dir, "bun.lockb")) || await exists(path.join(dir, "bun.lock"))) return "bun";
  if (await exists(path.join(dir, "yarn.lock"))) return "yarn";
  return "npm";
}

function makeCandidate({ dir, root, id, type, label, name, command, mainClass, moduleRel, javaVersion }) {
  const rel = path.relative(root, dir);
  const finalId = id || (rel ? rel : ".");
  const finalName = name || (rel ? `${label} (${rel})` : label);
  const out = { id: finalId, dir, rel: rel || ".", type, label, name: finalName, command };
  if (mainClass) out.mainClass = mainClass;
  if (moduleRel) out.moduleRel = moduleRel;
  if (javaVersion) out.javaVersion = javaVersion;
  return out;
}

function stripXmlComments(xml) {
  return xml.replace(/<!--[\s\S]*?-->/g, "");
}

function extractTag(xml, tag) {
  const escaped = escapeRegex(tag);
  const m = xml.match(new RegExp(`<${escaped}>\\s*([^<]+?)\\s*</${escaped}>`, "i"));
  return m ? m[1].trim() : "";
}

function extractModules(xml) {
  const mods = [];
  const seen = new Set();
  const blockRe = /<modules>([\s\S]*?)<\/modules>/gi;
  let bm;
  while ((bm = blockRe.exec(xml)) !== null) {
    const re = /<module>\s*([^<]+?)\s*<\/module>/gi;
    let m;
    while ((m = re.exec(bm[1])) !== null) {
      const mod = m[1].trim();
      if (mod && !seen.has(mod)) {
        seen.add(mod);
        mods.push(mod);
      }
    }
  }
  return mods;
}

function extractArtifactId(xml) {
  // Remove <parent> and <dependencies>/<dependencyManagement>/<build> before matching project artifactId
  const stripped = xml
    .replace(/<parent>[\s\S]*?<\/parent>/gi, "")
    .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/gi, "")
    .replace(/<dependencies>[\s\S]*?<\/dependencies>/gi, "")
    .replace(/<build>[\s\S]*?<\/build>/gi, "");
  return extractTag(stripped, "artifactId");
}

function extractSpringBootPluginVersion(xml) {
  const pluginMatch = xml.match(/<plugin>[\s\S]*?<artifactId>\s*spring-boot-maven-plugin\s*<\/artifactId>([\s\S]*?)<\/plugin>/i);
  if (!pluginMatch) return "";
  const fullBlock = pluginMatch[0];
  const explicit = extractTag(fullBlock, "version");
  if (explicit) return ""; // already pinned
  // Check <spring.boot.version> property when starter-parent is only imported as BOM
  const hasParentTag = /<parent>[\s\S]*?spring-boot-starter-parent[\s\S]*?<\/parent>/i.test(xml);
  if (hasParentTag) return "";
  const prop = extractTag(xml, "spring.boot.version");
  return SPRING_BOOT_VERSION_RE.test(prop) ? prop : "";
}

const MAX_JAVA_SCAN_FILES = 300;
const MAX_JAVA_WALK_FILES = 5000;
const MAX_JAVA_SCAN_BYTES = 128 * 1024;

async function findSpringBootMainClass(dir) {
  const appFiles = [];
  const otherFiles = [];
  let walkedFiles = 0;
  const queue = [{ dir, depth: 0 }];
  while (queue.length > 0 && walkedFiles < MAX_JAVA_WALK_FILES) {
    const { dir: cur, depth } = queue.shift();
    if (depth > 16) continue;
    let entries;
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || IGNORE_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        queue.push({ dir: full, depth: depth + 1 });
      } else if (entry.name.endsWith(".java")) {
        walkedFiles += 1;
        if (entry.name.endsWith("Application.java")) {
          if (appFiles.length < MAX_JAVA_SCAN_FILES) appFiles.push(full);
        } else if (otherFiles.length < MAX_JAVA_SCAN_FILES) {
          otherFiles.push(full);
        }
        if (walkedFiles >= MAX_JAVA_WALK_FILES) break;
      }
    }
  }
  const files = appFiles.concat(otherFiles).slice(0, MAX_JAVA_SCAN_FILES);
  for (const full of files) {
    let st;
    try {
      st = await fs.stat(full);
      if (!st.isFile() || st.size > MAX_JAVA_SCAN_BYTES) continue;
    } catch {
      continue;
    }
    const content = await readText(full);
    if (content.includes("@SpringBootApplication")) {
      const pkgMatch = content.match(/^\s*package\s+([\w.]+)\s*;/m);
      const clsMatch = content.match(/^\s*(?:public\s+)?class\s+([A-Za-z_$][\w$]*)/m);
      const cls = clsMatch ? clsMatch[1] : path.basename(full).replace(/\.java$/, "");
      const candidate = pkgMatch ? `${pkgMatch[1]}.${cls}` : cls;
      if (MAIN_CLASS_RE.test(candidate)) return candidate;
    }
  }
  return "";
}

async function detectJavaVersion(dir, pomXml) {
  const dotVersion = (await readText(path.join(dir, ".java-version"))).trim();
  const pomVersion = extractTag(pomXml, "java.version") || extractTag(pomXml, "maven.compiler.source");
  const raw = dotVersion || pomVersion;
  const m = raw.match(/^(1\.8|\d{1,2})\b/);
  if (!m) return "";
  return m[1] === "8" ? "1.8" : m[1];
}

async function detectJavaVersionPrefix(dir, pomXml, platform = process.platform) {
  if (platform !== "darwin") return "";
  const ver = await detectJavaVersion(dir, pomXml);
  if (!ver) return "";
  return `JAVA_HOME="$(/usr/libexec/java_home -v ${ver} 2>/dev/null || echo "$JAVA_HOME")" `;
}

async function detectMavenProjects(reactorDir, workspaceRoot, platform = process.platform) {
  const rootPomPath = path.join(reactorDir, "pom.xml");
  const rootPom = stripXmlComments(await readText(rootPomPath));
  if (!rootPom) return [];

  const isWin = platform === "win32";
  const hasMvnw = await exists(path.join(reactorDir, isWin ? "mvnw.cmd" : "mvnw"));
  const mvn = hasMvnw ? (isWin ? ".\\mvnw.cmd" : "./mvnw") : "mvn";
  const javaVersion = await detectJavaVersion(reactorDir, rootPom);
  const javaPrefix = await detectJavaVersionPrefix(reactorDir, rootPom, platform);
  const rootMods = extractModules(rootPom);
  const packaging = extractTag(rootPom, "packaging").toLowerCase() || "jar";

  // Single-module Maven project
  if (rootMods.length === 0 && packaging !== "pom") {
    if (/spring-boot/i.test(rootPom)) {
      const mainClass = await findSpringBootMainClass(path.join(reactorDir, "src", "main", "java"));
      return [makeCandidate({
        dir: reactorDir,
        root: workspaceRoot,
        type: "spring-maven",
        label: "Spring Boot (Maven)",
        command: `${javaPrefix}${mvn} spring-boot:run -Dmaven.test.skip=true`,
        mainClass,
        moduleRel: ".",
        javaVersion,
      })];
    }
    return [makeCandidate({
      dir: reactorDir,
      root: workspaceRoot,
      type: "maven",
      label: "Java (Maven)",
      command: `${javaPrefix}${mvn} compile exec:java -Dmaven.test.skip=true`,
    })];
  }

  // Multi-module Maven reactor: recursively collect runnable Spring Boot modules
  const pluginVer = extractSpringBootPluginVersion(rootPom);
  const goal = pluginVer
    ? `org.springframework.boot:spring-boot-maven-plugin:${pluginVer}:run`
    : "spring-boot:run";

  const reactorResolved = path.resolve(reactorDir);
  let reactorReal;
  try {
    reactorReal = await fs.realpath(reactorResolved);
  } catch {
    reactorReal = reactorResolved;
  }

  const results = [];
  const visited = new Set();

  async function walk(modDir, depth) {
    if (depth > 4) return;
    const resolved = path.resolve(modDir);
    const relLex = path.relative(reactorResolved, resolved);
    if (depth === 0) {
      if (relLex !== "") return;
    } else if (!relLex || relLex.startsWith("..") || path.isAbsolute(relLex)) {
      return;
    }

    let realMod;
    try {
      realMod = await fs.realpath(resolved);
    } catch {
      realMod = resolved;
    }
    const relReal = path.relative(reactorReal, realMod);
    if (depth === 0) {
      if (relReal !== "") return;
    } else if (!relReal || relReal.startsWith("..") || path.isAbsolute(relReal)) {
      return;
    }

    if (visited.has(realMod)) return;
    visited.add(realMod);

    const pomPath = path.join(resolved, "pom.xml");
    if (!(await exists(pomPath))) return;
    const pom = stripXmlComments(await readText(pomPath));
    const modPackaging = extractTag(pom, "packaging").toLowerCase() || "jar";
    const subMods = extractModules(pom);

    if (modPackaging === "pom" || subMods.length > 0) {
      for (const sub of subMods) {
        if (!isSafeModuleEntry(sub)) continue;
        await walk(path.join(resolved, sub), depth + 1);
      }
      return;
    }

    const srcJava = path.join(resolved, "src", "main", "java");
    const mainClass = await findSpringBootMainClass(srcJava);
    if (mainClass) {
      const moduleRel = relLex.replace(/\\/g, "/");
      const reactorRel = path.relative(workspaceRoot, reactorResolved).replace(/\\/g, "/");
      const artifactId = extractArtifactId(pom) || path.basename(resolved);
      const id = reactorRel ? `${reactorRel}/${moduleRel}` : moduleRel;
      const quotedMod = shellArg(moduleRel, platform);
      const runCmd = `${mvn} -pl ${quotedMod} -am install -Dmaven.test.skip=true && ${mvn} -pl ${quotedMod} ${goal} -Dmaven.test.skip=true`;
      results.push(makeCandidate({
        dir: reactorResolved,
        root: workspaceRoot,
        id,
        type: "spring-maven",
        label: "Spring Boot (Maven)",
        name: `Spring Boot (${artifactId})`,
        command: javaPrefix ? `export ${javaPrefix.trim()} && ${runCmd}` : runCmd,
        mainClass,
        moduleRel,
        javaVersion,
      }));
    }
  }

  await walk(reactorResolved, 0);
  return results;
}

async function detectInDir(dir, root, platform = process.platform) {
  const out = [];
  const isWin = platform === "win32";
  const pyBin = isWin ? "python" : "python3";

  // 1. Java / Maven
  const pomPath = path.join(dir, "pom.xml");
  if (await exists(pomPath)) {
    const mavenApps = await detectMavenProjects(dir, root, platform);
    out.push(...mavenApps);
  }

  // 2. Java / Gradle
  const gradleGroovy = path.join(dir, "build.gradle");
  const gradleKts = path.join(dir, "build.gradle.kts");
  if (await exists(gradleGroovy) || await exists(gradleKts)) {
    const content = (await readText(gradleGroovy)) + "\n" + (await readText(gradleKts));
    const hasGradlew = await exists(path.join(dir, isWin ? "gradlew.bat" : "gradlew"));
    const gradle = hasGradlew ? (isWin ? ".\\gradlew.bat" : "./gradlew") : "gradle";
    if (/spring-boot|org\.springframework\.boot/i.test(content)) {
      out.push(makeCandidate({ dir, root, type: "spring-gradle", label: "Spring Boot (Gradle)", command: `${gradle} bootRun` }));
    } else {
      out.push(makeCandidate({ dir, root, type: "gradle", label: "Java (Gradle)", command: `${gradle} run` }));
    }
  }

  // 3. Node.js / Frontend
  const pkgPath = path.join(dir, "package.json");
  if (await exists(pkgPath)) {
    try {
      const pkg = JSON.parse(await readText(pkgPath));
      const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
      const pm = await detectPackageManager(dir);
      const scriptName = typeof scripts.dev === "string"
        ? "dev"
        : typeof scripts.start === "string"
          ? "start"
          : typeof scripts.serve === "string"
            ? "serve"
            : "";
      if (scriptName) {
        const cmd = pm === "npm" && scriptName !== "start" ? `npm run ${scriptName}` : `${pm} ${scriptName}`;
        out.push(makeCandidate({ dir, root, type: "node", label: `Node.js (${scriptName})`, command: cmd }));
      }
    } catch {}
  }

  // 4. Python
  const hasPyproject = await exists(path.join(dir, "pyproject.toml"));
  const hasRequirements = await exists(path.join(dir, "requirements.txt"));
  const hasManagePy = await exists(path.join(dir, "manage.py"));
  if (hasManagePy) {
    out.push(makeCandidate({ dir, root, type: "django", label: "Python (Django)", command: `${pyBin} manage.py runserver` }));
  } else if (hasPyproject || hasRequirements) {
    const deps = (await readText(path.join(dir, "pyproject.toml"))) + "\n" + (await readText(path.join(dir, "requirements.txt")));
    const hasMain = await exists(path.join(dir, "main.py"));
    const hasApp = await exists(path.join(dir, "app.py"));
    if (/fastapi|uvicorn/i.test(deps) && (hasMain || hasApp)) {
      const mod = hasMain ? "main" : "app";
      out.push(makeCandidate({ dir, root, type: "fastapi", label: "Python (FastAPI)", command: `uvicorn ${mod}:app --reload` }));
    } else if (/flask/i.test(deps) && (hasApp || hasMain)) {
      const file = hasApp ? "app.py" : "main.py";
      out.push(makeCandidate({ dir, root, type: "flask", label: "Python (Flask)", command: `${pyBin} ${file}` }));
    } else if (hasMain || hasApp) {
      const file = hasMain ? "main.py" : "app.py";
      out.push(makeCandidate({ dir, root, type: "python", label: "Python", command: `${pyBin} ${file}` }));
    }
  }

  // 5. Go
  if (await exists(path.join(dir, "go.mod"))) {
    out.push(makeCandidate({ dir, root, type: "go", label: "Go", command: "go run ." }));
  }

  // 6. Rust
  if (await exists(path.join(dir, "Cargo.toml"))) {
    out.push(makeCandidate({ dir, root, type: "rust", label: "Rust", command: "cargo run" }));
  }

  return out;
}

export async function detectWorkspaceApps(cwd, options = {}) {
  const platform = options && typeof options.platform === "string" ? options.platform : process.platform;
  const root = path.resolve(cwd);
  const candidates = await detectInDir(root, root, platform);
  if (candidates.length > 0) return candidates;

  // Fallback: scan immediate subdirectories (simple monorepo layout)
  let entries = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const subCandidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".") || IGNORE_DIRS.has(entry.name)) continue;
    const found = await detectInDir(path.join(root, entry.name), root, platform);
    subCandidates.push(...found);
  }
  return subCandidates;
}
