#!/usr/bin/env node
// Perfection audit run (PLAN_PERFECTION_AUDIT A2). The run follows docs/lanes/perfection/AUDIT_BRIEF.md, which reads
// docs/lanes/perfection/AUDIT_CHECKLIST.md.
//   node scripts/audit-perfection.mjs [--since <ISO>] [--json]
//       -> compact W1 and Trust scorecards (default window: last 24 hours) and preference candidates.
//   node scripts/audit-perfection.mjs collect [--dir <runner/agents>] [--since <ISO>] [--repo <git dir>]
//       -> JSON { findings: [...], w1: [...], trust: [...], prefs: [...] } and readable summaries on stderr.
//   node scripts/audit-perfection.mjs file <findings.json|-> [--dry-run]
//       -> files each finding as one inbox item (lane perfection, source "audit:perfection"), deduped against OPEN items and keys archived/rejected in the last 14 days.
// A finding is { key, text, evidence, risky?, gate? }. `key` is the stable dedupe id; risky/owner-only ones also go to `vs log needs-you`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, fork, spawn } from 'node:child_process';
import { killTree } from '../runner/spawn.mjs';
import { addInboxCards, readInboxCards, triageInboxCards, buildConciseTitle } from '../server/inbox.mjs';
import { normalizeNeedsYouGate } from '../server/needs-you-fields.mjs';
import { canonicalFamily, catalogFallbacks, crossLineProviderOf, lineageOfModel, poolOfRun, registryRow } from '../server/provider-registry.mjs';
import { buildCatalog, probeModelLists } from '../server/providers-catalog.mjs';
import { loadTierLadder, routeProviderFamily, stakesLadderPath } from '../server/stakes-ladder.mjs';
import { migrateModelId } from '../server/model-ids.mjs';
import { audit, loadRuns, relayBucket, handoffBucket, fixerBucket, fixOfferBucket, scriptableTurnsBucket, gitMerges } from './audit-owner-stamps.mjs';
import { auditW1Scorecard, formatW1Decide, formatW1Desk, formatW1Duration, formatW1StallTexts } from './w1-scorecard.mjs';
import { createHash } from 'node:crypto';

const shortHash = (s) => createHash('sha1').update(String(s)).digest('hex').slice(0, 8);

export const AUDIT_SOURCE = 'audit:perfection';
/** Daily-bucket findings are only raised while their count is above these thresholds. */
export const MIN_STAMPS = 0;
export const MIN_EARLY_HANDOFFS = 0;
export const MULTI_IMPL_LISTED = 5;
export const STALE_USAGE_MS = 3 * 24 * 3600 * 1000;
const OPEN_STATUSES = new Set(['parked', 'accepted']);
const JUDGED_STATUSES = new Set(['archived', 'rejected']);
/** A key on a card archived/rejected within this window is a judged finding: not re-filed. */
export const JUDGED_WINDOW_MS = 14 * 24 * 3600 * 1000;
export const NEW_MODEL_KEY_PREFIX = 'new-model:';
const isPermanentJudgedKey = (key) => Boolean(key && key.startsWith(NEW_MODEL_KEY_PREFIX));
const KEY_RE = /\(audit-key: ([^)]+)\)/;

/** The one place the audit lane id is chosen. A1's findAuditLane replaces this body. */
export function auditLaneId() { return 'perfection'; }

// `name:YYYY-MM-DD` keys are a daily series: an open card of the same series is updated in place, not duplicated.
const seriesOf = (key) => /^(.+):\d{4}-\d{2}-\d{2}$/.exec(String(key))?.[1] ?? null;
const keyOf = (text) => KEY_RE.exec(String(text ?? ''))?.[1] ?? null;
const today = (now) => new Date(now).toISOString().slice(0, 10);

/** Render a finding as inbox text: summary, evidence, and the stable dedupe key. */
export function renderFinding(f) {
  return `${String(f.text).trim()} Evidence: ${String(f.evidence).trim()} (audit-key: ${f.key})`;
}

/**
 * File findings as inbox items. Skips any finding whose key is already on an OPEN audit:perfection item (or earlier in
 * the same batch). `needsYou(text)` is called for each filed risky finding. `dryRun` returns what would be filed.
 */
export function fileFindings(findings, { baseHome, dryRun = false, needsYou = () => {}, now = Date.now() } = {}) {
  const auditCards = readInboxCards(baseHome).filter((c) => c.source === AUDIT_SOURCE);
  const openCards = auditCards.filter((c) => OPEN_STATUSES.has(c.status));
  const open = new Set(openCards.map((c) => keyOf(c.text)).filter(Boolean));
  const judged = new Set(
    auditCards
      .filter((c) => {
        if (!JUDGED_STATUSES.has(c.status)) return false;
        const k = keyOf(c.text);
        if (!k) return false;
        return isPermanentJudgedKey(k) || now - Date.parse(c.updatedAt || c.createdAt) < JUDGED_WINDOW_MS;
      })
      .map((c) => keyOf(c.text))
      .filter(Boolean),
  );
  const filed = [];
  const updated = [];
  const skipped = [];
  for (const f of findings) {
    if (!f?.key || !f.text || !f.evidence) throw new Error(`finding needs key, text and evidence: ${JSON.stringify(f)}`);
    if (open.has(f.key) || judged.has(f.key)) { skipped.push(f.key); continue; }
    const series = seriesOf(f.key);
    const prev = series && openCards.find((c) => seriesOf(keyOf(c.text)) === series);
    open.add(f.key);
    if (prev) { updated.push({ id: prev.id, from: keyOf(prev.text), finding: f }); continue; }
    filed.push(f);
  }
  const lines = filed.map(renderFinding);
  if (!dryRun) {
    if (lines.length) addInboxCards({ ideas: lines, laneId: auditLaneId(), teamId: 'vibesquad', source: AUDIT_SOURCE, baseHome });
    for (const u of updated) triageInboxCards({ action: 'update', cardId: u.id, patch: { text: renderFinding(u.finding), title: buildConciseTitle(renderFinding(u.finding)) }, baseHome });
    for (const f of filed) if (f.risky) needsYou(renderFinding(f), f);
  }
  return {
    filed: filed.map((f, i) => ({ key: f.key, risky: !!f.risky, text: lines[i] })),
    updated: updated.map((u) => ({ id: u.id, from: u.from, key: u.finding.key, text: renderFinding(u.finding) })),
    skipped,
  };
}

/** usage-review:* inbox items in the audit lane still open after STALE_USAGE_MS. */
export function staleUsageReviewFindings({ baseHome, now = Date.now() } = {}) {
  return readInboxCards(baseHome)
    .filter((c) => c.laneId === auditLaneId() && String(c.source || '').startsWith('usage-review:') && OPEN_STATUSES.has(c.status))
    .filter((c) => now - Date.parse(c.createdAt) > STALE_USAGE_MS)
    .map((c) => ({
      key: `stale-usage-review:${c.id}`,
      text: `Open ${c.source} item ${c.id} is older than 3 days: triage it (accept/reject) or fix it. "${String(c.title || c.text).slice(0, 80)}".`,
      evidence: `inbox ${c.id} created ${c.createdAt}, status ${c.status}`,
    }));
}

const EFFORT_SUFFIX_RE = /-(?:minimal|low|medium|high|xhigh|max)$/i;
const IGNORED_CATALOG_MODEL_RE = /^gemini-pro-orchestrator(?:-|$)/i;

function modelOwnerProvider(modelId) {
  const bare = modelId.slice(modelId.lastIndexOf('/') + 1);
  // Older OpenAI reasoning model names do not carry the GPT family prefix.
  const family = lineageOfModel(bare) || (/^o[134](?:-|$)/i.test(bare) ? canonicalFamily('openai') : '');
  return crossLineProviderOf(family);
}

/** Normalize a model id for ladder comparison: migrate retired ids and strip trailing effort suffixes. */
export function normalizeLadderModelId(model) {
  if (typeof model !== 'string') return '';
  const migrated = migrateModelId(model.trim());
  return migrated.replace(EFFORT_SUFFIX_RE, '').trim();
}

async function defaultReadCatalog({ home, probeLists = probeModelLists, loadCatalog = buildCatalog, warn = (msg) => console.error(msg) } = {}) {
  const lists = await probeLists();
  for (const [prov, res] of Object.entries(lists ?? {})) {
    if (res?.error) warn(`audit-perfection: live model probe failed for ${prov} (falling back to ${res.source || 'static'}): ${res.error}`);
  }
  return loadCatalog({ home });
}

/**
 * Diff each provider's model catalog against the ladder (defaults + stored overrides) and its registered fallbacks.
 * Effort variants (e.g. gemini-4-neon-high -> gemini-4-neon) and retired aliases are normalized before comparing.
 * Cross-provider model entries (e.g. claude-* or gpt-* served through antigravity-cli) and orchestrator wrappers are skipped.
 * If the catalog cannot be read (provider offline / error), logs a warning and returns [] without throwing.
 */
export async function newModelFindings({ baseHome, catalog, readCatalog = defaultReadCatalog, ladder, probeLists, loadCatalog, warn = (msg) => console.error(msg) } = {}) {
  let cat = catalog;
  if (cat === undefined) {
    try {
      cat = await readCatalog({ home: baseHome, ...(probeLists ? { probeLists } : {}), ...(loadCatalog ? { loadCatalog } : {}), warn });
    } catch (err) {
      warn(`audit-perfection: catalog read failed: ${err?.message ?? err}`);
      return [];
    }
  }
  if (!cat || typeof cat !== 'object') return [];

  let lad = ladder;
  if (lad === undefined) {
    try {
      const file = baseHome ? path.join(baseHome, 'stakes-ladder.json') : stakesLadderPath();
      lad = loadTierLadder(file);
    } catch {
      return [];
    }
  }
  if (!lad || typeof lad !== 'object') return [];

  const ladderModels = new Map();
  for (const [prov, rungs] of Object.entries(lad)) {
    const fam = routeProviderFamily(prov) || String(prov).trim().toLowerCase();
    if (!fam || !rungs || typeof rungs !== 'object') continue;
    let set = ladderModels.get(fam);
    if (!set) { set = new Set(); ladderModels.set(fam, set); }
    for (const rung of Object.values(rungs)) {
      const model = migrateModelId(rung?.model);
      if (typeof model !== 'string') continue;
      const row = registryRow(model);
      const route = row?.id === model ? row.routeId ?? model : model;
      for (const id of [model, ...catalogFallbacks(fam, route)]) {
        const norm = normalizeLadderModelId(id);
        if (norm) set.add(norm.toLowerCase());
      }
    }
  }

  const findings = [];
  const seen = new Set();
  for (const [prov, entry] of Object.entries(cat)) {
    if (!entry || typeof entry !== 'object') continue;
    const fam = routeProviderFamily(entry.provider || prov) || String(prov).trim().toLowerCase();
    if (!fam) continue;
    const models = Array.isArray(entry.models) ? entry.models : [];
    const onLadder = ladderModels.get(fam) ?? new Set();
    for (const item of models) {
      const rawId = typeof item === 'string' ? item : item?.id;
      const norm = normalizeLadderModelId(rawId);
      if (!norm) continue;
      if (IGNORED_CATALOG_MODEL_RE.test(norm)) continue;
      const owner = modelOwnerProvider(norm);
      if (owner && owner !== fam && !poolOfRun(fam, norm)) continue;
      const normLower = norm.toLowerCase();
      if (onLadder.has(normLower)) continue;
      const dedupeKey = `${fam}/${normLower}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const source = typeof item === 'object' && item?.source ? item.source : 'catalog';
      findings.push({
        key: `${NEW_MODEL_KEY_PREFIX}${fam}/${normLower}`,
        text: `${fam}/${norm} seen in catalog, not on ladder: trial it as an arm?`,
        evidence: `providers-catalog ${fam} (${rawId}, ${source}) not on stakes-ladder`,
      });
    }
  }
  return findings;
}

/** Mechanical checks over the runner transcripts: scripts/audit-owner-stamps.mjs buckets 1-5 (reused, not reimplemented). */
export function transcriptFindings({ dir, since, until, repo = process.cwd(), now = Date.now() }) {
  const out = [];
  const day = today(now);
  const range = { dir, since, until };
  const stamps = audit(range);
  const nStamp = stamps.buckets['rubber stamp'] || 0;
  if (nStamp > MIN_STAMPS) out.push({ key: `rubber-stamps:${day}`, text: `${nStamp} owner rubber-stamp replies ("send it", "ok") in the window: decisions that should have run without asking.`, evidence: `audit-owner-stamps bucket 1, ${nStamp} of ${stamps.ownerInputs} owner inputs, top: ${JSON.stringify((stamps.topPhrases['rubber stamp'] || []).slice(0, 3))}` });
  const runs = loadRuns(dir);
  const relay = relayBucket(runs, range);
  if (relay.strict) out.push({ key: `owner-relay:${day}`, text: `${relay.strict} agent reports were relayed by the owner by hand instead of sent agent-to-agent.`, evidence: `audit-owner-stamps bucket 2 strict, examples ${JSON.stringify(relay.strictExamples.slice(0, 3))}` });
  const h = handoffBucket(runs, range);
  if (h.handoffs.under100k > MIN_EARLY_HANDOFFS) out.push({ key: `early-handoffs:${day}`, text: `${h.handoffs.under100k} lead handoffs happened below 100k context tokens (unneeded churn).`, evidence: `audit-owner-stamps bucket 3, by trigger ${JSON.stringify(h.byTrigger)}` });
  // Only merges inside the window count: for fix-after-merge (closed cards must not re-file) and for multi-implementer.
  const merges = gitMerges(repo).filter((m) => (since === undefined || m.ts >= since) && (until === undefined || m.ts <= until));
  const fx = fixerBucket(runs, merges);
  for (const [unit, branch] of fx.fixAfterMerge.slice(0, 5)) out.push({ key: `fix-after-merge:${unit}`, text: `Unit ${unit} started a fix less than 24h after ${branch} merged: the merge gate let a defect through.`, evidence: `audit-owner-stamps bucket 4 fixAfterMerge ${unit} <- ${branch}` });
  const mergedInWindow = new Set(merges.map((m) => m.branch));
  const multi = fx.multiWorker.filter(([unit]) => mergedInWindow.has(unit));
  if (multi.length) {
    const listed = multi.slice(0, MULTI_IMPL_LISTED).map(([u, n]) => `${u} (${n})`).join(', ');
    const more = multi.length > MULTI_IMPL_LISTED ? ` and ${multi.length - MULTI_IMPL_LISTED} more` : '';
    out.push({ key: `multi-implementer:${day}`, text: `${multi.length} units merged in the window used 2+ implementers (fixer passed around): ${listed}${more}.`, evidence: `audit-owner-stamps bucket 4 multiWorker, merges on master in window` });
  }
  const fo = fixOfferBucket(dir, range);
  if (fo.total) {
    const eg = fo.examples.slice(0, 3).map((e) => `${e.run} ${e.lane}/${e.role} [${e.kind}]`).join('; ');
    out.push({ key: `fix-offers:${day}`, text: `${fo.total} agent turns ended asking the owner instead of acting (${fo.total - fo.leanAsks} fix-offers, ${fo.leanAsks} lean-asks where the agent already had a lean) (R11).`, evidence: `audit-owner-stamps bucket 5, by lane ${JSON.stringify(fo.byLane)}, e.g. ${eg}` });
  }
  // Bucket 7: fixed-shape turns a script could do. One finding per top cluster, key stable per shape (not daily): fileFindings dedupes.
  for (const c of scriptableTurnsBucket(dir, range).clusters) {
    if (c.notScriptable) continue;
    const eg = c.examples.map((x) => `${x.run} @${new Date(x.ts).toISOString()}`).join('; ');
    out.push({ key: `scriptable:${shortHash(c.signature)}`, text: `Scriptable-turn candidate: ${c.n} turns (${c.runs} runs), ${c.tokens} tokens, $${c.costUsd.toFixed(2)}, shape [${c.signature}], roles ${c.roles.join(',')}. Candidate replacement: ${c.hint}.`, evidence: `audit-owner-stamps bucket 7, lanes ${c.lanes.join(',')}, median output ${c.medianOutChars} chars, e.g. ${eg}` });
  }
  return out;
}

async function w1Summary({ since }) {
  const header = `W1 Scorecard (unit: plan (proxy), since ${today(since)})`;
  try {
    const report = await auditW1Scorecard({ since, noLlm: true });
    const { friction, attribution, agreement, squadLevel } = report;
    const { timeToFirstMeaningfulDecision: first, minutesToClearDecide: clear,
      authorizedProgressDuringAbsence: progress, genuineVsAvoidableNeedsYou: blockers,
      outstandingQuestions, stallsByCause, topFormerOtherStallTexts, deliveryTimeCostPerPlan: delivery,
      exploreSpendPerUsefulDiscovery: explore, lostWorkDuplicateOpsRegressions: lost } = friction;
    const number = (value) => Number.isFinite(value) ? value.toFixed(2) : 'n/a';
    const percent = (share) => share == null ? 'n/a' : `${number(share * 100)}%`;
    const dollars = (value) => value == null ? 'n/a' : `$${number(value)}`;
    const count = (value) => Number.isFinite(value) ? value : 'n/a';
    const stalls = Object.entries(stallsByCause).filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1]).map(([cause, n]) => `${cause} ${n}`);
    const rescues = report.rescuesIncludingSquadLevel;
    const steering = report.steeringPerAcceptedPlan;
    const haiku = agreement.total;
    return [
      header,
      `Cohort ${report.startingCohort} | Done PASS ${report.donePassCount} (${percent(report.donePassShare)}) | Pushed ${report.pushedCount} (${percent(report.pushedShare)}) | Unfinished ${report.unfinished.length}`,
      `Rescues/plan ${number(rescues.mean)} (total ${rescues.total}, incl. squad ${squadLevel.rescues}) | Steering/plan ${number(steering.mean)} (${steering.total})`,
      `Attributed ${attribution.attributed}/${attribution.total} | Haiku-labeled ${haiku}/${attribution.total} (${percent(attribution.total ? haiku / attribution.total : null)}) | Reopened ${report.reopenedJudgments.total} | 8k guard ${number(report.briefGuard.perDay)}/day`,
      `Return->decision ${formatW1Duration(first.medianMs)} | Clear Decide ${formatW1Decide(clear)} | Absence progress: ${progress.donePass} done, ${progress.hubPushes} pushes`,
      `Needs-you: ${blockers.genuine} genuine / ${blockers.avoidable} avoidable | Open Desk questions: ${formatW1Desk(outstandingQuestions)}`,
      ...formatW1StallTexts(topFormerOtherStallTexts),
      `Stalls by cause: ${stalls.join(', ') || 'none'}`,
      `Delivery med ${dollars(delivery.cost.medianUsd)} (mean ${dollars(delivery.cost.meanUsd)}) | Explore ${dollars(explore.usdPerGo)}/GO | Dup ${count(lost.duplicateDispatches)} / Fix-after-merge ${count(lost.fixAfterMerge)} | Actual $: unset`,
    ];
  } catch {
    return [header, 'W1 data unavailable'];
  }
}

const trustAudit = fileURLToPath(new URL('./audit-trust.mjs', import.meta.url));
const TRUST_TIMEOUT_MS = 60_000;
const PREFS_TIMEOUT_MS = 90_000;

function formatTrustSummary(report) {
  const { ownerInputs, buckets } = report.comms.overall;
  const haiku = report.agreement.total;
  const rate = ({ count, per100 }) => `${count} (${per100 ?? 'n/a'}/100)`;
  const median = ({ medianMs, n }) => `${formatW1Duration(medianMs)} (n=${n})`;
  const timing = (stats) => `${median(stats)}, p90 ${formatW1Duration(stats.p90Ms)}`;
  const { revisionLatency, reopenedJudgments, timeToShip, ownerAttention } = report;
  const { cardToHandoff, handoffToDone, doneToPushed, total } = timeToShip;
  return [
    `Trust (since ${today(Date.parse(report.window.since))}) | ${ownerInputs} inputs | Haiku-labelled ${haiku}, without Haiku ${ownerInputs - haiku}`,
    `Presentation failures ${rate(buckets.presentation)} | Perspective requests ${rate(buckets.perspective)} | Repeated clarifications ${report.repeatedClarifications}`,
    `Revision latency median ${timing(revisionLatency)} | Reopened ${reopenedJudgments.total} (${reopenedJudgments.reversals} reversals, ${reopenedJudgments.deskReasks} Desk re-asks)`,
    `Ship medians | Card→handoff ${median(cardToHandoff)} | Handoff→done ${median(handoffToDone)} | Done→push ${median(doneToPushed)} | Total ${median(total)}`,
    `Owner attention | ${ownerAttention.averageInputsPerDay ?? 'n/a'} inputs/day | ${ownerAttention.activeMinutes} active min | ${ownerAttention.ownerTouchesPerUnit ?? 'n/a'} touches/merged unit`,
    `Desk answer latency median ${timing(ownerAttention.deskLatency)}`,
  ];
}

export async function trustSummary({ since, script = trustAudit, timeoutMs = TRUST_TIMEOUT_MS } = {}) {
  let child;
  let timer;
  let timedOut = false;
  try {
    const report = await new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      child = fork(script, [], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      child.once('message', resolve);
      child.once('error', reject);
      child.once('close', (code) => {
        if (timedOut) resolve(null);
        else reject(new Error(`Trust audit exited (${code})`));
      });
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child, { posix: { signal: 'SIGKILL' } });
      }, timeoutMs);
      // Leave time to finish the aggregate when model requests reach their cutoff.
      child.send({ since, deadline: deadline - 5000 });
    });
    if (timedOut) return [`Trust: unavailable (timed out after ${timeoutMs / 1000}s)`];
    return formatTrustSummary(report);
  } catch {
    return ['Trust: unavailable (trust audit failed)'];
  } finally {
    clearTimeout(timer);
  }
}

export async function preferenceSummary({ script = trustAudit, timeoutMs = PREFS_TIMEOUT_MS } = {}) {
  let timer;
  let timedOut = false;
  try {
    const report = await new Promise((resolve, reject) => {
      // Leave the root in our process group so POSIX killTree walks descendants,
      // including Haiku, which the runner starts in its own group.
      const child = spawn(process.execPath, [script, '--prefs', '--json'], {
        stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      });
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
      child.once('error', reject);
      child.once('close', (code) => resolve(code === 0 ? output : null));
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child, { posix: { signal: 'SIGKILL' } });
      }, timeoutMs);
    });
    if (timedOut) return [`Prefs: unavailable (timed out after ${timeoutMs / 1000}s)`];
    const { evidence, reviewed, candidates } = JSON.parse(report);
    const events = evidence.length;
    const count = candidates.length;
    const unavailable = reviewed.some(({ reason }) => reason === 'Haiku clarification judgment unavailable.');
    return [
      `Prefs: ${count} ${count === 1 ? 'candidate' : 'candidates'} (${events} ${events === 1 ? 'event' : 'events'})${unavailable ? ' — Haiku unavailable' : ''}`,
      ...candidates.map(({ title, rule, evidenceCount }) => `  ${title} (${evidenceCount} events) — ${rule}`),
    ];
  } catch {
    return ['Prefs: unavailable (preference audit failed)'];
  } finally {
    clearTimeout(timer);
  }
}

function parseArgs(argv) {
  const a = { _: [], dir: path.join(process.env.VIBESQUAD_HOME || path.join(os.homedir(), '.vibesquad'), 'runner', 'agents'), repo: process.cwd(), dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir') a.dir = argv[++i];
    else if (argv[i] === '--since') a.since = Date.parse(argv[++i]);
    else if (argv[i] === '--repo') a.repo = argv[++i];
    else if (argv[i] === '--dry-run') a.dryRun = true;
    else if (argv[i] === '--json') a.json = true;
    else a._.push(argv[i]);
  }
  return a;
}

/**
 * Build `vs log needs-you` CLI args for a risky external audit finding:
 * forward a genuine explicit hard gate when present; otherwise retain owner escalation
 * for uncertain risky findings via the existing fail-closed ambiguous-gate path
 * without inventing a hard-gate classification.
 */
export function buildNeedsYouArgs(text, finding = null) {
  const rawGate = typeof finding?.gate === 'string' ? finding.gate.trim() : '';
  const canonicalGate = normalizeNeedsYouGate(rawGate);
  const gate = canonicalGate || (rawGate && rawGate.toLowerCase() !== 'none' && !rawGate.startsWith('-') ? rawGate : 'uncertain');
  return ['log', 'needs-you', `perfection audit: ${String(text).slice(0, 300)}`, '--gate', gate];
}

function vsNeedsYou(text, finding = null) {
  const vs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'vs.mjs');
  try { execFileSync(process.execPath, [vs, ...buildNeedsYouArgs(text, finding)], { stdio: 'ignore' }); }
  catch (e) { console.error(`needs-you log failed: ${e?.message ?? e}`); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const verb = args._[0];
  const since = Number.isFinite(args.since) ? args.since : Date.now() - 24 * 3600 * 1000;
  if (verb === 'collect') {
    const findings = [
      ...(fs.existsSync(args.dir) ? transcriptFindings({ dir: args.dir, since, repo: args.repo }) : []),
      ...staleUsageReviewFindings({}),
      ...(await newModelFindings({})),
    ];
    const w1 = await w1Summary({ since });
    const trust = await trustSummary({ since });
    const prefs = await preferenceSummary();
    if (!args.json) console.error([...w1, ...trust, ...prefs].join('\n'));
    console.log(JSON.stringify({ findings, w1, trust, prefs }, null, 2));
  } else if (verb === undefined) {
    const w1 = await w1Summary({ since });
    const trust = await trustSummary({ since });
    const prefs = await preferenceSummary();
    console.log(args.json ? JSON.stringify({ w1, trust, prefs }, null, 2) : [...w1, ...trust, ...prefs].join('\n'));
  } else if (verb === 'file') {
    const src = args._[1];
    if (!src) { console.error('usage: audit-perfection.mjs file <findings.json|-> [--dry-run]'); process.exit(2); }
    const data = JSON.parse(fs.readFileSync(src === '-' ? 0 : src, 'utf8'));
    const res = fileFindings(Array.isArray(data) ? data : data.findings, { dryRun: args.dryRun, needsYou: vsNeedsYou });
    console.log(JSON.stringify({ dryRun: args.dryRun, filed: res.filed, updated: res.updated, skipped: res.skipped }, null, 2));
  } else {
    console.error('usage: audit-perfection.mjs collect [--dir d] [--since ISO] | file <findings.json|-> [--dry-run]');
    process.exit(2);
  }
}
