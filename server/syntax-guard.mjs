// idea-2854 syntax gate: a JS/MJS/CJS file that does not parse can't reach master/main.
//
// TS2 63a39fff passed Review and reached the Hub stack with cli/vs.mjs failing `node --check` (literal backticks inside
// a template-literal help line), so `vs` itself would not load. This module runs `node --check` on every .mjs/.js/.cjs
// file a guarded push (or a merge into master/main) changes, reading the content git will actually publish (the pushed
// commit's blob, or the staged merge result), never the working tree. Deleted files are skipped; renames are checked under
// their new path; a symlink is checked as the file it points to in the same snapshot (a target outside it, a submodule, or a
// changed path the listing lacks is refused). It runs from .githooks/pre-push (server/push-guard.mjs checkPush),
// .githooks/pre-merge-commit / pre-commit-during-merge, and .githooks/post-merge (a fast-forward of master/main, which no
// pre-merge hook sees, is checked and undone on failure), so `vs push-guard check` reports it too.
//
// No override of its own: a parse error has no "reviewed anyway" case. Bypass: git's own --no-verify for push/commit; a
// master/main merge or fast-forward is also checked by post-merge (which --no-verify does not skip), so there only
// `git -c core.hooksPath=/dev/null merge` bypasses (review3). Any git failure fails closed.
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";

export const JS_FILE = /\.(?:mjs|cjs|js)$/i;
const CONCURRENCY = 8;
const CHECK_TIMEOUT_MS = 20_000;
const MAX_LINK_HOPS = 8;
// Whole-tree listings (`ls-tree -r`, `ls-files -s`) of a ~10k-file repo are ~1 MiB, Node's default execFileSync cap; every git
// runner that feeds this module must raise it (push-guard's defaultGit uses this constant too).
export const GIT_MAX_BUFFER = 256 * 1024 * 1024;

function defaultGit(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: GIT_MAX_BUFFER });
}

/** The worktree root, so every listing is full-tree and root-relative even when run from a subdirectory. */
function topLevel(cwd, git) {
  const top = String(git(["rev-parse", "--show-toplevel"], cwd) ?? "").trim();
  if (!top) throw new Error("git rev-parse --show-toplevel: empty");
  return top;
}

const splitZ = (out) => String(out ?? "").split("\0").filter(Boolean);

/**
 * Paths (new names) of .mjs/.js/.cjs files a push of `localSha` adds or changes, given push-guard's pushBase `exclude`.
 * One remote tip: the net diff from its merge base with localSha (`<tip>...<local>`). New branch (`--remotes=<r>`): the
 * union over every commit in the range, merges diffed against their first parent.
 */
export function pushedJsPaths({ localSha, exclude = [], cwd = process.cwd(), git = defaultGit }) {
  const opts = ["--name-only", "-z", "--no-renames", "--no-relative", "--diff-filter=d"];
  const shas = exclude.filter((e) => !e.startsWith("-"));
  const out = shas.length === 1 && shas.length === exclude.length
    ? git(["diff", ...opts, `${shas[0]}...${localSha}`, "--"], cwd)
    : git(["log", "--format=", ...opts, "--diff-merges=first-parent", localSha, "--not", ...exclude, "--"], cwd);
  return [...new Set(splitZ(out).filter((p) => JS_FILE.test(p)))];
}

/** Paths of .mjs/.js/.cjs files the staged merge result adds or changes against HEAD (pre-merge-commit / pre-commit). */
export function stagedJsPaths({ cwd = process.cwd(), git = defaultGit } = {}) {
  return [...new Set(splitZ(git(["diff", "--cached", "--name-only", "-z", "--no-renames", "--no-relative", "--diff-filter=d", "HEAD", "--"], cwd)).filter((p) => JS_FILE.test(p)))];
}

const isRegular = (e) => /^100(?:644|755)$/.test(e?.mode ?? "");
const isLink = (e) => e?.mode === "120000";

/**
 * `git ls-tree -r -z <commit>` / `git ls-files -s -z` -> Map(path -> { mode, sha }), every mode (regular 100644/100755,
 * symlink 120000, submodule 160000); stage 0 only for the index (a conflicted path has no stage 0 and so is absent).
 */
export function parseEntries(out, { staged = false } = {}) {
  const map = new Map();
  for (const rec of splitZ(out)) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const f = rec.slice(0, tab).split(" ");
    const p = rec.slice(tab + 1);
    const [mode, sha] = staged ? [f[0], f[1]] : [f[0], f[2]];
    if (staged && f[2] !== "0") continue;
    map.set(p, { mode, sha });
  }
  return map;
}

/** `git cat-file --batch` for the given blob shas -> Map(sha -> Buffer). */
function readBlobs(shas, { cwd, git }) {
  const want = [...new Set(shas)];
  const blobs = new Map();
  if (!want.length) return blobs;
  const buf = execFileSync("git", ["cat-file", "--batch"], { cwd, input: `${want.join("\n")}\n`, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 512 * 1024 * 1024 });
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(0x0a, at);
    if (nl < 0) break;
    const [sha, type, size] = buf.subarray(at, nl).toString("utf8").split(" ");
    if (type === "missing" || !size) throw new Error(`git cat-file: blob ${sha} missing`);
    const n = Number(size);
    blobs.set(sha, buf.subarray(nl + 1, nl + 1 + n));
    at = nl + 1 + n + 1;
  }
  return blobs;
}

/** The nearest package.json to `file` among `entries` (the same snapshot), or null. */
function nearestPackage(file, entries) {
  let dir = path.posix.dirname(file);
  for (;;) {
    const pkg = dir === "." ? "package.json" : `${dir}/package.json`;
    if (isRegular(entries.get(pkg))) return pkg;
    if (dir === "." || dir === "/" || !dir) return null;
    dir = path.posix.dirname(dir);
  }
}

/** Node's own parse of one source, fed on stdin: { ok, text } (text = node's stderr on failure). */
export function nodeCheck(source, inputType, { nodeBin = process.execPath } = {}) {
  return new Promise((resolve) => {
    const child = spawn(nodeBin, ["--check", `--input-type=${inputType}`], { stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, NODE_OPTIONS: "" } });
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), CHECK_TIMEOUT_MS);
    child.stderr.on("data", (c) => { err += c; });
    child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, text: `cannot run node --check: ${e.message}` }); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve(code === 0 ? { ok: true, text: "" } : { ok: false, text: err || `node --check exited ${signal ?? code}` });
    });
    child.stdin.on("error", () => {}); // a child that exits early (EPIPE) still reports through close
    child.stdin.end(source);
  });
}

/** node --check stderr -> { line, message } ("[stdin]:12" + the SyntaxError line). */
export function parseCheckError(text) {
  const s = String(text ?? "");
  const line = Number(/\[stdin\]:(\d+)/.exec(s)?.[1] ?? 0) || null;
  const message = s.split(/\r?\n/).find((l) => /^\w*Error\b/.test(l.trim()))?.trim() ?? s.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "parse failed";
  return { line, message };
}

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

/**
 * Each changed path -> the regular file node would actually load: itself, or (symlink) its target in the same snapshot,
 * followed up to MAX_LINK_HOPS. Returns { targets: Map(path -> target path), failures } where anything that can't be
 * resolved to a regular file in the snapshot (missing from the listing, submodule, symlink loop or target outside it) is
 * a failure: fail closed, never a silent skip.
 */
function resolveTargets(paths, entries, { cwd, git }) {
  const targets = new Map();
  const failures = [];
  const linkText = new Map();
  let pending = paths.map((p) => ({ path: p, at: p, hops: 0 }));
  while (pending.length) {
    const links = pending.filter((x) => isLink(entries.get(x.at)) && !linkText.has(entries.get(x.at).sha));
    if (links.length) for (const [sha, buf] of readBlobs(links.map((x) => entries.get(x.at).sha), { cwd, git })) linkText.set(sha, buf.toString("utf8"));
    const next = [];
    for (const x of pending) {
      const e = entries.get(x.at);
      if (isRegular(e)) { targets.set(x.path, x.at); continue; }
      const fail = (why) => failures.push({ path: x.path, line: null, message: `${why} (fail closed)` });
      if (!e) { fail(x.at === x.path ? "changed but missing from the snapshot listing" : `symlink target ${x.at} is not in the snapshot`); continue; }
      if (!isLink(e)) { fail(`not a regular file (mode ${e.mode})`); continue; }
      if (x.hops >= MAX_LINK_HOPS) { fail(`symlink chain longer than ${MAX_LINK_HOPS}`); continue; }
      const raw = linkText.get(e.sha);
      const to = path.posix.normalize(path.posix.join(path.posix.dirname(x.at), raw));
      if (path.posix.isAbsolute(raw) || to === ".." || to.startsWith("../")) { fail(`symlink points outside the repo (${raw})`); continue; }
      next.push({ path: x.path, at: to, hops: x.hops + 1 });
    }
    pending = next;
  }
  return { targets, failures };
}

/**
 * `node --check` each of `paths` as stored in `entries` (Map from parseEntries). .mjs = module, .cjs = commonjs, .js = the
 * nearest package.json "type" in the same snapshot; with no "type" it must parse as CommonJS (the portable reading: Node
 * before 22.7 and every `require()` loader read it that way; add "type": "module" or rename to .mjs). A symlink is checked as
 * its target (Node loads the realpath, so the target's extension decides). Returns { checked, failures: [{ path, line, message }] }.
 */
export async function checkEntries({ paths, entries, cwd = process.cwd(), git = defaultGit, check = nodeCheck }) {
  if (!paths.length) return { checked: 0, failures: [] };
  const { targets, failures } = resolveTargets(paths, entries, { cwd, git });
  const files = paths.filter((p) => targets.has(p));
  const pkgOf = new Map(files.map((f) => targets.get(f)).filter((t) => /\.js$/i.test(t)).map((t) => [t, nearestPackage(t, entries)]));
  const pkgPaths = new Set([...pkgOf.values()].filter(Boolean));
  const blobs = readBlobs([...files.map((f) => targets.get(f)), ...pkgPaths].map((p) => entries.get(p).sha), { cwd, git });
  const types = new Map();
  const pkgType = (pkg) => {
    if (!types.has(pkg)) {
      let t = "";
      try {
        const v = JSON.parse(blobs.get(entries.get(pkg).sha).toString("utf8"))?.type;
        t = v === "module" || v === "commonjs" ? v : "";
      } catch { /* unparsable package.json: no type */ }
      types.set(pkg, t);
    }
    return types.get(pkg);
  };
  const results = await pool(files, CONCURRENCY, async (f) => {
    const t = targets.get(f);
    const src = blobs.get(entries.get(t).sha);
    const ext = path.posix.extname(t).toLowerCase();
    const pkg = pkgOf.get(t);
    const kind = ext === ".mjs" ? "module" : ext === ".cjs" ? "commonjs" : pkg ? pkgType(pkg) : "";
    const r = await check(src, kind || "commonjs");
    if (r.ok) return null;
    const err = parseCheckError(r.text);
    const via = t === f ? "" : ` (symlink to ${t})`;
    const hint = kind ? "" : ' (no package.json "type": checked as CommonJS; add "type": "module" or rename to .mjs)';
    return { path: f, line: err.line, message: `${err.message}${via}${hint}` };
  });
  return { checked: files.length, failures: [...failures, ...results.filter(Boolean)] };
}

/** The syntax gate for one guarded push update: changed JS files in the pushed commit. */
export async function checkPushedSyntax({ localSha, exclude, sharedRef = "", cwd = process.cwd(), git = defaultGit, check = nodeCheck }) {
  const top = topLevel(cwd, git);
  let paths = pushedJsPaths({ localSha, exclude, cwd: top, git });
  if (!paths.length) return { ok: true, checked: 0, failures: [] };
  const entries = parseEntries(git(["ls-tree", "-r", "-z", "--full-tree", localSha], top));
  if (sharedRef) paths = skipShared(paths, entries, sharedRef, { cwd: top, git });
  const res = await checkEntries({ paths, entries, cwd: top, git, check });
  return { ok: !res.failures.length, ...res };
}

/** Drops paths whose blob (and mode) `sharedRef` (e.g. refs/remotes/origin/master) already has: not this update's to fix. */
function skipShared(paths, entries, sharedRef, { cwd, git }) {
  let shared = new Map();
  try {
    shared = parseEntries(git(["ls-tree", "-r", "-z", "--full-tree", sharedRef], cwd));
  } catch { /* no tracking ref: check every change */ }
  return paths.filter((p) => !(entries.has(p) && shared.get(p)?.sha === entries.get(p).sha && shared.get(p)?.mode === entries.get(p).mode));
}

/** The syntax gate for a merge in progress (staged result). Blobs already on origin/<branch> at that path are skipped. */
export async function checkStagedSyntax({ branch = "master", remote = "origin", cwd = process.cwd(), git = defaultGit, check = nodeCheck } = {}) {
  const top = topLevel(cwd, git);
  let paths = stagedJsPaths({ cwd: top, git });
  if (!paths.length) return { ok: true, checked: 0, failures: [] };
  const entries = parseEntries(git(["ls-files", "-s", "-z", "--full-name"], top), { staged: true });
  paths = skipShared(paths, entries, `refs/remotes/${remote}/${branch}`, { cwd: top, git });
  const res = await checkEntries({ paths, entries, cwd: top, git, check });
  return { ok: !res.failures.length, ...res };
}

/** The refusal text naming each file:line. Empty when ok. */
export function formatSyntaxRefusal(res, { action = "push", ref = "refs/heads/master", retry = `Fix the file(s), commit, and ${action} again` } = {}) {
  if (!res || res.ok) return "";
  const what = res.failures.length ? `${res.failures.length} JS file(s) fail \`node --check\`:` : "could not check the changed JS files:";
  const lines = [`vs syntax gate (idea-2854): refusing to ${action} ${ref}: ${what}`];
  for (const f of res.failures) lines.push(`  ${f.path}${f.line ? `:${f.line}` : ""}  ${f.message}`);
  if (res.error) lines.push(`  ${res.error}`);
  lines.push(`${retry} (check one with: node --check <file>).`);
  return `${lines.join("\n")}\n`;
}

/** Wraps a gate call so any git/spawn error fails closed with a readable message. */
export async function failClosed(fn, label) {
  try {
    return await fn();
  } catch (err) {
    return { ok: false, checked: 0, failures: [], error: `${label}: ${String(err?.message ?? err).split("\n")[0]} (fail closed)` };
  }
}
