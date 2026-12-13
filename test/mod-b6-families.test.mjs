// B6 (docs/PLAN_MODEL_AGNOSTIC_1211.md, lane model-agnostic-ops): Qwen + Llama rows on opencode (hosted mid, local Ollama
// cheap), agy GPT -> codex (agy-gpt-codex-family), custom-provider family rows (custom-provider-family-rows).
// Done-check: rows appear in `vs profiles --roles`; family resolution; a fake run on each row resolves the right family.
// No live provider calls: the opencode runs below go through a fake ACP child.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  CAP_KIN_TABLE,
  LOCAL_MODEL_ROUTES,
  MODEL_FAMILIES,
  PROVIDERS,
  REVIEW_FAMILY_IDS,
  ROLE_PROVIDER_CHAINS,
  ROUTE_POOLS,
  builtinNameUse,
  canonicalFamily,
  capAliasRoute,
  clearCustomProviders,
  crossLineProviderOf,
  customProviders,
  familyLines,
  isKnownProvider,
  lineageOfModel,
  localRouteOf,
  localRouteOpencodeConfig,
  modelLineOf,
  registerCustomProvider,
  routesOfFamily,
  servedFamilies,
} from "../server/provider-registry.mjs";
import { normalizeProviderFamily, readCustomProviderList, resetDisabledCache, spawnFamily } from "../server/provider-failover.mjs";
import { crossLineVerdict, reviewFamilyOf, writerFamiliesFromAgents, writerFamiliesOfRun } from "../server/review-writer.mjs";
import { roleSpawnProfile, runnerProviderOf } from "../server/spawn-route.mjs";
import { DEFAULT_TIER_LADDER } from "../server/stakes-ladder.mjs";
import { estimateCostUsd, priceFor } from "../runner/adapters/pricing.mjs";
import { createAcpAdapter, localRouteEnv, ownerConfigsLocalRoute } from "../runner/adapters/acp.mjs";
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
    // qwen-llama-pool-caps: the same-family cross-line fallback is the family's lineage-strict pool (its own cap key).
    assert.equal(crossLineProviderOf(ROUTE_POOLS[pool].family), pool);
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
  // r1 (rn-4ce9e688b6a3 M1): a known lineage on a custom provider is unknown (fails closed on the lineage, unresolved).
  assert.equal(reviewFamilyOf("echo-acp", "gpt-5.4"), "");
  assert.deepEqual(writerFamiliesOfRun({ provider: "echo-acp", model: "gpt-5.4" }), { families: ["codex"], unresolved: true });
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
  // r1 (rn-4ce9e688b6a3 M1): a declared built-in family is a claim, never taken: own family + claim, unresolved.
  registerCustomProvider({ id: "my-gem", family: "google" });
  assert.equal(reviewFamilyOf("my-gem", "x"), "");
  assert.deepEqual(writerFamiliesOfRun({ provider: "my-gem", model: "x" }), { families: ["my-gem", "gemini"], unresolved: true });
  registerCustomProvider({ id: "my-qwen-cli", family: "qwen" });
  assert.deepEqual(writerFamiliesOfRun({ provider: "my-qwen-cli", model: "q" }), { families: ["my-qwen-cli", "qwen"], unresolved: true });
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
  assert.equal(reviewFamilyOf("wrapped-llama", "w"), "", "a declared built-in family is a claim (r1 M1)");
  assert.deepEqual(writerFamiliesOfRun({ provider: "wrapped-llama", model: "w" }), { families: ["wrapped-llama", "llama"], unresolved: true });
  assert.deepEqual(writerFamiliesFromAgents("fake-unit", [{ provider: "fake-acp", model: "f-1", cwd: "/home/u/.vibesquad/worktrees/VibeSquad/fake-unit", title: "Implement", labels: { role: "worker", profile: "Implement" } }]), ["fake-acp"]);
  const r = roleSpawnProfile("Review", { writerFamilies: ["fake-acp"] });
  assert.equal(r.reviewWaits, undefined);
  // Removing the entry from the file drops the row (cache keyed on the file signature).
  writeFileSync(p, JSON.stringify({ version: 1, profiles: [], providers: { custom: [] } }) + "\n", "utf8");
  resetDisabledCache();
  assert.equal(isKnownProvider("fake-acp"), false);
  assert.equal(reviewFamilyOf("fake-acp", "f-1"), "");
});

// ------------------------------------------------------------------------------------------------ r1 (rn-4ce9e688b6a3 M1)
// Names come from the registry tables (so a new alias, route name, pool key, cap alias or model row joins the corpus by
// itself), plus suffixed probes of every family id / prefix (lineage patterns) and the review's accepted list. What a name
// "means" is read from the resolver itself (reviewFamilyOf, normalizeProviderFamily, spawnFamily, canonicalFamily, ...),
// never from builtinNameUse, so the test checks the registration guard against resolution, not against itself.
const nameCorpus = () => {
  const out = new Set();
  const add = (x) => {
    const n = String(x ?? "").trim().toLowerCase();
    if (n) out.add(n);
  };
  const probe = (x) => {
    add(x);
    for (const sfx of ["-x", "9", ".1", "_x", "x"]) add(`${x}${sfx}`);
  };
  for (const [id, f] of Object.entries(MODEL_FAMILIES)) {
    probe(id);
    for (const a of f.aliases ?? []) probe(a);
    for (const r of f.routes ?? []) add(r);
    for (const l of f.lines ?? []) probe(l);
  }
  for (const [id, p] of Object.entries(PROVIDERS)) {
    probe(id);
    add(p.cli);
    for (const r of p.routeNames ?? []) probe(r);
    for (const r of p.routePrefixes ?? []) {
      add(r);
      add(r.replace(/-$/, ""));
      add(`${r}x`);
    }
    for (const r of p.capAliases ?? []) probe(r);
    for (const m of p.models ?? []) add(m.id);
  }
  for (const [id, pool] of Object.entries(ROUTE_POOLS)) {
    probe(id);
    for (const k of pool.keys) add(k);
  }
  for (const k of Object.keys(CAP_KIN_TABLE)) add(k);
  for (const id of Object.keys(LOCAL_MODEL_ROUTES)) probe(id);
  // rn-4ce9e688b6a3's accepted list, plus lineage spellings and controls that must stay registrable.
  for (const x of ["google", "deepseek", "openai", "gpt", "qwen", "llama", "meta-llama", "fable", "gpt-6", "ollama", "agy", "meta-llama-4", "llama3", "qwen3", "codex-acp", "sonnet", "opus", "haiku", "fable-5-2", "echo-acp", "mybot", "acme-cli"]) add(x);
  return [...out];
};
const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const snapshot = (n) =>
  JSON.stringify([
    reviewFamilyOf(n),
    reviewFamilyOf("", n),
    reviewFamilyOf(n, "m-1"),
    writerFamiliesOfRun({ provider: n }),
    writerFamiliesOfRun({ provider: n, model: "m-1" }),
    writerFamiliesOfRun({ provider: "", model: n }),
    normalizeProviderFamily(n),
    spawnFamily(n, ""),
    canonicalFamily(n),
    routesOfFamily(n),
    familyLines(n),
    capAliasRoute(n),
    isKnownProvider(n),
    servedFamilies(n),
    lineageOfModel(n),
  ]);
/** Whether the built-in resolution (no custom providers registered) reads `n` as anything at all. */
const builtinReads = (n) => {
  const route = normalizeProviderFamily(n);
  return Boolean(
    reviewFamilyOf(n) ||
      reviewFamilyOf("", n) ||
      route !== n ||
      spawnFamily(n, "") !== n ||
      isKnownProvider(route) ||
      ROUTE_POOLS[route] ||
      canonicalFamily(n) ||
      lineageOfModel(n) ||
      capAliasRoute(n) ||
      localRouteOf(`${n}/x`) ||
      Object.values(PROVIDERS).some((p) => p.cli === n || p.models.some((m) => m.id.toLowerCase() === n)),
  );
};

test("r1 M1: a custom id the built-in resolution reads is refused; an accepted one re-resolves no other name", (t) => {
  t.after(() => clearCustomProviders());
  clearCustomProviders();
  const corpus = nameCorpus();
  const base = new Map(corpus.map((n) => [n, snapshot(n)]));
  let refused = 0;
  let accepted = 0;
  for (const n of corpus) {
    const reads = builtinReads(n);
    // The registry's guard and the resolver agree on every name (no hand list in between).
    if (SLUG.test(n)) assert.equal(Boolean(builtinNameUse(n)), reads, `builtinNameUse(${n}) vs the resolver`);
    for (const family of ["claude", "gemini", "google", "gpt-6", "antigravity-cli", "ollama", `${n}-fam`, ""]) {
      clearCustomProviders();
      const r = registerCustomProvider({ id: n, family });
      if (reads || !SLUG.test(n)) {
        assert.equal(r, null, `${n} (family ${family}) is read by the built-in resolution: refused`);
        assert.equal(customProviders().size, 0);
        assert.equal(snapshot(n), base.get(n), `${n} unchanged`);
        refused++;
        continue;
      }
      accepted++;
      assert.ok(r, `${n} is free: registrable`);
      // A custom provider never resolves to a built-in family, whatever it declared.
      for (const m of ["", "m-1", "claude-opus-5-5", "gpt-5.4", "gemini-4-neon"]) {
        const f = reviewFamilyOf(n, m);
        assert.ok(!REVIEW_FAMILY_IDS.includes(f), `${n} ${m} -> ${f}`);
        const w = writerFamiliesOfRun({ provider: n, model: m });
        if (w.families.some((x) => REVIEW_FAMILY_IDS.includes(x))) assert.equal(w.unresolved, true, `${n} ${m}: a built-in family only as a fail-closed maybe`);
      }
      assert.deepEqual(familyLines(r.family).lines, [], "a custom family has no lines");
      for (const o of corpus) if (o !== n && o !== r.family) assert.equal(snapshot(o), base.get(o), `registering ${n} (family ${family}) changed ${o}`);
    }
  }
  clearCustomProviders();
  assert.ok(refused > 200 && accepted > 20, `corpus covers both sides (refused ${refused}, accepted ${accepted})`);
  for (const n of corpus) assert.equal(snapshot(n), base.get(n), `${n} back to built-in after clear`);
});

test("r1 M1: the review's flips stay put (registered and loaded from profiles.json)", (t) => {
  // [id, declared family, built-in review family it must keep]
  const FLIPS = [
    ["google", "claude", "gemini"],
    ["deepseek", "gemini", "deepseek"],
    ["openai", "gemini", "codex"],
    ["qwen", "claude", "qwen"],
    ["gpt", "claude", "codex"],
    ["llama", "gemini", "llama"],
    ["meta-llama", "claude", "llama"],
    ["fable", "gemini", "claude"],
    ["gpt-6", "claude", "codex"],
    ["ollama", "claude", ""],
    ["agy", "claude", "gemini"],
  ];
  const check = () => {
    for (const [id, , fam] of FLIPS) {
      assert.equal(isKnownProvider(id), false, id);
      assert.equal(reviewFamilyOf(id), fam, id);
      assert.deepEqual(writerFamiliesOfRun({ provider: id, model: "" }).families, fam ? [fam] : [...REVIEW_FAMILY_IDS], id);
    }
  };
  t.after(() => clearCustomProviders());
  for (const [id, family] of FLIPS) assert.equal(registerCustomProvider({ id, family }), null, id);
  check();
  const dir = tmp();
  const p = join(dir, "profiles.json");
  const prev = process.env.VIBESQUAD_PROFILES_PATH;
  process.env.VIBESQUAD_PROFILES_PATH = p;
  t.after(() => {
    if (prev === undefined) delete process.env.VIBESQUAD_PROFILES_PATH;
    else process.env.VIBESQUAD_PROFILES_PATH = prev;
    resetDisabledCache();
  });
  writeFileSync(p, JSON.stringify({ version: 1, profiles: [], providers: { custom: FLIPS.map(([id, family]) => ({ id, family })) } }), "utf8");
  resetDisabledCache();
  assert.deepEqual([...customProviders().keys()], []);
  check();
});

test("r1 M1: a declared built-in family is a claim, never taken: no Claude cross-line / self-review fed or granted", (t) => {
  t.after(() => clearCustomProviders());
  const ALL_CAPPED = ["antigravity-cli", "opencode", "codex", "agy-claude", "claude"];
  const c = registerCustomProvider({ id: "wrap-claude", family: "claude" });
  assert.deepEqual([c.family, c.claim], ["wrap-claude", "claude"]);
  assert.equal(canonicalFamily("wrap-claude"), "wrap-claude");
  assert.deepEqual(familyLines("wrap-claude").lines, []);
  // As a writer: never claude; the claim makes it a fail-closed maybe-claude (unresolved), which blocks every grant.
  for (const m of ["", "w-1", "claude-opus-5-5", "claude-sonnet-5-5"]) {
    assert.equal(reviewFamilyOf("wrap-claude", m), "", m);
    const w = writerFamiliesOfRun({ provider: "wrap-claude", model: m });
    assert.equal(w.unresolved, true, m);
    assert.ok(w.families.includes("claude"), m);
    for (const reviewerModel of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1"]) {
      for (const stakes of ["", "normal", "tierA-invariant"]) {
        const v = crossLineVerdict({ family: "claude", reviewerModel, stakes, writers: w.families, writersUnresolved: w.unresolved, writerModels: [], records: [], writerModelsKnown: false, caps: ALL_CAPPED });
        assert.equal(v.ok, false, `${m} reviewed by ${reviewerModel} ${stakes}`);
        assert.equal(v.reason, "writer-family-unknown");
      }
    }
  }
  // An unclaimed custom provider running a Claude id is not a Claude writer line either (fails closed on its lineage).
  registerCustomProvider({ id: "echo-acp" });
  const e = writerFamiliesOfRun({ provider: "echo-acp", model: "claude-opus-5-5" });
  assert.deepEqual(e, { families: ["claude"], unresolved: true });
  assert.equal(crossLineVerdict({ family: "claude", reviewerModel: "claude-sonnet-5-5", writers: e.families, writersUnresolved: true, writerModels: ["opus"], records: [["opus"]], writerModelsKnown: true, caps: ALL_CAPPED }).reason, "writer-family-unknown");
  // As a reviewer: a custom provider never lands as a Claude (or any built-in family) reviewer, and on a scope its claim
  // wrote it is in the maybe-set the final invariant refuses (agent-duties finalMaybeWriter).
  for (const m of ["", "claude-opus-5-5", "claude-haiku-5-5"]) {
    assert.equal(reviewFamilyOf("wrap-claude", m), "");
    assert.ok(writerFamiliesOfRun({ provider: "wrap-claude", model: m }).families.includes("claude"));
  }
  // The Review route for a maybe-claude writer never picks claude (or the wrapper).
  const r = roleSpawnProfile("Review", { writerFamilies: ["wrap-claude", "claude"] });
  assert.ok(r.reviewWaits || !["claude", "wrap-claude"].includes(reviewFamilyOf(r.route.provider, r.profile.model)));
  assert.equal(r.route?.crossLine, undefined);
  // Every other family capped: waits, no claude-cross / self-review.
  const all = roleSpawnProfile("Review", { writerFamilies: ["wrap-claude", "claude"], writersUnresolved: true, caps: ["antigravity-cli", "opencode", "codex"] });
  assert.equal(all.route?.crossLine, undefined);
  assert.equal(all.route?.claudeCross, undefined);
  // A model row claim: only that row (and bare / unlisted runs) fail closed; an unclaimed row keeps the custom family.
  registerCustomProvider({ id: "multi-cli", family: "acme", models: [{ id: "m-c", family: "claude" }, "m-x"] });
  assert.equal(reviewFamilyOf("multi-cli", "m-x"), "acme");
  assert.equal(reviewFamilyOf("multi-cli", "m-c"), "");
  assert.equal(reviewFamilyOf("multi-cli"), "");
  assert.deepEqual(writerFamiliesOfRun({ provider: "multi-cli", model: "m-c" }), { families: ["acme", "claude"], unresolved: true });
  // A shared new family: routes = every provider naming it; a reserved family-less name ("ollama") falls back to the id.
  registerCustomProvider({ id: "acme-2", family: "acme" });
  assert.deepEqual(routesOfFamily("acme"), ["multi-cli", "acme-2"]);
  const o = registerCustomProvider({ id: "wrap-ollama", family: "ollama" });
  assert.deepEqual([o.family, o.claim], ["wrap-ollama", ""]);
  const g = registerCustomProvider({ id: "wrap-agy", family: "agy" });
  assert.deepEqual([g.family, g.claim], ["wrap-agy", "gemini"], "the agy CLI name claims its provider's family");
});

test("r1 L3: an owner's opencode config that defines the local route is used as written", () => {
  const dir = tmp();
  const repo = join(dir, "repo");
  const sub = join(repo, "a", "b");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(sub, { recursive: true });
  const env = { PATH: "/bin" };
  assert.equal(ownerConfigsLocalRoute("ollama", env, sub), false);
  assert.ok(localRouteEnv(true, QWEN_LOCAL_MODEL, env, { cwd: sub }).OPENCODE_CONFIG_CONTENT, "no owner block: injected");
  writeFileSync(join(repo, "opencode.jsonc"), '{\n  // mine\n  "provider": { "ollama" : { "options": { "baseURL": "http://gpu:11434/v1" } } }\n}\n', "utf8");
  assert.equal(ownerConfigsLocalRoute("ollama", env, sub), true, "project config found walking up to the git root");
  assert.equal(localRouteEnv(true, QWEN_LOCAL_MODEL, env, { cwd: sub }), env, "owner block wins: nothing injected");
  // Above the git root is not the project's.
  assert.equal(ownerConfigsLocalRoute("ollama", env, dir), false);
  // Global config (XDG / HOME of the env passed, never the real home).
  const home = join(dir, "home");
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  writeFileSync(join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ provider: { ollama: { npm: "ollama-ai-provider" } } }), "utf8");
  assert.equal(localRouteEnv(true, LLAMA_LOCAL_MODEL, { HOME: home }).OPENCODE_CONFIG_CONTENT, undefined);
  // VS_OLLAMA_BASE_URL is an explicit ask: injected even over the owner's block.
  const ex = localRouteEnv(true, LLAMA_LOCAL_MODEL, { HOME: home, VS_OLLAMA_BASE_URL: "http://gpu-box:11434/v1" });
  assert.equal(JSON.parse(ex.OPENCODE_CONFIG_CONTENT).provider.ollama.options.baseURL, "http://gpu-box:11434/v1");
  const cfgFile = join(dir, "explicit.json");
  writeFileSync(cfgFile, '{"provider":{"ollama":{}}}', "utf8");
  assert.equal(ownerConfigsLocalRoute("ollama", { OPENCODE_CONFIG: cfgFile }), true);
});

test("r1 L4: providers.custom is re-stat'ed at most every 2 s; resetDisabledCache forces a re-read", (t) => {
  const dir = tmp();
  const p = join(dir, "profiles.json");
  const prev = process.env.VIBESQUAD_PROFILES_PATH;
  process.env.VIBESQUAD_PROFILES_PATH = p;
  t.after(() => {
    if (prev === undefined) delete process.env.VIBESQUAD_PROFILES_PATH;
    else process.env.VIBESQUAD_PROFILES_PATH = prev;
    resetDisabledCache();
  });
  writeFileSync(p, JSON.stringify({ providers: { custom: [{ id: "fake-a" }] } }), "utf8");
  resetDisabledCache();
  const first = readCustomProviderList();
  assert.deepEqual(first.map((e) => e.id), ["fake-a"]);
  writeFileSync(p, JSON.stringify({ providers: { custom: [{ id: "fake-b" }, { id: "fake-c" }] } }), "utf8");
  assert.equal(readCustomProviderList(), first, "inside the window: the cached list, no stat");
  resetDisabledCache();
  assert.deepEqual(readCustomProviderList().map((e) => e.id), ["fake-b", "fake-c"]);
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
