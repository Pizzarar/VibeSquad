// Failing-first regression tests for idea-3605 (ProposalApplyCard local read-only).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { Children, createElement, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const moduleUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const source = readFileSync(new URL("../src/ProposalApplyCard.tsx", import.meta.url), "utf8");
const { code } = transformSync("ProposalApplyCard.tsx", source, { lang: "tsx", jsx: { runtime: "automatic" } });

const imports = {
  react: moduleUrl(`
    export const createContext = value => ({ value });
    export const useContext = context => context.value;
    export const useState = (initial) => {
      const hooks = globalThis.roHooks;
      const slot = hooks.cursor++;
      if (!(slot in hooks.state)) hooks.state[slot] = initial;
      return [hooks.state[slot], value => { hooks.state[slot] = value; }];
    };
    export const useRef = (initial) => {
      const [ref] = useState({ current: initial });
      return ref;
    };
    export const useCallback = (fn, deps) => {
      const [memo] = useState({});
      if (!same(memo.deps, deps)) Object.assign(memo, { fn, deps });
      return memo.fn;
    };
    export const useEffect = (fn, deps) => {
      const [effect] = useState({});
      if (same(effect.deps, deps)) return;
      globalThis.roHooks.effects.push(() => {
        effect.cleanup?.();
        Object.assign(effect, { deps, cleanup: fn() });
      });
    };
    const same = (a, b) => a?.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  `),
  "./userName": moduleUrl(`
    export const getDeviceRole = () => globalThis.roAccess.role;
    export const getLocalReadOnly = () => globalThis.roAccess.readOnly;
    export const useDeviceRole = () => getDeviceRole();
    export const useLocalReadOnly = () => getLocalReadOnly();
  `),
  "./useSkin": moduleUrl("export const useSkin = () => Boolean(globalThis.roSkin);"),
  "./pinActions": moduleUrl("export const openBriefEditor = () => { throw Error('Unexpected navigation'); };"),
  "./proposalApplyLogic": new URL("../src/proposalApplyLogic.ts", import.meta.url).href,
};

const { ProposalApplyCard, ProposalApplyView } = await import(moduleUrl(
  code.replace(/from "([^"]+)"/g, (_, specifier) => `from ${JSON.stringify(imports[specifier] ?? import.meta.resolve(specifier))}`),
));

const proposalId = "prop-ro000001";
const teamId = "fixture-studio";
const laneId = "desk";
const sampleProposal = {
  id: proposalId,
  title: "Keep read-only details visible",
  summary: "Details stay readable when read-only is on.",
  status: "open",
  revision: 2,
  targetSha: "b".repeat(40),
  promise: {
    kind: "deliver",
    direction: "Do not allow local read-only authorization.",
    spendingLimit: { maxUnits: 3, maxUsd: 25 },
  },
};

function findByTestId(tree, testId) {
  if (!isValidElement(tree)) return [];
  const own = tree.props["data-testid"] === testId ? [tree] : [];
  return own.concat(Children.toArray(tree.props.children).flatMap((child) => findByTestId(child, testId)));
}

function setup(t, { role = "owner", readOnly = false, authState = "none" } = {}) {
  const hooks = { cursor: 0, state: [], effects: [] };
  globalThis.roHooks = hooks;
  globalThis.roAccess = { role, readOnly };
  t.after(() => {
    for (const slot of hooks.state) slot?.cleanup?.();
    delete globalThis.roHooks;
    delete globalThis.roAccess;
  });
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });

  const calls = { reads: 0, writes: [] };
  t.mock.method(globalThis, "fetch", async (path, init) => {
    const url = new URL(path, "http://fixture.invalid");
    if (url.pathname === "/__vibesquad/proposals/find") {
      calls.reads++;
      return Response.json({ ok: true, laneId, proposal: structuredClone(sampleProposal), authorizationState: authState });
    }
    calls.writes.push({ path: url.pathname, body: JSON.parse(init.body) });
    return Response.json({ ok: true });
  });

  const render = () => {
    hooks.cursor = 0;
    const card = ProposalApplyCard({ teamId, laneId, proposalId });
    for (const effect of hooks.effects.splice(0)) effect();
    return card.type === ProposalApplyView ? ProposalApplyView(card.props) : card;
  };
  const load = async () => {
    render();
    await setImmediate();
    return render();
  };
  return { calls, render, load };
}

test("idea-3605: local read-only owner sees details readable with no apply or action buttons", async (t) => {
  const { load } = setup(t, { role: "owner", readOnly: true });
  const tree = await load();
  const html = renderToStaticMarkup(tree);
  assert.match(html, /Keep read-only details visible/);
  assert.match(html, /Details stay readable when read-only is on\./);
  assert.match(html, /Do not allow local read-only authorization\./);
  assert.match(html, /3 units · up to \$25/);
  assert.doesNotMatch(html, /<button/);
  assert.equal(findByTestId(tree, "proposal-apply-btn").length, 0);
});

test("idea-3605: switching to local read-only while open hides controls and blocks stale handlers", async (t) => {
  const { load, render, calls } = setup(t, { role: "owner", readOnly: false });
  const initial = await load();
  const applyBtn = findByTestId(initial, "proposal-apply-btn")[0];
  assert.ok(applyBtn, "owner with editing enabled sees Apply");

  globalThis.roAccess.readOnly = true;
  const after = render();
  const html = renderToStaticMarkup(after);
  assert.match(html, /Keep read-only details visible/);
  assert.doesNotMatch(html, /<button/);

  // Even a stale handler invocation must not start an authorize countdown.
  applyBtn.props.onClick();
  t.mock.timers.tick(9000);
  await setImmediate();
  assert.deepEqual(calls.writes, []);
});

test("idea-3605: switching to local read-only during Undo countdown cancels send, clears waiting UI, and explains cancellation", async (t) => {
  const { load, render, calls } = setup(t, { role: "owner", readOnly: false });
  const initial = await load();
  findByTestId(initial, "proposal-apply-btn")[0].props.onClick();
  const waiting = render();
  assert.equal(findByTestId(waiting, "proposal-apply-wait").length, 1);

  globalThis.roAccess.readOnly = true;
  render();
  const readOnlyTree = render();
  const roHtml = renderToStaticMarkup(readOnlyTree);
  assert.equal(findByTestId(readOnlyTree, "proposal-apply-wait").length, 0);
  assert.match(roHtml, /Read-only turned on\. Nothing was approved\./);
  assert.doesNotMatch(roHtml, /Only the owner can apply\./);
  assert.doesNotMatch(roHtml, /<button/);

  // Re-enabling editing must not resurrect the cancelled countdown or leave the read-only note behind.
  globalThis.roAccess.readOnly = false;
  render();
  const restored = render();
  assert.equal(findByTestId(restored, "proposal-apply-wait").length, 0);
  assert.doesNotMatch(renderToStaticMarkup(restored), /Read-only turned on\. Nothing was approved\./);
  assert.equal(findByTestId(restored, "proposal-apply-btn").length, 1);

  t.mock.timers.tick(9000);
  await setImmediate();
  assert.deepEqual(calls.writes, [], "must not authorize after read-only is turned on mid-countdown");
});

test("idea-3605: idle card and post-Undo card turning read-only do not claim a pending apply was cancelled", async (t) => {
  const { load, render } = setup(t, { role: "owner", readOnly: false });
  await load();

  // Idle card -> read-only.
  globalThis.roAccess.readOnly = true;
  const idleRo = render();
  assert.doesNotMatch(renderToStaticMarkup(idleRo), /Read-only turned on\. Nothing was approved\./);

  // Back to owner -> Apply -> Undo -> read-only.
  globalThis.roAccess.readOnly = false;
  const ownerAgain = render();
  findByTestId(ownerAgain, "proposal-apply-btn")[0].props.onClick();
  const waiting = render();
  findByTestId(waiting, "proposal-apply-undo")[0].props.onClick();
  render();
  globalThis.roAccess.readOnly = true;
  const afterUndoRo = render();
  assert.doesNotMatch(renderToStaticMarkup(afterUndoRo), /Read-only turned on\. Nothing was approved\./);
});

test("idea-3605: synchronous read-only flip right before countdown fires without re-render sends nothing and explains cancellation", async (t) => {
  const { load, render, calls } = setup(t, { role: "owner", readOnly: false });
  const initial = await load();
  findByTestId(initial, "proposal-apply-btn")[0].props.onClick();
  render();

  // Simulate flag flipping synchronously before React re-renders or runs effects.
  globalThis.roAccess.readOnly = true;
  t.mock.timers.tick(9000);
  await setImmediate();
  assert.deepEqual(calls.writes, [], "send guard must re-check live read-only state");
  const after = render();
  assert.equal(findByTestId(after, "proposal-apply-wait").length, 0);
  assert.match(renderToStaticMarkup(after), /Read-only turned on\. Nothing was approved\./);
  assert.doesNotMatch(renderToStaticMarkup(after), /Only the owner can apply\./);
});

test("idea-3605: read-only turning on after authorize request is already out does not claim nothing was approved", async (t) => {
  const hooks = { cursor: 0, state: [], effects: [] };
  globalThis.roHooks = hooks;
  globalThis.roAccess = { role: "owner", readOnly: false };
  t.after(() => {
    for (const slot of hooks.state) slot?.cleanup?.();
    delete globalThis.roHooks;
    delete globalThis.roAccess;
  });
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });

  const postStarted = Promise.withResolvers();
  const releasePost = Promise.withResolvers();
  const writes = [];
  t.mock.method(globalThis, "fetch", async (path, init) => {
    const url = new URL(path, "http://fixture.invalid");
    if (url.pathname === "/__vibesquad/proposals/find") {
      return Response.json({ ok: true, laneId, proposal: structuredClone(sampleProposal), authorizationState: "none" });
    }
    writes.push({ path: url.pathname, body: JSON.parse(init.body) });
    postStarted.resolve();
    await releasePost.promise;
    return Response.json({ ok: true });
  });

  const render = () => {
    hooks.cursor = 0;
    const card = ProposalApplyCard({ teamId, laneId, proposalId });
    for (const effect of hooks.effects.splice(0)) effect();
    return card.type === ProposalApplyView ? ProposalApplyView(card.props) : card;
  };
  render();
  await setImmediate();
  const initial = render();
  findByTestId(initial, "proposal-apply-btn")[0].props.onClick();
  render();

  // Countdown finishes and POST is now in flight.
  t.mock.timers.tick(9000);
  await postStarted.promise;
  assert.equal(writes.length, 1);

  // Read-only turns on while the POST is already out.
  globalThis.roAccess.readOnly = true;
  const inFlightRo = render();
  assert.doesNotMatch(renderToStaticMarkup(inFlightRo), /Read-only turned on\. Nothing was approved\./);

  releasePost.resolve();
  await setImmediate();
  await setImmediate();
  const doneRo = render();
  assert.doesNotMatch(renderToStaticMarkup(doneRo), /Read-only turned on\. Nothing was approved\./);
});

test("idea-3605: authorized proposal with local read-only hides Revoke and blocks stale revoke handler", async (t) => {
  const { load, render, calls } = setup(t, { role: "owner", readOnly: false, authState: "authorized" });
  const initial = await load();
  const revokeBtn = findByTestId(initial, "proposal-apply-revoke")[0];
  assert.ok(revokeBtn, "owner with editing enabled sees Revoke");

  globalThis.roAccess.readOnly = true;
  const after = render();
  assert.doesNotMatch(renderToStaticMarkup(after), /proposal-apply-revoke/);
  await revokeBtn.props.onClick();
  assert.deepEqual(calls.writes, []);
});

test("L3: PhoneCockpit clears retryFocusPendingRef when Retry settles without changing teamsLoaded/teamsError", async (t) => {
  const pcSource = readFileSync(new URL("../src/PhoneCockpit.tsx", import.meta.url), "utf8");
  const { code: pcCode } = transformSync("PhoneCockpit.tsx", pcSource, { lang: "tsx", jsx: { runtime: "automatic" } });
  const specifiers = [...new Set([...pcCode.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]))];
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
      if (name === "useOwnerActionItems" || name === "useOpenDecisions" || name === "needsYouRows" || name === "blockedWorkNeeds" || name === "heldWorkNeeds" || name === "filterAwakeViews" || name === "orderViews" || name === "phoneLaneRows" || name === "coordinatorProviderRows" || name === "coordinatorSwitchChoices" || name === "providerSwitchOptions") return `export const ${name} = () => [];`;
      if (name === "useSchedulerStatus") return `export const ${name} = () => ({ status: null, error: false, refresh: () => {} });`;
      if (name === "useProfiles") return `export const ${name} = () => ({});`;
      if (name === "usePref") return `export const ${name} = () => ["boring"];`;
      if (name === "readShell") return `export const ${name} = () => "v2";`;
      if (name === "defaultSurface") return `export const ${name} = () => "decide";`;
      if (name === "effectiveSurface") return `export const ${name} = (s) => s;`;
      if (name === "isPhoneShell") return `export const ${name} = () => true;`;
      if (name === "phoneBugsSurface") return `export const ${name} = () => ({ laneId: null, member: null, pin: null, needsYou: 0 });`;
      if (name === "skyZonesFor") return `export const ${name} = () => ({ hub: null, overlord: { member: null }, riffbot: { member: null } });`;
      if (name === "hostHealthLine") return `export const ${name} = () => ({ text: "Fixture PC", tone: "ok" });`;
      if (name === "UNASSIGNED") return `export const ${name} = { id: "unassigned" };`;
      if (name === "NO_ACTIVE_PROVIDERS") return `export const ${name} = "none";`;
      if (name === "OPEN_DECIDE_EVENT") return `export const ${name} = "open-decide";`;
      if (name === "PhoneProposalApprovalContext") return `export const ${name} = { Provider: ({ children }) => children };`;
      return `export const ${name} = (...args) => null;`;
    });
    return moduleUrl(exports.join("\n"));
  };
  const pcImports = {
    react: moduleUrl(`
      export const useState = (init) => {
        const h = globalThis.pcHooks;
        const slot = h.cursor++;
        if (!(slot in h.state)) h.state[slot] = typeof init === "function" ? init() : init;
        return [h.state[slot], (v) => { h.state[slot] = typeof v === "function" ? v(h.state[slot]) : v; }];
      };
      export const useRef = (init) => {
        const [ref] = useState({ current: init });
        return ref;
      };
      export const useCallback = (fn) => fn;
      export const useMemo = (fn) => fn();
      export const useSyncExternalStore = (_sub, snap) => snap();
      export const useLayoutEffect = () => {};
      export const useEffect = (fn, deps) => {
        const [eff] = useState({});
        const same = eff.deps?.length === deps?.length && eff.deps.every((v, i) => Object.is(v, deps[i]));
        if (same) return;
        globalThis.pcHooks.effects.push(() => {
          eff.cleanup?.();
          Object.assign(eff, { deps, cleanup: fn() });
        });
      };
    `),
  };
  const { PhoneCockpit } = await import(moduleUrl(
    pcCode.replace(/from\s+"([^"]+)"/g, (_, spec) => {
      if (pcImports[spec]) return `from ${JSON.stringify(pcImports[spec])}`;
      if (spec.startsWith("react/")) return `from ${JSON.stringify(import.meta.resolve(spec))}`;
      return `from ${JSON.stringify(makeStubUrl(spec))}`;
    }),
  ));

  const hooks = { cursor: 0, state: [], effects: [] };
  const focused = [];
  const retryEl = {
    isConnected: true,
    matches: (sel) => sel.includes("phone-teams-retry") || sel.includes(".phone-empty .btn"),
  };
  const targetEl = {
    isConnected: true,
    closest: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
    focus: () => focused.push("target"),
  };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.pcHooks = hooks;
  globalThis.document = {
    activeElement: retryEl,
    body: {},
    querySelector: (sel) => (sel === ".boring-one-decide-title" ? targetEl : null),
  };
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 390,
  };
  t.after(() => {
    delete globalThis.pcHooks;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
  });

  const retryDeferred = Promise.withResolvers();
  const baseProps = {
    views: [],
    view: undefined,
    onSquad: () => {},
    runnerConn: "up",
    onSuccessor: () => {},
    onHandoffCreated: () => {},
    onSpinUp: () => {},
    onSpinUpOverlord: () => {},
    onRetryTeams: () => retryDeferred.promise,
  };
  const render = (props) => {
    hooks.cursor = 0;
    const tree = PhoneCockpit({ ...baseProps, ...props });
    for (const eff of hooks.effects.splice(0)) eff();
    return tree;
  };

  // Initial error state on shellV2 Chat renders Empty with the Retry projects button.
  const initial = render({ teamsLoaded: false, teamsError: true });
  const findRetryBtn = (tree) => {
    if (!isValidElement(tree)) return null;
    if (tree.type?.name === "Empty") return findRetryBtn(tree.type(tree.props));
    if (tree.type === "button" && tree.props.children === "Retry projects") return tree;
    for (const child of Children.toArray(tree.props.children)) {
      const hit = findRetryBtn(child);
      if (hit) return hit;
    }
    return null;
  };
  const retryBtn = findRetryBtn(initial);
  assert.ok(retryBtn, "Retry projects button rendered");
  retryBtn.props.onClick();
  render({ teamsLoaded: false, teamsError: true });

  // Retry settles WITHOUT changing teamsLoaded or teamsError (e.g. returns undefined).
  retryDeferred.resolve(undefined);
  await setImmediate();
  await setImmediate();
  render({ teamsLoaded: false, teamsError: true });

  // Later unrelated reload finishes and removes the button (focus drops to body).
  globalThis.document.activeElement = globalThis.document.body;
  render({ teamsLoaded: true, teamsError: false });
  assert.deepEqual(focused, [], "settled Retry that did not change teamsLoaded/teamsError must not steal focus on a later reload");
});

test("idea-3668: ProposalApplyCard read-only cancel wording notes prior authorized revision", () => {
  const staleItem = {
    laneId: "solid",
    authorizationState: "stale",
    proposal: {
      id: "prop-3668",
      revision: 3,
      title: "Add shortcut",
      status: "ready",
      buildAuthorization: { revision: 2 },
      promise: { kind: "explore", direction: "Add one shortcut", caps: {} },
    },
  };
  const techHtml = renderToStaticMarkup(createElement(ProposalApplyView, {
    item: staleItem,
    owner: true,
    phase: "idle",
    cancelledByReadOnly: true,
  }));
  assert.match(techHtml, /r2 is still authorized/);
  assert.doesNotMatch(techHtml, /Nothing was approved\./);

  const plainHtml = renderToStaticMarkup(createElement(ProposalApplyView, {
    item: staleItem,
    owner: true,
    phase: "idle",
    plain: true,
    cancelledByReadOnly: true,
  }));
  assert.match(plainHtml, /This change was not approved; the earlier approval covers only the previous version\./);
  assert.doesNotMatch(plainHtml, /\byour\b/i);
  assert.doesNotMatch(plainHtml, /Nothing was approved\./);

  // Review L4: never say "not approved; rN is still authorized" when N is the current revision.
  const sameRevStale = {
    laneId: "solid",
    authorizationState: "stale",
    proposal: {
      id: "prop-3668-same",
      revision: 3,
      title: "Add shortcut",
      status: "ready",
      buildAuthorization: { revision: 3 },
      promise: { kind: "explore", direction: "Add one shortcut", caps: {} },
    },
  };
  const sameRevHtml = renderToStaticMarkup(createElement(ProposalApplyView, {
    item: sameRevStale,
    owner: true,
    phase: "idle",
    cancelledByReadOnly: true,
  }));
  assert.doesNotMatch(sameRevHtml, /r3 is still authorized/);
  assert.match(sameRevHtml, /not approved; an earlier version is still authorized\./);

  const authorizedItem = {
    laneId: "solid",
    authorizationState: "authorized",
    proposal: {
      id: "prop-3668-auth",
      revision: 4,
      title: "Add shortcut",
      status: "ready",
      buildAuthorization: { revision: 4 },
      promise: { kind: "explore", direction: "Add one shortcut", caps: {} },
    },
  };
  const authTechHtml = renderToStaticMarkup(createElement(ProposalApplyView, {
    item: authorizedItem,
    owner: true,
    phase: "idle",
    cancelledByReadOnly: true,
  }));
  assert.doesNotMatch(authTechHtml, /not approved/i);
  assert.match(authTechHtml, /already authorized\./);

  const authPlainHtml = renderToStaticMarkup(createElement(ProposalApplyView, {
    item: authorizedItem,
    owner: true,
    phase: "idle",
    plain: true,
    cancelledByReadOnly: true,
  }));
  assert.doesNotMatch(authPlainHtml, /not approved/i);
  assert.match(authPlainHtml, /already approved\./);
});

test("phone approval card uses plain wording with no revision jargon and matches all 4 read-only states", async (t) => {
  const prevSkin = globalThis.roSkin;
  globalThis.roSkin = true;
  t.after(() => { globalThis.roSkin = prevSkin; });

  const phoneApproval = {
    undoHost: null,
    renderConfirm: (label) => `CONFIRM:${label}`,
  };
  const baseProp = {
    id: "prop-phone-plain",
    revision: 3,
    title: "Update preview banner",
    status: "open",
    promise: { kind: "explore", direction: "Update one line", caps: {} },
  };
  const cases = [
    {
      state: "authorized",
      extra: { buildAuthorization: { revision: 3 } },
      expect: /Read-only turned on\. This change was already approved\./,
      forbid: /not approved|authorized|\br\d+\b|\brevision\b|\byour\b/i,
    },
    {
      state: "stale",
      extra: { buildAuthorization: { revision: 2 } },
      expect: /Read-only turned on\. This change was not approved; the earlier approval covers only the previous version\./,
      forbid: /authorized|\br\d+\b|\brevision\b|\byour\b/i,
    },
    {
      state: "revoked",
      extra: {},
      expect: /Read-only turned on\. The earlier approval was taken back; this change was not approved\./,
      forbid: /authorized|\br\d+\b|\brevision\b|\byour\b|Nothing was approved\./i,
    },
    {
      state: "none",
      extra: {},
      expect: /Read-only turned on\. Nothing was approved\./,
      forbid: /authorized|\br\d+\b|\brevision\b|\byour\b|earlier approval/i,
    },
  ];

  // Test ProposalApplyView with phoneApproval and plain:false (classic look on phone still uses plain read-only notice).
  for (const c of cases) {
    const out = renderToStaticMarkup(createElement(ProposalApplyView, {
      item: { laneId: "solid", authorizationState: c.state, proposal: { ...baseProp, ...c.extra } },
      owner: true,
      phase: "idle",
      phoneApproval,
      plain: false,
      cancelledByReadOnly: true,
    }));
    const reason = out.match(/data-testid="proposal-apply-reason"[^>]*>([^<]+)</)?.[1] ?? "";
    assert.match(reason, c.expect, `phoneApproval plain=false ${c.state}: got "${reason}"`);
    assert.doesNotMatch(reason, c.forbid, `phoneApproval plain=false ${c.state}: got "${reason}"`);
  }

  // Render ProposalApplyCard with useSkin()=true and phoneApproval context: entire visible text must stay plain (no r2/r3/revision).
  const cardHooks = { cursor: 0, state: [], effects: [] };
  globalThis.roHooks = cardHooks;
  globalThis.roAccess = { role: "owner", readOnly: false };
  const prevFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = prevFetch; });
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      ok: true,
      laneId: "solid",
      authorizationState: "stale",
      proposal: { ...baseProp, buildAuthorization: { revision: 2 } },
    }),
  });
  const cardCodeWithPhone = code.replace(
    /from "([^"]+)"/g,
    (_, specifier) => {
      if (specifier === "react") {
        return `from ${JSON.stringify(moduleUrl(`
          export const createContext = (value) => ({ value });
          export const useContext = () => ({ undoHost: null, renderConfirm: (label) => "CONFIRM:" + label });
          export const useState = (initial) => {
            const hooks = globalThis.roHooks;
            const slot = hooks.cursor++;
            if (!(slot in hooks.state)) hooks.state[slot] = initial;
            return [hooks.state[slot], (v) => { hooks.state[slot] = v; }];
          };
          export const useRef = (initial) => {
            const [ref] = useState({ current: initial });
            return ref;
          };
          export const useCallback = (fn) => fn;
          export const useEffect = (fn, deps) => {
            const [effect] = useState({});
            const same = effect.deps?.length === deps?.length && effect.deps.every((v, i) => Object.is(v, deps[i]));
            if (same) return;
            globalThis.roHooks.effects.push(() => { effect.cleanup?.(); Object.assign(effect, { deps, cleanup: fn() }); });
          };
        `))}`;
      }
      return `from ${JSON.stringify(imports[specifier] ?? import.meta.resolve(specifier))}`;
    },
  );
  const { ProposalApplyCard: PhoneCard, ProposalApplyView: PhoneView } = await import(moduleUrl(cardCodeWithPhone));
  const flushPhone = async () => {
    cardHooks.cursor = 0;
    const tree = PhoneCard({ teamId: "fixture", laneId: "solid", proposalId: baseProp.id });
    while (cardHooks.effects.length) cardHooks.effects.shift()();
    await setImmediate();
    await setImmediate();
    return tree;
  };
  await flushPhone();
  await flushPhone();
  cardHooks.cursor = 0;
  const el = PhoneCard({ teamId: "fixture", laneId: "solid", proposalId: baseProp.id });
  assert.equal(el.type, PhoneView);
  assert.equal(el.props.plain, true, "ProposalApplyCard on phone with skin on must pass plain=true");
  const visible = renderToStaticMarkup(createElement(PhoneView, el.props)).replace(/<[^>]*>/g, " ");
  assert.doesNotMatch(visible, /\br\d+\b|\brevision\b|Authorized/i, `visible phone card text must stay plain, got: ${visible}`);
});

test("idea-3668: Retry projects focus handoff waits for props when callback returns true", async (t) => {
  const pcSource = readFileSync(new URL("../src/PhoneCockpit.tsx", import.meta.url), "utf8");
  const { code: pcCode } = transformSync("PhoneCockpit.tsx", pcSource, { lang: "tsx", jsx: { runtime: "automatic" } });
  const namedImports = new Map();
  for (const m of pcCode.matchAll(/import\s+(?:[\w$]+,\s*)?\{([^}]+)\}\s+from\s+"([^"]+)"/g)) {
    const spec = m[2];
    const set = namedImports.get(spec) ?? new Set();
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/)[0].trim();
      if (name) set.add(name);
    }
    namedImports.set(spec, set);
  }
  const makeStubUrl = (spec) => {
    const names = [...(namedImports.get(spec) ?? [])];
    const exports = names.map((name) => {
      if (name === "useCockpitAttention") return `export const ${name} = () => ({ canDecide: true, now: 0, counts: {}, total: 0, observers: null });`;
      if (name === "useDecisionScope") return `export const ${name} = () => ({ visibleIds: new Set() });`;
      if (name === "useProposalCounts") return `export const ${name} = () => ({});`;
      if (name === "useProposalStatus") return `export const ${name} = () => "ok";`;
      if (name === "useOwnerActionItems" || name === "useOpenDecisions" || name === "needsYouRows" || name === "blockedWorkNeeds" || name === "heldWorkNeeds" || name === "filterAwakeViews" || name === "orderViews" || name === "phoneLaneRows" || name === "coordinatorProviderRows" || name === "coordinatorSwitchChoices" || name === "providerSwitchOptions") return `export const ${name} = () => [];`;
      if (name === "useSchedulerStatus") return `export const ${name} = () => ({ status: null, error: false, refresh: () => {} });`;
      if (name === "useProfiles") return `export const ${name} = () => ({});`;
      if (name === "usePref") return `export const ${name} = () => ["boring"];`;
      if (name === "readShell") return `export const ${name} = () => "v2";`;
      if (name === "defaultSurface") return `export const ${name} = () => "decide";`;
      if (name === "effectiveSurface") return `export const ${name} = (s) => s;`;
      if (name === "isPhoneShell") return `export const ${name} = () => true;`;
      if (name === "phoneBugsSurface") return `export const ${name} = () => ({ laneId: null, member: null, pin: null, needsYou: 0 });`;
      if (name === "skyZonesFor") return `export const ${name} = () => ({ hub: null, overlord: { member: null }, riffbot: { member: null } });`;
      if (name === "hostHealthLine") return `export const ${name} = () => ({ text: "Fixture PC", tone: "ok" });`;
      if (name === "UNASSIGNED") return `export const ${name} = { id: "unassigned" };`;
      if (name === "NO_ACTIVE_PROVIDERS") return `export const ${name} = "none";`;
      if (name === "OPEN_DECIDE_EVENT") return `export const ${name} = "open-decide";`;
      if (name === "PhoneProposalApprovalContext") return `export const ${name} = { Provider: ({ children }) => children };`;
      return `export const ${name} = (...args) => null;`;
    });
    return moduleUrl(exports.join("\n"));
  };
  const pcImports = {
    react: moduleUrl(`
      export const useState = (init) => {
        const h = globalThis.pcHooks;
        const slot = h.cursor++;
        if (!(slot in h.state)) h.state[slot] = typeof init === "function" ? init() : init;
        return [h.state[slot], (v) => { h.state[slot] = typeof v === "function" ? v(h.state[slot]) : v; }];
      };
      export const useRef = (init) => {
        const [ref] = useState({ current: init });
        return ref;
      };
      export const useCallback = (fn) => fn;
      export const useMemo = (fn) => fn();
      export const useSyncExternalStore = (_sub, snap) => snap();
      export const useLayoutEffect = () => {};
      export const useEffect = (fn, deps) => {
        const [eff] = useState({});
        const same = eff.deps?.length === deps?.length && eff.deps.every((v, i) => Object.is(v, deps[i]));
        if (same) return;
        globalThis.pcHooks.effects.push(() => {
          eff.cleanup?.();
          Object.assign(eff, { deps, cleanup: fn() });
        });
      };
    `),
  };
  const { PhoneCockpit } = await import(moduleUrl(
    pcCode.replace(/from\s+"([^"]+)"/g, (_, spec) => {
      if (pcImports[spec]) return `from ${JSON.stringify(pcImports[spec])}`;
      if (spec.startsWith("react/")) return `from ${JSON.stringify(import.meta.resolve(spec))}`;
      return `from ${JSON.stringify(makeStubUrl(spec))}`;
    }),
  ));

  const hooks = { cursor: 0, state: [], effects: [] };
  const focused = [];
  const retryEl = {
    isConnected: true,
    matches: (sel) => sel.includes("phone-teams-retry") || sel.includes(".phone-empty .btn"),
  };
  const targetEl = {
    isConnected: true,
    closest: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
    focus: () => focused.push("pill"),
  };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.pcHooks = hooks;
  globalThis.document = {
    activeElement: retryEl,
    body: {},
    querySelector: (sel) => (sel === '[data-testid="phone-squad-pill"]' ? targetEl : null),
  };
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 390,
  };
  t.after(() => {
    delete globalThis.pcHooks;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
  });

  const retryDeferred = Promise.withResolvers();
  const baseProps = {
    views: [],
    view: undefined,
    onSquad: () => {},
    runnerConn: "up",
    onSuccessor: () => {},
    onHandoffCreated: () => {},
    onSpinUp: () => {},
    onSpinUpOverlord: () => {},
    onRetryTeams: () => retryDeferred.promise,
  };
  const render = (props) => {
    hooks.cursor = 0;
    const tree = PhoneCockpit({ ...baseProps, ...props });
    for (const eff of hooks.effects.splice(0)) eff();
    return tree;
  };

  const initial = render({ teamsLoaded: false, teamsError: true });
  const findRetryBtn = (tree) => {
    if (!isValidElement(tree)) return null;
    if (tree.type?.name === "Empty") return findRetryBtn(tree.type(tree.props));
    if (tree.type === "button" && tree.props.children === "Retry projects") return tree;
    for (const child of Children.toArray(tree.props.children)) {
      const hit = findRetryBtn(child);
      if (hit) return hit;
    }
    return null;
  };
  const retryBtn = findRetryBtn(initial);
  assert.ok(retryBtn, "Retry projects button rendered");
  retryBtn.props.onClick();
  render({ teamsLoaded: false, teamsError: true });

  // Callback resolves true BEFORE teamsLoaded/teamsError props update.
  retryDeferred.resolve(true);
  await setImmediate();
  await setImmediate();
  render({ teamsLoaded: false, teamsError: true });
  assert.deepEqual(focused, [], "must wait until teamsLoaded=true before moving focus");

  // Props catch up and remove the Retry button (focus drops to body).
  globalThis.document.activeElement = globalThis.document.body;
  render({ teamsLoaded: true, teamsError: false });
  assert.deepEqual(focused, ["pill"], "focus must move to labelled target once props catch up");
});
