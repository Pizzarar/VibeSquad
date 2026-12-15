import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { updateJsonFileSync } from "./file-lock.mjs";
import { vibesquadHome } from "./lessons.mjs";

export const DOC_READ_KEYS = Object.freeze(["brief", "spec", "proposals"]);
export const MAX_DOC_SNAPSHOT_BYTES = 64 * 1024;
const segment = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const fields = ["title", "summary", "status", "comparisons", "assumptions", "dissents", "refs", "buildAuthorization"];

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

export function validateDocTarget(teamId, laneId, docKey) {
  if (!DOC_READ_KEYS.includes(docKey) || ![teamId, laneId].every(id => typeof id === "string" && segment.test(id))) {
    fail("Invalid team, lane or document");
  }
}

// One owner per instance. Keep all three watermarks in one locked file outside the checkout.
function location(teamId, laneId, docKey, { baseDir = join(vibesquadHome(), "doc-reads") } = {}) {
  validateDocTarget(teamId, laneId, docKey);
  const dir = join(baseDir, teamId);
  const file = join(dir, laneId + ".json");
  for (const path of [baseDir, dir, file]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !(path === file ? stat.isFile() : stat.isDirectory()))) {
      fail("Invalid document watermark path", 409);
    }
  }
  return file;
}

function checkStore(store, teamId, laneId) {
  if (store?.schemaVersion !== 1 || store.teamId !== teamId || store.laneId !== laneId ||
      !store.docs || typeof store.docs !== "object" || Array.isArray(store.docs)) {
    fail("Invalid document watermark store", 409);
  }
}

export function readDocWatermark(teamId, laneId, docKey, opts) {
  const file = location(teamId, laneId, docKey, opts);
  try {
    const store = JSON.parse(readFileSync(file, "utf8"));
    checkStore(store, teamId, laneId);
    return store.docs[docKey] ?? null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

const hash = text => createHash("sha256").update(text).digest("hex");

function prefix(text, limit) {
  const bytes = Buffer.from(text.slice(0, limit + 1));
  let end = limit;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}

// Oversized proposal JSON cannot be parsed from a prefix. Preserve IDs, revisions,
// display labels and field fingerprints so even authorization-only edits are visible.
const fingerprint = value => hash(JSON.stringify(value ?? null)).slice(0, 32);

// With up to 100 records, leave space for 6-byte JSON escapes in display titles.
const compactTitle = title => prefix(title, 32);
function compact(doc) {
  return { proposals: doc.proposals.map(p => ({
    id: p.id, title: compactTitle(p.title), status: p.status, revision: p.revision,
    fingerprints: fields.map(key => fingerprint(p[key])),
  })) };
}

function snapshot(docKey, content) {
  const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
  const truncated = Buffer.byteLength(text) > MAX_DOC_SNAPSHOT_BYTES;
  const entry = { contentHash: hash(text), snapshot: text, truncated };
  if (docKey === "proposals") {
    const doc = typeof content === "string" ? JSON.parse(text) : content;
    entry.revisionSummary = Object.fromEntries(doc.proposals.map(p => [p.id, p.revision]));
    if (truncated) entry.snapshot = JSON.stringify(compact(doc));
    if (Buffer.byteLength(entry.snapshot) > MAX_DOC_SNAPSHOT_BYTES) fail("Proposal index exceeds snapshot cap");
  } else if (truncated) {
    entry.snapshot = prefix(text, MAX_DOC_SNAPSHOT_BYTES);
  }
  return entry;
}

export function markDocRead(teamId, laneId, docKey, content, opts) {
  const file = location(teamId, laneId, docKey, opts);
  const entry = snapshot(docKey, content);
  const store = updateJsonFileSync(file, data => {
    checkStore(data, teamId, laneId);
    data.docs[docKey] = { readAt: new Date().toISOString(), ...entry };
  }, { fallback: { schemaVersion: 1, teamId, laneId, docs: {} } });
  return store.docs[docKey];
}

export function computeLineDiff(beforeText, afterText) {
  const before = beforeText ?? "";
  const result = { changed: before !== afterText, addedLines: 0, removedLines: 0, hunks: [] };
  if (beforeText == null) result.firstRead = true;
  if (!result.changed) return result;
  const a = before ? before.split("\n") : [];
  const b = afterText ? afterText.split("\n") : [];
  let i = 0, j = 0, m = a.length, n = b.length;
  function context() {
    result.hunks.push({ type: "context", line: a[i], oldLine: i + 1, newLine: j + 1 });
    i++;
    j++;
  }
  while (i < m && j < n && a[i] === b[j]) context();
  while (m > i && n > j && a[m - 1] === b[n - 1]) { m--; n--; }

  // LCS for the changed middle only. Above 4 MiB of cells, replace the middle as one block.
  const start = i, width = n - start + 1;
  const cells = (m - start + 1) * width;
  const lcs = cells <= 1_000_000 ? new Uint32Array(cells) : null;
  const index = (x, y) => (x - start) * width + (y - start);
  if (lcs) {
    for (let x = m - 1; x >= start; x--) {
      for (let y = n - 1; y >= start; y--) {
        const k = index(x, y);
        lcs[k] = a[x] === b[y] ? 1 + lcs[k + width + 1] : Math.max(lcs[k + width], lcs[k + 1]);
      }
    }
  }
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) context();
    else if (j === n || (i < m && (!lcs || lcs[index(i + 1, j)] >= lcs[index(i, j + 1)]))) {
      result.hunks.push({ type: "remove", line: a[i], oldLine: i + 1 });
      i++;
      result.removedLines++;
    } else {
      result.hunks.push({ type: "add", line: b[j], newLine: j + 1 });
      j++;
      result.addedLines++;
    }
  }
  while (i < a.length) context();
  return result;
}

const summary = ({ id, title, revision, status }) => ({ id, title, revision, status });

export function computeProposalsDiff(beforeDoc, afterDoc) {
  return compareProposals(beforeDoc, afterDoc, false);
}

function compareProposals(beforeDoc, afterDoc, compactBefore) {
  const byId = doc => new Map((doc?.proposals ?? []).map(p => [p.id, p]));
  const before = byId(beforeDoc), after = byId(afterDoc);
  const added = [], removed = [], updated = [];
  for (const [id, p] of after) {
    const old = before.get(id);
    if (!old) {
      added.push(summary(p));
      continue;
    }
    const changes = fields.filter((key, i) => compactBefore
      ? old.fingerprints[i] !== fingerprint(p[key])
      : !isDeepStrictEqual(old[key], p[key]));
    if (old.revision !== p.revision || changes.length) {
      updated.push({ id, title: p.title, beforeRevision: old.revision, afterRevision: p.revision, changes });
    }
  }
  for (const [id, p] of before) if (!after.has(id)) removed.push(summary(p));
  return { changed: !!(added.length || removed.length || updated.length), added, removed, updated };
}

export function diffSinceRead(docKey, content, watermark) {
  const current = snapshot(docKey, content);
  const changed = current.contentHash !== watermark?.contentHash;
  const truncated = current.truncated || !!watermark?.truncated;
  let diff;
  if (docKey === "proposals") {
    const before = watermark ? JSON.parse(watermark.snapshot) : null;
    const after = typeof content === "string" ? JSON.parse(content) : content;
    const lines = doc => JSON.stringify((doc?.proposals ?? []).map(p => ({
      ...summary(p), title: compactTitle(p.title),
    })), null, 2);
    const lineDiff = truncated ? computeLineDiff(lines(before), lines(after))
      : computeLineDiff(watermark?.snapshot, current.snapshot);
    diff = { ...compareProposals(before, after, watermark?.truncated), lineDiff };
  } else {
    diff = computeLineDiff(watermark?.snapshot, current.snapshot);
  }
  return { firstRead: !watermark, changed, readAt: watermark?.readAt ?? null, currentHash: current.contentHash,
    truncated, diff: { ...diff, changed } };
}
