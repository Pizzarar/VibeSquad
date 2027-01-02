// idea-2746. Rebuild from immutable Review spawns, including swept worktrees.
// Short-lived export snapshot only. Each rebuild replays bugs and recovered history.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readdirSync, readSync } from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { resolveProjectPath } from "./brief-path.mjs";
import { readInboxCards } from "./inbox.mjs";
import { classifyRisk, STAKES_VALUES } from "./risk-classifier.mjs";
import { branchWriterRuns, familyModelKeyOf, reviewBranchesOf, reviewFamilyOf, REVIEW_RANGE_LABEL_KEYS } from "./review-writer.mjs";
import { clearConfigWarning, recordConfigWarning } from "./user-settings.mjs";
import { entryVerdict, isDocsTarget, isReviewerAgent, isTargetStamp, isTargetVerdictRecord, parseVerdictLine, reviewVerdict, verifyReviewerChainScopeSync } from "./verdict.mjs";
import { feedFoldLine, finishFold, newFoldState } from "./backend/runner-backend.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";

const threshold = 10;
const snapshot = (asOf = null, records = [], groups = []) => ({ version: 1, asOf, threshold, records, groups });
const key = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const unique = items => [...new Set(items.filter(Boolean))].sort();
const only = items => items.length === 1 ? items[0] : null;
const hash = value => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const stampHash = value => typeof value === "string" && /^(?:[a-f0-9]{7,40}|[a-f0-9]{64})$/i.test(value);
const compatiblePrefixes = (left, right) => left.startsWith(right) || right.startsWith(left);
function iso(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const date = new Date(value);
  return date.getTime() >= 0 && date.getTime() <= Date.now() ? date.toISOString() : null;
}
const byTime = (a, b) => (a.at ?? "").localeCompare(b.at ?? "") || a.id.localeCompare(b.id);
const inflight = new Map();

// Bound cache memory to one completed home. Never cache unavailable scans.
let recent;
export async function readEarnedTrust(home, { fresh = false } = {}) {
  if (!home || isForbiddenRealHome(home)) return snapshot();
  home = resolve(home);
  if (!inflight.has(home)) {
    if (!fresh && recent?.home === home && recent.until > Date.now()) return recent.value;
    const scan = new Promise(resolveScan => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { earnedTrustHome: home }, execArgv: [] });
      const timer = setTimeout(() => {
        resolveScan(snapshot());
        void worker.terminate();
      }, 120_000);
      worker.once("message", msg => {
        if (msg?.warning && msg?.snapshot) {
          recordConfigWarning(msg.warning.file, msg.warning.label, msg.warning.message);
          resolveScan(msg.snapshot);
          return;
        }
        resolveScan(msg);
      });
      worker.once("error", () => resolveScan(snapshot()));
      worker.once("exit", () => {
        clearTimeout(timer);
        resolveScan(snapshot());
      });
    });
    inflight.set(home, scan.then(value => {
      if (value.asOf) {
        clearConfigWarning(join(home, "inbox.json"));
        recent = { home, value, until: Date.now() + 60_000 };
      } else if (recent?.home === home) recent = undefined;
      return value;
    }).finally(() => inflight.delete(home)));
  }
  return inflight.get(home);
}

function optional(read, fallback) {
  try { return read(); } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return fallback;
  }
}
const json = (file, fallback) => optional(() => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")), fallback);
// Appends can race a scan. Report location without logging prompt contents
// or adding fields to v1. Damaged evidence for a known run cannot earn credit.
function parseEvent(line, file, number, reasons) {
  try {
    const event = JSON.parse(line);
    if (event && typeof event === "object" && !Array.isArray(event)) return event;
  } catch {}
  console.warn(`earned-trust: malformed-jsonl ${basename(file)}:${number}`);
  reasons?.push("malformed-jsonl");
}
function* lines(file, reasons) {
  let number = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    number++;
    if (!line.trim()) continue;
    const event = parseEvent(line, file, number, reasons);
    if (event) yield event;
  }
}

// Read just the created event for discovery, never parse prompts as evidence.
function created(file, buffer) {
  const fd = openSync(file, "r");
  const limit = buffer.length;
  try {
    let end = 0;
    while (true) {
      // Finish an oversized first line solely to identify its unit. Keep the
      // shared discovery buffer small and never promote a retry in its place.
      if (end === buffer.length) buffer = Buffer.concat([buffer], end * 2);
      const n = readSync(fd, buffer, end, Math.min(16384, buffer.length - end));
      if (!n) break;
      const newline = buffer.subarray(end, end + n).indexOf(10);
      if (newline >= 0) { end += newline; break; }
      end += n;
    }
    const event = parseEvent(buffer.toString("utf8", 0, end), file, 1);
    if (!event) return;
    if (event.type !== "created") {
      console.warn(`earned-trust: missing creation event ${basename(file)}`);
      return;
    }
    return { event, oversized: end > limit };
  } finally { closeSync(fd); }
}

function collectUnits(home) {
  const seen = new Set(), units = new Map();
  const buffer = Buffer.allocUnsafe(2 ** 20);
  const runnerDir = join(home, "runner");
  const foldedCache = new Map();
  const loadRunnerAgent = (ancId) => {
    if (!/^rn-[\w-]+$/.test(String(ancId ?? ""))) return null;
    if (foldedCache.has(ancId)) return foldedCache.get(ancId);
    for (const sub of ["agents", "agents-archive"]) {
      const f = join(runnerDir, sub, `${ancId}.jsonl`);
      let raw;
      try {
        raw = readFileSync(f, "utf8");
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        foldedCache.set(ancId, null);
        return null;
      }
      const st = newFoldState();
      for (const line of raw.split("\n")) {
        if (!line) continue;
        feedFoldLine(st, line);
        if (st.invalidLine) break;
      }
      const folded = st.invalidLine ? null : finishFold(ancId, st, runnerDir, process.env, null);
      foldedCache.set(ancId, folded ?? null);
      return folded ?? null;
    }
    foldedCache.set(ancId, null);
    return null;
  };
  for (const sub of ["agents", "agents-archive"]) {
    const dir = join(home, "runner", sub);
    const names = sub === "agents" ? readdirSync(dir) : optional(() => readdirSync(dir), []);
    for (const name of names.sort()) {
      if (!/^rn-[\w-]+\.jsonl$/.test(name) || seen.has(name)) continue;
      const file = join(dir, name);
      const opening = created(file, buffer);
      if (!opening) continue;
      seen.add(name);
      const { meta = {}, provider, model, cwd, ts } = opening.event;
      const { labels = {} } = meta;
      if (labels["vs.shadow-trial"] || labels["vs.shadow"] || labels.shadow || labels.digestFor || isTargetStamp({ labels })) continue;
      const agent = { ...meta, labels, provider, model: meta.model ?? model, cwd, id: name.slice(0, -6), file, at: iso(ts) };
      const team = meta.team || labels.team, lane = meta.lane || labels.lane;
      const review = isReviewerAgent(agent);
      const stamped = labels["vs.review-branch"];
      // UX and other non-code profiles can have a Tier A stamp too.
      if (stamped && !review) continue;
      let chainScope = null;
      if (review) {
        const folded = loadRunnerAgent(agent.id);
        const scopeCheck = verifyReviewerChainScopeSync({ id: agent.id, agent: folded ?? agent, loadAgent: loadRunnerAgent });
        if (scopeCheck.reason === "target-scoped") continue;
        chainScope = folded ? scopeCheck : { ok: false, reason: "incomplete", detail: `unreadable reviewer log (${agent.id})` };
      }
      const branches = reviewBranchesOf(labels, cwd);
      const branch = stamped || branches[0];
      if (!branch || (!review && !branchWriterRuns(branch, [agent]).length)) continue;
      // Resolve explicit plan/docs targets before recording any scope or
      // lane conflicts. An absent or unclear verdict still counts as an attempt.
      if (review) {
        agent.notes = opening.oversized ? ["unknown-first-attempt"] : [];
        if (chainScope && !chainScope.ok) agent.notes.push("unverified-chain");
        if (!opening.oversized) agent.reply = firstReply(agent, agent.notes);
        if (agent.reply?.kind === "non-code") continue;
      }
      const id = key("unit", team, branch.toLowerCase());
      if (!units.has(id)) units.set(id, { id, team, branch, reviews: [], writers: [] });
      const unit = units.get(id);
      if (!lane || branches.some(b => b !== branch.toLowerCase()) || (meta.team && labels.team && meta.team !== labels.team) ||
          (meta.lane && labels.lane && meta.lane !== labels.lane)) unit.conflict = true;
      (review ? unit.reviews : unit.writers).push(agent);
    }
  }
  return [...units.values()];
}

function attestations(home) {
  const result = new Map();
  const dir = join(home, "teams");
  for (const team of optional(() => readdirSync(dir, { withFileTypes: true }), [])) {
    if (!team.isDirectory()) continue;
    const file = join(dir, team.name, "log.jsonl");
    optional(() => {
      for (const event of lines(file)) {
        const att = entryVerdict(event);
        if (!att || isTargetVerdictRecord(att) || isTargetVerdictRecord(event.verdict)) continue;
        if (!result.has(att.reviewer)) result.set(att.reviewer, []);
        result.get(att.reviewer).push({ team: team.name, line: att.line });
      }
    });
  }
  return result;
}

// A later turn of the same agent is also a retry. Reassemble streamed output
// up to its first completion, ignoring tool results, prompts and digest prose.
function firstReply(agent, reasons) {
  let text = "";
  for (const e of lines(agent.file, reasons)) {
    if (e.type === "meta" && e.patch?.model !== undefined && e.patch.model !== agent.model) return null;
    if (e.type === "output") text += e.text ?? "";
    if (e.type === "tool" && e.phase === "call") text = "";
    if (e.type === "error" || e.type === "exit") break;
    if (e.type === "turn_done") {
      if (e.stopReason && !["end_turn", "success", "stop"].includes(e.stopReason)) break;
      const result = reviewVerdict(text);
      if (!reasons.length && result?.kind !== "code") {
        // Count distinct target lines only when identifying non-code reviews.
        const targets = [...new Set(text.split(/\r?\n/).map(line => line.trimEnd()))]
          .map(parseVerdictLine).filter(Boolean);
        if (targets.length === 1 && (isDocsTarget(targets[0].hash) || result?.kind === "plan")) {
          return { kind: "non-code" };
        }
      }
      return result;
    }
  }
  return null;
}

export function earnedTrustVerdictOf(agent, team, attest, reasons) {
  const tip = agent.labels["vs.review-tip"];
  if (!stampHash(tip)) return null;
  const base = agent.labels["vs.review-base"];
  const source = agent.reply;
  const valid = v => v?.kind === "code" && compatiblePrefixes(tip.toLowerCase(), v.sha) &&
    (base == null ? !v.base : stampHash(base) && (!v.base || compatiblePrefixes(base.toLowerCase(), v.base)));
  if (!valid(source)) {
    reasons.push(source ? "stale-verdict" : "missing-verdict");
    return null;
  }
  // The longest observed prefix captures every compatible shorter prefix.
  let longestTip = source.sha;
  let longestBase = source.base;
  for (const entry of attest.get(agent.id) ?? []) {
    const v = reviewVerdict(entry.line);
    if (entry.team !== team || !valid(v) || v.verdict !== source.verdict || v.high !== source.high ||
        !compatiblePrefixes(longestTip, v.sha) ||
        Boolean(longestBase) !== Boolean(v.base) || (longestBase && !compatiblePrefixes(longestBase, v.base))) {
      reasons.push("conflicting-verdict");
      break;
    }
    if (v.sha.length > longestTip.length) longestTip = v.sha;
    if (v.base && v.base.length > longestBase.length) longestBase = v.base;
  }
  return source;
}

// Resolve managed worktree names against the Squad registry. Never run git in
// an arbitrary directory supplied by a runner label, or depend on a live branch.
function repositoryRoots(home, teamId) {
  const roots = new Map();
  for (const team of json(join(home, "teams.json"), { teams: [] }).teams) {
    if (teamId !== undefined && team.id !== teamId) continue;
    const paths = [...(team.paths ?? []), ...(team.lanes ?? []).flatMap(l => [...(l.paths ?? []), l.path])];
    const candidates = unique(paths.filter(Boolean).map(p => resolveProjectPath(p, home) ||
      (process.env.VIBESQUAD_ROOT && resolveProjectPath(p, process.env.VIBESQUAD_ROOT))));
    roots.set(team.id, candidates);
  }
  return roots;
}

// v1 exposes the basename only. Recover a unique registered root for the
// original review's team without putting local paths into usage exports.
export function earnedTrustRepositoryRoot(home, team, repo) {
  const roots = repositoryRoots(home, team).get(team) ?? [];
  return only(roots.filter(p => basename(p) === repo));
}

function repositories(home) {
  const roots = repositoryRoots(home);
  return unit => {
    const names = unique([...unit.reviews, ...unit.writers].map(a =>
      a.cwd?.replaceAll("\\", "/").match(/\/worktrees\/([^/]+)\/[^/]+\/?$/i)?.[1]));
    const candidates = (roots.get(unit.team) ?? []).filter(p => !names.length || names.includes(basename(p)));
    const root = only(candidates);
    return { root, repo: root ? basename(root) : only(names) };
  };
}

// Include deleted, renamed and reverted paths throughout the assigned range.
// Match review-risk: count resolutions relative to a clean merge, falling
// back to all parent diffs for octopus merges that Git cannot remerge.
function changedPaths(root, labels) {
  const base = labels["vs.review-base"], tip = labels["vs.review-tip"];
  if (!root || !hash(base) || !hash(tip)) return [];
  const git = (...args) => execFileSync("git", ["--no-optional-locks", "--no-replace-objects", ...args], {
    cwd: root, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", windowsHide: true,
  });
  try {
    git("merge-base", "--is-ancestor", base, tip);
    const paths = (...flags) => git("log", "--no-ext-diff", "--format=", "--name-only", "-z", "--no-renames",
      ...flags, base + ".." + tip, "--");
    const changes = paths("--max-parents=2", "--remerge-diff");
    const octopus = paths("--min-parents=3", "--diff-merges=separate");
    return unique((changes + octopus).split("\0"));
  } catch { return []; }
}

function protectedPath(p) {
  const words = p.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2").replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
  return /(?:^|[^a-z0-9])(?:auth\w*|remote\w*|owner\w*|ssh|meshnet|permissions?|access-control)(?:$|[^a-z0-9])/.test(words);
}

// Stable ownership is the top-level component, with one feature level
// inside src/. Companion tests and docs follow the changed source. Mirrored
// paths (test/server/..., docs/src/cards/...) retain explicit ownership even
// without source. Standalone unowned tests/docs stay in their own area.
// Risk classification always sees every path, regardless of this grouping.
function areasOf(paths) {
  const owners = [], companions = [];
  for (const path of paths) {
    const parts = posix.dirname(path).split("/");
    if (["test", "tests", "docs", "__tests__"].includes(parts[0])) {
      const companion = parts.shift();
      if (!["src", "server", "runner", "cli"].includes(parts[0])) {
        companions.push(companion);
        continue;
      }
    }
    owners.push(parts.slice(0, parts[0] === "src" ? 2 : 1).join("/"));
  }
  return unique(owners.length ? owners : companions);
}

function collectStakes(labels, levels, reasons) {
  const route = labels["vs.route"]?.match(/(?:^|\s)stakes=(\S+)/)?.[1];
  if (!labels.stakes && !route) reasons.push("unknown-stakes");
  for (const level of [labels.stakes, route, labels["vs.min-stakes"]].filter(Boolean)) {
    if (STAKES_VALUES.includes(level)) levels.add(level);
    else reasons.push("unknown-stakes");
  }
  if (labels["vs.owner-only"] || labels.ownerOnly || labels["vs.remote"] || labels["vs.auth"]) {
    levels.add("tierA-security");
    reasons.push("protected-scope");
  }
  // A previously recorded risk floor cannot be downgraded by a rule change.
  if (labels["vs.risk"]) {
    let matches;
    try { matches = JSON.parse(labels["vs.risk"]); } catch {}
    if (!Array.isArray(matches)) {
      reasons.push("malformed-risk");
      return;
    }
    for (const match of matches) {
      const floor = match?.floor;
      if (STAKES_VALUES.includes(floor)) levels.add(floor);
      else reasons.push("unknown-stakes");
    }
  }
}

function evidence(unit, repository, attest) {
  const { team, branch, reviews, writers } = unit;
  const reasons = reviews.flatMap(agent => agent.notes);
  const first = reviews.sort(byTime)[0], writer = writers.sort(byTime)[0];
  const labels = first?.labels ?? {};
  const { root, repo } = repository(unit);
  if (!team || unit.conflict || !root) reasons.push("unknown-scope");
  if (!first) reasons.push("unreviewed");
  if (!first?.at || (reviews.length > 1 && first.at === reviews[1].at)) reasons.push("unknown-first-attempt");
  if (!labels["vs.review-branch"] || !hash(labels["vs.review-tip"]) || !hash(labels["vs.review-base"]) ||
      !/^[a-z0-9-]+(?:\+[a-z0-9-]+)*$/.test(labels["vs.review-writers"] ?? ""))
    reasons.push("missing-review-stamp");
  if (REVIEW_RANGE_LABEL_KEYS.some(k => labels[k]) || labels["vs.review-evidence"] === "delta") reasons.push("partial-review");
  if (reviews.some(r => r.notes?.includes("unverified-chain"))) reasons.push("unverified-chain");

  const paths = [];
  const stakesSeen = new Set();
  const stampedFamilies = [];
  const results = [];
  for (const run of [...reviews, ...writers]) collectStakes(run.labels, stakesSeen, reasons);
  // Keep the first verdict, but fail closed even after a clean PASS if a
  // later review changes tip or lacks a valid verdict for its stamped range.
  for (const run of reviews) {
    const l = run.labels;
    const names = changedPaths(root, l);
    if (!names.length) reasons.push("missing-paths");
    paths.push(...names);
    if (l["vs.review-writers"]) stampedFamilies.push(...l["vs.review-writers"].split("+"));
    if (l["vs.review-tip"] !== labels["vs.review-tip"]) reasons.push("changed-tip");
    results.push(earnedTrustVerdictOf(run, team, attest, reasons));
  }
  const floor = classifyRisk(paths).floorStakes;
  if (floor) stakesSeen.add(floor);
  if (paths.some(protectedPath)) {
    stakesSeen.add("tierA-security");
    reasons.push("protected-scope");
  }
  const stakes = STAKES_VALUES.find(level => stakesSeen.has(level)) ?? null;
  if (stakes !== "normal") reasons.push("non-normal-stakes");
  const areas = areasOf(paths);
  const area = only(areas);
  if (!area) reasons.push(areas.length ? "multiple-areas" : "unknown-area");

  // Use the actual runner provider/model, never the requested profile. A
  // family stamp alone cannot identify a model line (or prove a single one).
  const family = a => a?.provider && a.model && reviewFamilyOf(a.provider, a.model);
  const reviewerFamily = family(first) || null;
  const models = writers.flatMap(a => {
    const runs = [a];
    if (labels["vs.review-tip"]) {
      for (const e of lines(a.file, reasons)) {
        if (e.type === "meta" && e.patch?.model !== undefined) runs.push({ ...a, model: e.patch.model });
      }
    }
    return runs;
  });
  const writerFamilies = unique([...stampedFamilies, ...models.map(family)]);
  const writerLines = unique(models.map(a => {
    const f = family(a), line = f && familyModelKeyOf(f, a.model);
    if (!line) reasons.push("unknown-writer-line");
    return line ? f + ":" + line : null;
  }));
  const writerLine = writerFamilies.length === 1 && !reasons.includes("unknown-writer-line") ? only(writerLines) : null;
  if (!writer || !writer.at || writer.at >= first?.at) reasons.push("missing-original-writer");
  if (writers.some(a => a.at >= first?.at)) reasons.push("later-writer");
  if (writerFamilies.length > 1 || writerLines.length > 1) reasons.push("mixed-writers");
  if (!writerLine) reasons.push("unknown-writer-line");
  if (first && (!reviewerFamily || writerFamilies.includes(reviewerFamily))) reasons.push("not-independent");
  const result = results[0];
  if (!result) reasons.push("missing-verdict");
  const laterHigh = reviews.slice(1).filter((_, i) => results[i + 1]?.high).map(a => a.at);
  if (laterHigh.length) reasons.push("later-high");
  const groupId = repo && area && stakes && writerLine ? key("group", repo, area, stakes, writerLine) : null;
  const eligible = reasons.length === 0;
  const record = {
    unitId: unit.id, groupId, repo, area, stakes, writerLine, writerFamilies, branch,
    tip: hash(labels["vs.review-tip"]) ? labels["vs.review-tip"] : null,
    reviewerId: first?.id ?? null, reviewerFamily, firstAt: first?.at ?? null,
    verdict: result?.verdict ?? null, high: result?.high ?? null,
    eligible, clean: eligible && result.verdict === "PASS" && !result.high,
    excludedReasons: unique(reasons), bugIds: [],
  };
  return {
    record, id: unit.id, team, areas, writerLines, stakesSeen, laterHigh, at: first ? first.at : writer?.at,
    tips: unique(reviews.map(a => a.labels["vs.review-tip"]).filter(hash)), bugs: [],
  };
}

// A lane-local fix or a related idea is not a causal link. Match explicit
// origin references in the inbox to an original unit, branch or commit.
// The ledger supplies merge SHA aliases only, never PASS or streak evidence.
function linkBugs(home, rows) {
  // Missing inbox.json yields []. Damaged or unreadable inbox.json throws
  // EINBOX_UNREADABLE so the scan fails closed instead of ignoring linked bugs.
  const inbox = readInboxCards(home, { rewriteBom: false });
  if (!inbox.length) return;
  const merges = new Map();
  optional(() => {
    for (const entry of lines(join(home, "runner", "usage-ledger.jsonl"))) {
      if (entry.kind !== "unit" || !hash(entry.sha)) continue;
      const k = key(entry.repo, entry.unit);
      if (!merges.has(k)) merges.set(k, []);
      merges.get(k).push(entry.sha);
    }
  });
  for (const bug of inbox) {
    if (!bug?.id) continue;
    const links = [...String(bug.text ?? "").matchAll(/\b(?:bug-of|introduced by|caused by|regression (?:from|in))[:\s]+[^\w]*([\w./-]+)/gi)];
    for (const target of unique([bug.originUnitId, bug.originBranch, bug.originTip, ...links.map(m => m[1].replace(/\.$/, ""))])) {
      const hits = rows.filter(({ team, record: r, tips }) => {
        if (bug.teamId && team !== bug.teamId) return false;
        if (target === r.unitId || target === r.branch) return true;
        const aliases = merges.get(key(r.repo, r.branch)) ?? [];
        return /^[a-f0-9]{7,64}$/.test(target) && [...tips, ...aliases].some(t => t.startsWith(target));
      });
      for (const row of hits) {
        row.bugs.push({ at: iso(bug.createdAt), ambiguous: hits.length > 1 });
        const r = row.record;
        r.bugIds = unique([...r.bugIds, bug.id]);
        r.clean = false;
      }
    }
  }
}

function plausible(group, row) {
  const { record: r, areas, writerLines, stakesSeen } = row;
  if (r.repo && r.repo !== group.repo) return false;
  if (areas.length && !areas.includes(group.area)) return false;
  if (stakesSeen.size && !stakesSeen.has(group.stakes)) return false;
  if (writerLines.includes(group.writerLine)) return true;
  // A second family in the stamp may have no surviving writer run. In that
  // case every line of that family is a candidate, even with another known line.
  const family = group.writerLine.split(":")[0];
  return !r.writerFamilies.length || (r.writerFamilies.includes(family) &&
    (!writerLines.some(line => line.startsWith(family + ":")) || r.excludedReasons.includes("unknown-writer-line")));
}

function replay(rows) {
  const groups = new Map();
  for (const { record: r } of rows) {
    if (!r.groupId || groups.has(r.groupId)) continue;
    const { groupId, repo, area, stakes, writerLine } = r;
    groups.set(groupId, {
      groupId, repo, area, stakes, writerLine, streak: 0, eligible: stakes === "normal",
      qualified: false, triggerUnitId: null, qualifiedAt: null,
      blockedReasons: stakes === "normal" ? [] : ["non-normal-stakes"],
    });
  }
  const events = [], seenTimes = new Map();
  for (const row of rows) {
    const { record: r, areas, writerLines, at, bugs } = row;
    const affected = [...groups.values()].filter(g => plausible(g, row));
    for (const group of affected) {
      if (group.groupId !== r.groupId && r.clean) continue;
      const timeKey = group.groupId + at;
      const simultaneous = seenTimes.get(timeKey);
      if (simultaneous) simultaneous.ambiguous = true;
      const ambiguous = !at || !!simultaneous || areas.length > 1 || writerLines.length > 1 ||
        r.writerFamilies.length > 1 || (!r.groupId && affected.length > 1) || bugs.some(b => b.ambiguous);
      const reason = r.excludedReasons.find(s => s.includes("high")) ?? (r.high ? "high" :
        r.bugIds.length ? "linked-bug" : r.excludedReasons[0] ?? "failed-first-review");
      const event = { group, at, record: r, reason, ambiguous };
      seenTimes.set(timeKey, event);
      events.push(event);
      // Apply delayed reports at discovery too. Ten clean units between the
      // originating change and a late report cannot preserve qualification.
      for (const bug of bugs) events.push({ group, at: bug.at, reason: "linked-bug" });
      for (const at of row.laterHigh) events.push({ group, at, reason: "later-high" });
    }
  }
  const last = "9999-12-31T23:59:59.999Z";
  events.sort((a, b) => (a.at ?? last).localeCompare(b.at ?? last) || Number(!a.record) - Number(!b.record));
  // An ambiguous unit resets every plausible streak. Only a strictly
  // later, unambiguous original in that exact group can lift the freeze.
  // Ties freeze both originals, and undated events sort last.
  for (const { group: g, at, record, reason, ambiguous } of events) {
    if (g.stakes !== "normal") continue;
    if (ambiguous || !at) g.eligible = false;
    else if (record?.groupId === g.groupId) g.eligible = true;
    if (!g.eligible || !record?.clean) {
      g.streak = 0;
      g.qualified = false;
      g.triggerUnitId = g.qualifiedAt = null;
      g.blockedReasons = [g.eligible ? reason : "ambiguous-history"];
    } else {
      g.blockedReasons = [];
      if (++g.streak === threshold) {
        g.qualified = true;
        g.triggerUnitId = record.unitId;
        g.qualifiedAt = at;
      }
    }
  }
  return [...groups.values()];
}

function scan(home) {
  const units = collectUnits(home);
  const repository = repositories(home), attest = attestations(home);
  const rows = units.map(unit => evidence(unit, repository, attest)).sort(byTime);
  linkBugs(home, rows);
  return snapshot(new Date().toISOString(), rows.map(row => row.record), replay(rows));
}

if (parentPort && workerData?.earnedTrustHome) {
  try {
    parentPort.postMessage(scan(workerData.earnedTrustHome));
  } catch (err) {
    if (err?.code === "EINBOX_UNREADABLE") {
      parentPort.postMessage({
        snapshot: snapshot(),
        warning: { file: join(workerData.earnedTrustHome, "inbox.json"), label: "inbox.json", message: err.message },
      });
    } else {
      throw err;
    }
  }
}
