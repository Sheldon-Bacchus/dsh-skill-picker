// src/index.js
import { randomUUID as randomUUID2 } from "node:crypto";
import { lstat, mkdir as mkdir3, readFile as readFile5, readdir as readdir3, rename as rename4, rm as rm2, writeFile as writeFile4 } from "node:fs/promises";
import os3 from "node:os";
import path6 from "node:path";

// src/dir-entry.js
import { stat } from "node:fs/promises";
import path from "node:path";
async function isDirectoryEntry(dir, entry) {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await stat(path.join(dir, entry.name))).isDirectory();
  } catch {
    return false;
  }
}

// src/patch-ui-skill.js
import { readFile, writeFile, copyFile, readdir, access, realpath, rename } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path2 from "node:path";
var FUZZY_MARKER = "__dshSkillPickerFuzzy";
var TRACK_MARKER = "__dshSkillPickerTrack";
var PATCHES = [
  {
    id: "order",
    title: "skill group order 2 \u2192 -1 (above commands)",
    isApplied(text) {
      return /name: "skill",[\s\S]*?order:\s*-1,/.test(text);
    },
    apply(text) {
      return text.replace(/(name: "skill",\s*order: )2,/, "$1-1,");
    }
  },
  {
    id: "fuzzy-candidates",
    title: "prefix/rank matcher \u2192 fuzzy+pinyin matcher",
    isApplied(text) {
      return text.includes(FUZZY_MARKER);
    },
    apply(text) {
      const ANCHORS = [
        /(\t*)return (\(0, [\w.$]+\.rankByName\)\(skills, query\)|rankByName\(skills, query\))\.map\(\(skill\) => \(\{/,
        /(\t*)return (skills\.filter\(\(skill\) => skill\.name\.startsWith\(query\)\))\.map\(\(skill\) => \(\{/
      ];
      for (const re of ANCHORS) {
        const m = text.match(re);
        if (!m) continue;
        const [, indent, official] = m;
        return text.replace(
          re,
          `${indent}// dsh-skill-picker patch: fuzzy+pinyin matcher (self-healed)
${indent}const officialMatcher = ${official};
${indent}const matcher = typeof window.${FUZZY_MARKER} === "function" ? window.${FUZZY_MARKER}(skills, query) : officialMatcher;
${indent}return matcher.map((skill) => ({`
        );
      }
      return text;
    }
  },
  {
    id: "pick-tracking",
    title: "record usage when picked from the official / menu",
    isApplied(text) {
      return text.includes(TRACK_MARKER);
    },
    apply(text) {
      return text.replace(
        /(\t*)onPick\(\{ candidate \}\) \{\n(\t*)return \{ text: `\/\$\{candidate\.name\} ` \};\n(\t*)\}/,
        (match, i1, i2, i3) => `${i1}onPick({ candidate }) {
${i2}  // dsh-skill-picker patch: usage tracking (self-healed)
${i2}  try { window.${TRACK_MARKER}?.(candidate.name) } catch { /* best-effort */ }
${i2}  return { text: \`/\${candidate.name} \` };
${i3}}`
      );
    }
  }
];
function dshHome() {
  return process.env.DSH_HOME ?? path2.join(os.homedir(), ".dsh");
}
var UI_SKILL_SUBPATH = ["node_modules", "@deepseek-ai", "dsh-client-ui-skill", "lib", "client.js"];
async function pathExists(candidate) {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}
function desktopUiSkillPaths() {
  const resources = process.resourcesPath;
  if (typeof resources !== "string" || resources === "") return { writable: [], packed: [] };
  return {
    writable: [path2.join(resources, "app", ...UI_SKILL_SUBPATH)],
    packed: [path2.join(resources, "app.asar", "dsh", ...UI_SKILL_SUBPATH)]
  };
}
async function profileRedirectsUiSkill(profileDir) {
  try {
    const manifest = JSON.parse(await readFile(path2.join(profileDir, "package.json"), "utf8"));
    const declared = { ...manifest?.dependencies, ...manifest?.devDependencies };
    return typeof declared["@deepseek-ai/dsh-client-ui-skill"] === "string";
  } catch {
    return false;
  }
}
async function packedDesktopNote() {
  const { packed } = desktopUiSkillPaths();
  if (packed.length === 0 || !await pathExists(packed[0])) return "";
  const profilesDir = path2.join(dshHome(), "profiles");
  let redirected = false;
  try {
    for (const entry of await readdir(profilesDir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      if (await profileRedirectsUiSkill(path2.join(profilesDir, entry.name))) {
        redirected = true;
        break;
      }
    }
  } catch {
  }
  if (redirected) return "";
  return ' This desktop build keeps the official skill UI inside `app.asar`, which cannot be written in place, and no profile redirects the package to a local copy \u2014 so the served `/` menu keeps the official matcher. Install a profile-local override (`"@deepseek-ai/dsh-client-ui-skill": "link:\u2026"`) or run DSH from the CLI.';
}
async function uiSkillClientPaths() {
  const profilesDir = path2.join(dshHome(), "profiles");
  let profiles;
  try {
    profiles = await readdir(profilesDir, { withFileTypes: true });
  } catch {
    profiles = [];
  }
  const seen = /* @__PURE__ */ new Set();
  const found = [];
  const collect = async (candidate) => {
    try {
      await access(candidate);
      const real = await realpath(candidate);
      if (seen.has(real)) return;
      seen.add(real);
      found.push(candidate);
    } catch {
    }
  };
  const collectByResolve = async (profileDir) => {
    try {
      const require2 = createRequire(path2.join(profileDir, "package.json"));
      await collect(require2.resolve("@deepseek-ai/dsh-client-ui-skill/lib/client.js"));
    } catch {
    }
  };
  await collect(path2.join(profilesDir, "node_modules", "@deepseek-ai", "dsh-client-ui-skill", "lib", "client.js"));
  for (const candidate of desktopUiSkillPaths().writable) await collect(candidate);
  for (const entry of profiles) {
    if (entry.name === "node_modules") continue;
    if (!await isDirectoryEntry(profilesDir, entry)) continue;
    await collect(path2.join(profilesDir, entry.name, "local", "dsh-client-ui-skill", "lib", "client.js"));
    await collect(path2.join(profilesDir, entry.name, "node_modules", "@deepseek-ai", "dsh-client-ui-skill", "lib", "client.js"));
    await collectByResolve(path2.join(profilesDir, entry.name));
  }
  return found;
}
async function patchUiSkillFile(file) {
  const text = await readFile(file, "utf8");
  const result = { file, patched: [], skipped: [], noop: [] };
  let next = text;
  for (const patch of PATCHES) {
    if (patch.isApplied(next)) {
      result.skipped.push(patch.id);
      continue;
    }
    const candidate = patch.apply(next);
    if (candidate === next) {
      result.noop.push(patch.id);
      continue;
    }
    next = candidate;
    result.patched.push(patch.id);
  }
  if (result.patched.length === 0) return result;
  const backup = `${file}.dsh-skill-picker.bak`;
  try {
    await access(backup);
  } catch {
    await copyFile(file, backup);
  }
  const tmp = `${file}.dsh-skill-picker.tmp`;
  await writeFile(tmp, next, "utf8");
  await rename(tmp, file);
  return result;
}
async function revertUiSkillPatches() {
  const files = await uiSkillClientPaths();
  const restored = [];
  const errors = [];
  for (const file of files) {
    const backup = `${file}.dsh-skill-picker.bak`;
    try {
      let text;
      try {
        text = await readFile(file, "utf8");
      } catch {
        continue;
      }
      if (!PATCHES.some((patch) => patch.isApplied(text))) continue;
      let original;
      try {
        original = await readFile(backup, "utf8");
      } catch {
        continue;
      }
      const tmp = `${file}.dsh-skill-picker.tmp`;
      await writeFile(tmp, original, "utf8");
      await rename(tmp, file);
      restored.push(file);
    } catch (error) {
      errors.push(`${file}: ${String(error?.message ?? error)}`);
    }
  }
  return { restored, errors };
}
async function healUiSkillPatches() {
  const files = await uiSkillClientPaths();
  const filesReport = [];
  const errors = [];
  for (const file of files) {
    try {
      filesReport.push(await patchUiSkillFile(file));
    } catch (error) {
      errors.push(`${file}: ${String(error?.message ?? error)}`);
    }
  }
  const note = await packedDesktopNote();
  if (files.length === 0) {
    console.warn(`[dsh-skill-picker] ui-skill patch: 0 target client.js found under ${path2.join(dshHome(), "profiles")} \u2014 fuzzy+pinyin matching will NOT be applied.${note} See https://github.com/a735624258/dsh-skill-picker/issues/14`);
  } else if (note !== "") {
    console.warn(`[dsh-skill-picker] ui-skill patch: patched ${files.length} profile copy/copies, but none of them is the one this host serves.${note}`);
  }
  return { files: filesReport, errors };
}

// src/route-security.js
import { readFile as readFile2, realpath as realpath2, stat as stat2 } from "node:fs/promises";
import path3 from "node:path";
var CLIENT_HEADER = "x-dsh-skill-picker";
var WORKSPACE_REGISTRY_TTL_MS = 5e3;
var registryCache = { key: "", at: 0, roots: [] };
function safeGetService(ctx, serviceName) {
  if (!ctx || typeof ctx !== "object") return void 0;
  if (typeof ctx.get === "function") {
    try {
      return ctx.get(serviceName);
    } catch {
      return void 0;
    }
  }
  try {
    return ctx[serviceName];
  } catch {
    return void 0;
  }
}
function readHeader(req, name) {
  if (!req || !req.headers) return "";
  const target = name.toLowerCase();
  const headers = req.headers;
  if (typeof headers.get === "function") {
    return String(headers.get(target) ?? "").trim();
  }
  const raw = headers[target];
  if (Array.isArray(raw)) return String(raw[0] ?? "").trim();
  return typeof raw === "string" ? raw.trim() : "";
}
function admitOwnerRequest(ctx, req, options = {}) {
  const connection = safeGetService(options?.connectionCtx, "connection") ?? safeGetService(ctx, "connection");
  if (!connection || typeof connection.admit !== "function") {
    if (options.allowUnauthenticatedInTests === true) {
      return { ok: true, peer: { principal: { kind: "owner" } } };
    }
    return {
      ok: false,
      status: 503,
      code: "CONNECTION_AUTH_UNAVAILABLE",
      error: "Host connection admission service is unavailable (fail-closed)."
    };
  }
  let admission;
  try {
    admission = connection.admit(req);
  } catch (error) {
    return {
      ok: false,
      status: 403,
      code: "ADMISSION_FAILED",
      error: `Connection admission failed: ${String(error?.message ?? error)}`
    };
  }
  if (!admission || typeof admission !== "object" || "rejection" in admission) {
    const status = Number.isInteger(admission?.rejection) ? admission.rejection : 401;
    return {
      ok: false,
      status,
      code: status === 403 ? "FORBIDDEN" : "UNAUTHORIZED",
      error: status === 403 ? "Connection admission rejected request (403)." : "Owner authentication required (401)."
    };
  }
  const principalKind = admission.peer?.principal?.kind;
  if (principalKind !== "owner") {
    return {
      ok: false,
      status: 403,
      code: "OWNER_REQUIRED",
      error: `Owner principal required, got "${String(principalKind)}".`
    };
  }
  return { ok: true, peer: admission.peer };
}
function hasJsonContentType(req) {
  const raw = readHeader(req, "content-type").toLowerCase();
  if (raw === "") return false;
  const [mediaType] = raw.split(";");
  return mediaType.trim() === "application/json";
}
function verifyWriteOrigin(req, url) {
  const secFetchSite = readHeader(req, "sec-fetch-site").toLowerCase();
  if (secFetchSite === "cross-site") {
    return {
      ok: false,
      status: 403,
      code: "CSRF_ORIGIN_REQUIRED",
      error: "Cross-site request to a picker write endpoint rejected."
    };
  }
  const pickerHdr = readHeader(req, CLIENT_HEADER);
  const scopeHdr = readHeader(req, "x-dsh-skill-scope");
  if (pickerHdr === "1" || scopeHdr === "1") {
    return { ok: true };
  }
  const origin = readHeader(req, "origin");
  const requestHost = (readHeader(req, "host") || url?.host || "").toLowerCase();
  if (origin) {
    if (origin.toLowerCase() === "null") {
      return {
        ok: false,
        status: 403,
        code: "CSRF_ORIGIN_REQUIRED",
        error: "Null Origin rejected for picker writes."
      };
    }
    let originHost = "";
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      originHost = "";
    }
    if (!originHost || !requestHost || originHost !== requestHost) {
      return {
        ok: false,
        status: 403,
        code: "CSRF_ORIGIN_REQUIRED",
        error: "Origin host mismatch on picker write."
      };
    }
    if (secFetchSite && secFetchSite !== "same-origin") {
      return {
        ok: false,
        status: 403,
        code: "CSRF_ORIGIN_REQUIRED",
        error: "Sec-Fetch-Site must be same-origin."
      };
    }
    return { ok: true };
  }
  if (secFetchSite === "same-origin") {
    return { ok: true };
  }
  return {
    ok: false,
    status: 403,
    code: "CSRF_ORIGIN_REQUIRED",
    error: "Picker writes require a same-origin Origin/Sec-Fetch-Site or x-dsh-skill-picker: 1 header."
  };
}
function pathIdentity(value) {
  const resolved = path3.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function isPathInside(child, parent) {
  if (typeof child !== "string" || typeof parent !== "string") return false;
  if (child === "" || parent === "") return false;
  const rel = path3.relative(pathIdentity(parent), pathIdentity(child));
  if (rel === "") return true;
  return !rel.startsWith("..") && !path3.isAbsolute(rel);
}
async function readRegisteredWorkspaceRoots({ registryPath } = {}) {
  const file = registryPath ?? path3.join(dshHome(), "storages", "workspace.json");
  let info;
  try {
    info = await stat2(file);
  } catch {
    return [];
  }
  const key = `${file}:${info.mtimeMs}:${info.size}`;
  if (registryCache.key === key && Date.now() - registryCache.at < WORKSPACE_REGISTRY_TTL_MS) {
    return registryCache.roots;
  }
  let roots = [];
  try {
    const parsed = JSON.parse(await readFile2(file, "utf8"));
    const tables = parsed?.tables && typeof parsed.tables === "object" ? parsed.tables : {};
    const collect = (value) => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const row of value) collect(row);
        return;
      }
      if (typeof value.path === "string" && value.path.trim() !== "") {
        roots.push(path3.resolve(value.path));
        return;
      }
      for (const row of Object.values(value)) collect(row);
    };
    collect(tables.workspaces);
  } catch {
    roots = [];
  }
  const unique = [...new Set(roots)];
  registryCache = { key, at: Date.now(), roots: unique };
  return unique;
}
function splitRootList(value) {
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === "string" && entry.trim() !== "");
  if (typeof value !== "string" || value.trim() === "") return [];
  return value.split(path3.delimiter).map((entry) => entry.trim()).filter(Boolean);
}
async function resolveSafeWorkspaceCwd(cwd, options = {}) {
  if (cwd === void 0 || cwd === null || cwd === "") return { ok: true, cwd: void 0 };
  if (typeof cwd !== "string") {
    return { ok: false, status: 400, code: "INVALID_CWD", error: "cwd must be a string path." };
  }
  const raw = cwd.trim();
  if (raw === "") return { ok: true, cwd: void 0 };
  if (raw.includes("\0")) {
    return { ok: false, status: 400, code: "INVALID_CWD", error: "cwd contains a NUL byte." };
  }
  if (raw.split(/[\\/]+/).includes("..")) {
    return { ok: false, status: 403, code: "UNSAFE_CWD", error: 'cwd must not contain ".." segments.' };
  }
  if (!path3.isAbsolute(raw)) {
    return { ok: false, status: 403, code: "UNSAFE_CWD", error: "cwd must be an absolute path." };
  }
  const resolved = path3.resolve(raw);
  if (resolved === path3.parse(resolved).root) {
    return { ok: false, status: 403, code: "UNSAFE_CWD", error: "A filesystem root is not a workspace." };
  }
  let canonical;
  try {
    const info = await stat2(resolved);
    if (!info.isDirectory()) {
      return { ok: false, status: 400, code: "INVALID_CWD", error: `cwd is not a directory: ${resolved}` };
    }
    canonical = await realpath2(resolved);
  } catch {
    return { ok: false, status: 400, code: "INVALID_CWD", error: `cwd does not exist: ${resolved}` };
  }
  const configured = [
    ...splitRootList(options.allowedCwdRoots),
    ...splitRootList(process.env.DSH_SKILL_PICKER_ALLOWED_CWDS)
  ];
  const registered = options.workspaceRoots ?? await readRegisteredWorkspaceRoots({ registryPath: options.workspaceRegistryPath });
  const roots = [];
  for (const candidate of [...registered, ...configured, options.dshHomeDir ?? dshHome()]) {
    if (typeof candidate !== "string" || candidate.trim() === "") continue;
    roots.push(path3.resolve(candidate));
    try {
      roots.push(await realpath2(candidate));
    } catch {
    }
  }
  const allowed = roots.some((root) => isPathInside(canonical, root));
  if (!allowed) {
    return {
      ok: false,
      status: 403,
      code: "UNSAFE_CWD",
      error: `cwd is not a registered workspace or an allow-listed root: ${canonical}`
    };
  }
  return { ok: true, cwd: canonical };
}

// src/skill-ops.js
import { spawn } from "node:child_process";
import { mkdir, readFile as readFile3, readdir as readdir2, rename as rename2, stat as stat3, writeFile as writeFile2 } from "node:fs/promises";
import path4 from "node:path";
var ENTRY = "SKILL.md";
var DISABLED_ENTRY = `${ENTRY}.disabled`;
function skillBackupDir() {
  return path4.join(dshHome(), "skill-backups");
}
function resolveSkillPath(candidate, roots) {
  if (typeof candidate !== "string" || candidate === "") return void 0;
  const list = Array.isArray(roots) ? roots : [];
  const resolved = path4.resolve(candidate);
  for (const root of list) {
    const base = path4.resolve(root);
    const relative = path4.relative(base, resolved);
    if (relative === "" || relative.startsWith("..") || path4.isAbsolute(relative)) continue;
    if (relative.split(path4.sep).filter(Boolean).length !== 1) continue;
    return resolved;
  }
  return void 0;
}
async function pathKind(target) {
  try {
    return (await stat3(target)).isDirectory() ? "dir" : "file";
  } catch {
    return void 0;
  }
}
async function exists(candidate) {
  try {
    await stat3(candidate);
    return true;
  } catch {
    return false;
  }
}
async function setSkillDisabled(target, disabled) {
  const kind = await pathKind(target);
  if (kind === void 0) throw new Error(`skill not found: ${target}`);
  const dir = kind === "dir" ? target : path4.dirname(target);
  const base = kind === "dir" ? ENTRY : path4.basename(target);
  const plain = path4.join(dir, base);
  const off = path4.join(dir, `${base}.disabled`);
  const hasPlain = await exists(plain);
  const hasOff = await exists(off);
  if (disabled) {
    if (hasOff && !hasPlain) throw new Error("already disabled");
    if (!hasPlain) throw new Error(`cannot disable: ${base} is not there`);
    if (hasOff) throw new Error(`cannot disable: ${base} and ${base}.disabled both exist`);
    await rename2(plain, off);
    return { entry: `${base}.disabled`, disabled: true };
  }
  if (hasPlain && !hasOff) throw new Error("already enabled");
  if (!hasOff) throw new Error(`cannot enable: ${base}.disabled is not there`);
  if (hasPlain) throw new Error(`cannot enable: ${base} and ${base}.disabled both exist`);
  await rename2(off, plain);
  return { entry: base, disabled: false };
}
async function uninstallSkill(target) {
  const kind = await pathKind(target);
  if (kind === void 0) throw new Error(`skill not found: ${target}`);
  const name = path4.basename(target);
  const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
  const backupPath = path4.join(skillBackupDir(), `${stamp}-${name}`);
  await mkdir(backupPath, { recursive: true });
  await rename2(target, path4.join(backupPath, name));
  await writeFile2(path4.join(backupPath, "manifest.json"), `${JSON.stringify({
    name,
    kind,
    originalPath: target,
    movedAt: (/* @__PURE__ */ new Date()).toISOString()
  }, null, 2)}
`, "utf8");
  return { backupPath, restoreTarget: target };
}
async function listSkillBackups(roots) {
  let entries;
  try {
    entries = await readdir2(skillBackupDir(), { withFileTypes: true });
  } catch {
    return [];
  }
  const backups = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = path4.join(skillBackupDir(), entry.name);
    try {
      const manifest = JSON.parse(await readFile3(path4.join(dir, "manifest.json"), "utf8"));
      backups.push({
        id: entry.name,
        name: typeof manifest.name === "string" ? manifest.name : entry.name,
        originalPath: typeof manifest.originalPath === "string" ? manifest.originalPath : void 0,
        movedAt: typeof manifest.movedAt === "string" ? manifest.movedAt : void 0,
        restorable: resolveSkillPath(manifest.originalPath, roots) !== void 0
      });
    } catch {
    }
  }
  return backups.sort((a, b) => String(b.movedAt ?? "").localeCompare(String(a.movedAt ?? "")));
}
async function restoreSkillBackup(id, roots) {
  if (typeof id !== "string" || id === "" || id.includes("/") || id.includes("\\") || id.includes("..")) {
    throw new Error("invalid backup id");
  }
  const dir = path4.join(skillBackupDir(), id);
  let manifest;
  try {
    manifest = JSON.parse(await readFile3(path4.join(dir, "manifest.json"), "utf8"));
  } catch {
    throw new Error("that backup is gone");
  }
  const original = resolveSkillPath(manifest.originalPath, roots);
  if (original === void 0) throw new Error("that backup no longer points inside a skill root");
  if (await exists(original)) {
    throw new Error(`${path4.basename(original)} is occupied again \u2014 move it away first`);
  }
  await rename2(path4.join(dir, path4.basename(original)), original);
  const done = path4.join(skillBackupDir(), ".restored");
  await mkdir(done, { recursive: true });
  await rename2(dir, path4.join(done, id)).catch(() => {
  });
  return { restored: original };
}
function revealSkill(target, revealPath) {
  const show = typeof revealPath === "string" && revealPath !== "" ? revealPath : target;
  try {
    if (process.platform === "win32") {
      spawn("explorer.exe", [`/select,${show}`], { detached: true, stdio: "ignore" }).unref();
      return true;
    }
    if (process.platform === "darwin") {
      spawn("open", ["-R", show], { detached: true, stdio: "ignore" }).unref();
      return true;
    }
    spawn("xdg-open", [path4.dirname(show)], { detached: true, stdio: "ignore" }).unref();
    return true;
  } catch {
    return false;
  }
}

// src/skills-manager-sync.js
import { createHash, randomUUID } from "node:crypto";
import { mkdir as mkdir2, readFile as readFile4, realpath as realpath3, rename as rename3, rm, writeFile as writeFile3 } from "node:fs/promises";
import os2 from "node:os";
import path5 from "node:path";
var stateWriteQueue = Promise.resolve();
function enqueueWrite(task) {
  const run = stateWriteQueue.then(task, task);
  stateWriteQueue = run.catch(() => {
  });
  return run;
}
function skillsManagerStatePath() {
  return path5.join(dshHome(), "skills-manager", "state.json");
}
async function readSkillsManagerState() {
  try {
    const raw = await readFile4(skillsManagerStatePath(), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function isDisabledBySkillsManager(state, sourceKey, skillName) {
  if (!state || !sourceKey || !skillName) return false;
  if (state.sources && state.sources[sourceKey] === false) return true;
  const list = state.disabledSkills?.[sourceKey];
  return Array.isArray(list) && list.includes(skillName);
}
function normalizePathForCompare(p) {
  const resolved = path5.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
async function projectSourceKey(prefix, cwd) {
  if (typeof cwd !== "string" || cwd.trim() === "") return void 0;
  let canonical = path5.resolve(cwd);
  try {
    canonical = await realpath3(canonical);
  } catch {
  }
  const identity = normalizePathForCompare(canonical);
  const hash = createHash("sha256").update(identity).digest("hex").slice(0, 16);
  return `${prefix}:${hash}`;
}
function projectAgentsSourceKey(cwd) {
  return projectSourceKey("project-agents", cwd);
}
function projectDshSourceKey(cwd) {
  return projectSourceKey("project-dsh", cwd);
}
async function sourceKeyForSkillPath(targetPath, cwd) {
  if (typeof targetPath !== "string" || targetPath === "") return void 0;
  const parent = normalizePathForCompare(path5.dirname(targetPath));
  const dshRoot = normalizePathForCompare(path5.join(dshHome(), "skills"));
  if (parent === dshRoot) return "dsh";
  const agentsHome = process.env.DSH_AGENTS_HOME ?? path5.join(os2.homedir(), ".agents");
  const agentsRoot = normalizePathForCompare(path5.join(agentsHome, "skills"));
  if (parent === agentsRoot) return "agents";
  if (typeof cwd === "string" && cwd.trim() !== "") {
    let canonicalCwd = path5.resolve(cwd);
    try {
      canonicalCwd = await realpath3(canonicalCwd);
    } catch {
    }
    const candidates = /* @__PURE__ */ new Set([normalizePathForCompare(cwd), normalizePathForCompare(canonicalCwd)]);
    for (const root of candidates) {
      if (parent === normalizePathForCompare(path5.join(root, ".agents", "skills"))) {
        return projectAgentsSourceKey(cwd);
      }
      if (parent === normalizePathForCompare(path5.join(root, ".dsh", "skills"))) {
        return projectDshSourceKey(cwd);
      }
    }
  }
  const agentsMarker = `${path5.sep}.agents${path5.sep}skills`;
  if (parent.endsWith(agentsMarker)) {
    const projectRoot = parent.slice(0, -agentsMarker.length);
    if (projectRoot !== "") return projectAgentsSourceKey(projectRoot);
  }
  const dshMarker = `${path5.sep}.dsh${path5.sep}skills`;
  if (parent.endsWith(dshMarker)) {
    const projectRoot = parent.slice(0, -dshMarker.length);
    if (projectRoot !== "") return projectDshSourceKey(projectRoot);
  }
  return void 0;
}
function setSkillsManagerSkillEnabled(sourceKey, skillName, enabled) {
  return enqueueWrite(async () => {
    const file = skillsManagerStatePath();
    let current = await readSkillsManagerState();
    if (!current) {
      current = {
        version: 1,
        sources: {},
        disabledSkills: {},
        enabledSkills: {},
        categories: {},
        categoryMembers: {},
        categoryOrder: {},
        customNotes: {}
      };
    }
    const disabledSkills = { ...current.disabledSkills ?? {} };
    const enabledSkills = { ...current.enabledSkills ?? {} };
    const disabledSet = new Set(Array.isArray(disabledSkills[sourceKey]) ? disabledSkills[sourceKey] : []);
    const enabledSet = new Set(Array.isArray(enabledSkills[sourceKey]) ? enabledSkills[sourceKey] : []);
    if (enabled) {
      disabledSet.delete(skillName);
      enabledSet.add(skillName);
    } else {
      enabledSet.delete(skillName);
      disabledSet.add(skillName);
    }
    disabledSkills[sourceKey] = [...disabledSet].sort();
    enabledSkills[sourceKey] = [...enabledSet].sort();
    const next = {
      ...current,
      version: current.version ?? 1,
      disabledSkills,
      enabledSkills
    };
    await mkdir2(path5.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`;
    try {
      await writeFile3(tmp, `${JSON.stringify(next, null, 2)}
`, "utf8");
      await rename3(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {
      });
      throw error;
    }
    return { sourceKey, name: skillName, enabled: enabled === true };
  });
}

// src/index.js
var inject = ["webServer", "systemPrompt"];
var SECTION_ORDER = 215;
var SKILL_PICKER_GUIDANCE = "\u672C\u673A\u5DF2\u5B89\u88C5 dsh-skill-picker \u63D2\u4EF6\uFF08Web GUI \u7684\u6280\u80FD\u9009\u62E9\u5668\uFF09\uFF1A\u8F93\u5165\u6846\u65C1\u6709\u6280\u80FD\u6309\u94AE\uFF0C\u7528\u6237\u70B9\u9009\u6280\u80FD\u540E\u4F1A\u628A `/\u6280\u80FD\u540D`\uFF08\u5982 /duo-xuan-pi-gai\uFF09\u63D2\u5165\u53D1\u9001\u6846\u5E76\u968F\u6D88\u606F\u53D1\u51FA\u3002DSH \u5B98\u65B9\u673A\u5236\u4F1A\u628A\u7528\u6237\u6D88\u606F\u91CC\u7684 `/\u6280\u80FD\u540D` \u624B\u52BF\u5F53\u4F5C\u6280\u80FD\u76F4\u63A5\u8C03\u7528\u5E76\u81EA\u52A8\u52A0\u8F7D\u6280\u80FD\u5185\u5BB9\u2014\u2014\u4F60\u7167\u5E38\u6309\u52A0\u8F7D\u540E\u7684\u6280\u80FD\u6307\u4EE4\u6267\u884C\u5373\u53EF\uFF0C\u65E0\u9700\u989D\u5916\u64CD\u4F5C\u3002\u7528\u6237\u8BF4\u300C\u6280\u80FD\u9009\u62E9\u5668 / \u9009\u4E2A\u6280\u80FD / \u6280\u80FD\u5217\u8868\u300D\u65F6\u5373\u6307\u672C\u63D2\u4EF6\u3002";
function userSkillsDir() {
  const home = process.env.DSH_HOME ?? path6.join(os3.homedir(), ".dsh");
  return path6.join(home, "skills");
}
function userAgentsSkillsDir() {
  const agentsHome = process.env.DSH_AGENTS_HOME ?? path6.join(os3.homedir(), ".agents");
  return path6.join(agentsHome, "skills");
}
function frontmatterBlock(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return match === null ? void 0 : match[1];
}
function parseFrontmatter(content) {
  const block = frontmatterBlock(content);
  if (block === void 0) return {};
  const out = {};
  for (const line of block.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const value = kv[2].trim().replace(/^["']|["']$/g, "");
    if (value !== "") out[kv[1]] = value;
  }
  return out;
}
function hasFrontmatterKey(content, key) {
  const block = frontmatterBlock(content);
  if (block === void 0) return false;
  return block.split(/\r?\n/).some((line) => {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    return kv !== null && kv[1] === key;
  });
}
var LEGACY_INVOCATION_KEYS = ["disableModelInvocation", "modelInvocable", "userInvocable"];
function frontmatterBoolean(meta, key) {
  if (!Object.hasOwn(meta, key)) return void 0;
  const value = meta[key];
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1") return true;
  if (value === 0 || value === "0") return false;
  if (typeof value === "string") {
    switch (value.toLowerCase()) {
      case "true":
      case "yes":
      case "on":
        return true;
      case "false":
      case "no":
      case "off":
        return false;
    }
  }
  throw new TypeError(`frontmatter field "${key}" must be a boolean`);
}
function isUserInvocableSkill(meta, content) {
  for (const legacy of LEGACY_INVOCATION_KEYS) {
    if (hasFrontmatterKey(content, legacy)) return false;
  }
  try {
    return frontmatterBoolean(meta, "user-invocable") !== false;
  } catch {
    return false;
  }
}
function isModelInvocableSkill(meta) {
  try {
    return frontmatterBoolean(meta, "disable-model-invocation") !== true;
  } catch {
    return true;
  }
}
async function scanSkillsDirInto(map, dir, syncContext) {
  let entries;
  try {
    entries = await readdir3(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!await isDirectoryEntry(dir, entry)) continue;
    const skillDir = path6.join(dir, entry.name);
    let content;
    let entryFile = ENTRY;
    let disabled = false;
    try {
      content = await readFile5(path6.join(skillDir, ENTRY), "utf8");
    } catch {
      try {
        content = await readFile5(path6.join(skillDir, DISABLED_ENTRY), "utf8");
        entryFile = DISABLED_ENTRY;
        disabled = true;
      } catch {
        continue;
      }
    }
    const meta = parseFrontmatter(content);
    if (!isUserInvocableSkill(meta, content)) continue;
    const skillName = meta.name ?? entry.name;
    if (!disabled && isDisabledBySkillsManager(syncContext?.state, syncContext?.sourceKey, skillName)) {
      disabled = true;
    }
    map.set(skillName, {
      name: skillName,
      description: meta.description ?? "",
      path: skillDir,
      entry: entryFile,
      disabled,
      modelInvocable: isModelInvocableSkill(meta)
    });
  }
}
async function scanSkills(cwd) {
  const mgrState = await readSkillsManagerState();
  const map = /* @__PURE__ */ new Map();
  await scanSkillsDirInto(map, userAgentsSkillsDir(), { state: mgrState, sourceKey: "agents" });
  await scanSkillsDirInto(map, userSkillsDir(), { state: mgrState, sourceKey: "dsh" });
  if (typeof cwd === "string" && cwd !== "") {
    const projAgentsKey = await projectAgentsSourceKey(cwd);
    const projDshKey = await projectDshSourceKey(cwd);
    await scanSkillsDirInto(map, path6.join(cwd, ".agents", "skills"), { state: mgrState, sourceKey: projAgentsKey });
    await scanSkillsDirInto(map, path6.join(cwd, ".dsh", "skills"), { state: mgrState, sourceKey: projDshKey });
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}
function reportUiSkillPatches(report, io = console) {
  const files = report?.files ?? [];
  const errors = report?.errors ?? [];
  const stale = files.filter((file) => file.noop.length > 0);
  if (stale.length > 0) {
    io.warn("[dsh-skill-picker] ui-skill patch: anchors not found, enhancement NOT applied (the official implementation likely changed):", JSON.stringify(stale));
  }
  const changed = files.filter((file) => file.patched.length > 0);
  const debug = process.env.DSH_SKILL_PICKER_LOG === "debug";
  if (debug) {
    io.log("[dsh-skill-picker] ui-skill patch report (debug):", JSON.stringify({ files, errors }));
  } else if (changed.length > 0) {
    io.log("[dsh-skill-picker] ui-skill patch report:", JSON.stringify({ files: changed, errors }));
  } else if (errors.length > 0) {
    io.warn("[dsh-skill-picker] ui-skill patch errors:", JSON.stringify(errors));
  }
}
function sharedStateFile() {
  return path6.join(dshHome(), "dsh-skill-picker-state.json");
}
var MAX_PINS_PER_WORKSPACE = 50;
var MAX_WORKSPACES = 100;
function normalizeWorkspaceKey(key) {
  if (typeof key !== "string") return "";
  const trimmed = key.trim();
  if (trimmed === "") return "";
  if (trimmed.includes("\\") || trimmed.includes("/") || /^[A-Za-z]:/.test(trimmed)) {
    const isUnc = trimmed.startsWith("\\\\") || trimmed.startsWith("//");
    let normalized = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
    if (isUnc && !normalized.startsWith("//")) normalized = `/${normalized}`;
    if (normalized.length > 1 && normalized.endsWith("/") && !/^[A-Za-z]:\/$/.test(normalized)) {
      normalized = normalized.slice(0, -1);
    }
    if (/^[A-Za-z]:/.test(normalized)) {
      normalized = normalized.toLowerCase();
    }
    return normalized;
  }
  return trimmed;
}
function normalizeUsageMap(rawUsage) {
  const usage = {};
  if (rawUsage === null || rawUsage === void 0 || typeof rawUsage !== "object" || Array.isArray(rawUsage)) {
    return usage;
  }
  for (const [name, entry] of Object.entries(rawUsage)) {
    if (typeof name !== "string" || name === "") continue;
    const record = entry !== null && typeof entry === "object" ? entry : {};
    const count = Number.isFinite(record.count) ? Math.max(0, Math.trunc(record.count)) : 0;
    const lastUsed = Number.isFinite(record.lastUsed) ? Math.max(0, Math.trunc(record.lastUsed)) : 0;
    if (count === 0 && lastUsed === 0) continue;
    usage[name] = { count, lastUsed };
  }
  return usage;
}
function normalizePinList(list, max = Infinity) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const item of list) {
    if (typeof item !== "string" || item === "" || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}
function normalizeSharedState(value) {
  const source = value !== null && typeof value === "object" ? value : {};
  const revision = Number.isFinite(source.revision) ? Math.max(0, Math.trunc(source.revision)) : 0;
  const pinned = normalizePinList(source.pinned);
  const usage = normalizeUsageMap(source.usage);
  const rawPinnedByWs = source.pinnedByWorkspace !== null && typeof source.pinnedByWorkspace === "object" && !Array.isArray(source.pinnedByWorkspace) ? source.pinnedByWorkspace : {};
  const pinnedByWorkspaceAll = {};
  for (const [rawKey, rawList] of Object.entries(rawPinnedByWs)) {
    const wsKey = normalizeWorkspaceKey(rawKey);
    if (wsKey === "" || !Array.isArray(rawList)) continue;
    pinnedByWorkspaceAll[wsKey] = normalizePinList(rawList, MAX_PINS_PER_WORKSPACE);
  }
  const rawUsageByWs = source.usageByWorkspace !== null && typeof source.usageByWorkspace === "object" && !Array.isArray(source.usageByWorkspace) ? source.usageByWorkspace : {};
  const usageByWorkspaceAll = {};
  for (const [rawKey, rawMap] of Object.entries(rawUsageByWs)) {
    const wsKey = normalizeWorkspaceKey(rawKey);
    if (wsKey === "") continue;
    const normalizedMap = normalizeUsageMap(rawMap);
    if (Object.keys(normalizedMap).length === 0) continue;
    usageByWorkspaceAll[wsKey] = normalizedMap;
  }
  const allWsKeys = [.../* @__PURE__ */ new Set([...Object.keys(pinnedByWorkspaceAll), ...Object.keys(usageByWorkspaceAll)])];
  const keptKeys = allWsKeys.length > MAX_WORKSPACES ? new Set(allWsKeys.slice(-MAX_WORKSPACES)) : null;
  const pinnedByWorkspace = {};
  for (const [wsKey, list] of Object.entries(pinnedByWorkspaceAll)) {
    if (keptKeys !== null && !keptKeys.has(wsKey)) continue;
    pinnedByWorkspace[wsKey] = list;
  }
  const usageByWorkspace = {};
  for (const [wsKey, map] of Object.entries(usageByWorkspaceAll)) {
    if (keptKeys !== null && !keptKeys.has(wsKey)) continue;
    usageByWorkspace[wsKey] = map;
  }
  return {
    version: 2,
    revision,
    pinned,
    pinnedByWorkspace,
    usage,
    usageByWorkspace
  };
}
var stateMutationQueue = Promise.resolve();
function enqueueStateMutation(task) {
  const run = stateMutationQueue.then(task, task);
  stateMutationQueue = run.catch(() => {
  });
  return run;
}
async function readSharedState() {
  try {
    return normalizeSharedState(JSON.parse(await readFile5(sharedStateFile(), "utf8")));
  } catch {
    return null;
  }
}
async function writeSharedStateUnlocked(state) {
  const normal = normalizeSharedState(state);
  const file = sharedStateFile();
  await mkdir3(path6.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${randomUUID2()}`;
  try {
    await writeFile4(tmp, `${JSON.stringify(normal, null, 2)}
`, "utf8");
    await rename4(tmp, file);
  } catch (error) {
    await rm2(tmp, { force: true }).catch(() => {
    });
    throw error;
  }
  return normal;
}
function writeSharedState(state) {
  return enqueueStateMutation(() => writeSharedStateUnlocked(state));
}
function applyLegacyPut(stored, incomingRaw, migrate) {
  const incoming = normalizeSharedState(incomingRaw);
  const base = stored ?? normalizeSharedState(null);
  let pinned;
  let usage;
  if (migrate && stored !== null) {
    const mergedPinned = [...base.pinned];
    for (const name of incoming.pinned) {
      if (!mergedPinned.includes(name)) mergedPinned.push(name);
    }
    pinned = mergedPinned;
    usage = { ...base.usage };
    for (const [name, entry] of Object.entries(incoming.usage)) {
      const previous = usage[name];
      usage[name] = previous === void 0 ? entry : { count: Math.max(previous.count, entry.count), lastUsed: Math.max(previous.lastUsed, entry.lastUsed) };
    }
  } else {
    pinned = incoming.pinned;
    usage = incoming.usage;
  }
  return normalizeSharedState({
    version: 2,
    revision: (stored?.revision ?? 0) + 1,
    pinned,
    pinnedByWorkspace: base.pinnedByWorkspace,
    usage,
    usageByWorkspace: base.usageByWorkspace
  });
}
function applyIncrementalPatch(stored, body) {
  const base = stored ?? normalizeSharedState(null);
  const op = typeof body?.op === "string" ? body.op : "";
  if (op === "setWorkspacePins") {
    const wsKey = normalizeWorkspaceKey(body?.workspaceKey);
    if (wsKey === "") {
      return { status: 400, payload: { ok: false, code: "INVALID_WORKSPACE_KEY", error: "workspaceKey is required" } };
    }
    if (!Array.isArray(body?.pinned)) {
      return { status: 400, payload: { ok: false, code: "INVALID_PINNED", error: "pinned must be an array" } };
    }
    if (body?.expectedRevision !== void 0 && body?.expectedRevision !== null) {
      if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 0) {
        return { status: 400, payload: { ok: false, code: "INVALID_REVISION", error: "expectedRevision must be a non-negative integer" } };
      }
      if (base.revision !== body.expectedRevision) {
        return { status: 409, payload: { ok: false, code: "REVISION_CONFLICT", state: base } };
      }
    }
    const nextPinnedByWorkspace = { ...base.pinnedByWorkspace };
    delete nextPinnedByWorkspace[wsKey];
    nextPinnedByWorkspace[wsKey] = normalizePinList(body.pinned, MAX_PINS_PER_WORKSPACE);
    const nextState = normalizeSharedState({
      ...base,
      version: 2,
      revision: base.revision + 1,
      pinnedByWorkspace: nextPinnedByWorkspace
    });
    return { status: 200, nextState };
  }
  if (op === "recordUsage") {
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (name === "") {
      return { status: 400, payload: { ok: false, code: "INVALID_SKILL_NAME", error: "name is required" } };
    }
    const ts = Number.isFinite(body?.now) && body.now >= 0 ? Math.trunc(body.now) : Date.now();
    const prevGlobal = base.usage[name];
    const nextUsage = {
      ...base.usage,
      [name]: {
        count: (prevGlobal?.count ?? 0) + 1,
        lastUsed: Math.max(prevGlobal?.lastUsed ?? 0, ts)
      }
    };
    const nextUsageByWorkspace = { ...base.usageByWorkspace };
    const wsKey = normalizeWorkspaceKey(body?.workspaceKey);
    if (wsKey !== "") {
      const prevWsMap = nextUsageByWorkspace[wsKey] ?? {};
      const prevWs = prevWsMap[name];
      delete nextUsageByWorkspace[wsKey];
      nextUsageByWorkspace[wsKey] = {
        ...prevWsMap,
        [name]: {
          count: (prevWs?.count ?? 0) + 1,
          lastUsed: Math.max(prevWs?.lastUsed ?? 0, ts)
        }
      };
    }
    const nextState = normalizeSharedState({
      ...base,
      version: 2,
      revision: base.revision + 1,
      usage: nextUsage,
      usageByWorkspace: nextUsageByWorkspace
    });
    return { status: 200, nextState };
  }
  return { status: 400, payload: { ok: false, code: "UNKNOWN_OP", error: `unknown op: ${op}` } };
}
async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1e6) throw new Error("shared state body too large");
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function handleSharedState(req, res, url, options = {}) {
  const json = (code, payload) => {
    res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  };
  const admitted = admitOwnerRequest(options?.ctx, req, options ?? {});
  if (!admitted.ok) {
    json(admitted.status, { ok: false, code: admitted.code, error: admitted.error });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (!hasJsonContentType(req)) {
      json(415, {
        ok: false,
        code: "UNSUPPORTED_MEDIA_TYPE",
        error: "state writes require content-type: application/json"
      });
      return;
    }
    const originCheck = verifyWriteOrigin(req, url);
    if (!originCheck.ok) {
      json(originCheck.status, originCheck);
      return;
    }
  }
  try {
    if (req.method === "PATCH") {
      const body = await readJsonBody(req);
      const outcome = await enqueueStateMutation(async () => {
        const stored = await readSharedState();
        const result = applyIncrementalPatch(stored, body);
        if (result.nextState === void 0) return result;
        const saved = await writeSharedStateUnlocked(result.nextState);
        return { status: 200, payload: { ok: true, state: saved } };
      });
      json(outcome.status, outcome.payload);
      return;
    }
    if (req.method === "PUT" || req.method === "POST") {
      const incoming = await readJsonBody(req);
      const migrate = url.searchParams.get("migrate") === "1";
      const saved = await enqueueStateMutation(async () => {
        const stored = await readSharedState();
        const next = applyLegacyPut(stored, incoming, migrate);
        return writeSharedStateUnlocked(next);
      });
      json(200, { ok: true, state: saved });
      return;
    }
    json(200, { ok: true, state: await readSharedState() });
  } catch (error) {
    json(500, { ok: false, error: String(error?.message ?? error) });
  }
}
function allSkillRoots(cwd) {
  const roots = [userAgentsSkillsDir(), userSkillsDir()];
  if (typeof cwd === "string" && cwd !== "") {
    roots.push(path6.join(cwd, ".agents", "skills"), path6.join(cwd, ".dsh", "skills"));
  }
  return roots;
}
async function handleSkillOp(req, res, url, options = {}) {
  const json = (code, payload) => {
    res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  };
  const admitted = admitOwnerRequest(options?.ctx, req, options ?? {});
  if (!admitted.ok) {
    json(admitted.status, { ok: false, code: admitted.code, error: admitted.error });
    return;
  }
  if (req.method !== "POST") {
    json(405, { ok: false, error: "POST only" });
    return;
  }
  if (!hasJsonContentType(req)) {
    json(415, {
      ok: false,
      code: "UNSUPPORTED_MEDIA_TYPE",
      error: "skill operations require content-type: application/json"
    });
    return;
  }
  const originCheck = verifyWriteOrigin(req, url);
  if (!originCheck.ok) {
    json(originCheck.status, originCheck);
    return;
  }
  try {
    const body = await readJsonBody(req);
    const cwdCheck = await resolveSafeWorkspaceCwd(url.searchParams.get("cwd") ?? void 0, options);
    if (!cwdCheck.ok) {
      json(cwdCheck.status, { ok: false, code: cwdCheck.code, error: cwdCheck.error });
      return;
    }
    const cwd = cwdCheck.cwd;
    const roots = allSkillRoots(cwd);
    const action = String(body?.action ?? "");
    if (action === "backups") {
      json(200, { ok: true, backups: await listSkillBackups(roots) });
      return;
    }
    if (action === "restore") {
      json(200, { ok: true, ...await restoreSkillBackup(body?.id, roots) });
      return;
    }
    const name = String(body?.name ?? "");
    if (name === "") {
      json(400, { ok: false, error: "name is required" });
      return;
    }
    const known = (await scanSkills(cwd)).find((skill) => skill.name === name);
    if (known === void 0) {
      json(404, { ok: false, error: `no skill named "${name}"` });
      return;
    }
    const target = resolveSkillPath(known.path, roots);
    if (target === void 0) {
      json(403, { ok: false, error: "that skill lives outside the skill roots" });
      return;
    }
    const syncSourceKey = await sourceKeyForSkillPath(target, cwd);
    if (action === "disable") {
      if (syncSourceKey !== void 0) {
        await setSkillsManagerSkillEnabled(syncSourceKey, known.name, false);
        json(200, { ok: true, entry: known.entry, disabled: true, syncedToSkillsManager: true });
        return;
      }
      json(200, { ok: true, ...await setSkillDisabled(target, true) });
      return;
    }
    if (action === "enable") {
      if (syncSourceKey !== void 0) {
        await setSkillsManagerSkillEnabled(syncSourceKey, known.name, true);
        if (known.entry === DISABLED_ENTRY) {
          const restored = await setSkillDisabled(target, false);
          json(200, { ok: true, ...restored, syncedToSkillsManager: true });
          return;
        }
        json(200, { ok: true, entry: known.entry, disabled: false, syncedToSkillsManager: true });
        return;
      }
      json(200, { ok: true, ...await setSkillDisabled(target, false) });
      return;
    }
    if (action === "reveal") {
      json(200, { ok: true, revealed: revealSkill(target) });
      return;
    }
    if (action === "uninstall") {
      json(200, { ok: true, ...await uninstallSkill(target) });
      return;
    }
    json(400, { ok: false, error: `unknown action: ${action}` });
  } catch (error) {
    json(500, { ok: false, error: String(error?.message ?? error) });
  }
}
var workflowScanCaches = /* @__PURE__ */ new Map();
function workflowFingerprint(info) {
  return `${info.mtimeMs}:${info.size}:${info.ctimeMs}`;
}
function summarizeWorkflow(name, file, workflow) {
  const nodes = Array.isArray(workflow?.nodes) ? workflow.nodes : [];
  const keywords = [...new Set(nodes.flatMap((node) => [node?.data?.label, node?.data?.description]).filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim().slice(0, 120)))].slice(0, 20);
  return {
    name,
    file,
    workflowId: typeof workflow?.workflowId === "string" ? workflow.workflowId : null,
    nodeCount: nodes.length,
    ...typeof workflow?.description === "string" && workflow.description.trim() ? { description: workflow.description.trim() } : {},
    keywords,
    isTest: /^verify-/i.test(name) || /^\d+$/.test(name)
  };
}
async function scanWorkflows(dir) {
  let entries;
  try {
    entries = await readdir3(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      workflowScanCaches.delete(dir);
      return [];
    }
    throw error;
  }
  let cache = workflowScanCaches.get(dir);
  if (cache === void 0) {
    cache = /* @__PURE__ */ new Map();
    workflowScanCaches.set(dir, cache);
  }
  const seen = /* @__PURE__ */ new Set();
  const scanned = await Promise.all(entries.map(async (entry) => {
    if (!entry.isFile() || !entry.name.endsWith(".json")) return null;
    const file = path6.join(dir, entry.name);
    seen.add(file);
    let info;
    try {
      info = await lstat(file);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (!info.isFile()) return null;
    const fingerprint = workflowFingerprint(info);
    const cached = cache.get(file);
    let summary;
    if (cached !== void 0 && cached.fingerprint === fingerprint) {
      summary = cached.summary;
    } else {
      let workflow;
      try {
        workflow = JSON.parse(await readFile5(file, "utf8"));
      } catch (error) {
        if (error instanceof SyntaxError || error.code === "ENOENT") {
          cache.delete(file);
          return null;
        }
        throw error;
      }
      summary = summarizeWorkflow(entry.name.slice(0, -5), entry.name, workflow);
      cache.set(file, { fingerprint, summary });
    }
    return { ...summary, mtimeMs: info.mtimeMs, updatedAt: new Date(info.mtimeMs).toISOString() };
  }));
  for (const file of cache.keys()) {
    if (!seen.has(file)) cache.delete(file);
  }
  return scanned.filter(Boolean).sort((a, b) => Number(a.isTest) - Number(b.isTest) || b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
}
function admitWorkflowsPeer(peer) {
  if (!peer || typeof peer !== "object" || peer.principal?.kind !== "owner") {
    return {
      ok: false,
      status: 403,
      code: "OWNER_REQUIRED",
      error: `Owner peer required, got "${String(peer?.principal?.kind)}".`
    };
  }
  if (peer.signal?.aborted !== false) {
    return {
      ok: false,
      status: 401,
      code: "PEER_INACTIVE",
      error: "Host-verified peer is invalid or no longer active."
    };
  }
  return { ok: true, peer };
}
function apply(ctx, config = {}) {
  const routeOptions = {
    ctx,
    connectionCtx: void 0,
    allowUnauthenticatedInTests: config?.allowUnauthenticatedInTests === true,
    allowedCwdRoots: config?.allowedCwdRoots,
    workspaceRegistryPath: config?.workspaceRegistryPath
  };
  if (typeof ctx?.inject === "function") {
    ctx.inject(["connection"], (connCtx) => {
      routeOptions.connectionCtx = connCtx;
      return () => {
        if (routeOptions.connectionCtx === connCtx) routeOptions.connectionCtx = void 0;
      };
    });
  }
  ctx.effect(() => {
    const handler = async (req, res, peer) => {
      try {
        const url = new URL(req.url ?? "/", "http://dsh");
        if (url.pathname === "/dsh-skill-picker/state") {
          await handleSharedState(req, res, url, routeOptions);
          return;
        }
        if (url.pathname === "/dsh-skill-picker/skill") {
          await handleSkillOp(req, res, url, routeOptions);
          return;
        }
        if (url.pathname === "/dsh-skill-picker/workflows") {
          const admitted2 = peer === void 0 ? admitOwnerRequest(ctx, req, routeOptions) : admitWorkflowsPeer(peer);
          if (!admitted2.ok) {
            res.writeHead(admitted2.status, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, code: admitted2.code, error: admitted2.error }));
            return;
          }
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405, { "content-type": "application/json; charset=utf-8", allow: "GET, HEAD" });
            res.end(JSON.stringify({ ok: false, error: "GET and HEAD only" }));
            return;
          }
          const workflows = await scanWorkflows(config.workflowsDir ?? path6.join(dshHome(), "workflow-lite", "workflows"));
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(req.method === "HEAD" ? void 0 : JSON.stringify({ ok: true, workflows }));
          return;
        }
        const admitted = admitOwnerRequest(ctx, req, routeOptions);
        if (!admitted.ok) {
          res.writeHead(admitted.status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, code: admitted.code, error: admitted.error }));
          return;
        }
        const cwdParam = url.searchParams.get("cwd") ?? void 0;
        const cwdCheck = await resolveSafeWorkspaceCwd(cwdParam, routeOptions);
        const skills = await scanSkills(cwdCheck.ok ? cwdCheck.cwd : void 0);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: true,
          complete: true,
          skills,
          ...cwdCheck.ok ? {} : { cwdRejected: true, cwdCode: cwdCheck.code, cwdError: cwdCheck.error }
        }));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
      }
    };
    return ctx.webServer.register({ kind: "prefix", path: "/dsh-skill-picker", handler });
  }, "dsh-skill-picker: routes");
  ctx.effect(() => ctx.systemPrompt.section({
    name: "plugin:skill-picker",
    order: SECTION_ORDER,
    text: SKILL_PICKER_GUIDANCE
  }), "dsh-skill-picker: prompt section");
  ctx.effect(() => {
    const enabled = process.env.DSH_SKILL_PICKER_FILE_PATCH === "1";
    const task = enabled ? healUiSkillPatches().then((report) => reportUiSkillPatches(report)) : revertUiSkillPatches().then((report) => {
      if (report.restored.length > 0) {
        console.log(
          "[dsh-skill-picker] ui-skill patch retired; restored original file(s):",
          report.restored.join(", ")
        );
      }
      if (report.errors.length > 0) {
        console.warn("[dsh-skill-picker] ui-skill restore errors:", JSON.stringify(report.errors));
      }
    });
    task.catch((error) => {
      console.warn("[dsh-skill-picker] ui-skill patch failed:", error);
    });
    return () => {
    };
  }, "dsh-skill-picker: ui-skill self-heal patch");
}
export {
  SKILL_PICKER_GUIDANCE,
  apply,
  handleSharedState,
  handleSkillOp,
  inject,
  normalizeSharedState,
  normalizeWorkspaceKey,
  readSharedState,
  reportUiSkillPatches,
  scanSkills,
  writeSharedState
};
//# sourceMappingURL=index.js.map
