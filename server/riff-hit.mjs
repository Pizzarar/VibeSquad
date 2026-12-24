// Riff-and-Return R1 (@pto, docs/lanes/playtest-overlay/PLAN_RIFF_RETURN_1219.md): a filed tester report also files an open
// TS7 preview hit (server/preview-hits.mjs addHit). The `meta` block follows docs/PLAN_ONE_CHAT_TRY_SHIP.md "Shared hit format";
// addHit ignores it until TS7b (@sch) lands, so it is passed through and starts persisting then. Never throws.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { addHit } from "./preview-hits.mjs";
import { checkRef } from "./preview-safe.mjs";

const SHA = /^[0-9a-f]{7,40}$/i;
const VERSION_ID = /^pv_[a-z0-9_-]{6,32}$/;
const PROJECT_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const RIFF_BUCKETS = Object.freeze(["keep", "change", "next"]);
const ENCOUNTER_ID = /^[a-z0-9_-]{1,120}$/i;
const BUILD_ID = /^[A-Za-z0-9._-]{1,64}$/;

let addHitImpl = addHit;
/** Test seam: swap the addHit used by fileRiffHit; call with no argument to restore the real one. */
export function _setRiffAddHit(fn) { addHitImpl = typeof fn === "function" ? fn : addHit; }

export const sanitizeBucket = (v) => (RIFF_BUCKETS.includes(v) ? v : undefined);
export const sanitizeBuildId = (v) => (typeof v === "string" && BUILD_ID.test(v.trim()) ? v.trim() : undefined);

/** versionId -> { commit, branch } from the playable-versions store (the U1 lookup's data), or null. */
export async function versionCommit(home, project, versionId, { anyStatus = false } = {}) {
  if (typeof project !== "string" || typeof versionId !== "string" || !PROJECT_SLUG.test(project) || !VERSION_ID.test(versionId)) return null;
  try {
    const data = JSON.parse(await readFile(join(home, "playable-versions", project, "versions.json"), "utf8"));
    const v = Array.isArray(data?.versions) ? data.versions.find((x) => x?.versionId === versionId) : null;
    return v && (anyStatus || v.status === "ready") && typeof v.commit === "string" && SHA.test(v.commit) ? { commit: v.commit, branch: typeof v.branch === "string" ? v.branch : null } : null;
  } catch {
    return null;
  }
}

const s = (v, max) => (typeof v === "string" && v.trim() ? v.slice(0, max) : undefined);

/** The capped, strings-only meta for a hit. `tel` is the sanitized report telemetry. */
export function buildHitMeta({ reportId, tel, screenshotRef = null }) {
  const meta = { origin: "tester-report" };
  const put = (k, v) => { if (v !== undefined) meta[k] = v; };
  put("reportId", s(reportId, 64));
  put("versionId", typeof tel.versionId === "string" && VERSION_ID.test(tel.versionId) ? tel.versionId : undefined);
  put("scene", s(tel.scene, 300));
  if (Array.isArray(tel.recentActions) && tel.recentActions.length) {
    meta.recentActions = tel.recentActions.slice(-10).map((a) => `${String(a.action).slice(0, 64)}@${a.t}`);
  }
  put("screenshotRef", s(screenshotRef, 200));
  put("intent", tel.intent === "note" || tel.intent === "apply" ? tel.intent : undefined);
  put("buildId", sanitizeBuildId(tel.buildId));
  put("bucket", sanitizeBucket(tel.bucket));
  const enc = typeof tel.encounterId === "string" && ENCOUNTER_ID.test(tel.encounterId) ? tel.encounterId : undefined;
  if (meta.scene) meta.bookmark = { scene: meta.scene, ...(enc ? { encounterId: enc } : {}) };
  return meta;
}

/**
 * File an open hit for a filed report. sha comes from versionId -> commit, else a hex buildHash; unknown sha -> no hit.
 * Resolves { hit } | { skipped } | { error }; never rejects, so a hit failure can never fail the report.
 */
export async function fileRiffHit({ home, project, text, tel, card, shot, submittedVersionId = null }) {
  try {
    const found = typeof tel.versionId === "string" ? await versionCommit(home, project, tel.versionId) : null;
    const hasHash = typeof tel.buildHash === "string" && SHA.test(tel.buildHash);
    const agree = (c) => c.toLowerCase().startsWith(tel.buildHash.toLowerCase()) || tel.buildHash.toLowerCase().startsWith(c.toLowerCase());
    // A submitted version (even one the resolver dropped for disagreeing) whose commit conflicts with buildHash suppresses the hit.
    const submitted = typeof submittedVersionId === "string" && submittedVersionId !== tel.versionId ? await versionCommit(home, project, submittedVersionId, { anyStatus: true }) : null;
    if (submitted && hasHash && !agree(submitted.commit)) return { skipped: "sha-mismatch" };
    // A submitted version whose commit disagrees with the report's buildHash would attribute the hit to another build.
    if (found && hasHash && !agree(found.commit)) return { skipped: "sha-mismatch" };
    const sha = found?.commit ?? (hasHash ? tel.buildHash : null);
    if (!sha) return { skipped: "no-sha" };
    // A build replaced while the owner still had it open is no longer ready, but it was still that branch.
    let ref = found?.branch ?? (hasHash ? submitted?.branch : null) ?? "master";
    try { checkRef(ref); } catch { ref = "master"; }
    const meta = buildHitMeta({ reportId: card.id, tel, screenshotRef: shot ? `inbox:${card.id}` : null });
    const hit = await addHitImpl({ project, ref, sha, text: String(text).slice(0, 4000), repro: null, home, meta });
    return { hit };
  } catch (e) {
    return { error: String(e?.message ?? e).slice(0, 200) };
  }
}
