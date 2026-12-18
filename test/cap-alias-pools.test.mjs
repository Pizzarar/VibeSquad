// cap-alias-pools (@mod, pool-caps review L1 rn-d268255b036c): a family cap key (qwen / llama) and its lineage-strict pool
// key (opencode-qwen / opencode-llama) are the same cap both ways, from the registry tables (CAP_KIN_TABLE), never a hand
// list. DeepSeek / opencode caps stay independent of them, Claude decisions are unchanged, unreadable caps read as uncapped.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadPoolCapRegistry } from "./helpers/pool-cap-registry.mjs";

const { CAP_KIN_TABLE, MODEL_FAMILIES, OPENCODE_GO_POOL, PROVIDERS, ROUTE_POOLS } = await loadPoolCapRegistry();
const { DEEPSEEK_TOP_MODEL, LLAMA_MID_MODEL, QWEN_MID_MODEL } = await import("../server/model-ids.mjs");
const { capKin, isProviderDisabled, isProviderOverQuota, setProviderCapped } = await import("../server/provider-failover.mjs");
const { claudeCrossBlocker, crossLineBlocker, familyCapDetail, familyResetIso } = await import("../server/review-writer.mjs");
const { resolveRoute } = await import("../server/role-route.mjs");
const { cappedFamilies } = await import("../server/spawn-route.mjs");

const PAIRS = [
  { family: "qwen", pool: "opencode-qwen", mid: QWEN_MID_MODEL, other: "opencode-llama" },
  { family: "llama", pool: "opencode-llama", mid: LLAMA_MID_MODEL, other: "opencode-qwen" },
];
const ALL = ["claude", "antigravity-cli", "agy-claude", "opencode", "deepseek", "qwen", "opencode-qwen", "llama", "opencode-llama"];
const exhausted = (id) => ({ id, status: "exhausted", usedPct: 100 });
const over = (caps) => ALL.filter((f) => isProviderOverQuota(f, [], undefined, { cappedProviders: caps }).overQuota).sort();
const scratch = () => mkdtempSync(join(tmpdir(), "cap-alias-"));

test("CAP_KIN_TABLE uses provider aliases and dedicated pools before lineage-strict family pools", () => {
  const want = {};
  for (const [id, p] of Object.entries(PROVIDERS)) for (const a of p.capAliases ?? []) { want[id] = [...(want[id] ?? [id]), a]; want[a] = [a, id]; }
  for (const [id, p] of Object.entries(PROVIDERS)) if (p.capPool) {
    assert.equal(ROUTE_POOLS[p.capPool].runner, id);
    want[id] = [...(want[id] ?? [id]), p.capPool];
    want[p.capPool] = [p.capPool, id];
  }
  const providerKin = new Set([...Object.keys(PROVIDERS), ...Object.keys(want)]);
  for (const [fam, f] of Object.entries(MODEL_FAMILIES)) {
    if (providerKin.has(fam)) continue;
    for (const r of f.routes ?? []) {
      if (!ROUTE_POOLS[r]?.lineageStrict || ROUTE_POOLS[r].family !== fam || providerKin.has(r)) continue;
      want[fam] = [...(want[fam] ?? [fam]), r];
      want[r] = [r, fam];
    }
  }
  assert.deepEqual({ ...CAP_KIN_TABLE }, want);
  for (const { family, pool } of PAIRS) {
    assert.deepEqual(capKin(family), [family, pool]);
    assert.deepEqual(capKin(pool), [pool, family]);
  }
  assert.deepEqual(capKin("opencode"), ["opencode", "deepseek"], "DeepSeek kin unchanged");
  assert.deepEqual(capKin("deepseek"), ["deepseek", "opencode"]);
  for (const f of ["claude", "antigravity-cli", "agy-claude", "codex"]) assert.deepEqual(capKin(f), [f], `${f} has no new kin`);
});

test("a family cap and its pool cap are the same cap, both ways (in-memory, usage rows, disk, vs cap add)", () => {
  for (const { family, pool, other } of PAIRS) {
    for (const key of [family, pool]) {
      assert.deepEqual(over([key]), [family, pool].sort(), `in-memory cap ${key}`);
      assert.deepEqual(over({ [key]: { reason: "cli cap" } }), [family, pool].sort(), `cap map ${key}`);
      const fams = cappedFamilies([exhausted(key)]);
      assert.ok(fams.includes(pool), `usage row ${key} caps the pool cappedFamilies reads`);
      assert.ok(!fams.includes("opencode") && !fams.includes(other), `usage row ${key}: ${fams}`);
      // The CLI path: `vs cap add <key>` stores the key as typed (normalizeKey: false); spawns read it with useDiskCaps.
      const capPath = join(scratch(), "capped-providers.json");
      setProviderCapped(key, true, { reason: "cli cap", normalizeKey: false, cappedProvidersPath: capPath });
      const disk = (f) => isProviderOverQuota(f, [], undefined, { useDiskCaps: true, cappedProvidersPath: capPath }).overQuota;
      assert.equal(disk(pool), true, `disk ${key} caps ${pool}`);
      assert.equal(disk(family), true, `disk ${key} caps ${family}`);
      assert.equal(disk("opencode"), false, `disk ${key} leaves DeepSeek`);
      assert.equal(disk("deepseek"), false);
      assert.equal(disk(other), false);
    }
  }
});

test("a family cap stops its pinned runs in resolveRoute; a DeepSeek pin and the other pool run", () => {
  for (const { family, pool, mid, other } of PAIRS) {
    const caps = cappedFamilies([exhausted(family)]);
    const pin = resolveRoute({ role: "implement", explicit: { provider: "opencode", model: mid }, caps });
    assert.equal(pin.capped, true, `${family} cap: pinned ${mid} is capped (${pin.provider})`);
    const ds = resolveRoute({ role: "implement", explicit: { provider: "opencode", model: DEEPSEEK_TOP_MODEL }, caps });
    assert.equal(ds.capped, false, `${family} cap: DeepSeek pin runs`);
    const otherMid = PAIRS.find((p) => p.pool === other).mid;
    assert.equal(resolveRoute({ role: "implement", explicit: { provider: "opencode", model: otherMid }, caps }).capped, false);
    // And the reverse: a DeepSeek / opencode cap never stops a Qwen / Llama pin.
    for (const k of ["deepseek", "opencode"]) {
      const c = cappedFamilies([exhausted(k)]);
      assert.ok(!c.includes(pool) && !c.includes(family), `${k} cap: ${c}`);
      assert.equal(resolveRoute({ role: "implement", explicit: { provider: "opencode", model: mid }, caps: c }).capped, false);
    }
  }
});

test("DeepSeek / opencode caps stay independent of qwen / llama caps", () => {
  assert.deepEqual(over(["deepseek"]), ["deepseek", "opencode"]);
  assert.deepEqual(over(["opencode"]), ["deepseek", "opencode"]);
  assert.deepEqual(over(["qwen", "llama"]), ["llama", "opencode-llama", "opencode-qwen", "qwen"]);
  assert.deepEqual(over([]), []);
});

test("Claude decisions unchanged: qwen / llama caps (either key) never stand in for the Codex review cap", () => {
  const writers = ["claude"];
  for (const extra of [["qwen", "llama"], ["opencode-qwen", "opencode-llama"], ["qwen", "opencode-llama"]]) {
    assert.equal(claudeCrossBlocker({ writers, caps: ["antigravity-cli", OPENCODE_GO_POOL, ...extra] }), "uncapped:codex", String(extra));
    assert.equal(claudeCrossBlocker({ writers, caps: ["antigravity-cli", "codex", OPENCODE_GO_POOL, ...extra] }), "");
    assert.equal(claudeCrossBlocker({ writers, caps: cappedFamilies(["antigravity-cli", OPENCODE_GO_POOL, ...extra].map(exhausted)) }), "uncapped:codex");
  }
  // A Qwen writer's cross-line preconditions read the review chain families only, as before.
  assert.equal(crossLineBlocker({ family: "qwen", writers: ["qwen"], caps: ["qwen", "antigravity-cli", "claude", OPENCODE_GO_POOL] }), "uncapped:codex");
});

test("unreadable or expired caps still read as uncapped for the family and its pool", () => {
  const dir = scratch();
  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{not json");
  const old = join(dir, "old.json");
  writeFileSync(old, JSON.stringify({ capped: { qwen: { reason: "cli cap", resetsAt: Date.now() - 60_000 }, "opencode-llama": { reason: "x", resetsAt: Date.now() - 60_000 } } }));
  for (const path of [bad, old, join(dir, "missing.json")]) {
    for (const f of ["qwen", "opencode-qwen", "llama", "opencode-llama", "opencode"]) {
      assert.equal(isProviderOverQuota(f, [], undefined, { useDiskCaps: true, cappedProvidersPath: path }).overQuota, false, `${path} ${f}`);
    }
  }
});

test("providers.disabled reads the same kin: disabling a pool disables its family key, never DeepSeek", () => {
  for (const { family, pool, other } of PAIRS) {
    for (const key of [family, pool]) {
      const opts = { disabledProviders: [key] };
      assert.equal(isProviderDisabled(family, opts), true, `${key} -> ${family}`);
      assert.equal(isProviderDisabled(pool, opts), true, `${key} -> ${pool}`);
      assert.equal(isProviderDisabled("opencode", opts), false);
      assert.equal(isProviderDisabled(other, opts), false);
    }
  }
});

test("refusal text names a family-key cap on its pool (familyResetIso / familyCapDetail); Claude/agy rows unchanged", () => {
  const reset = new Date(Date.now() + 3600_000).toISOString();
  for (const { family, pool } of PAIRS) {
    const capMap = { [family]: { reason: "cli cap", resetsAt: reset } };
    assert.equal(familyResetIso(pool, { capMap }), reset);
    assert.equal(familyCapDetail(pool, { capMap }), "manual cap (vs cap)");
    assert.equal(familyResetIso("opencode", { capMap }), "", "a qwen/llama cap is not DeepSeek's");
    assert.equal(familyCapDetail("opencode", { capMap }), "");
    const usageList = [{ id: family, status: "exhausted", resetsAt: reset }];
    assert.equal(familyResetIso(pool, { usageList }), reset);
  }
  const capMap = { claude: { reason: "cli cap", resetsAt: reset }, deepseek: { reason: "cli cap", resetsAt: reset } };
  assert.equal(familyResetIso("claude", { capMap }), reset);
  assert.equal(familyResetIso("antigravity-cli", { capMap }), "");
  assert.equal(familyResetIso("opencode", { capMap }), reset);
});

test("vs cap list shows which keys a cap also stops (text + --json sameCap)", () => {
  const home = scratch();
  mkdirSync(join(home, ".paseo"), { recursive: true });
  const env = { ...process.env, VIBESQUAD_HOME: home, PASEO_HOME: join(home, ".paseo") };
  const vs = (...a) => spawnSync(process.execPath, [resolve(import.meta.dirname, "..", "cli", "vs.mjs"), ...a], { encoding: "utf8", env });
  for (const k of ["qwen", "opencode-llama", "deepseek", "claude"]) assert.equal(vs("cap", "add", k).stdout, `capped ${k}\n`);
  const t = vs("cap", "list");
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /^qwen: cli cap \(.+\) \[same cap as opencode-qwen\]$/m);
  assert.match(t.stdout, /^opencode-llama: cli cap \(.+\) \[same cap as llama\]$/m);
  assert.match(t.stdout, /^deepseek: cli cap \(.+\) \[same cap as opencode\]$/m);
  assert.match(t.stdout, /^claude: cli cap \([^)]+\)$/m, "no kin note for a key without kin");
  const j = JSON.parse(vs("cap", "list", "--json").stdout);
  assert.deepEqual(j.sameCap, { qwen: ["opencode-qwen"], "opencode-llama": ["llama"], deepseek: ["opencode"] });
  assert.ok(j.capped.qwen && j.capped.claude);
});
