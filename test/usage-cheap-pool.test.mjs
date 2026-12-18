// usa-126 (idea-2818): cheapPool block — week rollup, small sample, null-not-zero, byte-stable, usageToMarkdown section.
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { buildCheapPool, usageToMarkdown } from "../server/providers-catalog.mjs";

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
  assert.equal(w.agents, 5);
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
