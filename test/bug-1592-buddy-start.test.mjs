import "./setup/hermetic.mjs";
import { COORDINATOR_PROFILES, COORDINATOR_PROVIDERS } from "../server/coordinator-profiles.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = resolve(ROOT_DIR, "src");

// Profile names are registry-derived, not pinned to a model label.
const profileNameFor = (role, provider) => COORDINATOR_PROFILES.find((p) => p.role === role && p.provider === provider)?.name;
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const chip = (name) => new RegExp(`data-testid="new-squad-profile-${escapeRegex(name)}"`);

let mockRemote = false;
const spinUpCalls = [];
const toastCalls = [];
let nextSpinUpError = null;

globalThis.__vsTestMocks = {
  profiles: { profiles: COORDINATOR_PROFILES, providers: COORDINATOR_PROVIDERS.map(p => ({ ...p, disabled: p.id === "claude" })) },
  isRemote: () => mockRemote,
  spinUpPin: async (pin, profile) => {
    spinUpCalls.push({ pin, profile });
    if (nextSpinUpError) throw nextSpinUpError;
    return "agent-bs-1";
  },
  showPinToast: (msg) => {
    toastCalls.push(msg);
  },
};

const reactUrl = import.meta.resolve("react");

function transpileTsx(filename, source) {
  const { code } = transformSync(filename, source, {
    lang: "tsx",
    jsx: { runtime: "classic" },
  });
  return `import React from ${JSON.stringify(reactUrl)};\n` + code.replace(/from\s+["']react["']/g, `from ${JSON.stringify(reactUrl)}`);
}

function stubModuleFor(specifier) {
  if (specifier === "./remoteSession") {
    return [
      "export const isRemote = () => globalThis.__vsTestMocks.isRemote();",
      "export const clearSession = () => {};",
      "export const isAndroidUserAgent = () => false;",
    ].join("\n");
  }
  if (specifier === "./profiles") {
    return [
      "export const useProfiles = () => globalThis.__vsTestMocks.profiles;",
      "export const findProfile = () => undefined;",
      "export const getProfiles = () => [];",
    ].join("\n");
  }
  if (specifier === "./TeamActions") {
    return [
      `import React from ${JSON.stringify(reactUrl)};`,
      "export const Modal = ({ title, footer, children }) => React.createElement('div', { 'data-testid': 'modal', 'data-title': title }, children, footer);",
      "export const AddBuddyModal = () => null;",
      "export const NewAgentModal = () => null;",
      "export const ProfileImportModal = () => null;",
      "export const useProfiles = () => ({ profiles: [] });",
    ].join("\n");
  }
  if (specifier === "./paseo") {
    return [
      "export const DEMO = false;",
      "export const getPaseoState = () => ({ conn: 'connected', agents: new Map() });",
      "export const subscribePaseo = () => () => {};",
      "export const usePaseo = () => ({ conn: 'connected', agents: new Map() });",
      "export const archiveAgent = async () => {};",
      "export const archiveWorkspace = async () => {};",
      "export const detachAgent = async () => {};",
      "export const loadArchived = async () => [];",
      "export const retireAgent = async () => {};",
      "export const sendMessage = async () => {};",
      "export const spawnTeamAgent = async () => ({ id: 'ag' });",
      "export const updateAgent = async () => {};",
      "export const upsertLocalAgent = () => {};",
    ].join("\n");
  }
  if (specifier === "./IdeaInbox") {
    return "export const parkIdeasInInbox = async () => {};";
  }
  if (specifier === "./PinGrid") {
    return "export const openPin = async () => 'ag'; export const FullToggle = () => null; export const PinGrid = () => null; export const QuickBugsChip = () => null; export const QuickWorkflowsChip = () => null; export const SidebarPins = () => null; export const SquadsHome = () => null; export const setFullView = () => {}; export const useFullView = () => false;";
  }
  if (specifier === "./ui") {
    return "export const derived = () => ({ views: [] }); export const subscribeTree = () => () => {}; export const selectAgent = () => {};";
  }
  return "export {};";
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("./") && context.parentURL?.startsWith(pathToFileURL(SRC_DIR).href)) {
      const mocked = new Set(["./remoteSession", "./profiles", "./TeamActions", "./paseo", "./IdeaInbox", "./PinGrid", "./ui"]);
      if (mocked.has(specifier)) {
        return { url: `data:text/javascript,${encodeURIComponent(stubModuleFor(specifier))}`, shortCircuit: true };
      }
      const parentDir = dirname(fileURLToPath(context.parentURL));
      const tsCandidate = resolve(parentDir, `${specifier}.ts`);
      if (fs.existsSync(tsCandidate)) {
        return nextResolve(pathToFileURL(tsCandidate).href, context);
      }
      const tsxCandidate = resolve(parentDir, `${specifier}.tsx`);
      if (fs.existsSync(tsxCandidate)) {
        return nextResolve(pathToFileURL(tsxCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith(pathToFileURL(SRC_DIR).href) && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      if (filePath.endsWith("NewSquadModal.tsx")) {
        const src = fs.readFileSync(filePath, "utf8");
        return { format: "module", source: transpileTsx(filePath, src), shortCircuit: true };
      }
      if (filePath.endsWith("App.tsx")) {
        const src = fs.readFileSync(filePath, "utf8");
        const fnMatch = /export function handleNewSquadCreated\([\s\S]*?\n\}/.exec(src);
        assert.ok(fnMatch, "handleNewSquadCreated must be exported from src/App.tsx");
        const minimal = [
          "const spinUpPin = (...args) => globalThis.__vsTestMocks.spinUpPin(...args);",
          "const showPinToast = (...args) => globalThis.__vsTestMocks.showPinToast(...args);",
          fnMatch[0],
        ].join("\n");
        return { format: "module", source: transpileTsx(filePath, minimal), shortCircuit: true };
      }
      return { format: "module", source: "export {};", shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { NewSquadModal, buildNewSquadCreation } = await import("../src/NewSquadModal.tsx");
const { handleNewSquadCreated } = await import("../src/App.tsx");
const { createSpinOffPins, resetPinStartFailLog } = await import("../src/pinActions.ts");

describe("A1: NewSquadModal local & remote startBuddy + App.tsx auto-start wiring (idea-1592)", () => {
  test("local mode with startBuddy=true passes non-null pin with selectedProfile on pin.lane.lastProfile", () => {
    const { newTeam, pin } = buildNewSquadCreation({
      teamId: "team-alpha",
      squadName: "Alpha",
      finalPath: "/home/you/projects/alpha",
      existingTeams: [],
      remote: false,
      github: false,
      startBuddy: true,
      selectedProfile: "Brainstorm",
    });
    assert.ok(pin, "expected non-null pin when startBuddy is true");
    assert.equal(pin.squad, newTeam);
    assert.equal(pin.lane.id, newTeam.lanes[0].id);
    assert.equal(pin.lane.lastProfile, "Brainstorm");
    assert.equal(newTeam.lanes[0].lastProfile, "Brainstorm");
    assert.deepEqual(newTeam.paths, ["alpha", "/home/you/projects/alpha"]);
  });

  test("local mode with startBuddy=false passes null pin and omits lastProfile", () => {
    const { newTeam, pin } = buildNewSquadCreation({
      teamId: "team-alpha",
      squadName: "Alpha",
      finalPath: "/home/you/projects/alpha",
      existingTeams: [],
      remote: false,
      github: false,
      startBuddy: false,
      selectedProfile: "Brainstorm",
    });
    assert.equal(pin, null);
    assert.equal(newTeam.lanes[0].lastProfile, undefined);
  });

  test("remote Local folder mode with startBuddy=true builds non-null pin with selectedProfile while saved newTeam omits stripped fields", () => {
    const { newTeam, pin } = buildNewSquadCreation({
      teamId: "team-remote",
      squadName: "Remote App",
      finalPath: "",
      existingTeams: [],
      remote: true,
      github: false,
      startBuddy: true,
      selectedProfile: "Brainstorm",
    });
    // Saved remote payload must NOT re-introduce stripped fields
    assert.equal("paths" in newTeam, false, "saved remote newTeam must omit paths");
    assert.equal("path" in newTeam, false, "saved remote newTeam must omit path");
    for (const lane of newTeam.lanes) {
      assert.equal("paths" in lane, false, `lane ${lane.id} must omit paths`);
      assert.equal("path" in lane, false, `lane ${lane.id} must omit path`);
      assert.equal("lastProfile" in lane, false, `lane ${lane.id} must omit lastProfile in saved remote payload`);
    }
    // In-memory pin passed to onCreated has selectedProfile on pin.lane without mutating newTeam
    assert.ok(pin, "expected non-null pin in remote mode when startBuddy is true");
    assert.equal(pin.squad, newTeam);
    assert.equal(pin.lane.id, newTeam.lanes[0].id);
    assert.equal(pin.lane.lastProfile, "Brainstorm");
    assert.notEqual(pin.lane, newTeam.lanes[0]);
  });

  test("remote From GitHub mode with startBuddy=true keeps clone paths, omits lastProfile from saved newTeam, and sets pin.lane.lastProfile", () => {
    const { newTeam, pin } = buildNewSquadCreation({
      teamId: "team-gh",
      squadName: "Repo App",
      finalPath: "/home/host/projects/repo-app",
      existingTeams: [],
      remote: true,
      github: true,
      startBuddy: true,
      selectedProfile: "Brainstorm",
    });
    assert.deepEqual(newTeam.paths, ["repo-app", "/home/host/projects/repo-app"]);
    assert.equal("lastProfile" in newTeam.lanes[0], false, "saved remote clone lane must still omit lastProfile");
    assert.ok(pin);
    assert.equal(pin.lane.lastProfile, "Brainstorm");
  });

  test("remote mode with startBuddy=false passes null pin and still omits stripped fields", () => {
    const { newTeam, pin } = buildNewSquadCreation({
      teamId: "team-remote-quiet",
      squadName: "Quiet App",
      finalPath: "",
      existingTeams: [],
      remote: true,
      github: false,
      startBuddy: false,
      selectedProfile: "Brainstorm",
    });
    assert.equal(pin, null);
    assert.equal("paths" in newTeam, false);
    for (const lane of newTeam.lanes) {
      assert.equal("lastProfile" in lane, false);
    }
  });

  test("NewSquadModal renders Start a Buddy checkbox and profile chips in both local and remote modes", () => {
    mockRemote = false;
    const defaultBuddy = COORDINATOR_PROFILES.find((p) => p.role === "brainstorm").name;
    const codexBuddy = profileNameFor("brainstorm", "codex");
    const openCodeBuddy = profileNameFor("brainstorm", "opencode");
    const claudeBuddy = profileNameFor("brainstorm", "claude");
    const localHtml = renderToStaticMarkup(React.createElement(NewSquadModal, { onClose: () => {}, onCreated: () => {} }));
    assert.match(localHtml, /data-testid="new-squad-start-buddy"/);
    assert.match(localHtml, /data-testid="new-squad-profile-chips"/);
    assert.match(localHtml, new RegExp(`${chip(defaultBuddy).source}[^>]*aria-pressed="true"`));

    assert.match(localHtml, chip(codexBuddy));
    assert.match(localHtml, new RegExp(`${chip(openCodeBuddy).source}[^>]*>OpenCode<\\/button>`));
    assert.match(localHtml, new RegExp(`${chip(claudeBuddy).source}[^>]*title="Claude is turned off\\. Turn it back on in Settings\\."`));
    assert.match(localHtml, new RegExp(`${chip(claudeBuddy).source}[^>]*disabled=""[^>]*aria-pressed="false"[^>]*>Claude<small> off`));
    const buddyProviders = COORDINATOR_PROVIDERS.filter(p => profileNameFor("brainstorm", p.id));
    assert.equal((localHtml.match(/data-testid="new-squad-profile-Brainstorm/g) ?? []).length, buddyProviders.length);
    assert.doesNotMatch(localHtml, chip("Brainstorm - Grok Build"));
    mockRemote = true;
    try {
      const remoteHtml = renderToStaticMarkup(React.createElement(NewSquadModal, { onClose: () => {}, onCreated: () => {} }));
      assert.match(remoteHtml, /data-testid="new-squad-remote-note"/);
      assert.match(remoteHtml, /data-testid="new-squad-start-buddy"/);
      assert.match(remoteHtml, /data-testid="new-squad-profile-chips"/);
      assert.match(remoteHtml, chip(defaultBuddy));
    } finally {
      mockRemote = false;
    }
  });

  test("App.tsx wires NewSquadModal onCreated to handleNewSquadCreated, invoking spinUpPin(pin, pin.lane.lastProfile) when pin is non-null", async () => {
    const appSrc = fs.readFileSync(resolve(ROOT_DIR, "src/App.tsx"), "utf8");
    assert.match(
      appSrc,
      /<NewSquadModal[\s\S]*?onCreated=\{\(newTeamId,\s*pin\)\s*=>\s*handleNewSquadCreated\(newTeamId,\s*pin,/,
    );

    spinUpCalls.length = 0;
    toastCalls.length = 0;
    nextSpinUpError = null;
    const events = [];

    const { pin } = buildNewSquadCreation({
      teamId: "team-spin",
      squadName: "Spin App",
      finalPath: "/home/you/projects/spin-app",
      existingTeams: [],
      remote: false,
      github: false,
      startBuddy: true,
      selectedProfile: "Brainstorm",
    });

    handleNewSquadCreated("team-spin", pin, {
      closeModal: () => events.push("closed"),
      selectTeam: (id) => events.push(`team:${id}`),
    });
    assert.deepEqual(events, ["closed", "team:team-spin"]);
    assert.equal(spinUpCalls.length, 1);
    assert.equal(spinUpCalls[0].pin, pin);
    assert.equal(spinUpCalls[0].profile, "Brainstorm");
    assert.equal(toastCalls.length, 0);

    // Null pin: does not call spinUpPin
    handleNewSquadCreated("team-nospin", null, {
      closeModal: () => events.push("closed-2"),
      selectTeam: (id) => events.push(`team:${id}`),
    });
    assert.equal(spinUpCalls.length, 1);

    // Rejected spinUpPin: caught cleanly and surfaced via showPinToast
    nextSpinUpError = new Error("buddy cap reached");
    try {
      handleNewSquadCreated("team-spin", pin, {
        closeModal: () => {},
        selectTeam: () => {},
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(toastCalls.length, 1);
      assert.match(toastCalls[0], /Spin App.*Buddy did not start.*buddy cap reached/);
    } finally {
      nextSpinUpError = null;
    }
  });
});

function deferred() {
  let resolveFn;
  let rejectFn;
  const promise = new Promise((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

describe("A3: createSpinOffPins awaits openPin settlement + SpinOffCard doc comment (idea-1592)", () => {
  test("launches openPin in parallel and does not resolve until all openPin calls settle", async () => {
    resetPinStartFailLog();
    let registry = [{ id: "squad-spin", name: "Squad Spin", paths: [], lanes: [] }];
    const restarts = new Map();
    const restartOrder = [];

    const doFetch = async (url, init) => {
      if (url === "/__vibesquad/brainstorm-summary") {
        return { ok: true, status: 200, json: async () => ({ ok: true, revision: "rev-1" }) };
      }
      if (url === "/__vibesquad/brainstorm-restart") {
        const body = JSON.parse(init.body);
        restartOrder.push(body.laneId);
        const d = deferred();
        restarts.set(body.laneId, d);
        return d.promise;
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    let settled = false;
    const runPromise = createSpinOffPins(
      "spin-1592-parallel",
      "squad-spin",
      [
        { name: "Alpha", brief: "alpha brief" },
        { name: "Beta", brief: "beta brief" },
        { name: "Gamma", brief: "gamma brief" },
      ],
      {
        fetch: doFetch,
        logFetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        getTeams: () => registry,
        saveTeams: async (updater) => {
          registry = typeof updater === "function" ? updater(registry) : updater;
        },
        agents: new Map(),
        onSpawned: () => {},
      },
    ).then((res) => {
      settled = true;
      return res;
    });

    // Wait for createPin loop to finish launching all 3 openPin calls in parallel
    for (let i = 0; i < 20 && restarts.size < 3; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.deepEqual(restartOrder, ["alpha", "beta", "gamma"], "all 3 openPin calls launched in parallel before any settled");
    assert.equal(settled, false, "createSpinOffPins must not resolve before openPin calls settle");

    // Concurrent call with same key while Buddy starts are still settling returns null
    const duplicate = await createSpinOffPins("spin-1592-parallel", "squad-spin", [{ name: "Alpha", brief: "alpha brief" }], {
      getTeams: () => registry,
    });
    assert.equal(duplicate, null);

    // Resolve first two openPin calls: batch must STILL remain pending
    restarts.get("alpha").resolve({ ok: true, status: 200, json: async () => ({ ok: true, newAgentId: "bs-alpha" }) });
    restarts.get("beta").resolve({ ok: true, status: 200, json: async () => ({ ok: true, newAgentId: "bs-beta" }) });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(settled, false, "createSpinOffPins must still wait for the 3rd openPin call");

    // Resolve final openPin call: now createSpinOffPins settles
    restarts.get("gamma").resolve({ ok: true, status: 200, json: async () => ({ ok: true, newAgentId: "bs-gamma" }) });
    const results = await runPromise;
    assert.equal(settled, true);
    assert.equal(results?.length, 3);
    assert.ok(results?.every((r) => r.pin));
  });

  test("a rejected openPin invokes onBuddyStartFailed before resolving and does not reject createSpinOffPins", async () => {
    resetPinStartFailLog();
    let registry = [{ id: "squad-spin-err", name: "Squad Err", paths: [], lanes: [] }];
    const restarts = new Map();
    const failed = [];
    const loggedErrors = [];

    const origConsoleError = console.error;
    console.error = (...args) => loggedErrors.push(args.map(String).join(" "));
    try {
      const runPromise = createSpinOffPins(
        "spin-1592-partial-reject",
        "squad-spin-err",
        [
          { name: "Good Lane", brief: "works" },
          { name: "Capped Lane", brief: "capped" },
        ],
        {
          fetch: async (url, init) => {
            if (url === "/__vibesquad/brainstorm-summary") {
              return { ok: true, status: 200, json: async () => ({ ok: true, revision: "rev-1" }) };
            }
            if (url === "/__vibesquad/brainstorm-restart") {
              const body = JSON.parse(init.body);
              const d = deferred();
              restarts.set(body.laneId, d);
              return d.promise;
            }
            return { ok: true, status: 200, json: async () => ({}) };
          },
          logFetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
          getTeams: () => registry,
          saveTeams: async (updater) => {
            registry = typeof updater === "function" ? updater(registry) : updater;
          },
          agents: new Map(),
          onSpawned: () => {},
          onBuddyStartFailed: (pin, err) => {
            failed.push([pin.lane.id, err instanceof Error ? err.message : String(err)]);
          },
        },
      );

      for (let i = 0; i < 20 && restarts.size < 2; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(restarts.size, 2);

      restarts.get("good-lane").resolve({ ok: true, status: 200, json: async () => ({ ok: true, newAgentId: "bs-good" }) });
      restarts.get("capped-lane").resolve({ ok: false, status: 429, json: async () => ({ ok: false, error: "buddy cap reached" }) });

      const results = await runPromise;
      // Immediately upon resolution (no extra sleep), onBuddyStartFailed has already run and both pins succeeded
      assert.equal(results?.length, 2);
      assert.ok(results?.every((r) => r.pin));
      assert.deepEqual(failed, [["capped-lane", "buddy cap reached"]]);
      assert.ok(loggedErrors.some((line) => line.includes("spin-off: capped-lane pinned but its Buddy did not start")));
    } finally {
      console.error = origConsoleError;
    }
  });

  test("PinIdeas.tsx SpinOffCard doc comment reflects starting each lane's Brainstorm Buddy", () => {
    const pinIdeasSrc = fs.readFileSync(resolve(ROOT_DIR, "src/PinIdeas.tsx"), "utf8");
    assert.doesNotMatch(pinIdeasSrc, /no Buddies start/i);
    assert.match(pinIdeasSrc, /starts each lane's Brainstorm Buddy[\s\S]{0,40}export function SpinOffCard/);
  });
});
