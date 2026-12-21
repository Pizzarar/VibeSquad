/**
 * Try composition record + forked state (docs/PLAN_TRY_FIRST_1221.md, block A1). Behind VS_TRY_COMPOSE (try-compose-flag.mjs).
 * Thanks to the existing branch-preview serve path (server/branch-preview.mjs startPreview) for the build/serve half.
 *
 * CONTRACT for A2 (eject), A3 (adopt rehearsal), A4 (API/CLI). Import from this file; do not re-derive.
 *
 * Record (JSON at <home>/try-compose/<project>/<n>.json, home = VIBESQUAD_HOME or ~/.vibesquad):
 *   {
 *     v: 1,
 *     project: string,
 *     n: number,                       // composition number, 1.. per project, monotonic
 *     branch: "try/<project>/<n>",     // forked composition branch (a real git ref in repoRoot)
 *     repoRoot: string,
 *     baseSha: string,                 // master sha the fork started from (never moves)
 *     baseRef: string,                 // "master" unless overridden
 *     tipSha: string,                  // branch tip = baseSha + every status:"included" take merged in order
 *     takes: Take[],                   // ORDERED; order = merge order
 *     journal: JournalEntry[],         // append-only; simulated decisions live only here, never in master
 *     preview: { ref, url, port, pinnedSha, versionId } | null,   // set by startComposition
 *     createdAt: ISO, updatedAt: ISO
 *   }
 *   Take = { id: string, ref: string|null, sha: string,          // sha = the take's commit as composed (pinned)
 *            status: "included"|"conflict"|"excluded"|"rejected", // A2 sets excluded/rejected via setTakeStatus
 *            mergedSha: string|null, files: string[] }            // files = paths the take changed vs the composition before it
 *   JournalEntry = { at: ISO, kind: "fork"|"take"|"conflict"|"status"|"preview"|"decision", takeId?: string, note?: string, data?: object }
 *
 * Functions (all throw TryComposeError {code}; every one except readers requires the flag unless opts.force):
 *   composeTakes({project, repoRoot, takes:[{id,ref?,sha?}], baseRef?, home?}) -> Record     // new try/<project>/<n>
 *   addTake(record|{project,n,...}, take, opts) -> Record    // "arrives alongside": forks composition n+1 = n's takes + new one; n untouched
 *   setTakeStatus({project,n,takeId,status,note,home}) -> Record   // rebuilds tipSha from the included takes (A2 uses this)
 *   journalDecision({project,n,note,data,home}) -> Record   // simulated decision (A3 assent etc.)
 *   startComposition({project,n,repoRoot,home,...startPreviewOpts}) -> Record  // startPreview(ref=branch); own port
 *   readComposition(project,n,{home}) / listCompositions(project,{home}) -> Record | null / Record[]   (readers; no flag needed)
 */
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkRef, startPreview } from "./branch-preview.mjs";
import { scratchNameOf } from "./managed-scratch.mjs";
import { vibesquadHome } from "./teams-file.mjs";
import { tryComposeEnabled } from "./try-compose-flag.mjs";

export class TryComposeError extends Error {
  constructor(code, message) { super(message); this.name = "TryComposeError"; this.code = code; }
}

const STATUSES = new Set(["included", "conflict", "excluded", "rejected"]);
const SHA = /^[0-9a-f]{7,64}$/i;
const git = (cwd, args, { trim = true, ...o } = {}) => { const out = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...o }); return trim ? out.trim() : out; };
const now = () => new Date().toISOString();
const proj = (p) => scratchNameOf(p, "project");
const dir = (project, home) => join(home ?? vibesquadHome(), "try-compose", proj(project));
const file = (project, n, home) => join(dir(project, home), `${Number(n)}.json`);

function gate(opts) {
  if (!opts?.force && !tryComposeEnabled(opts?.env)) throw new TryComposeError("FLAG_OFF", "VS_TRY_COMPOSE is off");
}

export function readComposition(project, n, { home } = {}) {
  try { return JSON.parse(readFileSync(file(project, n, home), "utf8")); } catch { return null; }
}

export function listCompositions(project, { home } = {}) {
  let names = [];
  try { names = readdirSync(dir(project, home)); } catch { return []; }
  return names.filter((f) => /^\d+\.json$/.test(f)).map((f) => readComposition(project, parseInt(f, 10), { home })).filter(Boolean).sort((a, b) => a.n - b.n);
}

function save(rec, home) {
  rec.updatedAt = now();
  const f = file(rec.project, rec.n, home);
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(rec, null, 2));
  renameSync(tmp, f);
  return rec;
}

/** Per-composition lock (O_EXCL lockfile) held across a whole read-modify-write of record + ref. Cross-process safe; stale locks (>30s) are broken. */
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function withLock(project, n, home, fn, { waitMs = 15000, staleMs = 30000 } = {}) {
  mkdirSync(dir(project, home), { recursive: true });
  const lock = join(dir(project, home), `${Number(n)}.lock`);
  const t0 = Date.now();
  for (;;) {
    try { closeSync(openSync(lock, "wx")); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > staleMs) { unlinkSync(lock); continue; } } catch {}
      if (Date.now() - t0 > waitMs) throw new TryComposeError("LOCKED", `composition ${project}/${n} is locked by another writer`);
      sleepSync(15);
    }
  }
  try { return fn(); } finally { try { unlinkSync(lock); } catch {} }
}

function resolveTake(repoRoot, t) {
  if (!t || typeof t.id !== "string" || !t.id) throw new TryComposeError("BAD_TAKE", "take needs an id");
  let sha = t.sha;
  if (!sha) {
    if (!t.ref) throw new TryComposeError("BAD_TAKE", `take ${t.id} needs ref or sha`);
    sha = git(repoRoot, ["rev-parse", "--verify", `${checkRef(t.ref)}^{commit}`]);
  } else {
    if (!SHA.test(sha)) throw new TryComposeError("BAD_TAKE", `take ${t.id}: bad sha`);
    sha = git(repoRoot, ["rev-parse", "--verify", `${sha}^{commit}`]);
  }
  return { id: t.id, ref: t.ref ?? null, sha };
}

/** Merge `sha` onto `tip` with plumbing only (no worktree, master untouched). Returns {ok, commit, files}. */
function mergeOnto(repoRoot, tip, take) {
  let tree;
  try {
    tree = git(repoRoot, ["merge-tree", "--write-tree", "--no-messages", tip, take.sha]).split("\n")[0];
  } catch (e) {
    if (e.status === 1) return { ok: false };
    throw e;
  }
  // -z: NUL-delimited, so paths with spaces/quotes/non-ASCII are never C-quoted.
  const files = git(repoRoot, ["diff-tree", "-r", "-z", "--name-only", "--no-commit-id", tip, tree], { trim: false }).split("\0").filter(Boolean);
  const commit = git(repoRoot, ["-c", "user.name=vs-try", "-c", "user.email=try@vibesquad.local", "commit-tree", tree, "-p", tip, "-p", take.sha, "-m", `try-compose: take ${take.id}`]);
  return { ok: true, commit, files };
}

function replay(rec, takes, journal) {
  let tip = rec.baseSha;
  for (const t of takes) {
    if (t.status !== "included") { t.mergedSha = null; t.files = []; continue; } // not in the tree: no stale merge data
    const m = mergeOnto(rec.repoRoot, tip, t);
    if (!m.ok) {
      t.status = "conflict"; t.mergedSha = null; t.files = [];
      journal.push({ at: now(), kind: "conflict", takeId: t.id, note: "merge conflict against the composition so far; left out" });
      continue;
    }
    t.mergedSha = m.commit; t.files = m.files; tip = m.commit;
    journal.push({ at: now(), kind: "take", takeId: t.id, data: { mergedSha: m.commit, files: m.files.length } });
  }
  return tip;
}

const ZERO = "0".repeat(40);
const maxN = (project, home) => {
  let m = listCompositions(project, { home }).reduce((a, r) => Math.max(a, r.n), 0);
  try { for (const f of readdirSync(dir(project, home))) { const x = /^(\d+)\.reserve$/.exec(f); if (x) m = Math.max(m, Number(x[1])); } } catch {}
  return m;
};

function refExists(repoRoot, ref) {
  try { git(repoRoot, ["show-ref", "--verify", "--quiet", ref]); return true; } catch { return false; }
}

/** Reserve the next composition number (create-only marker file) and create its branch ref create-only. Returns {n, branch, release}. */
function reserve(project, repoRoot, tip, home) {
  mkdirSync(dir(project, home), { recursive: true });
  for (let n = maxN(project, home) + 1; ; n++) {
    const marker = join(dir(project, home), `${n}.reserve`);
    try { closeSync(openSync(marker, "wx")); } catch (e) { if (e.code === "EEXIST") continue; throw e; }
    const branch = `try/${proj(project)}/${n}`;
    checkRef(branch);
    try { git(repoRoot, ["update-ref", `refs/heads/${branch}`, tip, ZERO]); } catch (e) {
      try { unlinkSync(marker); } catch {}
      if (refExists(repoRoot, `refs/heads/${branch}`)) continue; // exact candidate exists (sibling): never overwrite, take the next number
      throw new TryComposeError("REF_FAILED", `cannot create ${branch}: ${String(e.message ?? e).split("\n")[0]}`);
    }
    return { n, branch, marker };
  }
}

function build({ project, repoRoot, baseRef, baseSha, takes, journal, home }) {
  const pref = `try/${proj(project)}`;
  if (refExists(repoRoot, `refs/heads/${pref}`)) throw new TryComposeError("REF_CONFLICT", `branch ${pref} exists; it blocks ${pref}/<n> refs. Rename or delete it first`);
  // inherited excluded/rejected statuses (t.keep) apply before the first replay so the record matches the tree
  const rec = { v: 1, project, n: 0, branch: "", repoRoot, baseSha, baseRef, tipSha: baseSha, takes: takes.map(({ keep, ...t }) => ({ ...t, status: keep ?? "included", mergedSha: null, files: [] })), journal: [...journal], preview: null, createdAt: now(), updatedAt: now() };
  rec.tipSha = replay(rec, rec.takes, rec.journal);
  const r = reserve(project, repoRoot, rec.tipSha, home);
  rec.n = r.n; rec.branch = r.branch;
  rec.journal.splice(journal.length, 0, { at: now(), kind: "fork", note: `${r.branch} from ${baseRef}@${baseSha.slice(0, 8)}` });
  save(rec, home);
  try { unlinkSync(r.marker); } catch {}
  return rec;
}

/** Open a new composition: fork try/<project>/<n> from baseRef (default master) and merge the takes in order. */
export function composeTakes({ project, repoRoot, takes, baseRef = "master", home, ...opts }) {
  gate(opts);
  if (!project || !repoRoot) throw new TryComposeError("BAD_ARGS", "project and repoRoot required");
  if (!Array.isArray(takes) || !takes.length) throw new TryComposeError("BAD_ARGS", "takes[] required");
  const ids = new Set();
  const resolved = takes.map((t) => {
    const r = resolveTake(repoRoot, t);
    if (ids.has(r.id)) throw new TryComposeError("BAD_TAKE", `duplicate take id ${r.id}`);
    ids.add(r.id);
    return r;
  });
  const baseSha = git(repoRoot, ["rev-parse", "--verify", `${checkRef(baseRef)}^{commit}`]);
  return build({ project, repoRoot, baseRef, baseSha, takes: resolved, journal: [], home });
}

/** A new take arrives: fork composition n+1 (same base, n's takes + this one). Composition n and its running Try are untouched. */
export function addTake({ project, n, take, home, ...opts }) {
  gate(opts);
  const prior = readComposition(project, n, { home });
  if (!prior) throw new TryComposeError("NOT_FOUND", `no composition ${project}/${n}`);
  const r = resolveTake(prior.repoRoot, take);
  if (prior.takes.some((t) => t.id === r.id)) throw new TryComposeError("BAD_TAKE", `duplicate take id ${r.id}`);
  const carried = prior.takes.map((t) => ({ id: t.id, ref: t.ref, sha: t.sha, ...(t.status === "excluded" || t.status === "rejected" ? { keep: t.status } : {}) }));
  return build({ project, repoRoot: prior.repoRoot, baseRef: prior.baseRef, baseSha: prior.baseSha, takes: [...carried, r], journal: [{ at: now(), kind: "fork", note: `alongside composition ${prior.n}` }], home });
}

/** Caller holds the composition lock. Ref moves compare-and-swap from the record's tip; a failed save rolls the ref back, so the ref never runs ahead of the record. */
function rebuildTip(rec, home) {
  const oldTip = rec.tipSha;
  for (const t of rec.takes) if (t.status === "conflict") t.status = "included"; // a conflict may clear once its blocker is excluded: re-try it
  rec.tipSha = replay(rec, rec.takes, rec.journal);
  const ref = `refs/heads/${rec.branch}`;
  try { git(rec.repoRoot, ["update-ref", ref, rec.tipSha, oldTip]); } catch (e) { throw new TryComposeError("REF_FAILED", `cannot move ${rec.branch}: ${String(e.message ?? e).split("\n")[0]}`); }
  try { return save(rec, home); } catch (e) {
    try { git(rec.repoRoot, ["update-ref", ref, oldTip, rec.tipSha]); } catch {}
    throw e;
  }
}

/** Change a take's status (A2: excluded = temporary, rejected = blocks re-add) and rebuild the branch tip from the included takes. */
export function setTakeStatus({ project, n, takeId, status, note, home, ...opts }) {
  gate(opts);
  if (!STATUSES.has(status) || status === "conflict") throw new TryComposeError("BAD_STATUS", `bad status ${status}`);
  return withLock(project, n, home, () => {
    const rec = readComposition(project, n, { home });
    if (!rec) throw new TryComposeError("NOT_FOUND", `no composition ${project}/${n}`);
    const t = rec.takes.find((x) => x.id === takeId);
    if (!t) throw new TryComposeError("NOT_FOUND", `no take ${takeId}`);
    const from = t.status;
    t.status = status;
    rec.journal.push({ at: now(), kind: "status", takeId, note, data: { from, to: status } });
    return rebuildTip(rec, home);
  });
}

/** Append a simulated decision to the journal (never touches master or the take branches). */
export function journalDecision({ project, n, note, data, home, ...opts }) {
  gate(opts);
  return withLock(project, n, home, () => {
    const rec = readComposition(project, n, { home });
    if (!rec) throw new TryComposeError("NOT_FOUND", `no composition ${project}/${n}`);
    rec.journal.push({ at: now(), kind: "decision", note, data });
    return save(rec, home);
  });
}

/** Serve the composition on its own port via startPreview (pins the branch tip; other compositions' previews are not touched). */
export async function startComposition({ project, n, repoRoot, home, force, env, ...previewOpts }) {
  gate({ force, env });
  const rec = readComposition(project, n, { home });
  if (!rec) throw new TryComposeError("NOT_FOUND", `no composition ${project}/${n}`);
  const p = await startPreview({ project, ref: rec.branch, repoRoot: repoRoot ?? rec.repoRoot, home, ...previewOpts });
  // The build awaited: re-read the CURRENT record (exclude/decisions may have landed meanwhile) and apply only the preview metadata.
  return withLock(project, n, home, () => {
    const cur = readComposition(project, n, { home }) ?? rec;
    cur.preview = { ref: cur.branch, url: p.url, port: p.port, pinnedSha: p.pinnedSha, versionId: p.versionId };
    cur.journal.push({ at: now(), kind: "preview", data: cur.preview });
    return save(cur, home);
  });
}
