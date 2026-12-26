// The Try page's list of things to try: the project's recent unfinished branches, each served from its own port by
// branch-preview.mjs. Starting one never touches the live server.
import { execFileSync } from "node:child_process";
import { cancelActivePreviewBuild, checkRef, getPreviewBuildHook, listPreviews, plainSubject, startPreview, stopPreview } from "./branch-preview.mjs";
import { gitExecOffLoop } from "./git-spawn.mjs";
import { listHits } from "./preview-hits.mjs";
import { GODOT_MAINLINES, inspectGodotRef } from "./try-godot.mjs";

const SHOWN = 12;
const SEARCH_SHOWN = 50;
const MAX_QUERY = 120;
const MAX_BUILDING = 2;
/** `${project}:${ref}` -> { state: "building" | "failed", error?, startedAt?, cancelled?, controller? }. A restart forgets it; the started builds themselves stay. */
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

/** Commit count for `range`, or `null` when git rev-list fails or returns an invalid number. */
export async function revListCount(repoRoot, range, gitFn = git) {
  try {
    const raw = (await gitFn(repoRoot, ["rev-list", "--count", range])).trim();
    const count = Number.parseInt(raw, 10);
    return Number.isFinite(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

const MAINLINES = GODOT_MAINLINES;
const isMainline = ref => MAINLINES.includes(`refs/heads/${ref}`) || MAINLINES.includes(`refs/remotes/${ref}`);
const ROW = "--format=%(refname:short)%09%(objectname)%09%(committerdate:iso-strict)%09%(subject)";
/** A branch name read as words, for work whose last commit says nothing. */
const spoken = ref => {
  const words = ref.split("/").pop().replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : ref;
};

/** Web apps and Godot games can be built and opened in the browser here. */
async function opensInBrowser(project, repoRoot, ref) {
  if (getPreviewBuildHook(project)) return true;
  if ((await inspectGodotRef(repoRoot, ref)).isGodot) return true;
  return (await git(repoRoot, ["ls-tree", "--name-only", ref])).split("\n").some(name => /^vite\.config\.[cm]?[jt]s$/.test(name));
}

/** Everything finished so far comes first, then work already started here, then unfinished work, newest first. */
export async function listTryOptions({ project, repoRoot, home, query = "" }) {
  const needle = typeof query === "string" ? query.trim().slice(0, MAX_QUERY).toLowerCase() : "";
  const matches = item => !needle || item.ref.toLowerCase().includes(needle) || item.title.toLowerCase().includes(needle);
  const rows = async args => (await git(repoRoot, ["for-each-ref", "--sort=-committerdate", ROW, ...args])).split("\n").filter(Boolean).map(line => {
    const [ref, sha, updatedAt, ...subject] = line.split("\t");
    return { ref, sha, updatedAt, title: plainSubject(subject.join(" ")) ?? spoken(ref) };
  });
  const previews = new Map(listPreviews(project, { home }).map(preview => [preview.ref, preview]));
  // This computer's own main branch can be weeks behind the one finished work goes to, so the newest of them wins.
  // Only already-fetched refs are read here (never runs git fetch on page load).
  const mainlines = await rows(MAINLINES);
  const base = mainlines[0];
  const web = Boolean(base) && await opensInBrowser(project, repoRoot, base.ref);
  const localMainlines = web ? await rows(["refs/heads/main", "refs/heads/master"]) : [];
  const staleLocals = (await Promise.all(
    localMainlines
      .filter(item => item.ref !== base.ref && item.sha !== base.sha)
      .map(async item => {
        const count = await revListCount(repoRoot, `${item.sha}..${base.ref}`);
        if (count === null) return { ...item, behindBaseUnknown: true };
        return count > 0 ? { ...item, behindBase: count } : null;
      }),
  )).filter(Boolean);
  const staleByRef = new Map(staleLocals.map(item => [item.ref, item.behindBase]));
  const unfinished = web ? await rows([`--no-merged=${base.ref}`, "refs/heads"]) : [];
  const newest = new Map();
  // Several branches often hold the same work. Show the newest of them, and any already started.
  // Filter with literal substring matching BEFORE slicing so search reaches past the newest 12 without passing user input to git.
  const open = unfinished.filter(item => {
    if (isMainline(item.ref)) return false;
    const repeat = newest.has(item.sha) || newest.has(item.title);
    newest.set(item.sha).set(item.title);
    return (!repeat || previews.has(item.ref)) && matches(item);
  }).slice(0, needle ? SEARCH_SHOWN : SHOWN);
  const landed = web && matches(base) ? [{ ...base, landed: true }] : [];
  const staleRows = staleLocals.filter(matches);
  const seen = new Set([...open, ...landed, ...staleRows].map(item => item.ref));
  // An older copy of the main branch is worth a row when it is behind origin's newest or while it is running.
  const started = [...previews.keys()].filter(ref => !seen.has(ref) && (!isMainline(ref) || previews.get(ref).running));
  const older = (started.length ? await rows(started.flatMap(ref => [`refs/heads/${ref}`, `refs/remotes/${ref}`])) : []).filter(matches);
  const items = [...landed, ...staleRows, ...older, ...open];
  // Counted off the server's own thread: the page asks again every few seconds.
  const behindBy = new Map(await Promise.all(items.filter(item => previews.get(item.ref)?.running).map(async ({ ref, sha }) =>
    [ref, await revListCount(repoRoot, `${previews.get(ref).pinnedSha}..${sha}`)])));
  return items.map(({ sha, ...item }) => {
    const preview = previews.get(item.ref);
    const job = jobs.get(`${project}:${item.ref}`);
    const state = job?.state === "building" ? "building" : preview?.running ? "running" : job?.state ?? "ready";
    const behind = behindBy.get(item.ref);
    const behindBase = item.behindBase ?? staleByRef.get(item.ref);
    return {
      ...item, state, ...(state === "failed" && { error: job.error }),
      ...(state === "building" && job?.startedAt && { startedAt: job.startedAt }),
      ...(preview?.running && { versionId: preview.versionId }),
      ...(behindBase > 0 && { behindBase }),
      ...(item.behindBaseUnknown && { behindBaseUnknown: true }),
      ...(behind === null && { behindUnknown: true }),
      ...(behind > 0 && { behind, nextFixes: fixedCards(project, sha, repoRoot, { home }) }),
    };
  });
}

const STRICT_GODOT_VER = /^\d+\.\d+$/;
const STRICT_TEMPLATE_VER = /^\d+\.\d+(?:\.\d+)?\.[a-z0-9]+$/i;
const STRICT_SCRIPT_LOC = /^res:\/\/[A-Za-z0-9_./-]{1,200}\.(?:gd|gdshader|tscn|tres|cs):\d{1,6}$/;

const STRICT_TIMEOUT_MSG = /^The build took longer than \d+ (?:ms|seconds?|minutes?) and was stopped\.$/;

function validScriptLoc(error) {
  const loc = error?.scriptLocation;
  return typeof loc === "string" && STRICT_SCRIPT_LOC.test(loc) ? loc : null;
}

/** Never forward raw build/engine output to the Try UI or logs: map to fixed sentences by step. */
function plainFailure(error) {
  const code = error?.code;
  if (code === "GODOT_PROJECT_MISSING") {
    return "This branch is missing project.godot.";
  }
  if (code === "GODOT_PROJECT_INVALID") {
    return "This branch's project.godot is not a regular file.";
  }
  if (code === "GODOT_ENGINE_MISSING") {
    const v = typeof error?.godotVersion === "string" && STRICT_GODOT_VER.test(error.godotVersion) ? error.godotVersion : null;
    return v ? `Godot ${v} is not installed on this computer.` : "No matching Godot version is installed on this computer.";
  }
  if (code === "GODOT_TEMPLATE_MISSING") {
    const tv = typeof error?.templateVersion === "string" && STRICT_TEMPLATE_VER.test(error.templateVersion) ? error.templateVersion : null;
    return tv ? `The Godot ${tv} web export template is not installed on this computer.` : "The matching Godot web export template is not installed on this computer.";
  }
  if (code === "GODOT_BUILD_TIMEOUT") {
    const msg = typeof error?.message === "string" && STRICT_TIMEOUT_MSG.test(error.message) ? error.message : null;
    return msg ?? "The build took longer than 10 minutes and was stopped.";
  }
  if (code === "GODOT_BUILD_CANCELLED") {
    return "The build was stopped.";
  }
  if (code === "GODOT_DISK_CHECK_FAILED") {
    return "The build was stopped because its disk-space check could not verify running processes.";
  }
  if (code === "GODOT_DISK_LIMIT") {
    return "The build used too much disk space and was stopped.";
  }
  if (code === "GODOT_SANDBOX_UNAVAILABLE") {
    return "The build sandbox (bubblewrap) is not available on this computer.";
  }
  if (code === "GODOT_OUTPUT_TOO_LARGE") {
    return "The built game is larger than the allowed preview limit.";
  }
  if (code === "GODOT_IMPORT_FAILED") {
    const loc = validScriptLoc(error);
    return loc ? `The game could not be opened for a browser build (${loc}).` : "The game could not be opened for a browser build.";
  }
  if (code === "GODOT_EXPORT_FAILED" || code === "GODOT_BUILD_FAILED") {
    const loc = validScriptLoc(error);
    return loc ? `The game could not be exported for the browser (${loc}).` : "The game could not be exported for the browser.";
  }
  if (code === "BAD_PRESET") {
    return "The game's export preset could not be prepared.";
  }
  if (code === "BUILD_FAILED") {
    return /timed out/.test(String(error?.message ?? "")) ? "The build took longer than 10 minutes and was stopped." : "It did not build as a web page.";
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
  const controller = new AbortController();
  const job = { state: "building", startedAt: new Date().toISOString(), cancelled: false, controller };
  jobs.set(key, job);
  const exact = [`refs/heads/${ref}`, ...MAINLINES.filter(name => name === `refs/remotes/${ref}`)];
  if (!(await git(repoRoot, ["for-each-ref", "--format=%(refname)", ...exact]).catch(() => "")).split("\n").some(name => exact.includes(name))) {
    if (jobs.get(key) === job) jobs.delete(key);
    throw Object.assign(new Error("That work is no longer there."), { status: 404 });
  }
  if (job.cancelled) {
    if (jobs.get(key) === job) jobs.delete(key);
    return { state: "stopped", cancelled: true };
  }
  const done = startPreview({ project, ref, repoRoot, refresh, home, ...(home && { registerOpts: { homeDir: home } }), cancelSignal: controller.signal, ...previewOpts }).then(
    () => { if (jobs.get(key) === job) jobs.delete(key); },
    error => {
      if (job.cancelled || error?.code === "BUILD_CANCELLED" || error?.code === "GODOT_BUILD_CANCELLED") {
        if (jobs.get(key) === job) jobs.delete(key);
        return;
      }
      const safe = plainFailure(error);
      console.warn(`[vibesquad] try build ${key} failed (${error?.code ?? "UNKNOWN"}): ${safe}`);
      if (jobs.get(key) === job) jobs.set(key, { state: "failed", error: safe });
    },
  );
  return { state: "building", done };
}

/** Stop a running preview (using isOurPreview + preview lock, keeping the pin) or cancel an in-progress build. */
export async function stopTryBuild({ project, repoRoot, home, ref, ...previewOpts }) {
  checkRef(ref);
  const key = `${project}:${ref}`;
  const job = jobs.get(key);
  if (job?.state === "building") {
    job.cancelled = true;
    job.controller?.abort();
    const { killedGroups } = cancelActivePreviewBuild(project, ref);
    return { stopped: true, cancelled: true, killedGroups };
  }
  if (job?.state === "failed") jobs.delete(key);
  return await stopPreview({ project, ref, repoRoot, home, ...previewOpts });
}
