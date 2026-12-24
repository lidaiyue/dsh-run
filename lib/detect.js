import fs from "node:fs/promises";
import path from "node:path";

const IGNORE_DIRS = new Set([
  "node_modules", ".git", "target", "build", "dist", "out",
  ".idea", ".vscode", ".next", ".nuxt", "venv", ".venv", "__pycache__",
]);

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
  const m = xml.match(new RegExp(`<${tag}>\\s*([^<]+?)\\s*</${tag}>`, "i"));
  return m ? m[1].trim() : "";
}

function extractModules(xml) {
  const blockMatch = xml.match(/<modules>([\s\S]*?)<\/modules>/i);
  if (!blockMatch) return [];
  const mods = [];
  const re = /<module>\s*([^<]+?)\s*<\/module>/gi;
  let m;
  while ((m = re.exec(blockMatch[1])) !== null) {
    const mod = m[1].trim();
    if (mod) mods.push(mod);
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
  return /^\d+\.\d+\.\d+/.test(prop) ? prop : "";
}

async function findSpringBootMainClass(dir, depth = 0) {
  if (depth > 16) return "";
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return "";
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = await findSpringBootMainClass(full, depth + 1);
      if (hit) return hit;
    } else if (entry.name.endsWith(".java")) {
      const content = await readText(full);
      if (content.includes("@SpringBootApplication")) {
        const pkgMatch = content.match(/^\s*package\s+([\w.]+)\s*;/m);
        const clsMatch = content.match(/^\s*(?:public\s+)?class\s+([A-Za-z_$][\w$]*)/m);
        const cls = clsMatch ? clsMatch[1] : entry.name.replace(/\.java$/, "");
        return pkgMatch ? `${pkgMatch[1]}.${cls}` : cls;
      }
    }
  }
  return "";
}

async function detectJavaVersion(dir, pomXml) {
  const dotVersion = (await readText(path.join(dir, ".java-version"))).trim();
  const pomVersion = extractTag(pomXml, "java.version") || extractTag(pomXml, "maven.compiler.source");
  const raw = dotVersion || pomVersion;
  const m = raw.match(/^(1\.8|8|11|17|21|25)/);
  if (!m) return "";
  return m[1] === "8" ? "1.8" : m[1];
}

async function detectJavaVersionPrefix(dir, pomXml) {
  if (process.platform !== "darwin") return "";
  const ver = await detectJavaVersion(dir, pomXml);
  if (!ver) return "";
  return `JAVA_HOME="$(/usr/libexec/java_home -v ${ver} 2>/dev/null || echo "$JAVA_HOME")" `;
}

async function detectMavenProjects(reactorDir, workspaceRoot) {
  const rootPomPath = path.join(reactorDir, "pom.xml");
  const rootPom = stripXmlComments(await readText(rootPomPath));
  if (!rootPom) return [];

  const hasMvnw = await exists(path.join(reactorDir, "mvnw"));
  const mvn = hasMvnw ? "./mvnw" : "mvn";
  const javaVersion = await detectJavaVersion(reactorDir, rootPom);
  const javaPrefix = await detectJavaVersionPrefix(reactorDir, rootPom);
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

  const results = [];
  const visited = new Set();

  async function walk(modDir, depth) {
    if (depth > 4) return;
    const resolved = path.resolve(modDir);
    if (visited.has(resolved)) return;
    visited.add(resolved);

    const pomPath = path.join(resolved, "pom.xml");
    if (!(await exists(pomPath))) return;
    const pom = stripXmlComments(await readText(pomPath));
    const modPackaging = extractTag(pom, "packaging").toLowerCase() || "jar";
    const subMods = extractModules(pom);

    if (modPackaging === "pom" || subMods.length > 0) {
      for (const sub of subMods) {
        await walk(path.join(resolved, sub), depth + 1);
      }
      return;
    }

    const srcJava = path.join(resolved, "src", "main", "java");
    const mainClass = await findSpringBootMainClass(srcJava);
    if (mainClass) {
      const moduleRel = path.relative(reactorDir, resolved).replace(/\\/g, "/");
      const reactorRel = path.relative(workspaceRoot, reactorDir).replace(/\\/g, "/");
      const artifactId = extractArtifactId(pom) || path.basename(resolved);
      const id = reactorRel ? `${reactorRel}/${moduleRel}` : moduleRel;
      const runCmd = `${mvn} -pl ${moduleRel} -am install -Dmaven.test.skip=true && ${mvn} -pl ${moduleRel} ${goal} -Dmaven.test.skip=true`;
      results.push(makeCandidate({
        dir: reactorDir,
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

  await walk(reactorDir, 0);
  return results;
}

async function detectInDir(dir, root) {
  const out = [];

  // 1. Java / Maven
  const pomPath = path.join(dir, "pom.xml");
  if (await exists(pomPath)) {
    const mavenApps = await detectMavenProjects(dir, root);
    out.push(...mavenApps);
  }

  // 2. Java / Gradle
  const gradleGroovy = path.join(dir, "build.gradle");
  const gradleKts = path.join(dir, "build.gradle.kts");
  if (await exists(gradleGroovy) || await exists(gradleKts)) {
    const content = (await readText(gradleGroovy)) + "\n" + (await readText(gradleKts));
    const hasGradlew = await exists(path.join(dir, "gradlew"));
    const gradle = hasGradlew ? "./gradlew" : "gradle";
    if (/spring-boot/i.test(content)) {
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
    out.push(makeCandidate({ dir, root, type: "django", label: "Python (Django)", command: "python3 manage.py runserver" }));
  } else if (hasPyproject || hasRequirements) {
    const deps = (await readText(path.join(dir, "pyproject.toml"))) + "\n" + (await readText(path.join(dir, "requirements.txt")));
    const hasMain = await exists(path.join(dir, "main.py"));
    const hasApp = await exists(path.join(dir, "app.py"));
    if (/fastapi|uvicorn/i.test(deps) && (hasMain || hasApp)) {
      const mod = hasMain ? "main" : "app";
      out.push(makeCandidate({ dir, root, type: "fastapi", label: "Python (FastAPI)", command: `uvicorn ${mod}:app --reload` }));
    } else if (/flask/i.test(deps) && (hasApp || hasMain)) {
      const file = hasApp ? "app.py" : "main.py";
      out.push(makeCandidate({ dir, root, type: "flask", label: "Python (Flask)", command: `python3 ${file}` }));
    } else if (hasMain || hasApp) {
      const file = hasMain ? "main.py" : "app.py";
      out.push(makeCandidate({ dir, root, type: "python", label: "Python", command: `python3 ${file}` }));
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

export async function detectWorkspaceApps(cwd) {
  const root = path.resolve(cwd);
  const candidates = await detectInDir(root, root);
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
    const found = await detectInDir(path.join(root, entry.name), root);
    subCandidates.push(...found);
  }
  return subCandidates;
}
