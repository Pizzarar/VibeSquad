// F5 (PLAN_FEATURE_WAVES_1222): judgments = failed/rejected attempts and owner corrections, kept as records
// `{kind, workId, buildSha, reason, by, at}` in <home>/judgments/<project>.json (idempotent on kind+workId+buildSha+reason;
// oldest dropped past JUDGMENTS_MAX). Locked read-modify-write via updateJsonFile; symlinks refused.
// Owner corrections reuse proposals.recordCorrection (the one correction path): recordProposalCorrectionJudgment writes the
// judgment first (so a store failure leaves the proposal untouched), then applies recordCorrection unless proposal.corrections
// already holds that correction (text + stored judgment timestamp), so retries stay idempotent and recover post-write crashes.
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { updateJsonFile } from "./file-lock.mjs";
import { recordCorrection } from "./proposals.mjs";
import { vibesquadHome } from "./teams-file.mjs";

export const JUDGMENT_KINDS = Object.freeze(["failed-attempt", "rejected-attempt", "owner-correction"]);
export const JUDGMENTS_MAX = 500;
const REASON_MAX = 2000;
const FIELD_MAX = 200;
const seg = (x) => String(x ?? "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 100) || "_";
const str = (x, max) => String(x ?? "").slice(0, max);

export const judgmentsFile = (project, home) => join(home || vibesquadHome(), "judgments", `${seg(project)}.json`);
const docRows = (doc) => (Array.isArray(doc?.judgments) ? doc.judgments : []);
const same = (a, b) => a.kind === b.kind && a.workId === b.workId && a.buildSha === b.buildSha && a.reason === b.reason;

function assertNoSymlink(file) {
  for (const entry of [dirname(file), file]) {
    if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw Object.assign(new Error("Unexpected symlink in judgments"), { code: "INVALID_STORE_PATH" });
    }
  }
  return file;
}

/** Append one judgment (idempotent on kind+workId+buildSha+reason; oldest dropped past JUDGMENTS_MAX). Returns {record, added}. */
export async function recordJudgment(project, input, { home, now = () => new Date().toISOString() } = {}) {
  if (!JUDGMENT_KINDS.includes(input?.kind)) throw new Error(`Invalid judgment kind: ${input?.kind}`);
  const record = {
    kind: input.kind, workId: str(input.workId, FIELD_MAX), buildSha: str(input.buildSha, 64),
    reason: str(input.reason, REASON_MAX), by: str(input.by, FIELD_MAX), at: str(input.at ?? now(), 40),
  };
  if (!record.workId) throw new Error("Judgment needs a workId");
  const file = assertNoSymlink(judgmentsFile(project, home));
  let added = false, kept = record;
  await updateJsonFile(file, (doc) => {
    const rows = docRows(doc);
    const dup = rows.find((r) => r && same(r, record));
    added = !dup;
    if (dup) kept = dup;
    else rows.push(record);
    return { version: 1, judgments: rows.slice(-JUDGMENTS_MAX) };
  }, { fallback: { version: 1, judgments: [] } });
  return { record: kept, added };
}

/** Read-only list (oldest first), optionally for one workId. Missing/bad file -> []. */
export function listJudgments(project, { workId, home } = {}) {
  const file = assertNoSymlink(judgmentsFile(project, home));
  let doc = null;
  try { doc = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { /* missing or bad: empty */ }
  return docRows(doc).filter((r) => r && typeof r === "object" && (workId === undefined || r.workId === workId));
}

/** Owner correction on a proposal: writes the owner-correction judgment first, then ensures proposals.recordCorrection is recorded once. */
export async function recordProposalCorrectionJudgment(project, proposal, text, { workId, buildSha, by = "owner", home, ts = new Date().toISOString() } = {}) {
  // Store write first: if it throws, the in-memory proposal stays untouched.
  const result = await recordJudgment(project, { kind: "owner-correction", workId: workId ?? proposal.id, buildSha: buildSha ?? proposal.targetSha, reason: text, by, at: ts }, { home });
  const at = result.record.at;
  const already = Array.isArray(proposal.corrections) && proposal.corrections.some((c) => c?.type === "correction" && c.text === text && c.ts === at);
  if (!already) recordCorrection(proposal, text, at);
  return result;
}
