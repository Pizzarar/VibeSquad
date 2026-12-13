import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clearUsageCache, getUsage } from "../server/providers-catalog.mjs";
import { overviewMeter, providerBoxes, providerUsageText } from "../src/usageHelpers.ts";

const now = Date.parse("2026-12-13T14:00:00Z");
const hour = 3600_000;
const iso = (ms) => new Date(ms).toISOString();
const scratch = join(homedir(), ".cache", "vs-test-tmp", "usa-103");

function fixture(t) {
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, "home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "runner"), { recursive: true });
  return {
    write(name, text) { writeFileSync(join(home, "runner", name), text); },
    providers() {
      clearUsageCache();
      return getUsage({ home, now: () => now, git: () => "", usageReview: { suppressSchedule: true } }).providers;
    },
  };
}

test("Codex plan metadata and quota windows reach the dashboard from runner files", (t) => {
  const f = fixture(t);
  f.write("codex-usage.json", JSON.stringify({ plan_type: "prolite", checkedAt: iso(now) }));
  const sample = (window, usedPct, age, resetsAt) => JSON.stringify({
    provider: "codex", window, usedPct, at: iso(now - age), resetsAt: resetsAt && iso(resetsAt),
  });
  const weekly = sample("weekly", 28, 24 * hour, now + 5 * 24 * hour);
  f.write("limits.jsonl", weekly);
  const codexBox = (providers) => providerBoxes(providers, now).find((box) => box.id === "codex");
  const first = f.providers();
  const codex = first.find((row) => row.id === "codex");
  assert.equal(codex.planType, "prolite");
  assert.ok(first.filter((row) => row.id !== "codex").every((row) => row.planType === undefined));
  assert.deepEqual(codexBox(first).bars.map((bar) => bar.window), ["weekly"]);

  f.write("limits.jsonl", [weekly, sample("5h", 75, 6 * hour, null)].join("\n"));
  const bars = Object.fromEntries(codexBox(f.providers()).bars.map((bar) => [bar.window, bar]));
  assert.deepEqual(overviewMeter(bars.weekly), { mode: "fill", pct: 28, text: "28% used", tone: "teal" });
  assert.equal(bars.weekly.stale, false);
  assert.deepEqual(overviewMeter(bars["5h"]), { mode: "drain", pct: 25, text: "25% left", tone: "gray" });
  assert.equal(bars["5h"].stale, true);
});

test("missing, malformed and invalid Codex plan metadata leave the chip absent", (t) => {
  const f = fixture(t);
  const plan = () => f.providers().find((row) => row.id === "codex").planType;
  assert.equal(plan(), undefined);
  f.write("codex-usage.json", "invalid JSON");
  assert.equal(plan(), undefined);
  f.write("codex-usage.json", JSON.stringify({ plan_type: { label: "prolite" } }));
  assert.equal(plan(), undefined);
});

test("provider spend formats priced and unpriced volume, including a known zero", () => {
  assert.equal(providerUsageText(0, 22_460_000), "$0 · 22.5M tok");
  assert.equal(providerUsageText(1.5, 12), "$1.50 · 12 tok");
  assert.equal(providerUsageText(6, 31_452, true), "~$6.00 · 31.5k tok");
  assert.equal(providerUsageText(0, 0), "$0 · 0 tok");
  assert.equal(providerUsageText(0, undefined), "$0");
});
