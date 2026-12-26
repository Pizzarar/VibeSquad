// Godot Web export build step for Try: detects project.godot, picks a matching engine from an allowed list of installed
// engines, writes a fresh single-threaded Web preset + gl_compatibility web renderer override in the preview's managed copy
// only, imports, exports web release into the preview output folder, and precompresses large web assets (.wasm, .pck, .js).
//
// Security: Godot import runs branch scripts (@tool / EditorImportPlugin), so we reuse preview-safe.mjs (scrubbedEnv,
// private HOME/XDG inside scratch, runGrouped process group, timeout, shell: false). We deliberately do NOT share a
// per-project .godot/ import cache across branches because one branch's import scripts could poison another branch's cache.
// Every write inside the managed copy refuses symlinks and uses O_CREAT|O_EXCL|O_NOFOLLOW temp files + atomic rename.
// Raw Godot output is never forwarded to the UI or server logs.
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as FS,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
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
import { PreviewError, runGrouped, scrubbedEnv } from "./preview-safe.mjs";

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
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

function buildGodotEnv(cwd, baseEnv) {
  const env = baseEnv ? { ...baseEnv } : scrubbedEnv(join(cwd, ".vs-home"));
  const home = env.HOME || join(cwd, ".vs-home");
  assertNotSymlink(home, ".vs-home");
  const xdgData = join(home, ".local", "share");
  const xdgConfig = join(home, ".config");
  const xdgCache = join(home, ".cache");
  for (const d of [home, join(home, ".local"), xdgData, xdgConfig, xdgCache]) {
    assertNotSymlink(d, basename(d));
    mkdirSync(d, { recursive: true });
    if (!insideReal(cwd, d)) {
      throw new PreviewError("UNSAFE_SCRATCH", "Private Godot HOME escapes the preview directory.");
    }
  }
  return {
    ...env,
    XDG_DATA_HOME: xdgData,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
  };
}

/**
 * Precompress `.wasm`, `.pck`, `.js` assets inside `outDir` safely (no symlink follow on read or write).
 * Removes any pre-existing `.gz` first, writes to a fresh O_CREAT|O_EXCL|O_NOFOLLOW temp file inside the
 * realpath-verified output directory, renames over `<file>.gz`, and returns a manifest of sizes + sha256 hashes.
 */
async function precompressWebAssets(outDir, cwd) {
  const cwdReal = realpathSync(cwd);
  const outDirReal = realpathSync(outDir);
  if (outDirReal !== cwdReal && !outDirReal.startsWith(cwdReal + sep)) {
    throw new PreviewError("UNSAFE_SCRATCH", "Godot web output folder escapes the preview directory.");
  }

  const entries = readdirSync(outDirReal, { withFileTypes: true });
  const targets = entries.filter((e) => e.isFile() && [".wasm", ".pck", ".js"].includes(extname(e.name).toLowerCase()));
  const manifest = {};

  await Promise.all(targets.map(async (entry) => {
    const src = join(outDirReal, entry.name);
    const srcStat = lstatSync(src);
    if (!srcStat.isFile() || srcStat.isSymbolicLink()) return;

    const dst = join(outDirReal, `${entry.name}.gz`);
    let dstStat = null;
    try { dstStat = lstatSync(dst); } catch { /* absent */ }
    if (dstStat) {
      if (dstStat.isDirectory()) {
        throw new PreviewError("UNSAFE_SCRATCH", `${entry.name}.gz is a directory.`);
      }
      unlinkSync(dst);
    }

    const level = extname(entry.name).toLowerCase() === ".pck" ? 1 : 6;
    const tmpPath = join(outDirReal, `.vs-gz-${randomBytes(8).toString("hex")}.tmp`);
    const srcFd = openSync(src, FS.O_RDONLY | (FS.O_NOFOLLOW ?? 0));
    let dstFd;
    try {
      dstFd = openSync(tmpPath, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | (FS.O_NOFOLLOW ?? 0), 0o644);
    } catch (err) {
      try { closeSync(srcFd); } catch {}
      throw err;
    }

    const srcHash = createHash("sha256");
    const gzHash = createHash("sha256");
    let srcSize = 0;
    let gzSize = 0;
    const hashSrc = new Transform({
      transform(chunk, _enc, cb) {
        srcSize += chunk.length;
        srcHash.update(chunk);
        cb(null, chunk);
      },
    });
    const hashGz = new Transform({
      transform(chunk, _enc, cb) {
        gzSize += chunk.length;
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
        gzSize,
        gzSha256: gzHash.digest("hex"),
      };
    } catch (err) {
      rmSync(tmpPath, { force: true });
      throw err;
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

  // Validate and prepare the output directory inside cwd before running Godot (reject any symlink component).
  const outDir = resolve(cwd, normOut);
  const cwdReal = realpathSync(cwd);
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

  const exportHtmlRel = posix.join(normOut.replace(/\\/g, "/"), "index.html");
  const existingPresets = existsSync(presetsFile) ? readFileSync(presetsFile, "utf8") : "";
  const updatedPresets = upsertWebExportPreset(existingPresets, {
    presetName,
    exportPath: exportHtmlRel,
    releaseTemplate: templates.release,
    debugTemplate: templates.debug,
  });

  // Apply web overrides ONLY in this managed preview copy (never committed, never following symlinks).
  safeWriteFileInRoot(cwd, projectFile, applyWebRendererOverride(projectText));
  safeWriteFileInRoot(cwd, presetsFile, updatedPresets);

  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const env = buildGodotEnv(cwd, ctx?.env);

  // Step 1: headless import (isolated .godot/ in this managed worktree; never shared across branches).
  const importRes = await runGrouped(
    [engine.path, "--headless", "--path", ".", "--import"],
    { cwd, env, timeoutMs: Math.max(1000, deadline - Date.now()), captureOutput: true },
  );
  if (importRes.timedOut) {
    throw new PreviewError("GODOT_BUILD_TIMEOUT", "The build took longer than 10 minutes and was stopped.");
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
    throw new PreviewError("GODOT_BUILD_TIMEOUT", "The build took longer than 10 minutes and was stopped.");
  }

  // Step 2: headless single-threaded web release export.
  const exportRes = await runGrouped(
    [engine.path, "--headless", "--path", ".", "--export-release", presetName, exportHtmlRel],
    { cwd, env, timeoutMs: remaining, captureOutput: true },
  );
  if (exportRes.timedOut) {
    throw new PreviewError("GODOT_BUILD_TIMEOUT", "The build took longer than 10 minutes and was stopped.");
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

  const gzManifest = opts.precompress !== false ? await precompressWebAssets(outDir, cwd) : {};
  return { distDir: normOut, gzManifest, isGodot: true };
}
