/**
 * Try composition record + forked state (docs/PLAN_TRY_FIRST_1221.md, block A1). Behind VS_TRY_COMPOSE (try-compose-flag.mjs).
 * Thanks to the existing branch-preview serve path (server/branch-preview.mjs startPreview) for the build/serve half.
 *
 * CONTRACT for A2 (eject), A3 (adopt rehearsal), A4 (API/CLI). Import from this file; do not re-derive.
 *
 * Record (JSON at <home>/try-compose/<project>/<repoId>/<n>.json, repoId = hash of realpath(git common dir); home = VIBESQUAD_HOME or ~/.vibesquad).
 * The record is the source of truth: ref moves are record(pending)->update-ref->record(committed), and every mutator heals the ref to the record first.
 * Pass repoRoot to readers/mutators when a project spans several repos (else AMBIGUOUS_REPO):
 *   {
 *     v: 1,
 *     project: string,
 *     n: number,                       // composition number, 1.. per project, monotonic
 *     branch: "try/<project>/<n>",     // forked composition branch (a real git ref in repoRoot)
 *     repoRoot: string,
 *     baseSha: string,                 // master sha the fork started from (never moves)
 *     baseRef: string,                 // "master" unless overridden
 *     state: "pending"|"committed",   // "pending" = ref may lag the record; healed by the next mutator
     tipSha: string,                  // branch tip = baseSha + every status:"included" take merged in order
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
import { createHash, randomBytes } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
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
const ID_DIR = /^[0-9a-f]{12}$/;

/** Repo identity = hash of the realpath of the git common dir, so clones/worktrees of one repo share state and different repos never do. */
export function repoIdOf(repoRoot) {
  const common = git(repoRoot, ["rev-parse", "--git-common-dir"]);
  const abs = isAbsolute(common) ? common : resolve(repoRoot, common);
  return createHash("sha256").update(realpathSync(abs)).digest("hex").slice(0, 12);
}

/**
 * State dir: <home>/try-compose/<project>/<repoId>/. With repoRoot it is exact. Without it (readers/mutators that only know project+n),
 * the project's only repo dir is used; two repos under one project throw AMBIGUOUS_REPO (pass repoRoot).
 */
export function tryStateDir(project, { home, repoRoot } = {}) {
  const base = join(home ?? vibesquadHome(), "try-compose", proj(project));
  if (repoRoot) return join(base, repoIdOf(repoRoot));
  let ids = [];
  try { ids = readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory() && ID_DIR.test(d.name)).map((d) => d.name); } catch {}
  if (ids.length > 1) throw new TryComposeError("AMBIGUOUS_REPO", `project ${project} has compositions in ${ids.length} repos; pass repoRoot`);
  return join(base, ids[0] ?? "none");
}
const file = (d, n) => join(d, `${Number(n)}.json`);

function gate(opts) {
  if (!opts?.force && !tryComposeEnabled(opts?.env)) throw new TryComposeError("FLAG_OFF", "VS_TRY_COMPOSE is off");
}

function readFrom(d, n) {
  try { return JSON.parse(readFileSync(file(d, n), "utf8")); } catch { return null; }
}
export function readComposition(project, n, { home, repoRoot } = {}) { return readFrom(tryStateDir(project, { home, repoRoot }), n); }

export function listCompositions(project, { home, repoRoot } = {}) {
  const d = tryStateDir(project, { home, repoRoot });
  let names = [];
  try { names = readdirSync(d); } catch { return []; }
  return names.filter((f) => /^\d+\.json$/.test(f)).map((f) => readFrom(d, parseInt(f, 10))).filter(Boolean).sort((a, b) => a.n - b.n);
}

function save(rec, home) {
  rec.updatedAt = now();
  const f = file(tryStateDir(rec.project, { home, repoRoot: rec.repoRoot }), rec.n);
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(rec, null, 2));
  renameSync(tmp, f);
  return rec;
}

/**
 * Per-composition lock held across a whole read-modify-write. The lock file is created atomically WITH its owner
 * ({pid, host, start}, via link()), and is only ever stolen when its owner is provably dead (same host, kill(pid,0) -> ESRCH).
 * No age-based steal: a live (slow) writer is never evicted; a foreign-host or live owner makes waiters time out with LOCKED.
 */
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const pidDead = (pid) => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === "ESRCH"; } };
const readLock = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
function withLock(d, n, fn, { waitMs = 15000 } = {}) {
  mkdirSync(d, { recursive: true });
  const lock = join(d, `${Number(n)}.lock`);
  const me = { pid: process.pid, host: hostname(), start: new Date().toISOString(), token: randomBytes(8).toString("hex") };
  const mine = `${lock}.${me.pid}.${me.token}.own`;
  writeFileSync(mine, JSON.stringify(me));
  const t0 = Date.now();
  try {
    for (;;) {
      try { linkSync(mine, lock); break; } catch (e) {
        if (e.code !== "EEXIST") throw e;
        const o = readLock(lock);
        if (o && o.host === hostname() && Number.isInteger(o.pid) && pidDead(o.pid)) {
          // steal: move the dead owner's file aside, and confirm what we moved really was that owner's (not a fresh lock that just replaced it)
          const aside = `${lock}.${me.pid}.${me.token}.dead`;
          try { renameSync(lock, aside); } catch { continue; }
          const moved = readLock(aside);
          if (moved && moved.token !== o.token) { try { linkSync(aside, lock); } catch {} } // displaced a fresh live lock: put it back (create-only)
          try { unlinkSync(aside); } catch {}
          continue;
        }
        if (Date.now() - t0 > waitMs) throw new TryComposeError("LOCKED", `composition ${d}/${n} is locked by pid ${o?.pid ?? "?"} on ${o?.host ?? "?"}`);
        sleepSync(15);
      }
    }
    return fn();
  } finally {
    const o = readLock(lock);
    if (o?.token === me.token) { try { unlinkSync(lock); } catch {} }
    try { unlinkSync(mine); } catch {}
  }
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
const maxN = (d) => {
  let m = 0;
  try { for (const f of readdirSync(d)) { const x = /^(\d+)\.(?:json|reserve)$/.exec(f); if (x) m = Math.max(m, Number(x[1])); } } catch {}
  return m;
};

function refExists(repoRoot, ref) {
  try { git(repoRoot, ["show-ref", "--verify", "--quiet", ref]); return true; } catch { return false; }
}
const refSha = (repoRoot, ref) => { try { return git(repoRoot, ["rev-parse", "--verify", "--quiet", ref]); } catch { return null; } };

/**
 * THE RECORD IS THE SOURCE OF TRUTH. Every ref move is: save record (intended tipSha, state "pending") -> update-ref -> save "committed".
 * heal() runs under the lock at the start of every mutating operation: whatever step failed last time, the ref is forced to the
 * record's tipSha and the record marked committed. So no failure order can leave the pair split for more than one operation.
 */
function heal(rec, home) {
  const ref = `refs/heads/${rec.branch}`;
  if (refSha(rec.repoRoot, ref) !== rec.tipSha) {
    try { git(rec.repoRoot, ["update-ref", ref, rec.tipSha]); } catch (e) { throw new TryComposeError("REF_FAILED", `cannot repair ${rec.branch}: ${String(e.message ?? e).split("\n")[0]}`); }
  }
  if (rec.state !== "committed") { rec.state = "committed"; save(rec, home); }
  return rec;
}
function moveRef(rec, home, createOnly) {
  const ref = `refs/heads/${rec.branch}`;
  try { git(rec.repoRoot, createOnly ? ["update-ref", ref, rec.tipSha, ZERO] : ["update-ref", ref, rec.tipSha]); } catch (e) {
    throw new TryComposeError("REF_FAILED", `cannot move ${rec.branch}: ${String(e.message ?? e).split("\n")[0]} (record is pending; the next operation repairs the ref)`);
  }
  rec.state = "committed";
  return save(rec, home);
}

function build({ project, repoRoot, baseRef, baseSha, takes, journal, home }) {
  const pref = `try/${proj(project)}`;
  if (refExists(repoRoot, `refs/heads/${pref}`)) throw new TryComposeError("REF_CONFLICT", `branch ${pref} exists; it blocks ${pref}/<n> refs. Rename or delete it first`);
  // inherited excluded/rejected statuses (t.keep) apply before the first replay so the record matches the tree
  const rec = { v: 1, project, n: 0, branch: "", repoRoot, baseSha, baseRef, tipSha: baseSha, state: "pending", takes: takes.map(({ keep, ...t }) => ({ ...t, status: keep ?? "included", mergedSha: null, files: [] })), journal: [...journal], preview: null, createdAt: now(), updatedAt: now() };
  rec.tipSha = replay(rec, rec.takes, rec.journal);
  const d = tryStateDir(project, { home, repoRoot });
  mkdirSync(d, { recursive: true });
  const replayed = rec.journal;
  for (let n = maxN(d) + 1; ; n++) {
    const marker = join(d, `${n}.reserve`);
    try { closeSync(openSync(marker, "wx")); } catch (e) { if (e.code === "EEXIST") continue; throw e; }
    const branch = `try/${proj(project)}/${n}`;
    try {
      checkRef(branch);
      if (refExists(repoRoot, `refs/heads/${branch}`)) { unlinkSync(marker); continue; } // sibling branch with this exact name: never overwrite, next number
      rec.n = n; rec.branch = branch;
      rec.journal = [...replayed.slice(0, journal.length), { at: now(), kind: "fork", note: `${branch} from ${baseRef}@${baseSha.slice(0, 8)}` }, ...replayed.slice(journal.length)];
      rec.state = "pending";
      save(rec, home); // record FIRST; a failure here leaves no ref
    } catch (e) { try { unlinkSync(marker); } catch {} throw e; }
    try { moveRef(rec, home, true); } catch (e) {
      if (e.code === "REF_FAILED" && refExists(repoRoot, `refs/heads/${branch}`) && refSha(repoRoot, `refs/heads/${branch}`) !== rec.tipSha) { // lost a create race to a sibling branch
        try { unlinkSync(file(d, n)); } catch {}
        try { unlinkSync(marker); } catch {}
        continue;
      }
      try { unlinkSync(marker); } catch {}
      throw e; // record stays "pending" on disk; the next operation heals the ref
    }
    try { unlinkSync(marker); } catch {}
    return rec;
  }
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
export function addTake({ project, n, take, home, repoRoot, ...opts }) {
  gate(opts);
  const prior = readComposition(project, n, { home, repoRoot });
  if (!prior) throw new TryComposeError("NOT_FOUND", `no composition ${project}/${n}`);
  const r = resolveTake(prior.repoRoot, take);
  if (prior.takes.some((t) => t.id === r.id)) throw new TryComposeError("BAD_TAKE", `duplicate take id ${r.id}`);
  const carried = prior.takes.map((t) => ({ id: t.id, ref: t.ref, sha: t.sha, ...(t.status === "excluded" || t.status === "rejected" ? { keep: t.status } : {}) }));
  return build({ project, repoRoot: prior.repoRoot, baseRef: prior.baseRef, baseSha: prior.baseSha, takes: [...carried, r], journal: [{ at: now(), kind: "fork", note: `alongside composition ${prior.n}` }], home });
}

/** Caller holds the composition lock and has healed. Order: record (pending, intended tip) -> ref -> record (committed). */
function rebuildTip(rec, home) {
  for (const t of rec.takes) if (t.status === "conflict") t.status = "included"; // a conflict may clear once its blocker is excluded: re-try it
  rec.tipSha = replay(rec, rec.takes, rec.journal);
  rec.state = "pending";
  save(rec, home);
  return moveRef(rec, home, false);
}

/** Locked load + self-heal of the ref/record pair. */
function loadHealed(project, n, home, repoRoot) {
  const rec = readComposition(project, n, { home, repoRoot });
  if (!rec) throw new TryComposeError("NOT_FOUND", `no composition ${project}/${n}`);
  return heal(rec, home);
}
const lockDir = (project, home, repoRoot) => tryStateDir(project, { home, repoRoot });

/** Change a take's status (A2: excluded = temporary, rejected = blocks re-add) and rebuild the branch tip from the included takes. */
export function setTakeStatus({ project, n, takeId, status, note, home, repoRoot, lockWaitMs, ...opts }) {
  gate(opts);
  if (!STATUSES.has(status) || status === "conflict") throw new TryComposeError("BAD_STATUS", `bad status ${status}`);
  return withLock(lockDir(project, home, repoRoot), n, () => {
    const rec = loadHealed(project, n, home, repoRoot);
    const t = rec.takes.find((x) => x.id === takeId);
    if (!t) throw new TryComposeError("NOT_FOUND", `no take ${takeId}`);
    const from = t.status;
    t.status = status;
    rec.journal.push({ at: now(), kind: "status", takeId, note, data: { from, to: status } });
    return rebuildTip(rec, home);
  }, { waitMs: lockWaitMs });
}

/** Append a simulated decision to the journal (never touches master or the take branches). */
export function journalDecision({ project, n, note, data, home, repoRoot, lockWaitMs, ...opts }) {
  gate(opts);
  return withLock(lockDir(project, home, repoRoot), n, () => {
    const rec = loadHealed(project, n, home, repoRoot);
    rec.journal.push({ at: now(), kind: "decision", note, data });
    return save(rec, home);
  }, { waitMs: lockWaitMs });
}

/** Serve the composition on its own port via startPreview (pins the branch tip; other compositions' previews are not touched). */
export async function startComposition({ project, n, repoRoot, home, force, env, lockWaitMs, ...previewOpts }) {
  gate({ force, env });
  const rec0 = readComposition(project, n, { home, repoRoot });
  if (!rec0) throw new TryComposeError("NOT_FOUND", `no composition ${project}/${n}`);
  const rr = repoRoot ?? rec0.repoRoot;
  const d = lockDir(project, home, rr);
  const rec = withLock(d, n, () => loadHealed(project, n, home, rr), { waitMs: lockWaitMs });
  const p = await startPreview({ project, ref: rec.branch, repoRoot: rr, home, ...previewOpts });
  // The build awaited: re-read the CURRENT record (exclude/decisions may have landed meanwhile) and apply only the preview metadata.
  return withLock(d, n, () => {
    const cur = loadHealed(project, n, home, rr);
    cur.preview = { ref: cur.branch, url: p.url, port: p.port, pinnedSha: p.pinnedSha, versionId: p.versionId };
    cur.journal.push({ at: now(), kind: "preview", data: cur.preview });
    return save(cur, home);
  }, { waitMs: lockWaitMs });
}
