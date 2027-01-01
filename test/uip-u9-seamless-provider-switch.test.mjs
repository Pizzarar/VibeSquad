// Unit U9 — Fix inverted profile resolution & seamless provider switch on next message.
// Covers: resolveProviderSwitchTarget profile resolution, performBrainstormRestartOnce on provider-switch,
// stripBootPreamble, stagedSwitch on dropdown change, seamless restart on sendWithBehavior, and
// predecessor timeline stitching.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { performBrainstormRestart, resetBrainstormRestartState } from "../server/brainstorm.mjs";
import { seedDefaultPack } from "../server/profiles.mjs";
import { coordinatorProviderRows, coordinatorSwitchChoices, nextProviderChoice, selectCoordinator, successorCoordinatorChoice } from "../src/coordinatorChoices.ts";
import { COORDINATOR_PROFILES, coordinatorProviders, orderedCoordinatorProviders } from "../server/coordinator-profiles.mjs";
import { PROVIDERS } from "../server/provider-registry.mjs";
import { matchesFilter } from "../src/timelineFilter.ts";
import { overlordProfile } from "../src/skyZonesLogic.ts";

const drawerSrc = readFileSync(new URL("../src/DrawerHeader.tsx", import.meta.url), "utf8") + readFileSync(new URL("../src/useAgentConfig.tsx", import.meta.url), "utf8");
const agentSrc = readFileSync(new URL("../src/AgentDrawer.tsx", import.meta.url), "utf8");
const timelineSrc = readFileSync(new URL("../src/Timeline.tsx", import.meta.url), "utf8");

const strip = async (t) => {
  const { stripTypeScriptTypes } = await import("node:module");
  if (typeof stripTypeScriptTypes !== "function") {
    t.skip("node:module.stripTypeScriptTypes is unavailable on this Node");
    return null;
  }
  return stripTypeScriptTypes;
};

// ─── 1. Registry fixtures shared by the drawer, phone, and Lead handoff ───

const fixtureProviders = coordinatorProviders({
  ...PROVIDERS,
  acme: { family: "acme", label: "Acme", models: [{ id: "acme-one", family: "acme", status: "active" }] },
  preview: { family: "preview", label: "Preview", models: [{ id: "preview-one", family: "preview", status: "trial" }] },
});
const fixtureProfiles = [
  ...COORDINATOR_PROFILES,
  ...["lead", "brainstorm"].map(role => ({
    role, provider: "acme", name: `${role === "lead" ? "Lead" : "Brainstorm"} - Acme`, model: "acme-one", modeId: "build",
  })),
  { role: "worker", provider: "acme", name: "Review - Acme", model: "acme-review", modeId: "build" },
];

async function drawerSwitchHelpers() {
  const norm = drawerSrc.match(/export function normalizeProviderId[\s\S]*?\n}\n/)[0];
  const switchers = drawerSrc.slice(drawerSrc.indexOf("export type ProviderOption"), drawerSrc.indexOf("export type DrawerHeaderProps"));
  const { stripTypeScriptTypes } = await import("node:module");
  const moduleSource = `
import { ROLE_PROVIDER_CHAINS, ROUTE_POOLS } from ${JSON.stringify(new URL("../server/provider-registry.mjs", import.meta.url).href)};
import { COORDINATOR_PROFILES } from ${JSON.stringify(new URL("../server/coordinator-profiles.mjs", import.meta.url).href)};
import { coordinatorProviderId, coordinatorSwitchChoices, nextProviderChoice } from ${JSON.stringify(new URL("../src/coordinatorChoices.ts", import.meta.url).href)};
import { defaultSpawnConfigFor } from ${JSON.stringify(new URL("../src/antigravity.ts", import.meta.url).href)};
const profileRoleName = name => name?.split(" - ")[0];
${stripTypeScriptTypes(norm + switchers)}
`;
  return import(`data:text/javascript,${encodeURIComponent(moduleSource)}`);
}

test("an active Acme registry provider appears as a drawer, handoff and phone destination", async () => {
  const state = { providers: fixtureProviders, profiles: fixtureProfiles };
  const { normalizeProviderId, providerSwitchOptions, nextProviderSwitchTarget, resolveProviderSwitchTarget, providerSwitchConfig } = await drawerSwitchHelpers();
  assert.equal(fixtureProviders.find(p => p.id === "grok")?.status, "active");
  for (const role of ["lead", "brainstorm"]) {
    const choices = coordinatorSwitchChoices(state, role, "vibesquad");
    const expected = orderedCoordinatorProviders(role, fixtureProviders)
      .filter(p => p.status === "active" && fixtureProfiles.some(profile => profile.role === role && profile.provider === p.id))
      .map(p => p.id);
    assert.deepEqual(choices.map(choice => choice.profile.provider), expected);
    const beforeAcme = expected[expected.indexOf("acme") - 1];
    assert.equal(nextProviderChoice(choices, beforeAcme, choice => choice.profile.provider).label, "Acme");
    const options = providerSwitchOptions(state, undefined, role, "vibesquad");
    assert.ok(choices.every(choice => choice.profile.provider !== "grok"));
    assert.ok(options.every(option => option.provider !== "grok"));
    assert.equal(resolveProviderSwitchTarget(options, "claude", "grok"), null);
    assert.equal(coordinatorProviderRows(state, role, "vibesquad").find(row => row.provider === "grok")?.reason,
      "No profile for this role");
    assert.equal(nextProviderSwitchTarget(options, beforeAcme).provider, "acme");
    const codexTarget = resolveProviderSwitchTarget(options, "claude", "codex");
    assert.deepEqual(providerSwitchConfig(codexTarget), {
      // idea-3109: Lead - Codex ships Sol; Brainstorm - Codex keeps Astra.
      provider: "codex", model: role === "lead" ? "gpt-6.2-sol" : "gpt-6.3-astra", modeId: "default", thinkingOptionId: "medium",
    });
    const target = resolveProviderSwitchTarget(options, beforeAcme, "acme");
    assert.equal(target.profile, choices.find(choice => choice.label === "Acme").name);
    assert.deepEqual(providerSwitchConfig(target), { provider: "acme", model: "acme-one", modeId: "build" });
    assert.equal(nextProviderSwitchTarget(options, expected.at(-1)).provider, expected[0]);
    // The phone can select Acme even when a different provider is next in the ring.
    const current = expected.find(id => id !== beforeAcme && id !== "acme");
    assert.notEqual(nextProviderSwitchTarget(options, current).provider, "acme");
    assert.deepEqual(resolveProviderSwitchTarget(options, current, "acme"), target);
  }
  const workerOptions = providerSwitchOptions(state, "Review - Gemini");
  assert.equal(resolveProviderSwitchTarget(workerOptions, "gemini", "acme").profile, "Review - Acme");
  assert.equal(resolveProviderSwitchTarget(workerOptions, "agy", "antigravity-cli"), null);
  assert.equal(normalizeProviderId("anthropic"), "claude");
  assert.equal(normalizeProviderId("openai"), "codex");
  const codex = resolveProviderSwitchTarget(workerOptions, "opencode", "codex");
  assert.deepEqual(providerSwitchConfig(codex), { provider: "codex", model: "gpt-6.2-sol", modeId: "default" });
  assert.equal("model" in providerSwitchConfig({ ...codex, model: "" }), false);
  assert.match(agentSrc, /runnerSpawn\(\{\s*config: \{\s*\.\.\.providerSwitchConfig\(switchTarget\)/);
  assert.match(drawerSrc, /runnerSpawn\(\{\s*config: \{\s*\.\.\.providerSwitchConfig\(target\)/);
});

test("phone provider list keeps disabled and unavailable rows visible with reasons", () => {
  const providers = fixtureProviders.map(p => ({ ...p, disabled: p.id === "acme" }));
  const profiles = [...fixtureProfiles, { name: "Lead - Preview", provider: "preview", role: "lead", model: "preview-one" }];
  const state = { profiles, providers };
  const rows = coordinatorProviderRows(state, "lead", "vibesquad");
  assert.equal(rows.find(row => row.provider === "acme").reason, "Turned off in Settings");
  assert.equal(rows.find(row => row.provider === "preview").reason, "Unavailable for switching");
  assert.deepEqual(rows.filter(row => !row.reason).map(row => row.provider),
    coordinatorSwitchChoices(state, "lead", "vibesquad").map(choice => choice.profile.provider));
  const noProfiles = coordinatorProviderRows({ providers, profiles: [] }, "lead", "vibesquad");
  assert.ok(noProfiles.some(row => row.reason === "No profile for this role"));
  assert.ok(noProfiles.every(row => row.reason));
});

test("Overlord honors the Acme override and dormant lead, and falls back to active providers", () => {
  const stateWithDisabled = (isDisabled) => ({
    providers: fixtureProviders.map(p => ({ ...p, disabled: isDisabled(p.id) })),
    profiles: fixtureProfiles,
  });
  const emptyHub = { team: { id: "sq1", lanes: [] }, lanes: [], members: [] };
  const dormantHub = {
    ...emptyHub,
    members: [{ kind: "lead", laneId: "sq1", agent: { id: "old", status: "closed", provider: "acme", labels: { profile: "Lead - Acme" } } }],
  };
  // idea-3109 r14 H2: a dormant lead with no saved profile label resumes on the default Lead chain; its provider never steers.
  const unlabelledDormantHub = {
    ...emptyHub,
    members: [{ kind: "lead", laneId: "sq1", agent: { id: "old", status: "closed", provider: "acme" } }],
  };
  const state = stateWithDisabled(() => false);
  const defaultProfile = overlordProfile(emptyHub, state);

  assert.equal(overlordProfile(emptyHub, state, "Lead - Acme")?.name, "Lead - Acme");
  assert.equal(overlordProfile(dormantHub, state)?.name, "Lead - Acme");
  assert.equal(overlordProfile(unlabelledDormantHub, state)?.name, defaultProfile?.name);
  const acmeDisabled = stateWithDisabled(id => id === "acme");
  assert.equal(overlordProfile(dormantHub, acmeDisabled)?.name, defaultProfile?.name);
  assert.equal(overlordProfile(emptyHub, acmeDisabled, "Lead - Acme")?.name, defaultProfile?.name);

  assert.notEqual(defaultProfile.provider, "acme");
  const defaultDisabled = stateWithDisabled(id => id === defaultProfile.provider);
  const fallback = overlordProfile(emptyHub, defaultDisabled);
  assert.ok(fallback);
  assert.notEqual(fallback.provider, defaultProfile.provider);
  // idea-3130: with all default families disabled, automatic Start/Resume picks nothing; explicit choice still wins.
  assert.equal(overlordProfile(emptyHub, stateWithDisabled(id => id !== "acme")), undefined);
  assert.equal(overlordProfile(emptyHub, stateWithDisabled(id => id !== "acme"), "Lead - Acme")?.name, "Lead - Acme");
  assert.equal(overlordProfile(dormantHub, stateWithDisabled(() => true), "Lead - Acme"), undefined);
});

test("idea-3130: when all three default families are off, selectCoordinator and Start/Resume pick no destination instead of OpenCode", () => {
  const defaultFamilies = new Set(["claude", "codex", "antigravity-cli"]);
  const state = {
    providers: fixtureProviders.map(p => ({ ...p, disabled: defaultFamilies.has(p.id) })),
    profiles: fixtureProfiles,
  };
  const choices = coordinatorSwitchChoices(state, "lead", "vibesquad");
  assert.ok(choices.some(choice => choice.profile.provider === "opencode"), "OpenCode stays listed as an active non-automatic option");
  assert.ok(choices.every(choice => !choice.automatic), "no automatic default family remains enabled");
  assert.equal(selectCoordinator(choices), undefined);
  assert.equal(successorCoordinatorChoice(state, "vibesquad").picked, undefined);
  const emptyHub = { team: { id: "sq1", lanes: [] }, lanes: [], members: [] };
  assert.equal(overlordProfile(emptyHub, state), undefined);
  // Explicit owner choice still resolves to OpenCode.
  const openCodeName = choices.find(choice => choice.profile.provider === "opencode").name;
  assert.equal(selectCoordinator(choices, openCodeName)?.name, openCodeName);
});

test("a disabled provider disappears from drawer, handoff and phone switchers even with a saved profile", async () => {
  const { providerSwitchOptions, nextProviderSwitchTarget, resolveProviderSwitchTarget } = await drawerSwitchHelpers();
  const enabledState = { providers: fixtureProviders, profiles: fixtureProfiles };
  for (const role of ["lead", "brainstorm"]) {
    for (const { name: preferred, profile } of coordinatorSwitchChoices(enabledState, role, "vibesquad")) {
      const disabled = profile.provider;
      const state = {
        ...enabledState,
        providers: fixtureProviders.map(p => ({ ...p, disabled: p.id === disabled })),
      };
      const choices = coordinatorSwitchChoices(state, role, "vibesquad", preferred);
      assert.ok(choices.every(choice => choice.profile.provider !== disabled));
      assert.notEqual(selectCoordinator(choices, preferred, disabled)?.profile.provider, disabled);
      const options = providerSwitchOptions(state, preferred, role, "vibesquad");
      assert.ok(options.every(option => option.provider !== disabled));
      assert.notEqual(nextProviderSwitchTarget(options, disabled)?.provider, disabled);
      assert.equal(resolveProviderSwitchTarget(options, options[0].provider, disabled), null);
    }
  }
  for (const disabled of fixtureProviders.filter(p => p.status === "active")) {
    const state = {
      providers: fixtureProviders.map(p => ({ ...p, disabled: p.id === disabled.id })),
      profiles: fixtureProfiles,
    };
    assert.ok(providerSwitchOptions(state).every(option => option.provider !== disabled.id));
  }
});

test("stripBootPreamble strips provider-switch boot preambles down to the user message", async (t) => {
  const stripTypeScriptTypes = await strip(t);
  if (!stripTypeScriptTypes) return;
  const m = timelineSrc.match(/export function stripBootPreamble[\s\S]*?\n}/);
  assert.ok(m, "could not locate stripBootPreamble in Timeline.tsx");
  const mod = await import("data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(m[0], { mode: "strip" })));
  const s = mod.stripBootPreamble;

  assert.equal(s("plain message"), "plain message");
  assert.equal(s("User message to answer now:\nhi there"), "hi there");
  assert.equal(s("system brief...\nPending message from the user to answer now:\nreal text"), "real text");
  // Last marker wins when both are nested (a switch-of-a-switch).
  assert.equal(s("Pending message from the user to answer now:\nold\nUser message to answer now:\nnew"), "new");
  assert.equal(s("User message to answer now:\nfirst\nUser message to answer now:\nsecond"), "second");
});

// ─── 3. performBrainstormRestartOnce on provider-switch uses the requested profile ───

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), "vs-uip-u9-"));
  const vsHome = join(dir, ".vibesquad");
  const profilesPath = join(vsHome, "profiles.json");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  mkdirSync(vsHome, { recursive: true });
  writeFileSync(join(dir, "docs", "brainstorm", "art-direction.md"), "# Brief\n\n## Open\n- pick an art style\n", "utf8");
  writeFileSync(
    join(dir, "teams.json"),
    JSON.stringify({
      teams: [
        {
          id: "vibesquad",
          name: "VibeSquad",
          paths: ["vibesquad"],
          lanes: [{ id: "art-direction", name: "Art Direction", lastProfile: "Brainstorm - Claude" }],
        },
      ],
    }),
    "utf8",
  );
  seedDefaultPack(profilesPath);
  return { dir, vsHome, profilesPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("performBrainstormRestart on provider-switch honours the requested profile over an opposite oldLabels.profile", async () => {
  const env = makeEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  resetBrainstormRestartState();
  try {
    const created = [];
    const agentClient = {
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

    const res = await performBrainstormRestart(
      {
        agentId: "bs-old",
        reason: "provider-switch",
        teamId: "vibesquad",
        laneId: "art-direction",
        laneName: "Art Direction",
        profileName: "Brainstorm - Gemini",
        oldAgent: {
          id: "bs-old",
          title: "ART BUDDY",
          provider: "claude",
          status: "idle",
          labels: { team: "vibesquad", lane: "art-direction", role: "brainstorm", profile: "Brainstorm - Claude" },
        },
        agentClient,
        profilesPath: env.profilesPath,
        backstopDelayMs: 0,
      },
      env.dir,
    );

    assert.equal(res.profile, "Brainstorm - Gemini");
    assert.equal(res.spawnConfig.provider, "antigravity-cli");
    assert.equal(created.length, 1);
    assert.equal(created[0].config.provider, "antigravity-cli");
    assert.equal(created[0].labels.profile, "Brainstorm - Gemini");
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

// ─── 4. stagedSwitch: the top-bar dropdown stages, it does not cold-restart ───

test("provider dropdown stages the switch instead of restarting immediately", () => {
  // The dropdown onChange no longer fires switchToProvider directly.
  assert.doesNotMatch(drawerSrc, /onChange=\{\(e\) => void switchToProvider\(e\.target\.value\)\}/);
  assert.match(drawerSrc, /stageSwitch\(target\)/);
  assert.match(drawerSrc, /setModelValue\(target\.model\)/);
  assert.match(drawerSrc, /if \(isBs && target\.profile\) setLastBrainstormProfile\(target\.profile\)/);
  // Effective provider drives the select value + colour and the model list while staged.
  assert.match(drawerSrc, /const effectiveProvider = staged \? staged\.provider : agent\.provider;/);
  assert.match(drawerSrc, /const effectiveProv = providerSpec\(effectiveProvider\);/);
  assert.match(drawerSrc, /buildProviderModelOptions\(\s*effectiveProvider,\s*staged\?\.model \?\? \(modelValue \|\| agent\.model\),\s*liveModels,/);
  // The legacy 1-click ⇄ button still restarts immediately via switchToProvider.
  assert.match(drawerSrc, /await doRestart\("provider-switch", undefined, nextProfile\);/);
});

// ─── 5. seamless restart on sendWithBehavior ───

test("sendWithBehavior switches and sends on the staged provider", () => {
  assert.match(agentSrc, /const \[pendingSwitch, setStagedSwitchState\] = useState<ProviderSwitchTarget \| null>\(\(\) => stagedSwitchByAgent\.get\(agent\.id\) \?\? null\);/);
  assert.match(agentSrc, /useEffect\(\(\) => \{\s*setStagedSwitchState\(stagedSwitchByAgent\.get\(agent\.id\) \?\? null\);\s*\}, \[agent\.id\]\);/);
  // The queue branch must skip when a switch is staged.
  assert.match(agentSrc, /shouldQueueOnSend\(agent\.status, forceImmediate\) &&\s*!stagedSwitch &&/);
  // The staged-switch branch builds recent conversation context and hands the message to the new provider.
  assert.match(agentSrc, /Recent conversation before provider switch:\\n\\n/);
  assert.match(agentSrc, /User message to answer now:\\n/);
  assert.match(agentSrc, /stripBootPreamble\(it\.text\)/);
  assert.match(agentSrc, /await doRestart\("provider-switch", recentTurnsAndMessage, switchTarget\.profile, switchTarget\.model, switchTarget\.modeId, switchTarget\.thinkingOptionId\)/);
  assert.match(agentSrc, /labels: providerSwitchLabels\(nextLabels, agent\.id, \{ modelDerived: Boolean\(switchTarget\.model && !switchTarget\.modelPicked\) \}\),/);
  const handoffSrc = readFileSync(new URL("../src/oneChatHandoff.ts", import.meta.url), "utf8");
  assert.match(handoffSrc, /out\["vs\.restart-reason"\] = "provider-switch";/);
  assert.match(agentSrc, /openAgentInTab\(newId, paneOfAgent\(agent\.id\), agent\.id\)/);
});

// ─── 6. predecessor timeline stitching & useTimeline public return contract ───

async function loadUseTimelineHarness(t) {
  const stripTypeScriptTypes = await strip(t);
  if (!stripTypeScriptTypes) return null;
  const start = timelineSrc.indexOf("const MAX_AUTO_PAGES =");
  const end = timelineSrc.indexOf("\n// ─── Shared ref-counted", start);
  assert.ok(start > 0 && end > start, "could not locate useTimeline implementation in Timeline.tsx");
  const slice = timelineSrc.slice(start, end);
  const stripped = stripTypeScriptTypes(slice, { mode: "strip" });
  const moduleSource = `
import {
  cleanupLegacyPredMarker,
  extractTimelinePageEntries,
  handoffMountKey,
  isAuthoritativeLoadMoreResponse,
  isAuthoritativeTailResponse,
  isConversationBoundary,
  isSameLeadLane,
  joinHandoffSegments,
  leadPredecessorLinkOf,
  MAX_CHAIN_LENGTH,
  MAX_INITIAL_EMPTY_HOPS,
  sameTimelineCursor,
  segmentHasRealConversation,
  shouldFetchPredecessor,
  shouldShowPredecessorSegments,
  timelinePageError,
} from ${JSON.stringify(new URL("../src/oneChatHandoff.ts", import.meta.url).href)};
import {
  boundGapWindow,
  calcMissedSeqs,
  coalesceReplies,
  hasMoreOf,
  joinPages,
  markTurnBoundary,
  MAX_TIMELINE_ENTRIES,
  maxEntrySeq,
  mergeLiveItem,
  mergeTailPage,
  sameGapAnchor,
  syncNeeded,
  trimOldestEntries,
} from ${JSON.stringify(new URL("../src/timelineFilter.ts", import.meta.url).href)};
import { createRefreshScheduler } from ${JSON.stringify(new URL("../src/timelineRefresh.ts", import.meta.url).href)};
import { hasOwnerReadableMessage } from ${JSON.stringify(new URL("../src/oneChatBackstage.ts", import.meta.url).href)};

let __hooks = null;
const __setHooks = (h) => { __hooks = h; };
const useState = (init) => __hooks.useState(init);
const useRef = (init) => __hooks.useRef(init);
const useEffect = (fn, deps) => __hooks.useEffect(fn, deps);
const useMemo = (fn, deps) => __hooks.useMemo(fn, deps);
const useCallback = (fn, deps) => __hooks.useCallback(fn, deps);

let __deps = null;
const __setDeps = (d) => { __deps = d; };
const DEMO = false;
const demoTimeline = () => [];
const isRunnerId = (id) => Boolean(__deps.isRunnerId?.(id));
class RunnerRejectedError extends Error {}
const agentRef = (id) => __deps.agentRef(id);
const runnerFetchAgent = (id) => __deps.runnerFetchAgent(id);
const runnerFetchTimeline = (id, opts) => __deps.runnerFetchTimeline(id, opts);
const getPaseoState = () => __deps.getPaseoState?.() ?? { agents: new Map(), archivedAgents: new Map() };
const noteAgentSeq = () => {};
const noteTimelineOffers = () => {};
const refreshDismissedCards = () => Promise.resolve();
const perfEndPainted = () => {};
const perfSendEvent = () => {};

${stripped}

export { __setHooks, __setDeps };
`;
  const mod = await import(`data:text/javascript,${encodeURIComponent(moduleSource)}`);

  const depsEqual = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

  function mount(initialArgs, deps) {
    mod.__setDeps(deps);
    const states = [];
    const refs = [];
    const memos = [];
    const effects = [];
    let si = 0;
    let ri = 0;
    let mi = 0;
    let ei = 0;
    let dirty = false;
    let unmounted = false;
    let latestArgs = initialArgs;
    let latestResult = null;
    const pendingEffects = [];

    const hooks = {
      useState(init) {
        const idx = si++;
        if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
        const setState = (next) => {
          if (unmounted) return;
          const prev = states[idx];
          const val = typeof next === "function" ? next(prev) : next;
          if (!Object.is(val, prev)) {
            states[idx] = val;
            dirty = true;
          }
        };
        return [states[idx], setState];
      },
      useRef(init) {
        const idx = ri++;
        if (!(idx in refs)) refs[idx] = { current: init };
        return refs[idx];
      },
      useMemo(fn, deps) {
        const idx = mi++;
        const prev = memos[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          memos[idx] = { value: fn(), deps };
        }
        return memos[idx].value;
      },
      useCallback(fn, deps) {
        return hooks.useMemo(() => fn, deps);
      },
      useEffect(fn, deps) {
        const idx = ei++;
        const prev = effects[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          const entry = { deps, cleanup: prev?.cleanup };
          effects[idx] = entry;
          pendingEffects.push({ entry, fn });
        }
      },
    };

    const renderOnce = () => {
      mod.__setHooks(hooks);
      mod.__setDeps(deps);
      si = 0; ri = 0; mi = 0; ei = 0;
      dirty = false;
      latestResult = mod.useTimeline(...latestArgs);
    };

    const flush = async (maxRenders = 32) => {
      for (let i = 0; i < maxRenders; i++) {
        renderOnce();
        while (pendingEffects.length > 0) {
          const { entry, fn } = pendingEffects.shift();
          entry.cleanup?.();
          const cleanup = fn();
          entry.cleanup = typeof cleanup === "function" ? cleanup : undefined;
        }
        await Promise.resolve();
        await new Promise((r) => setImmediate(r));
        if (dirty) continue;
        if (pendingEffects.length === 0) {
          renderOnce();
          if (!dirty && pendingEffects.length === 0) break;
        }
      }
      return latestResult;
    };

    const update = async (nextArgs) => {
      latestArgs = nextArgs;
      return flush();
    };

    const unmount = () => {
      unmounted = true;
      for (const eff of effects) eff?.cleanup?.();
      effects.length = 0;
    };

    return {
      flush,
      update,
      unmount,
      get result() { return latestResult; },
    };
  }

  return { mount };
}

test("useTimeline stitches the predecessor's tail ahead of the current entries", async (t) => {
  assert.match(timelineSrc, /export function useTimeline\(agentId: string, status: string, active = true, predecessorId\?: string, switchLabel\?: string\)/);
  assert.match(timelineSrc, /type: "provider_switch"/);
  assert.match(timelineSrc, /seqStart: -1/);
  assert.match(timelineSrc, /direction: "tail", limit: 40, projection: "projected"/);
  assert.match(timelineSrc, /data-testid="tl-provider-switch-row"/);
  assert.match(timelineSrc, /Switched to \{it\.label \|\| "new provider"\}/);

  const harness = await loadUseTimelineHarness(t);
  if (!harness) return;

  const expectedKeys = [
    "entries",
    "error",
    "fillGap",
    "fillingGap",
    "gapError",
    "hasMore",
    "loadMore",
    "loaded",
    "loadingMore",
  ];

  const makeMockDeps = (refetchImpl, beforeImpl) => {
    const calls = [];
    const deps = {
      calls,
      agentRef(id) {
        return {
          timeline: {
            refetch: (opts) => {
              calls.push({ id, opts });
              return refetchImpl(id, opts);
            },
            subscribe: () => () => {},
          },
        };
      },
      runnerFetchTimeline: (id, opts) => {
        calls.push({ id, kind: "before", opts });
        return beforeImpl(id, opts);
      },
    };
    return deps;
  };

  // 1. Happy path: predecessor tail stitched ahead of provider_switch divider and current entries, plus full public return contract.
  {
    const deps = makeMockDeps(async (id) => {
      if (id === "cur-1") {
        return { entries: [{ item: { type: "assistant_message", text: "after switch" }, seqStart: 1 }], hasOlder: false };
      }
      if (id === "pred-1") {
        return { entries: [{ item: { type: "user_message", text: "before switch" }, seqStart: 0 }], hasOlder: false };
      }
      throw new Error(`unexpected agent ${id}`);
    });
    const inst = harness.mount(["cur-1", "idle", true, "pred-1", "◆ Gemini"], deps);
    try {
      const res = await inst.flush();
      assert.deepEqual(Object.keys(res).sort(), expectedKeys);
      assert.equal(res.loaded, true);
      assert.equal(res.error, null);
      assert.equal(res.hasMore, false);
      assert.equal(res.loadingMore, false);
      assert.equal(res.fillingGap, false);
      assert.equal(res.gapError, null);
      assert.equal(typeof res.loadMore, "function");
      assert.equal(typeof res.fillGap, "function");
      assert.deepEqual(
        deps.calls.find((c) => c.id === "pred-1")?.opts,
        { direction: "tail", limit: 40, projection: "projected" },
      );
      assert.deepEqual(
        res.entries.map((e) => ({ type: e.item.type, text: e.item.text, label: e.item.label, seqStart: e.seqStart, sourceAgentId: e.sourceAgentId })),
        [
          { type: "user_message", text: "before switch", label: undefined, seqStart: 0, sourceAgentId: "pred-1" },
          { type: "provider_switch", text: undefined, label: "◆ Gemini", seqStart: -1, sourceAgentId: undefined },
          { type: "assistant_message", text: "after switch", label: undefined, seqStart: 1, sourceAgentId: undefined },
        ],
      );

      // Default divider label when switchLabel is omitted.
      const defaultLabelRes = await inst.update(["cur-1", "idle", true, "pred-1", undefined]);
      assert.equal(defaultLabelRes.entries[1].item.type, "provider_switch");
      assert.equal(defaultLabelRes.entries[1].item.label, "new provider");
    } finally {
      inst.unmount();
    }
  }

  // 2. Legacy predecessor fetch error surfaces through public `error` (visibleError) and enables retry via hasMore/loadMore.
  {
    let predAttempts = 0;
    const deps = makeMockDeps(async (id) => {
      if (id === "cur-2") {
        return { entries: [{ item: { type: "assistant_message", text: "hello" }, seqStart: 1 }], hasOlder: false };
      }
      predAttempts += 1;
      if (predAttempts === 1) throw new Error("pred boom");
      return { entries: [{ item: { type: "user_message", text: "recovered pred" }, seqStart: 0 }], hasOlder: false };
    });
    const inst = harness.mount(["cur-2", "idle", true, "pred-2", "◆ Codex"], deps);
    try {
      const failed = await inst.flush();
      assert.deepEqual(Object.keys(failed).sort(), expectedKeys);
      assert.equal(failed.loaded, true);
      assert.equal(failed.error, "Failed to load previous session: pred boom");
      assert.equal(failed.hasMore, true);

      await failed.loadMore();
      const recovered = await inst.flush();
      assert.equal(recovered.error, null);
      assert.equal(recovered.hasMore, false);
      assert.equal(recovered.entries[0].item.text, "recovered pred");
      assert.equal(recovered.entries[1].item.type, "provider_switch");
      assert.equal(recovered.entries[1].item.label, "◆ Codex");
    } finally {
      inst.unmount();
    }
  }

  // 3. Incomplete tail blocks predecessor splicing, surfaces olderError while hasMore is true, and hides stale olderError once hasMore becomes false.
  {
    let tailHasOlder = true;
    const deps = makeMockDeps(
      async (id) => {
        if (id === "cur-3") {
          return {
            entries: [{ item: { type: "assistant_message", text: "tail" }, seqStart: 50 }],
            startCursor: { epoch: "ep-1", seq: 50 },
            hasOlder: tailHasOlder,
          };
        }
        throw new Error("predecessor must not be fetched while current tail hasOlder");
      },
      async () => {
        throw new Error("older boom");
      },
    );
    const inst = harness.mount(["cur-3", "running", true, "pred-3", "◆ Gemini"], deps);
    try {
      const initial = await inst.flush();
      assert.equal(initial.hasMore, true);
      assert.equal(initial.error, null);
      assert.equal(initial.entries.length, 1);
      assert.equal(deps.calls.some((c) => c.id === "pred-3"), false);

      await initial.loadMore();
      const withOlderErr = await inst.flush();
      assert.equal(withOlderErr.hasMore, true);
      assert.equal(withOlderErr.error, "Failed to load older messages: older boom");

      // Status transition triggers tail refetch without clearing olderError; visibleError hides it once totalHasMore is false.
      tailHasOlder = false;
      const tailShortened = await inst.update(["cur-3", "idle", true, undefined, undefined]);
      assert.equal(tailShortened.hasMore, false);
      assert.equal(tailShortened.error, null);
    } finally {
      inst.unmount();
    }
  }

  // 4. Primary tail fetch failure surfaces directly through public `error` (visibleError).
  {
    const deps = makeMockDeps(async () => {
      throw new Error("tail boom");
    });
    const inst = harness.mount(["cur-4", "idle", true], deps);
    try {
      const res = await inst.flush();
      assert.deepEqual(Object.keys(res).sort(), expectedKeys);
      assert.equal(res.loaded, true);
      assert.match(res.error ?? "", /tail boom/);
    } finally {
      inst.unmount();
    }
  }
});

test("the provider_switch divider stays visible in the text filter", () => {
  assert.equal(matchesFilter({ type: "provider_switch", label: "◆ Gemini" }, "text"), true);
  assert.equal(matchesFilter({ type: "user_message", text: "hi" }, "text"), true);
  assert.equal(matchesFilter({ type: "tool_call" }, "text"), false);
});
