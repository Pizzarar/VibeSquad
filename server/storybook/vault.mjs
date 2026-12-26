// Storybook Obsidian vault round trip (Block B1): read-only vault sync, baseline seeding,
// snapshot history on forge, 3-way & duplicate-ID conflict detection, and owner-only Apply/Undo
// through marks.mjs onto the storybook/review-* branch (never pushes, never touches main checkout).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { dataHome, defaultBranch, resolveRef, readFile as gitReadFile, runGit } from "./git-read.mjs";
import {
  MAX_TEXT,
  MarkError,
  SHEET,
  assertNoGitRedirections,
  assertSafeRepo,
  assertSafeWorktreeFile,
  assertSupportedRefFormat,
  buildStagedTx,
  clearStagedTx,
  csvUnsafe,
  ensureSession,
  getAtPath,
  git,
  hasReviewTool,
  locked,
  marksFor,
  pendingRows,
  readRegularFd,
  resolveInsideWorktree,
  rollbackWorktree,
  snapshotWorktreeFiles,
  splitRecords,
  statusEntries,
  toObj,
  writeStagedTx,
} from "./marks.mjs";
import { normalizeVaultConfig, readLocalVault, readVault } from "./vault-dropoff.mjs";
import {
  hashBlockText,
  normalizeBlockText,
  normalizeVaultText,
  parseVaultFiles,
  sanitizeVaultRelPath,
} from "./vault-format.mjs";
import "./vault-formats/export-v1.mjs";

const STATE_FILE = "vault-state.json";
const CACHE_DIR = "vault-cache";
const HISTORY_DIR = "vault-history";
const STORY_TODO_RE = /^STORY-TODO:\s*/;
const MAX_PENDING_APPLIED = 500;
const MAX_LANDED_LOG_COMMITS = 50;
const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;

const stripStoryTodo = (s) => normalizeBlockText(s).replace(STORY_TODO_RE, "");

const hashJson = (v) => createHash("sha256").update(JSON.stringify(v), "utf8").digest("hex");

class VaultMismatchError extends MarkError {
  constructor(message, changedItems = []) {
    super(message, 409);
    this.code = "vault_mismatch";
    this.changedItems = changedItems;
    this.changedIds = changedItems.map((c) => c.id);
  }
}

function sanitizeSkippedRelPath(rel) {
  if (typeof rel !== "string") return null;
  const trimmed = rel.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (trimmed === ".") return ".";
  const norm = trimmed.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!norm || /^[A-Za-z]:/.test(norm)) return null;
  const parts = norm.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  if (parts[0] === ".obsidian" || parts.some((p) => p === ".obsidian")) return null;
  return parts.join("/");
}

function skipReasonText(reason) {
  switch (reason) {
    case "file-too-large": return "file is too large";
    case "file-cap": return "file limit reached";
    case "total-size-cap": return "total size limit reached";
    case "symlink": return "symbolic link skipped";
    case "reparse-point": return "reparse point or junction skipped";
    case "outside-root": return "points outside the vault folder";
    case "unsafe-path": return "unsafe path skipped";
    case "unreadable": return "locked or unreadable";
    case "cap": return "read limit reached";
    default: return reason ? `skipped (${reason})` : "could not be read";
  }
}

function matchSkippedPath(rel, skippedInfo) {
  if (!skippedInfo || skippedInfo.size === 0) return null;
  if (skippedInfo.has(rel)) return { skipRel: rel, ...skippedInfo.get(rel) };
  for (const [skipRel, info] of skippedInfo.entries()) {
    const dir = skipRel.replace(/\/+$/, "");
    if (dir === ".") return { skipRel: dir, ...info };
    if (dir && !dir.toLowerCase().endsWith(".md") && rel.startsWith(`${dir}/`)) {
      return { skipRel: dir, ...info };
    }
  }
  return null;
}

function listDirRelFiles(dir, { skipGit = false } = {}) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (cur, prefix = "") => {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (skipGit && !prefix && e.name === ".git") continue;
      const full = path.join(cur, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(full, rel);
      else if (e.isFile()) out.push({ rel, full });
    }
  };
  walk(dir);
  return out;
}

function normalizeSkippedInfo(skippedInfo, unreadableRels) {
  const map = new Map();
  if (skippedInfo instanceof Map) {
    for (const [rawRel, info] of skippedInfo.entries()) {
      const safe = sanitizeSkippedRelPath(rawRel);
      if (!safe) continue;
      map.set(safe, {
        reason: typeof info?.reason === "string" && info.reason ? info.reason : "unreadable",
        ...(Number.isFinite(info?.size) ? { size: info.size } : {}),
      });
    }
  }
  for (const r of unreadableRels ?? []) {
    const safe = sanitizeSkippedRelPath(r);
    if (!safe || map.has(safe)) continue;
    map.set(safe, { reason: "unreadable" });
  }
  return map;
}

function stateDirFor(projectKey, home) {
  const safe = String(projectKey ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "_");
  return path.join(home || dataHome(), "storybook", safe);
}

function readJsonFile(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/**
 * Resolve vault config for a project from `teams.json` (`team.storybookVault`) or
 * `settings.json` (`storybookVault[projectKey]`). Returns null when unconfigured.
 */
export async function resolveVaultConfig(projectKey, { rootDir, teams, settings, vaultConfig } = {}) {
  if (vaultConfig !== undefined) return normalizeVaultConfig(vaultConfig);
  const key = String(projectKey ?? "").trim().toLowerCase();
  if (!key) return null;

  let teamList = teams;
  if (!teamList) {
    try {
      const { readTeamsConfig } = await import("../teams-file.mjs");
      teamList = readTeamsConfig(rootDir).teams;
    } catch {
      teamList = [];
    }
  }
  const team = Array.isArray(teamList)
    ? teamList.find((t) => String(t?.id ?? "").trim().toLowerCase() === key)
    : null;
  if (team?.storybookVault) {
    const cfg = normalizeVaultConfig(team.storybookVault);
    if (cfg) return cfg;
  }

  let cfgRoot = settings;
  if (!cfgRoot) {
    try {
      const { vibesquadHome, readJsonFileWithBom } = await import("../user-settings.mjs");
      const res = readJsonFileWithBom(path.join(vibesquadHome(), "settings.json"), {
        label: "settings.json",
        fallback: null,
        recordWarning: false,
        rewriteBom: false,
      });
      cfgRoot = res.ok ? res.data : null;
    } catch {
      cfgRoot = null;
    }
  }
  const map = cfgRoot?.storybookVault;
  if (map && typeof map === "object" && !Array.isArray(map)) {
    const raw = map[key] ?? map[Object.keys(map).find((k) => k.toLowerCase() === key)];
    return normalizeVaultConfig(raw);
  }
  return null;
}

function readState(projectKey, home) {
  return readJsonFile(path.join(stateDirFor(projectKey, home), STATE_FILE));
}

function writeState(projectKey, state, home) {
  writeJsonAtomic(path.join(stateDirFor(projectKey, home), STATE_FILE), state);
}

function replaceCacheDir(cacheDir, filesMap, preserveSkipped = new Map(), { preserveAllMissing = false } = {}) {
  const skippedMap = preserveSkipped instanceof Map
    ? normalizeSkippedInfo(preserveSkipped, null)
    : normalizeSkippedInfo(null, preserveSkipped);
  const preserved = new Map();
  if (skippedMap.size > 0 || preserveAllMissing) {
    for (const { rel, full } of listDirRelFiles(cacheDir)) {
      const safe = sanitizeVaultRelPath(rel);
      if (!safe || safe in filesMap) continue;
      if (!preserveAllMissing && !matchSkippedPath(safe, skippedMap)) continue;
      try {
        preserved.set(safe, fs.readFileSync(full, "utf8"));
      } catch { /* ignore */ }
    }
  }
  fs.rmSync(cacheDir, { recursive: true, force: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  for (const [rel, content] of Object.entries(filesMap)) {
    const safe = sanitizeVaultRelPath(rel);
    if (!safe) continue;
    const full = path.join(cacheDir, ...safe.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, String(content), "utf8");
  }
  for (const [safe, content] of preserved.entries()) {
    const full = path.join(cacheDir, ...safe.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

function readCacheDir(cacheDir) {
  if (!fs.existsSync(cacheDir)) return null;
  try {
    return readLocalVault(cacheDir);
  } catch {
    return null;
  }
}

/**
 * Snapshot the vault `.md` files into a local git repo at `<stateDir>/vault-history/`.
 * Never touches the owner's vault or the game repo.
 */
function commitHistorySnapshot(historyDir, filesMap, message, { preserveSkipped = new Map(), preserveAllMissing = false } = {}) {
  const skippedMap = preserveSkipped instanceof Map
    ? normalizeSkippedInfo(preserveSkipped, null)
    : normalizeSkippedInfo(null, preserveSkipped);
  fs.mkdirSync(historyDir, { recursive: true });
  if (!fs.existsSync(path.join(historyDir, ".git"))) {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: historyDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Storybook Vault"], { cwd: historyDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "vault@local"], { cwd: historyDir, stdio: "ignore" });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: historyDir, stdio: "ignore" });
  }
  const preserved = new Map();
  if (skippedMap.size > 0 || preserveAllMissing) {
    for (const { rel, full } of listDirRelFiles(historyDir, { skipGit: true })) {
      const safe = sanitizeVaultRelPath(rel);
      if (!safe || safe in filesMap) continue;
      if (!preserveAllMissing && !matchSkippedPath(safe, skippedMap)) continue;
      try {
        preserved.set(safe, fs.readFileSync(full, "utf8"));
      } catch { /* ignore */ }
    }
  }
  // Remove previously tracked files outside `.git` so real deletions are captured cleanly in history.
  for (const entry of fs.readdirSync(historyDir)) {
    if (entry === ".git") continue;
    fs.rmSync(path.join(historyDir, entry), { recursive: true, force: true });
  }
  for (const [rel, content] of Object.entries(filesMap)) {
    const safe = sanitizeVaultRelPath(rel);
    if (!safe) continue;
    const full = path.join(historyDir, ...safe.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, normalizeVaultText(content), "utf8");
  }
  for (const [safe, content] of preserved.entries()) {
    const full = path.join(historyDir, ...safe.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, normalizeVaultText(content), "utf8");
  }
  execFileSync("git", ["add", "-A"], { cwd: historyDir, stdio: "ignore" });
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: historyDir, encoding: "utf8" }).trim();
  if (!status) return { committed: false, sha: null };
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: historyDir, stdio: "ignore" });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: historyDir, encoding: "utf8" }).trim();
  return { committed: true, sha };
}

function serializeParsedFiles(parsedFiles) {
  const out = {};
  for (const [rel, pf] of Object.entries(parsedFiles)) {
    const blocks = {};
    for (const b of pf.blocks) {
      blocks[b.id] = {
        id: b.id,
        kind: b.kind,
        label: b.label,
        text: b.text,
        hash: b.hash,
        canonical: b.canonical,
        line: b.line,
        targetKind: b.targetKind,
        targetId: b.targetId,
      };
    }
    const tracked = {};
    for (const t of pf.tracked) {
      tracked[t.key] = {
        key: t.key,
        kind: t.kind,
        label: t.label,
        text: t.text,
        hash: t.hash,
        line: t.line,
      };
    }
    out[rel] = {
      role: pf.role,
      title: pf.title,
      fileHash: pf.fileHash,
      residualHash: pf.residualHash,
      blocks,
      tracked,
    };
  }
  return out;
}

/**
 * Import an untouched baseline export folder once into Storybook's own state directory.
 * Never modifies the source folder.
 */
export function seedVaultBaseline(projectKey, sourceDir, { home, formatId = "export-v1", baseRef = null, baseSha = null, now = new Date() } = {}) {
  const read = readLocalVault(sourceDir);
  const parsed = parseVaultFiles(read.files, { formatId });
  const sDir = stateDirFor(projectKey, home);
  const at = new Date(now).toISOString();
  const prev = readState(projectKey, home);
  const state = {
    version: 1,
    project: String(projectKey).toLowerCase(),
    format: parsed.formatId,
    baseRef,
    baseSha,
    seededAt: at,
    lastReadAt: prev?.lastReadAt ?? null,
    lastReachableAt: prev?.lastReachableAt ?? null,
    lastSnapshotHash: hashJson(Object.fromEntries(Object.entries(parsed.files).map(([k, v]) => [k, v.fileHash]))),
    lastSnapshotAt: at,
    lastApply: prev?.lastApply ?? null,
    files: serializeParsedFiles(parsed.files),
  };
  writeState(projectKey, state, home);
  replaceCacheDir(path.join(sDir, CACHE_DIR), read.files);
  let historySha = null;
  try {
    const snap = commitHistorySnapshot(path.join(sDir, HISTORY_DIR), read.files, `baseline seed (${Object.keys(parsed.files).length} pages)`);
    historySha = snap.sha;
  } catch { /* non-fatal */ }
  return {
    ok: true,
    project: state.project,
    format: state.format,
    fileCount: Object.keys(state.files).length,
    seededAt: at,
    historySha,
  };
}

function buildCompareSummary({ compareKind, behindMain, hasAppliedEdits, carryMarkCount, staleCount }) {
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (compareKind === "open-review-behind") {
    return `Unmerged review copy with applied edits (${plural(behindMain, "commit")} behind latest game)`;
  }
  if (compareKind === "open-review") {
    return hasAppliedEdits ? "Latest game plus your review edits" : "Your current review copy";
  }
  if (compareKind === "main-plus-carry") {
    const parts = [];
    if (carryMarkCount > 0) parts.push(`carrying ${plural(carryMarkCount, "open mark")}`);
    if (staleCount > 0) parts.push(`${staleCount} needing a look`);
    return parts.length ? `Latest game (${parts.join(", ")} from an older review)` : "Latest game";
  }
  return "Latest game";
}

/**
 * Load the game's `docs/review/text_review.csv` from `origin/<default>` (plus open carry-over info),
 * or from the active `storybook/review-*` branch when it is up to date or holds unmerged applied edits. Read-only.
 */
async function readLiveReviewSheet(repoPath, { allowedGitRoots, now = new Date() } = {}) {
  const empty = {
    branch: null, ref: null, sha: null, rowsById: new Map(), sheetText: null, reviewExists: false,
    fromWorktree: false, worktreePath: null, compareKind: "main", compareSummary: "Latest game",
    behindMain: 0, hasAppliedEdits: false, appliedFiles: [], staleMarks: [], carryMarkCount: 0,
    sourceReviewBranch: null,
  };
  if (!repoPath) return empty;
  const ses = await ensureSession(repoPath, { now, create: false, allowedGitRoots });
  const staleMarks = Array.isArray(ses.staleMarks) ? ses.staleMarks : [];
  const carryMarkCount = Number(ses.carryMarkCount ?? 0);
  const behindMain = Number(ses.behindMain ?? 0);
  const hasAppliedEdits = Boolean(ses.hasAppliedEdits);
  const appliedFiles = Array.isArray(ses.appliedFiles) ? ses.appliedFiles : [];
  const sourceReviewBranch = ses.sourceReviewBranch ?? null;
  const useReviewBranch = ses.baseKind === "open-review" || ses.baseKind === "open-review-behind";

  if (useReviewBranch && ses.path) {
    const sheetPath = path.join(ses.path, SHEET);
    if (fs.existsSync(sheetPath)) {
      const sheetText = fs.readFileSync(sheetPath, "utf8");
      const head = await git(ses.path, ["rev-parse", "HEAD"]);
      const compareKind = ses.baseKind === "open-review-behind" ? "open-review-behind" : "open-review";
      return {
        branch: ses.branch, ref: ses.branch, sha: head, rowsById: indexSheetById(sheetText), sheetText,
        reviewExists: true, fromWorktree: true, worktreePath: ses.path, compareKind,
        compareSummary: buildCompareSummary({ compareKind, behindMain, hasAppliedEdits, carryMarkCount, staleCount: staleMarks.length }),
        behindMain, hasAppliedEdits, appliedFiles, staleMarks, carryMarkCount, sourceReviewBranch,
      };
    }
  }
  if (useReviewBranch && hasAppliedEdits && sourceReviewBranch) {
    let sha = null;
    try { sha = await resolveRef(repoPath, sourceReviewBranch); } catch { sha = null; }
    if (sha) {
      const sheetText = await gitReadFile(repoPath, sha, SHEET);
      if (sheetText != null) {
        const compareKind = ses.baseKind === "open-review-behind" ? "open-review-behind" : "open-review";
        return {
          branch: sourceReviewBranch, ref: sourceReviewBranch, sha, rowsById: indexSheetById(sheetText), sheetText,
          reviewExists: true, fromWorktree: false, worktreePath: null, compareKind,
          compareSummary: buildCompareSummary({ compareKind, behindMain, hasAppliedEdits, carryMarkCount, staleCount: staleMarks.length }),
          behindMain, hasAppliedEdits, appliedFiles, staleMarks, carryMarkCount, sourceReviewBranch,
        };
      }
    }
  }

  const def = await defaultBranch(repoPath);
  const ref = `origin/${def}`;
  let sha = null;
  let actualRef = ref;
  try {
    sha = await resolveRef(repoPath, ref);
  } catch {
    // Fallback to local branch if there is no origin remote (e.g. standalone temp repo)
    try { sha = await resolveRef(repoPath, def); actualRef = def; } catch { sha = null; }
  }
  const compareKind = ses.baseKind === "main-plus-carry" && (carryMarkCount > 0 || staleMarks.length > 0)
    ? "main-plus-carry"
    : "main";
  if (!sha) {
    return {
      ...empty,
      branch: ses.branch, compareKind,
      compareSummary: buildCompareSummary({ compareKind, behindMain, hasAppliedEdits: false, carryMarkCount, staleCount: staleMarks.length }),
      behindMain, staleMarks, carryMarkCount, sourceReviewBranch,
    };
  }
  const sheetText = await gitReadFile(repoPath, sha, SHEET);
  return {
    branch: ses.branch,
    ref: sheetText != null ? actualRef : null,
    sha,
    rowsById: sheetText != null ? indexSheetById(sheetText) : new Map(),
    sheetText,
    reviewExists: false,
    fromWorktree: false,
    worktreePath: null,
    compareKind,
    compareSummary: buildCompareSummary({ compareKind, behindMain, hasAppliedEdits: false, carryMarkCount, staleCount: staleMarks.length }),
    behindMain,
    hasAppliedEdits: false,
    appliedFiles: [],
    staleMarks,
    carryMarkCount,
    sourceReviewBranch,
  };
}

function indexSheetById(sheetText) {
  const { header, records } = splitRecords(sheetText);
  const map = new Map();
  for (const rec of records) {
    const r = toObj(header, rec.cells);
    const id = String(r.id ?? "").trim();
    if (id) map.set(id, r);
  }
  return map;
}

async function resolveMainCommitSha(repoPath) {
  if (!repoPath) return null;
  const def = await defaultBranch(repoPath);
  const remoteRef = `origin/${def}`;
  try {
    return { ref: remoteRef, sha: await resolveRef(repoPath, remoteRef) };
  } catch {
    try {
      return { ref: def, sha: await resolveRef(repoPath, def) };
    } catch {
      return null;
    }
  }
}

async function readJsonFieldAtRef(repoPath, sha, file, segs, jsonCache) {
  const key = `${sha}\0${file}`;
  let parsed = jsonCache.get(key);
  if (parsed === undefined) {
    const raw = await gitReadFile(repoPath, sha, file);
    if (raw == null) {
      parsed = null;
    } else {
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
    }
    jsonCache.set(key, parsed);
  }
  if (!parsed) return { ok: false, value: null };
  const found = getAtPath(parsed, segs);
  if (!found.ok || typeof found.value !== "string") return { ok: false, value: null };
  return { ok: true, value: stripStoryTodo(found.value) };
}

async function didTextLandInMain(repoPath, mainSha, entry, { jsonCache, blobLogCache }) {
  if (!entry || typeof entry.file !== "string" || !entry.file) return false;
  if (!Array.isArray(entry.dataPath) || !entry.dataPath.length) return false;
  if (typeof entry.text !== "string") return false;
  if (entry.baseHash && entry.hash === entry.baseHash) return false;

  const headField = await readJsonFieldAtRef(repoPath, mainSha, entry.file, entry.dataPath, jsonCache);
  if (headField.ok && headField.value === entry.text) return true;

  const baseSha = typeof entry.appliedMainSha === "string" && COMMIT_SHA_RE.test(entry.appliedMainSha)
    ? entry.appliedMainSha
    : null;
  if (!baseSha || baseSha === mainSha) return false;

  const logKey = `${baseSha}\0${mainSha}\0${entry.file}`;
  let commits = blobLogCache.get(logKey);
  if (commits === undefined) {
    const r = await runGit(repoPath, [
      "log", `--max-count=${MAX_LANDED_LOG_COMMITS}`, "--format=%H", `${baseSha}..${mainSha}`, "--", entry.file,
    ], { literalPathspecs: true });
    commits = r.ok ? r.out.split("\n").map((s) => s.trim()).filter((s) => COMMIT_SHA_RE.test(s) && s !== mainSha) : [];
    blobLogCache.set(logKey, commits);
  }
  for (const cSha of commits) {
    const f = await readJsonFieldAtRef(repoPath, cSha, entry.file, entry.dataPath, jsonCache);
    if (f.ok && f.value === entry.text) return true;
  }
  return false;
}

/**
 * Advance baseline text in VS's vault state for any previously applied line that has now landed in main.
 * Only ever inspects main (`origin/<default>`, falling back to `<default>`), never a review branch,
 * and never writes to the owner's vault. Older state files without `pendingApplied` keep working as-is.
 */
async function advanceLandedBaselines(state, repoPath, mainSha) {
  const pending = Array.isArray(state?.pendingApplied) ? state.pendingApplied : [];
  if (!pending.length || !mainSha || !state?.files) {
    return { state, changed: false, landedCount: 0 };
  }
  const jsonCache = new Map();
  const blobLogCache = new Map();
  const landedIndices = new Set();
  const maxLandedIdxById = new Map();
  let files = null;
  let landedCount = 0;

  for (let i = 0; i < pending.length; i++) {
    const entry = pending[i];
    if (!entry || typeof entry.id !== "string" || !entry.id) continue;
    const landed = await didTextLandInMain(repoPath, mainSha, entry, { jsonCache, blobLogCache });
    if (!landed) continue;

    if (!files) {
      files = structuredClone(state.files);
    }
    const text = normalizeBlockText(entry.text);
    const hash = typeof entry.hash === "string" && entry.hash ? entry.hash : hashBlockText(text);
    const baseEntry = getBaselineBlock(files, entry.id);
    if (baseEntry) {
      files[baseEntry.rel].blocks[entry.id] = {
        ...baseEntry.block,
        text,
        hash,
      };
      // Clear whole-file fast-path hash so computeVaultDiff always checks blocks for this file.
      files[baseEntry.rel].fileHash = null;
    }
    if (entry.relPath && entry.relPath !== baseEntry?.rel && files[entry.relPath]?.blocks?.[entry.id]) {
      files[entry.relPath].blocks[entry.id] = {
        ...files[entry.relPath].blocks[entry.id],
        text,
        hash,
      };
      files[entry.relPath].fileHash = null;
    }
    landedIndices.add(i);
    maxLandedIdxById.set(entry.id, i);
    landedCount++;
  }

  if (!landedCount) {
    return { state, changed: false, landedCount: 0 };
  }
  // Drop landed entries and any older unlanded entries for the same line superseded by a newer landed apply.
  const remaining = pending.filter((entry, idx) => {
    if (landedIndices.has(idx)) return false;
    const maxIdx = entry?.id ? maxLandedIdxById.get(entry.id) : undefined;
    return maxIdx === undefined || idx > maxIdx;
  });
  return {
    state: {
      ...state,
      files,
      pendingApplied: remaining,
    },
    changed: true,
    landedCount,
  };
}

function getBaselineBlock(baselineFiles, id) {
  // Prefer canonical copy when present
  let fallback = null;
  for (const [rel, f] of Object.entries(baselineFiles ?? {})) {
    const b = f?.blocks?.[id];
    if (!b) continue;
    if (b.canonical) return { rel, block: b };
    if (!fallback) fallback = { rel, block: b };
  }
  return fallback;
}

function shortDiffLabel(kind) {
  switch (kind) {
    case "new_page": return "New page";
    case "deleted_page": return "Deleted page";
    case "unreadable": return "Could not be read";
    case "deleted_block": return "Deleted line";
    case "new_block": return "New line";
    case "objective_edit": return "Objective edited";
    case "note": return "Note";
    case "unkeyed_line": return "Line without an ID";
    case "code_line": return "Code/UI line";
    case "title_edit": return "Title edited";
    default: return "Page edit";
  }
}

/**
 * Pure diff between baseline state, parsed live vault files, and live game `text_review.csv` rows.
 * Exported for direct unit testing.
 */
export function computeVaultDiff({ baselineFiles, parsedFiles, rowsById = new Map(), unreadableRels = new Set(), skippedInfo = null, truncatedReason = null }) {
  const ready = [];
  const conflicts = [];
  const seen = [];

  const baseRels = new Set(Object.keys(baselineFiles ?? {}));
  const liveRels = new Set(Object.keys(parsedFiles ?? {}));
  const skippedMap = normalizeSkippedInfo(skippedInfo, unreadableRels);

  // Track all edits to game-backed IDs across every file so duplicates are caught reliably.
  const idOccurrences = new Map(); // id -> Array<{ rel, block, baseBlock, changed }>
  const emittedUnreadable = new Set();

  // 0. Skipped paths (unreadable, too large, cap, symlink, reparse point, etc.) — never treat them as deleted
  for (const rel of [...skippedMap.keys()].sort()) {
    if (liveRels.has(rel)) continue;
    const info = skippedMap.get(rel);
    const reasonText = skipReasonText(info.reason);
    emittedUnreadable.add(rel);
    seen.push({
      key: `unreadable:${rel}`,
      kind: "unreadable",
      label: shortDiffLabel("unreadable"),
      relPath: rel,
      reason: info.reason,
      detail: `Could not be read (${reasonText}); not treated as deleted.`,
      before: "",
      after: "",
    });
  }

  // 1. Deleted & new pages (baseline pages under a skipped path/folder or missed due to truncation are unreadable, never deleted)
  for (const rel of [...baseRels].sort()) {
    if (!liveRels.has(rel)) {
      const skippedMatch = matchSkippedPath(rel, skippedMap);
      if (skippedMatch) {
        if (!emittedUnreadable.has(rel)) {
          emittedUnreadable.add(rel);
          const reasonText = skipReasonText(skippedMatch.reason);
          const folderNote = skippedMatch.skipRel !== rel
            ? `Inside skipped folder ${skippedMatch.skipRel} (${reasonText}); not treated as deleted.`
            : `Could not be read (${reasonText}); not treated as deleted.`;
          seen.push({
            key: `unreadable:${rel}`,
            kind: "unreadable",
            label: shortDiffLabel("unreadable"),
            relPath: rel,
            reason: skippedMatch.reason,
            detail: folderNote,
            before: "",
            after: "",
          });
        }
        continue;
      }
      if (truncatedReason) {
        emittedUnreadable.add(rel);
        const reasonText = skipReasonText(truncatedReason);
        seen.push({
          key: `unreadable:${rel}`,
          kind: "unreadable",
          label: shortDiffLabel("unreadable"),
          relPath: rel,
          reason: truncatedReason,
          detail: `Could not be read (${reasonText}); listing stopped early so this page was not reached and not treated as deleted.`,
          before: "",
          after: "",
        });
        continue;
      }
      const bf = baselineFiles[rel];
      seen.push({
        key: `deleted_page:${rel}`,
        kind: "deleted_page",
        label: shortDiffLabel("deleted_page"),
        relPath: rel,
        detail: bf?.title || rel,
        before: bf?.title || rel,
        after: "",
      });
    }
  }
  for (const rel of [...liveRels].sort()) {
    if (!baseRels.has(rel)) {
      const lf = parsedFiles[rel];
      const edits = [];
      const matchedOrigins = new Set();
      for (const b of lf.blocks) {
        const baseEntry = getBaselineBlock(baselineFiles, b.id);
        if (!baseEntry) continue;
        matchedOrigins.add(baseEntry.rel);
        if (baseEntry.block.hash !== b.hash) {
          edits.push({
            id: b.id,
            label: b.label || baseEntry.block.label || b.id,
            before: normalizeBlockText(baseEntry.block.text),
            after: normalizeBlockText(b.text),
          });
        }
      }
      const origins = [...matchedOrigins].sort();
      let detail;
      if (edits.length > 0) {
        const originNote = origins.length === 1 ? ` · from ${origins[0]}` : origins.length > 1 ? ` · matches ${origins.length} baseline pages` : "";
        detail = `${edits.length} edited line${edits.length === 1 ? "" : "s"} of ${lf.blocks.length} keyed block${lf.blocks.length === 1 ? "" : "s"}${originNote}`;
      } else if (lf.blocks.length) {
        const originNote = origins.length === 1 ? ` · copy of ${origins[0]}` : "";
        detail = `${lf.blocks.length} keyed block${lf.blocks.length === 1 ? "" : "s"}${originNote}`;
      } else {
        detail = lf.title;
      }
      seen.push({
        key: `new_page:${rel}`,
        kind: "new_page",
        label: shortDiffLabel("new_page"),
        relPath: rel,
        detail,
        before: edits.length === 1 ? edits[0].before : "",
        after: edits.length === 1 ? edits[0].after : (edits.length > 1 ? "" : (lf.title || rel)),
        ...(edits.length ? { edits } : {}),
      });
    }
  }

  // 2. Compare files present in both baseline and live
  for (const rel of [...liveRels].sort()) {
    if (!baseRels.has(rel)) continue;
    const bf = baselineFiles[rel];
    const lf = parsedFiles[rel];

    // Fast path: exact normalized file unchanged
    if (bf.fileHash === lf.fileHash) continue;

    let fileEmittedAnything = false;

    const liveBlockMap = new Map();
    for (const b of lf.blocks) {
      // Handle duplicate ID inside the same file safely too
      const existing = idOccurrences.get(b.id) ?? [];
      const baseB = bf.blocks?.[b.id] ?? getBaselineBlock(baselineFiles, b.id)?.block ?? null;
      const changed = baseB ? baseB.hash !== b.hash : true;
      existing.push({ rel, block: b, baseBlock: baseB, changed });
      idOccurrences.set(b.id, existing);
      liveBlockMap.set(b.id, b);
    }

    for (const [id, bb] of Object.entries(bf.blocks ?? {})) {
      if (!liveBlockMap.has(id)) {
        fileEmittedAnything = true;
        seen.push({
          key: `deleted_block:${rel}:${id}`,
          kind: "deleted_block",
          label: `${shortDiffLabel("deleted_block")} · ${bb.label || id}`,
          relPath: rel,
          id,
          before: bb.text,
          after: "",
        });
      }
    }

    // Tracked non-block items (notes, objectives, unkeyed lines, code lines, title edits)
    const baseTracked = bf.tracked ?? {};
    const liveTrackedMap = new Map();
    for (const t of lf.tracked ?? []) {
      liveTrackedMap.set(t.key, t);
      const bt = baseTracked[t.key];
      if (!bt) {
        if (t.text === "") continue; // blank "**My notes:**" line
        fileEmittedAnything = true;
        seen.push({
          key: `tracked_add:${rel}:${t.key}`,
          kind: t.kind,
          label: `${shortDiffLabel(t.kind)} · ${t.label}`,
          relPath: rel,
          line: t.line,
          before: "",
          after: t.text,
        });
      } else if (bt.hash !== t.hash) {
        fileEmittedAnything = true;
        seen.push({
          key: `tracked_mod:${rel}:${t.key}`,
          kind: t.kind,
          label: `${shortDiffLabel(t.kind)} · ${t.label}`,
          relPath: rel,
          line: t.line,
          before: bt.text,
          after: t.text,
        });
      }
    }
    for (const [key, bt] of Object.entries(baseTracked)) {
      if (!liveTrackedMap.has(key) && bt.text !== "") {
        fileEmittedAnything = true;
        seen.push({
          key: `tracked_del:${rel}:${key}`,
          kind: bt.kind === "note" ? "note" : "deleted_block",
          label: `${bt.kind === "note" ? "Note removed" : "Line removed"} · ${bt.label}`,
          relPath: rel,
          line: bt.line,
          before: bt.text,
          after: "",
        });
      }
    }

    // If any edit happened in blocks, that's covered below; otherwise if residual changed, never drop it silently!
    const anyBlockDiff = lf.blocks.some((b) => {
      const bb = bf.blocks?.[b.id];
      return !bb || bb.hash !== b.hash;
    });
    if (!fileEmittedAnything && !anyBlockDiff && bf.residualHash !== lf.residualHash) {
      seen.push({
        key: `prose_edit:${rel}`,
        kind: "prose_edit",
        label: `${shortDiffLabel("prose_edit")} · ${lf.title || rel}`,
        relPath: rel,
        detail: "Text outside tracked game lines changed.",
        before: "",
        after: "",
      });
    } else if (!fileEmittedAnything && anyBlockDiff && bf.residualHash !== lf.residualHash) {
      seen.push({
        key: `prose_edit:${rel}`,
        kind: "prose_edit",
        label: `${shortDiffLabel("prose_edit")} · ${lf.title || rel}`,
        relPath: rel,
        detail: "Extra text outside tracked game lines changed.",
        before: "",
        after: "",
      });
    }
  }

  // 3. Classify every changed game-backed ID (ready vs duplicate vs 3-way conflict vs new_block)
  for (const [id, occs] of [...idOccurrences.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const baseEntry = getBaselineBlock(baselineFiles, id);
    const changedOccs = occs.filter((o) => o.changed);
    if (!changedOccs.length) continue;

    if (!baseEntry) {
      for (const o of changedOccs) {
        seen.push({
          key: `new_block:${o.rel}:${id}`,
          kind: "new_block",
          label: `${shortDiffLabel("new_block")} · ${o.block.label || id}`,
          relPath: o.rel,
          id,
          before: "",
          after: o.block.text,
        });
      }
      continue;
    }

    const baseText = normalizeBlockText(baseEntry.block.text);
    const uniqueChangedTexts = new Map(); // normalizedText -> occ
    for (const o of changedOccs) {
      const norm = normalizeBlockText(o.block.text);
      if (!uniqueChangedTexts.has(norm)) uniqueChangedTexts.set(norm, o);
    }

    const row = rowsById.get(baseEntry.block.targetId);
    const liveRaw = row ? csvUnsafe(row.current_text) : null;
    const liveText = liveRaw != null ? stripStoryTodo(liveRaw) : null;

    const baseHash = hashBlockText(baseText);
    const liveHash = liveText != null ? hashBlockText(liveText) : null;

    // Duplicate ID edited differently on two pages (or twice in one file)
    if (uniqueChangedTexts.size > 1) {
      conflicts.push({
        id,
        targetId: baseEntry.block.targetId,
        kind: "duplicate",
        label: baseEntry.block.label || id,
        baseText,
        baseHash,
        liveText,
        liveHash,
        options: changedOccs.map((o) => ({
          source: `${o.rel}:${o.block.line}`,
          relPath: o.rel,
          line: o.block.line,
          canonical: o.block.canonical,
          text: o.block.text,
          hash: hashBlockText(o.block.text),
        })),
      });
      continue;
    }

    const winner = changedOccs[0];
    const vaultText = normalizeBlockText(winner.block.text);

    // No CSV row in game repo -> seen, not applied yet
    if (!row) {
      seen.push({
        key: `unmatched:${winner.rel}:${id}`,
        kind: "unkeyed_line",
        label: `No matching game row · ${winner.block.label || id}`,
        relPath: winner.rel,
        id,
        before: baseText,
        after: vaultText,
      });
      continue;
    }

    // Already matches the live game/review text -> no pending change!
    if (vaultText === liveText) continue;

    // Also check if game text changed since the baseline export (3-way conflict)
    if (liveText !== baseText) {
      conflicts.push({
        id,
        targetId: baseEntry.block.targetId,
        kind: "three_way",
        label: baseEntry.block.label || winner.block.label || id,
        relPath: winner.rel,
        line: winner.block.line,
        file: row.file,
        baseText,
        baseHash,
        liveText,
        liveHash,
        text: vaultText,
        textHash: hashBlockText(vaultText),
      });
      continue;
    }

    ready.push({
      id,
      targetId: baseEntry.block.targetId,
      kind: baseEntry.block.kind,
      label: baseEntry.block.label || winner.block.label || id,
      file: row.file,
      relPath: winner.rel,
      line: winner.block.line,
      canonical: winner.block.canonical,
      source: `${winner.rel}:${winner.block.line}`,
      baseText,
      liveText,
      text: vaultText,
      beforeHash: hashBlockText(liveText ?? baseText),
      afterHash: hashBlockText(vaultText),
    });
  }

  return { ready, conflicts, seen };
}

function undoStatusFor(state, currentBranch, currentHead) {
  const la = state?.lastApply;
  if (!la || !la.afterHead || !la.beforeHead || la.undoneAt) {
    return { canUndo: false, undoUnavailableReason: null };
  }
  if (currentBranch && la.branch && currentBranch !== la.branch) {
    return { canUndo: false, undoUnavailableReason: "Undo isn't available because the review branch changed." };
  }
  if (currentHead && la.afterHead !== currentHead) {
    return { canUndo: false, undoUnavailableReason: "Undo isn't available because someone else committed on the review branch after your Apply." };
  }
  return { canUndo: true, undoUnavailableReason: null };
}

/**
 * Read the vault (or fall back to cached copy if unreachable), diff against baseline + live game sheet,
 * and snapshot changed reads into `vault-history/`.
 */
export async function getVaultStatus(projectKey, { repoPath, home, rootDir, teams, settings, vaultConfig, allowedGitRoots, now = new Date(), execFileFn, readVaultFn = readVault } = {}) {
  const key = String(projectKey ?? "").trim().toLowerCase();
  const cfg = await resolveVaultConfig(key, { rootDir, teams, settings, vaultConfig });
  if (!cfg) {
    return { configured: false, project: key };
  }

  const sDir = stateDirFor(key, home);
  const cacheDir = path.join(sDir, CACHE_DIR);
  const historyDir = path.join(sDir, HISTORY_DIR);
  const state = readState(key, home);
  const warnings = [];
  let reachable = true;
  let cached = false;
  let error = null;
  let readRes = null;

  const skippedInfo = new Map();
  let truncatedReason = null;
  try {
    readRes = await readVaultFn(cfg, execFileFn ? { execFileFn } : undefined);
    const skippedList = Array.isArray(readRes.skipped) ? readRes.skipped : [];
    for (const s of skippedList) {
      const rawRel = s?.rel === "" ? "." : s?.rel;
      const safe = sanitizeSkippedRelPath(rawRel);
      if (!safe) continue;
      skippedInfo.set(safe, {
        reason: typeof s?.reason === "string" && s.reason ? s.reason : "unreadable",
        ...(Number.isFinite(s?.size) ? { size: s.size } : {}),
      });
    }
    if (readRes.truncated) {
      truncatedReason = (typeof readRes.truncatedReason === "string" && readRes.truncatedReason)
        ? readRes.truncatedReason
        : (skippedList.find((s) => s?.reason === "file-cap" || s?.reason === "total-size-cap")?.reason ?? "cap");
      warnings.push(`Vault read stopped early (${skipReasonText(truncatedReason)}) at ${readRes.fileCount} markdown files; unreached pages are marked could not be read and kept cached.`);
    }
    if (skippedInfo.size > 0) {
      const byReason = new Map();
      for (const info of skippedInfo.values()) {
        byReason.set(info.reason, (byReason.get(info.reason) ?? 0) + 1);
      }
      const allFiles = [...skippedInfo.keys()].every((p) => p.toLowerCase().endsWith(".md"));
      const noun = allFiles ? "file" : "item";
      const parts = [...byReason.entries()].map(([r, n]) => (skippedInfo.size === 1 ? skipReasonText(r) : `${n} ${skipReasonText(r)}`));
      warnings.push(`Could not read ${skippedInfo.size} ${noun}${skippedInfo.size === 1 ? "" : "s"} (${parts.join(", ")}); kept cached copies and did not treat as deleted.`);
    }
  } catch (e) {
    reachable = false;
    error = e?.message ? String(e.message) : "Vault unreachable.";
    const fallback = readCacheDir(cacheDir);
    if (fallback) {
      readRes = fallback;
      cached = true;
    } else {
      return {
        configured: true,
        project: key,
        format: cfg.format,
        host: cfg.host,
        reachable: false,
        cached: false,
        seeded: Boolean(state?.files),
        error,
        warnings,
        lastReadAt: state?.lastReadAt ?? null,
        lastReachableAt: state?.lastReachableAt ?? null,
        lastSnapshotAt: state?.lastSnapshotAt ?? null,
        ready: [],
        conflicts: [],
        seen: [],
        branch: state?.lastApply?.branch ?? null,
        inMainGame: false,
        lastApply: state?.lastApply ? { ...state.lastApply, canUndo: false } : null,
      };
    }
  }

  const parsed = parseVaultFiles(readRes.files, { formatId: cfg.format });
  const sheetInfo = await readLiveReviewSheet(repoPath, { allowedGitRoots, now });

  if (!state?.files) {
    return {
      configured: true,
      project: key,
      format: parsed.formatId,
      host: cfg.host,
      reachable,
      cached,
      seeded: false,
      error,
      warnings: [...warnings, "No baseline export imported yet."],
      lastReadAt: new Date(now).toISOString(),
      lastReachableAt: reachable ? new Date(now).toISOString() : (state?.lastReachableAt ?? null),
      lastSnapshotAt: null,
      fileCount: Object.keys(parsed.files).length,
      ready: [],
      conflicts: [],
      seen: [],
      branch: sheetInfo.branch,
      gameRef: sheetInfo.ref,
      compareKind: sheetInfo.compareKind,
      compareSummary: sheetInfo.compareSummary,
      behindMain: sheetInfo.behindMain,
      hasAppliedEdits: sheetInfo.hasAppliedEdits,
      staleMarks: sheetInfo.staleMarks,
      carryMarkCount: sheetInfo.carryMarkCount,
      sourceReviewBranch: sheetInfo.sourceReviewBranch,
      inMainGame: false,
      lastApply: null,
    };
  }

  const mainInfo = Array.isArray(state.pendingApplied) && state.pendingApplied.length > 0
    ? await resolveMainCommitSha(repoPath)
    : null;
  const landed = mainInfo
    ? await advanceLandedBaselines(state, repoPath, mainInfo.sha)
    : { state, changed: false, landedCount: 0 };
  const activeState = landed.state;

  const diff = computeVaultDiff({
    baselineFiles: activeState.files,
    parsedFiles: parsed.files,
    rowsById: sheetInfo.rowsById,
    skippedInfo,
    truncatedReason,
  });

  const nowIso = new Date(now).toISOString();
  const contentHash = hashJson(Object.fromEntries(Object.entries(parsed.files).map(([k, v]) => [k, v.fileHash])));
  const hasChanges = diff.ready.length > 0 || diff.conflicts.length > 0 || diff.seen.length > 0;
  const partialRead = skippedInfo.size > 0 || Boolean(truncatedReason);

  let nextState = { ...activeState, lastReadAt: nowIso };
  if (reachable) {
    nextState.lastReachableAt = nowIso;
    try {
      replaceCacheDir(cacheDir, readRes.files, skippedInfo, { preserveAllMissing: Boolean(truncatedReason) });
    } catch {
      warnings.push("Could not update local vault cache.");
    }
    if (hasChanges && contentHash !== state.lastSnapshotHash) {
      try {
        const snap = commitHistorySnapshot(
          historyDir,
          readRes.files,
          `vault read ${nowIso}: ${diff.ready.length} ready, ${diff.conflicts.length} conflict, ${diff.seen.length} seen`,
          { preserveSkipped: skippedInfo, preserveAllMissing: Boolean(truncatedReason) },
        );
        if (snap.committed && !partialRead) {
          nextState.lastSnapshotHash = contentHash;
          nextState.lastSnapshotAt = nowIso;
        }
      } catch {
        warnings.push("Could not save vault history snapshot.");
      }
    }
  }
  try { writeState(key, nextState, home); } catch { warnings.push("Could not update vault state."); }

  const lastApply = nextState.lastApply
    ? { ...nextState.lastApply, ...undoStatusFor(nextState, sheetInfo.branch, sheetInfo.sha) }
    : null;

  return {
    configured: true,
    project: key,
    format: parsed.formatId,
    host: cfg.host,
    reachable,
    cached,
    seeded: true,
    error,
    warnings,
    fileCount: Object.keys(parsed.files).length,
    lastReadAt: nextState.lastReadAt,
    lastReachableAt: nextState.lastReachableAt,
    lastSnapshotAt: nextState.lastSnapshotAt ?? null,
    ready: diff.ready,
    conflicts: diff.conflicts,
    seen: diff.seen,
    branch: sheetInfo.branch,
    gameRef: sheetInfo.ref,
    gameSha: sheetInfo.sha,
    compareKind: sheetInfo.compareKind,
    compareSummary: sheetInfo.compareSummary,
    behindMain: sheetInfo.behindMain,
    hasAppliedEdits: sheetInfo.hasAppliedEdits,
    staleMarks: sheetInfo.staleMarks,
    carryMarkCount: sheetInfo.carryMarkCount,
    sourceReviewBranch: sheetInfo.sourceReviewBranch,
    inMainGame: false,
    lastApply,
  };
}

/**
 * Apply selected vault text changes through marks.mjs (`set` -> `commit` -> `previewApply` -> `apply`).
 * Writes only to the linked review worktree on `storybook/review-*`, never pushes, never touches main checkout.
 */
export async function applyVaultChanges(projectKey, body = {}, { repoPath, home, rootDir, teams, settings, vaultConfig, allowedGitRoots, now = new Date(), execFileFn, readVaultFn = readVault, marksOpts = {} } = {}) {
  if (!repoPath) throw new MarkError("Project repository not found.", 404);
  const key = String(projectKey ?? "").trim().toLowerCase();
  const status = await getVaultStatus(key, { repoPath, home, rootDir, teams, settings, vaultConfig, allowedGitRoots, now, execFileFn, readVaultFn });
  if (!status.configured) throw new MarkError("Vault is not configured for this project.", 404);
  if (!status.seeded) throw new MarkError("No baseline export imported yet.", 409);
  if (!status.reachable) throw new MarkError(status.error || "Vault is unreachable right now.", 503);

  const selectedIds = Array.isArray(body?.ids) ? [...new Set(body.ids.map(String))] : [];
  const expected = body?.expected && typeof body.expected === "object" && !Array.isArray(body.expected) ? body.expected : {};
  const picks = body?.picks && typeof body.picks === "object" && !Array.isArray(body.picks) ? body.picks : {};

  const readyById = new Map(status.ready.map((item) => [item.id, item]));
  const conflictsById = new Map(status.conflicts.map((c) => [c.id, c]));
  const changedItems = [];
  const toApply = [];

  for (const id of selectedIds) {
    const item = readyById.get(id);
    if (!item) {
      changedItems.push({ id, label: id, reason: "no longer ready" });
      continue;
    }
    const exp = expected[id];
    const hasBefore = exp && typeof exp.beforeHash === "string" && exp.beforeHash.length > 0;
    const hasAfter = exp && typeof exp.afterHash === "string" && exp.afterHash.length > 0;
    if (!hasBefore || !hasAfter) {
      changedItems.push({ id: item.id, label: item.label, reason: "missing text hash" });
      continue;
    }
    if (exp.beforeHash !== item.beforeHash || exp.afterHash !== item.afterHash) {
      changedItems.push({ id: item.id, label: item.label, reason: "changed since you looked" });
      continue;
    }
    toApply.push({
      id: item.id,
      targetId: item.targetId,
      relPath: item.relPath,
      baseHash: hashBlockText(normalizeBlockText(item.baseText ?? "")),
      text: item.text,
      label: item.label,
    });
  }

  for (const [pickId, pick] of Object.entries(picks)) {
    if (!pick || typeof pick !== "object") {
      changedItems.push({ id: pickId, label: pickId, reason: "invalid pick" });
      continue;
    }
    const c = conflictsById.get(pickId);
    if (!c) {
      if (pick.action === "skip" || pick.action === "keep-game") continue;
      changedItems.push({ id: pickId, label: pickId, reason: "no longer a conflict" });
      continue;
    }
    if (c.kind === "duplicate") {
      if (pick.action === "skip") continue;
      const opt = typeof pick.source === "string" ? c.options.find((o) => o.source === pick.source) : null;
      if (!opt) {
        changedItems.push({ id: c.id, label: c.label, reason: "option changed or removed" });
        continue;
      }
      const hasOptHash = typeof pick.hash === "string" && pick.hash.length > 0;
      const hasBaseHash = typeof pick.baseHash === "string" && pick.baseHash.length > 0;
      if (!hasOptHash || !hasBaseHash) {
        changedItems.push({ id: c.id, label: c.label, reason: "missing option hash" });
        continue;
      }
      const liveMatches = pick.liveHash === undefined || pick.liveHash === c.liveHash;
      if (pick.hash !== opt.hash || pick.baseHash !== c.baseHash || !liveMatches) {
        changedItems.push({ id: c.id, label: c.label, reason: "changed since you looked" });
        continue;
      }
      toApply.push({
        id: c.id,
        targetId: c.targetId,
        relPath: opt.relPath,
        baseHash: c.baseHash,
        text: normalizeBlockText(opt.text),
        label: c.label,
      });
    } else if (c.kind === "three_way") {
      if (pick.action === "keep-mine") {
        const hasBaseHash = typeof pick.baseHash === "string" && pick.baseHash.length > 0;
        const hasLiveHash = typeof pick.liveHash === "string" && pick.liveHash.length > 0;
        const hasTextHash = typeof pick.textHash === "string" && pick.textHash.length > 0;
        if (!hasBaseHash || !hasLiveHash || !hasTextHash) {
          changedItems.push({ id: c.id, label: c.label, reason: "missing text hash" });
          continue;
        }
        if (pick.baseHash !== c.baseHash || pick.liveHash !== c.liveHash || pick.textHash !== c.textHash) {
          changedItems.push({ id: c.id, label: c.label, reason: "changed since you looked" });
          continue;
        }
        toApply.push({
          id: c.id,
          targetId: c.targetId,
          relPath: c.relPath,
          baseHash: c.baseHash,
          text: normalizeBlockText(c.text),
          label: c.label,
        });
      }
      // keep-game / skip -> intentionally do not apply
    }
  }

  if (changedItems.length > 0) {
    const names = changedItems.map((x) => x.label).join(", ");
    const onlyMissing = changedItems.every((x) => x.reason.startsWith("missing "));
    const msg = onlyMissing
      ? `Could not verify what you saw for: ${names}. Refresh and try again; nothing was applied.`
      : `The page changed while you were looking (${names}). Nothing was applied.`;
    throw new VaultMismatchError(msg, changedItems);
  }

  if (!toApply.length) {
    throw new MarkError("Nothing selected to apply.", 400);
  }

  // Preflight every selected row BEFORE creating a review worktree or writing text_review.csv,
  // so deterministic refusals leave the review branch untouched and say plainly what stopped Apply.
  const sheetInfo = await readLiveReviewSheet(repoPath, { allowedGitRoots, now });
  const toolAtSha = !sheetInfo.fromWorktree && sheetInfo.sha
    ? (await runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${sheetInfo.sha}:tools/review_pack.py`])).ok
    : false;
  const hasTool = sheetInfo.fromWorktree && sheetInfo.worktreePath
    ? hasReviewTool(sheetInfo.worktreePath)
    : (toolAtSha || hasReviewTool(repoPath));
  if (!hasTool) {
    throw new MarkError("This project does not have tools/review_pack.py. Nothing was recorded.", 409);
  }

  const jsonCache = new Map();
  const marksToWrite = [];
  const appliedMeta = [];
  for (const item of toApply) {
    if (item.text.length > MAX_TEXT) {
      throw new MarkError(`"${item.label}" is too long to apply (${item.text.length} characters; max ${MAX_TEXT}). Nothing was recorded.`, 400);
    }
    const row = sheetInfo.rowsById.get(item.targetId);
    if (!row) throw new MarkError(`Could not find game row for "${item.label}". Nothing was recorded.`, 409);
    if (row.source !== "data") {
      throw new MarkError(`Could not apply "${item.label}" because it lives in a code file, not JSON data. Nothing was recorded.`, 409);
    }
    let segs;
    try {
      segs = JSON.parse(row.data_path);
      if (!Array.isArray(segs)) throw new Error("not array");
    } catch {
      throw new MarkError(`Could not apply "${item.label}" because its data path is invalid. Nothing was recorded.`, 409);
    }
    let parsedJson = jsonCache.get(row.file);
    if (!parsedJson) {
      if (sheetInfo.fromWorktree && sheetInfo.worktreePath) {
        let safe;
        try {
          safe = assertSafeWorktreeFile(sheetInfo.worktreePath, row.file);
        } catch (err) {
          if (err instanceof MarkError) parsedJson = { ok: false, reason: "target file is a symlink or escapes the review worktree" };
          else throw err;
        }
        if (!parsedJson) {
          if (!safe?.st) parsedJson = { ok: false, reason: "target file not found in the review worktree" };
          else {
            try {
              parsedJson = { ok: true, value: JSON.parse(readRegularFd(safe.full, row.file).buf.toString("utf8")) };
            } catch (err) {
              if (err instanceof MarkError) parsedJson = { ok: false, reason: "target file is a symlink or escapes the review worktree" };
              else parsedJson = { ok: false, reason: "target file is not valid JSON" };
            }
          }
        }
      } else if (sheetInfo.sha) {
        const rawJson = await gitReadFile(repoPath, sheetInfo.sha, row.file);
        if (rawJson == null) parsedJson = { ok: false, reason: "target file not found in the game repo" };
        else {
          try {
            parsedJson = { ok: true, value: JSON.parse(rawJson) };
          } catch {
            parsedJson = { ok: false, reason: "target file is not valid JSON" };
          }
        }
      } else {
        parsedJson = { ok: false, reason: "game revision could not be read" };
      }
      jsonCache.set(row.file, parsedJson);
    }
    if (!parsedJson.ok) {
      throw new MarkError(`Could not apply "${item.label}" (${parsedJson.reason}). Nothing was recorded.`, 409);
    }
    const found = getAtPath(parsedJson.value, segs);
    if (!found.ok) {
      throw new MarkError(`Could not apply "${item.label}" because its path was not found in ${row.file}. Nothing was recorded.`, 409);
    }
    const sheetText = csvUnsafe(row.current_text);
    if (found.value !== sheetText) {
      throw new MarkError(`Could not apply "${item.label}" because ${row.file} changed since the review sheet was exported. Nothing was recorded.`, 409);
    }
    marksToWrite.push({
      target: {
        file: row.file,
        data_path: row.data_path,
        where_seen: row.where_seen ?? "",
        line: row.line ?? "",
        seen: sheetText,
      },
      action: "edit",
      text: item.text,
    });
    appliedMeta.push({
      id: item.id,
      targetId: item.targetId,
      relPath: item.relPath ?? null,
      file: row.file,
      dataPath: segs,
      text: item.text,
      hash: hashBlockText(item.text),
      baseHash: item.baseHash ?? hashBlockText(stripStoryTodo(sheetText)),
    });
  }

  const mainAtApply = await resolveMainCommitSha(repoPath);
  const api = marksFor(repoPath, { allowedGitRoots, now: () => now, autoCommitMs: 0, ...marksOpts });
  const applied = await api.applyAtomic(marksToWrite);
  const beforeHead = applied.beforeHead;

  const postSes = await ensureSession(repoPath, { now, create: false, allowedGitRoots });
  const afterHead = applied.committed ?? (postSes.path ? await git(postSes.path, ["rev-parse", "HEAD"]) : null);
  const state = readState(key, home);
  const at = new Date(now).toISOString();
  const lastApply = {
    branch: applied.branch,
    beforeHead: (typeof beforeHead === "string" && /^[0-9a-f]{7,40}$/i.test(beforeHead))
      ? beforeHead
      : (afterHead && postSes.path ? await git(postSes.path, ["rev-parse", `${afterHead}~1`]).catch(() => null) : null),
    afterHead,
    committed: applied.committed,
    appliedCount: applied.appliedCount,
    files: applied.files,
    allCommittedFiles: applied.allCommittedFiles ?? applied.files,
    appliedIds: toApply.map((t) => t.id),
    at,
    undoneAt: null,
  };
  if (state) {
    const prevPending = Array.isArray(state.pendingApplied) ? state.pendingApplied : [];
    const newEntries = appliedMeta.map((meta) => ({
      ...meta,
      branch: applied.branch,
      commit: afterHead,
      appliedMainSha: mainAtApply?.sha ?? null,
      appliedAt: at,
    }));
    const pendingApplied = [...prevPending, ...newEntries].slice(-MAX_PENDING_APPLIED);
    writeState(key, { ...state, lastApply, pendingApplied }, home);
  }
  return {
    ok: true,
    ...lastApply,
    canUndo: Boolean(lastApply.beforeHead && lastApply.afterHead),
    inMainGame: false,
    message: `Saved ${applied.appliedCount} change${applied.appliedCount === 1 ? "" : "s"} for review on ${applied.branch}. Not in the main game yet.`,
  };
}

/**
 * Safely undo the last vault apply on the review branch by restoring every file changed between
 * `beforeHead` and `afterHead` in one new `storybook vault undo` commit. Never force-resets.
 */
export async function undoVaultApply(projectKey, { repoPath, home, allowedGitRoots, now = new Date() } = {}) {
  if (!repoPath) throw new MarkError("Project repository not found.", 404);
  const key = String(projectKey ?? "").trim().toLowerCase();
  const state = readState(key, home);
  const la = state?.lastApply;
  if (!la || !la.beforeHead || !la.afterHead || la.undoneAt) {
    throw new MarkError("There is no vault apply to undo.", 409);
  }

  return locked(repoPath, async () => {
    const repoInfo = assertSafeRepo(repoPath, { allowedGitRoots });
    const ses = await ensureSession(repoPath, { now, create: false, allowedGitRoots });
    if (!ses.path || ses.branch !== la.branch) {
      throw new MarkError("Something else changed since, so this can't be undone here.", 409);
    }
    const wt = ses.path;
    const wtInfo = assertSafeRepo(wt, { expectedCommonDir: repoInfo.commonDirReal });
    await assertSupportedRefFormat(wt);
    assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, la.branch);

    const head = await git(wt, ["rev-parse", "HEAD"]);
    if (head !== la.afterHead) {
      throw new MarkError("Something else changed since, so this can't be undone here.", 409);
    }
    if ((await pendingRows(wt)) > 0) {
      throw new MarkError("Save your pending marks first before undoing this change.", 409);
    }
    const preStatus = await statusEntries(wt);
    if (preStatus.length > 0) {
      throw new MarkError("The review branch has unsaved edits, so this can't be undone here.", 409);
    }

    const diffRes = await runGit(wt, ["diff", "--name-only", "-z", la.beforeHead, la.afterHead]);
    if (!diffRes.ok) {
      throw new MarkError("Could not compute files to undo.", 500);
    }
    const touched = diffRes.out.split("\0").filter(Boolean).sort();
    if (!touched.length) {
      throw new MarkError("Nothing changed to undo.", 409);
    }

    const { preUntracked, preDeleted, preDirty, savedBuffers, savedModes } = snapshotWorktreeFiles(wt, preStatus, { extraFiles: touched });
    let txGitDir = null;
    try {
      txGitDir = wtInfo.gitDirReal;
      const tx = await buildStagedTx(wt, { kind: "undo", headBefore: head, files: touched, preUntracked, preDeleted, preDirty, savedBuffers, savedModes });
      writeStagedTx(txGitDir, tx);
      for (const f of touched) {
        const existsInBefore = (await runGit(wt, ["cat-file", "-e", `${la.beforeHead}:${f}`])).ok;
        if (existsInBefore) {
          await git(wt, ["checkout", la.beforeHead, "--", f], { literalPathspecs: true });
        } else {
          const full = resolveInsideWorktree(wt, f);
          if (full) fs.rmSync(full, { force: true });
          await runGit(wt, ["rm", "--cached", "--ignore-unmatch", "--", f], { literalPathspecs: true });
        }
      }
      const subject = `storybook vault undo ${la.branch.replace(/^storybook\/review-/, "")}: ${la.appliedCount} edit${la.appliedCount === 1 ? "" : "s"}`;
      await git(wt, ["commit", "--only", "-q", "-m", subject, "--", ...touched], { literalPathspecs: true });
      const committed = await git(wt, ["rev-parse", "HEAD"]);
      clearStagedTx(txGitDir);
      txGitDir = null;
      const undoneAt = new Date(now).toISOString();
      const prevPending = Array.isArray(state.pendingApplied) ? state.pendingApplied : [];
      const pendingApplied = prevPending.filter((entry) => entry?.commit !== la.afterHead);
      writeState(key, {
        ...state,
        lastApply: { ...la, undoneAt, undoCommit: committed },
        ...(prevPending.length ? { pendingApplied } : {}),
      }, home);
      return {
        ok: true,
        branch: la.branch,
        committed,
        reverted: la.afterHead,
        files: touched,
        undoneCount: la.appliedCount,
        message: `Undid ${la.appliedCount} change${la.appliedCount === 1 ? "" : "s"} on ${la.branch}.`,
      };
    } catch (err) {
      await rollbackWorktree(wt, head, preUntracked, savedBuffers, { preDeleted, savedModes });
      if (txGitDir) clearStagedTx(txGitDir);
      throw err;
    }
  });
}
