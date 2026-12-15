import { randomBytes } from "node:crypto";
import { fail, isPlainObject, isValidEvidenceId, isValidObjectRef, recordStore } from "./playable-store.mjs";
import { getVersion, isValidVersionId, protectVersion, unprotectVersion } from "./playable-versions.mjs";

export { isValidObjectRef, parseObjectRef } from "./playable-store.mjs";

export const JUDGMENT_KINDS = Object.freeze(["keep", "prefer", "protect", "reject"]);
const statuses = ["active", "superseded", "revoked"];

export function isValidJudgmentId(id) {
  return typeof id === "string" && /^jdg_[a-z0-9_-]{6,32}$/.test(id);
}

function isEvidenceRef(ref) {
  return typeof ref === "string" && ref.startsWith("evidence:") && isValidEvidenceId(ref.slice(9));
}

const { readStore, changeStore } = recordStore("judgments", j => {
  if (j.evidenceRefs === undefined) j.evidenceRefs = [];
  j.contextRef ??= null;
  return isValidJudgmentId(j.judgmentId) && isValidObjectRef(j.objectRef) && isValidVersionId(j.versionId)
    && JUDGMENT_KINDS.includes(j.kind) && statuses.includes(j.status) && ["local", "broad"].includes(j.scope)
    && Array.isArray(j.evidenceRefs) && j.evidenceRefs.every(isEvidenceRef)
    && (j.contextRef === null || isValidObjectRef(j.contextRef));
});

function checkTarget(objectRef, versionId, kind) {
  if (!isValidObjectRef(objectRef)) fail("INVALID_OBJECT_REF", "Invalid objectRef");
  if (!isValidVersionId(versionId)) fail("INVALID_VERSION_ID", "Invalid versionId");
  if (!JUDGMENT_KINDS.includes(kind)) fail("INVALID_KIND", "Invalid judgment kind");
}

function findJudgment(judgments, id) {
  if (!isValidJudgmentId(id)) fail("INVALID_JUDGMENT_ID", "Invalid judgmentId");
  return judgments.find(j => j.judgmentId === id) ?? null;
}

function requireActive(judgments, id) {
  const judgment = findJudgment(judgments, id);
  if (!judgment) fail("JUDGMENT_NOT_FOUND", "Unknown judgmentId");
  if (judgment.status !== "active") fail("JUDGMENT_NOT_ACTIVE", "Judgment is " + judgment.status);
  return judgment;
}

async function releaseProtection(project, judgment, opts) {
  try {
    await unprotectVersion(project, judgment.versionId, "judgment:" + judgment.judgmentId, opts);
  } catch (error) {
    if (error.code !== "VERSION_NOT_FOUND") throw error;
  }
}

export async function recordJudgment(input, options) {
  const { project, objectRef, versionId, kind, scope = "local", note = null,
    preferredOver = [], evidenceRefs = [], contextRef = null, createdBy = null, meta = {} } = input ?? {};
  checkTarget(objectRef, versionId, kind);
  if (scope !== "local") fail("INVALID_SCOPE", "New judgments must be local");
  const preferences = Array.isArray(preferredOver) ? [...preferredOver] : null;
  if (!preferences?.every(isValidVersionId)) {
    fail("INVALID_PREFERRED_OVER", "Expected an array of versionIds");
  }
  const links = Array.isArray(evidenceRefs) ? [...evidenceRefs] : null;
  if (!links?.every(isEvidenceRef)) fail("INVALID_EVIDENCE_REFS", "Expected an array of evidence refs");
  if (contextRef !== null && !isValidObjectRef(contextRef)) fail("INVALID_CONTEXT_REF", "Invalid contextRef");
  for (const field of [note, createdBy]) {
    if (field !== null && typeof field !== "string") fail("INVALID_FIELD", "Expected string or null");
  }
  if (!isPlainObject(meta)) {
    fail("INVALID_META", "Expected a plain metadata object");
  }

  return changeStore(project, options, async (judgments, commit, opts) => {
    const version = getVersion(project, versionId, opts);
    if (!version) fail("VERSION_NOT_FOUND", "Unknown versionId");
    if (version.status !== "ready") fail("VERSION_NOT_READY", "Version is " + version.status);

    const now = Date.now();
    let judgmentId;
    do {
      judgmentId = `jdg_${now.toString(36)}_${randomBytes(3).toString("hex")}`;
    } while (findJudgment(judgments, judgmentId));
    const judgment = {
      judgmentId, project, objectRef, versionId, kind, scope, status: "active", note, preferredOver: preferences,
      evidenceRefs: links, contextRef,
      createdAt: new Date(now).toISOString(), createdBy, supersededBy: null, revokedAt: null, meta,
    };
    const prior = kind === "reject" ? [] : judgments.filter(j => j.objectRef === objectRef && j.kind === kind && j.status === "active");
    for (const old of prior) {
      old.status = "superseded";
      old.supersededBy = judgmentId;
    }
    judgments.push(judgment);

    // Overlap protections across the rename, even when both point to the same version.
    if (kind === "protect") await protectVersion(project, versionId, "judgment:" + judgmentId, opts);
    try {
      commit();
    } catch (error) {
      if (kind === "protect") await releaseProtection(project, judgment, opts).catch(() => {});
      throw error;
    }
    if (kind === "protect") {
      for (const old of prior) await releaseProtection(project, old, opts);
    }
    return judgment;
  });
}

export async function revokeJudgment(project, judgmentId, options) {
  return changeStore(project, options, async (judgments, commit, opts) => {
    const judgment = requireActive(judgments, judgmentId);
    judgment.status = "revoked";
    judgment.revokedAt = new Date().toISOString();
    commit();
    if (judgment.kind === "protect") await releaseProtection(project, judgment, opts);
    return judgment;
  });
}

export async function setJudgmentScope(project, judgmentId, scope, opts) {
  if (scope !== "local" && scope !== "broad") fail("INVALID_SCOPE", "Invalid judgment scope");
  return changeStore(project, opts, (judgments, commit) => {
    const judgment = requireActive(judgments, judgmentId);
    judgment.scope = scope;
    commit();
    return judgment;
  });
}

export function broadenJudgmentScope(project, judgmentId, opts) {
  return setJudgmentScope(project, judgmentId, "broad", opts);
}

export function listJudgments(project, filters = {}, opts) {
  const { objectRef, versionId, kind, status } = filters;
  if (objectRef !== undefined && !isValidObjectRef(objectRef)) fail("INVALID_OBJECT_REF", "Invalid objectRef");
  if (versionId !== undefined && !isValidVersionId(versionId)) fail("INVALID_VERSION_ID", "Invalid versionId");
  if (kind !== undefined && !JUDGMENT_KINDS.includes(kind)) fail("INVALID_KIND", "Invalid judgment kind");
  if (status !== undefined && !statuses.includes(status)) fail("INVALID_STATUS", "Invalid judgment status");
  return readStore(project, opts).filter(j =>
    (objectRef === undefined || j.objectRef === objectRef) &&
    (versionId === undefined || j.versionId === versionId) &&
    (kind === undefined || j.kind === kind) &&
    (status === undefined || j.status === status)
  ).reverse();
}

export function getJudgment(project, judgmentId, opts) {
  return findJudgment(readStore(project, opts), judgmentId);
}

export function getObjectJudgmentSummary(project, objectRef, opts) {
  if (!isValidObjectRef(objectRef)) fail("INVALID_OBJECT_REF", "Invalid objectRef");
  const history = listJudgments(project, { objectRef }, opts);
  const active = { keep: null, prefer: null, protect: null };
  const rejections = [];
  for (const judgment of history) {
    if (judgment.status !== "active") continue;
    if (judgment.kind === "reject") rejections.push(judgment);
    else active[judgment.kind] ??= judgment;
  }
  return { objectRef, active, rejections, history };
}
