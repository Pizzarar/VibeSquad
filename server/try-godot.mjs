// Godot Web export build step for Try: detects project.godot, picks a matching engine from an allowed list of installed
// engines, writes a fresh single-threaded Web preset + gl_compatibility web renderer override in the preview's managed copy
// only, imports, exports web release into the preview output folder, and precompresses large web assets (.wasm, .pck, .js).
//
// Security: Godot import runs branch scripts (@tool / EditorImportPlugin), so every Godot import and export runs
// inside bubblewrap (own PID/net/ipc/uts/cgroup/user namespaces, --unshare-all --unshare-user --disable-userns without
// --share-net, --die-with-parent, --new-session, --cap-drop ALL, --clearenv). Only /usr, minimal system read-only paths (ld cache, fonts), the resolved
// engine binary and web export templates are bound read-only; only the preview's own scratch checkout and private HOME
// are writable, with fresh /tmp, /proc, /dev. Any worktree .git file or .git dir is masked so the host repo is never
// exposed. Every bound path is resolved and checked against symlinks before binding. If bubblewrap is missing or fails
// to start, the build is refused (never runs unboxed).
//
// We deliberately do NOT share a per-project .godot/ import cache across branches because one branch's import scripts
// could poison another branch's cache. Every write inside the managed copy refuses symlinks and uses
// O_CREAT|O_EXCL|O_NOFOLLOW temp files + atomic rename. Raw Godot output is never forwarded to the UI or server logs.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as FS,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, posix, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { gitExecOffLoop } from "./git-spawn.mjs";
import { PreviewError } from "./preview-safe.mjs";

const BWRAP_PATH = "/usr/bin/bwrap";
const SYSTEMD_RUN_PATH = "/usr/bin/systemd-run";
const SYSTEMCTL_PATH = "/usr/bin/systemctl";
const SANDBOX_WORK = "/work";
const SANDBOX_HOME = "/vs-home";
const SANDBOX_ENGINE = "/opt/godot/engine";
const SANDBOX_TPL_DIR = "/opt/godot/templates";
const SANDBOX_TPL_RELEASE = `${SANDBOX_TPL_DIR}/web_nothreads_release.zip`;
const SANDBOX_TPL_DEBUG = `${SANDBOX_TPL_DIR}/web_nothreads_debug.zip`;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const CAPTURE_EDGE_BYTES = 64 * 1024;
// Caps chosen with generous headroom from a measured real headless import + web export (~29.5 s total):
//   import: 18.0 s, 1536 MB peak RAM, 29 peak tasks, 291 MB scratch + 3.4 MB private HOME
//   export: 11.5 s,  821 MB peak RAM, 28 peak tasks, 342 MB scratch + 3.4 MB private HOME
const DEFAULT_MEMORY_MAX = "4G"; // ~2.7x measured 1.5 GB peak
const DEFAULT_TASKS_MAX = 128; // ~4.4x measured 29 peak tasks
const DEFAULT_TMPFS_BYTES = 512 * 1024 * 1024; // 512 MB cap on sandbox /tmp tmpfs
const DEFAULT_MAX_SCRATCH_BYTES = 2 * 1024 * 1024 * 1024; // ~6x measured 345 MB scratch + HOME peak
const DEFAULT_DISK_CHECK_INTERVAL_MS = 3000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024 * 1024; // 1 GB total raw output cap
const DEFAULT_MAX_GZIP_FILE_BYTES = 128 * 1024 * 1024; // 128 MB per-file .gz cap
const DEFAULT_MAX_GZIP_TOTAL_BYTES = 512 * 1024 * 1024; // 512 MB total .gz cap
const DEFAULT_GZIP_CONCURRENCY = 2;
const DEFAULT_OUTPUT_DIR = ".vs-godot-dist";
const DEFAULT_PRESET_NAME = "Web";
const PRESET_NAME_OK = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,60}$/;
const FILTER_ITEM_OK = /^[A-Za-z0-9_.*?\/ -]{1,120}$/;
const SCRIPT_LOC_RE = /\b(res:\/\/([A-Za-z0-9_./-]{1,200}\.(?:gd|gdshader|tscn|tres|cs))):(\d{1,6})\b/g;
const DEFAULT_EXCLUDES = [
  "addons/vs_playtest/*",
  "vs_playtest_adapter/*",
  "build_stamp.json",
  "override.cfg",
];

function insideReal(root, target) {
  try {
    const r = realpathSync(root);
    const q = realpathSync(target);
    return q === r || q.startsWith(r + sep);
  } catch {
    return false;
  }
}

function assertNotSymlink(target, label) {
  let st = null;
  try { st = lstatSync(target); } catch { return; }
  if (st.isSymbolicLink()) {
    throw new PreviewError("UNSAFE_SCRATCH", `${label} must not be a symlink.`);
  }
}

function assertNonSymlinkEntry(target, kind, label) {
  let st;
  try {
    st = lstatSync(target);
  } catch {
    throw new PreviewError("UNSAFE_SCRATCH", `${label} could not be verified.`);
  }
  if (st.isSymbolicLink()) {
    throw new PreviewError("UNSAFE_SCRATCH", `${label} must not be a symlink.`);
  }
  if (kind === "file" && !st.isFile()) {
    throw new PreviewError("UNSAFE_SCRATCH", `${label} must be a regular file.`);
  }
  if (kind === "dir" && !st.isDirectory()) {
    throw new PreviewError("UNSAFE_SCRATCH", `${label} must be a directory.`);
  }
  return realpathSync(target);
}

/** Format a timeout duration in plain words matching the actual limit used. */
export function formatTimeoutMessage(timeoutMs) {
  const ms = Math.max(1, Math.round(Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  if (ms >= 60_000 && ms % 60_000 === 0) {
    const mins = ms / 60_000;
    return `The build took longer than ${mins} ${mins === 1 ? "minute" : "minutes"} and was stopped.`;
  }
  if (ms >= 1000) {
    const secs = Math.ceil(ms / 1000);
    return `The build took longer than ${secs} ${secs === 1 ? "second" : "seconds"} and was stopped.`;
  }
  return `The build took longer than ${ms} ms and was stopped.`;
}

function formatByteLimit(bytes) {
  if (bytes >= 1024 * 1024 * 1024) {
    const gb = bytes / (1024 * 1024 * 1024);
    return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    const kb = bytes / 1024;
    return `${Number.isInteger(kb) ? kb : kb.toFixed(1)} KB`;
  }
  return `${bytes} bytes`;
}

/** Retain the first `edgeBytes` and last `edgeBytes` of a stream so both early and late script errors are visible. */
export function createHeadTailCapture(edgeBytes = CAPTURE_EDGE_BYTES) {
  const headChunks = [];
  let headBytes = 0;
  let tailBuf = Buffer.alloc(0);
  let truncated = false;

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;
      let rest = buf;
      if (headBytes < edgeBytes) {
        const take = Math.min(edgeBytes - headBytes, rest.length);
        headChunks.push(rest.subarray(0, take));
        headBytes += take;
        rest = rest.subarray(take);
      }
      if (rest.length > 0) {
        truncated = true;
        if (rest.length >= edgeBytes) {
          tailBuf = Buffer.from(rest.subarray(rest.length - edgeBytes));
        } else {
          const combined = Buffer.concat([tailBuf, rest]);
          tailBuf = combined.length > edgeBytes
            ? Buffer.from(combined.subarray(combined.length - edgeBytes))
            : combined;
        }
      }
    },
    toString() {
      const head = Buffer.concat(headChunks).toString("utf8");
      if (!truncated) return head;
      return `${head}\n${tailBuf.toString("utf8")}`;
    },
  };
}

/**
 * Write `content` to `targetPath` inside `rootDir` without ever following a symlink:
 * verifies parent realpath is inside `rootDir`, refuses a symlink at `targetPath`, writes to a fresh
 * O_CREAT|O_EXCL|O_NOFOLLOW temp file in the verified directory, then atomically renames over `targetPath`.
 */
function safeWriteFileInRoot(rootDir, targetPath, content) {
  const rootReal = realpathSync(rootDir);
  const parentReal = realpathSync(dirname(targetPath));
  if (parentReal !== rootReal && !parentReal.startsWith(rootReal + sep)) {
    throw new PreviewError("UNSAFE_SCRATCH", "Write target escapes the preview directory.");
  }
  const finalPath = join(parentReal, basename(targetPath));
  assertNotSymlink(finalPath, basename(targetPath));

  const tmpPath = join(parentReal, `.vs-tmp-${randomBytes(8).toString("hex")}`);
  const flags = FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | (FS.O_NOFOLLOW ?? 0);
  const fd = openSync(tmpPath, flags, 0o644);
  try {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
  } catch (err) {
    try { closeSync(fd); } catch {}
    rmSync(tmpPath, { force: true });
    throw err;
  }
  closeSync(fd);
  try {
    renameSync(tmpPath, finalPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export const GODOT_MAINLINES = Object.freeze([
  "refs/heads/master",
  "refs/heads/main",
  "refs/remotes/origin/master",
  "refs/remotes/origin/main",
]);

/**
 * Inspect `project.godot` in the git tree of `ref` (branch name or commit SHA), reading git objects only (never the checkout).
 * Returns `{ isGodot, kind }` where `kind` is `"file"` (regular blob 100644/100755), `"missing"`, `"symlink"` (120000),
 * `"dir"` (040000), or `"other"` (e.g. gitlink 160000).
 */
export async function inspectGodotRef(repoRoot, ref) {
  if (!repoRoot || typeof ref !== "string" || !ref.trim() || ref.startsWith("-")) {
    throw new PreviewError("BAD_REF", `invalid ref: ${JSON.stringify(ref)}`);
  }
  const res = await gitExecOffLoop(repoRoot, ["ls-tree", "-z", ref, "--", "project.godot"], 10_000, { maxBuffer: 64 * 1024 });
  if (!res.ok) {
    throw new PreviewError("GODOT_PROJECT_INVALID", "Could not read project.godot from git history.");
  }
  const entries = res.out.split("\0").filter(Boolean);
  if (!entries.length) return { isGodot: false, kind: "missing" };
  const [meta, path] = entries[0].split("\t");
  if (path !== "project.godot") return { isGodot: false, kind: "missing" };
  const [mode, type] = (meta ?? "").trim().split(/\s+/);
  if (type === "blob" && (mode === "100644" || mode === "100755")) {
    return { isGodot: true, kind: "file" };
  }
  if (mode === "120000") return { isGodot: false, kind: "symlink" };
  if (type === "tree" || mode === "040000") return { isGodot: false, kind: "dir" };
  return { isGodot: false, kind: "other" };
}

/** True when the repository's newest mainline ref has a regular `project.godot` file in its git tree. */
export async function isGodotMainline(repoRoot) {
  const res = await gitExecOffLoop(
    repoRoot,
    ["for-each-ref", "--sort=-committerdate", "--format=%(objectname)", ...GODOT_MAINLINES],
    10_000,
    { maxBuffer: 64 * 1024 },
  );
  if (!res.ok) {
    throw new PreviewError("GODOT_PROJECT_INVALID", "Could not read the project's mainline from git history.");
  }
  const baseSha = res.out.split("\n").map((s) => s.trim()).find(Boolean);
  if (!baseSha) return false;
  return (await inspectGodotRef(repoRoot, baseSha)).isGodot;
}

/** True when `dir` contains a regular (non-symlink) `project.godot` inside `dir`. */
export function isGodotProject(dir) {
  const file = join(dir, "project.godot");
  if (!existsSync(file) || !insideReal(dir, file)) return false;
  try {
    const st = lstatSync(file);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Parse `config/features=PackedStringArray(...)` from `project.godot` text. */
export function readGodotFeatures(projectText) {
  const text = String(projectText ?? "");
  const m = text.match(/^\s*config\/features\s*=\s*PackedStringArray\(([^)]*)\)/m);
  if (!m) return [];
  const out = [];
  for (const hit of m[1].matchAll(/"([^"]+)"/g)) out.push(hit[1]);
  return out;
}

/** Extract the required `major.minor` Godot version (e.g. `"4.8"`) from `project.godot`. */
export function requiredGodotMinor(projectText) {
  const features = readGodotFeatures(projectText);
  return features.find((f) => /^\d+\.\d+$/.test(f)) ?? null;
}

/** Parse a Godot version string or binary filename into structured parts + export template dir name. */
export function parseGodotVersion(text) {
  const s = String(text ?? "");
  // Matches: Godot_v4.8-dev7_linux.x86_64, godot-4.7.2-stable, 4.8.dev7.official.abc, 4.7.2.stable.official.def, godot-4.8-dev7
  const m = s.match(/(?:^|[^0-9])(\d+)\.(\d+)(?:\.(\d+))?(?:[.-](stable|rc\d*|beta\d*|dev\d*))?(?:[^0-9A-Za-z]|$)/i);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] !== undefined ? Number(m[3]) : null;
  const tag = (m[4] || "stable").toLowerCase();
  const baseVer = patch !== null ? `${major}.${minor}.${patch}` : `${major}.${minor}`;
  const templateVersion = `${baseVer}.${tag}`;
  return { major, minor, patch: patch ?? 0, hasPatch: patch !== null, tag, version: `${baseVer}-${tag}`, templateVersion };
}

function stabilityRank(tag) {
  const t = String(tag || "stable").toLowerCase();
  if (t === "stable") return [4, 0];
  const m = t.match(/^(rc|beta|dev)(\d*)$/);
  if (!m) return [0, 0];
  const kind = m[1] === "rc" ? 3 : m[1] === "beta" ? 2 : 1;
  return [kind, Number(m[2] || 0)];
}

function compareEngines(a, b) {
  if (a.major !== b.major) return b.major - a.major;
  if (a.minor !== b.minor) return b.minor - a.minor;
  if (a.patch !== b.patch) return b.patch - a.patch;
  const [ak, an] = stabilityRank(a.tag);
  const [bk, bn] = stabilityRank(b.tag);
  if (ak !== bk) return bk - ak;
  return bn - an;
}

function isExecutableFile(filePath) {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, FS.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Discover installed Godot engines from trusted host directories only (never from the project repo). */
export function discoverGodotEngines({ engineDirs, homeDir = homedir() } = {}) {
  const dirs = engineDirs ?? [
    join(homeDir, ".local", "bin"),
    join(homeDir, ".local", "opt", "godot"),
    "/usr/local/bin",
    "/usr/bin",
  ];
  const seen = new Set();
  const engines = [];

  const consider = (candidate, hintName) => {
    if (!isExecutableFile(candidate)) return;
    let real;
    try { real = realpathSync(candidate); } catch { return; }
    if (seen.has(real)) return;
    const parsed = parseGodotVersion(basename(real)) ?? parseGodotVersion(hintName ?? basename(candidate));
    if (!parsed) return;
    seen.add(real);
    engines.push({ path: real, ...parsed });
  };

  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        // One level deep for ~/.local/opt/godot/<version>/Godot_v*
        let sub;
        try { sub = readdirSync(full, { withFileTypes: true }); } catch { continue; }
        for (const s of sub) {
          if (/godot/i.test(s.name)) consider(join(full, s.name), `${entry.name}/${s.name}`);
        }
      } else if (/^godot/i.test(entry.name)) {
        consider(full, entry.name);
      }
    }
  }
  return engines.sort(compareEngines);
}

/** Pick the best installed engine matching `requiredMinor` (e.g. `"4.8"`). */
export function pickGodotEngine(requiredMinor, engines) {
  if (!requiredMinor) {
    throw new PreviewError("GODOT_ENGINE_MISSING", "Could not tell which Godot version this game needs.");
  }
  const list = (engines ?? []).map((e) => {
    if (typeof e === "string") {
      const parsed = parseGodotVersion(basename(e));
      return parsed ? { path: e, ...parsed } : null;
    }
    if (e && typeof e === "object" && typeof e.path === "string") {
      if (Number.isInteger(e.major) && Number.isInteger(e.minor) && e.templateVersion) return e;
      const parsed = parseGodotVersion(e.version ?? e.templateVersion ?? basename(e.path));
      return parsed ? { ...parsed, ...e, path: e.path } : null;
    }
    return null;
  }).filter((e) => e && `${e.major}.${e.minor}` === requiredMinor);
  list.sort(compareEngines);
  if (!list.length) {
    const err = new PreviewError("GODOT_ENGINE_MISSING", `Godot ${requiredMinor} is not installed on this computer.`);
    err.godotVersion = requiredMinor;
    throw err;
  }
  return list[0];
}

/** Locate the matching single-threaded web export templates on this host. */
export function findWebTemplates(templateVersion, { templatesRoot, homeDir = homedir() } = {}) {
  const root = templatesRoot ?? join(homeDir, ".local", "share", "godot", "export_templates");
  const dir = join(root, templateVersion);
  const release = join(dir, "web_nothreads_release.zip");
  const debug = join(dir, "web_nothreads_debug.zip");
  if (!existsSync(release) || !statSync(release).isFile()) {
    const err = new PreviewError(
      "GODOT_TEMPLATE_MISSING",
      `The Godot ${templateVersion} web export template is not installed on this computer.`,
    );
    err.templateVersion = templateVersion;
    throw err;
  }
  const hasDebug = existsSync(debug) && statSync(debug).isFile();
  return {
    release: realpathSync(release),
    debug: hasDebug ? realpathSync(debug) : realpathSync(release),
  };
}

/** Set `renderer/rendering_method.web="gl_compatibility"` under `[rendering]` without altering desktop renderer. */
export function applyWebRendererOverride(projectText) {
  const eol = projectText.includes("\r\n") ? "\r\n" : "\n";
  const lines = projectText.split(/\r?\n/);
  const target = 'renderer/rendering_method.web="gl_compatibility"';
  let inRendering = false;
  let renderingStart = -1;
  let renderingEnd = lines.length;
  let replaced = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^\[.+\]$/.test(trimmed)) {
      if (inRendering) {
        renderingEnd = i;
        break;
      }
      if (trimmed === "[rendering]") {
        inRendering = true;
        renderingStart = i;
      }
      continue;
    }
    if (inRendering && /^renderer\/rendering_method\.web\s*=/.test(trimmed)) {
      lines[i] = target;
      replaced = true;
    }
  }
  if (replaced) return lines.join(eol);
  if (renderingStart >= 0) {
    let insertAt = renderingEnd;
    while (insertAt > renderingStart + 1 && lines[insertAt - 1].trim() === "") insertAt--;
    lines.splice(insertAt, 0, target);
    return lines.join(eol);
  }
  const prefix = projectText.endsWith("\n") || projectText === "" ? projectText : projectText + eol;
  return `${prefix}${prefix ? eol : ""}[rendering]${eol}${eol}${target}${eol}`;
}

function parsePresetSections(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const sections = [];
  let current = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const header = trimmed.match(/^\[([^\]]+)\]$/);
    if (header) {
      current = { header: header[1], lines: [line] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else if (trimmed && !trimmed.startsWith(";") && !trimmed.startsWith("#")) {
      throw new PreviewError("BAD_PRESET", "The game's export preset could not be prepared.");
    }
  }
  return sections;
}

/** Read a preset key value, supporting both quoted (`key="val"`) and unquoted (`key=val`) forms. */
function readSectionKey(section, key) {
  const quoted = new RegExp(`^\\s*${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*$`);
  const unquoted = new RegExp(`^\\s*${key}\\s*=\\s*([^\\r\\n;#]+?)\\s*$`);
  for (const line of section.lines) {
    const mq = line.match(quoted);
    if (mq) return mq[1];
    const mu = line.match(unquoted);
    if (mu) return mu[1].trim();
  }
  return null;
}

function sanitizeFilterList(raw) {
  const out = [];
  for (const part of String(raw ?? "").split(",")) {
    const item = part.trim().replace(/^["']|["']$/g, "").trim();
    if (!item || item.includes("..") || !FILTER_ITEM_OK.test(item)) continue;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function mergeExcludeFilter(existing) {
  const items = sanitizeFilterList(existing);
  for (const d of DEFAULT_EXCLUDES) {
    if (!items.includes(d)) items.push(d);
  }
  return items.join(", ");
}

function escapeGodotString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Write a fresh `export_presets.cfg` holding ONLY our single-threaded Web preset (`[preset.0]`),
 * carrying over nothing from `existingText` except an allowlist of harmless filter settings
 * (`include_filter` / `exclude_filter`), never `custom_template`, paths, or any other preset.
 */
export function upsertWebExportPreset(existingText, {
  presetName = DEFAULT_PRESET_NAME,
  exportPath = `${DEFAULT_OUTPUT_DIR}/index.html`,
  releaseTemplate,
  debugTemplate,
}) {
  if (typeof presetName !== "string" || !PRESET_NAME_OK.test(presetName)) {
    throw new PreviewError("BAD_PRESET", "The game's export preset could not be prepared.");
  }
  if (typeof exportPath !== "string" || !exportPath.trim() || exportPath.includes("\0") || /[\r\n"]/.test(exportPath) || isAbsolute(exportPath)) {
    throw new PreviewError("BAD_PRESET", "The game's export preset could not be prepared.");
  }
  const normRel = posix.normalize(exportPath.replace(/\\/g, "/"));
  if (!normRel.endsWith(".html") || normRel.startsWith("..") || normRel.startsWith("/")) {
    throw new PreviewError("UNSAFE_SCRATCH", "Godot web output folder escapes the preview directory.");
  }
  if (!releaseTemplate || /[\r\n"\0]/.test(releaseTemplate)) {
    throw new PreviewError("BAD_PRESET", "The game's export preset could not be prepared.");
  }
  const dbg = debugTemplate || releaseTemplate;

  const sections = existingText ? parsePresetSections(existingText) : [];
  let inheritedInclude = "";
  let inheritedExclude = "";
  let matchedNamedWeb = false;

  for (const sec of sections) {
    const m = sec.header.match(/^preset\.(\d+)$/);
    if (!m) continue;
    const idx = Number(m[1]);
    const name = readSectionKey(sec, "name");
    const inc = readSectionKey(sec, "include_filter");
    const exc = readSectionKey(sec, "exclude_filter");
    if (name === presetName) {
      inheritedInclude = inc ?? inheritedInclude;
      inheritedExclude = exc ?? inheritedExclude;
      matchedNamedWeb = true;
    } else if (!matchedNamedWeb && (idx === 0 || (!inheritedExclude && exc))) {
      inheritedInclude = inc ?? inheritedInclude;
      inheritedExclude = exc ?? inheritedExclude;
    }
  }

  const includeFilter = sanitizeFilterList(inheritedInclude).join(", ");
  const excludeFilter = mergeExcludeFilter(inheritedExclude);
  return [
    "[preset.0]",
    "",
    `name="${escapeGodotString(presetName)}"`,
    'platform="Web"',
    "runnable=true",
    "dedicated_server=false",
    'custom_features=""',
    'export_filter="all_resources"',
    `include_filter="${escapeGodotString(includeFilter)}"`,
    `exclude_filter="${escapeGodotString(excludeFilter)}"`,
    `export_path="${escapeGodotString(normRel)}"`,
    "",
    "[preset.0.options]",
    "",
    `custom_template/debug="${escapeGodotString(dbg)}"`,
    `custom_template/release="${escapeGodotString(releaseTemplate)}"`,
    "variant/extensions_support=false",
    "variant/thread_support=false",
    "vram_texture_compression/for_desktop=true",
    "vram_texture_compression/for_mobile=false",
    "html/export_icon=true",
    'html/custom_html_shell=""',
    'html/head_include=""',
    "html/canvas_resize_policy=2",
    "html/focus_canvas_on_start=true",
    "html/experimental_virtual_keyboard=false",
    "progressive_web_app/enabled=false",
    "",
  ].join("\n");
}

/**
 * Extract ONLY the first verified script error location (`res://<existing-file>:<line>`) from Godot output.
 * Returns null unless the file actually exists as a regular file inside `cwd`. Never returns raw error prose.
 */
export function extractBranchScriptErrorLocation(cwd, stderr, stdout = "") {
  const text = `${stderr ?? ""}\n${stdout ?? ""}`;
  SCRIPT_LOC_RE.lastIndex = 0;
  let m;
  while ((m = SCRIPT_LOC_RE.exec(text)) !== null) {
    const rel = m[2];
    const lineNum = Number(m[3]);
    if (!rel || rel.startsWith("/") || rel.includes("..") || !(lineNum >= 1)) continue;
    const candidate = resolve(cwd, rel);
    if (!insideReal(cwd, candidate)) continue;
    try {
      const st = lstatSync(candidate);
      if (st.isFile() && !st.isSymbolicLink()) return `res://${rel}:${lineNum}`;
    } catch { /* ignore */ }
  }
  return null;
}

function prepareGodotHome(cwdReal, externalHome = null) {
  let home;
  let ownsHome = false;
  if (externalHome) {
    assertNotSymlink(externalHome, "private Godot HOME");
    mkdirSync(externalHome, { recursive: true });
    home = assertNonSymlinkEntry(externalHome, "dir", "private Godot HOME");
    if (insideReal(cwdReal, home)) {
      throw new PreviewError("UNSAFE_SCRATCH", "Private Godot HOME must be outside the preview directory.");
    }
  } else {
    const parent = dirname(cwdReal);
    assertNonSymlinkEntry(parent, "dir", "preview parent directory");
    home = mkdtempSync(join(parent, ".vs-godot-home-"));
    ownsHome = true;
  }
  try {
    const xdgData = join(home, ".local", "share");
    const xdgConfig = join(home, ".config");
    const xdgCache = join(home, ".cache");
    for (const d of [home, join(home, ".local"), xdgData, xdgConfig, xdgCache]) {
      assertNotSymlink(d, basename(d));
      mkdirSync(d, { recursive: true });
      assertNonSymlinkEntry(d, "dir", basename(d));
      if (!insideReal(home, d)) {
        throw new PreviewError("UNSAFE_SCRATCH", "Private Godot HOME escapes its directory.");
      }
    }
    return { homeReal: realpathSync(home), ownsHome };
  } catch (err) {
    if (ownsHome) {
      makeTreeRemovable(home);
      try { rmSync(home, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    }
    throw err;
  }
}

function buildBwrapArgs({ cwdReal, homeReal, engineReal, releaseTplReal, debugTplReal, commandArgs, tmpfsBytes = DEFAULT_TMPFS_BYTES }) {
  const args = [
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--die-with-parent",
    "--new-session",
    "--cap-drop", "ALL",
    "--clearenv",
    "--proc", "/proc",
    "--dev", "/dev",
    "--size", String(tmpfsBytes),
    "--tmpfs", "/tmp",
  ];

  // Minimal read-only host runtime paths (refuse symlinks on bound roots).
  const usrReal = assertNonSymlinkEntry("/usr", "dir", "/usr");
  args.push("--ro-bind", usrReal, "/usr");
  for (const [link, target] of [
    ["/bin", "usr/bin"],
    ["/sbin", "usr/sbin"],
    ["/lib", "usr/lib"],
    ["/lib64", "usr/lib64"],
  ]) {
    if (existsSync(join(usrReal, target.slice(4)))) {
      args.push("--symlink", target, link);
    }
  }
  for (const [sysPath, kind] of [
    ["/etc/ld.so.cache", "file"],
    ["/etc/fonts", "dir"],
  ]) {
    let st = null;
    try { st = lstatSync(sysPath); } catch { continue; }
    if (st.isSymbolicLink()) {
      throw new PreviewError("UNSAFE_SCRATCH", `${sysPath} must not be a symlink.`);
    }
    if ((kind === "file" && st.isFile()) || (kind === "dir" && st.isDirectory())) {
      args.push("--ro-bind", realpathSync(sysPath), sysPath);
    }
  }

  // Engine binary and single-threaded web export templates at fixed read-only paths.
  args.push(
    "--dir", "/opt/godot",
    "--dir", SANDBOX_TPL_DIR,
    "--ro-bind", engineReal, SANDBOX_ENGINE,
    "--ro-bind", releaseTplReal, SANDBOX_TPL_RELEASE,
    "--ro-bind", debugTplReal, SANDBOX_TPL_DEBUG,
  );

  // Only this build's own scratch checkout and its external private HOME are writable.
  args.push("--bind", cwdReal, SANDBOX_WORK);
  args.push("--bind", homeReal, SANDBOX_HOME);

  // Hide .git completely so neither git history/hooks nor a worktree pointer to the host repo is exposed.
  let maskGitFile = false;
  const gitEntry = join(cwdReal, ".git");
  let gitStat = null;
  try { gitStat = lstatSync(gitEntry); } catch { /* no .git */ }
  if (gitStat) {
    if (gitStat.isSymbolicLink()) {
      throw new PreviewError("UNSAFE_SCRATCH", ".git must not be a symlink.");
    }
    if (gitStat.isDirectory()) {
      args.push("--size", "65536", "--tmpfs", `${SANDBOX_WORK}/.git`);
    } else if (gitStat.isFile()) {
      args.push("--ro-bind-data", "3", `${SANDBOX_WORK}/.git`);
      maskGitFile = true;
    }
  }

  args.push(
    "--chdir", SANDBOX_WORK,
    "--setenv", "PATH", "/usr/bin:/bin",
    "--setenv", "HOME", SANDBOX_HOME,
    "--setenv", "TMPDIR", "/tmp",
    "--setenv", "TEMP", "/tmp",
    "--setenv", "TMP", "/tmp",
    "--setenv", "XDG_DATA_HOME", `${SANDBOX_HOME}/.local/share`,
    "--setenv", "XDG_CONFIG_HOME", `${SANDBOX_HOME}/.config`,
    "--setenv", "XDG_CACHE_HOME", `${SANDBOX_HOME}/.cache`,
    "--setenv", "CI", "1",
    "--setenv", "LANG", "C.UTF-8",
    "--",
    SANDBOX_ENGINE,
    ...commandArgs,
  );

  return { args, maskGitFile };
}

function assertBwrapAvailable(bwrapPath) {
  if (process.platform !== "linux") {
    throw new PreviewError("GODOT_SANDBOX_UNAVAILABLE", "The build sandbox (bubblewrap) is not available on this computer.");
  }
  try {
    const st = statSync(bwrapPath);
    if (!st.isFile()) throw new Error("not a file");
    accessSync(bwrapPath, FS.X_OK);
  } catch {
    throw new PreviewError("GODOT_SANDBOX_UNAVAILABLE", "The build sandbox (bubblewrap) is not available on this computer.");
  }
}

const systemdProbeCache = new Map();
let warnedNoSystemd = false;

function systemdHostEnv() {
  const env = { PATH: "/usr/bin:/bin" };
  if (process.env.XDG_RUNTIME_DIR) env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
  if (process.env.DBUS_SESSION_BUS_ADDRESS) env.DBUS_SESSION_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS;
  return env;
}

function canUseSystemdScope(systemdRunPath) {
  if (process.platform !== "linux" || !systemdRunPath) return false;
  if (systemdProbeCache.has(systemdRunPath)) return systemdProbeCache.get(systemdRunPath);
  let ok = false;
  try {
    const st = statSync(systemdRunPath);
    if (st.isFile()) {
      accessSync(systemdRunPath, FS.X_OK);
      const r = spawnSync(
        systemdRunPath,
        ["--user", "--scope", "--quiet", "--collect", "-p", "MemoryMax=64M", "-p", "MemorySwapMax=0", "-p", "TasksMax=16", "--", "/usr/bin/true"],
        { env: systemdHostEnv(), stdio: "ignore", timeout: 5000 },
      );
      ok = r.status === 0;
    }
  } catch {
    ok = false;
  }
  systemdProbeCache.set(systemdRunPath, ok);
  if (!ok && !warnedNoSystemd) {
    warnedNoSystemd = true;
    console.warn("[vibesquad] systemd-run --user --scope is not available; building Godot with tmpfs and disk limits only.");
  }
  return ok;
}

/**
 * Run a single Godot command inside bubblewrap, wrapped in a systemd user scope when available for MemoryMax /
 * MemorySwapMax=0 / TasksMax limits. Because bwrap creates a new PID namespace (--unshare-all) and runs with
 * --die-with-parent, killing bwrap (and the scope when active) kills every descendant (including detached/setsid
 * processes). We always wait for bwrap itself to exit/close before returning. Never falls back to running unboxed.
 */
function runGodotInBwrap({
  bwrapPath = BWRAP_PATH,
  systemdRunPath = SYSTEMD_RUN_PATH,
  systemctlPath = SYSTEMCTL_PATH,
  cwdReal,
  homeReal,
  engineReal,
  releaseTplReal,
  debugTplReal,
  commandArgs,
  timeoutMs,
  signal,
  captureEdgeBytes = CAPTURE_EDGE_BYTES,
  memoryMax = DEFAULT_MEMORY_MAX,
  tasksMax = DEFAULT_TASKS_MAX,
  tmpfsBytes = DEFAULT_TMPFS_BYTES,
  maxScratchBytes = DEFAULT_MAX_SCRATCH_BYTES,
  diskCheckIntervalMs = DEFAULT_DISK_CHECK_INTERVAL_MS,
}) {
  assertBwrapAvailable(bwrapPath);
  const { args: bwrapArgs, maskGitFile } = buildBwrapArgs({ cwdReal, homeReal, engineReal, releaseTplReal, debugTplReal, commandArgs, tmpfsBytes });

  const cwdScanInit = scanDirectoryBytes(cwdReal, { skipGitDir: true });
  const homeScanInit = scanDirectoryBytes(homeReal);
  if (
    cwdScanInit.unreadable > 0 ||
    homeScanInit.unreadable > 0 ||
    cwdScanInit.bytes + homeScanInit.bytes > maxScratchBytes
  ) {
    return Promise.resolve({ code: null, signal: null, timedOut: false, cancelled: false, diskExceeded: true, bwrapFailed: false, stdout: "", stderr: "" });
  }
  const allowedDevs = statDevSet([cwdReal, homeReal]);

  const useScope = canUseSystemdScope(systemdRunPath);
  const unitName = useScope ? `vs-godot-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}` : null;
  const spawnBin = useScope ? systemdRunPath : bwrapPath;
  const spawnArgs = useScope
    ? [
      "--user", "--scope", "--quiet", "--collect",
      `--unit=${unitName}`,
      "-p", `MemoryMax=${memoryMax}`,
      "-p", "MemorySwapMax=0",
      "-p", `TasksMax=${tasksMax}`,
      "--",
      bwrapPath,
      ...bwrapArgs,
    ]
    : bwrapArgs;
  // bwrap --clearenv wipes the sandbox env; systemd-run only needs XDG_RUNTIME_DIR / DBUS to reach the user manager.
  const spawnEnv = useScope ? systemdHostEnv() : {};

  return new Promise((resolveRun) => {
    if (signal?.aborted) {
      return resolveRun({ code: null, signal: null, timedOut: false, cancelled: true, diskExceeded: false, bwrapFailed: false, stdout: "", stderr: "" });
    }
    const stdio = maskGitFile ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"];
    let child;
    try {
      child = spawn(spawnBin, spawnArgs, {
        cwd: cwdReal,
        env: spawnEnv,
        stdio,
        shell: false,
      });
    } catch {
      return resolveRun({ code: null, signal: null, timedOut: false, cancelled: false, diskExceeded: false, bwrapFailed: true, stdout: "", stderr: "" });
    }
    let childStartTime = null;
    let initialProcFailed = false;
    if (process.platform === "linux" && child.pid) {
      const initStat = readProcStatDetailed(child.pid);
      if (initStat.ok) {
        childStartTime = initStat.stat.starttime;
      } else if (!initStat.gone) {
        initialProcFailed = true;
      }
    }
    if (maskGitFile && child.stdio?.[3]) {
      child.stdio[3].on("error", () => {});
      try { child.stdio[3].end(); } catch {}
    }

    const outCap = createHeadTailCapture(captureEdgeBytes);
    const errCap = createHeadTailCapture(captureEdgeBytes);
    child.stdout?.on("data", (chunk) => outCap.push(chunk));
    child.stderr?.on("data", (chunk) => errCap.push(chunk));

    let timedOut = false;
    let cancelled = false;
    let diskExceeded = false;
    let spawnError = false;
    let exited = false;
    let done = false;

    const killSandbox = () => {
      if (!exited && child.pid) {
        try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ }
      }
      if (unitName && !exited) {
        try {
          const killer = spawn(systemctlPath, ["--user", "kill", "-s", "SIGKILL", `${unitName}.scope`], {
            env: systemdHostEnv(),
            stdio: "ignore",
            shell: false,
          });
          killer.on("error", () => {});
          killer.unref();
        } catch { /* best effort alongside PID kill */ }
      }
    };

    const closed = new Promise((r) => child.once("close", r));
    const timer = setTimeout(() => {
      timedOut = true;
      killSandbox();
    }, timeoutMs);
    const diskTimer = setInterval(() => {
      if (done || diskExceeded) return;
      const cwdScan = scanDirectoryBytes(cwdReal, { skipGitDir: true });
      const homeScan = scanDirectoryBytes(homeReal);
      let deletedScan = { bytes: 0, unreadable: 0 };
      if (process.platform === "linux") {
        if (!childStartTime) {
          if (isProcessAlive(child.pid)) {
            deletedScan = { bytes: 0, unreadable: 1 };
          }
        } else {
          deletedScan = scanSandboxDeletedBytes(child.pid, childStartTime, allowedDevs);
        }
      }
      if (
        cwdScan.unreadable > 0 ||
        homeScan.unreadable > 0 ||
        deletedScan.unreadable > 0 ||
        cwdScan.bytes + homeScan.bytes + deletedScan.bytes > maxScratchBytes
      ) {
        diskExceeded = true;
        killSandbox();
      }
    }, Math.max(50, diskCheckIntervalMs));
    diskTimer.unref?.();
    const onAbort = () => {
      cancelled = true;
      killSandbox();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const finish = async (code, exitSignal) => {
      if (done) return;
      done = true;
      exited = true;
      clearTimeout(timer);
      clearInterval(diskTimer);
      signal?.removeEventListener("abort", onAbort);
      // Wait for bwrap itself to exit and close stdio before any post-build check.
      await closed;
      const stdout = outCap.toString();
      const stderr = errCap.toString();
      const bwrapFailed = spawnError || (code !== 0 && !timedOut && !cancelled && !diskExceeded && /^bwrap:\s/m.test(stderr));
      resolveRun({ code, signal: exitSignal, timedOut, cancelled, diskExceeded, bwrapFailed, stdout, stderr });
    };

    child.once("error", () => {
      spawnError = true;
      void finish(null, null);
    });
    child.once("exit", (code, exitSignal) => {
      void finish(code, exitSignal);
    });
    if (initialProcFailed) {
      diskExceeded = true;
      killSandbox();
    }
  });
}

const MAPS_LINE_RE = /^([0-9a-f]+)-([0-9a-f]+)\s+\S+\s+([0-9a-f]+)\s+([0-9a-f]+):([0-9a-f]+)\s+(\d+)\s+(.*)$/i;

function isGoneProcError(err) {
  return err?.code === "ENOENT" || err?.code === "ESRCH";
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** Count both logical file size and allocated disk blocks so fallocate -n cannot bypass the disk cap. */
export function fileDiskBytes(st) {
  const size = Number.isFinite(st?.size) && st.size > 0 ? st.size : 0;
  const allocated = Number.isFinite(st?.blocks) && st.blocks > 0 ? st.blocks * 512 : 0;
  return Math.max(size, allocated);
}

/** Encode Linux major:minor device numbers into st.dev format (matches glibc gnu_dev_makedev). */
export function linuxMakeDev(major, minor) {
  const maj = BigInt(major);
  const min = BigInt(minor);
  return Number(
    ((maj & 0xfffn) << 8n) |
    ((maj & ~0xfffn) << 32n) |
    (min & 0xffn) |
    ((min & ~0xffn) << 12n),
  );
}

/**
 * Read `/proc/<pid>/stat`, distinguishing a vanished process (`gone: true` on ENOENT/ESRCH)
 * from an unreadable or malformed stat file (`gone: false`) on a live process.
 */
function readProcStatDetailed(pid, { procRoot = "/proc", readFile = readFileSync, platform = process.platform } = {}) {
  if (platform !== "linux" || !Number.isInteger(pid) || pid <= 1) {
    return { ok: false, gone: true, code: "ESRCH" };
  }
  let raw;
  try {
    raw = readFile(`${procRoot}/${pid}/stat`, "utf8");
  } catch (err) {
    return { ok: false, gone: isGoneProcError(err), code: err?.code ?? "EIO" };
  }
  const close = raw.lastIndexOf(")");
  if (close === -1) return { ok: false, gone: false, code: "EINVAL" };
  const fields = raw.slice(close + 2).trim().split(/\s+/);
  // Fields after "<pid> (<comm>) ": 0=state, 1=ppid, 2=pgrp, ..., 19=starttime
  if (fields.length < 20) return { ok: false, gone: false, code: "EINVAL" };
  const state = fields[0];
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const starttime = fields[19];
  if (!Number.isInteger(ppid) || !Number.isInteger(pgrp) || !/^\d+$/.test(starttime)) {
    return { ok: false, gone: false, code: "EINVAL" };
  }
  return { ok: true, stat: { state, ppid, pgrp, starttime } };
}

function isPidLiveNonZombie(pid, opts) {
  const stRes = readProcStatDetailed(pid, opts);
  if (stRes.ok) return stRes.stat.state !== "Z";
  return !stRes.gone;
}

function statDevSet(dirs) {
  const devs = new Set();
  for (const dir of dirs) {
    try { devs.add(statSync(dir).dev); } catch { /* ignore */ }
  }
  return devs;
}

/**
 * Collect the live descendant PIDs rooted at `rootPid` (inclusive), verifying `rootStartTime` so a reused root PID
 * can never pull in unrelated processes and skipping any candidate older than `rootStartTime`.
 * Uses the PPID tree rather than pgrp alone because bwrap runs with --new-session and branch scripts may call setsid().
 * Returns `{ pids, unreadable }`, where `unreadable > 0` signals a failed `/proc` read on the live sandbox root or directory.
 */
function collectSandboxPids(rootPid, rootStartTime, opts = {}) {
  const {
    procRoot = "/proc",
    readdir = readdirSync,
    lstat = lstatSync,
    platform = process.platform,
    myUid = typeof process.geteuid === "function" ? process.geteuid() : null,
  } = opts;
  if (platform !== "linux" || !Number.isInteger(rootPid) || rootPid <= 1) {
    return { pids: [], unreadable: 0 };
  }
  if (!rootStartTime) {
    return { pids: [], unreadable: isProcessAlive(rootPid) ? 1 : 0 };
  }
  const rootStatRes = readProcStatDetailed(rootPid, opts);
  if (!rootStatRes.ok) {
    return { pids: [], unreadable: rootStatRes.gone ? 0 : 1 };
  }
  if (rootStatRes.stat.starttime !== rootStartTime) return { pids: [], unreadable: 0 };
  let entries;
  try {
    entries = readdir(procRoot);
  } catch (err) {
    return { pids: [], unreadable: isGoneProcError(err) ? 0 : 1 };
  }
  let unreadable = 0;
  const rootStartBig = BigInt(rootStartTime);
  const childrenByParent = new Map();
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const stRes = readProcStatDetailed(pid, opts);
    if (!stRes.ok) {
      if (!stRes.gone) {
        if (stRes.code === "EACCES" || stRes.code === "EPERM") {
          let ownerUid = null;
          try { ownerUid = lstat(`${procRoot}/${pid}`).uid; } catch { /* vanished */ }
          if (myUid !== null && ownerUid === myUid) unreadable += 1;
        } else {
          unreadable += 1;
        }
      }
      continue;
    }
    const st = stRes.stat;
    if (st.state === "Z") continue;
    if (BigInt(st.starttime) < rootStartBig) continue;
    let list = childrenByParent.get(st.ppid);
    if (!list) {
      list = [];
      childrenByParent.set(st.ppid, list);
    }
    list.push(pid);
  }
  const pids = [];
  const visited = new Set();
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift();
    if (visited.has(pid)) continue;
    visited.add(pid);
    pids.push(pid);
    const kids = childrenByParent.get(pid);
    if (kids) {
      for (const kid of kids) {
        if (!visited.has(kid)) queue.push(kid);
      }
    }
  }
  return { pids, unreadable };
}

/**
 * Measure total bytes held in unlinked-but-open regular files (nlink === 0, readlink ending with " (deleted)")
 * AND unlinked file-backed memory mappings from `/proc/<pid>/maps` (even after closing the fd)
 * by the sandbox's own verified descendant processes on the writable host filesystems backing cwdReal/homeReal.
 * Counts `Math.max(st.size, st.blocks * 512)` for stat'd files and deduplicates by `(dev, ino)` across fds and mappings.
 * Returns `{ bytes, unreadable }`, treating unreadable `/proc/<pid>/stat`, `/proc/<pid>/fd`, `/proc/<pid>/maps`,
 * or `/proc/<pid>/map_files/<range>` (for deleted mappings on `allowedDevs` not already open via an fd)
 * on a live non-zombie process as a check failure (`unreadable > 0`).
 */
export function scanSandboxDeletedBytes(rootPid, rootStartTime, allowedDevs, opts = {}) {
  const {
    procRoot = "/proc",
    readdir = readdirSync,
    readlink = readlinkSync,
    readFile = readFileSync,
    stat = statSync,
  } = opts;
  if (allowedDevs.size === 0) return { bytes: 0, unreadable: 0 };
  const { pids, unreadable: pidUnreadable } = collectSandboxPids(rootPid, rootStartTime, opts);
  let unreadable = pidUnreadable;
  if (pids.length === 0) return { bytes: 0, unreadable };

  const fdInodes = new Map();
  const mapInodes = new Map();

  // Pass 1: collect all unlinked open fds across every sandbox PID first so Pass 2 does not
  // falsely fail closed when a deleted mapping in one PID still has an open fd in another PID.
  for (const pid of pids) {
    const fdDir = `${procRoot}/${pid}/fd`;
    let fds = null;
    try {
      fds = readdir(fdDir);
    } catch (err) {
      if (!isGoneProcError(err) && isPidLiveNonZombie(pid, opts)) unreadable += 1;
    }
    if (fds) {
      for (const fd of fds) {
        if (!/^\d+$/.test(fd)) continue;
        const fdPath = `${fdDir}/${fd}`;
        let target;
        try {
          target = readlink(fdPath);
        } catch (err) {
          if (!isGoneProcError(err) && isPidLiveNonZombie(pid, opts)) unreadable += 1;
          continue;
        }
        if (!target.endsWith(" (deleted)")) continue;
        let st;
        try {
          st = stat(fdPath);
        } catch (err) {
          if (!isGoneProcError(err) && isPidLiveNonZombie(pid, opts)) unreadable += 1;
          continue;
        }
        if (!st.isFile() || st.nlink !== 0) continue;
        if (!allowedDevs.has(st.dev)) continue;
        const key = `${st.dev}:${st.ino}`;
        if (!fdInodes.has(key)) {
          fdInodes.set(key, fileDiskBytes(st));
        }
      }
    }
  }

  // Pass 2: inspect /proc/<pid>/maps for deleted file-backed mappings on allowedDevs that
  // are not already accounted for by fdInodes.
  for (const pid of pids) {
    const mapsPath = `${procRoot}/${pid}/maps`;
    let mapsText = null;
    try {
      mapsText = readFile(mapsPath, "utf8");
    } catch (err) {
      if (!isGoneProcError(err) && isPidLiveNonZombie(pid, opts)) unreadable += 1;
    }
    if (mapsText) {
      for (const line of mapsText.split("\n")) {
        if (!line.endsWith(" (deleted)")) continue;
        const match = MAPS_LINE_RE.exec(line);
        if (!match) continue;
        const [, startHex, endHex, , majHex, minHex, inodeStr, pathname] = match;
        if (!pathname.endsWith(" (deleted)")) continue;
        if (inodeStr === "0") continue;
        const dev = linuxMakeDev(parseInt(majHex, 16), parseInt(minHex, 16));
        if (dev === 0 || !allowedDevs.has(dev)) continue;
        let key = `${dev}:${inodeStr}`;
        if (fdInodes.has(key)) continue;

        let entryBytes = null;
        const mapFilePath = `${procRoot}/${pid}/map_files/${startHex}-${endHex}`;
        try {
          const st = stat(mapFilePath);
          if (!st.isFile() || st.nlink !== 0 || !allowedDevs.has(st.dev)) continue;
          key = `${st.dev}:${st.ino}`;
          if (fdInodes.has(key)) continue;
          entryBytes = fileDiskBytes(st);
        } catch (err) {
          if (isGoneProcError(err)) continue;
          // On unprivileged Linux hosts, stat() on /proc/<pid>/map_files/<range> returns EPERM/EACCES
          // due to the kernel capability check (proc_map_files_get_link requires CAP_CHECKPOINT_RESTORE
          // or CAP_SYS_ADMIN), not only inside bwrap's user namespace. Do not trust offset + (end - start)
          // from /proc/<pid>/maps (a single mapped page can hide a much larger unlinked file); fail closed.
          if (isPidLiveNonZombie(pid, opts)) {
            unreadable += 1;
          }
          continue;
        }
        const prev = mapInodes.get(key) ?? 0;
        if (entryBytes > prev) mapInodes.set(key, entryBytes);
      }
    }
  }

  let bytes = 0;
  for (const b of fdInodes.values()) bytes += b;
  for (const [key, b] of mapInodes) {
    if (!fdInodes.has(key)) bytes += b;
  }
  return { bytes, unreadable };
}

function scanDirectoryBytes(rootDir, { skipGitDir = false, countAllocated = true } = {}) {
  let bytes = 0;
  let unreadable = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === "EACCES" || err?.code === "EPERM") {
        let st = null;
        try { st = lstatSync(dir); } catch { /* vanished mid-walk */ }
        if (st && !st.isSymbolicLink() && st.isDirectory()) unreadable += 1;
      }
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (skipGitDir && dir === rootDir && entry.name === ".git") continue;
        stack.push(full);
      } else if (st.isFile()) {
        bytes += countAllocated ? fileDiskBytes(st) : st.size;
      }
    }
  }
  return { bytes, unreadable };
}

function sumDirectoryBytes(rootDir, opts) {
  return scanDirectoryBytes(rootDir, opts).bytes;
}

/** Best-effort non-symlink chmod 0700 pass on directories so rmSync can remove chmod 0300/0000 scratch dirs cleanly. */
function makeTreeRemovable(rootDir, { skipGitDir = false } = {}) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let st;
    try { st = lstatSync(dir); } catch { continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if ((st.mode & 0o700) !== 0o700) {
      try { chmodSync(dir, (st.mode & 0o777) | 0o700); } catch { continue; }
    }
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (skipGitDir && dir === rootDir && entry.name === ".git") continue;
      const full = join(dir, entry.name);
      let childStat;
      try { childStat = lstatSync(full); } catch { continue; }
      if (childStat.isSymbolicLink()) continue;
      if (childStat.isDirectory()) stack.push(full);
    }
  }
}

/** Shared live byte budget for concurrent gzip streams: counts bytes as chunks flow and refunds on abort/error. */
export function createGzipByteBudget(maxFileBytes, maxTotalBytes) {
  let total = 0;
  return {
    get total() { return total; },
    createStream() {
      let fileBytes = 0;
      let reserved = 0;
      return {
        reserve(n) {
          if (fileBytes + n > maxFileBytes || total + n > maxTotalBytes) return false;
          fileBytes += n;
          reserved += n;
          total += n;
          return true;
        },
        release() {
          total = Math.max(0, total - reserved);
          reserved = 0;
        },
        get bytes() { return fileBytes; },
      };
    },
  };
}

/**
 * Precompress `.wasm`, `.pck`, `.js` assets inside `outDir` safely (no symlink follow on read or write),
 * enforcing per-file and total size caps and running at most `concurrency` (default 2) files at a time.
 * Over-cap files have any pre-existing `.gz` removed and are skipped so they are served plain.
 * Refuses the build if the total raw output directory exceeds `maxOutputBytes` (default 1 GB).
 */
export async function precompressWebAssets(outDir, cwd, {
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  maxGzipFileBytes = DEFAULT_MAX_GZIP_FILE_BYTES,
  maxGzipTotalBytes = DEFAULT_MAX_GZIP_TOTAL_BYTES,
  concurrency = DEFAULT_GZIP_CONCURRENCY,
} = {}) {
  const cwdReal = realpathSync(cwd);
  const outDirReal = realpathSync(outDir);
  if (outDirReal !== cwdReal && !outDirReal.startsWith(cwdReal + sep)) {
    throw new PreviewError("UNSAFE_SCRATCH", "Godot web output folder escapes the preview directory.");
  }

  const totalRawOutput = sumDirectoryBytes(outDirReal, { countAllocated: false });
  if (totalRawOutput > maxOutputBytes) {
    throw new PreviewError(
      "GODOT_OUTPUT_TOO_LARGE",
      `The built game is larger than the ${formatByteLimit(maxOutputBytes)} preview limit.`,
    );
  }

  const entries = readdirSync(outDirReal, { withFileTypes: true });
  const targets = entries
    .filter((e) => e.isFile() && [".wasm", ".pck", ".js"].includes(extname(e.name).toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name));
  const manifest = {};
  let totalRawCompressed = 0;
  const gzBudget = createGzipByteBudget(maxGzipFileBytes, maxGzipTotalBytes);
  let nextIdx = 0;
  const workers = Math.max(1, Math.min(2, Math.trunc(concurrency) || DEFAULT_GZIP_CONCURRENCY));

  const removeExistingGz = (name) => {
    const dst = join(outDirReal, `${name}.gz`);
    let dstStat = null;
    try { dstStat = lstatSync(dst); } catch { return null; }
    if (dstStat.isDirectory()) {
      throw new PreviewError("UNSAFE_SCRATCH", `${name}.gz is a directory.`);
    }
    unlinkSync(dst);
    return dst;
  };

  const compressOne = async (entry) => {
    const src = join(outDirReal, entry.name);
    let srcStat;
    try { srcStat = lstatSync(src); } catch { return; }
    if (!srcStat.isFile() || srcStat.isSymbolicLink()) return;

    const dst = join(outDirReal, `${entry.name}.gz`);
    removeExistingGz(entry.name);

    // Reserve raw input budget up front (single-threaded JS before any await).
    if (srcStat.size > maxGzipFileBytes || totalRawCompressed + srcStat.size > maxGzipTotalBytes) {
      return;
    }
    totalRawCompressed += srcStat.size;

    const level = extname(entry.name).toLowerCase() === ".pck" ? 1 : 6;
    const tmpPath = join(outDirReal, `.vs-gz-${randomBytes(8).toString("hex")}.tmp`);
    const srcFd = openSync(src, FS.O_RDONLY | (FS.O_NOFOLLOW ?? 0));
    let dstFd;
    try {
      dstFd = openSync(tmpPath, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | (FS.O_NOFOLLOW ?? 0), 0o644);
    } catch (err) {
      totalRawCompressed = Math.max(0, totalRawCompressed - srcStat.size);
      try { closeSync(srcFd); } catch {}
      throw err;
    }

    const srcHash = createHash("sha256");
    const gzHash = createHash("sha256");
    const gzStream = gzBudget.createStream();
    let srcSize = 0;
    let overCap = false;
    const hashSrc = new Transform({
      transform(chunk, _enc, cb) {
        srcSize += chunk.length;
        if (srcSize > maxGzipFileBytes) {
          overCap = true;
          return cb(new Error("GZIP_FILE_CAP"));
        }
        srcHash.update(chunk);
        cb(null, chunk);
      },
    });
    const hashGz = new Transform({
      transform(chunk, _enc, cb) {
        if (!gzStream.reserve(chunk.length)) {
          overCap = true;
          return cb(new Error("GZIP_CAP"));
        }
        gzHash.update(chunk);
        cb(null, chunk);
      },
    });

    try {
      await pipeline(
        createReadStream("", { fd: srcFd, autoClose: true }),
        hashSrc,
        createGzip({ level }),
        hashGz,
        createWriteStream("", { fd: dstFd, autoClose: true }),
      );
      renameSync(tmpPath, dst);
      manifest[`/${entry.name}`] = {
        srcSize,
        srcSha256: srcHash.digest("hex"),
        gzSize: gzStream.bytes,
        gzSha256: gzHash.digest("hex"),
      };
    } catch (err) {
      gzStream.release();
      rmSync(tmpPath, { force: true });
      totalRawCompressed = Math.max(0, totalRawCompressed - srcStat.size);
      if (overCap) return;
      throw err;
    }
  };

  await Promise.all(Array.from({ length: Math.min(workers, targets.length) }, async () => {
    while (nextIdx < targets.length) {
      const entry = targets[nextIdx++];
      await compressOne(entry);
    }
  }));

  return manifest;
}

/**
 * Build a Godot project in `cwd` (must be a managed preview worktree copy) into a single-threaded Web release.
 * Returns `{ distDir, gzManifest, isGodot: true }`.
 */
export async function buildGodotWeb(cwd, ctx = {}, opts = {}) {
  const projectFile = join(cwd, "project.godot");
  assertNotSymlink(projectFile, "project.godot");
  if (!isGodotProject(cwd)) {
    throw new PreviewError("GODOT_IMPORT_FAILED", "The game could not be opened for a browser build.");
  }
  const outputDirRel = opts.outputDir ?? DEFAULT_OUTPUT_DIR;
  if (typeof outputDirRel !== "string" || !outputDirRel.trim() || outputDirRel.includes("\0") || isAbsolute(outputDirRel)) {
    throw new PreviewError("UNSAFE_SCRATCH", "Godot web output folder escapes the preview directory.");
  }
  const normOut = normalize(outputDirRel);
  if (normOut === "." || normOut === ".." || normOut.startsWith(`..${sep}`)) {
    throw new PreviewError("UNSAFE_SCRATCH", "Godot web output folder escapes the preview directory.");
  }

  const presetName = opts.presetName ?? DEFAULT_PRESET_NAME;
  const presetsFile = join(cwd, "export_presets.cfg");
  assertNotSymlink(presetsFile, "export_presets.cfg");

  const projectText = readFileSync(projectFile, "utf8");
  const requiredMinor = requiredGodotMinor(projectText);
  const engines = opts.engines ?? discoverGodotEngines({ engineDirs: opts.engineDirs, homeDir: opts.homeDir });
  const engine = pickGodotEngine(requiredMinor, engines);
  const templates = opts.templates ?? findWebTemplates(engine.templateVersion, { templatesRoot: opts.templatesRoot, homeDir: opts.homeDir });

  const engineReal = assertNonSymlinkEntry(engine.path, "file", "Godot engine binary");
  const releaseTplReal = assertNonSymlinkEntry(templates.release, "file", "Godot release export template");
  const debugTplReal = assertNonSymlinkEntry(templates.debug, "file", "Godot debug export template");

  // Validate and prepare the output directory inside cwd before running Godot (reject any symlink component).
  const cwdReal = assertNonSymlinkEntry(cwd, "dir", "preview directory");
  const outDir = resolve(cwd, normOut);
  if (outDir !== cwdReal && !outDir.startsWith(cwdReal + sep)) {
    throw new PreviewError("UNSAFE_SCRATCH", "Godot web output folder escapes the preview directory.");
  }
  let walk = cwd;
  for (const part of normOut.split(sep).filter(Boolean)) {
    walk = join(walk, part);
    assertNotSymlink(walk, "output folder");
  }
  mkdirSync(outDir, { recursive: true });
  if (!insideReal(cwd, outDir)) {
    throw new PreviewError("UNSAFE_SCRATCH", "Godot web output folder escapes the preview directory.");
  }

  // Prepare private HOME outside the preview checkout so a committed .vs-home symlink is never touched.
  const { homeReal, ownsHome } = prepareGodotHome(cwdReal, opts.buildHome ?? ctx?.buildHome ?? null);
  let sandboxRan = false;
  try {
    const exportHtmlRel = posix.join(normOut.replace(/\\/g, "/"), "index.html");
    const existingPresets = existsSync(presetsFile) ? readFileSync(presetsFile, "utf8") : "";
    const updatedPresets = upsertWebExportPreset(existingPresets, {
      presetName,
      exportPath: exportHtmlRel,
      releaseTemplate: SANDBOX_TPL_RELEASE,
      debugTemplate: SANDBOX_TPL_DEBUG,
    });

    // Apply web overrides ONLY in this managed preview copy (never committed, never following symlinks).
    safeWriteFileInRoot(cwd, projectFile, applyWebRendererOverride(projectText));
    safeWriteFileInRoot(cwd, presetsFile, updatedPresets);

    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    const timeoutMsg = formatTimeoutMessage(timeoutMs);
    const deadline = Date.now() + timeoutMs;
    const bwrapPath = opts.bwrapPath ?? BWRAP_PATH;
    const systemdRunPath = opts.systemdRunPath !== undefined ? opts.systemdRunPath : SYSTEMD_RUN_PATH;
    const systemctlPath = opts.systemctlPath ?? SYSTEMCTL_PATH;
    const signal = opts.signal ?? ctx?.signal;
    const captureEdgeBytes = Number.isInteger(opts.captureEdgeBytes) && opts.captureEdgeBytes > 0
      ? opts.captureEdgeBytes
      : CAPTURE_EDGE_BYTES;
    const resourceOpts = {
      memoryMax: opts.memoryMax ?? DEFAULT_MEMORY_MAX,
      tasksMax: Number.isInteger(opts.tasksMax) && opts.tasksMax > 0 ? opts.tasksMax : DEFAULT_TASKS_MAX,
      tmpfsBytes: Number.isFinite(opts.tmpfsBytes) && opts.tmpfsBytes > 0 ? Math.trunc(opts.tmpfsBytes) : DEFAULT_TMPFS_BYTES,
      maxScratchBytes: Number.isFinite(opts.maxScratchBytes) && opts.maxScratchBytes > 0 ? opts.maxScratchBytes : DEFAULT_MAX_SCRATCH_BYTES,
      diskCheckIntervalMs: Number.isFinite(opts.diskCheckIntervalMs) && opts.diskCheckIntervalMs > 0 ? opts.diskCheckIntervalMs : DEFAULT_DISK_CHECK_INTERVAL_MS,
    };

    // Step 1: headless import inside bubblewrap (isolated .godot/ in this managed worktree; never shared across branches).
    sandboxRan = true;
    const importRes = await runGodotInBwrap({
      bwrapPath,
      systemdRunPath,
      systemctlPath,
      cwdReal,
      homeReal,
      engineReal,
      releaseTplReal,
      debugTplReal,
      commandArgs: ["--headless", "--path", ".", "--import"],
      timeoutMs: Math.max(1, deadline - Date.now()),
      signal,
      captureEdgeBytes,
      ...resourceOpts,
    });
    if (importRes.cancelled) {
      throw new PreviewError("GODOT_BUILD_CANCELLED", "The build was stopped.");
    }
    if (importRes.diskExceeded) {
      throw new PreviewError("GODOT_DISK_LIMIT", "The build used too much disk space and was stopped.");
    }
    if (importRes.timedOut) {
      throw new PreviewError("GODOT_BUILD_TIMEOUT", timeoutMsg);
    }
    if (importRes.bwrapFailed) {
      throw new PreviewError("GODOT_SANDBOX_UNAVAILABLE", "The build sandbox (bubblewrap) could not start.");
    }
    if (importRes.code !== 0) {
      const loc = extractBranchScriptErrorLocation(cwd, importRes.stderr, importRes.stdout);
      const err = new PreviewError(
        "GODOT_IMPORT_FAILED",
        loc ? `The game could not be opened for a browser build (${loc}).` : "The game could not be opened for a browser build.",
      );
      if (loc) err.scriptLocation = loc;
      throw err;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new PreviewError("GODOT_BUILD_TIMEOUT", timeoutMsg);
    }

    // Step 2: headless single-threaded web release export inside bubblewrap.
    const exportRes = await runGodotInBwrap({
      bwrapPath,
      systemdRunPath,
      systemctlPath,
      cwdReal,
      homeReal,
      engineReal,
      releaseTplReal,
      debugTplReal,
      commandArgs: ["--headless", "--path", ".", "--export-release", presetName, exportHtmlRel],
      timeoutMs: remaining,
      signal,
      captureEdgeBytes,
      ...resourceOpts,
    });
    if (exportRes.cancelled) {
      throw new PreviewError("GODOT_BUILD_CANCELLED", "The build was stopped.");
    }
    if (exportRes.diskExceeded) {
      throw new PreviewError("GODOT_DISK_LIMIT", "The build used too much disk space and was stopped.");
    }
    if (exportRes.timedOut) {
      throw new PreviewError("GODOT_BUILD_TIMEOUT", timeoutMsg);
    }
    if (exportRes.bwrapFailed) {
      throw new PreviewError("GODOT_SANDBOX_UNAVAILABLE", "The build sandbox (bubblewrap) could not start.");
    }
    if (exportRes.code !== 0) {
      const loc = extractBranchScriptErrorLocation(cwd, exportRes.stderr, exportRes.stdout);
      const err = new PreviewError(
        "GODOT_EXPORT_FAILED",
        loc ? `The game could not be exported for the browser (${loc}).` : "The game could not be exported for the browser.",
      );
      if (loc) err.scriptLocation = loc;
      throw err;
    }
  } finally {
    if (sandboxRan) {
      makeTreeRemovable(cwdReal, { skipGitDir: true });
    }
    if (ownsHome) {
      makeTreeRemovable(homeReal);
      try {
        rmSync(homeReal, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup so a stubborn scratch entry never masks the real build error.
      }
    }
  }

  // Re-verify outDir and index.html after branch code ran (refuse any symlink planted by branch scripts).
  let walkAfter = cwd;
  for (const part of normOut.split(sep).filter(Boolean)) {
    walkAfter = join(walkAfter, part);
    assertNotSymlink(walkAfter, "output folder");
  }
  const indexPath = join(outDir, "index.html");
  assertNotSymlink(indexPath, "index.html");
  if (!insideReal(cwd, outDir) || !existsSync(indexPath) || !insideReal(outDir, indexPath)) {
    throw new PreviewError("UNSAFE_SCRATCH", "Godot web output escaped the preview directory or produced no index.html.");
  }

  const maxOutputBytes = Number.isFinite(opts.maxOutputBytes) && opts.maxOutputBytes >= 0 ? opts.maxOutputBytes : DEFAULT_MAX_OUTPUT_BYTES;
  const maxGzipFileBytes = Number.isFinite(opts.maxGzipFileBytes) && opts.maxGzipFileBytes >= 0 ? opts.maxGzipFileBytes : DEFAULT_MAX_GZIP_FILE_BYTES;
  const maxGzipTotalBytes = Number.isFinite(opts.maxGzipTotalBytes) && opts.maxGzipTotalBytes >= 0 ? opts.maxGzipTotalBytes : DEFAULT_MAX_GZIP_TOTAL_BYTES;
  const gzipConcurrency = Number.isInteger(opts.gzipConcurrency) && opts.gzipConcurrency > 0 ? opts.gzipConcurrency : DEFAULT_GZIP_CONCURRENCY;

  const gzManifest = opts.precompress !== false
    ? await precompressWebAssets(outDir, cwd, { maxOutputBytes, maxGzipFileBytes, maxGzipTotalBytes, concurrency: gzipConcurrency })
    : {};
  return { distDir: normOut, gzManifest, isGodot: true };
}
