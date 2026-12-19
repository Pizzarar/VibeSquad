const w = (o) => ({ runs: 42, tokens: 18400000, claudeEquivUsd: 61.2, gptEquivUsd: 34.5, firstTryPassRate: 0.83, n: 12, smallSample: false, pricing: "runner-filled", ...o });
export const CHEAP_POOL_FIXTURE = {
  scope: { activity: "scoped", passRate: "all-squads" }, pools: ["opencode-go"], baseline: "API-equivalent", note: "API-equivalent values.",
  weeks: [w({ week: "2026-W47", runs: null, tokens: null, claudeEquivUsd: null, gptEquivUsd: null, firstTryPassRate: null, n: 0, pricing: null }), w({ week: "2026-W48", pricing: "ledger-only", firstTryPassRate: 0.6, n: 3, smallSample: true }), w({ week: "2026-W49", coverage: { daysMissingPoolSplit: 2 } }), w({ week: "2026-W50", partial: true })],
  poolLimits: [{ pool: "opencode-go", window: "weekly", usedPct: 41.6 }, { pool: "opencode-go", window: "monthly", usedPct: 18 }],
};
