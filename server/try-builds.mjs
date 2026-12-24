// The Try page's list of things to try: the project's recent unfinished branches, each served from its own port by
// branch-preview.mjs. Starting one never touches the live server.
import { execFileSync } from "node:child_process";
import { checkRef, listPreviews, plainSubject, startPreview } from "./branch-preview.mjs";
import { gitExecOffLoop } from "./git-spawn.mjs";
import { listHits } from "./preview-hits.mjs";

const SHOWN = 12;
const MAX_BUILDING = 2;
/** `${project}:${ref}` -> { state: "building" | "failed", error? }. A restart forgets it; the started builds themselves stay. */
const jobs = new Map();

const contains = new Map();
/** Commits never change, so each answer is worked out once. */
function hasCommit(repoRoot, sha, commit) {
  const key = `${repoRoot}\0${sha}\0${commit}`;
  if (!contains.has(key)) {
    let found = false;
    try { execFileSync("git", ["merge-base", "--is-ancestor", sha, commit], { cwd: repoRoot, stdio: "ignore" }); found = true; } catch { /* Not in it. */ }
    if (contains.size > 5000) contains.clear();
    contains.set(key, found);
  }
  return contains.get(key);
}

/** The marks (inbox card ids) whose recorded fix is part of `commit`. */
export function fixedCards(project, commit, repoRoot, { home } = {}) {
  if (!repoRoot || !commit) return [];
  try {
    return listHits(project, { status: "resolved", home }).filter(hit => hit.meta?.reportId && hit.resolvedSha).slice(-50)
      .filter(hit => hasCommit(repoRoot, hit.resolvedSha, commit)).map(hit => hit.meta.reportId);
  } catch {
    return [];
  }
}

async function git(repoRoot, args) {
  const result = await gitExecOffLoop(repoRoot, args, 10_000, { maxBuffer: 4 * 1024 * 1024 });
  if (!result.ok) throw new Error("Could not read this project's history.");
  return result.out;
}

export async function listTryOptions({ project, repoRoot, home }) {
  const format = "--format=%(refname:short)%09%(committerdate:iso-strict)%09%(objectname)%09%(subject)";
  const rows = text => text.split("\n").filter(Boolean).map(line => {
    const [ref, updatedAt, tip, ...subject] = line.split("\t");
    return { ref, updatedAt, tip, title: plainSubject(subject.join(" ")) ?? ref };
  });
  const previews = new Map(listPreviews(project, { home }).map(preview => [preview.ref, preview]));
  const bases = rows(await git(repoRoot, ["for-each-ref", format, "refs/heads/master", "refs/heads/main"]));
  const base = bases[0];
  const open = rows(await git(repoRoot, ["for-each-ref", "--sort=-committerdate", `--count=${SHOWN}`, ...(base ? [`--no-merged=${base.ref}`] : []), format, "refs/heads"]));
  const seen = new Set([...open, ...(base ? [base] : [])].map(item => item.ref));
  const started = [...previews.keys()].filter(ref => !seen.has(ref));
  const older = started.length ? rows(await git(repoRoot, ["for-each-ref", format, ...started.map(ref => `refs/heads/${ref}`)])) : [];
  const items = [...older, ...open, ...(base ? [{ ...base, landed: true }] : [])];
  // Counted off the server's own thread: the page asks again every few seconds.
  const behindBy = new Map(await Promise.all(items.filter(item => previews.get(item.ref)?.running).map(async ({ ref, tip }) =>
    [ref, Number(await git(repoRoot, ["rev-list", "--count", `${previews.get(ref).pinnedSha}..${tip}`]).catch(() => 0))])));
  return items.map(({ tip, ...item }) => {
    const preview = previews.get(item.ref);
    const job = jobs.get(`${project}:${item.ref}`);
    const state = job?.state === "building" ? "building" : preview?.running ? "running" : job?.state ?? "ready";
    const behind = behindBy.get(item.ref);
    return {
      ...item, state, ...(state === "failed" && { error: job.error }),
      ...(preview?.running && { versionId: preview.versionId }),
      ...(behind > 0 && { behind, nextFixes: fixedCards(project, tip, repoRoot, { home }) }),
    };
  });
}

function plainFailure(error) {
  if (error?.code === "BUILD_FAILED") {
    return /timed out/.test(error.message) ? "The build took longer than 10 minutes and was stopped." : "It did not build as a web page.";
  }
  return "It could not be started on this computer.";
}

/** Begin building a branch and answer at once. `refresh` moves an already started one up to its newest commit. */
export async function startTryBuild({ project, repoRoot, home, ref, refresh = false, ...previewOpts }) {
  checkRef(ref);
  const key = `${project}:${ref}`;
  if (jobs.get(key)?.state === "building") return { state: "building" };
  if ([...jobs.values()].filter(job => job.state === "building").length >= MAX_BUILDING) {
    throw Object.assign(new Error("Two builds are already being made. Try again when one is done."), { status: 429 });
  }
  jobs.set(key, { state: "building" });
  if (!(await git(repoRoot, ["for-each-ref", "--format=%(refname)", `refs/heads/${ref}`]).catch(() => "")).split("\n").includes(`refs/heads/${ref}`)) {
    jobs.delete(key);
    throw Object.assign(new Error("That work is no longer there."), { status: 404 });
  }
  const done = startPreview({ project, ref, repoRoot, refresh, home, ...(home && { registerOpts: { homeDir: home } }), ...previewOpts }).then(
    () => { jobs.delete(key); },
    error => {
      console.warn(`[vibesquad] try build ${key} failed: ${error?.message ?? error}`);
      jobs.set(key, { state: "failed", error: plainFailure(error) });
    },
  );
  return { state: "building", done };
}
