// One Chat K2: pure, deterministic acknowledgement builder for owner commitment intake.
// Projects ledger commitment records onto the locked `entry.oneChatAck` / `entry.commitments[]` contract
// without mutating inputs or leaking internal ledger fields (e.g. heldFrom, createdAt, updatedAt).
import {
  COMMITMENT_ERROR_CODES,
  COMMITMENT_ID_RE,
  COMMITMENT_KINDS,
  COMMITMENT_STATES,
  CommitmentError,
} from "./commitments.mjs";

export const ACK_REQUIRED_FIELDS = Object.freeze([
  "id",
  "kind",
  "title",
  "state",
  "revision",
  "sourceMsgId",
  "sourceIndex",
  "buildRevision",
]);

export const ACK_OPTIONAL_FIELDS = Object.freeze([
  "waitReason",
  "waitNext",
  "supersededBy",
  "parentId",
  "workId",
  "ref",
  "sha",
  "previewRef",
  "note",
]);

function invalid(message) {
  throw new CommitmentError(message, COMMITMENT_ERROR_CODES.INVALID, 400);
}

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Project a single commitment record onto the locked ack contract shape.
 * Throws CommitmentError if required fields are missing or invalid.
 */
export function projectAckCommitment(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    invalid("Invalid commitment record for ack");
  }
  if (typeof record.id !== "string" || !COMMITMENT_ID_RE.test(record.id)) {
    invalid("Invalid commitment id for ack");
  }
  if (!COMMITMENT_KINDS.includes(record.kind)) {
    invalid(`Invalid commitment kind for ack: ${record.kind}`);
  }
  if (typeof record.title !== "string" || !record.title.trim()) {
    invalid("Invalid commitment title for ack");
  }
  if (!COMMITMENT_STATES.includes(record.state)) {
    invalid(`Invalid commitment state for ack: ${record.state}`);
  }
  if (!Number.isSafeInteger(record.revision) || record.revision < 1) {
    invalid("Invalid commitment revision for ack");
  }
  if (typeof record.sourceMsgId !== "string" || !record.sourceMsgId.trim()) {
    invalid("Invalid commitment sourceMsgId for ack");
  }
  if (!Number.isSafeInteger(record.sourceIndex) || record.sourceIndex < 0) {
    invalid("Invalid commitment sourceIndex for ack");
  }
  if (!Number.isSafeInteger(record.buildRevision) || record.buildRevision < 0) {
    invalid("Invalid commitment buildRevision for ack");
  }

  const out = {
    id: record.id,
    kind: record.kind,
    title: record.title.trim(),
    state: record.state,
    revision: record.revision,
    sourceMsgId: record.sourceMsgId.trim(),
    sourceIndex: record.sourceIndex,
    buildRevision: record.buildRevision,
  };

  for (const field of ACK_OPTIONAL_FIELDS) {
    const val = record[field];
    if (typeof val === "string" && val.trim()) {
      out[field] = val.trim();
    }
  }

  return out;
}

function defaultSummary(items) {
  if (items.length === 0) return undefined;
  if (items.length === 1) {
    return `Noted 1 item (${items[0].kind}): ${items[0].title}`;
  }
  const counts = new Map();
  for (const item of items) {
    counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  }
  const parts = COMMITMENT_KINDS
    .filter((k) => counts.has(k))
    .map((k) => `${counts.get(k)} ${k}`);
  return `Noted ${items.length} items: ${parts.join(", ")}`;
}

/**
 * Pure ack builder returning `{ summary?, commitments }` matching `entry.oneChatAck`.
 *
 * @param {Array<object>} commitments - Commitment records to include.
 * @param {object} [opts]
 * @param {string|false|null} [opts.summary] - Explicit summary string, or false/null/"" to omit summary.
 * @param {boolean} [opts.preserveOrder=false] - Keep input order instead of sorting by (sourceMsgId, sourceIndex, id).
 * @returns {{ summary?: string, commitments: Array<object> }}
 */
export function buildAck(commitments, opts = {}) {
  if (!Array.isArray(commitments)) {
    invalid("commitments must be an array");
  }
  if (opts !== undefined && (typeof opts !== "object" || opts === null || Array.isArray(opts))) {
    invalid("buildAck opts must be an object");
  }

  const projected = commitments.map(projectAckCommitment);
  if (!opts?.preserveOrder) {
    projected.sort(
      (a, b) =>
        cmpStr(a.sourceMsgId, b.sourceMsgId)
        || (a.sourceIndex - b.sourceIndex)
        || cmpStr(a.id, b.id),
    );
  }

  let summary;
  if (opts && "summary" in opts) {
    if (typeof opts.summary === "string" && opts.summary.trim()) {
      summary = opts.summary.trim();
    } else if (opts.summary !== undefined && opts.summary !== null && opts.summary !== false && opts.summary !== "") {
      invalid("summary must be a string, false, or null");
    }
  } else {
    summary = defaultSummary(projected);
  }

  return summary !== undefined
    ? { summary, commitments: projected }
    : { commitments: projected };
}
