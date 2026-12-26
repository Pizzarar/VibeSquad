// Storybook API (SB4): project key -> pinned-sha snapshot with findings, an in-memory per-(project, sha) cache, and the two
// HTTP routes + CLI summary line that sit on top of it. Report-only: nothing here gates anything.
//
// Project config is VS's existing teams.json: the project key is a Squad (team) id, its repo is the first entry of
// team.paths that resolves to a git checkout (brief-path.mjs resolveProjectPath, the same resolver schedules/spawn use).
// ADAPTERS maps team id -> adapter; a project with no adapter (or no resolvable repo) is "unknown" (404).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ownOrigin } from "../auth.mjs";
import { ADAPTERS as engineAdapters, assertAdapter } from "./adapter.mjs";
import { defaultBranch, fetchRepo, isSafeGitDir, listSelectableRefs, makeReader, readCommitDate, readFetchStamp, resolveRef, resolveSelectableRef } from "./git-read.mjs";
import { makeSnapshot } from "./schema.mjs";
import { SIGNALS } from "../registry/audit.mjs";
import { buildArc } from "./unlocks.mjs";
import { QUOTED_HOST_PATH } from "../team-worktrees.mjs";
import { diffChanges, readSeen, seenRecord, writeSeen } from "./changes.mjs";
import { buildGlossary } from "./glossary.mjs";
import { buildProgress } from "./progress.mjs";
import { readDismissed, readSuggestions, updateDismissed, writeSuggestions } from "./suggestions.mjs";
import { CHECK_ID_MAX_LEN, findingDismissId, readCheckDismissals, resetDamagedCheckDismissals, updateCheckDismissal } from "./check-dismissals.mjs";
import { addStorybookInboxCard } from "../inbox.mjs";
import { studioRequest, STUDIO_ROUTE, clearStudioCache } from "./studio-api.mjs";
export { STUDIO_ROUTE };

/** team id -> adapter. Add a project here; never a repo path (those come from teams.json). */
export const ADAPTERS = Object.freeze({ efi: engineAdapters.efi });

export class StorybookError extends Error {
  constructor(status, message) { super(message); this.name = "StorybookError"; this.status = status; }
}

const CACHE_PER_PROJECT = 6;
const cache = new Map();    // `${project}\0${ref}\0${sha}` -> snapshot
const order = new Map();    // project -> [cacheKey...] oldest first
const inflight = new Map(); // `${project}\0${requestedRef}` -> {promise: Promise<{snapshot, fetch}>, refresh}

export function clearStorybookCache() { clearStudioCache(); cache.clear(); order.clear(); inflight.clear(); }

function remember(project, cacheKey, snap) {
  cache.set(cacheKey, snap);
  const list = (order.get(project) ?? []).filter((s) => s !== cacheKey);
  list.push(cacheKey);
  while (list.length > CACHE_PER_PROJECT) cache.delete(list.shift());
  order.set(project, list);
}

const sameStrArray = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

async function resolveAllowedGitRoots(rootDir, allowedGitRoots) {
  if (Array.isArray(allowedGitRoots)) return allowedGitRoots;
  if (!rootDir) return [];
  const [{ resolveWorktreeRootPath }, { resolveManagedWorktreeRoot }] = await Promise.all([
    import("../identity.mjs"),
    import("../scratch-paths.mjs"),
  ]);
  const mainRoot = resolveWorktreeRootPath(rootDir) || rootDir;
  return [
    ...new Set([
      path.dirname(path.resolve(mainRoot)),
      path.dirname(path.resolve(rootDir)),
      path.join(os.homedir(), "projects"),
      resolveManagedWorktreeRoot(),
    ]),
  ];
}

/**
 * projectKey -> {adapter, repoPath, key} from teams.json, or null. Injectable: opts.teams (array), opts.adapters,
 * opts.resolvePath(p) (default resolveProjectPath), opts.allowedGitRoots.
 */
export async function resolveProject(projectKey, { rootDir, teams, adapters = ADAPTERS, resolvePath, allowedGitRoots } = {}) {
  const key = String(projectKey ?? "").trim().toLowerCase();
  if (!key || !Object.hasOwn(adapters, key)) return null;
  const adapter = adapters[key];
  let list = teams;
  if (!list) {
    const { readTeamsConfig } = await import("../teams-file.mjs");
    list = readTeamsConfig(rootDir).teams;
  }
  const team = list.find((t) => String(t?.id ?? "").toLowerCase() === key);
  if (!team) return null;
  let rp = resolvePath;
  if (!rp) {
    const { resolveProjectPath } = await import("../brief-path.mjs");
    rp = (p) => resolveProjectPath(p, rootDir);
  }
  const allowedRoots = await resolveAllowedGitRoots(rootDir, allowedGitRoots);
  let repoPath = null;
  for (const p of team.paths ?? []) {
    const full = rp(String(p ?? "").trim());
    if (full && isSafeGitDir(full, { allowedRoots })) { repoPath = full; break; }
  }
  repoPath ??= adapter.defaultRepoPath ?? null;
  return repoPath ? { adapter, repoPath, key } : null;
}

async function loadRunChecks(injected) {
  if (injected) return { runChecks: injected, runAudit: null, warning: null };
  try {
    const mod = await import("./checks/index.mjs");
    if (typeof mod.runChecks === "function") return {
      runChecks: mod.runChecks,
      runAudit: typeof mod.runAudit === "function" ? mod.runAudit : null,
      warning: null,
    };
    return { runChecks: null, runAudit: null, warning: "checks module has no runChecks export; findings empty" };
  } catch (e) {
    if (e?.code === "ERR_MODULE_NOT_FOUND" && /checks[\\/]index\.mjs/.test(String(e.message))) return { runChecks: null, runAudit: null, warning: "checks module not available; findings empty" };
    return { runChecks: null, runAudit: null, warning: `checks module failed to load (${String(e?.message ?? e).slice(0, 120)}); findings empty` };
  }
}

async function buildOnce(project, { refresh, ref: requestedRef, deps }) {
  const proj = await (deps.resolveProject ?? resolveProject)(project, deps);
  if (!proj) throw new StorybookError(404, `unknown storybook project: ${project}`);
  const { adapter, repoPath } = proj;
  assertAdapter(adapter);
  const allowedRoots = await resolveAllowedGitRoots(deps.rootDir, deps.allowedGitRoots);
  let fetch = null;
  if (refresh) {
    const r = await (deps.fetchRepo ?? fetchRepo)(repoPath, deps.fetchOpts ?? {});
    fetch = {
      fetched: Boolean(r.fetched),
      nextFetchAt: r.nextAllowedAt ? new Date(r.nextAllowedAt).toISOString() : null,
      skipped: r.skipped ?? null,
      fetchedAt: r.fetchedAt ?? (r.fetched ? new Date().toISOString() : null),
    };
  }
  const resolved = await resolveSelectableRef(repoPath, requestedRef, { allowedRoots });
  if (!resolved.ok) {
    console.warn(`[storybook] ${project}: cannot resolve ref ${JSON.stringify(String(requestedRef ?? "").slice(0, 100))}: ${String(resolved.reason).slice(0, 300)}`); // detail stays server-side (host path hygiene)
    if (resolved.status === 404) throw new StorybookError(404, `storybook unavailable for ${project}: ref not resolvable`);
    throw new StorybookError(resolved.status, resolved.reason);
  }
  const { ref, sha } = resolved;
  const selectable = await listSelectableRefs(repoPath, { allowedRoots });
  const fetchedAt = (deps.readFetchStamp ?? readFetchStamp)(repoPath, deps.fetchOpts?.home ? { home: deps.fetchOpts.home } : undefined)
    ?? fetch?.fetchedAt
    ?? null;
  const cacheKey = `${project}\0${ref}\0${sha}`;
  const hit = cache.get(cacheKey);
  if (hit) {
    if (hit.fetchedAt === fetchedAt && hit.defaultRef === selectable.defaultRef && sameStrArray(hit.availableRefs, selectable.refs)) {
      return { snapshot: hit, fetch };
    }
    const updated = { ...hit, fetchedAt, defaultRef: selectable.defaultRef, availableRefs: selectable.refs };
    if (hit.dropped) Object.defineProperty(updated, "dropped", { value: hit.dropped, enumerable: false, configurable: true });
    remember(project, cacheKey, updated);
    return { snapshot: updated, fetch };
  }
  const reader = makeReader(repoPath, sha);
  const [commitDate, { entities, warnings, dropped }] = await Promise.all([
    readCommitDate(repoPath, sha),
    adapter.load(reader, sha),
  ]);
  const snap = makeSnapshot({ project: adapter.id, ref, sha, entities, warnings: [...warnings], commitDate, fetchedAt });
  if (Array.isArray(dropped) && dropped.length) Object.defineProperty(snap, "dropped", { value: dropped, enumerable: false, configurable: true }); // V8: server-only adapter-excluded rows for changes.mjs (keep out of JSON schema)
  try { snap.glossary = await buildGlossary(snap.entities, reader); } catch (e) { snap.warnings.push(`glossary failed: ${String(e?.message ?? e).slice(0, 200)}`); }
  const { runChecks, runAudit, warning } = await loadRunChecks(deps.runChecks);
  if (warning) snap.warnings.push(warning);
  if (runChecks) {
    try {
      const res = await runChecks(snap, adapter, { reader });
      const findings = Array.isArray(res) ? res : res?.findings;
      snap.findings = Array.isArray(findings) ? findings : [];
    } catch (e) {
      snap.findings = [];
      snap.warnings.push(`checks failed: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  }
  if (runAudit) {
    try {
      const audit = await runAudit(snap, adapter, { reader, findings: snap.findings });
      snap.audit = Array.isArray(audit) ? audit : [];
    } catch (e) {
      snap.warnings.push(`audit failed: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  }
  try { snap.arc = buildArc(snap.entities); } catch (e) { snap.warnings.push(`arc failed: ${String(e?.message ?? e).slice(0, 200)}`); }
  try { snap.progress = buildProgress(snap); } catch (e) { snap.warnings.push(`progress failed: ${String(e?.message ?? e).slice(0, 200)}`); }
  snap.defaultRef = selectable.defaultRef;
  snap.availableRefs = selectable.refs;
  remember(project, cacheKey, snap);
  return { snapshot: snap, fetch };
}

/** Cheap existence probe (HEAD): resolves project + adapter + origin ref only; builds no snapshot, fetches nothing. Throws StorybookError(404). */
export async function probeProject(projectKey, deps = {}) {
  const project = String(projectKey ?? "").trim().toLowerCase();
  const proj = await (deps.resolveProject ?? resolveProject)(project, deps);
  if (!proj) throw new StorybookError(404, `unknown storybook project: ${project}`);
  assertAdapter(proj.adapter);
  try {
    await resolveRef(proj.repoPath, `origin/${await defaultBranch(proj.repoPath)}`);
  } catch (e) {
    console.warn(`[storybook] ${project}: probe cannot resolve origin default branch: ${String(e?.message ?? e).slice(0, 300)}`);
    throw new StorybookError(404, `storybook unavailable for ${project}: ref not resolvable`);
  }
  return true;
}

/** Like buildSnapshot but also returns the fetch outcome: {snapshot, fetch:{fetched,nextFetchAt,skipped,fetchedAt}|null}. */
export async function buildSnapshotDetailed(projectKey, { refresh = false, ref, ...deps } = {}) {
  const project = String(projectKey ?? "").trim().toLowerCase();
  const flightKey = `${project}\0${typeof ref === "string" ? ref : ""}`;
  for (;;) {
    const running = inflight.get(flightKey);
    if (!running) break;
    // A plain read joins any running build. A refresh joins only another refresh (its fetch already ran); otherwise it waits
    // for the plain build to settle and re-checks, so it always ends up running (or joining) a fetchRepo.
    if (!refresh || running.refresh) return running.promise;
    await running.promise.catch(() => {});
  }
  const promise = buildOnce(project, { refresh, ref, deps }).finally(() => { if (inflight.get(flightKey)?.promise === promise) inflight.delete(flightKey); });
  inflight.set(flightKey, { promise, refresh });
  return promise;
}

/** The SB1 snapshot at origin/<default> with findings filled. refresh=true runs the rate-limited fetch first. */
export async function buildSnapshot(projectKey, opts = {}) {
  return (await buildSnapshotDetailed(projectKey, opts)).snapshot;
}

/** `[STORYBOOK] sha=<short> #1=n #2=n ... total=n` (only check ids present, in numeric order). */
export function summaryLine(snap) {
  const counts = new Map();
  for (const f of snap.findings ?? []) counts.set(f.check, (counts.get(f.check) ?? 0) + 1);
  const ids = [...counts.keys()].sort((a, b) => Number(String(a).replace(/\D/g, "")) - Number(String(b).replace(/\D/g, "")));
  const parts = ids.map((id) => `${id}=${counts.get(id)}`);
  return `[STORYBOOK] sha=${String(snap.sha).slice(0, 8)} ${parts.length ? parts.join(" ") + " " : ""}total=${(snap.findings ?? []).length}`;
}

/** `[STORYBOOK] signals coverage=n integrity=n cohesion=n signoff=n`, or "" when the snapshot has no audit findings. */
export function auditLine(snap) {
  if (!Array.isArray(snap.audit)) return "";
  const counts = {};
  for (const s of SIGNALS) counts[s] = 0;
  for (const f of snap.audit) if (Object.hasOwn(counts, f?.signal)) counts[f.signal]++;
  return `[STORYBOOK] signals ${SIGNALS.map((s) => `${s}=${counts[s]}`).join(" ")}`;
}

const CHANGES_RE = /^\/api\/storybook\/([A-Za-z0-9._-]{1,64})\/changes(\/seen)?\/?$/;
const SUGGESTIONS_RE = /^\/api\/storybook\/([A-Za-z0-9._-]{1,64})\/suggestions(\/dismiss)?\/?$/;
const CHECKS_RE = /^\/api\/storybook\/([A-Za-z0-9._-]{1,64})\/checks\/(dismissals|dismiss|send-to-lane|reset-damaged)\/?$/;

const sendJson = (res, status, body) => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
};

function readBody(req, max = 4096) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on("data", (c) => { n += c.length; if (n > max) { reject(new StorybookError(413, "body too large")); req.destroy?.(); } else parts.push(c); });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
}

/** V8: GET .../changes = new/changed/gone vs the owner's last-seen session; POST .../changes/seen {sha} = "I've seen up to sha X" (explicit, never automatic). */
function handleChangesRoute(req, res, project, isSeen, deps) {
  const storeOpts = { home: deps.seenHome };
  const fail = (e) => {
    if (e instanceof StorybookError) return sendJson(res, e.status, { error: e.message });
    console.warn(`[storybook] ${project} changes: ${e?.message ?? e}`);
    sendJson(res, 500, { error: "storybook changes failed; see the server log" });
  };
  if (req.method !== (isSeen ? "POST" : "GET")) { res.setHeader("allow", isSeen ? "POST" : "GET"); sendJson(res, 405, { error: "method not allowed" }); return true; }
  const key = project.toLowerCase();
  (async () => {
    const snap = await buildSnapshot(key, deps);
    if (!isSeen) return sendJson(res, 200, diffChanges(readSeen(key, storeOpts), snap));
    let want = "";
    try { want = String(JSON.parse((await readBody(req)) || "{}")?.sha ?? "").trim().toLowerCase(); } catch (e) { if (e instanceof StorybookError) throw e; throw new StorybookError(400, "body must be JSON {sha}"); }
    if (!/^[0-9a-f]{7,40}$/.test(want)) throw new StorybookError(400, "sha required (7-40 hex)");
    if (!snap.sha.toLowerCase().startsWith(want)) throw new StorybookError(409, `Storybook moved to ${String(snap.sha).slice(0, 8)}; reload before marking seen`);
    const rec = seenRecord(snap);
    writeSeen(key, rec, storeOpts);
    sendJson(res, 200, { ok: true, sha: rec.sha, at: rec.at, total: rec.total });
  })().catch(fail);
  return true;
}

/** V13a: GET/POST .../suggestions (AI pre-review notes, VS-side only) and POST .../suggestions/dismiss (owner-only). */
function handleSuggestionsRoute(req, res, project, isDismiss, deps) {
  const storeOpts = { home: deps.suggestionsHome ?? deps.seenHome };
  const allowed = isDismiss ? ["POST"] : ["GET", "POST"];
  if (!allowed.includes(req.method)) { res.setHeader("allow", allowed.join(", ")); sendJson(res, 405, { error: "method not allowed" }); return true; }
  const key = project.toLowerCase();
  (async () => {
    const proj = await (deps.resolveProject ?? resolveProject)(key, deps);
    if (!proj) throw new StorybookError(404, `unknown storybook project: ${project}`);
    if (req.method === "GET") {
      const data = readSuggestions(key, storeOpts);
      const dismissed = readDismissed(key, storeOpts);
      return sendJson(res, 200, data ? { exists: true, ...data, dismissed } : { exists: false, suggestions: [], dismissed });
    }
    const caller = deps.caller;
    if (isDismiss) {
      if (caller?.kind === "agent") throw new StorybookError(403, `agent ${caller.id} may not dismiss storybook suggestions (owner-only)`);
      const body = await readJsonBody(req, 16384);
      const dismissed = updateDismissed(key, body?.key, { undo: Boolean(body?.undo), ...storeOpts });
      return sendJson(res, 200, { ok: true, dismissed });
    }
    if (caller?.kind === "agent") {
      if (caller.role !== "lead" && caller.role !== "brainstorm" && !caller.overlord) {
        throw new StorybookError(403, `agent ${caller.id} (${caller.role}) may not import storybook suggestions (lead or Buddy only)`);
      }
      const ownTeam = String(caller.team ?? "").trim().toLowerCase();
      if (!ownTeam) {
        throw new StorybookError(403, `storybook suggestions: ${caller.id} has no Squad; an agent writes only its own Squad's suggestions`);
      }
      if (ownTeam !== key) {
        throw new StorybookError(403, `storybook suggestions: ${caller.id} is in Squad "${ownTeam}", not "${key}"; an agent writes only its own Squad's suggestions`);
      }
    }
    const body = await readJsonBody(req, MARKS_BODY_MAX);
    const { data } = writeSuggestions(key, body, storeOpts);
    return sendJson(res, 200, { ok: true, project: data.project, count: data.suggestions.length, judge: data.judge, efiSha: data.efiSha, createdAt: data.createdAt });
  })().catch((e) => {
    const status = Number.isInteger(e?.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (status >= 500) console.warn(`[storybook] ${project} suggestions: ${e?.message ?? e}`);
    sendJson(res, status, { error: status >= 500 ? "storybook suggestions failed; see the server log" : String(e?.message ?? e) });
  });
  return true;
}

/** B2: GET .../checks/dismissals, POST .../checks/dismiss (owner-only), POST .../checks/send-to-lane (owner-only). */
function handleChecksRoute(req, res, project, action, deps) {
  const storeOpts = { home: deps.dismissalsHome ?? deps.suggestionsHome ?? deps.seenHome };
  const method = action === "dismissals" ? "GET" : "POST";
  if (req.method !== method) {
    res.setHeader("allow", method);
    sendJson(res, 405, { error: "method not allowed" });
    return true;
  }
  const key = project.toLowerCase();
  (async () => {
    const proj = await (deps.resolveProject ?? resolveProject)(key, deps);
    if (!proj) throw new StorybookError(404, `unknown storybook project: ${project}`);
    if (action === "dismissals") {
      const state = readCheckDismissals(key, storeOpts);
      return sendJson(res, 200, {
        exists: state.exists,
        damaged: state.damaged,
        error: state.error,
        dismissals: state.dismissals,
      });
    }
    if (deps.caller?.kind !== "owner") {
      throw new StorybookError(403, "owner-only");
    }
    const body = await readJsonBody(req, 16384, { rejectForbiddenKeys: true });
    if (action === "dismiss") {
      const out = updateCheckDismissal(key, {
        id: body?.id,
        reason: body?.reason,
        undo: Boolean(body?.undo),
        by: "owner",
      }, storeOpts);
      return sendJson(res, 200, out);
    }
    if (action === "reset-damaged") {
      const out = resetDamagedCheckDismissals(key, storeOpts);
      return sendJson(res, 200, out);
    }
    // send-to-lane: reuse addStorybookInboxCard and verify the finding against the project snapshot
    const laneId = typeof body?.laneId === "string" ? body.laneId.trim() : "";
    const findingId = typeof body?.id === "string" ? body.id.trim() : "";
    if (!laneId || laneId.length > 256) throw new StorybookError(400, "laneId required");
    if (!findingId || findingId.length > CHECK_ID_MAX_LEN) throw new StorybookError(400, "finding id required");
    const requestedRef = typeof body?.ref === "string" && body.ref.trim() ? body.ref.trim() : undefined;
    const snap = await buildSnapshot(key, { ...deps, ref: requestedRef });
    const finding = (snap.findings ?? []).find((f) => findingDismissId(f) === findingId);
    if (!finding) throw new StorybookError(404, "unknown finding");
    const origin = ownOrigin(req);
    if (!/^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?$/.test(origin ?? "")) {
      throw new StorybookError(400, "invalid Storybook server origin");
    }
    const url = new URL(`/api/storybook/${encodeURIComponent(key)}`, origin);
    if (requestedRef) url.searchParams.set("ref", requestedRef);
    const subject = finding.entityRef ?? { kind: "check", id: finding.check };
    const location = finding.source?.path
      ? { file: finding.source.path, pointer: finding.source.line != null ? `L${finding.source.line}` : "" }
      : null;
    const handoff = await addStorybookInboxCard({
      project: key,
      laneId,
      subject,
      location,
      deepLink: url.href,
      finding: {
        id: findingId,
        rule: finding.check,
        severity: finding.severity,
        message: finding.msg,
      },
      label: finding.msg,
    }, deps.rootDir);
    return sendJson(res, 200, { ok: true, ...handoff });
  })().catch((e) => {
    const status = Number.isInteger(e?.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (status >= 500) console.warn(`[storybook] ${project} checks/${action}: ${e?.message ?? e}`);
    const payload = { error: status >= 500 ? "storybook check action failed; see the server log" : scrubPaths(String(e?.message ?? e), null) };
    if (typeof e?.code === "string" && e.code) payload.code = e.code;
    sendJson(res, status, payload);
  });
  return true;
}

const PROJECT_RE = /^\/api\/storybook\/([A-Za-z0-9._-]{1,64})(\/refresh)?\/?$/;

/**
 * HTTP handler for GET /api/storybook/:project and POST /api/storybook/:project/refresh. Returns false when the path is
 * not ours. MUST be mounted behind the VS API middleware (serve.mjs `api(req,res,next)`), which owns the auth guard.
 */
export function handleStorybookRoute(req, res, deps = {}) {
  const p = (req.url ?? "").split("?")[0];
  const studio = STUDIO_ROUTE.exec(p);
  if (studio) {
    const [, project, action] = studio;
    const method = ["dismiss", "send-to-lane", "init"].includes(action) ? "POST" : "GET";
    if (req.method !== method) {
      res.setHeader("allow", method);
      sendJson(res, 405, { error: "method not allowed" });
      return true;
    }
    // Paired owner devices resolve to owner too. Never accept an agent or a local read-only caller.
    if (deps.caller?.kind !== "owner") {
      sendJson(res, 403, { error: "owner-only" });
      return true;
    }
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    const key = project.toLowerCase();
    studioRequest({
      key, action, rootDir: deps.rootDir, origin: action === "send-to-lane" ? ownOrigin(req) : null, signal: abort.signal, query: new URL(req.url, "http://local").searchParams,
      resolve: () => resolveProject(key, { ...deps, adapters: { [key]: engineAdapters.studio } }),
      read: () => {
        req.setEncoding?.("utf8"); // preserve characters spanning network chunks
        return readJsonBody(req, 8192);
      },
    }).then(body => {
      if (!abort.signal.aborted) sendJson(res, 200, body);
    }).catch(error => {
      if (abort.signal.aborted) return;
      const status = error.status ?? 500;
      // Path model errors carry the same code as `vs story path --json` (ambiguous-start, missing-target, ...).
      sendJson(res, status, { error: status >= 500 && !error.expose ? "studio unavailable" : error.message, ...(error.pathCode ? { code: error.pathCode } : {}) });
    });
    return true;
  }
  const cm = CHANGES_RE.exec(p);
  if (cm) return handleChangesRoute(req, res, cm[1], Boolean(cm[2]), deps);
  const sm = SUGGESTIONS_RE.exec(p);
  if (sm) return handleSuggestionsRoute(req, res, sm[1], Boolean(sm[2]), deps);
  const ckm = CHECKS_RE.exec(p);
  if (ckm) return handleChecksRoute(req, res, ckm[1], ckm[2], deps);
  const m = PROJECT_RE.exec(p);
  if (!m) return false;
  const send = (status, body) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(body));
  };
  const isRefresh = Boolean(m[2]);
  if (req.method === "HEAD" && !isRefresh) { // probe: status only (Node drops the body for HEAD)
    const quiet = new URL(req.url, "http://local").searchParams.get("probe") === "1";
    probeProject(m[1], deps).then(() => send(200, {}), (e) => {
      if (e instanceof StorybookError) {
        if (quiet && e.status === 404) return send(204, null);
        return send(e.status, { error: e.message });
      }
      console.warn(`[storybook] ${m[1]}: ${e?.message ?? e}`);
      send(500, { error: "storybook probe failed; see the server log" });
    });
    return true;
  }
  if (req.method !== (isRefresh ? "POST" : "GET")) { res.setHeader("allow", isRefresh ? "POST" : "GET, HEAD"); send(405, { error: "method not allowed" }); return true; }
  const refParams = new URL(req.url, "http://local").searchParams.getAll("ref");
  if (refParams.length > 1) { send(400, { error: "only one ref query parameter is allowed" }); return true; }
  const requestedRef = refParams.length === 1 && refParams[0] !== "" ? refParams[0] : undefined;
  buildSnapshotDetailed(m[1], { refresh: isRefresh, ref: requestedRef, ...deps }).then(
    ({ snapshot, fetch }) => send(200, isRefresh ? { ...snapshot, fetched: fetch?.fetched ?? false, nextFetchAt: fetch?.nextFetchAt ?? null } : snapshot),
    (e) => {
      if (e instanceof StorybookError) return send(e.status, { error: e.message });
      console.warn(`[storybook] ${m[1]}: ${e?.message ?? e}`);
      send(500, { error: "storybook build failed; see the server log" });
    },
  );
  return true;
}

// ── V6 owner marks: GET/POST /api/storybook/:p/marks, POST .../commit, .../apply-preview, .../apply, .../dismiss-stale ──
const MARKS_RE = /^\/api\/storybook\/([A-Za-z0-9._-]{1,64})\/marks(\/(?:commit|apply-preview|apply|dismiss-stale))?\/?$/;
const AUTHOR_RE = /^\/api\/storybook\/([A-Za-z0-9._-]{1,64})\/author\/?$/;
const MARKS_BODY_MAX = 2 * 1024 * 1024;
const AUTHOR_BODY_MAX = 64 * 1024;
const marksApis = new Map(); // repoPath -> marksFor(repo)
const authorApis = new Map(); // repoPath -> authorFor(repo)

function readJsonBody(req, limit = MARKS_BODY_MAX, { rejectForbiddenKeys = false } = {}) {
  const parse = (raw) => {
    const clean = String(raw || "{}").replace(/^﻿/, "");
    return JSON.parse(clean, rejectForbiddenKeys ? (k, v) => {
      if (k === "__proto__" || k === "prototype" || k === "constructor") {
        throw new StorybookError(400, `forbidden key "${k}"`);
      }
      return v;
    } : undefined);
  };
  return new Promise((ok, fail) => {
    if (req.body !== undefined) {
      try {
        ok(typeof req.body === "string" ? parse(req.body) : req.body);
      } catch (e) {
        fail(e instanceof StorybookError ? e : new StorybookError(400, "bad json"));
      }
      return;
    }
    let body = "", size = 0, done = false;
    req.on("data", (c) => { if (done) return; size += Buffer.byteLength(c); if (size > limit) { done = true; fail(new StorybookError(413, "payload too large")); return; } body += c; });
    req.on("end", () => { if (done) return; try { ok(parse(body)); } catch (e) { fail(e instanceof StorybookError ? e : new StorybookError(400, "bad json")); } });
    req.on("error", fail);
  });
}

// An unquoted absolute path (POSIX /a/b, Windows C:\a or C:/a, UNC \\host\share) not glued to a word, `~` or a placeholder.
const BARE_HOST_PATH = /(?<![\w~.<>/\\-])(?:[A-Za-z]:[\\/]|\\\\|\/(?=[^\s/]))[^\s'"<>]*/g;
/** Both slash spellings of a host path (git prints C:/x on Windows where env vars hold C:\x), longest first. */
const spellings = (p) => [...new Set([p, p.replace(/\\/g, "/"), p.replace(/\//g, "\\")])].filter((x) => x.length > 1).sort((a, b) => b.length - a.length);
/**
 * No host paths in a response: the repo path, VIBESQUAD_HOME and the home dir become placeholders (either slash style),
 * then any other quoted or bare absolute path becomes <path> (QUOTED_HOST_PATH is the git-stderr masking of team-worktrees).
 */
export function scrubPaths(msg, repoPath, env = process.env) {
  let s = String(msg ?? "");
  const named = [[repoPath, "<repo>"], [env.VIBESQUAD_HOME, "<vs-home>"], [env.HOME, "~"], [env.USERPROFILE, "~"]];
  for (const [p, ph] of named) if (p) for (const v of spellings(String(p).replace(/[\\/]+$/, ""))) s = s.split(v).join(ph);
  return s.replace(QUOTED_HOST_PATH, "'<path>'").replace(BARE_HOST_PATH, "<path>");
}

/**
 * HTTP handler for the V6 marks routes. Returns false when the path is not ours. Owner writes (POST) go through the same
 * VS API guard as /refresh (mounted behind it in vibesquad-api.mjs; agents are not on the write allowlist).
 * deps.marksFor(repoPath) is injectable for tests.
 */
export function handleStorybookMarksRoute(req, res, deps = {}) {
  const p = (req.url ?? "").split("?")[0];
  const m = MARKS_RE.exec(p);
  if (!m) return false;
  const send = (status, body) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(body));
  };
  const sub = m[2] ?? "";
  const allowed = sub ? ["POST"] : ["GET", "POST"];
  if (!allowed.includes(req.method)) { res.setHeader("allow", allowed.join(", ")); send(405, { error: "method not allowed" }); return true; }
  let repoPath = null;
  (async () => {
    const proj = await resolveProject(m[1], deps);
    if (!proj) throw new StorybookError(404, `unknown storybook project: ${m[1]}`);
    repoPath = proj.repoPath;
    const { marksFor } = await import("./marks.mjs");
    const make = deps.marksFor ?? marksFor;
    const allowedGitRoots = await resolveAllowedGitRoots(deps.rootDir, deps.allowedGitRoots);
    let api = marksApis.get(repoPath);
    if (!api || deps.marksFor) { api = make(repoPath, { allowedGitRoots }); if (!deps.marksFor) marksApis.set(repoPath, api); }
    if (req.method === "GET") {
      const out = await api.get();
      return out?.autoCommitError ? { ...out, autoCommitError: scrubPaths(out.autoCommitError, repoPath) } : out;
    }
    if (sub === "/commit") return api.commit();
    if (sub === "/apply-preview") return api.previewApply();
    if (sub === "/apply") {
      const body = await readJsonBody(req, 16384);
      return api.apply(body?.digest);
    }
    if (sub === "/dismiss-stale") {
      const body = await readJsonBody(req, 16384);
      return api.dismissStale(body);
    }
    const body = await readJsonBody(req);
    return api.set(body?.marks);
  })().then((out) => send(200, out), (e) => {
    const status = Number.isInteger(e?.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (status >= 500) console.warn(`[storybook] marks ${m[1]}: ${e?.message ?? e}`);
    const payload = { error: scrubPaths(e?.message ?? e, repoPath) };
    if (typeof e?.details === "string" && e.details) payload.details = scrubPaths(e.details, repoPath);
    send(status, payload);
  });
  return true;
}

/**
 * HTTP handler for owner-only authoring mutations: POST /api/storybook/:project/author.
 * Always requires deps.caller?.kind === "owner" (non-owner -> 403). Writes only to the linked review worktree.
 */
export function handleStorybookAuthorRoute(req, res, deps = {}) {
  const p = (req.url ?? "").split("?")[0];
  const m = AUTHOR_RE.exec(p);
  if (!m) return false;
  const send = (status, body) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(body));
  };
  if (req.method !== "POST") {
    res.setHeader("allow", "POST");
    send(405, { error: "method not allowed" });
    return true;
  }
  if (deps.caller?.kind !== "owner") {
    send(403, { error: "owner-only" });
    return true;
  }
  let repoPath = null;
  (async () => {
    const proj = await resolveProject(m[1], deps);
    if (!proj) throw new StorybookError(404, `unknown storybook project: ${m[1]}`);
    repoPath = proj.repoPath;
    const { authorFor } = await import("./author.mjs");
    const make = deps.authorFor ?? authorFor;
    const allowedGitRoots = await resolveAllowedGitRoots(deps.rootDir, deps.allowedGitRoots);
    let api = authorApis.get(repoPath);
    if (!api || deps.authorFor) {
      api = make(repoPath, { allowedGitRoots });
      if (!deps.authorFor) authorApis.set(repoPath, api);
    }
    const body = await readJsonBody(req, AUTHOR_BODY_MAX, { rejectForbiddenKeys: true });
    return api.mutate(body);
  })().then((out) => send(200, out), (e) => {
    const status = Number.isInteger(e?.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (status >= 500) console.warn(`[storybook] author ${m[1]}: ${e?.message ?? e}`);
    send(status, { error: scrubPaths(e?.message ?? e, repoPath) });
  });
  return true;
}

// ── Obsidian vault round trip: GET /vault, POST /vault/seed, POST /vault/apply, POST /vault/undo ──
const VAULT_RE = /^\/api\/storybook\/([A-Za-z0-9._-]{1,64})\/vault(\/(?:seed|apply|undo))?\/?$/;
const VAULT_BODY_MAX = 256 * 1024;

/**
 * HTTP handler for Storybook Obsidian vault routes. Returns false when the path is not ours.
 * Writes (seed, apply, undo) are strictly owner-only (deps.caller?.kind === "owner" -> 403 otherwise).
 */
export function handleStorybookVaultRoute(req, res, deps = {}) {
  const p = (req.url ?? "").split("?")[0];
  const m = VAULT_RE.exec(p);
  if (!m) return false;
  const send = (status, body) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(body));
  };
  const sub = m[2] ?? "";
  const allowed = sub ? ["POST"] : ["GET"];
  if (!allowed.includes(req.method)) {
    res.setHeader("allow", allowed.join(", "));
    send(405, { error: "method not allowed" });
    return true;
  }
  if (sub && deps.caller?.kind !== "owner") {
    send(403, { error: "owner-only" });
    return true;
  }
  const key = m[1].toLowerCase();
  let repoPath = null;
  (async () => {
    const proj = await (deps.resolveProject ?? resolveProject)(key, deps);
    if (!proj) throw new StorybookError(404, `unknown storybook project: ${m[1]}`);
    repoPath = proj.repoPath;
    const allowedGitRoots = await resolveAllowedGitRoots(deps.rootDir, deps.allowedGitRoots);
    const { applyVaultChanges, getVaultStatus, resolveVaultConfig, seedVaultBaseline, undoVaultApply } = await import("./vault.mjs");
    const vaultOpts = {
      repoPath,
      home: deps.vaultHome ?? deps.seenHome,
      rootDir: deps.rootDir,
      teams: deps.teams,
      settings: deps.settings,
      vaultConfig: deps.vaultConfig,
      allowedGitRoots,
      ...(deps.execFileFn ? { execFileFn: deps.execFileFn } : {}),
      ...(deps.readVaultFn ? { readVaultFn: deps.readVaultFn } : {}),
      ...(deps.marksOpts ? { marksOpts: deps.marksOpts } : {}),
      ...(deps.now ? { now: deps.now() } : {}),
    };
    if (!sub) return getVaultStatus(key, vaultOpts);
    const body = await readJsonBody(req, VAULT_BODY_MAX, { rejectForbiddenKeys: true });
    if (sub === "/seed") {
      if (body?.path !== undefined) {
        throw new StorybookError(400, "path cannot be provided in request; configure baselinePath or a local vault path on the server");
      }
      const cfg = await resolveVaultConfig(key, vaultOpts);
      if (!cfg) {
        throw new StorybookError(404, "Vault is not configured for this project.");
      }
      const seedSource = cfg.baselinePath ?? (cfg.transport === "local" ? cfg.path : null);
      if (!seedSource) {
        throw new StorybookError(400, "No baselinePath configured for this remote vault.");
      }
      return seedVaultBaseline(key, seedSource, {
        home: vaultOpts.home,
        formatId: cfg.format || "export-v1",
        baseRef: typeof body?.baseRef === "string" ? body.baseRef : null,
        baseSha: typeof body?.baseSha === "string" ? body.baseSha : null,
      });
    }
    if (sub === "/apply") return applyVaultChanges(key, body, vaultOpts);
    return undoVaultApply(key, vaultOpts);
  })().then((out) => send(200, out), (e) => {
    const status = Number.isInteger(e?.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (status >= 500) console.warn(`[storybook] vault ${m[1]}: ${e?.message ?? e}`);
    const payload = { error: scrubPaths(e?.message ?? e, repoPath) };
    if (typeof e?.details === "string" && e.details) payload.details = scrubPaths(e.details, repoPath);
    if (typeof e?.code === "string" && e.code) payload.code = e.code;
    if (Array.isArray(e?.changedIds)) payload.changedIds = e.changedIds;
    if (Array.isArray(e?.changedItems)) {
      payload.changedItems = e.changedItems.map((it) => ({
        id: String(it.id ?? ""),
        label: scrubPaths(it.label ?? "", repoPath),
        reason: scrubPaths(it.reason ?? "", repoPath),
      }));
    }
    send(status, payload);
  });
  return true;
}
