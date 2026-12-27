// Unit U10 — Interactive control wiring audit (end-to-end UI → HTTP → server → plugin behavioral tests).
// Unlike the regex-only audits, these tests execute the real handlers: performBrainstormRestart (server),
// checkRemoteBody (remote-proxy-rules), and triggerBrainstormRestart (extracted from AgentDrawer.tsx).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { performBrainstormRestart, resetBrainstormRestartState } from "../server/brainstorm.mjs";
import { seedDefaultPack } from "../server/profiles.mjs";

const drawerSrc = readFileSync(new URL("../src/DrawerHeader.tsx", import.meta.url), "utf8") + readFileSync(new URL("../src/useAgentConfig.tsx", import.meta.url), "utf8");
const agentSrc = readFileSync(new URL("../src/AgentDrawer.tsx", import.meta.url), "utf8");

const strip = async (t) => {
  const { stripTypeScriptTypes } = await import("node:module");
  if (typeof stripTypeScriptTypes !== "function") {
    t.skip("node:module.stripTypeScriptTypes is unavailable on this Node");
    return null;
  }
  return stripTypeScriptTypes;
};

/** Wraps the real checkRemoteBody so a body object reads as `{ allowed }`, matching the audit's shorthand. */
function checkRemoteBodyPolicy(method, path, obj) {
  const res = checkRemoteBody(method, path, JSON.stringify(obj));
  return { allowed: res.ok === true, ...res };
}

function makeEnv(laneId = "art-direction", lastProfile = undefined) {
  const dir = mkdtempSync(join(tmpdir(), "vs-uip-u10-"));
  const vsHome = join(dir, ".vibesquad");
  const profilesPath = join(vsHome, "profiles.json");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  mkdirSync(vsHome, { recursive: true });
  writeFileSync(join(dir, "docs", "brainstorm", `${laneId}.md`), "# Brief\n\n## Open\n- do the thing\n", "utf8");
  writeFileSync(
    join(dir, "teams.json"),
    JSON.stringify({
      teams: [
        {
          id: "vibesquad",
          name: "VibeSquad",
          paths: ["vibesquad"],
          lanes: [{ id: laneId, name: "Art Direction", ...(lastProfile ? { lastProfile } : {}) }],
        },
      ],
    }),
    "utf8",
  );
  seedDefaultPack(profilesPath);
  return { dir, vsHome, profilesPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeAgentClient(created) {
  return {
    async fetchAgents() {
      return { entries: [] };
    },
    async createAgent(req) {
      created.push(req);
      return { id: "bs-new", title: req.config?.title, labels: { ...(req.labels ?? {}) } };
    },
    async archiveAgent() {},
    async detachAgent() {},
    async updateAgent() {},
    async cancelAgent() {},
  };
}

async function runRestart(env, body, oldAgent) {
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  resetBrainstormRestartState();
  try {
    const created = [];
    const agentClient = makeAgentClient(created);
    const res = await performBrainstormRestart(
      { ...body, oldAgent, agentClient, profilesPath: env.profilesPath, backstopDelayMs: 0 },
      env.dir,
    );
    return { res, created };
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
  }
}

// ─── 1. SpinUpCard → performBrainstormRestart (quick-start) honours profileName over conflicting labels/lastProfile ───

test("quick-start spawns gemini-4-neon for 'Brainstorm - Gemini' even with a conflicting old profile and lane.lastProfile", async () => {
  const env = makeEnv("art-direction", "Brainstorm - Claude");
  const { created } = await runRestart(
    env,
    {
      agentId: "start-brainstorm",
      reason: "start-brainstorm",
      mode: "quick-start",
      teamId: "vibesquad",
      laneId: "art-direction",
      laneName: "Art Direction",
      profileName: "Brainstorm - Gemini",
    },
    {
      id: "bs-old",
      title: "OLD BUDDY",
      provider: "claude",
      status: "idle",
      labels: { team: "vibesquad", lane: "art-direction", role: "brainstorm", profile: "Brainstorm - Claude" },
    },
  );
  try {
    assert.equal(created.length, 1);
    assert.equal(created[0].config.provider, "antigravity-cli");
    assert.equal(created[0].config.model, "gemini-4-neon");
    assert.equal(created[0].labels.profile, "Brainstorm - Gemini");
    // No caller model/mode/thinking override → the profile stays authoritative (no profile-override flag).
    assert.equal(created[0].labels["profile-override"], undefined);
    assert.equal(created[0].env.VS_PROFILE_OVERRIDE, undefined);
  } finally {
    env.cleanup();
  }
});

test("quick-start spawns claude-opus-5-5 for 'Brainstorm - Claude' even with a conflicting old profile and lane.lastProfile", async () => {
  const env = makeEnv("art-direction", "Brainstorm - Gemini");
  const { created } = await runRestart(
    env,
    {
      agentId: "start-brainstorm",
      reason: "start-brainstorm",
      mode: "quick-start",
      teamId: "vibesquad",
      laneId: "art-direction",
      laneName: "Art Direction",
      profileName: "Brainstorm - Claude",
    },
    {
      id: "bs-old",
      title: "OLD BUDDY",
      provider: "antigravity-cli",
      status: "idle",
      labels: { team: "vibesquad", lane: "art-direction", role: "brainstorm", profile: "Brainstorm - Gemini" },
    },
  );
  try {
    assert.equal(created.length, 1);
    assert.equal(created[0].config.provider, "claude");
    assert.equal(created[0].config.model, "claude-opus-5-5");
    assert.equal(created[0].labels.profile, "Brainstorm - Claude");
  } finally {
    env.cleanup();
  }
});

// ─── 2. Staged model / modeId / thinkingOptionId override, end-to-end ───

test("performBrainstormRestart spawns the staged model/modeId/thinkingOptionId instead of the profile default", async () => {
  const env = makeEnv("art-direction");
  const { created } = await runRestart(
    env,
    {
      agentId: "bs-old",
      reason: "provider-switch",
      teamId: "vibesquad",
      laneId: "art-direction",
      laneName: "Art Direction",
      profileName: "Brainstorm - Gemini",
      model: "gemini-4-carbon",
      modeId: "default",
      thinkingOptionId: "high",
    },
    {
      id: "bs-old",
      title: "OLD BUDDY",
      provider: "claude",
      status: "idle",
      labels: { team: "vibesquad", lane: "art-direction", role: "brainstorm", profile: "Brainstorm" },
    },
  );
  try {
    assert.equal(created.length, 1);
    assert.equal(created[0].config.provider, "antigravity-cli");
    // The profile's default is gemini-4-neon / accept-edits / medium; the staged values must win.
    assert.equal(created[0].config.model, "gemini-4-carbon");
    assert.equal(created[0].config.modeId, "default");
    assert.equal(created[0].config.thinkingOptionId, "high");
    // The plugin's profile enforcement must preserve the caller's staged values (not rewrite them back).
    assert.equal(created[0].labels["profile-override"], "1");
    assert.equal(created[0].env.VS_PROFILE_OVERRIDE, "1");
  } finally {
    env.cleanup();
  }
});

test("triggerBrainstormRestart forwards model/modeId/thinkingOptionId in the HTTP body", async (t) => {
  const stripTypeScriptTypes = await strip(t);
  if (!stripTypeScriptTypes) return;
  const header = "export async function triggerBrainstormRestart";
  const start = agentSrc.indexOf(header);
  assert.ok(start >= 0, "could not locate triggerBrainstormRestart in AgentDrawer.tsx");
  const endMarker = agentSrc.indexOf("type DrawerProps", start);
  assert.ok(endMarker > start, "could not find the end of triggerBrainstormRestart");
  const fn = agentSrc.slice(start, endMarker).replace(/\s+$/, "");
  const stubs = [
    "const paneOfAgent = (id) => 'pane-' + id;",
    "const isRemote = () => false;",
    "const removeLocalAgent = () => {};",
    "const titleFor = () => 'BUDDY';",
    "const upsertLocalAgent = () => {};",
    "const openAgentInTab = () => {};",
    "const sendMessage = () => {};",
    "const DEMO = false;",
    "const fetch = (...args) => globalThis.__testFetch(...args);",
  ].join("\n");
  const js = stripTypeScriptTypes(stubs + "\n" + fn, { mode: "strip" });
  const mod = await import("data:text/javascript," + encodeURIComponent(js));

  let captured = null;
  globalThis.__testFetch = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return { ok: true, status: 200, json: async () => ({ ok: true, newAgentId: "bs-new" }) };
  };
  try {
    const r = await mod.triggerBrainstormRestart({
      agent: { id: "bs-old", labels: { team: "vibesquad", lane: "art-direction" } },
      teamId: "vibesquad",
      laneId: "art-direction",
      reason: "provider-switch",
      usedTokens: 1000,
      profileName: "Brainstorm - Gemini",
      model: "gemini-4-carbon",
      modeId: "default",
      thinkingOptionId: "high",
    });
    assert.equal(captured.url, "/__vibesquad/brainstorm-restart");
    assert.equal(captured.body.profileName, "Brainstorm - Gemini");
    assert.equal(captured.body.model, "gemini-4-carbon");
    assert.equal(captured.body.modeId, "default");
    assert.equal(captured.body.thinkingOptionId, "high");
    assert.equal(r.newAgentId, "bs-new");
  } finally {
    delete globalThis.__testFetch;
  }
});

test("DrawerHeader modeSelect/thinkingSelect update stagedSwitch in place without touching the old daemon session", () => {
  // Mode dropdown: while staged, its value and onChange reflect stagedSwitch.modeId (not agent.currentModeId),
  // and the staged branch calls stageSwitch(...) + return before any setModeHelper.
  assert.match(drawerSrc, /const stagedModeId = staged \? staged\.modeId \?\? agent\.currentModeId \?\? "" : agent\.currentModeId \?\? "";/);
  assert.match(drawerSrc, /if \(staged\) \{\s*stageSwitch\(\{ \.\.\.staged, modeId: e\.target\.value \}\);\s*return;\s*\}/);
  // Thinking dropdown: scope assertions specifically to thinkingSelect (before modelControl) so identical
  // staged guards inside modelControl cannot mask a deleted Think guard.
  const thinkingStart = drawerSrc.indexOf("const thinkingSelect =");
  const modelStart = drawerSrc.indexOf("const modelControl =", thinkingStart);
  assert.ok(thinkingStart >= 0 && modelStart > thinkingStart, "could not locate thinkingSelect block");
  const thinkingBlock = drawerSrc.slice(thinkingStart, modelStart);
  assert.match(
    drawerSrc,
    /const rawStagedThinking = usesThinkingSuffixes\s*\?\s*\(staged\s*\?\s*\(staged\.thinkingOptionId \?\? parsedModel\.effort \?\? defaultThinking\)\s*:\s*\(parsedModel\.effort \?\? agent\.thinkingOptionId \?\? defaultThinking\)\)\s*:\s*\(staged \? staged\.thinkingOptionId \?\? agent\.thinkingOptionId \?\? "" : agent\.thinkingOptionId \?\? ""\);/,
  );
  assert.match(
    drawerSrc,
    /const stagedThinking = staged && !usesThinkingSuffixes && thinkingLevelsLoaded && rawStagedThinking && thinkingLevels\.length > 0 && !thinkingLevels\.includes\(rawStagedThinking\)\s*\?\s*defaultThinking\s*:\s*rawStagedThinking;/,
  );
  const suffixedStaged = thinkingBlock.match(/if \(staged\) \{\s*stageSwitch\(\{ \.\.\.staged, model: resolved, thinkingOptionId: resolvedEffort, modelPicked: true \}\);\s*return;\s*\}/);
  const suffixedLive = thinkingBlock.match(/submitModel\(resolved\)/);
  assert.ok(suffixedStaged && suffixedLive && suffixedStaged.index < suffixedLive.index, "suffixed Think staged branch must early-return before submitModel(resolved)");
  const plainStaged = thinkingBlock.match(/if \(staged\) \{\s*stageSwitch\(\{ \.\.\.staged, thinkingOptionId: e\.target\.value \|\| null \}\);\s*return;\s*\}/);
  const plainLive = thinkingBlock.match(/setThinkingHelper\(agent, e\.target\.value \|\| null\)/);
  assert.ok(plainStaged && plainLive && plainStaged.index < plainLive.index, "non-suffixed Think staged branch must early-return before setThinkingHelper");
  // The non-staged fallback still exists for a live agent (helpers are reached only after the staged early-return).
  assert.match(drawerSrc, /setModeHelper\(agent, e\.target\.value\)/);
  // Shift+Tab mode-cycle also routes through stageSwitch (never setModeHelper) while a switch is staged.
  assert.match(drawerSrc, /stageSwitch\(\{ \.\.\.staged, modeId: next \}\);/);
});

test("thinkingSelect onChange while staged makes zero live model or thinking calls", async (t) => {
  const stripTypeScriptTypes = await strip(t);
  if (!stripTypeScriptTypes) return;
  const thinkingStart = drawerSrc.indexOf("const thinkingSelect =");
  const modelStart = drawerSrc.indexOf("const modelControl =", thinkingStart);
  const thinkingBlock = drawerSrc.slice(thinkingStart, modelStart);
  const onChangeMatch = thinkingBlock.match(/onChange=\{\(e\) => \{([\s\S]*?)\n              \}\}/);
  assert.ok(onChangeMatch, "could not extract thinkingSelect onChange handler");
  const js = stripTypeScriptTypes(`
    export function runThinkChange(e, deps) {
      const {
        usesThinkingSuffixes, selectedModelValue, modelOptions, resolveSuffixedModelId,
        rawAvailableModels, splitThinkingSuffix, setModelValue, staged, stageSwitch,
        agent, modelSubmittedRef, submitModel, setThinkingBusy, setThinkingHelper,
        setReloadError, configNote,
      } = deps;
      ${onChangeMatch[1]}
    }
  `);
  const { runThinkChange } = await import("data:text/javascript," + encodeURIComponent(js));

  for (const usesThinkingSuffixes of [true, false]) {
    const calls = { stage: [], submitModel: [], setThinking: [], setModelValue: [] };
    const staged = { provider: usesThinkingSuffixes ? "antigravity-cli" : "claude", model: usesThinkingSuffixes ? "gemini-4-carbon" : "claude-opus-5-5", thinkingOptionId: "medium" };
    runThinkChange({ target: { value: "high" } }, {
      usesThinkingSuffixes,
      selectedModelValue: "gemini-4-carbon",
      modelOptions: ["gemini-4-carbon"],
      resolveSuffixedModelId: (base, effort) => `${base}-${effort}`,
      rawAvailableModels: [],
      splitThinkingSuffix: (id) => ({ base: id.replace(/-high$/, ""), effort: id.endsWith("-high") ? "high" : null }),
      setModelValue: (v) => calls.setModelValue.push(v),
      staged,
      stageSwitch: (next) => calls.stage.push(next),
      agent: { model: "claude-opus-5-5" },
      modelSubmittedRef: { current: null },
      submitModel: (v) => calls.submitModel.push(v),
      setThinkingBusy: () => {},
      setThinkingHelper: async (...args) => calls.setThinking.push(args),
      setReloadError: () => {},
      configNote: () => "",
    });
    assert.equal(calls.submitModel.length, 0, `usesThinkingSuffixes=${usesThinkingSuffixes}: staged Think must not call submitModel`);
    assert.equal(calls.setThinking.length, 0, `usesThinkingSuffixes=${usesThinkingSuffixes}: staged Think must not call setThinkingHelper`);
    assert.equal(calls.stage.length, 1);
    assert.equal(calls.stage[0].thinkingOptionId, "high");
    if (usesThinkingSuffixes) {
      assert.equal(calls.stage[0].model, "gemini-4-carbon-high");
      assert.equal(calls.stage[0].modelPicked, true);
    }
  }
});

test("AgentDrawer forwards stagedSwitch.model/modeId/thinkingOptionId through doRestart → triggerBrainstormRestart", () => {
  // doRestart -> triggerBrainstormRestart: the restart path forwards the staged model/modeId/thinkingOptionId.
  assert.match(agentSrc, /await doRestart\("provider-switch", recentTurnsAndMessage, switchTarget\.profile, switchTarget\.model, switchTarget\.modeId, switchTarget\.thinkingOptionId\)/);
  // doRestart → triggerBrainstormRestart passes the three through (not just the profile).
  assert.match(agentSrc, /profileName,\s*model,\s*modeId,\s*thinkingOptionId,\s*\}\);/s);
});

test("AgentDrawer worker switches send staged settings and profile overrides to runnerSpawn", async (t) => {
  const stripTypeScriptTypes = await strip(t);
  if (!stripTypeScriptTypes) return;
  const helper = drawerSrc.match(/export function providerSwitchConfig\b[^]*?\n\}/)?.[0];
  const spawn = agentSrc.match(/const spawned = await runnerSpawn\(\{[^]*?\n\s*\}\);/)?.[0];
  assert.ok(helper && spawn, "expected the provider switch helper and worker spawn");
  const handoffUrl = JSON.stringify(new URL("../src/oneChatHandoff.ts", import.meta.url).href);
  const source = stripTypeScriptTypes(`
    import { providerSwitchLabels } from ${handoffUrl};
    ${helper}
    export async function switchWorker(switchTarget, runnerSpawn, nextLabels = {}) {
      const agent = { id: "old" }, recentTurnsAndMessage = "resume";
      ${spawn}
    }
  `);
  const { switchWorker } = await import("data:text/javascript," + encodeURIComponent(source));
  const staged = { provider: "codex", model: "gpt-6.2-sol", modeId: "agent", thinkingOptionId: "high" };
  let request;
  await switchWorker(staged, async (opts) => { request = opts; });
  for (const [key, value] of Object.entries(staged)) assert.equal(request.config[key], value, key);
  assert.equal(request.labels["profile-override"], "1");
  assert.equal(request.labels["vs.restart-reason"], "provider-switch");
  assert.equal(request.labels["vs.restarted-from"], "old");
  assert.equal(request.labels["vs.profile-derived"], "model");
  assert.equal(request.env.VS_PROFILE_OVERRIDE, "1");
  assert.equal(request.env.VS_PROFILE_DERIVED, "model");

  let pickedRequest;
  await switchWorker({ ...staged, modelPicked: true }, async (opts) => { pickedRequest = opts; }, { "vs.profile-derived": "model" });
  assert.equal(pickedRequest.labels["vs.profile-derived"], undefined);
  assert.equal(pickedRequest.env.VS_PROFILE_DERIVED, undefined);
});

test("profile-derived UI launchers stamp vs.profile-derived=model (TeamActions + useAgentConfig)", async () => {
  const { spawnLabelsWithRoute } = await import("../src/roleSpawn.ts");
  const base = { team: "vibesquad", lane: "solid", role: "worker", profile: "Implement - Sonnet" };
  assert.equal(spawnLabelsWithRoute(base, null, "claude-sonnet-5-5")["vs.profile-derived"], "model");
  assert.equal(spawnLabelsWithRoute(base, null, "")["vs.profile-derived"], undefined);
  assert.equal(spawnLabelsWithRoute(base, { labels: { stakes: "normal" } }, "claude-sonnet-5-5")["vs.profile-derived"], undefined);
  assert.equal(
    spawnLabelsWithRoute(base, { labels: { stakes: "normal", "vs.profile-derived": "provider" } }, "claude-sonnet-5-5")["vs.profile-derived"],
    "provider",
  );

  const teamSrc = readFileSync(new URL("../src/TeamActions.tsx", import.meta.url), "utf8");
  assert.match(
    teamSrc,
    /spawnLabelsWithRoute\(\s*baseLabels\s*,\s*roleSpawn\s*,\s*profile\.model\s*\)/,
    "NewAgentModal must route spawn labels through spawnLabelsWithRoute",
  );
  assert.match(
    teamSrc,
    /spawnLabelsWithRoute\([\s\S]*?role:\s*"brainstorm"[\s\S]*?,\s*roleSpawn\s*,\s*profile\.model\s*,?\s*\)/,
    "AddBuddyModal must route spawn labels through spawnLabelsWithRoute",
  );
  assert.match(
    drawerSrc,
    /const derivedModel = Boolean\(target\.model && !target\.modelPicked\);[\s\S]*?"vs\.profile-derived": "model"[\s\S]*?VS_PROFILE_DERIVED: "model"/,
    "useAgentConfig switchToProvider must mark target.model as vs.profile-derived=model when not explicitly picked",
  );
});

// ─── 3. Right-Rail Active Buddy Card controls vs the remote proxy policy ───


// ─── Snap-back regression (unit-bor-provider-model-snapback) ───
test("runnerBridge overlay: stale SSE roster cannot resurrect a retired agent or undo a local pick", async () => {
  const rb = await import("../src/runnerBridge.ts");
  const mk = (id, extra = {}) => ({ id, provider: "claude", model: "old", currentModeId: "default", status: "idle", ...extra });
  // upsertLocalAgent(created, oldId): the next tick still lists old (role brainstorm) and not created.
  rb.noteLocalUpsert(mk("rn-new"), "rn-old");
  let out = rb.overlayRoster([mk("rn-old", { labels: { role: "brainstorm" } })]);
  assert.deepEqual(out.map((a) => a.id), ["rn-new"]);
  // Once the stream has the new agent it is taken from the stream and no longer held locally.
  out = rb.overlayRoster([mk("rn-new", { model: "streamed" })]);
  assert.equal(out[0].model, "streamed");
  // Optimistic model pick survives a stale tick, and clears once the stream agrees.
  rb.setOptimisticConfig("rn-a", { model: "picked" });
  assert.equal(rb.overlayRoster([mk("rn-a")])[0].model, "picked");
  assert.equal(rb.overlayRoster([mk("rn-a", { model: "picked" })])[0].model, "picked");
  assert.equal(rb.overlayRoster([mk("rn-a", { model: "later" })])[0].model, "later");
  // Rollback drops the pin.
  rb.setOptimisticConfig("rn-b", { model: "bad" });
  rb.clearOptimisticConfig("rn-b", ["model"]);
  assert.equal(rb.overlayRoster([mk("rn-b")])[0].model, "old");
});

test("snap-back source guards: optimistic helpers, staged map, offered models, prov-pill, visible errors", () => {
  assert.match(drawerSrc, /applyConfigOptimistically\(agent, \{ model: modelId \}/);
  assert.match(drawerSrc, /applyConfigOptimistically\(agent, \{ currentModeId: modeId \}/);
  assert.match(drawerSrc, /applyConfigOptimistically\(agent, \{ thinkingOptionId: optionId \}/);
  assert.match(drawerSrc, /const metadata = PROVIDERS\[providerId\];/);
  assert.match(drawerSrc, /for \(const row of metadata\?\.models \?\? \[\]\) \{\s*if \(\(row\.status === "active" \|\| row\.status === "trial"\) && row\.listed !== false\) add\(row\.routeId \?\? row\.id\);/);
  assert.match(drawerSrc, /if \(modelBusy\) return;/);
  assert.match(drawerSrc, /\{effectiveProv\.symbol\} \{effectiveProv\.name\}/);
  assert.doesNotMatch(drawerSrc, /\{prov\.symbol\} \{prov\.name\}/);
  assert.match(drawerSrc, /\{modelError && <span className="small drawer-reload-error"[\s\S]*?<\/div>/);
  assert.match(agentSrc, /export const stagedSwitchByAgent = new Map/);
});
