import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { updateJsonFileSync } from "./file-lock.mjs";
import { isValidObjectRef } from "./playable-store.mjs";
import { laneArtifactDir } from "./lane-spec.mjs";
import { detectDefaultBranch } from "./team-worktrees.mjs";

export const PROPOSAL_SCHEMA_VERSION = 1;
export const PROPOSAL_STATUSES = Object.freeze(["draft", "open", "accepted", "rejected", "superseded"]);
export const ASSUMPTION_STATUSES = Object.freeze(["unverified", "verified", "invalidated"]);
export const DISSENT_STATUSES = Object.freeze(["open", "addressed", "overruled"]);
export const OWNER_ONLY_PROPOSAL_STATUSES = Object.freeze(["accepted", "rejected"]);
export const OWNER_ONLY_DISSENT_STATUSES = Object.freeze(["overruled"]);
export const PROPOSAL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_PROPOSALS_PER_LANE = 100;
export const MAX_ITEMS_PER_PROPOSAL = 50;
const VERSION_ID_RE = /^pv_[a-z0-9_-]{6,32}$/;
const MAX_CHOICES = 100;
const MAX_REFS = 50;
const MAX_REF_LENGTH = 200;
const UNREADABLE_MESSAGE = "Cannot read PROPOSALS.json";

function fail(message, code = "PROPOSAL_INVALID", statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode, status: statusCode });
}

function checkObject(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`Invalid ${name}`);
}

function checkId(value) {
  if (typeof value !== "string" || !PROPOSAL_ID_RE.test(value)) fail("Invalid record id");
  return value;
}

function text(value, name, max, required = true) {
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
    fail(`${name} must be a ${required ? "non-empty " : ""}string of at most ${max} characters`);
  }
}

function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) fail("Invalid UTC timestamp");
  // Date accepts impossible calendar dates by rolling them into the next month.
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== value.slice(0, 19)) fail("Invalid UTC timestamp");
}

function author(actor) {
  checkObject(actor, "actor");
  if (!["owner", "agent"].includes(actor.kind)) fail("Invalid actor kind");
  if (typeof actor.id !== "string" || !actor.id.trim()) fail("Invalid actor id");
  const result = { kind: actor.kind, id: actor.id.trim() };
  if (actor.role !== undefined) {
    if (typeof actor.role !== "string" || !actor.role.trim()) fail("Invalid actor role");
    result.role = actor.role.trim();
  }
  return result;
}

function checkVersion(value) {
  if (value !== undefined && (typeof value !== "string" || !VERSION_ID_RE.test(value))) fail("Invalid version id");
}

function refs(values) {
  if (!Array.isArray(values) || values.length > MAX_REFS) fail(`Expected at most ${MAX_REFS} refs`);
  const unique = new Set();
  for (const value of values) {
    if (typeof value !== "string" || !/^[^\s:]+:\S.*$/.test(value.trim())) fail("Expected a prefix:value ref");
    const ref = value.trim();
    if (ref.length > MAX_REF_LENGTH) fail(`Each ref must be at most ${MAX_REF_LENGTH} characters`);
    if (ref.startsWith("version:")) checkVersion(ref.slice("version:".length));
    unique.add(ref);
  }
  return [...unique];
}

function checkComparison(item) {
  text(item.label, "label", 200);
  text(item.today, "today", 4000);
  text(item.proposed, "proposed", 4000);
  if (item.impact !== undefined) text(item.impact, "impact", 1000, false);
  checkVersion(item.todayVersionId);
  checkVersion(item.proposedVersionId);
}

function checkAssumption(item) {
  text(item.text, "text", 2000);
  if (!ASSUMPTION_STATUSES.includes(item.status)) fail("Invalid assumption status");
  if (item.evidence !== undefined) text(item.evidence, "evidence", 4000, false);
  checkVersion(item.versionId);
  timestamp(item.updatedAt);
}

function checkDissent(item) {
  author(item.author);
  text(item.position, "position", 1000);
  text(item.rationale, "rationale", 4000);
  if (!DISSENT_STATUSES.includes(item.status)) fail("Invalid dissent status");
  if (item.resolution !== undefined) text(item.resolution, "resolution", 4000, false);
  timestamp(item.createdAt);
  timestamp(item.updatedAt);
}

function checkPromise(promise) {
  checkObject(promise, "promise");
  const { kind, spendingLimit, deadlineAt } = promise;
  checkObject(spendingLimit, "spendingLimit");
  const caps = Object.entries(spendingLimit);
  if (!caps.length) fail("At least one spending limit is required");
  for (const [key, cap] of caps) {
    if (!["maxUnits", "maxTokens", "maxUsd", "maxMinutes"].includes(key) || !Number.isFinite(cap) || cap <= 0) {
      fail("Invalid spending limit");
    }
  }
  if (deadlineAt !== undefined) timestamp(deadlineAt);
  if (kind === "explore") {
    text(promise.curiosity, "curiosity", 1000);
    text(promise.experiment, "experiment", 2000);
    if (promise.acceptanceScene !== undefined) text(promise.acceptanceScene, "acceptanceScene", 2000);
  } else if (kind === "deliver") {
    text(promise.direction, "direction", 2000);
    text(promise.accountableLead, "accountableLead", 128);
    text(promise.acceptanceScene, "acceptanceScene", 2000);
    text(promise.completionCondition, "completionCondition", 2000);
  } else fail("Invalid promise kind");
}

function promiseFrom(input) {
  checkObject(input, "promise");
  const fields = input.kind === "explore" ? ["curiosity", "experiment"] : ["direction", "accountableLead", "completionCondition"];
  const promise = {};
  applyFields(promise, input, [...fields, "acceptanceScene"], ["kind", "deadlineAt", "spendingLimit"]);
  checkPromise(promise);
  promise.spendingLimit = { ...promise.spendingLimit };
  return promise;
}

function checkChoiceFlags(input) {
  if (typeof input.reversible !== "boolean" || typeof input.withinBudget !== "boolean") {
    fail("reversible and withinBudget must be booleans");
  }
  if (!input.reversible || !input.withinBudget) {
    fail("Irreversible or over-budget choices require owner authorization", "CHOICE_REQUIRES_AUTH", 409);
  }
}

function checkChoice(choice) {
  checkChoiceFlags(choice);
  text(choice.summary, "summary", 500);
  text(choice.rationale, "rationale", 2000);
  if (choice.category !== undefined) text(choice.category, "category", 64);
  author(choice.author);
  timestamp(choice.createdAt);
}

function checkRecords(records, max, check) {
  if (!Array.isArray(records) || records.length > max) fail("Invalid record list");
  const seen = new Set();
  for (const record of records) {
    checkObject(record, "record");
    if (seen.has(checkId(record.id))) fail("Duplicate record id");
    seen.add(record.id);
    check(record);
  }
}

function ownerIdentity(actor) {
  const { kind, id } = author(actor);
  if (kind !== "owner") fail("Invalid authorization owner");
  return { kind, id };
}

export const isTargetSha = value => typeof value === "string" && /^(?:[a-f0-9]{7,40}|[a-f0-9]{64})$/i.test(value);

function checkSha(value) {
  if (value !== undefined && !isTargetSha(value)) fail("Invalid target SHA");
}

// Both owner surfaces confirm the revision they actually displayed, under the artifact lock.
function checkBinding(proposal, { revision, targetSha }) {
  if (!Number.isSafeInteger(revision)) fail("Expected an integer revision");
  if (revision !== proposal.revision) fail("Proposal revision changed", "PROPOSAL_REVISION_MISMATCH", 409);
  checkSha(targetSha);
  if (proposal.targetSha && proposal.targetSha !== targetSha?.toLowerCase()) {
    fail("Proposal target changed", "PROPOSAL_SHA_MISMATCH", 409);
  }
}

function bindTarget(proposal, targetSha, advancing = false) {
  if (!targetSha || proposal.targetSha) return;
  if (!advancing && proposal.buildAuthorization?.revision === proposal.revision) {
    fail("Cannot retarget a grant at the same revision", "PROPOSAL_SHA_MISMATCH", 409);
  }
  proposal.targetSha = targetSha.toLowerCase();
}

function checkAuthorization(auth, revision) {
  checkObject(auth, "build authorization");
  if (!Number.isSafeInteger(auth.revision) || auth.revision < 1 || auth.revision > revision) {
    fail("Invalid authorization revision");
  }
  checkSha(auth.targetSha);
  timestamp(auth.authorizedAt);
  ownerIdentity(auth.authorizedBy);
  if (auth.note !== undefined) text(auth.note, "note", 1000, false);
  if (auth.revokedAt !== undefined || auth.revokedBy !== undefined) {
    timestamp(auth.revokedAt);
    ownerIdentity(auth.revokedBy);
  }
}

export const LANDING_KINDS = Object.freeze(["landed", "part-landed"]);
function checkLanding(landing, revision) {
  checkObject(landing, "landing");
  if (!LANDING_KINDS.includes(landing.kind)) fail("Invalid landing kind");
  if (!isTargetSha(landing.sha)) fail("Invalid landing SHA");
  if (!Number.isSafeInteger(landing.revision) || landing.revision < 1 || landing.revision > revision) fail("Invalid landing revision");
  timestamp(landing.landedAt);
  author(landing.landedBy);
}

function checkSource(entry) {
  checkObject(entry, "source");
  text(entry.sourceRef, "sourceRef", MAX_REF_LENGTH);
  if (!isValidObjectRef(entry.sourceRef)) fail("Invalid sourceRef");
  text(entry.text, "text", 4000);
}

function checkProposal(record) {
  if (record.kind !== undefined && !["explore", "deliver"].includes(record.kind)) fail("Invalid capture kind");
  if (record.sourceRefs !== undefined) {
    if (!Array.isArray(record.sourceRefs) || record.sourceRefs.length > MAX_REFS) fail(`Expected at most ${MAX_REFS} sources`);
    record.sourceRefs.forEach(checkSource);
  }
  text(record.title, "title", 200);
  text(record.summary, "summary", 4000, false);
  if (!PROPOSAL_STATUSES.includes(record.status)) fail("Invalid proposal status");
  if (!Number.isSafeInteger(record.revision) || record.revision < 1) fail("Invalid revision");
  if (record.buildAuthorization !== undefined) checkAuthorization(record.buildAuthorization, record.revision);
  checkSha(record.targetSha);
  if (record.corrections !== undefined) {
    if (!Array.isArray(record.corrections) || record.corrections.length > MAX_ITEMS_PER_PROPOSAL) fail("Invalid corrections");
    let previous = 1;
    for (const entry of record.corrections) {
      if (entry?.type !== "correction" || !Number.isSafeInteger(entry.revision) ||
          entry.revision <= previous || entry.revision > record.revision) fail("Invalid correction revision");
      text(entry.text, "correction", 4000);
      timestamp(entry.ts);
      previous = entry.revision;
    }
  }
  author(record.author);
  timestamp(record.createdAt);
  timestamp(record.updatedAt);
  if (refs(record.refs).length !== record.refs.length) fail("Duplicate refs");
  if (record.promise !== undefined) checkPromise(record.promise);
  if (record.landing !== undefined) checkLanding(record.landing, record.revision);
  if (record.landingLog !== undefined) {
    if (!Array.isArray(record.landingLog) || record.landingLog.length > MAX_ITEMS_PER_PROPOSAL) fail("Invalid landing log");
    for (const entry of record.landingLog) {
      checkObject(entry, "landing log entry");
      if (!["land", "unland"].includes(entry.action)) fail("Invalid landing log action");
      checkLanding({ kind: entry.kind, sha: entry.sha, revision: entry.revision, landedAt: entry.at, landedBy: entry.by }, record.revision);
    }
  }
  if (record.choices === undefined) record.choices = []; // Pre-promise schema v1 documents.
  checkRecords(record.choices, MAX_CHOICES, checkChoice);
  checkRecords(record.comparisons, MAX_ITEMS_PER_PROPOSAL, checkComparison);
  checkRecords(record.assumptions, MAX_ITEMS_PER_PROPOSAL, checkAssumption);
  checkRecords(record.dissents, MAX_ITEMS_PER_PROPOSAL, checkDissent);
}

function checkDocument(doc, laneId) {
  if (doc?.schemaVersion !== PROPOSAL_SCHEMA_VERSION || doc.laneId !== laneId || typeof laneId !== "string") {
    fail("Invalid schema version or lane");
  }
  timestamp(doc.updatedAt);
  checkRecords(doc.proposals, MAX_PROPOSALS_PER_LANE, checkProposal);
  if (doc.applies !== undefined) {
    if (!Array.isArray(doc.applies) || doc.applies.length > MAX_REFS * MAX_PROPOSALS_PER_LANE) fail("Invalid applies");
    for (const receipt of doc.applies) {
      checkObject(receipt, "apply");
      const p = doc.proposals.find(p => p.id === receipt.proposalId);
      if (!Number.isSafeInteger(receipt.sourceIndex) || !p?.sourceRefs?.[receipt.sourceIndex] ||
          !Number.isSafeInteger(receipt.revision) || receipt.revision < 1 || receipt.revision > p.revision) fail("Invalid apply");
      checkSha(receipt.targetSha);
    }
  }
}

function proposalLocation(teamId, lane, rootDir, baseDir) {
  const dir = laneArtifactDir(teamId, lane, rootDir, baseDir);
  return { laneId: basename(dir), file: join(dir, "PROPOSALS.json") };
}

function checkArtifactPath(file) {
  const dir = dirname(file);
  // Keep the artifact and its adjacent lock under the selected checkout.
  for (const path of [dirname(dirname(dir)), dirname(dir), dir, file]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    // Let the filesystem report non-directory parents to the API as storage errors.
    if (stat?.isSymbolicLink() || (path === file && stat && !stat.isFile())) fail("Invalid proposal artifact path");
  }
}

function empty(laneId) {
  return { schemaVersion: PROPOSAL_SCHEMA_VERSION, laneId, updatedAt: "", proposals: [] };
}

function checkoutMarkerState(checkoutDir) {
  try {
    const checkoutStat = statSync(checkoutDir, { throwIfNoEntry: false });
    if (!checkoutStat || !checkoutStat.isDirectory()) return "missing";
    let dir = checkoutDir;
    while (true) {
      const gitStat = lstatSync(join(dir, ".git"), { throwIfNoEntry: false });
      // Do not walk past a symlink or non-file/non-dir .git entry to an ancestor repo.
      if (gitStat) return gitStat.isDirectory() || gitStat.isFile() ? "git" : "invalid-git";
      const parent = dirname(dir);
      if (parent === dir) return "non-git";
      dir = parent;
    }
  } catch {
    return null;
  }
}

function canonicalDir(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return null;
  }
}

function readProposalDoc(teamId, lane, rootDir, baseDir, { requireCheckoutMarker = false, allowRealDocWithoutGit = false } = {}) {
  const { laneId, file } = proposalLocation(teamId, lane, rootDir, baseDir);
  const checkoutDir = dirname(dirname(dirname(dirname(file))));
  const missingResult = (state) => state !== null
    ? { ...empty(laneId), unreadable: true, missingBase: true, error: UNREADABLE_MESSAGE }
    : { ...empty(laneId), unreadable: true, error: UNREADABLE_MESSAGE };
  let before = null;
  if (requireCheckoutMarker) {
    before = checkoutMarkerState(checkoutDir);
    if (before !== "git" && !(allowRealDocWithoutGit && before === "non-git")) {
      return missingResult(before);
    }
  }
  try {
    checkArtifactPath(file);
    const doc = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    checkDocument(doc, laneId);
    if (requireCheckoutMarker) {
      const after = checkoutMarkerState(checkoutDir);
      if (after !== before) return missingResult(after);
    }
    return before === "non-git" ? { ...doc, nonGitDoc: true, checkoutDir } : doc;
  } catch (error) {
    if (error.code === "ENOENT") {
      if (requireCheckoutMarker) {
        const after = checkoutMarkerState(checkoutDir);
        if (before === "non-git") {
          if (after !== "non-git") return missingResult(after);
          return { ...empty(laneId), unreadable: true, missingBase: true, nonGitMissingDoc: true, checkoutDir, error: UNREADABLE_MESSAGE };
        }
        if (after !== "git") return missingResult(after);
      }
      return empty(laneId);
    }
    return { ...empty(laneId), unreadable: true, error: UNREADABLE_MESSAGE };
  }
}

export function readLaneProposals(teamId, lane, rootDir, baseDir) {
  return readProposalDoc(teamId, lane, rootDir, baseDir);
}

// The caller supplies only the lanes and checkout roots visible to this principal.
// Check uniqueness before filtering, and finish the scan even after an ID match.
export function findProposals(teamId, lanes, proposalId, rootDir, { skipMissingBase = false } = {}) {
  const seen = new Set();
  const items = [];
  const skippedLanes = [];
  const verifiedNonGitRoots = new Set();
  const pendingNonGitMissing = [];
  const allowSkip = skipMissingBase && proposalId === null;
  const allowNonGitSelector = proposalId !== null || allowSkip;
  for (const { laneId, baseDir, registered } of lanes) {
    const allowRealDocWithoutGit = allowNonGitSelector && registered !== false;
    const doc = readProposalDoc(teamId, laneId, rootDir, baseDir, {
      requireCheckoutMarker: true,
      allowRealDocWithoutGit,
    });
    if (doc.unreadable) {
      if (allowRealDocWithoutGit && doc.nonGitMissingDoc) {
        pendingNonGitMissing.push({ laneId, checkoutDir: doc.checkoutDir });
        continue;
      }
      if (allowSkip && doc.missingBase) {
        skippedLanes.push(laneId);
        continue;
      }
      fail(UNREADABLE_MESSAGE, "PROPOSALS_UNREADABLE", 409);
    }
    if (doc.nonGitDoc) {
      const realRoot = canonicalDir(doc.checkoutDir);
      if (realRoot) verifiedNonGitRoots.add(realRoot);
    }
    for (const proposal of doc.proposals) {
      if (seen.has(proposal.id)) fail("Duplicate proposal id across lanes", "PROPOSAL_AMBIGUOUS", 409);
      seen.add(proposal.id);
      const authorizationState = proposalBuildAuthState(proposal);
      const include = proposalId !== null
        ? proposal.id === proposalId
        : proposal.status === "open" && proposal.promise && authorizationState !== "authorized";
      if (include) items.push({ laneId, proposal, authorizationState });
    }
  }
  for (const { laneId, checkoutDir } of pendingNonGitMissing) {
    const realRoot = canonicalDir(checkoutDir);
    if (!realRoot || !verifiedNonGitRoots.has(realRoot)) {
      if (allowSkip) {
        skippedLanes.push(laneId);
        continue;
      }
      fail(UNREADABLE_MESSAGE, "PROPOSALS_UNREADABLE", 409);
    }
  }
  if (allowSkip && skippedLanes.length && skippedLanes.length === lanes.length) {
    fail("Cannot resolve proposal lane", "PROPOSALS_UNREADABLE", 409);
  }
  if (proposalId === null) return skippedLanes.length ? { items, skippedLanes } : { items };
  if (!items.length) fail("Unknown proposal id", "PROPOSAL_NOT_FOUND", 404);
  return items[0];
}

// The helper parses under the lock, checks lock ownership and calls writeFileAtomic.
// Distinguish failures loading the existing document from invalid incoming patches.
function mutate(teamId, lane, rootDir, baseDir, edit, { preserveRevision = false } = {}) {
  const { laneId, file } = proposalLocation(teamId, lane, rootDir, baseDir);
  let loaded = false;
  let result;
  try {
    checkArtifactPath(file);
    const doc = updateJsonFileSync(file, (data) => {
      checkDocument(data, laneId);
      loaded = true;
      const now = new Date().toISOString();
      result = edit(data.proposals, now, data);
      if (!preserveRevision) result.proposal.revision++;
      result.proposal.updatedAt = data.updatedAt = now;
      checkProposal(result.proposal);
    }, { fallback: { ...empty(laneId), updatedAt: new Date().toISOString() } });
    return { ...result, doc };
  } catch (error) {
    // readFileSync may report EISDIR from read(2) without a path. Preserve lock and OS errors for the API.
    const directoryRead = error.code === "EISDIR" && (error.path === file || (!error.path && error.syscall === "read"));
    if (!loaded && (error instanceof SyntaxError || error.code === "PROPOSAL_INVALID" || directoryRead)) {
      fail(UNREADABLE_MESSAGE, "PROPOSALS_UNREADABLE", 409);
    }
    throw error;
  }
}

function upsert(records, patch, prefix, max, defaults) {
  checkObject(patch, "patch");
  if (patch.id !== undefined) {
    const key = checkId(patch.id);
    const existing = records.find((record) => record.id === key);
    if (existing) return existing;
  }
  if (records.length >= max) fail(`Limit of ${max} records reached`, "PROPOSAL_LIMIT");
  let key = patch.id;
  if (key === undefined) {
    do {
      key = `${prefix}-${randomBytes(4).toString("hex")}`;
    } while (records.some((record) => record.id === key));
  }
  const record = { id: key, ...defaults };
  records.push(record);
  return record;
}

// Only the listed fields are writable. Nested records have their own mutation paths.
function applyFields(record, patch, textFields, exactFields = []) {
  for (const field of textFields) {
    const value = patch[field];
    if (value !== undefined) record[field] = typeof value === "string" ? value.trim() : value;
  }
  for (const field of exactFields) {
    if (patch[field] !== undefined) record[field] = patch[field];
  }
}

function applyStatus(record, status, actor, ownerOnly) {
  if (status === undefined) return;
  if (actor.kind !== "owner" && ownerOnly.includes(status)) {
    fail("Only the owner may set this status", "PROPOSAL_OWNER_ONLY", 403);
  }
  record.status = status;
}

function upsertDraft(records, patch, writer, now) {
  return upsert(records, patch, "prop", MAX_PROPOSALS_PER_LANE, {
    summary: "", status: "draft", revision: 0, author: writer, createdAt: now,
    comparisons: [], assumptions: [], dissents: [], choices: [], refs: [],
  });
}

function changedTerms(promise) {
  return "Promise terms changed · " + (promise.direction ?? promise.experiment);
}

export function recordCorrection(proposal, text, ts) {
  (proposal.corrections ??= []).push({ type: "correction", revision: proposal.revision + 1, text, ts });
}

export function upsertProposal(teamId, laneId, patch, actor, rootDir, baseDir) {
  return mutate(teamId, laneId, rootDir, baseDir, (records, now) => {
    if (patch?.buildAuthorization !== undefined) {
      fail("Build authorization requires a separate owner action", "PROPOSAL_AUTH_PROTECTED");
    }
    const writer = author(actor);
    const proposal = upsertDraft(records, patch, writer, now);
    applyFields(proposal, patch, ["title", "summary"]);
    applyStatus(proposal, patch.status, writer, OWNER_ONLY_PROPOSAL_STATUSES);
    if (patch.promise !== undefined) proposal.promise = promiseFrom(patch.promise);
    if (patch.refs !== undefined) proposal.refs = refs(patch.refs);
    if (proposalBuildAuthState(proposal) === "authorized" && eligibleForBuild(proposal)) {
      recordCorrection(proposal, patch.summary?.trim() || (patch.promise ? changedTerms(proposal.promise) : proposal.title), now);
    }
    return { proposal };
  });
}

function findProposal(records, proposalId) {
  checkId(proposalId);
  const proposal = records.find((record) => record.id === proposalId);
  if (!proposal) fail("Unknown proposal id", "PROPOSAL_NOT_FOUND", 404);
  return proposal;
}

// Notes preserve existing terms and authority. An explicit correction binds
// the prior revision, then advances it without granting the revised work.
export function applyToProposal(teamId, laneId, input, actor, rootDir, baseDir) {
  if (actor?.kind !== "owner") fail("Only the owner may apply a source", "PROPOSAL_OWNER_ONLY", 403);
  checkObject(input, "capture");
  const { proposalId, kind, title, sourceRef } = input;
  if (!["explore", "deliver"].includes(kind)) fail("Invalid capture kind");
  if (title !== undefined) text(title, "title", 200);
  checkSource(input);
  const source = { sourceRef, text: input.text.trim() };
  const append = proposalId !== undefined;
  const { revision, targetSha, correction = false } = input;
  if (typeof correction !== "boolean" || (correction && !append)) fail("Invalid correction");
  checkSha(targetSha);
  return mutate(teamId, laneId, rootDir, baseDir, (records, now, doc) => {
    const proposal = append ? findProposal(records, proposalId) : upsertDraft(records, {}, ownerIdentity(actor), now);
    if (!append) {
      if (revision !== undefined) fail("New capture has no prior revision");
      proposal.kind = kind;
      proposal.title = title?.trim() ?? source.text.split(/\r?\n/, 1)[0].slice(0, 200);
    } else {
      // Legacy unversioned notes are still inert. A correction always requires explicit assent.
      if (revision !== undefined || correction || targetSha !== undefined) checkBinding(proposal, input);
      if (correction) {
        if (promiseAuthorizationReason(proposal)) fail("Correction requires an authorized promise", "PROPOSAL_NOT_AUTHORIZED", 409);
        recordCorrection(proposal, source.text, now);
      }
    }
    bindTarget(proposal, targetSha, correction);
    const sourceIndex = (proposal.sourceRefs ??= []).push(source) - 1;
    // Keep sourceRefs compatible with existing chat excerpts. Receipts are immutable
    // even when the proposal is subsequently edited or reauthorized.
    const sha = proposal.targetSha;
    const receipt = { proposalId: proposal.id, sourceIndex, revision: proposal.revision || 1,
      ...(sha && { targetSha: sha }) };
    (doc.applies ??= []).push(receipt);
    return { proposal, receipt };
  }, { preserveRevision: append && !correction });
}

function mutateItem(teamId, laneId, proposalId, actor, rootDir, baseDir, edit) {
  return mutate(teamId, laneId, rootDir, baseDir, (records, now) => {
    const proposal = findProposal(records, proposalId);
    return { proposal, ...edit(proposal, now, author(actor)) };
  });
}

export function setProposalPromise(teamId, laneId, proposalId, promiseInput, actor, rootDir, baseDir) {
  const result = mutateItem(teamId, laneId, proposalId, actor, rootDir, baseDir, (proposal, now) => {
    proposal.promise = promiseFrom(promiseInput);
    if (proposalBuildAuthState(proposal) === "authorized") recordCorrection(proposal, changedTerms(proposal.promise), now);
  });
  return { ...result, authorizationState: proposalBuildAuthState(result.proposal) };
}

export function recordProposalChoice(teamId, laneId, proposalId, input, actor, rootDir, baseDir) {
  checkObject(input, "choice");
  checkChoiceFlags(input);
  return mutate(teamId, laneId, rootDir, baseDir, (records, now) => {
    const proposal = findProposal(records, proposalId);
    const choice = upsert(proposal.choices, {}, "choice", MAX_CHOICES, {
      reversible: true, withinBudget: true, author: author(actor), createdAt: now,
    });
    applyFields(choice, input, ["summary", "rationale", "category"]);
    return { choice, proposal, authorizationState: proposalBuildAuthState(proposal) };
  }, { preserveRevision: true });
}

export function upsertComparison(teamId, laneId, proposalId, patch, actor, rootDir, baseDir) {
  return mutateItem(teamId, laneId, proposalId, actor, rootDir, baseDir, (proposal) => {
    const comparison = upsert(proposal.comparisons, patch, "cmp", MAX_ITEMS_PER_PROPOSAL, {});
    applyFields(comparison, patch, ["label", "today", "proposed", "impact"], ["todayVersionId", "proposedVersionId"]);
    return { comparison };
  });
}

export function upsertAssumption(teamId, laneId, proposalId, patch, actor, rootDir, baseDir) {
  return mutateItem(teamId, laneId, proposalId, actor, rootDir, baseDir, (proposal, now) => {
    const assumption = upsert(proposal.assumptions, patch, "asm", MAX_ITEMS_PER_PROPOSAL, { status: "unverified" });
    applyFields(assumption, patch, ["text", "evidence"], ["status", "versionId"]);
    assumption.updatedAt = now;
    return { assumption };
  });
}

export function upsertDissent(teamId, laneId, proposalId, patch, actor, rootDir, baseDir) {
  return mutateItem(teamId, laneId, proposalId, actor, rootDir, baseDir, (proposal, now, writer) => {
    const dissent = upsert(proposal.dissents, patch, "dis", MAX_ITEMS_PER_PROPOSAL, {
      author: writer, createdAt: now, status: "open",
    });
    applyFields(dissent, patch, ["position", "rationale", "resolution"]);
    applyStatus(dissent, patch.status, writer, OWNER_ONLY_DISSENT_STATUSES);
    dissent.updatedAt = now;
    return { dissent };
  });
}

export function proposalBuildAuthState(proposal) {
  const auth = proposal?.buildAuthorization;
  if (!auth) return "none";
  if (auth.revokedAt !== undefined) return "revoked";
  return auth.revision === proposal.revision && auth.targetSha === proposal.targetSha ? "authorized" : "stale";
}

function eligibleForBuild(proposal) {
  return proposal.status !== "rejected" && proposal.status !== "superseded";
}

function promisePrerequisiteReason(proposal) {
  if (!eligibleForBuild(proposal)) return `proposal_${proposal.status}`;
  // Stored terms have already passed checkPromise.
  if (!proposal.promise) return "promise_missing";
}

function promiseAuthorizationReason(proposal) {
  const reason = promisePrerequisiteReason(proposal);
  if (reason) return reason;
  const state = proposalBuildAuthState(proposal);
  if (state === "none") return "not_authorized";
  if (state !== "authorized") return `authorization_${state}`;
}

/** One proposal is an authorized promise: it has terms (a promise) and a current build authorization (idea-2603: an old proposal with no terms is not "Authorized"). */
export function proposalHasAuthorizedPromise(proposal) {
  return !promiseAuthorizationReason(proposal);
}

export function laneHasAuthorizedPromise(doc) {
  return !doc.unreadable && doc.proposals.some(proposalHasAuthorizedPromise);
}

export function assertAuthorizedPromise(teamId, laneId, proposalId, rootDir, baseDir) {
  const doc = readLaneProposals(teamId, laneId, rootDir, baseDir);
  const proposal = doc.proposals.find((record) => record.id === proposalId) ?? null;
  const promise = proposal?.promise ?? null;
  const details = {
    promiseId: proposalId, revision: proposal?.revision ?? null, kind: promise?.kind ?? null,
    ...(proposal?.targetSha && { targetSha: proposal.targetSha }),
    spendingLimit: promise?.spendingLimit ?? null, deadlineAt: promise?.deadlineAt ?? null, proposal, promise,
  };
  const reason = doc.unreadable ? "store_unreadable" : !proposal ? "proposal_not_found" : promiseAuthorizationReason(proposal);
  return reason ? { authorized: false, reason, ...details } : { authorized: true, ...details };
}

export function summarizeLaneProposalStage(doc, opts = {}) {
  const proposals = doc?.proposals ?? [];
  if (doc && laneHasAuthorizedPromise(doc)) return "authorized";
  return proposals.length || opts.hasSpec === true ? "exploring" : "captured";
}

function changeAuthorization(teamId, laneId, input, actor, rootDir, baseDir, change) {
  if (actor?.kind !== "owner") fail("Only the owner may change build authorization", "PROPOSAL_OWNER_ONLY", 403);
  const owner = ownerIdentity(actor);
  checkObject(input, "authorization request");
  return mutate(teamId, laneId, rootDir, baseDir, (records, now) => {
    const proposal = findProposal(records, input.proposalId);
    if (input.note !== undefined) text(input.note, "note", 1000, false);
    change(proposal, now, owner, input.note?.trim());
    return { proposal, authorizationState: proposalBuildAuthState(proposal) };
  }, { preserveRevision: true });
}

export function authorizeProposalBuild(teamId, laneId, input, actor, rootDir, baseDir) {
  return changeAuthorization(teamId, laneId, input, actor, rootDir, baseDir, (proposal, now, owner, note) => {
    const reason = promisePrerequisiteReason(proposal);
    if (reason === "promise_missing") {
      fail("Ask this lane’s Brainstorm to fill in the promise terms.", "PROPOSAL_PROMISE_MISSING", 409);
    }
    if (reason) {
      fail("Cannot authorize a rejected or superseded proposal", "PROPOSAL_AUTH_FORBIDDEN_STATUS", 409);
    }
    checkBinding(proposal, input);
    bindTarget(proposal, input.targetSha);
    const { revision, targetSha } = proposal;
    proposal.buildAuthorization = { revision, ...(targetSha && { targetSha }), authorizedAt: now,
      authorizedBy: owner, ...(note ? { note } : {}) };
    delete proposal.landing;
  });
}

export function revokeProposalBuild(teamId, laneId, input, actor, rootDir, baseDir) {
  return changeAuthorization(teamId, laneId, input, actor, rootDir, baseDir, (proposal, now, owner, note) => {
    const auth = proposal.buildAuthorization;
    if (!auth || auth.revokedAt) fail("No build authorization to revoke", "PROPOSAL_NOT_AUTHORIZED", 409);
    auth.revokedAt = now;
    auth.revokedBy = owner;
    if (note !== undefined) auth.note = note;
    delete proposal.landing;
  });
}

/**
 * idea-3408 (feature waves): drafts one open deliver Promise for a wave, bound to the integration tip it starts from,
 * in a single write. Never authorizes: the owner authorizes it once on the Desk (authorizeProposalBuild). Idempotent per
 * id: an existing proposal with the same id is returned as it is (created: false, never rebound or revised) only when its
 * kind, targetSha, refs, spendingLimit and deliver promise terms match the draft input; otherwise refuses with
 * PROPOSAL_WAVE_MISMATCH.
 */
export function draftWavePromise(teamId, laneId, input, actor, rootDir, baseDir) {
  checkObject(input, "wave promise");
  const id = checkId(input.id);
  if (actor?.kind !== "agent") fail("A wave Promise is drafted by the wave loop", "PROPOSAL_INVALID");
  if (!isTargetSha(input.targetSha)) fail("Invalid target SHA");
  const expectedTarget = input.targetSha.toLowerCase();
  const expectedRefs = input.refs !== undefined ? refs(input.refs) : [];
  const expectedPromise = promiseFrom({ ...input.promise, kind: "deliver" });
  const sameLimits = (a, b) => {
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const ak = Object.keys(a), bk = Object.keys(b);
    return ak.length === bk.length && ak.every(k => Object.hasOwn(b, k) && a[k] === b[k]);
  };
  const checkExisting = found => {
    const foundRefs = found?.refs === undefined ? [] : found.refs;
    const sameRefs = Array.isArray(foundRefs) &&
      new Set(foundRefs).size === expectedRefs.length &&
      expectedRefs.every(r => foundRefs.includes(r));
    const p = found?.promise;
    const samePromise = p?.kind === "deliver" &&
      p.direction === expectedPromise.direction &&
      p.accountableLead === expectedPromise.accountableLead &&
      p.acceptanceScene === expectedPromise.acceptanceScene &&
      p.completionCondition === expectedPromise.completionCondition &&
      p.deadlineAt === expectedPromise.deadlineAt &&
      sameLimits(p.spendingLimit, expectedPromise.spendingLimit);
    if (!found || found.kind !== "deliver" || !samePromise ||
        !isTargetSha(found.targetSha) || found.targetSha.toLowerCase() !== expectedTarget || !sameRefs) {
      fail(`Existing proposal ${id} does not match the wave Promise shape`, "PROPOSAL_WAVE_MISMATCH", 409);
    }
    return { proposal: found, created: false };
  };
  const existing = readLaneProposals(teamId, laneId, rootDir, baseDir);
  if (existing.unreadable) fail(UNREADABLE_MESSAGE, "PROPOSALS_UNREADABLE", 409);
  const found = existing.proposals.find(p => p.id === id);
  if (found) return checkExisting(found);
  try {
    const { proposal } = mutate(teamId, laneId, rootDir, baseDir, (records, now) => {
      if (records.some(p => p.id === id)) fail("Proposal exists", "PROPOSAL_EXISTS", 409);
      const proposal = upsertDraft(records, { id }, author(actor), now);
      applyFields(proposal, input, ["title", "summary"]);
      proposal.status = "open";
      proposal.kind = "deliver";
      proposal.promise = expectedPromise;
      if (input.refs !== undefined) proposal.refs = expectedRefs;
      bindTarget(proposal, expectedTarget);
      return { proposal };
    });
    return { proposal, created: true };
  } catch (e) {
    if (e?.code !== "PROPOSAL_EXISTS") throw e;
    return checkExisting(readLaneProposals(teamId, laneId, rootDir, baseDir).proposals.find(p => p.id === id));
  }
}

/**
 * idea-3479: the landing lead (or the Overlord, or the owner) stamps an authorized Promise "landed" or "part-landed" with
 * the merge commit. The SHA must already be on the project's local origin default branch (no fetch). Never inferred from merge
 * subjects or done work rows. The stamp binds the authorized revision and is cleared on authorize or revoke so a redo at
 * the same revision never inherits an old stamp. Every stamp and undo is kept in landingLog (who, when, sha, kind).
 */
const LANDING_ROLES = Object.freeze(["lead"]);
const LANDING_LOG_CAP = MAX_ITEMS_PER_PROPOSAL;

function assertLandingActor(actor) {
  const who = author(actor);
  if (who.kind !== "owner" && !LANDING_ROLES.includes(who.role)) {
    fail("Only a lane lead, the Overlord or the owner may stamp a Promise landed", "PROPOSAL_LANDING_FORBIDDEN", 403);
  }
  return who;
}

/**
 * Resolves sha to a full commit id when it is an ancestor of (or equal to) the project's local origin default branch
 * (origin/HEAD target, main or master via team-worktrees.detectDefaultBranch, no fetch); null otherwise.
 * Only checks refs/remotes/origin/<name>, never local refs or sweepBases, and fails closed if unresolvable.
 */
export function shaOnOriginMaster(repoDir, sha) {
  let real;
  try { real = realpathSync(repoDir); } catch { return null; }
  const ceiling = dirname(real);
  const env = ceiling !== real ? { ...process.env, GIT_CEILING_DIRECTORIES: ceiling } : process.env;
  const git = (...args) => spawnSync("git", ["-C", real, ...args], { encoding: "utf8", windowsHide: true, timeout: 10000, env });
  const runGit = (args) => {
    const r = git(...args);
    if (r.status !== 0) throw new Error(r.stderr || `git ${args[0]} failed`);
    return r.stdout;
  };
  const def = detectDefaultBranch(real, { git: runGit, fetch: false });
  const originRef = def.name ? `refs/remotes/origin/${def.name}` : null;
  if (!originRef || !def.refs.includes(originRef)) return null;
  const full = git("rev-parse", "--verify", "--quiet", `${sha}^{commit}`);
  if (full.status !== 0) return null;
  const commit = full.stdout.trim();
  return git("merge-base", "--is-ancestor", commit, originRef).status === 0 ? commit : null;
}

function pushLandingLog(proposal, entry) {
  const log = (proposal.landingLog ??= []);
  log.push(entry);
  if (log.length > LANDING_LOG_CAP) log.splice(0, log.length - LANDING_LOG_CAP);
}

export function landProposal(teamId, laneId, input, actor, rootDir, baseDir, opts = {}) {
  checkObject(input, "landing request");
  const who = assertLandingActor(actor);
  checkId(input.proposalId);
  if (!isTargetSha(input.sha)) fail("Expected --sha <merge commit>", "PROPOSAL_LANDING_SHA_INVALID");
  if (input.part !== undefined && typeof input.part !== "boolean") fail("Invalid part flag");
  const kind = input.part ? "part-landed" : "landed";
  const repoDir = dirname(dirname(dirname(laneArtifactDir(teamId, laneId, rootDir, baseDir))));
  const sha = (opts.verifyShaFn ?? shaOnOriginMaster)(repoDir, input.sha.toLowerCase());
  if (!sha || !isTargetSha(sha)) {
    fail(`Commit ${input.sha} is not on origin/master in this project`, "PROPOSAL_LANDING_NOT_ON_MASTER", 409);
  }
  return mutate(teamId, laneId, rootDir, baseDir, (records, now) => {
    const proposal = findProposal(records, input.proposalId);
    const reason = promiseAuthorizationReason(proposal);
    if (reason) fail(`Only an authorized Promise can land (${reason})`, "PROPOSAL_NOT_AUTHORIZED", 409);
    const revision = proposal.buildAuthorization.revision;
    proposal.landing = { kind, sha: sha.toLowerCase(), revision, landedAt: now, landedBy: who };
    pushLandingLog(proposal, { action: "land", kind, sha: proposal.landing.sha, revision, at: now, by: who });
    return { proposal, landing: proposal.landing };
  }, { preserveRevision: true });
}

export function unlandProposal(teamId, laneId, input, actor, rootDir, baseDir) {
  checkObject(input, "landing request");
  const who = assertLandingActor(actor);
  checkId(input.proposalId);
  return mutate(teamId, laneId, rootDir, baseDir, (records, now) => {
    const proposal = findProposal(records, input.proposalId);
    const prior = proposal.landing;
    if (!prior) fail("This Promise has no landing stamp", "PROPOSAL_NOT_LANDED", 409);
    pushLandingLog(proposal, { action: "unland", kind: prior.kind, sha: prior.sha, revision: prior.revision, at: now, by: who });
    delete proposal.landing;
    return { proposal, landing: null };
  }, { preserveRevision: true });
}

/** The stamp that applies now: only one made on the currently authorized revision (also cleared on authorize/revoke). */
export function currentLanding(proposal) {
  const landing = proposal?.landing;
  if (!landing || proposalBuildAuthState(proposal) !== "authorized") return null;
  return landing.revision === proposal.buildAuthorization.revision ? landing : null;
}
