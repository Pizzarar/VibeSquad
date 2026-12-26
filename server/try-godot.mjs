// Godot Web export build step for Try: detects project.godot, picks a matching engine from an allowed list of installed
// engines, writes the single-threaded Web preset + gl_compatibility web renderer override in the preview's managed copy
// only, imports, exports web release into the preview output folder, and precompresses large web assets (.wasm, .pck, .js).
//
// Security: Godot import runs branch scripts (@tool / EditorImportPlugin), so we reuse preview-safe.mjs (scrubbedEnv,
// private HOME/XDG inside scratch, runGrouped process group, timeout, shell: false). We deliberately do NOT share a
// per-project .godot/ import cache across branches because one branch's import scripts could poison another branch's cache.
import { accessSync, constants as FS, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, normalize, posix, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { PreviewError, runGrouped, scrubbedEnv } from "./preview-safe.mjs";

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_OUTPUT_DIR = ".vs-godot-dist";
const DEFAULT_PRESET_NAME = "Web";
const PRESET_NAME_OK = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,60}$/;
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

function assertNotEscapingSymlink(root, target, label) {
  let st = null;
  try { st = lstatSync(target); } catch { return; }
  if (st.isSymbolicLink() && !insideReal(root, target)) {
    throw new PreviewError("UNSAFE_SCRATCH", `${label} escapes the preview directory.`);
  }
}

/** True when `dir` contains a regular `project.godot` inside `dir`. */
export function isGodotProject(dir) {
  const file = join(dir, "project.godot");
  if (!existsSync(file) || !insideReal(dir, file)) return false;
  try { return statSync(file).isFile(); } catch { return false; }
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
    throw new PreviewError("GODOT_ENGINE_MISSING", `Godot ${requiredMinor} is not installed on this computer.`);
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
    throw new PreviewError(
      "GODOT_TEMPLATE_MISSING",
      `The Godot ${templateVersion} web export template is not installed on this computer.`,
    );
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
      throw new PreviewError("BAD_PRESET", "The project's export_presets.cfg is not valid.");
    }
  }
  return sections;
}

function readSectionKey(section, key) {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*$`);
  for (const line of section.lines) {
    const m = line.match(re);
    if (m) return m[1];
  }
  return null;
}

function mergeExcludeFilter(existing) {
  const items = String(existing ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const d of DEFAULT_EXCLUDES) {
    if (!items.includes(d)) items.push(d);
  }
  return items.join(", ");
}

function escapeGodotString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Write or replace the single-threaded Web export preset in `export_presets.cfg` text (for the managed copy only). */
export function upsertWebExportPreset(existingText, {
  presetName = DEFAULT_PRESET_NAME,
  exportPath = `${DEFAULT_OUTPUT_DIR}/index.html`,
  releaseTemplate,
  debugTemplate,
}) {
  if (typeof presetName !== "string" || !PRESET_NAME_OK.test(presetName)) {
    throw new PreviewError("BAD_PRESET", "Invalid Godot export preset name.");
  }
  if (typeof exportPath !== "string" || !exportPath.trim() || exportPath.includes("\0") || /[\r\n"]/.test(exportPath) || isAbsolute(exportPath)) {
    throw new PreviewError("BAD_PRESET", "Invalid Godot web export path.");
  }
  const normRel = posix.normalize(exportPath.replace(/\\/g, "/"));
  if (!normRel.endsWith(".html") || normRel.startsWith("..") || normRel.startsWith("/")) {
    throw new PreviewError("UNSAFE_SCRATCH", "Godot web output folder escapes the preview directory.");
  }
  if (!releaseTemplate || /[\r\n"\0]/.test(releaseTemplate)) {
    throw new PreviewError("BAD_PRESET", "Invalid Godot web export template path.");
  }
  const dbg = debugTemplate || releaseTemplate;

  const sections = existingText ? parsePresetSections(existingText) : [];
  let maxIndex = -1;
  let replaceIndex = null;
  let inheritedInclude = "";
  let inheritedExclude = "";

  for (const sec of sections) {
    const m = sec.header.match(/^preset\.(\d+)$/);
    if (!m) continue;
    const idx = Number(m[1]);
    if (idx > maxIndex) maxIndex = idx;
    const name = readSectionKey(sec, "name");
    if (idx === 0 || (!inheritedExclude && readSectionKey(sec, "exclude_filter"))) {
      inheritedInclude = readSectionKey(sec, "include_filter") ?? inheritedInclude;
      inheritedExclude = readSectionKey(sec, "exclude_filter") ?? inheritedExclude;
    }
    if (name === presetName) replaceIndex = idx;
  }

  const targetIndex = replaceIndex ?? (maxIndex + 1);
  const kept = sections.filter(
    (sec) => sec.header !== `preset.${targetIndex}` && sec.header !== `preset.${targetIndex}.options`,
  );

  const excludeFilter = mergeExcludeFilter(inheritedExclude);
  const presetBlock = [
    `[preset.${targetIndex}]`,
    "",
    `name="${escapeGodotString(presetName)}"`,
    'platform="Web"',
    "runnable=true",
    "dedicated_server=false",
    'custom_features=""',
    'export_filter="all_resources"',
    `include_filter="${escapeGodotString(inheritedInclude)}"`,
    `exclude_filter="${escapeGodotString(excludeFilter)}"`,
    `export_path="${escapeGodotString(normRel)}"`,
    "",
    `[preset.${targetIndex}.options]`,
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

  const prefix = kept.map((s) => s.lines.join("\n").trimEnd()).filter(Boolean).join("\n\n");
  return prefix ? `${prefix}\n\n${presetBlock}` : presetBlock;
}

/** Scrub host paths from a Godot error line so nothing about the host filesystem leaks to the UI. */
export function stripHostPaths(line) {
  return String(line ?? "")
    // Windows drive paths
    .replace(/[A-Za-z]:\\[^\s'",):;]+/g, (m) => basename(m.replace(/\\/g, "/")))
    // Unix absolute paths (keep res:// and user:// untouched because they have ://)
    .replace(/(^|[\s"'(=])\/(?:[^\s'",):;]+\/)+([^\s'",):;]+)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pick the first useful error line from Godot stdout/stderr with host paths removed. */
export function firstUsefulGodotError(stderr, stdout = "") {
  const lines = `${stderr ?? ""}\n${stdout ?? ""}`.split(/\r?\n/);
  const skip = (l) =>
    !l
    || /^Godot Engine v\d/i.test(l)
    || /^(?:at|from):\s/i.test(l)
    || /^USER WARNING:/i.test(l)
    || /^WARNING:/i.test(l)
    || /^\[?\d+\]?\s*$/.test(l);
  const priority = (l) =>
    /^(?:SCRIPT )?ERROR:/i.test(l)
    || /^Parse Error:/i.test(l)
    || /\b(?:export template|cannot open|failed to|invalid preset|no export preset|could not)\b/i.test(l);

  let fallback = "";
  for (const raw of lines) {
    const clean = stripHostPaths(raw);
    if (skip(clean)) continue;
    if (priority(clean)) return clean.slice(0, 180);
    if (!fallback) fallback = clean.slice(0, 180);
  }
  return fallback;
}

function buildGodotEnv(cwd, baseEnv) {
  const env = baseEnv ? { ...baseEnv } : scrubbedEnv(join(cwd, ".vs-home"));
  const home = env.HOME || join(cwd, ".vs-home");
  const xdgData = join(home, ".local", "share");
  const xdgConfig = join(home, ".config");
  const xdgCache = join(home, ".cache");
  for (const d of [home, xdgData, xdgConfig, xdgCache]) mkdirSync(d, { recursive: true });
  return {
    ...env,
    XDG_DATA_HOME: xdgData,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
  };
}

async function precompressWebAssets(outDir) {
  const entries = readdirSync(outDir, { withFileTypes: true });
  const targets = entries.filter((e) => e.isFile() && [".wasm", ".pck", ".js"].includes(extname(e.name).toLowerCase()));
  await Promise.all(targets.map(async (entry) => {
    const src = join(outDir, entry.name);
    const dst = `${src}.gz`;
    const level = extname(entry.name).toLowerCase() === ".pck" ? 1 : 6;
    await pipeline(createReadStream(src), createGzip({ level }), createWriteStream(dst));
  }));
}

/**
 * Build a Godot project in `cwd` (must be a managed preview worktree copy) into a single-threaded Web release.
 * Returns the relative output directory name (e.g. `".vs-godot-dist"`).
 */
export async function buildGodotWeb(cwd, ctx = {}, opts = {}) {
  if (!isGodotProject(cwd)) {
    throw new PreviewError("GODOT_BUILD_FAILED", "The game did not build for the browser. Missing project.godot.");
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
  const projectFile = join(cwd, "project.godot");
  const presetsFile = join(cwd, "export_presets.cfg");
  assertNotEscapingSymlink(cwd, projectFile, "project.godot");
  assertNotEscapingSymlink(cwd, presetsFile, "export_presets.cfg");

  const projectText = readFileSync(projectFile, "utf8");
  const requiredMinor = requiredGodotMinor(projectText);
  const engines = opts.engines ?? discoverGodotEngines({ engineDirs: opts.engineDirs, homeDir: opts.homeDir });
  const engine = pickGodotEngine(requiredMinor, engines);
  const templates = opts.templates ?? findWebTemplates(engine.templateVersion, { templatesRoot: opts.templatesRoot, homeDir: opts.homeDir });

  // Validate and prepare the output directory inside cwd before running Godot (reject any escaping symlink prefix).
  const outDir = resolve(cwd, normOut);
  const cwdReal = realpathSync(cwd);
  if (outDir !== cwdReal && !outDir.startsWith(cwdReal + sep)) {
    throw new PreviewError("UNSAFE_SCRATCH", "Godot web output folder escapes the preview directory.");
  }
  let walk = cwd;
  for (const part of normOut.split(sep).filter(Boolean)) {
    walk = join(walk, part);
    assertNotEscapingSymlink(cwd, walk, "output folder");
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

  // Apply web overrides ONLY in this managed preview copy (never committed).
  writeFileSync(projectFile, applyWebRendererOverride(projectText));
  writeFileSync(presetsFile, updatedPresets);

  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const env = buildGodotEnv(cwd, ctx?.env);

  // Step 1: headless import (isolated .godot/ in this managed worktree; never shared across branches).
  const importRes = await runGrouped(
    [engine.path, "--headless", "--path", ".", "--import"],
    { cwd, env, timeoutMs: Math.max(1000, deadline - Date.now()), captureOutput: true },
  );
  if (importRes.timedOut) {
    throw new PreviewError("GODOT_BUILD_FAILED", "The build took longer than 10 minutes and was stopped.");
  }
  if (importRes.code !== 0) {
    const detail = firstUsefulGodotError(importRes.stderr, importRes.stdout);
    throw new PreviewError(
      "GODOT_BUILD_FAILED",
      detail ? `The game did not build for the browser. ${detail}` : "The game did not build for the browser.",
    );
  }

  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new PreviewError("GODOT_BUILD_FAILED", "The build took longer than 10 minutes and was stopped.");
  }

  // Step 2: headless single-threaded web release export.
  const exportRes = await runGrouped(
    [engine.path, "--headless", "--path", ".", "--export-release", presetName, exportHtmlRel],
    { cwd, env, timeoutMs: remaining, captureOutput: true },
  );
  if (exportRes.timedOut) {
    throw new PreviewError("GODOT_BUILD_FAILED", "The build took longer than 10 minutes and was stopped.");
  }
  if (exportRes.code !== 0) {
    const detail = firstUsefulGodotError(exportRes.stderr, exportRes.stdout);
    throw new PreviewError(
      "GODOT_BUILD_FAILED",
      detail ? `The game did not build for the browser. ${detail}` : "The game did not build for the browser.",
    );
  }

  const indexPath = join(outDir, "index.html");
  if (!insideReal(cwd, outDir) || !existsSync(indexPath) || !insideReal(outDir, indexPath)) {
    throw new PreviewError("UNSAFE_SCRATCH", "Godot web output escaped the preview directory or produced no index.html.");
  }

  if (opts.precompress !== false) {
    await precompressWebAssets(outDir);
  }
  return normOut;
}
