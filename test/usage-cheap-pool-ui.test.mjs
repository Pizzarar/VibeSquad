import test from "node:test";
import assert from "node:assert/strict";
import { cheapPoolRows, cheapPoolLimitsText, cheapPoolSummary } from "../src/usageHelpers.ts";

const w = (o) => ({ week: "2026-W50", runs: 10, tokens: 2500000, claudeEquivUsd: 12.5, gptEquivUsd: 8, firstTryPassRate: 0.8, n: 6, smallSample: false, pricing: "ledger-only", ...o });

test("null renders as em dash, never 0", () => {
  const [r] = cheapPoolRows({ weeks: [w({ runs: null, tokens: null, claudeEquivUsd: null, gptEquivUsd: null, firstTryPassRate: null, n: 0, pricing: null })] });
  for (const k of ["runs", "tokens", "claudeEquiv", "gptEquiv", "passRate", "pricing"]) assert.equal(r[k], "—", k);
  assert.equal(r.smallSample, false);
});
test("zero is shown as zero, small sample only when n<5 with a rate", () => {
  assert.equal(cheapPoolRows({ weeks: [w({ runs: 0 })] })[0].runs, "0");
  assert.equal(cheapPoolRows({ weeks: [w({ n: 3, smallSample: true })] })[0].smallSample, true);
  assert.equal(cheapPoolRows({ weeks: [w({ n: 5 })] })[0].smallSample, false);
});
test("partial flag, newest first, gaps", () => {
  const rows = cheapPoolRows({ weeks: [w({ week: "2026-W49" }), w({ week: "2026-W50", partial: true, coverage: { daysMissingPoolSplit: 2 } })] });
  assert.deepEqual(rows.map((r) => r.week), ["2026-W50", "2026-W49"]);
  assert.equal(rows[0].partial, true); assert.equal(rows[0].gaps, 2);
});
test("limits + summary + empty", () => {
  assert.equal(cheapPoolLimitsText({ poolLimits: [{ pool: "opencode-go", window: "weekly", usedPct: 41.6 }] }), "opencode-go weekly 42%");
  assert.equal(cheapPoolLimitsText(null), "");
  assert.equal(cheapPoolSummary(null), "no data");
  assert.match(cheapPoolSummary({ weeks: [w({})] }), /2026-W50: 10 runs/);
});
