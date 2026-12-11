// B7 (docs/PLAN_MODEL_AGNOSTIC_1211.md): the team's done line. With `providers.disabled=["claude"]` and a fake echo ACP provider
// registered through `providers.custom`, every role is filled without Claude (Buddy, Lead, Implement, Review, Pre-check), one lead
// handoff and one Buddy restart follow the role chain, and a Review for work written by each family (claude, gemini, deepseek, codex,
// qwen, llama, the custom family) gets a non-Claude reviewer from another family or a reasoned wait. Fakes only: the echo agent is
// test/fixtures/fake-echo-acp.mjs (a real child over stdio), no provider is called live. Temp under ~/.cache/vs-test-tmp/mod-b7.
//
// mod-pool-caps (merged 20934efe): qwen/llama work falls back to its own pool once every chain family is capped, when the caller
// passes the writer line info (crossLines, as the hook does). The matrix passes it for qwen/llama; the last test covers tierA and no-line-info.
// Roles are PICKED through roleSpawnConfig/roleSpawnProfile (and Lead/Buddy reach a stubbed createAgent); the echo Implement turn is the only real run.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { performBrainstormRestart, resetBrainstormRestartState } from "../server/brainstorm.mjs";
import { createLeadHandoffCoordinator } from "../server/lead-handoff.mjs";
import { LLAMA_MID_MODEL, QWEN_MID_MODEL } from "../server/model-ids.mjs";
import { clearCustomProviders } from "../server/provider-registry.mjs";
import { isProviderDisabled, resetDisabledCache } from "../server/provider-failover.mjs";
import { seedDefaultPack } from "../server/profiles.mjs";
import { reviewFamilyOf, writerFamiliesFromAgents } from "../server/review-writer.mjs";
import { cappedFamilies, roleSpawnConfig, roleSpawnProfile } from "../server/spawn-route.mjs";
import { Runner, defaultAdapters } from "../runner/runner.mjs";

const FAKE = resolve(import.meta.dirname, "fixtures", "fake-echo-acp.mjs");
const ROOT = join(tmpdir(), "mod-b7");
mkdirSync(ROOT, { recursive: true });
const sweepTemps = () => { try { for (const d of readdirSync(ROOT)) if (d.startsWith("t-")) rmSync(join(ROOT, d), { recursive: true, force: true }); } catch (e) { if (e?.code !== "ENOENT") throw e; } }; // hermetic may already have removed the root at exit
sweepTemps(); // leftovers from a crashed run
process.on("exit", sweepTemps); // this run's own t-* folders, after the runner has stopped writing
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** Claude off + the echo ACP agent registered, on a seeded profiles.json in a temp home. */
function proofEnv(fn) {
  return async (t) => {
    const dir = mkdtempSync(join(ROOT, "t-"));
    const vsHome = join(dir, ".vibesquad");
    const profilesPath = join(vsHome, "profiles.json");
    const capFile = join(vsHome, "capped-providers.json");
    mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
    writeFileSync(join(dir, "docs", "brainstorm", "site-polish.md"), "# Brief\n\n## Open\n- polish\n");
    writeFileSync(
      join(dir, "teams.json"),
      JSON.stringify({ teams: [{ id: "site", name: "example.dev", paths: ["example.dev"], lanes: [{ id: "site-polish", name: "Site Polish", lastProfile: "Brainstorm - Claude" }] }] }),
    );
    seedDefaultPack(profilesPath);
    const doc = JSON.parse(readFileSync(profilesPath, "utf8"));
    doc.providers = { ...(doc.providers ?? {}), disabled: ["claude"], custom: [{ id: "echo-acp", label: "Echo", command: process.execPath, args: [FAKE] }] };
    writeFileSync(profilesPath, JSON.stringify(doc, null, 2));
    const saved = { h: process.env.VIBESQUAD_HOME, c: process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH, p: process.env.VIBESQUAD_PROFILES_PATH };
    process.env.VIBESQUAD_HOME = vsHome;
    process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = capFile;
    process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
    resetDisabledCache();
    try {
      await fn({ dir, vsHome, profilesPath, capFile }, t);
    } finally {
      for (const [k, v] of [["VIBESQUAD_HOME", saved.h], ["VIBESQUAD_CAPPED_PROVIDERS_PATH", saved.c], ["VIBESQUAD_PROFILES_PATH", saved.p]]) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      clearCustomProviders();
      resetDisabledCache();
    }
  };
}

const NOT_CLAUDE = (p) => p && p !== "claude" && p !== "agy-claude" && !/^claude/.test(p);

test("B7 setup: claude is off, the echo provider is registered", proofEnv((e) => {
  assert.equal(isProviderDisabled("claude"), true);
  assert.equal(isProviderDisabled("echo-acp"), false);
  assert.deepEqual(cappedFamilies([], [], { ignoreDiskCaps: true, profilesPath: e.profilesPath }).sort(), ["agy-claude", "claude"]);
}));

test("B7 Lead handoff and Buddy restart follow the role chain, not Claude", proofEnv(async (e) => {
  const oldLead = { id: "lead-old", title: "★ SITE POLISH ord5", provider: "claude", model: "claude-opus-5-5", cwd: e.dir, status: "idle", createdAt: "2026-11-01T00:00:00.000Z", labels: { team: "site", lane: "site-polish", role: "lead", ord: "5", profile: "Lead - Claude" } };
  const agents = new Map([[oldLead.id, oldLead]]);
  const payloads = [];
  const coordinator = createLeadHandoffCoordinator({
    rootDir: e.dir,
    baseHome: e.vsHome,
    profilesPath: e.profilesPath,
    cappedProvidersPath: e.capFile,
    usageProviders: [],
    listAgents: async () => [...agents.values()],
    getAgent: async (id) => agents.get(id) ?? null,
    setLabels: async () => {},
    sendMessage: async () => {},
    createAgent: async (payload) => {
      payloads.push(payload);
      const created = { id: `succ-${payloads.length}`, title: payload.title, provider: payload.config.provider, model: payload.config.model, cwd: payload.cwd, status: "running", labels: { ...payload.labels } };
      agents.set(created.id, created);
      return created;
    },
    deleteHeartbeat: async () => {},
    appendLog: () => {},
    reownWatches: async () => [],
  });
  const res = await coordinator.triggerSelfHandoff(oldLead);
  assert.equal(res?.ok, true, JSON.stringify(res));
  const lead = payloads[0];
  assert.ok(NOT_CLAUDE(lead.config.provider), `lead on ${lead.config.provider}`);
  assert.equal(lead.labels.role, "lead");
  assert.ok(lead.initialPrompt.includes("docs/brainstorm/site-polish.md") && lead.initialPrompt.includes("handoff"), "successor packet carries the brief + handoff read");

  resetBrainstormRestartState();
  const created = [];
  const agentClient = {
    async fetchAgents() { return []; },
    async createAgent(req) { created.push(req); return { id: `bs-${created.length}`, labels: req.labels }; },
    async archiveAgent() {},
    async updateAgent() {},
    async cancelAgent() {},
  };
  await performBrainstormRestart(
    { reason: "start-brainstorm", mode: "quick-start", teamId: "site", laneId: "site-polish", laneName: "Site Polish", agentClient, profilesPath: e.profilesPath, backstopDelayMs: 60000, forceNew: true },
    e.dir,
  );
  assert.equal(created.length, 1);
  assert.ok(NOT_CLAUDE(created[0].config.provider), `buddy on ${created[0].config.provider}`);
  assert.ok(created[0].initialPrompt || created[0].prompt, "buddy packet built");
}));

test("B7 Implement, Pre-check and Review are picked from the chain without Claude; the echo ACP agent runs a real turn", proofEnv(async (e, t) => {
  const pick = (role, extra = {}) => roleSpawnConfig(role, { profilesPath: e.profilesPath, usageList: [], ...extra })?.spawnCfg;
  for (const role of ["Implement", "Pre-check", "Review"]) {
    const cfg = pick(role);
    assert.ok(cfg && NOT_CLAUDE(cfg.provider), `${role} -> ${cfg?.provider}`);
  }
  // A spawn pinned to the custom provider routes there and runs a real turn over stdio (provider=<id> override path).
  const prof = roleSpawnProfile("Implement", { override: { provider: "echo-acp", model: "echo-1" } });
  assert.equal(prof.profile.provider, "echo-acp");
  const runner = new Runner({ dir: join(e.dir, "agents"), adapters: defaultAdapters({ mcp: false }) });
  t.after(() => runner.shutdown());
  const unit = "b7-echo-unit";
  const id = runner.create({ provider: prof.profile.provider, model: prof.profile.model, cwd: e.dir, prompt: "ping", meta: { title: "Implement", labels: { role: "worker", profile: "Implement", unit } } });
  await until(() => runner.timeline(id).find((x) => x.type === "turn_done"));
  assert.match(JSON.stringify(runner.timeline(id)), /echo: /);
  const st = runner.status(id);
  assert.deepEqual(writerFamiliesFromAgents(unit, [{ id, provider: st.provider, model: st.model, cwd: st.cwd, title: "Implement", labels: { role: "worker", profile: "Implement", unit } }]), ["echo-acp"]);
}));

// Writer family -> the (provider, model) that wrote the branch. The agent record goes through the real writer resolution.
const hostedLine = (family) => (family === "qwen" ? "plus" : "maverick"); // the hosted mid line of QWEN_MID_MODEL / LLAMA_MID_MODEL
const WRITERS = [
  ["claude", "claude", "claude-opus-5-5"],
  ["gemini", "antigravity-cli", "gemini-4-neon"],
  ["deepseek", "opencode", "deepseek/deepseek-v4-pro"],
  ["codex", "codex", "gpt-5.4"],
  ["qwen", "opencode", QWEN_MID_MODEL],
  ["llama", "opencode", LLAMA_MID_MODEL],
  ["echo-acp", "echo-acp", "echo-1"],
];
// Cap sets on top of the disabled Claude. `route` ids as cappedFamilies/roleSpawnProfile read them.
const CAP_SETS = [
  { name: "none", caps: [] },
  { name: "gemini capped", caps: ["antigravity-cli"] },
  { name: "deepseek capped", caps: ["opencode"] },
  { name: "gemini+deepseek capped", caps: ["antigravity-cli", "opencode"], allDown: true },
];

test("B7 Review routing: every writer family gets a non-Claude reviewer from another family, or a reasoned wait", proofEnv((e) => {
  const claudeCaps = cappedFamilies([], [], { ignoreDiskCaps: true, profilesPath: e.profilesPath });
  const matrix = [];
  for (const [family, provider, model] of WRITERS) {
    const unit = `b7-${family}-unit`;
    const agent = { id: `w-${family}`, provider, model, cwd: `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`, title: "Implement", labels: { role: "worker", profile: "Implement" } };
    const writers = writerFamiliesFromAgents(unit, [agent]);
    assert.deepEqual(writers, [family], `${family}: writer family resolves`);
    for (const set of CAP_SETS) {
      // Like the hook (agent-duties.ts ~2629): pass the writer's model lines. qwen/llama wrote on the hosted mid line.
      const crossLines = family === "qwen" || family === "llama" ? { [family]: { models: [hostedLine(family)], records: [[hostedLine(family)]], modelsKnown: true } } : null;
      const r = roleSpawnProfile("Review", { caps: [...claudeCaps, ...set.caps], writerFamilies: writers, crossLines });
      const cell = `${family} / ${set.name}`;
      if (r?.reviewWaits) {
        // disabled-wait-reason: the disabled claude is listed apart (disabledOn), never as a "capped" family.
        // A wait names why and on whom: never a silent hang.
        const all = [...r.reviewWaits.waitingOn, ...(r.reviewWaits.disabledOn ?? [])];
        assert.equal(r.reviewWaits.waitingOn.some((f) => /claude/.test(f)), false, `${cell}: disabled claude not in waitingOn`);
        assert.equal(r.reviewWaits.kind, r.reviewWaits.waitingOn.length ? "capped" : "disabled", cell);
        assert.ok(all.length > 0, `${cell}: wait names what it waits on`);
        assert.deepEqual(r.reviewWaits.writer, [family], cell);
        assert.equal(r.reviewWaits.waitingOn.includes("echo-acp"), false, cell);
        matrix.push(`${cell} -> WAIT(${all.join(",")})`);
        continue;
      }
      assert.ok(r?.profile, `${cell}: neither a reviewer nor a wait (dead end)`);
      const rev = r.profile;
      assert.ok(NOT_CLAUDE(rev.provider), `${cell}: reviewer ${rev.provider} is Claude`);
      const revFamily = reviewFamilyOf(rev.provider, rev.model);
      const poolCell = set.allDown && (family === "qwen" || family === "llama"); // the pool has its own cap key, not the capped opencode route
      if (!poolCell) assert.equal(set.caps.includes(rev.provider), false, `${cell}: reviewer ${rev.provider} is capped`);
      if (poolCell) {
        // Pool fallback: own family, other line, on the opencode runner (never Claude, never the local line).
        assert.equal(revFamily, family, `${cell}: pool review stays in the family`);
        assert.equal(rev.provider, "opencode", cell);
        assert.equal(r.route.crossLine?.mode, "cross", cell);
      } else {
        assert.notEqual(revFamily, family, `${cell}: reviewer family must differ from the writer`);
        assert.ok(revFamily, `${cell}: reviewer family resolves`);
      }
      matrix.push(`${cell} -> ${rev.provider}/${revFamily}`);
    }
  }
  // Each family that can be reviewed with at least one chain family up is reviewed (no wait) in the "none" column.
  for (const [family] of WRITERS) assert.ok(matrix.find((m) => m.startsWith(`${family} / none -> `) && !m.includes("WAIT")), `${family} / none reviews`);
  // With the whole chain capped (Claude off too) every family but qwen/llama waits with a reason; qwen/llama review on their pool.
  for (const [family] of WRITERS) {
    const cell = matrix.find((m) => m.startsWith(`${family} / gemini+deepseek capped -> `));
    if (family === "qwen" || family === "llama") assert.ok(cell && !cell.includes("WAIT"), `${family} reviews on the pool: ${cell}`);
    else assert.match(cell, /WAIT\(/, cell);
  }
  // Deepseek work with gemini capped and Claude off is the genuine no-reviewer case: waits on the capped families, not a hang.
  assert.match(matrix.find((m) => m.startsWith("deepseek / gemini capped")), /WAIT\(.*antigravity-cli/);
  // Echo work is never reviewed by the echo provider, and echo is no reviewer in any chain.
  assert.equal(matrix.some((m) => m.includes("-> echo-acp")), false);
  if (process.env.B7_PRINT) console.log(matrix.join("\n"));
}));

// mod-pool-caps (merged 20934efe): once every Review-chain family is capped (Claude off included), qwen/llama work reviews on
// its own pool (same family, different model line); the local line never reviews at tierA; no line info = still a reasoned wait.
test("B7 qwen/llama own-family review on the pool when the whole chain is down; tierA never on the local line", proofEnv((e) => {
  const caps = [...cappedFamilies([], [], { ignoreDiskCaps: true, profilesPath: e.profilesPath }), "antigravity-cli", "opencode"];
  for (const [family, , mid] of WRITERS.filter(([f]) => f === "qwen" || f === "llama")) {
    const lines = (models, records) => ({ [family]: { models, records, modelsKnown: true } });
    const review = (opts) => roleSpawnProfile("Review", { writerFamilies: [family], caps, ...opts });
    const midLine = reviewFamilyOf("opencode", mid) === family ? (family === "qwen" ? "plus" : "maverick") : "";
    // Local-written scope: hosted mid line reviews, at normal and tierA, on the opencode runner, never Claude.
    for (const stakes of [undefined, "tierA-invariant"]) {
      const r = review({ stakes, crossLines: lines(["local"], [["local"]]) });
      assert.equal(r.reviewWaits, undefined, `${family} ${stakes}`);
      assert.equal(r.profile.provider, "opencode");
      assert.equal(r.profile.model, mid);
      assert.equal(r.route.crossLine.mode, "cross");
      assert.equal(reviewFamilyOf(r.profile.provider, r.profile.model), family, "same family, other line");
    }
    // Written on both lines at tierA: self-review on the hosted line, the local line is refused.
    const both = review({ stakes: "tierA-invariant", crossLines: lines([midLine, "local"], [[midLine, "local"]]) });
    assert.equal(both.profile.model, mid);
    assert.equal(both.route.crossLine.mode, "self");
    // No line information: a reasoned wait, not a guess.
    const none = review({});
    assert.ok(none.reviewWaits && [...none.reviewWaits.waitingOn, ...(none.reviewWaits.disabledOn ?? [])].length > 0, `${family} waits with a reason`);
  }
}));
