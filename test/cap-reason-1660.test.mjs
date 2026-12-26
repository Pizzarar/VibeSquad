// idea-1660 (+1713): a quota cap names the window that actually binds (5h 100%, not the weekly 76% reset), refusals say
// why, and `vs cap list` shows live quota-window caps read-only next to manual caps (--json keeps `capped`, adds `quota`).
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { bindingQuotaWindows, isProviderOverQuota, quotaWindowCaps } from "../server/provider-failover.mjs";
import { familyCapDetail, familyResetIso, formatReviewWaits } from "../server/review-writer.mjs";

const FIVE = "2026-12-06T18:32:00.000Z";
const WEEK = "2026-12-12T22:32:05.000Z";
const agy = () => [{ id: "antigravity-cli", windows: [{ window: "5h", usedPct: 100, resetsAt: FIVE }, { window: "weekly", usedPct: 76, resetsAt: WEEK }] }];

test("familyResetIso reports the binding 5h reset, not the weekly one", () => {
  assert.equal(familyResetIso("antigravity-cli", { usageList: agy() }), FIVE);
});

test("both windows binding: the latest binding reset wins", () => {
  const u = [{ id: "claude", windows: [{ window: "5h", usedPct: 99, resetsAt: FIVE }, { window: "weekly", usedPct: 97, resetsAt: WEEK }] }];
  assert.equal(familyResetIso("claude", { usageList: u }), WEEK);
  assert.equal(bindingQuotaWindows(u[0]).window, "weekly");
});

test("review-waits text names window + percent + the healthy window", () => {
  const usageList = agy();
  const text = formatReviewWaits({
    writer: ["claude"],
    waitingOn: ["antigravity-cli"],
    resets: { "antigravity-cli": familyResetIso("antigravity-cli", { usageList }) },
    details: { "antigravity-cli": familyCapDetail("antigravity-cli", { usageList }) },
  });
  assert.match(text, /antigravity-cli capped until 2026-12-06T18:32:00\.000Z \(5h window 100%; weekly 76%\)/);
  assert.ok(!text.includes(WEEK));
});

test("detail names the same cap whose reset is shown (quota window + manual cap both present)", () => {
  const LATE = "2026-12-20T00:00:00.000Z";
  const EARLY = "2026-12-06T10:00:00.000Z";
  const late = { "antigravity-cli": { reason: "credit out", resetsAt: LATE } };
  const o = { usageList: agy(), capMap: late };
  assert.equal(familyResetIso("antigravity-cli", o), LATE);
  assert.equal(familyCapDetail("antigravity-cli", o), "manual cap: credit out");
  const early = { usageList: agy(), capMap: { "antigravity-cli": { reason: "credit out", resetsAt: EARLY } } };
  assert.equal(familyResetIso("antigravity-cli", early), FIVE);
  assert.match(familyCapDetail("antigravity-cli", early), /^5h window 100%/);
});

test("familyCapDetail: manual cap vs cli cap", () => {
  assert.equal(familyCapDetail("opencode", { capMap: { opencode: { reason: "cli cap" } } }), "manual cap (vs cap)");
  assert.equal(familyCapDetail("opencode", { capMap: { opencode: { reason: "credit out" } } }), "manual cap: credit out");
  assert.equal(familyCapDetail("claude", {}), "");
});

test("isProviderOverQuota reason carries the binding window; manual cap reason says manual", () => {
  const q = isProviderOverQuota("antigravity-cli", agy(), undefined, { now: Date.parse("2026-12-06T15:00:00.000Z") });
  assert.equal(q.overQuota, true);
  assert.equal(q.reason, "antigravity-cli usage 100% >= 95%");
  assert.equal(q.capDetail, "quota window: 5h window 100% until 2026-12-06T18:32:00.000Z (weekly 76%)");
  const m = isProviderOverQuota("opencode", [], undefined, { cappedProviders: { opencode: true } });
  assert.equal(m.reason, "opencode is marked capped");
  assert.match(m.capDetail, /^manual cap, not a quota window/);
});

test("quotaWindowCaps: only families with a binding window, read-only", () => {
  const rows = quotaWindowCaps([...agy(), { id: "claude", windows: [{ window: "5h", usedPct: 40, resetsAt: FIVE }] }], Date.parse("2026-12-06T15:00:00.000Z"));
  assert.equal(rows.length, 1);
  assert.deepEqual({ f: rows[0].family, k: rows[0].kind, ro: rows[0].readOnly, w: rows[0].window, p: rows[0].usedPct, r: rows[0].resetsAt }, { f: "antigravity-cli", k: "quota", ro: true, w: "5h", p: 100, r: FIVE });
  assert.deepEqual(rows[0].others, [{ window: "weekly", usedPct: 76 }]);
});

test("vs cap list: quota section + manual caps; --json keeps capped and adds quota", () => {
  const parent = path.join(os.homedir(), ".cache", "sb-1660");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(path.join(parent, "t-"));
  const home = path.join(dir, ".vibesquad");
  mkdirSync(path.join(home, "runner"), { recursive: true });
  const at = new Date().toISOString();
  const reset = new Date(Date.now() + 3 * 3600_000).toISOString();
  const weekReset = new Date(Date.now() + 5 * 86400_000).toISOString();
  writeFileSync(path.join(home, "runner", "limits.jsonl"), [
    { at, checkedAt: at, provider: "antigravity-cli", window: "5h", usedPct: 100, resetsAt: reset },
    { at, checkedAt: at, provider: "antigravity-cli", window: "weekly", usedPct: 76, resetsAt: weekReset },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(path.join(home, "capped-providers.json"), JSON.stringify({ capped: { opencode: { reason: "cli cap", updatedAt: at } } }));
  const run = (...a) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, "..", "cli", "vs.mjs"), "cap", "list", ...a], { encoding: "utf8", env: { ...process.env, VIBESQUAD_HOME: home, PASEO_HOME: path.join(dir, ".paseo") } });
  try {
    const t = run();
    assert.equal(t.status, 0, t.stderr);
    assert.match(t.stdout, /^opencode: cli cap /m);
    assert.match(t.stdout, new RegExp(`^antigravity-cli: quota cap, 5h window 100% until ${reset.replace(/\./g, "\\.")} \\(weekly 76%\\) \\[quota, read-only`, "m"));
    const j = JSON.parse(run("--json").stdout);
    assert.ok(j.capped.opencode);
    assert.equal(j.quota[0].family, "antigravity-cli");
    assert.equal(j.quota[0].readOnly, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
