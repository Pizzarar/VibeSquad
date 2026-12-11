// B6 (docs/PLAN_MODEL_AGNOSTIC_1211.md, lane model-agnostic-ops): Qwen + Llama rows on opencode (hosted mid, local Ollama
// cheap), agy GPT -> codex (agy-gpt-codex-family), custom-provider family rows (custom-provider-family-rows).
// Done-check: rows appear in `vs profiles --roles`; family resolution; a fake run on each row resolves the right family.
// No live provider calls: the opencode runs below go through a fake ACP child.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  LLAMA_LOCAL_MODEL,
  LLAMA_MID_MODEL,
  OPENCODE_LLAMA_POOL,
  OPENCODE_QWEN_POOL,
  QWEN_LOCAL_MODEL,
  QWEN_MID_MODEL,
} from "../server/model-ids.mjs";
import {
  ROLE_PROVIDER_CHAINS,
  ROUTE_POOLS,
  canonicalFamily,
  clearCustomProviders,
  crossLineProviderOf,
  customProviders,
  familyLines,
  isKnownProvider,
  localRouteOf,
  localRouteOpencodeConfig,
  modelLineOf,
  registerCustomProvider,
  routesOfFamily,
  servedFamilies,
} from "../server/provider-registry.mjs";
import { resetDisabledCache } from "../server/provider-failover.mjs";
import { crossLineVerdict, reviewFamilyOf, writerFamiliesFromAgents, writerFamiliesOfRun } from "../server/review-writer.mjs";
import { roleSpawnProfile, runnerProviderOf } from "../server/spawn-route.mjs";
import { DEFAULT_TIER_LADDER } from "../server/stakes-ladder.mjs";
import { estimateCostUsd, priceFor } from "../runner/adapters/pricing.mjs";
import { createAcpAdapter, localRouteEnv } from "../runner/adapters/acp.mjs";
import { Runner } from "../runner/runner.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const CLI = join(REPO_ROOT, "cli", "vs.mjs");
const dirs = [];
test.after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (p = "vs-b6-") => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
const tick = () => new Promise((r) => setTimeout(r, 15));

// [model, family, line, pool]
const ROWS = [
  [QWEN_MID_MODEL, "qwen", "plus", OPENCODE_QWEN_POOL],
  [QWEN_LOCAL_MODEL, "qwen", "local", OPENCODE_QWEN_POOL],
  [LLAMA_MID_MODEL, "llama", "maverick", OPENCODE_LLAMA_POOL],
  [LLAMA_LOCAL_MODEL, "llama", "local", OPENCODE_LLAMA_POOL],
];

test("B6 family resolution: each row by bare id, opencode/<id>, provider + model, and its pool", () => {
  for (const [model, fam, line, pool] of ROWS) {
    assert.equal(reviewFamilyOf("", model), fam, `bare ${model}`);
    assert.equal(reviewFamilyOf("", `opencode/${model}`), fam, `opencode/${model}`);
    assert.equal(reviewFamilyOf(`opencode/${model}`), fam, `inline opencode/${model}`);
    assert.equal(reviewFamilyOf("opencode", model), fam, `opencode + ${model}`);
    assert.equal(reviewFamilyOf(pool, model), fam, `${pool} + ${model}`);
    assert.equal(reviewFamilyOf(pool), fam, pool);
    // A model of another known lineage named on the pool is not a Qwen / Llama run: unknown, fails closed by lineage.
    assert.equal(reviewFamilyOf(pool, "gpt-6"), "", `${pool} + gpt-6`);
    assert.deepEqual(writerFamiliesOfRun({ provider: pool, model: "claude-sonnet-5-5" }), { families: ["claude"], unresolved: true }, pool);
    assert.deepEqual(writerFamiliesOfRun({ provider: "opencode", model }), { families: [fam], unresolved: false }, model);
    assert.equal(modelLineOf(fam, model), line, `${model} line`);
  }
  // A vendor path in front (openrouter) still names the family; any ollama/ id is the local line whatever its tag.
  assert.equal(reviewFamilyOf("opencode", "openrouter/qwen/qwen3-coder-plus"), "qwen");
  assert.equal(modelLineOf("qwen", "ollama/qwen2.5-coder:7b"), "local");
  // An opencode id of no known lineage still reads as DeepSeek (pre-B6 behavior); DeepSeek rows are unchanged.
  assert.equal(reviewFamilyOf("opencode", "some-new-model"), "deepseek");
  assert.equal(reviewFamilyOf("opencode", "deepseek/deepseek-v4-pro"), "deepseek");
  assert.equal(reviewFamilyOf("opencode"), "deepseek");
  assert.deepEqual(servedFamilies("opencode").sort(), ["deepseek", "llama", "qwen"]);
});

test("B6 pools: own routes (never opencode), runner opencode, no role chain walks them, ladder slots mid/cheap", () => {
  assert.deepEqual(routesOfFamily("qwen"), [OPENCODE_QWEN_POOL]);
  assert.deepEqual(routesOfFamily("llama"), [OPENCODE_LLAMA_POOL]);
  assert.deepEqual(routesOfFamily("deepseek"), ["opencode"], "a Qwen writer never takes DeepSeek off the Review chain");
  for (const pool of [OPENCODE_QWEN_POOL, OPENCODE_LLAMA_POOL]) {
    assert.equal(ROUTE_POOLS[pool].runner, "opencode");
    assert.equal(runnerProviderOf(pool), "opencode", pool);
    for (const [role, chain] of Object.entries(ROLE_PROVIDER_CHAINS)) assert.ok(!chain.includes(pool), `${role} chain walks ${pool}`);
    // No automatic same-family fallback: a pool is not a provider id.
    assert.equal(crossLineProviderOf(ROUTE_POOLS[pool].family), "");
  }
  assert.equal(runnerProviderOf("agy-claude"), "antigravity-cli", "agy-claude unchanged");
  assert.equal(reviewFamilyOf("agy-claude", "gemini-4-neon"), "claude", "agy-claude pool is not lineage-strict (pre-B6 answer kept)");
  assert.equal(runnerProviderOf("claude"), "claude");
  assert.deepEqual(DEFAULT_TIER_LADDER[OPENCODE_QWEN_POOL], { mid: { model: QWEN_MID_MODEL }, cheap: { model: QWEN_LOCAL_MODEL } });
  assert.deepEqual(DEFAULT_TIER_LADDER[OPENCODE_LLAMA_POOL], { mid: { model: LLAMA_MID_MODEL }, cheap: { model: LLAMA_LOCAL_MODEL } });
});

test("B6 lines: tierA refuses the local line (tierA-no-local), allows plus/maverick; normal allows both", () => {
  for (const fam of ["qwen", "llama"]) {
    const { lines, reviewLines, weakest } = familyLines(fam);
    assert.equal(weakest, "local", fam);
    assert.deepEqual(lines, reviewLines, fam);
  }
  for (const [model, fam, line] of ROWS) {
    // The writer used the other line, so this reviewer's line is free; every other chain family is capped.
    const other = familyLines(fam).reviewLines.find((l) => l !== line);
    const base = { family: fam, reviewerModel: model, writers: [fam], caps: ["claude", "agy-claude", "antigravity-cli", "opencode"], writerModels: [other], records: [[other]], writerModelsKnown: true };
    for (const stakes of ["tierA-invariant", "tierA-security"]) {
      const v = crossLineVerdict({ ...base, stakes });
      if (line === "local") assert.deepEqual([v.ok, v.reason], [false, "tierA-no-local"], `${model} ${stakes}`);
      else assert.deepEqual([v.ok, v.reason, v.mode, v.reviewer], [true, "", "cross", line], `${model} ${stakes}`);
    }
    for (const stakes of ["", "mechanical", "normal"]) {
      const v = crossLineVerdict({ ...base, stakes });
      assert.deepEqual([v.ok, v.mode, v.reviewer], [true, "cross", line], `${model} ${stakes || "-"}`);
    }
    // Same line as the writer: never a cross grant. Writer models not all known: at most a self-review (idea-2217, as Claude).
    assert.equal(crossLineVerdict({ ...base, writerModels: [line], records: [[line]], stakes: "" }).ok, false, `${model} same line`);
    assert.notEqual(crossLineVerdict({ ...base, writerModelsKnown: false, stakes: "" }).mode, "cross", `${model} unknown writer models`);
  }
});

test("B6 agy GPT -> codex: resolved (no unresolved block); opencode GPT stays unresolved codex by lineage", () => {
  assert.ok(servedFamilies("antigravity-cli").includes("codex"));
  assert.equal(reviewFamilyOf("antigravity-cli", "gpt-6"), "codex");
  assert.deepEqual(writerFamiliesOfRun({ provider: "antigravity-cli", model: "gpt-6" }), { families: ["codex"], unresolved: false });
  assert.deepEqual(writerFamiliesOfRun({ provider: "opencode", model: "gpt-6" }), { families: ["codex"], unresolved: true });
  assert.equal(reviewFamilyOf("antigravity-cli", "gemini-4-neon"), "gemini", "agy Gemini rows unchanged");
  assert.equal(reviewFamilyOf("antigravity-cli", "claude-opus-5-5-high"), "claude", "agy-claude unchanged");
});

test("B6 pricing: hosted rows priced (list estimates), local ollama rows price 0, unknown stays null", () => {
  for (const m of [QWEN_MID_MODEL, LLAMA_MID_MODEL, `opencode/${QWEN_MID_MODEL}`]) {
    const c = estimateCostUsd(m, { inputTokens: 1_000_000, outputTokens: 1_000_000 });
    assert.equal(typeof c, "number", m);
    assert.ok(c > 0, m);
  }
  for (const m of [QWEN_LOCAL_MODEL, LLAMA_LOCAL_MODEL, "ollama/anything:1b"]) {
    assert.deepEqual(priceFor(m), { input: 0, output: 0, cachedRead: 0 }, m);
    assert.equal(estimateCostUsd(m, { inputTokens: 5000, outputTokens: 5000 }), 0, m);
  }
  assert.equal(priceFor("qwen3-coder"), null, "the local tag is not the hosted price");
});

test("B6 localRouteOpencodeConfig + localRouteEnv: base URL default and env override, owner config wins", () => {
  assert.equal(localRouteOf(QWEN_MID_MODEL), null);
  assert.equal(localRouteOf(QWEN_LOCAL_MODEL).id, "ollama");
  assert.equal(localRouteOpencodeConfig(QWEN_MID_MODEL), null);
  const def = localRouteOpencodeConfig(QWEN_LOCAL_MODEL, {});
  assert.deepEqual(def, {
    provider: { ollama: { npm: "@ai-sdk/openai-compatible", name: "Ollama (local)", options: { baseURL: "http://127.0.0.1:11434/v1" }, models: { "qwen3-coder:30b": { name: "qwen3-coder:30b" } } } },
  });
  const ov = localRouteOpencodeConfig(LLAMA_LOCAL_MODEL, { VS_OLLAMA_BASE_URL: "http://gpu-box:11434/v1" });
  assert.equal(ov.provider.ollama.options.baseURL, "http://gpu-box:11434/v1");
  assert.deepEqual(Object.keys(ov.provider.ollama.models), ["llama3.3:70b"]);
  // Runner env: only opencode + a local model gets the key; an owner's OPENCODE_CONFIG_CONTENT is never replaced.
  const env = { PATH: "/bin" };
  assert.deepEqual(JSON.parse(localRouteEnv(true, QWEN_LOCAL_MODEL, env).OPENCODE_CONFIG_CONTENT), def);
  assert.equal(env.OPENCODE_CONFIG_CONTENT, undefined, "caller env not mutated");
  assert.equal(localRouteEnv(true, QWEN_MID_MODEL, env), env);
  assert.equal(localRouteEnv(false, QWEN_LOCAL_MODEL, env), env);
  const own = { OPENCODE_CONFIG_CONTENT: "{\"mine\":1}" };
  assert.equal(localRouteEnv(true, QWEN_LOCAL_MODEL, own), own);
});

// A fake opencode ACP child: answers initialize / session/new (advertising the row's model) / one prompt with usage.
function fakeSpawn(model) {
  const impl = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    const push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
    child.stdin.on("data", (d) => {
      for (const l of String(d).split("\n").filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === "initialize") push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
        if (m.method === "session/new") push({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S", models: { currentModelId: model, availableModels: [{ modelId: model, name: model }] } } });
        if (m.method === "session/prompt") {
          push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "S", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
          push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 200 } } });
        }
      }
    });
    impl.calls.push({ file, args, opts });
    return (impl.last = child);
  };
  impl.calls = [];
  return impl;
}

test("B6 fake run on each row: opencode ACP turn -> agent record -> writerFamiliesFromAgents resolves the row's family", async () => {
  for (const [model, fam] of ROWS) {
    const spawnImpl = fakeSpawn(model);
    const adapter = createAcpAdapter({ spawnImpl, provider: "opencode", mcp: false, resolved: { file: "/bin/fake-opencode", args: [] } });
    const runner = new Runner({ dir: join(tmp(), "agents"), adapters: { opencode: { start: (o) => adapter.start(o) } } });
    const unit = `b6-${fam}-unit`;
    const id = runner.create({ provider: "opencode", model, cwd: ".", prompt: "hi", meta: { title: "Implement", labels: { role: "worker", profile: "Implement", unit } } });
    for (let i = 0; i < 6; i++) await tick();
    const tl = runner.timeline(id);
    const done = tl.find((e) => e.type === "turn_done");
    assert.ok(done, `${model}: ${JSON.stringify(tl.map((e) => e.type))}`);
    assert.equal(typeof done.costUsd, "number", `${model} priced`);
    if (localRouteOf(model)) {
      assert.equal(done.costUsd, 0, `${model} local = no spend`);
      const cfg = JSON.parse(spawnImpl.calls[0].opts.env.OPENCODE_CONFIG_CONTENT);
      assert.ok(cfg.provider.ollama.models[model.slice("ollama/".length)], model);
    } else {
      assert.ok(done.costUsd > 0, model);
      assert.equal(spawnImpl.calls[0].opts.env?.OPENCODE_CONFIG_CONTENT, undefined, model);
    }
    const st = runner.status(id);
    const agent = { id, provider: st.provider, model: st.model, cwd: st.cwd, title: "Implement", labels: { role: "worker", profile: "Implement", unit } };
    assert.equal(agent.provider, "opencode");
    assert.equal(agent.model, model);
    assert.deepEqual(writerFamiliesFromAgents(unit, [agent]), [fam], model);
    spawnImpl.last.emit("exit", 0, null);
    await tick();
    runner.shutdown();
  }
});

test("custom-provider-family-rows: registered provider resolves its own family; Review routes cross-family, no wait", (t) => {
  t.after(() => clearCustomProviders());
  assert.equal(isKnownProvider("echo-acp"), false);
  assert.equal(registerCustomProvider({ id: "opencode" }), null, "a built-in id is never a custom row");
  assert.equal(registerCustomProvider({ id: "agy-claude" }), null, "a pool id is never a custom row");
  const c = registerCustomProvider({ id: "echo-acp", label: "Echo" });
  assert.deepEqual([c.id, c.family, c.label], ["echo-acp", "echo-acp", "Echo"]);
  assert.equal(isKnownProvider("echo-acp"), true);
  assert.equal(canonicalFamily("echo-acp"), "echo-acp");
  assert.deepEqual(routesOfFamily("echo-acp"), ["echo-acp"]);
  assert.deepEqual(familyLines("echo-acp").lines, [], "a custom-only family has no lines");
  assert.equal(reviewFamilyOf("echo-acp", "echo-1"), "echo-acp");
  assert.equal(reviewFamilyOf("echo-acp/echo-1"), "echo-acp");
  assert.equal(reviewFamilyOf("echo-acp", "gpt-5.4"), "codex", "a known lineage still wins");
  const run = { provider: "echo-acp", model: "echo-1", cwd: "/home/u/.vibesquad/worktrees/VibeSquad/echo-unit", title: "Implement", labels: { role: "worker", profile: "Implement" } };
  assert.deepEqual(writerFamiliesOfRun(run), { families: ["echo-acp"], unresolved: false });
  assert.deepEqual(writerFamiliesFromAgents("echo-unit", [run]), ["echo-acp"]);
  const r = roleSpawnProfile("Review", { writerFamilies: ["echo-acp"] });
  assert.equal(r.reviewWaits, undefined);
  assert.notEqual(reviewFamilyOf(r.route.provider, r.profile.model), "echo-acp");
  assert.equal(r.route.crossLine, undefined);
  // Every Review-chain family capped: a line-less custom family waits (no same-family review), never self-grants.
  const all = roleSpawnProfile("Review", { writerFamilies: ["echo-acp"], caps: ["claude", "agy-claude", "antigravity-cli", "opencode"] });
  assert.ok(all.reviewWaits || reviewFamilyOf(all.route.provider, all.profile.model) !== "echo-acp");
  // A declared family is honoured (a known family alias reads as that family).
  registerCustomProvider({ id: "my-gem", family: "google" });
  assert.equal(reviewFamilyOf("my-gem", "x"), "gemini");
  registerCustomProvider({ id: "my-qwen-cli", family: "qwen" });
  assert.deepEqual(writerFamiliesOfRun({ provider: "my-qwen-cli", model: "q" }), { families: ["qwen"], unresolved: false });
  // Unregistered = unchanged fail-closed (every family, unresolved).
  assert.equal(writerFamiliesOfRun({ provider: "mystery-cli", model: "m" }).unresolved, true);
});

test("custom-provider-family-rows: loaded from profiles.json providers.custom (VIBESQUAD_PROFILES_PATH)", (t) => {
  const dir = tmp();
  const p = join(dir, "profiles.json");
  const prev = process.env.VIBESQUAD_PROFILES_PATH;
  process.env.VIBESQUAD_PROFILES_PATH = p;
  t.after(() => {
    if (prev === undefined) delete process.env.VIBESQUAD_PROFILES_PATH;
    else process.env.VIBESQUAD_PROFILES_PATH = prev;
    resetDisabledCache();
  });
  writeFileSync(p, JSON.stringify({ version: 1, profiles: [], providers: { custom: [{ id: "fake-acp", label: "Fake" }, { id: "wrapped-llama", family: "llama" }, { id: "opencode" }, "junk"] } }), "utf8");
  resetDisabledCache();
  assert.deepEqual([...customProviders().keys()].sort(), ["fake-acp", "wrapped-llama"]);
  assert.equal(reviewFamilyOf("fake-acp", "f-1"), "fake-acp");
  assert.equal(reviewFamilyOf("wrapped-llama", "w"), "llama");
  assert.deepEqual(writerFamiliesFromAgents("fake-unit", [{ provider: "fake-acp", model: "f-1", cwd: "/home/u/.vibesquad/worktrees/VibeSquad/fake-unit", title: "Implement", labels: { role: "worker", profile: "Implement" } }]), ["fake-acp"]);
  const r = roleSpawnProfile("Review", { writerFamilies: ["fake-acp"] });
  assert.equal(r.reviewWaits, undefined);
  // Removing the entry from the file drops the row (cache keyed on the file signature).
  writeFileSync(p, JSON.stringify({ version: 1, profiles: [], providers: { custom: [] } }) + "\n", "utf8");
  resetDisabledCache();
  assert.equal(isKnownProvider("fake-acp"), false);
  assert.equal(reviewFamilyOf("fake-acp", "f-1"), "");
});

test("B6 `vs profiles --roles` lists the Qwen / Llama ladder rows", () => {
  const dir = tmp("vs-b6-cli-");
  const profilesPath = join(dir, "profiles.json");
  writeFileSync(profilesPath, JSON.stringify({ version: 1, profiles: [] }), "utf8");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PASEO_(AGENT_|CLI)|VS_|VIBESQUAD_)/.test(k)));
  const r = spawnSync(process.execPath, [CLI, "profiles", "--roles"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...env, VIBESQUAD_HOME: dir, PASEO_HOME: join(dir, "paseo"), VIBESQUAD_PROFILES_PATH: profilesPath, VIBESQUAD_PORT: "1" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^opencode-qwen: - \\| ${QWEN_MID_MODEL} \\| ${QWEN_LOCAL_MODEL.replace(/[.]/g, "\\.")}$`, "m"));
  assert.match(r.stdout, new RegExp(`^opencode-llama: - \\| ${LLAMA_MID_MODEL.replace(/[.]/g, "\\.")} \\| ${LLAMA_LOCAL_MODEL.replace(/[.]/g, "\\.")}$`, "m"));
});
