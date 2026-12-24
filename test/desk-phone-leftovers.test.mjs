// Failing-first regression tests for idea-3605 (ProposalApplyCard local read-only).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { Children, isValidElement } from "react";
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
  "./useSkin": moduleUrl("export const useSkin = () => false;"),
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

test("idea-3605: switching to local read-only during Undo countdown cancels send and clears waiting UI", async (t) => {
  const { load, render, calls } = setup(t, { role: "owner", readOnly: false });
  const initial = await load();
  findByTestId(initial, "proposal-apply-btn")[0].props.onClick();
  const waiting = render();
  assert.equal(findByTestId(waiting, "proposal-apply-wait").length, 1);

  globalThis.roAccess.readOnly = true;
  const readOnlyTree = render();
  assert.equal(findByTestId(readOnlyTree, "proposal-apply-wait").length, 0);
  assert.doesNotMatch(renderToStaticMarkup(readOnlyTree), /<button/);

  // Re-enabling editing must not resurrect the cancelled countdown.
  globalThis.roAccess.readOnly = false;
  const restored = render();
  assert.equal(findByTestId(restored, "proposal-apply-wait").length, 0);
  assert.equal(findByTestId(restored, "proposal-apply-btn").length, 1);

  t.mock.timers.tick(9000);
  await setImmediate();
  assert.deepEqual(calls.writes, [], "must not authorize after read-only is turned on mid-countdown");
});

test("idea-3605: synchronous read-only flip right before countdown fires without re-render sends nothing", async (t) => {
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
