// usa-126 (idea-2818): cheapPool block — week rollup, small sample, null-not-zero, byte-stable, usageToMarkdown section.
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildCheapPool, usageToMarkdown, getUsage, clearUsageCache } from "../server/providers-catalog.mjs";

const NOW = Date.parse("2026-12-18T12:00:00Z"); // ISO week 2026-W51 (Mon 12-14)
const day = (d, pool, extra = {}) => ({
  kind: "day", day: d, totalTokens: 1000, inputTokens: 900, outputTokens: 100, freshInputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 0,
  byPool: { [pool]: { turns: 5, costUsd: 0, totalTokens: 1000, runs: 3 } }, ...extra,
});
const unit = (ts, ok, provider = "opencode", model = "deepseek/deepseek-v4.1-flash") => ({ kind: "unit", sha: `s${ts}${ok}`, ts, implementerProvider: provider, implementerModel: model, firstTryPass: ok });

test("week rollup: runs sum, agents peak, tokens, equivalents priced at day mix", () => {
  const ledger = [day("2026-12-15", "opencode-go"), day("2026-12-16", "opencode-go", { byPool: { "opencode-go": { turns: 1, costUsd: 0, totalTokens: 2000, runs: 5 } }, totalTokens: 2000 }), day("2026-12-16", "claude")];
  const cp = buildCheapPool({ ledger, now: NOW });
  assert.equal(cp.weeks.length, 4);
  const w = cp.weeks[3];
  assert.equal(w.week, "2026-W51");
  assert.equal(w.partial, true);
  assert.equal(w.runs, 8);
  assert.equal(w.peakDailyAgents, 5);
  assert.equal(w.tokens, 3000);
  assert.deepEqual(w.pools, { "opencode-go": { runs: 8, tokens: 3000 } });
  // day 1 mix: (100*3 + 800*.3 + 100*15)/1e6 per 1000 tokens = 0.00204 -> 1000 tok = 0.00204 ; GPT higher-or-equal check
  assert.ok(w.claudeEquivUsd !== null && w.claudeEquivUsd >= 0);
  assert.equal(cp.weeks[0].runs, null); // earlier week: no rows -> null, not 0
  assert.equal(cp.weeks[0].claudeEquivUsd, null);
});

test("actual $ is null when pool tokens are unpriced; subscription share used when entered", () => {
  const ledger = [day("2026-12-15", "opencode-go")];
  assert.equal(buildCheapPool({ ledger, now: NOW }).weeks[3].actualUsd, null);
  assert.equal(buildCheapPool({ ledger, now: NOW }).weeks[3].savedUsd, null);
  const subs = new Map([["opencode-go", { pool: "opencode-go", usdPerMonth: 52, since: "2026-12-01" }]]);
  const w = buildCheapPool({ ledger, subscriptions: subs, now: NOW }).weeks[3];
  assert.equal(w.actualUsd, 12);
  assert.ok(w.savedUsd === Math.round((w.claudeEquivUsd - 12) * 100) / 100);
});

test("equivalents are null (not 0) when the day has no token split", () => {
  const ledger = [day("2026-12-15", "opencode-go", { freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })];
  const w = buildCheapPool({ ledger, now: NOW }).weeks[3];
  assert.equal(w.claudeEquivUsd, null);
  assert.equal(w.gptEquivUsd, null);
  assert.equal(w.tokens, 1000);
});

test("first-try PASS joins units by implementer pool; n<5 is a small sample; unknown outcomes excluded", () => {
  const ledger = [
    day("2026-12-15", "opencode-go"),
    unit("2026-12-15T01:00:00Z", true), unit("2026-12-15T02:00:00Z", false), unit("2026-12-16T02:00:00Z", true),
    { ...unit("2026-12-16T03:00:00Z", null) }, // unknown: excluded from n
    unit("2026-12-16T04:00:00Z", true, "claude", "claude-sonnet-5-5"), // not a cheap pool
    { ...unit("2026-12-16T05:00:00Z", true), excluded: true },
  ];
  const w = buildCheapPool({ ledger, now: NOW }).weeks[3];
  assert.equal(w.n, 3);
  assert.equal(w.reviewedUnits, 3);
  assert.equal(w.firstTryPassRate, 0.667);
  assert.equal(w.smallSample, true);
  const many = Array.from({ length: 5 }, (_, i) => unit(`2026-12-15T0${i}:00:00Z`, true));
  const w2 = buildCheapPool({ ledger: many, now: NOW }).weeks[3];
  assert.equal(w2.smallSample, false);
  assert.equal(w2.firstTryPassRate, 1);
  assert.equal(buildCheapPool({ ledger: [], now: NOW }).weeks[3].firstTryPassRate, null);
});

test("poolLimits keeps weekly/monthly cheap-pool readings; byte-stable across calls", () => {
  const limits = [{ provider: "opencode", pool: "opencode-go", window: "weekly", usedPct: 95 }, { provider: "opencode", pool: "opencode-go", window: "monthly", usedPct: 47 }, { provider: "claude", window: "weekly", usedPct: 10 }, { provider: "opencode", pool: "opencode-go", window: "5h", usedPct: 1 }];
  const ledger = [day("2026-12-15", "opencode-go"), unit("2026-12-15T01:00:00Z", true)];
  const a = buildCheapPool({ ledger, limits, now: NOW }), b = buildCheapPool({ ledger: [...ledger].reverse(), limits: [...limits].reverse(), now: NOW });
  assert.deepEqual(a.poolLimits.map((l) => `${l.pool} ${l.window} ${l.usedPct}`), ["opencode-go monthly 47", "opencode-go weekly 95"]);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test("usageToMarkdown renders the section with - for nulls and small-sample tag", () => {
  const cp = buildCheapPool({ ledger: [day("2026-12-15", "opencode-go"), unit("2026-12-15T01:00:00Z", true)], now: NOW });
  const md = usageToMarkdown({ cheapPool: cp });
  assert.match(md, /## Cheap-pool savings/);
  assert.match(md, /2026-W51 \(partial\) \| 3 \| 3 \| 1000 \| - \|/);
  assert.match(md, /1 \(small sample\)/);
});

const poolDay = (d, byPool, extra = {}) => ({ kind: "day", day: d, totalTokens: 0, inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, byPool, ...extra });
const split = (o) => ({ turns: 1, costUsd: 0, runs: 1, ...o });
const wk = (cp) => cp.weeks[2]; // 2026-W50 (Dec 7..13), complete week
const PREV = "2026-12-08";

test("M1: a past week with days lacking byPool is partial with a coverage count and Markdown flag", () => {
  const ledger = [day(PREV, "opencode-go"), { kind: "day", day: "2026-12-09", totalTokens: 10, inputTokens: 10, outputTokens: 0 }];
  const w = wk(buildCheapPool({ ledger, now: NOW }));
  assert.equal(w.partial, true);
  assert.deepEqual(w.coverage, { ledgerDays: 2, daysMissingPoolSplit: 1, daysRunnerFilled: 0 });
  assert.match(usageToMarkdown({ cheapPool: buildCheapPool({ ledger, now: NOW }) }), /2026-W50 \(partial\) \(1 day\(s\) lack pool split\)/);
  assert.equal(wk(buildCheapPool({ ledger: [day(PREV, "opencode-go")], now: NOW })).partial, false);
});

test("M2: peakDailyAgents sums pools per day (3 Go + 2 DeepSeek same day = 5), no distinct-weekly claim", () => {
  const ledger = [poolDay(PREV, { "opencode-go": split({ runs: 3 }), opencode: split({ runs: 2 }) })];
  const cp = buildCheapPool({ ledger, now: NOW });
  assert.equal(wk(cp).peakDailyAgents, 5);
  assert.equal("agents" in wk(cp), false);
  assert.match(usageToMarkdown({ cheapPool: cp }), /peak daily agents \(not distinct weekly\)/);
});

test("M3: Go equivalent prices only Go's own token split, not another provider's tokens", () => {
  const ledger = [poolDay(PREV, {
    "opencode-go": split({ totalTokens: 1e6, inputTokens: 1e6, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 1e6, cacheWriteTokens: 0 }),
    claude: split({ totalTokens: 1e6, inputTokens: 0, outputTokens: 1e6, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
  }, { totalTokens: 2e6, inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6 })];
  assert.equal(wk(buildCheapPool({ ledger, now: NOW })).claudeEquivUsd, 0.3);
});

test("M3b: a pool row without its own split in a mixed day is unknown (null), not borrowed", () => {
  const ledger = [poolDay(PREV, { "opencode-go": split({ totalTokens: 1000 }), claude: split({ totalTokens: 1000 }) }, { totalTokens: 2000, inputTokens: 1000, outputTokens: 1000, freshInputTokens: 1000 })];
  assert.equal(wk(buildCheapPool({ ledger, now: NOW })).claudeEquivUsd, null);
});

test("M4: GPT baseline uses the repo's mid-tier list price (gpt-6.2-sol), sourced from the table", () => {
  const cp = buildCheapPool({ ledger: [], now: NOW });
  assert.equal(cp.rates.gpt.model, "gpt-6.2-sol");
  assert.equal(cp.rates.gpt.freshIn, 2);
  assert.equal(cp.rates.gpt.cacheRead, 0.1);
  assert.equal(cp.rates.gpt.out, 10);
});

test("M5: plan starting after the week does not apply; unpriced direct turns keep actual null; plan never stacks Go API-equivalent", () => {
  const dec18 = "2026-12-18"; // current week W51 starts 12-14
  const ledger = [poolDay(dec18, { "opencode-go": split({ costUsd: 5, totalTokens: 100 }), opencode: split({ totalTokens: 50, unpricedTurns: 1 }) })];
  const late = new Map([["opencode-go", { pool: "opencode-go", usdPerMonth: 52, since: "2026-12-20" }]]);
  assert.equal(buildCheapPool({ ledger, subscriptions: late, now: NOW }).weeks[3].actualUsd, null);
  const on = new Map([["opencode-go", { pool: "opencode-go", usdPerMonth: 52, since: "2026-12-01" }]]);
  assert.equal(buildCheapPool({ ledger, subscriptions: on, now: NOW }).weeks[3].actualUsd, null); // unpriced direct turn still unknown
  const goOnly = [poolDay(dec18, { "opencode-go": split({ costUsd: 5, totalTokens: 100 }) })];
  assert.equal(buildCheapPool({ ledger: goOnly, subscriptions: on, now: NOW }).weeks[3].actualUsd, 12); // plan only, no +5
  assert.equal(buildCheapPool({ ledger: goOnly, subscriptions: late, now: NOW }).weeks[3].actualUsd, 5);
});

test("L1: actualUsd is independent of row order (integer micro-dollar sums)", () => {
  const rows = [0.001, 0.003, 0.051].map((c, i) => poolDay(`2026-12-${String(8 + i).padStart(2, "0")}`, { opencode: split({ costUsd: c, totalTokens: 10 }) }));
  const a = buildCheapPool({ ledger: rows, now: NOW }), b = buildCheapPool({ ledger: [...rows].reverse(), now: NOW });
  assert.equal(wk(a).actualUsd, wk(b).actualUsd);
  assert.equal(wk(a).actualUsd, 0.06);
});

test("L2: Markdown table header is preceded by a blank line", () => {
  const md = usageToMarkdown({ cheapPool: buildCheapPool({ ledger: [day("2026-12-15", "opencode-go")], now: NOW }) });
  assert.match(md, /\n\n\| week \|/);
});

// ---- usa-126 round 2 regressions
test("r2 M1: plan starting mid-week covers later days of that week (per-day eligibility)", () => {
  const ledger = [poolDay("2026-12-17", { "opencode-go": split({ costUsd: 5, totalTokens: 100 }) })];
  const subs = new Map([["opencode-go", { pool: "opencode-go", usdPerMonth: 52, since: "2026-12-16" }]]);
  assert.equal(buildCheapPool({ ledger, subscriptions: subs, now: NOW }).weeks[3].actualUsd, 12); // paid, not the $5 API-equivalent
  const before = [poolDay("2026-12-15", { "opencode-go": split({ costUsd: 5, totalTokens: 100 }) })];
  assert.equal(buildCheapPool({ ledger: before, subscriptions: subs, now: NOW }).weeks[3].actualUsd, 5); // day before the plan: metered
});

test("r2 M2: known output with zero input is priced; unsplit input stays null", () => {
  const ledger = [poolDay("2026-12-08", { "opencode-go": split({ totalTokens: 1e6, inputTokens: 0, outputTokens: 1e6, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }) }, { totalTokens: 1e6, outputTokens: 1e6 })];
  const w = wk(buildCheapPool({ ledger, now: NOW }));
  assert.equal(w.claudeEquivUsd, 15);
  assert.equal(w.gptEquivUsd, 10);
  const unsplit = [poolDay("2026-12-08", { "opencode-go": split({ totalTokens: 1e6, inputTokens: 1e6, outputTokens: 0 }) }, { totalTokens: 1e6, inputTokens: 1e6 })];
  assert.equal(wk(buildCheapPool({ ledger: unsplit, now: NOW })).claudeEquivUsd, null);
});

test("r2 M3: since/until and Squad scope apply to cheapPool; out-of-squad units drop; scope disclosed", () => {
  const u = (ts, squad, ok) => ({ ...unit(ts, ok), squad });
  const ledger = [day("2026-12-08", "opencode-go"), day("2026-12-10", "opencode-go"), u("2026-12-08T01:00:00Z", "A", true), u("2026-12-10T01:00:00Z", "B", false)];
  const dated = buildCheapPool({ ledger, now: NOW, since: "2026-12-09", until: "2026-12-12" });
  assert.equal(wk(dated).tokens, 1000);
  assert.equal(wk(dated).reviewedUnits, 1);
  assert.equal(dated.scope.since, "2026-12-09");
  const sq = buildCheapPool({ ledger, now: NOW, squad: "A" });
  assert.equal(wk(sq).reviewedUnits, 1);
  assert.equal(wk(sq).firstTryPassRate, 1);
  assert.equal(sq.scope.activity, "all-squads");
  assert.match(usageToMarkdown({ cheapPool: sq }), /cover all Squads; first-try PASS covers squad A only/);
  assert.equal(buildCheapPool({ ledger, now: NOW }).scope.activity, "scoped");
});

test("r2 L1: baseline $ is order-independent (three fresh-input rows, 638 + 1 + 4361)", () => {
  const rows = [638, 1, 4361].map((t, i) => poolDay(`2026-12-${String(8 + i).padStart(2, "0")}`, { "opencode-go": split({ totalTokens: t, inputTokens: t, outputTokens: 0, freshInputTokens: t, cacheReadTokens: 0, cacheWriteTokens: 0 }) }));
  const a = wk(buildCheapPool({ ledger: rows, now: NOW })), b = wk(buildCheapPool({ ledger: [...rows].reverse(), now: NOW }));
  assert.equal(a.claudeEquivUsd, b.claudeEquivUsd);
  assert.equal(a.claudeEquivUsd, 0.02);
});

// usa-126 r3 M1: runner day rows fill missing per-pool splits when totals reconcile.
const mixedLedger = () => [poolDay(PREV, { "opencode-go": split({ totalTokens: 1e6 }), claude: split({ totalTokens: 1e6 }) }, { totalTokens: 2e6, inputTokens: 1e6, outputTokens: 1e6, freshInputTokens: 1e6 })];
const runnerDay = (goTotal) => poolDay(PREV, {
  "opencode-go": split({ totalTokens: goTotal, inputTokens: 1e6, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 1e6, cacheWriteTokens: 0 }),
});

test("r3 M1: ledger-only mixed day is null; runner split with reconciling totals prices it (runner-filled), no double count", () => {
  const none = wk(buildCheapPool({ ledger: mixedLedger(), now: NOW }));
  assert.equal(none.claudeEquivUsd, null);
  assert.equal(none.pricing, "ledger-only");
  const w = wk(buildCheapPool({ ledger: mixedLedger(), runnerDays: [runnerDay(1e6)], now: NOW }));
  assert.equal(w.pricing, "runner-filled");
  assert.equal(w.coverage.daysRunnerFilled, 1);
  assert.equal(w.claudeEquivUsd, 0.3); // 1M cache-read at $0.30
  assert.equal(w.tokens, 1e6); // ledger count kept, runner tokens not added
  assert.equal(w.runs, 1);
  const rev = wk(buildCheapPool({ ledger: mixedLedger().reverse(), runnerDays: [runnerDay(1e6)].reverse(), now: NOW }));
  assert.equal(JSON.stringify(rev), JSON.stringify(w));
});

test("r3 M1: non-reconciling totals stay null; pruned (absent) runner stays null", () => {
  const bad = wk(buildCheapPool({ ledger: mixedLedger(), runnerDays: [runnerDay(999999)], now: NOW }));
  assert.equal(bad.claudeEquivUsd, null);
  assert.equal(bad.gptEquivUsd, null);
  assert.equal(bad.pricing, "ledger-only");
  const pruned = wk(buildCheapPool({ ledger: mixedLedger(), runnerDays: [], now: NOW }));
  assert.equal(pruned.claudeEquivUsd, null);
  assert.equal(pruned.pricing, "ledger-only");
});

test("r4 L1: daysRunnerFilled counts distinct days, not day x pool fills", () => {
  const D2 = "2026-12-09";
  const led = [PREV, D2].map((d) => poolDay(d, { "opencode-go": split({ totalTokens: 1e6 }), opencode: split({ totalTokens: 1e6 }) }, { totalTokens: 2e6, inputTokens: 2e6, outputTokens: 0, freshInputTokens: 2e6 }));
  const run = [PREV, D2].map((d) => poolDay(d, { "opencode-go": split({ totalTokens: 1e6, inputTokens: 1e6, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 1e6, cacheWriteTokens: 0 }), opencode: split({ totalTokens: 1e6, inputTokens: 1e6, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 1e6, cacheWriteTokens: 0 }) }));
  const w = wk(buildCheapPool({ ledger: led, runnerDays: run, now: NOW }));
  assert.equal(w.pricing, "runner-filled");
  assert.equal(w.coverage.ledgerDays, 2);
  assert.equal(w.coverage.daysRunnerFilled, 2);
});

test("r4 L2: Markdown carries the pricing source marker", () => {
  const md = usageToMarkdown({ cheapPool: buildCheapPool({ ledger: mixedLedger(), runnerDays: [runnerDay(1e6)], now: NOW }) });
  assert.match(md, /- pricing: .*runner-filled/);
  const md2 = usageToMarkdown({ cheapPool: buildCheapPool({ ledger: mixedLedger(), now: NOW }) });
  assert.match(md2, /- pricing: .*ledger-only/);
});

test("r4 M1: Squad filter keeps all-Squad ledger pricing (runner rows reconciled unfiltered)", () => {
  clearUsageCache();
  const scratch = join(homedir(), ".cache", "vs-test-tmp", "usa-126");
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, "home-"));
  mkdirSync(join(home, "runner", "agents"), { recursive: true });
  const mk = (id, team) => writeFileSync(join(home, "runner", "agents", `${id}.jsonl`), [
    { type: "created", ts: "2026-12-16T10:00:00Z", provider: "opencode", model: "opencode-go/deepseek-v4-pro", meta: { role: "worker", lane: "usage", team, profile: "Implement" } },
    { type: "usage", ts: "2026-12-16T10:01:00Z", inputTokens: 500000, outputTokens: 0, cacheReadTokens: 500000 },
    { type: "turn_done", ts: "2026-12-16T10:02:00Z", costUsd: 0 },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  mk("a-1", "alpha"); mk("b-1", "beta");
  // ledger day row (all Squads, 1M tokens) with no per-pool split: only the runner rows can price it
  writeFileSync(join(home, "runner", "usage-ledger.jsonl"), JSON.stringify(poolDay("2026-12-16", { "opencode-go": { turns: 2, costUsd: 0, totalTokens: 1e6, runs: 2 } }, { totalTokens: 1e6, inputTokens: 1e6, outputTokens: 0 })) + "\n");
  const opts = { home, now: () => NOW, git: () => "", usageReview: { suppressSchedule: true } };
  const price = (u) => u.cheapPool.weeks[3];
  const all = price(getUsage(opts));
  clearUsageCache();
  const sq = price(getUsage({ ...opts, squad: "alpha" }));
  assert.equal(all.claudeEquivUsd, 0.3);
  assert.equal(sq.claudeEquivUsd, 0.3);
  assert.equal(sq.tokens, 1e6);
  assert.equal(sq.pricing, "runner-filled");
});
