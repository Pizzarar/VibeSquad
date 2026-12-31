import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { resolveProjectPath } from "./brief-path.mjs";
import { REVIEW_RANGE_LABEL_KEYS } from "./review-writer.mjs";
import { defaultGit } from "./review-writer-evidence.mjs";
import { resolveManagedWorktreePath } from "./team-worktrees.mjs";
import { parseVerdictLine } from "./verdict.mjs";

export const REVIEW_FINDING_EVIDENCE_TEXT = "review-finding-evidence:v1";
export const FINDING_EVIDENCE_FENCE = "vs:finding-evidence";
export const FINDING_EVIDENCE_VERSION = 1;
export const FINDING_EVIDENCE_MAX_ITEMS = 32;
export const FINDING_EVIDENCE_MAX_BYTES = 16 * 1024;
const FINDING_EVIDENCE_MAX_RAW_BLOCK_BYTES = 64 * 1024;

export const CANONICAL_TURN_ID_RE = /^(?:0|[1-9]\d{0,19})$/;
export const FINDING_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const FULL_TIP_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEX_REF_RE = /^[0-9a-f]{7,64}$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const BLOCK_KEYS = new Set(["v", "findings", "dispositions"]);
const DISPOSITION_KEYS = new Set(["prior", "state", "evidence"]);
const PRIOR_KEYS = new Set(["reviewer", "turnId", "findingId"]);
const EVIDENCE_KEYS = new Set(["kind", "path", "line"]);
const RECORD_KEYS = new Set(["v", "reviewer", "turnId", "repoId", "branch", "tip", "findings", "dispositions"]);

const normRepoKey = (p) => (process.platform === "win32" ? p.toLowerCase() : p);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function hasExactKeys(obj, allowed) {
  const keys = Object.keys(obj);
  if (keys.length !== allowed.size) return false;
  for (const k of keys) {
    if (!allowed.has(k)) return false;
  }
  return true;
}

export function isValidOpaqueServerId(value) {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= 128
    && value === value.trim()
    && !CONTROL_CHAR_RE.test(value);
}

export function isValidBranchName(value) {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= 256
    && value === value.trim()
    && !CONTROL_CHAR_RE.test(value);
}

export function isValidRepoRelativePosixPath(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 240) return false;
  if (CONTROL_CHAR_RE.test(value) || value.includes("\\") || value.includes(":")) return false;
  if (value.startsWith("/") || value.endsWith("/")) return false;
  const segments = value.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") return false;
  }
  return true;
}

function parseFindingsList(raw) {
  if (!Array.isArray(raw) || raw.length > FINDING_EVIDENCE_MAX_ITEMS) return null;
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string" || !FINDING_ID_RE.test(item)) return null;
    if (seen.has(item)) return null;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function parseDispositionsList(raw) {
  if (!Array.isArray(raw) || raw.length > FINDING_EVIDENCE_MAX_ITEMS) return null;
  const seenPrior = new Set();
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item) || !hasExactKeys(item, DISPOSITION_KEYS)) return null;
    const { prior, state, evidence } = item;
    if (!isPlainObject(prior) || !hasExactKeys(prior, PRIOR_KEYS)) return null;
    if (!isValidOpaqueServerId(prior.reviewer)) return null;
    if (typeof prior.turnId !== "string" || !CANONICAL_TURN_ID_RE.test(prior.turnId)) return null;
    if (typeof prior.findingId !== "string" || !FINDING_ID_RE.test(prior.findingId)) return null;
    if (state !== "fixed" && state !== "false") return null;
    if (!isPlainObject(evidence) || !hasExactKeys(evidence, EVIDENCE_KEYS)) return null;
    if (evidence.kind !== "reviewed-tip-file-line") return null;
    if (!isValidRepoRelativePosixPath(evidence.path)) return null;
    if (typeof evidence.line !== "number" || !Number.isInteger(evidence.line) || evidence.line < 1 || evidence.line > 1_000_000) {
      return null;
    }
    const priorKey = JSON.stringify([prior.reviewer, prior.turnId, prior.findingId]);
    if (seenPrior.has(priorKey)) return null;
    seenPrior.add(priorKey);
    out.push({
      prior: {
        reviewer: prior.reviewer,
        turnId: prior.turnId,
        findingId: prior.findingId,
      },
      state,
      evidence: {
        kind: "reviewed-tip-file-line",
        path: evidence.path,
        line: evidence.line,
      },
    });
  }
  return out;
}

/**
 * Extract and validate the single optional fenced `vs:finding-evidence` JSON block
 * from a completed Review final message.
 */
export function extractFindingEvidenceBlock(finalText) {
  if (typeof finalText !== "string" || !finalText) {
    return { found: false, valid: false, block: null, reason: "empty" };
  }
  const lines = finalText.split(/\r?\n/);
  let openFenceChar = "";
  let openFenceLen = 0;
  let collecting = false;
  let currentLines = [];
  const blocks = [];

  for (const line of lines) {
    if (!openFenceChar) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\r\n]*?)[ \t]*$/.exec(line);
      if (!open) continue;
      const fence = open[1];
      const info = open[2];
      // CommonMark: backtick fence info strings cannot contain backticks.
      if (fence[0] === "`" && info.includes("`")) continue;
      openFenceChar = fence[0];
      openFenceLen = fence.length;
      if (info === FINDING_EVIDENCE_FENCE) {
        collecting = true;
        currentLines = [];
      }
      continue;
    }
    const closeRe = openFenceChar === "`"
      ? new RegExp(`^[ \\t]{0,3}\`{${openFenceLen},}[ \\t]*$`)
      : new RegExp(`^[ \\t]{0,3}~{${openFenceLen},}[ \\t]*$`);
    if (closeRe.test(line)) {
      if (collecting) {
        blocks.push(currentLines.join("\n"));
        collecting = false;
        currentLines = [];
      }
      openFenceChar = "";
      openFenceLen = 0;
      continue;
    }
    if (collecting) currentLines.push(line);
  }

  if (collecting) {
    return { found: true, valid: false, block: null, reason: "unclosed-block" };
  }
  if (blocks.length === 0) {
    return { found: false, valid: false, block: null, reason: "absent" };
  }
  if (blocks.length > 1) {
    return { found: true, valid: false, block: null, reason: "multiple-blocks" };
  }
  const rawJson = blocks[0].trim();
  if (!rawJson || Buffer.byteLength(rawJson, "utf8") > FINDING_EVIDENCE_MAX_RAW_BLOCK_BYTES) {
    return { found: true, valid: false, block: null, reason: "oversized-or-empty" };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { found: true, valid: false, block: null, reason: "malformed-json" };
  }
  if (!isPlainObject(parsed) || !hasExactKeys(parsed, BLOCK_KEYS) || parsed.v !== FINDING_EVIDENCE_VERSION) {
    return { found: true, valid: false, block: null, reason: "invalid-schema" };
  }
  const findings = parseFindingsList(parsed.findings);
  if (!findings) {
    return { found: true, valid: false, block: null, reason: "invalid-findings" };
  }
  const dispositions = parseDispositionsList(parsed.dispositions);
  if (!dispositions) {
    return { found: true, valid: false, block: null, reason: "invalid-dispositions" };
  }
  return {
    found: true,
    valid: true,
    block: {
      v: FINDING_EVIDENCE_VERSION,
      findings,
      dispositions,
    },
    reason: null,
  };
}

/** Validate a complete wire-format FindingEvidenceV1 record, including the 16 KiB size bound. */
export function validateFindingEvidenceV1(record) {
  if (!isPlainObject(record) || !hasExactKeys(record, RECORD_KEYS)) return null;
  if (record.v !== FINDING_EVIDENCE_VERSION) return null;
  if (!isValidOpaqueServerId(record.reviewer)) return null;
  if (typeof record.turnId !== "string" || !CANONICAL_TURN_ID_RE.test(record.turnId)) return null;
  if (typeof record.repoId !== "string" || !record.repoId.trim() || CONTROL_CHAR_RE.test(record.repoId)) return null;
  if (!isValidBranchName(record.branch)) return null;
  if (typeof record.tip !== "string" || !FULL_TIP_RE.test(record.tip)) return null;
  const findings = parseFindingsList(record.findings);
  if (!findings) return null;
  const dispositions = parseDispositionsList(record.dispositions);
  if (!dispositions) return null;
  const normalized = {
    v: FINDING_EVIDENCE_VERSION,
    reviewer: record.reviewer,
    turnId: record.turnId,
    repoId: record.repoId,
    branch: record.branch,
    tip: record.tip,
    findings,
    dispositions,
  };
  if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > FINDING_EVIDENCE_MAX_BYTES) return null;
  return normalized;
}

export function buildFindingEvidenceV1({ parsedBlock, reviewer, turnId, repoId, branch, tip }) {
  if (!parsedBlock || parsedBlock.v !== FINDING_EVIDENCE_VERSION) return null;
  return validateFindingEvidenceV1({
    v: FINDING_EVIDENCE_VERSION,
    reviewer,
    turnId,
    repoId,
    branch,
    tip,
    findings: parsedBlock.findings,
    dispositions: parsedBlock.dispositions,
  });
}

/** Nearest ancestor holding a .git entry (no spawn). A linked worktree's .git file folds back to its main checkout. */
export function repoToplevel(dir) {
  let cur = path.resolve(dir);
  for (let i = 0; i < 40; i++) {
    const g = path.join(cur, ".git");
    try {
      const st = statSync(g);
      if (st.isDirectory()) return cur;
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(g, "utf8"));
        const wt = m ? /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(path.resolve(cur, m[1].trim())) : null;
        return wt ? wt[1] : cur;
      }
    } catch { /* no .git here */ }
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
  return null;
}

function canonicalRealRoot(dir) {
  if (typeof dir !== "string" || !dir.trim()) return null;
  try {
    const top = repoToplevel(realpathSync(dir));
    if (!top) return null;
    return realpathSync(top);
  } catch {
    return null;
  }
}

/**
 * Resolve the normalized canonical registered repository root (`repoId`) from a Review worktree cwd,
 * matching E2a's registered repo identity rules. Returns null if unregistered or unresolvable.
 */
export function resolveRegisteredReviewRepo({ cwd, teams = [], primaryRoot = "" }) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return null;
  const registered = new Map();
  const addRoot = (root) => {
    const canon = canonicalRealRoot(root);
    if (!canon) return;
    const key = normRepoKey(canon);
    if (!registered.has(key)) registered.set(key, canon);
  };
  const baseRoot = primaryRoot ? (repoToplevel(primaryRoot) ?? primaryRoot) : "";
  if (baseRoot) addRoot(baseRoot);
  for (const team of teams ?? []) {
    const resolveTop = (p) => {
      try {
        const full = resolveProjectPath(p, baseRoot || undefined);
        return full ? canonicalRealRoot(full) : null;
      } catch {
        return null;
      }
    };
    for (const p of team?.paths ?? []) addRoot(resolveTop(p));
    for (const lane of team?.lanes ?? []) {
      const lp = [...(lane?.paths ?? []), ...(lane?.path ? [lane.path] : [])];
      for (const p of lp) addRoot(resolveTop(p));
    }
  }
  if (registered.size === 0) return null;

  const top = repoToplevel(cwd);
  if (top) {
    try {
      const canon = realpathSync(top);
      const key = normRepoKey(canon);
      if (registered.has(key)) return { repoRoot: registered.get(key), repoId: key };
      return null;
    } catch {
      return null;
    }
  }
  try {
    lstatSync(cwd);
    return null;
  } catch (err) {
    if (err?.code !== "ENOENT") return null;
    const resolvedCwd = path.resolve(cwd);
    const matches = [...registered.entries()].filter(([, repoRoot]) =>
      resolvedCwd === resolveManagedWorktreePath(repoRoot, path.basename(cwd)));
    if (matches.length === 1) {
      return { repoRoot: matches[0][1], repoId: matches[0][0] };
    }
    return null;
  }
}

function consistentLabel(key, primary, secondary) {
  const a = typeof primary?.[key] === "string" ? primary[key].trim() : "";
  const b = typeof secondary?.[key] === "string" ? secondary[key].trim() : "";
  if (a && b && a !== b) return { ok: false, value: "" };
  return { ok: true, value: a || b };
}

/**
 * Resolve the Review target branch and exact full tip from server-stamped Review range metadata
 * and verify the attested verdict's commit in `repoRoot`. Never infers from HEAD or ambiguous hashes.
 */
export async function resolveReviewTargetBinding({ labels, freshLabels, verdict, repoRoot, git = defaultGit }) {
  if (!repoRoot || !verdict?.line) return null;

  const tipCheck = consistentLabel("vs.review-tip", labels, freshLabels);
  const branchCheck = consistentLabel("vs.review-branch", labels, freshLabels);
  const baseCheck = consistentLabel("vs.review-base", labels, freshLabels);
  if (!tipCheck.ok || !branchCheck.ok || !baseCheck.ok) return null;

  const stampedTip = tipCheck.value.toLowerCase();
  const stampedBranch = branchCheck.value;
  const stampedBase = baseCheck.value.toLowerCase();

  if (!FULL_TIP_RE.test(stampedTip)) return null;
  if (!isValidBranchName(stampedBranch)) return null;
  if (stampedBase && !FULL_TIP_RE.test(stampedBase)) return null;

  // Check caller-supplied branch label and verdict.branch for consistency with server-stamped branch.
  for (const src of [labels, freshLabels]) {
    if (typeof src?.branch === "string" && src.branch.trim()) {
      const normalized = src.branch.trim().replace(/^origin\//, "");
      if (normalized !== stampedBranch) return null;
    }
  }
  if (typeof verdict.branch === "string" && verdict.branch.trim()) {
    const normalized = verdict.branch.trim().replace(/^origin\//, "");
    if (normalized !== stampedBranch) return null;
  }

  // Conflicting reviewRange aliases across labels invalidate the binding (matching E2a foldIdentity).
  const rangeValues = new Set();
  for (const src of [labels, freshLabels]) {
    if (!src) continue;
    for (const k of REVIEW_RANGE_LABEL_KEYS) {
      if (typeof src[k] === "string" && src[k].trim()) rangeValues.add(src[k].trim());
    }
  }
  if (rangeValues.size > 1) return null;

  const parsed = parseVerdictLine(verdict.line);
  if (!parsed || typeof parsed.hash !== "string" || !HEX_REF_RE.test(parsed.hash)) return null;
  const verdictHash = parsed.hash.toLowerCase();
  if (!stampedTip.startsWith(verdictHash)) return null;
  if (parsed.base && stampedBase && !stampedBase.startsWith(String(parsed.base).toLowerCase())) return null;

  // Resolve the attested verdict commit inside the registered repository.
  // `git rev-parse --verify` fails closed on missing or ambiguous abbreviated hashes.
  const resolvedOut = await git(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${verdictHash}^{commit}`]);
  const resolvedTip = typeof resolvedOut === "string" ? resolvedOut.trim().toLowerCase() : "";
  if (!FULL_TIP_RE.test(resolvedTip)) return null;
  if (resolvedTip !== stampedTip || !resolvedTip.startsWith(verdictHash)) return null;

  return {
    branch: stampedBranch,
    tip: resolvedTip,
  };
}
