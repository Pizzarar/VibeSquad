// usa-100: weekly 4-week usage digest. Zero-token (no LLM calls): reads usage-ledger.jsonl (units, days), limits.jsonl,
// the model registry and the @usa inbox, writes <home>/runner/usage-weekly/<YYYY-Www>.md + latest.md, appends one
// idempotent `kind:"week"` row per ISO week to the ledger, and logs one `vs log metric` line.
import { readSchedulerState } from "./studio-scheduler.mjs";
import fs from "node:fs";
import path from "node:path";
import { nextCronRun } from "./schedules.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";
import { vibesquadHome } from "./user-settings.mjs";
import { isoWeek } from "./quota-alert.mjs";
import { readLimits as readLimitsDefault } from "./limits-read.mjs";
import { assessLedgerCoverage, readUsageLedger } from "./providers-catalog.mjs";
import { readInboxCards } from "./inbox.mjs";
import { modelRows } from "./provider-registry.mjs";

/** Mon 13:00Z. */
export const WEEKLY_CRON = "0 13 * * 1";
export const DRIFT_SLA_MS = 48 * 3600_000;
const DAY = 86400_000, WEEK = 7 * DAY;
const dirOf = (home) => path.join(home || vibesquadHome(), "runner", "usage-weekly");
export const latestPath = (home) => path.join(dirOf(home), "latest.md");
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const r2 = (n) => (n === null ? null : Math.round(n * 100) / 100);
const dayMs = (s) => Date.parse(`${String(s ?? "").slice(0, 10)}T00:00:00Z`);

/** Monday 00:00Z of the ISO week containing ms. */
export function weekStartMs(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY;
}

function readLimitRows(home) {
  if (isForbiddenRealHome(home)) return [];
  try {
    return fs.readFileSync(path.join(home, "runner", "limits.jsonl"), "utf8").split("\n").flatMap((l) => { try { const r = l.trim() ? JSON.parse(l) : null; return r?.provider ? [r] : []; } catch { return []; } });
  } catch { return []; }
}
const atMs = (v) => (typeof v === "number" ? v : Date.parse(v ?? ""));

/** model-drift card text, fixed by server/model-drift.mjs: "<kind>: <id> (<YYYY-MM-DD>)". */
export const DRIFT_TEXT_RE = /^(new|new-on-sub|gone|retiring):\s+(\S+)\s+\((\d{4}-\d{2}-\d{2})\)$/;
const tokenSet = (text) => new Set(text.toLowerCase().split(/[^a-z0-9._/-]+/).map((t) => t.replace(/[.]+$/, "")).filter(Boolean));

/** Open inbox cards in lane usage, source model-drift, >48h past their drift date, whose model id no MODEL_RESEARCH_*.md names as a whole token (or its last path segment). Unparsed cards are always listed. */
export function findOverdueDrift({ cards = [], researchDir, now = Date.now() } = {}) {
  let research = "";
  try {
    for (const f of fs.readdirSync(researchDir)) if (/^MODEL_RESEARCH_.*\.md$/.test(f)) research += `\n${fs.readFileSync(path.join(researchDir, f), "utf8")}`;
  } catch { /* no research dir: nothing is covered */ }
  const toks = tokenSet(research);
  const out = [];
  for (const c of cards) {
    if (c?.laneId !== "usage" || c.source !== "model-drift" || c.status === "archived" || c.status === "rejected") continue;
    const m = DRIFT_TEXT_RE.exec(String(c.text ?? "").trim());
    if (!m) { out.push({ id: c.id, modelId: null, driftAt: c.createdAt ?? null, unparsed: true, text: String(c.text ?? "").slice(0, 120) }); continue; }
    const id = m[2].toLowerCase(), at = Date.parse(`${m[3]}T00:00:00Z`);
    if (!Number.isFinite(at) || now - at <= DRIFT_SLA_MS) continue;
    if (toks.has(id) || toks.has(id.slice(id.lastIndexOf("/") + 1))) continue;
    out.push({ id: c.id, modelId: m[2], driftAt: m[3], text: String(c.text).slice(0, 120) });
  }
  return out;
}

/** The digest for the 4 complete ISO weeks before `now`'s week. Pure over its inputs (limits.jsonl is read from home). */
export function buildWeeklyDigest({ home, now = Date.now(), readLedger = readUsageLedger, readLimits = readLimitsDefault, cards = null, researchDir, rows = modelRows, ledger: ledgerIn = null } = {}) {
  const dir = home || vibesquadHome();
  const ledger = ledgerIn ?? readLedger(dir) ?? [];
  const limitRows = readLimitRows(dir);
  const cur = weekStartMs(now);
  const weeks = [];
  for (let k = 4; k >= 1; k--) {
    const from = cur - k * WEEK, to = from + WEEK;
    const inW = (ms) => Number.isFinite(ms) && ms >= from && ms < to;
    const units = ledger.filter((r) => r?.kind === "unit" && !r.excluded && inW(Date.parse(r.ts ?? "")));
    const days = ledger.filter((r) => r?.kind === "day" && inW(dayMs(r.day)));
    const n = units.length;
    const tokens = days.reduce((s, r) => s + num(r.totalTokens), 0);
    const cost = days.reduce((s, r) => s + num(r.costUsd), 0);
    const poolless = !days.length || days.some((r) => !r.byPool);
    const runs = poolless ? null : days.reduce((s, r) => s + Object.values(r.byPool).reduce((a, p) => a + num(p?.runs), 0), 0);
    const unitCost = units.reduce((s, r) => s + num(r.costUsd), 0);
    const implOpus = units.filter((r) => /opus/i.test(r.implementerModel ?? "")).reduce((s, r) => s + num(r.costUsd), 0);
    const implOpusShare = unitCost > 0 ? r2(implOpus / unitCost) : null;
    // usa-100 r1: true all-role Opus share only from day rows that all carry costByFamily (new rows; the ledger is never backfilled)
    const famful = days.length > 0 && days.every((r) => r.costByFamily);
    const famTotal = famful ? days.reduce((s, r) => s + Object.values(r.costByFamily).reduce((a, v) => a + num(v), 0), 0) : 0;
    const famOpus = famful ? days.reduce((s, r) => s + Object.entries(r.costByFamily).filter(([k]) => k.endsWith("/opus")).reduce((a, [, v]) => a + num(v), 0), 0) : 0;
    const opusShare = famful && famTotal > 0 ? r2(famOpus / famTotal) : null;
    const peakPool = {};
    for (const r of limitRows) {
      if (!/^weekly/.test(String(r.window ?? "")) || !inW(atMs(r.at))) continue;
      const u = Number(r.usedPct);
      if (Number.isFinite(u) && u > (peakPool[r.provider] ?? -1)) peakPool[r.provider] = u;
    }
    const sinceDay = new Date(from).toISOString().slice(0, 10);
    const untilDay = new Date(to - DAY).toISOString().slice(0, 10);
    const cov = assessLedgerCoverage(ledger, { since: sinceDay, until: untilDay });
    weeks.push({
      week: isoWeek(from), units: n, tokens, costUsd: r2(cost), runs,
      tokensPerUnit: n ? r2(tokens / n) : null,
      runsPerUnit: n && runs !== null ? r2(runs / n) : null,
      costPerUnit: n ? r2(cost / n) : null,
      opusShare, implOpusShare,
      peakPool,
      ...(cov.hasGap ? { coverage: { status: cov.status, hasUnitGap: cov.hasUnitGap, hasLocGap: cov.hasLocGap, gapDays: cov.gapDays.map((g) => ({ day: g.day, reasons: g.reasons })) } } : {}),
    });
  }
  const [prev, last] = [weeks[2], weeks[3]];
  const heldWeeks = [prev, last].filter((w) => w.coverage?.hasUnitGap).map((w) => w.week);
  const comparisonHeld = heldWeeks.length > 0;
  const delta = (f) => (!comparisonHeld && prev[f] && last[f] !== null ? r2((last[f] - prev[f]) / prev[f]) : null);
  const deltas = { tokensPerUnit: delta("tokensPerUnit"), runsPerUnit: delta("runsPerUnit"), costPerUnit: delta("costPerUnit") };
  const days0 = ledger.filter((r) => r?.kind === "day");
  const watch = rows().filter((r) => r.status === "watch");
  const unknown = rows().filter((r) => r.family === "unknown" || r.family === "");
  let inboxWarning = null;
  let overdue = [];
  try {
    const inboxCards = cards ?? readInboxCards(dir);
    overdue = findOverdueDrift({ cards: inboxCards, researchDir, now });
  } catch (e) {
    inboxWarning = `inbox.json could not be read (${e?.message ?? e})`;
    console.warn(`[vibesquad] usage-weekly: ${inboxWarning}`);
  }
  let limitsNow = [];
  try { limitsNow = readLimits(dir, { now }) ?? []; } catch { /* optional */ }

  const firstFam = days0.filter((r) => r.costByFamily).map((r) => r.day).sort()[0];
  const f = (v, suf = "") => (v === null || v === undefined ? "n/a" : `${v}${suf}`);
  const pct = (v) => (v === null ? "n/a" : `${v > 0 ? "+" : ""}${Math.round(v * 100)}%`);
  const label = isoWeek(now);
  // Keep live cumulative studio counters separate from closed ledger weeks.
  const studio = [];
  try {
    const { spend } = readSchedulerState({ homeDir: dir });
    if (spend) studio.push(`Studio total to date — ${spend.units} units, ${spend.tokens} tokens, $${r2(spend.usd)}, ${spend.minutes} minutes`, "");
  } catch { /* A damaged scheduler snapshot must not prevent weekly reporting. */ }
  const weekTag = (w) => (w.coverage?.hasUnitGap ? " (incomplete)" : w.coverage?.hasLocGap ? " (LOC incomplete)" : "");
  const gapSummary = weeks.flatMap((w) => (w.coverage?.gapDays ?? []).map((g) => `${g.day} (${g.reasons.join(", ")})`));
  const md = [
    `# Usage 4-week trend (${label}, generated ${new Date(now).toISOString()})`,
    ...studio,
    "",
    `Complete ISO weeks ${weeks[0].week} to ${weeks[3].week}. Zero-token digest (usa-100). \`excluded\` unit rows skipped; runs/unit is n/a for a week with a day row lacking byPool.`,
    "",
    "The table uses API-equivalent costs.",
    "",
    "| week | units | tokens/unit | runs/unit | $/unit | Opus share of $ (all roles) | Opus share of unit $ (implementer-only) | peak pool %/wk |",
    "|---|---|---|---|---|---|---|---|",
    ...weeks.map((w) => `| ${w.week}${weekTag(w)} | ${w.units} | ${f(w.tokensPerUnit)} | ${f(w.runsPerUnit)} | ${f(w.costPerUnit)} | ${w.opusShare === null ? `n/a (all-role split starts ${firstFam ?? "n/a"})` : `${Math.round(w.opusShare * 100)}%`} | ${f(w.implOpusShare === null ? null : Math.round(w.implOpusShare * 100), "%")} (implementer-only) | ${Object.entries(w.peakPool).map(([p, v]) => `${p} ${Math.round(v)}%`).join(", ") || "n/a"} |`),
    "",
    comparisonHeld
      ? `Last week vs prior: held (incomplete unit coverage in ${heldWeeks.join(", ")}).`
      : `Last week vs prior: tokens/unit ${pct(deltas.tokensPerUnit)}, runs/unit ${pct(deltas.runsPerUnit)}, $/unit ${pct(deltas.costPerUnit)}.`,
    ...(gapSummary.length ? ["", `Coverage gaps: ${gapSummary.join(", ")}.`] : []),
    ...(limitsNow.length ? ["", `Pools now: ${limitsNow.filter((l) => /^weekly/.test(l.window)).map((l) => `${l.provider} ${Math.round(l.usedPct)}%`).join(", ") || "n/a"}.`] : []),
    "",
    `## Registry: ${watch.length} open watch rows, ${unknown.length} unknown-family ids`,
    ...watch.slice(0, 40).map((r) => `- watch: ${r.provider}/${r.id}`),
    ...unknown.slice(0, 40).map((r) => `- unknown: ${r.provider}/${r.id}`),
    "",
    ...(inboxWarning
      ? [`## Drift research: unavailable (${inboxWarning})`]
      : [
          `## Drift research: ${overdue.length} overdue (>48h, no MODEL_RESEARCH_*.md names the id)`,
          ...(overdue.length ? overdue.map((o) => (o.unparsed ? `- overdue: ${o.id} (unparsed) "${o.text}"` : `- overdue: ${o.modelId} (card ${o.id}, drift ${o.driftAt})`)) : ["- none"]),
        ]),
    "",
  ].join("\n");
  return { label, weeks, deltas, ...(comparisonHeld ? { comparisonHeld: true } : {}), ...(inboxWarning ? { inboxWarning } : {}), overdue, watchCount: watch.length, unknownCount: unknown.length, md };
}

/** Append one kind:"week" row per ISO week not already in the ledger (first write wins). Returns rows appended. */
function appendWeekRows(home, weeks, existing) {
  if (isForbiddenRealHome(home)) return 0;
  const have = new Set(existing.filter((r) => r?.kind === "week").map((r) => r.week));
  const lines = weeks.filter((w) => !have.has(w.week)).map((w) => JSON.stringify({ kind: "week", ...w }) + "\n");
  if (!lines.length) return 0;
  fs.mkdirSync(path.join(home, "runner"), { recursive: true });
  fs.appendFileSync(path.join(home, "runner", "usage-ledger.jsonl"), lines.join(""));
  return lines.length;
}

/** One run: write the digest files, append week rows, log the metric. */
export async function runUsageWeekly({ home, now = Date.now(), runVs, readLedger = readUsageLedger, researchDir, ...deps } = {}) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return { skipped: true, appended: 0 };
  const ledger = readLedger(dir) ?? [];
  const d = buildWeeklyDigest({ home: dir, now, readLedger, researchDir, ledger, ...deps });
  const out = dirOf(dir);
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, `${d.label}.md`);
  fs.writeFileSync(file, d.md);
  fs.writeFileSync(latestPath(dir), d.md);
  const appended = appendWeekRows(dir, d.weeks, ledger);
  if (runVs) {
    const driftLabel = d.inboxWarning ? "inbox unreadable" : `${d.overdue.length} overdue drift`;
    await Promise.resolve(runVs(["log", "metric", `usage-weekly digest ${file} (${driftLabel})`, "--team", "vibesquad", "--lane", "usage"])).catch(() => null);
  }
  return { file, appended, digest: d };
}

/** Server job: runs on the weekly schedule and retries unavailable drift on later ticks. State: runner/usage-weekly/state.json. */
export function startUsageWeeklyWatcher({ home, tickMs = 600_000, now = Date.now, setIntervalFn = setInterval, clearIntervalFn = clearInterval, log = () => {}, researchDir, env = process.env, ...deps } = {}) {
  if (env.VS_USAGE_WEEKLY === "0") return { tick: async () => {}, stop() {} }; // opt-out
  const dir = home || vibesquadHome();
  const stateFile = path.join(dirOf(dir), "state.json");
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      let state;
      try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { /* first run */ }
      const last = Number(state?.lastRunAt) || 0;
      const t = now();
      const due = nextCronRun(WEEKLY_CRON, last || t - WEEK, "UTC");
      const scheduled = due !== null && due <= t;
      let cards = deps.cards;
      if (!scheduled) {
        if (!state?.driftPending) return;
        // Wait for readable cards before republishing the digest and its metric.
        try { cards ??= readInboxCards(dir); } catch { return; }
      }
      // A retry refreshes the original week's digest, even before the next Monday cron fires.
      const lastRunAt = scheduled ? t : last;
      const res = await runUsageWeekly({ home: dir, now: lastRunAt, researchDir: researchDir ?? path.resolve("docs/lanes/usage"), ...deps, cards });
      if (res?.skipped) return;
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({ lastRunAt, ...(res.digest.inboxWarning ? { driftPending: true } : {}) }));
    } catch (e) { log(`usage-weekly failed: ${e?.message ?? e}`); }
    finally { busy = false; }
  };
  const timer = setIntervalFn(() => void tick(), tickMs);
  timer.unref?.();
  void tick();
  return { tick, stop() { clearIntervalFn(timer); } };
}
