import { randomBytes } from "node:crypto";
import { fail, isPlainObject, isValidEvidenceId, isValidObjectRef, recordStore } from "./playable-store.mjs";
import { getVersion, isValidVersionId, protectVersion, unprotectVersion } from "./playable-versions.mjs";

export { isValidEvidenceId } from "./playable-store.mjs";

export const EVIDENCE_KINDS = Object.freeze(["capture", "recording", "playable", "repro"]);
export const EVIDENCE_DOMAINS = Object.freeze({
  appearance: "capture", motion: "recording", interaction: "playable", "technical-failure": "repro",
});
export const EVIDENCE_FIDELITY = Object.freeze(["placeholder", "draft-sample", "production"]);
export const ALTERNATIVE_MODES = Object.freeze(["shared-parameterized", "dual-build"]);
export const DUAL_BUILD_COST_THRESHOLD = 1 / 3;

export function recommendedEvidenceKind(domain) {
  return typeof domain === "string" && Object.hasOwn(EVIDENCE_DOMAINS, domain) ? EVIDENCE_DOMAINS[domain] : null;
}

const statuses = ["active", "pruned"];
const { readStore, changeStore } = recordStore("evidence", e =>
  isValidEvidenceId(e.evidenceId) && EVIDENCE_KINDS.includes(e.kind) && statuses.includes(e.status)
  && (e.versionId === null || isValidVersionId(e.versionId))
  && Array.isArray(e.protectedBy) && e.protectedBy.every(ref => typeof ref === "string" && ref.trim()));

function findEvidence(records, id) {
  if (!isValidEvidenceId(id)) fail("INVALID_EVIDENCE_ID", "Invalid evidenceId");
  return records.find(e => e.evidenceId === id) ?? null;
}

function checkFields({ kind, domain, objectRef, versionId, promiseRef, fidelity, status }) {
  if (kind !== undefined && !EVIDENCE_KINDS.includes(kind)) fail("INVALID_KIND", "Invalid evidence kind");
  if (domain != null && !recommendedEvidenceKind(domain)) fail("INVALID_DOMAIN", "Invalid evidence domain");
  if (objectRef != null && !isValidObjectRef(objectRef)) fail("INVALID_OBJECT_REF", "Invalid objectRef");
  if (versionId != null && !isValidVersionId(versionId)) fail("INVALID_VERSION_ID", "Invalid versionId");
  if (promiseRef != null && !isValidObjectRef(promiseRef)) fail("INVALID_PROMISE_REF", "Invalid promiseRef");
  if (fidelity !== undefined && !EVIDENCE_FIDELITY.includes(fidelity)) fail("INVALID_FIDELITY", "Invalid fidelity");
  if (status !== undefined && !statuses.includes(status)) fail("INVALID_STATUS", "Invalid evidence status");
}

function checkAlternative(mode, auth) {
  if (!ALTERNATIVE_MODES.includes(mode)) fail("INVALID_ALTERNATIVE_MODE", "Invalid alternative mode");
  if (mode === "shared-parameterized" && auth === null) return null;
  if (!isPlainObject(auth)) fail("DUAL_BUILD_UNAUTHORIZED", "Expected dualBuildAuth object");
  // Snapshot the authorization before waiting for the store lock.
  const copy = { ...auth };
  if (mode === "dual-build") {
    const { experiential, highReversalCost, authorizedBy, incrementalCostRatio, overrideReason } = copy;
    if (experiential !== true || highReversalCost !== true || authorizedBy !== "owner"
      || !Number.isFinite(incrementalCostRatio) || incrementalCostRatio < 0) {
      fail("DUAL_BUILD_UNAUTHORIZED", "Dual builds require owner authorization and a valid cost ratio");
    }
    if (incrementalCostRatio > DUAL_BUILD_COST_THRESHOLD && !(typeof overrideReason === "string" && overrideReason.trim())) {
      fail("DUAL_BUILD_COST_EXCEEDED", "Owner override reason required above the dual-build threshold");
    }
  }
  return copy;
}

export async function registerEvidence(input, options) {
  const { project, kind = null, evidenceId, domain = null, objectRef = null, versionId = null,
    uri = null, summary = null, fidelity = "placeholder", draftSampleCap = null, promiseRef = null,
    artBudgetId = null, alternativeMode = "shared-parameterized", dualBuildAuth = null,
    contextRef = null, createdBy = null, meta = {}, allowDomainMismatch = false } = input ?? {};
  checkFields({ kind, domain, objectRef, versionId, promiseRef, fidelity });
  if (evidenceId !== undefined && !isValidEvidenceId(evidenceId)) fail("INVALID_EVIDENCE_ID", "Invalid evidenceId");
  if (contextRef !== null && !isValidObjectRef(contextRef)) fail("INVALID_CONTEXT_REF", "Invalid contextRef");
  for (const field of [uri, summary, artBudgetId, createdBy]) {
    if (field !== null && typeof field !== "string") fail("INVALID_FIELD", "Expected string or null");
  }
  if (!isPlainObject(meta)) fail("INVALID_META", "Expected a plain metadata object");
  const expected = recommendedEvidenceKind(domain);
  if (expected && expected !== kind && allowDomainMismatch !== true) {
    fail("EVIDENCE_DOMAIN_MISMATCH", "Expected " + expected + " for " + domain);
  }
  if (draftSampleCap !== null && (!Number.isInteger(draftSampleCap) || draftSampleCap <= 0)) {
    fail("INVALID_DRAFT_SAMPLE_CAP", "Expected a positive integer draftSampleCap");
  }
  const auth = checkAlternative(alternativeMode, dualBuildAuth);

  return changeStore(project, options, (records, commit, opts) => {
    if (versionId !== null) {
      const version = getVersion(project, versionId, opts);
      if (!version) fail("VERSION_NOT_FOUND", "Unknown versionId");
      if (version.status !== "ready") fail("VERSION_NOT_READY", "Version is " + version.status);
    }
    const now = Date.now();
    let id = evidenceId;
    if (id === undefined) {
      do {
        id = `evd_${now.toString(36)}_${randomBytes(3).toString("hex")}`;
      } while (findEvidence(records, id));
    } else if (findEvidence(records, id)) {
      fail("DUPLICATE_EVIDENCE_ID", "EvidenceId already registered");
    }
    const record = {
      evidenceId: id, project, kind, domain, objectRef, versionId, uri, summary, fidelity, draftSampleCap,
      promiseRef, artBudgetId, alternativeMode, dualBuildAuth: auth, contextRef, protectedBy: [], status: "active",
      createdAt: new Date(now).toISOString(), createdBy, meta,
    };
    if (expected && expected !== kind) {
      record.domainMismatch = { expected, actual: kind, reason: "Explicit domain mismatch allowed" };
    }
    // @Dra seat fix M3: a caller's last word at the commit boundary (inside the lock, after any wait for it). A throw commits nothing.
    if (typeof options?.beforeCommit === "function") options.beforeCommit();
    records.push(record);
    commit();
    return record;
  });
}

export function getEvidence(project, evidenceId, opts) {
  return findEvidence(readStore(project, opts), evidenceId);
}

export function isProtectedEvidence(record) {
  return (record.protectedBy?.length ?? 0) > 0;
}

export function listEvidence(project, filters = {}, opts) {
  checkFields(filters);
  const fields = ["kind", "domain", "objectRef", "versionId", "promiseRef", "fidelity", "status"];
  return readStore(project, opts).filter(e =>
    (!filters.protectedOnly || isProtectedEvidence(e)) &&
    fields.every(key => filters[key] === undefined || filters[key] === e[key])
  ).reverse();
}

async function releaseVersion(record, opts, lock) {
  try {
    // Recheck under the version lock too, since contention may outlive the evidence lock.
    lock.assertOwned();
    await unprotectVersion(record.project, record.versionId, "evidence:" + record.evidenceId, opts, lock.assertOwned);
  } catch (error) {
    if (error.code !== "VERSION_NOT_FOUND") throw error;
  }
}

async function rollbackProtection(record, opts, error, lock) {
  if (error.code !== "ELOCKLOST") return releaseVersion(record, opts, lock);
  // A successor may have adopted the same version ref since we lost the outer lock.
  return changeStore(record.project, opts, (records, _commit, _opts, currentLock) => {
    const current = findEvidence(records, record.evidenceId);
    if (current && !isProtectedEvidence(current)) return releaseVersion(record, opts, currentLock);
  });
}

async function changeProtection(project, evidenceId, ref, protect, options) {
  if (typeof ref !== "string" || !ref.trim()) fail("INVALID_REF", "Expected a non-empty protection ref");
  return changeStore(project, options, async (records, commit, opts, lock) => {
    const record = findEvidence(records, evidenceId);
    if (!record) fail("EVIDENCE_NOT_FOUND", "Unknown evidenceId");
    if (record.status !== "active") fail("EVIDENCE_NOT_ACTIVE", "Evidence is " + record.status);
    const refs = new Set(record.protectedBy);
    if (protect) refs.add(ref);
    else refs.delete(ref);
    record.protectedBy = [...refs];

    // Protect before publishing the first ref, release only after publishing the last removal.
    let added = false;
    if (protect && record.versionId) {
      await protectVersion(project, record.versionId, "evidence:" + evidenceId, opts, () => { added = true; });
    }
    try {
      commit();
    } catch (error) {
      if (added) await rollbackProtection(record, opts, error, lock).catch(() => {});
      throw error;
    }
    if (!protect && record.versionId && !refs.size) await releaseVersion(record, opts, lock);
    return record;
  });
}

export function protectEvidence(project, evidenceId, ref, opts) {
  return changeProtection(project, evidenceId, ref, true, opts);
}

export function unprotectEvidence(project, evidenceId, ref, opts) {
  return changeProtection(project, evidenceId, ref, false, opts);
}

export async function pruneEvidence(project, { keepUnprotected = 20, apply = false } = {}, opts) {
  if (!Number.isInteger(keepUnprotected) || keepUnprotected < 0) {
    fail("INVALID_KEEP", "keepUnprotected must be a non-negative integer");
  }
  if (typeof apply !== "boolean") fail("INVALID_APPLY", "apply must be a boolean");

  function prune(records, commit) {
    const pruned = [], keptProtected = [], keptUnprotected = [];
    for (let i = records.length - 1; i >= 0; i--) {
      const record = records[i];
      if (record.status !== "active") continue;
      if (isProtectedEvidence(record)) keptProtected.push(record.evidenceId);
      else if (keptUnprotected.length < keepUnprotected) keptUnprotected.push(record.evidenceId);
      else {
        pruned.push(record.evidenceId);
        if (apply) record.status = "pruned";
      }
    }
    if (apply && pruned.length) commit();
    return { applied: apply, keepUnprotected, pruned, keptUnprotected, keptProtected };
  }

  return apply ? changeStore(project, opts, prune) : prune(readStore(project, opts));
}
