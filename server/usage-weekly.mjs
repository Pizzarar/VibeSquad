// usa-100: weekly 4-week usage digest. Zero-token (no LLM calls): reads usage-ledger.jsonl (units, days), limits.jsonl,
// the model registry and the @usa inbox, writes <home>/runner/usage-weekly/<YYYY-Www>.md + latest.md, appends one
// idempotent `kind:"week"` row per ISO week to the ledger, and logs one `vs log metric` line.
import fs from "node:fs";
import path from "node:path";
import { nextCronRun } from "./schedules.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";
import { vibesquadHome } from "./user-settings.mjs";
import { isoWeek } from "./quota-alert.mjs";
import { readLimits as readLimitsDefault } from "./limits-read.mjs";
import { readUsageLedger } from "./providers-catalog.mjs";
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
  try {
    return fs.readFileSync(path.join(home, "runner", "limits.jsonl"), "utf8").split("\n").flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } });
  } catch { return []; }
}

const idTokens = (s) => [...new Set(String(s ?? "").toLowerCase().match(/[a-z0-9][a-z0-9._/]*[-/][a-z0-9._/-]+/g) ?? [])];

/** Inbox cards in lane usage, source model-drift, >48h past their drift date, whose model id no MODEL_RESEARCH_*.md names. */
export function findOverdueDrift({ cards = [], researchDir, now = Date.now() } = {}) {
  let research = "";
  try {
    for (const f of fs.readdirSync(researchDir)) if (/^MODEL_RESEARCH_.*\.md$/.test(f)) research += `\n${fs.readFileSync(path.join(researchDir, f), "utf8").toLowerCase()}`;
  } catch { /* no research dir: nothing is covered */ }
  return cards.filter((c) => {
    if (c?.laneId !== "usage" || c.source !== "model-drift") return false;
    const at = Date.parse(c.driftDate ?? c.createdAt ?? "");
    if (!Number.isFinite(at) || now - at <= DRIFT_SLA_MS) return false;
    const ids = (c.modelId ? [String(c.modelId).toLowerCase()] : idTokens(c.text));
    return !ids.some((id) => research.includes(id));
  }).map((c) => ({ id: c.id, modelId: c.modelId ?? idTokens(c.text)[0] ?? null, driftAt: c.driftDate ?? c.createdAt, text: String(c.text ?? "").slice(0, 120) }));
}

/** The digest for the 4 complete ISO weeks before `now`'s week. Pure over its inputs (limits.jsonl is read from home). */
export function buildWeeklyDigest({ home, now = Date.now(), readLedger = readUsageLedger, readLimits = readLimitsDefault, cards = null, researchDir, rows = modelRows } = {}) {
  const dir = home || vibesquadHome();
  const ledger = readLedger(dir) ?? [];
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
    const opusCost = units.filter((r) => /opus/i.test(r.implementerModel ?? "")).reduce((s, r) => s + num(r.costUsd), 0);
    const peakPool = {};
    for (const r of readLimitRows(dir)) {
      if (!/^weekly/.test(String(r.window ?? "")) || !inW(Date.parse(r.at ?? ""))) continue;
      const u = Number(r.usedPct);
      if (Number.isFinite(u) && u > (peakPool[r.provider] ?? -1)) peakPool[r.provider] = u;
    }
    weeks.push({
      week: isoWeek(from), units: n, tokens, costUsd: r2(cost), runs,
      tokensPerUnit: n ? r2(tokens / n) : null,
      runsPerUnit: n && runs !== null ? r2(runs / n) : null,
      costPerUnit: n ? r2(cost / n) : null,
      opusShare: unitCost > 0 ? r2(opusCost / unitCost) : null,
      peakPool,
    });
  }
  const [prev, last] = [weeks[2], weeks[3]];
  const delta = (f) => (prev[f] && last[f] !== null ? r2((last[f] - prev[f]) / prev[f]) : null);
  const deltas = { tokensPerUnit: delta("tokensPerUnit"), runsPerUnit: delta("runsPerUnit"), costPerUnit: delta("costPerUnit") };
  const watch = rows().filter((r) => r.status === "watch");
  const unknown = rows().filter((r) => r.family === "unknown" || r.family === "");
  const overdue = findOverdueDrift({ cards: cards ?? readInboxCards(dir), researchDir, now });
  let limitsNow = [];
  try { limitsNow = readLimits(dir, { now }) ?? []; } catch { /* optional */ }

  const f = (v, suf = "") => (v === null || v === undefined ? "n/a" : `${v}${suf}`);
  const pct = (v) => (v === null ? "n/a" : `${v > 0 ? "+" : ""}${Math.round(v * 100)}%`);
  const label = isoWeek(now);
  const md = [
    `# Usage 4-week trend (${label}, generated ${new Date(now).toISOString()})`,
    "",
    `Complete ISO weeks ${weeks[0].week} to ${weeks[3].week}. Zero-token digest (usa-100). \`excluded\` unit rows skipped; runs/unit is n/a for a week with a day row lacking byPool.`,
    "",
    "| week | units | tokens/unit | runs/unit | $/unit | Opus share of $ | peak pool %/wk |",
    "|---|---|---|---|---|---|---|",
    ...weeks.map((w) => `| ${w.week} | ${w.units} | ${f(w.tokensPerUnit)} | ${f(w.runsPerUnit)} | ${f(w.costPerUnit)} | ${f(w.opusShare === null ? null : Math.round(w.opusShare * 100), "%")} | ${Object.entries(w.peakPool).map(([p, v]) => `${p} ${Math.round(v)}%`).join(", ") || "n/a"} |`),
    "",
    `Last week vs prior: tokens/unit ${pct(deltas.tokensPerUnit)}, runs/unit ${pct(deltas.runsPerUnit)}, $/unit ${pct(deltas.costPerUnit)}.`,
    ...(limitsNow.length ? ["", `Pools now: ${limitsNow.filter((l) => /^weekly/.test(l.window)).map((l) => `${l.provider} ${Math.round(l.usedPct)}%`).join(", ") || "n/a"}.`] : []),
    "",
    `## Registry: ${watch.length} open watch rows, ${unknown.length} unknown-family ids`,
    ...watch.slice(0, 40).map((r) => `- watch: ${r.provider}/${r.id}`),
    ...unknown.slice(0, 40).map((r) => `- unknown: ${r.provider}/${r.id}`),
    "",
    `## Drift research: ${overdue.length} overdue (>48h, no MODEL_RESEARCH_*.md names the id)`,
    ...(overdue.length ? overdue.map((o) => `- overdue: ${o.modelId ?? o.id} (card ${o.id}, drift ${o.driftAt})`) : ["- none"]),
    "",
  ].join("\n");
  return { label, weeks, deltas, overdue, watchCount: watch.length, unknownCount: unknown.length, md };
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
  const d = buildWeeklyDigest({ home: dir, now, readLedger, researchDir, ...deps });
  const out = dirOf(dir);
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, `${d.label}.md`);
  fs.writeFileSync(file, d.md);
  fs.writeFileSync(latestPath(dir), d.md);
  const appended = appendWeekRows(dir, d.weeks, readLedger(dir) ?? []);
  if (runVs) await Promise.resolve(runVs(["log", "metric", `usage-weekly digest ${file} (${d.overdue.length} overdue drift)`, "--team", "vibesquad", "--lane", "usage"])).catch(() => null);
  return { file, appended, digest: d };
}

/** Server job: wakes every tickMs; runs once when nextCronRun(WEEKLY_CRON) after the last run has passed. State: runner/usage-weekly/state.json. */
export function startUsageWeeklyWatcher({ home, tickMs = 600_000, now = Date.now, setIntervalFn = setInterval, clearIntervalFn = clearInterval, log = () => {}, researchDir, ...deps } = {}) {
  const dir = home || vibesquadHome();
  const stateFile = path.join(dirOf(dir), "state.json");
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      let last = 0;
      try { last = Number(JSON.parse(fs.readFileSync(stateFile, "utf8")).lastRunAt) || 0; } catch { /* first run */ }
      const t = now();
      const due = nextCronRun(WEEKLY_CRON, last || t - WEEK, "UTC");
      if (due === null || due > t) return;
      await runUsageWeekly({ home: dir, now: t, researchDir: researchDir ?? path.resolve("docs/lanes/usage"), ...deps });
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({ lastRunAt: t }));
    } catch (e) { log(`usage-weekly failed: ${e?.message ?? e}`); }
    finally { busy = false; }
  };
  const timer = setIntervalFn(() => void tick(), tickMs);
  timer.unref?.();
  void tick();
  return { tick, stop() { clearIntervalFn(timer); } };
}
