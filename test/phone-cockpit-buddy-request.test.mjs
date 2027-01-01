// Regression tests for rn-4d5960384b0c M7:
// Previously handled module-level Buddy requests must never clear an open worker chat or utility tab
// on project change, entering/exiting One Chat, or remounting PhoneCockpit.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Children, isValidElement } from "react";
import { transformSync } from "rolldown/utils";
import {
  getBuddyRequest,
  openBuddy,
  resetBuddyRequest,
} from "../src/phoneCockpitLogic.ts";
import { loadRegistry, registryFaults, resolveLane } from "../server/registry-resolve.mjs";
import { validateTeamsBody } from "../server/teams-file.mjs";

const moduleUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;

// Resolve the real phoneCockpitLogic.ts path so PhoneCockpit shares the exact same external store.
const logicUrl = new URL("../src/phoneCockpitLogic.ts", import.meta.url).href;

const pcSource = readFileSync(new URL("../src/PhoneCockpit.tsx", import.meta.url), "utf8");
const { code: pcCode } = transformSync("PhoneCockpit.tsx", pcSource, { lang: "tsx", jsx: { runtime: "automatic" } });

const namedImports = new Map();
for (const m of pcCode.matchAll(/import\s+\{([^}]+)\}\s+from\s+"([^"]+)"/g)) {
  const set = namedImports.get(m[2]) ?? new Set();
  for (const part of m[1].split(",")) {
    const name = part.trim().split(/\s+as\s+/)[0].trim();
    if (name) set.add(name);
  }
  namedImports.set(m[2], set);
}

const makeStubUrl = (spec) => {
  const names = [...(namedImports.get(spec) ?? [])];
  const exports = names.map((name) => {
    if (name === "useCockpitAttention") return `export const ${name} = () => ({ canDecide: true, now: 0, counts: {}, total: 0, observers: null });`;
    if (name === "useDecisionScope") return `export const ${name} = () => ({ visibleIds: new Set() });`;
    if (name === "useProposalCounts") return `export const ${name} = () => ({});`;
    if (name === "useProposalStatus") return `export const ${name} = () => "ok";`;
    if (
      name === "useOwnerActionItems" || name === "useOpenDecisions" || name === "needsYouRows" ||
      name === "blockedWorkNeeds" || name === "heldWorkNeeds" || name === "filterAwakeViews" ||
      name === "orderViews" || name === "coordinatorProviderRows" || name === "coordinatorSwitchChoices" ||
      name === "providerSwitchOptions"
    ) return `export const ${name} = () => [];`;
    if (name === "useSchedulerStatus") return `export const ${name} = () => ({ status: null, error: false, refresh: () => {} });`;
    if (name === "useProfiles") return `export const ${name} = () => ({});`;
    if (name === "usePref") return `export const ${name} = () => ["boring"];`;
    if (name === "readShell") return `export const ${name} = () => globalThis.pcBuddyShellMode ?? "v2";`;
    if (name === "useSkin") return `export const ${name} = () => Boolean(globalThis.pcBuddySkinOn);`;
    if (name === "PHONE_PROJECT_SORT_OPTIONS") return `export const ${name} = [];`;
    if (name === "groupPhoneViews") return `export const ${name} = (views) => ({ activeViews: views, folderGroups: [] });`;
    if (name === "phoneProjectNeedsCount") return `export const ${name} = () => 0;`;
    if (name === "canMove") return `export const ${name} = () => false;`;
    if (name === "knownFolderNames") return `export const ${name} = () => [];`;
    if (name === "navigateFromPhoneLayers") return `export const ${name} = (fn) => fn(false);`;
    if (name === "PhoneMockChatFrame") return `export function ${name}({ children }) { return children; }`;
    if (name === "skyZonesFor") return `export const ${name} = (v) => ({ hub: null, overlord: { member: v?.members?.find((m) => m.kind === "lead" && m.laneId === v.team.id) ?? null }, riffbot: { member: null } });`;
    if (name === "UNASSIGNED") return `export const ${name} = { id: "unassigned" };`;
    if (name === "NO_ACTIVE_PROVIDERS") return `export const ${name} = "none";`;
    if (name === "OPEN_DECIDE_EVENT") return `export const ${name} = "open-decide";`;
    if (name === "PhoneProposalApprovalContext") return `export const ${name} = { Provider: ({ children }) => children };`;
    if (name === "ShellV2PhoneTabs") return `export function ${name}(props) { return null; }`;
    if (name === "ShellV2PhoneHome") return `export function ${name}(props) { return null; }`;
    if (name === "ShellV2PhoneTry") return `export function ${name}(props) { return null; }`;
    if (name === "PhoneTimeline") return `export function ${name}(props) { return null; }`;
    if (name === "AgentDrawer") return `export function ${name}(props) { return null; }`;
    if (name === "cleanTitle") return `export const ${name} = (s) => s || "";`;
    if (name === "isAndroidUserAgent") return `export const ${name} = () => false;`;
    if (name === "getDeviceRole") return `export const ${name} = () => "owner";`;
    if (name === "getLocalReadOnly") return `export const ${name} = () => false;`;
    if (name === "useDeviceRole") return `export const ${name} = () => "owner";`;
    if (name === "useLocalReadOnly") return `export const ${name} = () => false;`;
    if (name === "useStorybookMissing") return `export const ${name} = () => true;`;
    if (name === "usePhoneQuotaWarnings") return `export const ${name} = () => 0;`;
    if (name === "usePhoneBackLayer") return `export const ${name} = () => {};`;
    if (name === "fetchReturnDigest") return `export const ${name} = () => Promise.resolve(null);`;
    if (name === "countToTry") return `export const ${name} = () => null;`;
    if (name === "isCountedAttention") return `export const ${name} = () => false;`;
    if (name === "resolveTabKind") return `export const ${name} = () => "agent";`;
    if (name === "featureTabId") return `export const ${name} = (k) => "feature:" + k;`;
    if (name === "withoutPhoneLayers") return `export const ${name} = (s) => s ? { ...s } : null;`;
    if (name === "gridPinsForSquad") return `export const ${name} = () => ({ pinned: [], done: [] });`;
    return `export const ${name} = (...args) => null;`;
  });
  return moduleUrl(exports.join("\n"));
};

const reactStubUrl = moduleUrl(`
  export const useState = (init) => {
    const h = globalThis.pcBuddyHooks;
    const slot = h.cursor++;
    if (!(slot in h.state)) h.state[slot] = typeof init === "function" ? init() : init;
    return [h.state[slot], (v) => {
      const next = typeof v === "function" ? v(h.state[slot]) : v;
      if (!Object.is(next, h.state[slot])) {
        h.state[slot] = next;
        h.dirty = true;
      }
    }];
  };
  export const useRef = (init) => {
    const [ref] = useState({ current: init });
    return ref;
  };
  export const useCallback = (fn) => fn;
  export const useMemo = (fn) => fn();
  export const useSyncExternalStore = (sub, snap) => {
    const h = globalThis.pcBuddyHooks;
    const [subState] = useState({ unsub: null });
    if (!subState.unsub && typeof sub === "function") {
      subState.unsub = sub(() => { h.dirty = true; });
      h.cleanups.push(() => { subState.unsub?.(); subState.unsub = null; });
    }
    return snap();
  };
  export const useLayoutEffect = () => {};
  export const useEffect = (fn, deps) => {
    const [eff] = useState({});
    const same = eff.deps && deps && eff.deps.length === deps.length && eff.deps.every((v, i) => Object.is(v, deps[i]));
    if (same) return;
    globalThis.pcBuddyHooks.effects.push(() => {
      eff.cleanup?.();
      Object.assign(eff, { deps, cleanup: fn() });
    });
  };
`);

const { PhoneCockpit } = await import(moduleUrl(
  pcCode.replace(/from\s+"([^"]+)"/g, (_, spec) => {
    if (spec === "react") return `from ${JSON.stringify(reactStubUrl)}`;
    if (spec === "./phoneCockpitLogic") return `from ${JSON.stringify(logicUrl)}`;
    if (spec.startsWith("react/")) return `from ${JSON.stringify(import.meta.resolve(spec))}`;
    return `from ${JSON.stringify(makeStubUrl(spec))}`;
  }),
));

function makeMember(id, teamId, laneId, kind, title = id) {
  return {
    agent: {
      id,
      title,
      status: "running",
      provider: "claude",
      labels: { team: teamId, lane: laneId, role: kind },
    },
    laneId,
    kind,
    agentType: kind,
    attention: null,
  };
}

function makeProject({ id, name, controller, bugsLaneId = null, extraLaneId = "ui", workerId = "w-1" }) {
  const overlord = makeMember(`ov-${id}`, id, id, "lead", `Overlord ${id}`);
  const uiBuddy = makeMember(`buddy-${id}-${extraLaneId}`, id, extraLaneId, "brainstorm", `@${extraLaneId}`);
  const worker = makeMember(workerId, id, extraLaneId, "worker", `Worker ${workerId}`);
  const bugsBuddy = bugsLaneId ? makeMember(`buddy-${id}-${bugsLaneId}`, id, bugsLaneId, "brainstorm", "Bugs") : null;
  const lanes = [
    { id, name: "Overlord", hub: true, state: "pinned" },
    { id: extraLaneId, name: extraLaneId, state: "pinned" },
    ...(bugsLaneId ? [{ id: bugsLaneId, name: "Bug Chaser", standing: true, hidden: false, state: "pinned" }] : []),
  ];
  const members = [overlord, uiBuddy, worker, ...(bugsBuddy ? [bugsBuddy] : [])];
  return {
    team: { id, name, color: "#fff", paths: [], lanes, ...(controller ? { controller } : {}) },
    members,
    lanes: [
      { lane: lanes[0], members: [overlord], brainstorm: null, lead: overlord, duplicateLeads: [], topicBrainstorms: [], duplicateBrainstorms: [] },
      { lane: lanes[1], members: [uiBuddy, worker], brainstorm: uiBuddy, lead: null, duplicateLeads: [], topicBrainstorms: [], duplicateBrainstorms: [] },
      ...(bugsLaneId
        ? [{ lane: lanes[2], members: [bugsBuddy], brainstorm: bugsBuddy, lead: null, duplicateLeads: [], topicBrainstorms: [], duplicateBrainstorms: [] }]
        : []),
    ],
  };
}

function findElement(tree, pred) {
  if (!isValidElement(tree)) return null;
  if (pred(tree)) return tree;
  for (const child of Children.toArray(tree.props?.children)) {
    const hit = findElement(child, pred);
    if (hit) return hit;
  }
  return null;
}

function createHarness(t, initialSearch = "") {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLoc = globalThis.location;
  const prevHist = globalThis.history;
  const prevFetch = globalThis.fetch;

  const locationObj = { pathname: "/", search: initialSearch, hash: "", href: `http://localhost/${initialSearch}` };
  const historyObj = {
    state: null,
    replaceState(state, _t, url) {
      this.state = state;
      if (url) {
        const u = new URL(String(url), "http://localhost");
        locationObj.pathname = u.pathname;
        locationObj.search = u.search;
        locationObj.hash = u.hash;
        locationObj.href = u.href;
      }
    },
    pushState(state, _t, url) {
      this.replaceState(state, _t, url);
    },
    back() {},
  };

  globalThis.document = {
    activeElement: null,
    body: {},
    documentElement: { style: { setProperty() {}, removeProperty() {} } },
    querySelector: () => null,
    getElementById: () => null,
  };
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 390,
    innerHeight: 844,
    location: locationObj,
    history: historyObj,
  };
  globalThis.location = locationObj;
  globalThis.history = historyObj;
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });

  let hooks = { cursor: 0, state: [], effects: [], cleanups: [], dirty: false };
  let lastProps = null;
  let lastTree = null;

  const flush = (props = lastProps) => {
    lastProps = props;
    for (let i = 0; i < 8; i++) {
      globalThis.pcBuddyHooks = hooks;
      hooks.cursor = 0;
      hooks.dirty = false;
      lastTree = PhoneCockpit(props);
      for (const eff of hooks.effects.splice(0)) eff();
      if (!hooks.dirty && hooks.effects.length === 0) break;
    }
    return lastTree;
  };

  const unmount = () => {
    for (const fn of hooks.cleanups.splice(0)) fn();
  };

  const remount = (props = lastProps) => {
    unmount();
    hooks = { cursor: 0, state: [], effects: [], cleanups: [], dirty: false };
    return flush(props);
  };

  t.after(() => {
    unmount();
    resetBuddyRequest();
    delete globalThis.pcBuddyHooks;
    delete globalThis.pcBuddyShellMode;
    delete globalThis.pcBuddySkinOn;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevLoc === undefined) delete globalThis.location; else globalThis.location = prevLoc;
    if (prevHist === undefined) delete globalThis.history; else globalThis.history = prevHist;
    if (prevFetch === undefined) delete globalThis.fetch; else globalThis.fetch = prevFetch;
  });

  return {
    flush,
    remount,
    unmount,
    tabs: () => findElement(lastTree, (el) => el.type?.name === "ShellV2PhoneTabs"),
    timeline: () => findElement(lastTree, (el) => el.type?.name === "PhoneTimeline"),
    root: () => findElement(lastTree, (el) => el.props?.["data-testid"] === "phone-cockpit"),
    drawer: () => findElement(lastTree, (el) => el.props?.className === "phone-drawer"),
    moreBtn: () => findElement(lastTree, (el) => el.props?.["data-testid"] === "phone-more"),
    squadPill: () => findElement(lastTree, (el) => el.props?.["data-testid"] === "phone-squad-pill"),
    squadOption: (teamId) => {
      const row = findElement(lastTree, (el) => el.props?.["data-testid"] === `phone-squad-row-${teamId}`);
      return findElement(row, (el) => el.props?.role === "option");
    },
    buddyTab: () => findElement(lastTree, (el) => el.props?.["data-testid"] === "phone-tab-buddy"),
    surface: () => findElement(lastTree, (el) => el.props?.["data-testid"] === "phone-cockpit")?.props["data-surface"],
    agentId: () => findElement(lastTree, (el) => el.props?.["data-testid"] === "phone-cockpit")?.props["data-agent-id"],
  };
}

const baseProps = (views, view, onSquad = () => {}) => ({
  views,
  view,
  onSquad,
  runnerConn: "up",
  onSuccessor: () => {},
  onHandoffCreated: () => {},
  onSpinUp: () => {},
  onSpinUpOverlord: () => {},
});

test("M7: handled Buddy request under One Chat never clears open worker chat on exit or project switch", (t) => {
  resetBuddyRequest();
  const h = createHarness(t);
  const projOneChat = makeProject({ id: "proj-a", name: "Project A", controller: "one-chat", bugsLaneId: "bug-chaser", workerId: "w-1" });
  const projClassic = makeProject({ id: "proj-a", name: "Project A", bugsLaneId: "bug-chaser", workerId: "w-1" });
  const projBClassic = makeProject({ id: "proj-b", name: "Project B", bugsLaneId: null, workerId: "w-2" });

  // Mount in One Chat, handle a Buddy request (routed to overlord).
  h.flush(baseProps([projOneChat, projBClassic], projOneChat));
  openBuddy("ui");
  h.flush();
  assert.equal(h.surface(), "overlord");
  assert.equal(h.tabs().props.active, "Chat");

  // Open Timeline and then open worker chat w-1 via PhoneTimeline's callback.
  h.tabs().props.onPick("Timeline");
  h.flush();
  assert.equal(h.tabs().props.active, "Timeline");
  h.timeline().props.onOpenAgent("w-1");
  h.flush();
  assert.equal(h.tabs().props.active, "Chat");
  assert.equal(h.agentId(), "w-1");

  // Exit One Chat on Project A: the previously handled openBuddy("ui") must NOT replay.
  h.flush(baseProps([projClassic, projBClassic], projClassic));
  assert.equal(h.agentId(), "w-1", "open worker chat must stay open when exiting One Chat");
  assert.notEqual(h.surface(), "buddy", "stale Buddy request must not open @ui after exiting One Chat");
  assert.notEqual(h.surface(), "bugs", "stale Buddy request must not open Bugs after exiting One Chat");

  // Switch back to Timeline, open drawer, then switch to Project B (classic).
  h.tabs().props.onPick("Timeline");
  h.flush();
  h.moreBtn().props.onClick();
  h.flush();
  assert.equal(h.tabs().props.active, "Timeline");
  assert.ok(h.drawer(), "drawer is open");
  h.flush(baseProps([projClassic, projBClassic], projBClassic));
  assert.equal(h.tabs().props.active, "Timeline", "Timeline utility tab must stay open on project switch");
  assert.ok(h.drawer(), "stale Buddy request must not close the drawer on project switch");
  assert.notEqual(h.surface(), "buddy");

  // Fresh openBuddy("ui") after exiting One Chat MUST still work and close the drawer.
  openBuddy("ui");
  h.flush();
  assert.equal(h.tabs().props.active, "Chat");
  assert.equal(h.surface(), "buddy");
  assert.equal(h.agentId(), "buddy-proj-b-ui");
  assert.equal(h.drawer(), null, "fresh openBuddy closes the drawer");
});

test("M7: handled Buddy request in classic never clears Timeline on entering One Chat or switching projects", (t) => {
  resetBuddyRequest();
  const h = createHarness(t);
  const projAClassic = makeProject({ id: "proj-a", name: "Project A", bugsLaneId: "bug-chaser", workerId: "w-1" });
  const projAOneChat = makeProject({ id: "proj-a", name: "Project A", controller: "one-chat", bugsLaneId: "bug-chaser", workerId: "w-1" });
  const projBClassic = makeProject({ id: "proj-b", name: "Project B", bugsLaneId: null, workerId: "w-2" });

  // Open the Bugs lane on Project A (classic).
  h.flush(baseProps([projAClassic, projBClassic], projAClassic));
  openBuddy("bug-chaser");
  h.flush();
  assert.equal(h.surface(), "bugs", "fresh Bugs lane request on Project A routes to bugs");

  // Move to Timeline utility tab.
  h.tabs().props.onPick("Timeline");
  h.flush();
  assert.equal(h.tabs().props.active, "Timeline");

  // Enter One Chat on Project A: Timeline must remain open; stale request must not wipe it.
  h.flush(baseProps([projAOneChat, projBClassic], projAOneChat));
  assert.equal(h.tabs().props.active, "Timeline", "Timeline must not be cleared when entering One Chat");
  assert.equal(h.surface(), "overlord", "One Chat normalizes hidden surface to overlord without clearing Timeline");

  // Exit One Chat to Project B (classic) where bug-chaser is NOT a Bugs lane: Timeline must remain open.
  h.flush(baseProps([projAOneChat, projBClassic], projBClassic));
  assert.equal(h.tabs().props.active, "Timeline", "Timeline must not be cleared when switching to classic Project B");
  assert.equal(h.surface(), "overlord");

  // A fresh request for bug-chaser on Project B respects Project B's lane boundary (not Project A's Bugs lane).
  openBuddy("bug-chaser");
  h.flush();
  assert.equal(h.tabs().props.active, "Chat");
  assert.equal(h.surface(), "buddy");
});

test("M7: pre-mount request runs once and remounting never replays an already-handled request", (t) => {
  resetBuddyRequest();
  const h = createHarness(t);
  const projAClassic = makeProject({ id: "proj-a", name: "Project A", bugsLaneId: "bugs-a", workerId: "w-1" });
  const projBClassic = makeProject({ id: "proj-b", name: "Project B", bugsLaneId: null, workerId: "w-2" });

  // Call openBuddy before PhoneCockpit mounts.
  openBuddy("ui");
  const req = getBuddyRequest();
  assert.equal(req?.laneId, "ui");

  h.flush(baseProps([projAClassic, projBClassic], projAClassic));
  assert.equal(h.surface(), "buddy", "pre-mount openBuddy request is handled on mount");
  assert.equal(h.agentId(), "buddy-proj-a-ui");

  // Move to Timeline, then remount PhoneCockpit on Project B with the same handled request still in the store.
  h.tabs().props.onPick("Timeline");
  h.flush();
  assert.equal(h.tabs().props.active, "Timeline");

  h.remount(baseProps([projAClassic, projBClassic], projBClassic));
  assert.equal(h.tabs().props.active, "Home", "remounting starts on default Home tab without replaying stale Buddy request");
  assert.notEqual(h.surface(), "buddy", "remounting must not replay an already-handled Buddy request");

  // Fresh repeat openBuddy("ui") on Project B still works.
  openBuddy("ui");
  h.flush();
  assert.equal(h.tabs().props.active, "Chat");
  assert.equal(h.surface(), "buddy");
  assert.equal(h.agentId(), "buddy-proj-b-ui");
});

test("M7: fresh openBuddy under One Chat still routes to overlord and clears stale Buddy state", (t) => {
  resetBuddyRequest();
  const h = createHarness(t);
  const projOneChat = makeProject({ id: "proj-a", name: "Project A", controller: "one-chat", bugsLaneId: "bug-chaser", workerId: "w-1" });

  h.flush(baseProps([projOneChat], projOneChat));
  h.tabs().props.onPick("Timeline");
  h.flush();
  assert.equal(h.tabs().props.active, "Timeline");

  openBuddy("ui");
  h.flush();
  assert.equal(h.tabs().props.active, "Chat");
  assert.equal(h.surface(), "overlord");
  assert.equal(h.agentId(), "ov-proj-a");

  // Exit One Chat while on Timeline after that One Chat request: Timeline stays open.
  h.tabs().props.onPick("Timeline");
  h.flush();
  assert.equal(h.tabs().props.active, "Timeline");

  const projClassic = makeProject({ id: "proj-a", name: "Project A", bugsLaneId: "bug-chaser", workerId: "w-1" });
  h.flush(baseProps([projClassic], projClassic));
  assert.equal(h.tabs().props.active, "Timeline", "Timeline must remain open after exiting One Chat");
  assert.equal(h.surface(), "overlord");
});

test("M7: handled Buddy request in classic never clears open worker chat when entering One Chat", (t) => {
  resetBuddyRequest();
  const h = createHarness(t);
  const projAClassic = makeProject({ id: "proj-a", name: "Project A", bugsLaneId: "bug-chaser", workerId: "w-1" });
  const projAOneChat = makeProject({ id: "proj-a", name: "Project A", controller: "one-chat", bugsLaneId: "bug-chaser", workerId: "w-1" });

  h.flush(baseProps([projAClassic], projAClassic));
  openBuddy("ui");
  h.flush();
  assert.equal(h.surface(), "buddy");

  h.tabs().props.onPick("Timeline");
  h.flush();
  h.timeline().props.onOpenAgent("w-1");
  h.flush();
  assert.equal(h.agentId(), "w-1");

  h.flush(baseProps([projAOneChat], projAOneChat));
  assert.equal(h.agentId(), "w-1", "open worker chat must stay open when entering One Chat");
  assert.equal(h.surface(), "overlord", "One Chat clears hidden buddy surface without closing worker chat");
});

test("idea-4715: same lane ID across two distinct projects is valid registry data", () => {
  const alpha = makeProject({ id: "alpha", name: "Alpha", extraLaneId: "shared", workerId: "w-alpha" });
  const beta = makeProject({ id: "beta", name: "Beta", extraLaneId: "shared", workerId: "w-beta" });
  const teams = [alpha.team, beta.team];

  assert.doesNotThrow(() => validateTeamsBody(teams), "validateTeamsBody accepts shared lane IDs across distinct projects");
  assert.deepEqual(registryFaults(teams), [], "registryFaults reports zero faults for shared lane IDs across distinct projects");

  const reg = loadRegistry({ teams });
  assert.equal(reg.faulted, false);
  const alphaLane = resolveLane(reg, "alpha", "shared");
  const betaLane = resolveLane(reg, "beta", "shared");
  assert.equal(alphaLane.kind, "found");
  assert.equal(betaLane.kind, "found");
  assert.equal(alphaLane.team.id, "alpha");
  assert.equal(betaLane.team.id, "beta");
  assert.equal(alphaLane.lane.id, "shared");
  assert.equal(betaLane.lane.id, "shared");
});

test("idea-4715: selected Buddy is project-scoped and cleared on switch when two projects share a lane ID", (t) => {
  resetBuddyRequest();
  const h = createHarness(t);
  const alpha = makeProject({ id: "alpha", name: "Alpha", extraLaneId: "shared", workerId: "w-alpha" });
  const beta = makeProject({ id: "beta", name: "Beta", extraLaneId: "shared", workerId: "w-beta" });
  const views = [alpha, beta];

  // Open @shared Buddy on Alpha.
  h.flush(baseProps(views, alpha));
  openBuddy("shared");
  h.flush();
  assert.equal(h.surface(), "buddy");
  assert.equal(h.agentId(), "buddy-alpha-shared");

  // Switch to Beta (which also has lane "shared"): Alpha's Buddy selection must NOT leak onto Beta.
  h.flush(baseProps(views, beta));
  assert.equal(h.surface(), "overlord", "Beta must not inherit Alpha's selected Buddy surface");
  assert.equal(h.agentId(), "ov-beta", "Beta must show its own Overlord instead of a leaked Buddy");

  // Switch back to Alpha: stale Alpha Buddy state must stay cleared rather than resurrecting.
  h.flush(baseProps(views, alpha));
  assert.equal(h.surface(), "overlord", "switching back to Alpha must not resurrect stale Buddy state");
  assert.equal(h.agentId(), "ov-alpha");

  // Switch to Beta via Squad menu after opening @shared on Alpha, then verify a fresh request on Beta works.
  openBuddy("shared");
  h.flush();
  assert.equal(h.surface(), "buddy");
  assert.equal(h.agentId(), "buddy-alpha-shared");

  let selectedId = "alpha";
  const onSquad = (id) => { selectedId = id; };
  h.flush(baseProps(views, alpha, onSquad));
  h.squadPill().props.onClick();
  h.flush(baseProps(views, alpha, onSquad));
  h.squadOption("beta").props.onClick();
  assert.equal(selectedId, "beta");
  h.flush(baseProps(views, beta, onSquad));
  assert.equal(h.surface(), "overlord", "Squad menu switch clears Alpha Buddy selection");
  assert.equal(h.agentId(), "ov-beta");

  // Legitimate current request on Beta MUST still open Beta's @shared Buddy.
  openBuddy("shared");
  h.flush();
  assert.equal(h.surface(), "buddy");
  assert.equal(h.agentId(), "buddy-beta-shared");
});

test("idea-4715: classic phone tab bar clears Alpha's @shared Buddy tab on switch to Beta", (t) => {
  resetBuddyRequest();
  globalThis.pcBuddyShellMode = "classic";
  const h = createHarness(t);
  const alpha = makeProject({ id: "alpha", name: "Alpha", extraLaneId: "shared", workerId: "w-alpha" });
  const beta = makeProject({ id: "beta", name: "Beta", extraLaneId: "shared", workerId: "w-beta" });
  const views = [alpha, beta];

  h.flush(baseProps(views, alpha));
  openBuddy("shared");
  h.flush();
  assert.equal(h.surface(), "buddy");
  assert.equal(h.agentId(), "buddy-alpha-shared");
  assert.ok(h.buddyTab(), "Alpha classic tab bar shows @shared Buddy tab");

  // Switch to Beta: Beta must NOT show Alpha's @shared Buddy tab or open Beta's @shared Buddy.
  h.flush(baseProps(views, beta));
  assert.equal(h.surface(), "overlord");
  assert.equal(h.agentId(), "ov-beta");
  assert.equal(h.buddyTab(), null, "Beta classic tab bar must not inherit Alpha's @shared Buddy tab");

  // Switch back to Alpha: stale @shared tab must remain cleared.
  h.flush(baseProps(views, alpha));
  assert.equal(h.surface(), "overlord");
  assert.equal(h.buddyTab(), null, "switching back to Alpha must not resurrect stale @shared tab");

  // Fresh openBuddy("shared") on Beta works and shows Beta's tab.
  h.flush(baseProps(views, beta));
  openBuddy("shared");
  h.flush();
  assert.equal(h.surface(), "buddy");
  assert.equal(h.agentId(), "buddy-beta-shared");
  assert.ok(h.buddyTab(), "fresh openBuddy on Beta shows Beta's @shared Buddy tab");
});

test("idea-4715: project switch preserves a legitimate current openBuddy request and pre-load requests", (t) => {
  resetBuddyRequest();
  const h = createHarness(t);
  const alpha = makeProject({ id: "alpha", name: "Alpha", extraLaneId: "shared", workerId: "w-alpha" });
  const beta = makeProject({ id: "beta", name: "Beta", extraLaneId: "shared", workerId: "w-beta" });
  const views = [alpha, beta];

  // 1. Pre-load request while view is still undefined settles once Beta loads.
  openBuddy("shared");
  h.flush({ ...baseProps([], undefined), teamsLoaded: false });
  h.flush(baseProps(views, beta));
  assert.equal(h.surface(), "buddy", "pre-load openBuddy request is preserved until view loads");
  assert.equal(h.agentId(), "buddy-beta-shared");

  // 2. Simultaneous project switch (Beta -> Alpha) + fresh openBuddy("shared") preserves Alpha's new request.
  openBuddy("shared");
  h.flush(baseProps(views, alpha));
  assert.equal(h.surface(), "buddy", "legitimate current request during switch is preserved");
  assert.equal(h.agentId(), "buddy-alpha-shared");
});

test("idea-4715: mockPhoneChat on Needs tab does not keep stale Buddy surface across project switch", (t) => {
  resetBuddyRequest();
  globalThis.pcBuddyShellMode = "v2";
  globalThis.pcBuddySkinOn = true;
  const h = createHarness(t);
  const alpha = makeProject({ id: "alpha", name: "Alpha", extraLaneId: "shared", workerId: "w-alpha" });
  const beta = makeProject({ id: "beta", name: "Beta", extraLaneId: "shared", workerId: "w-beta" });
  const views = [alpha, beta];

  h.flush(baseProps(views, alpha));
  openBuddy("shared");
  h.flush();
  assert.equal(h.surface(), "buddy");
  assert.equal(h.agentId(), "buddy-alpha-shared");

  // Move to Needs tab, then switch to Beta while staying on Needs.
  h.tabs().props.onPick("Needs");
  h.flush();
  assert.equal(h.surface(), "decide");

  h.flush(baseProps(views, beta));
  assert.equal(h.surface(), "decide");
  assert.equal(h.agentId(), "ov-beta", "hidden chat pane under Needs must fall back to Beta Overlord, not stale Buddy");
});
