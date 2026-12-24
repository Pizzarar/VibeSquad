import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { Children, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

// Load the production card with the same hook-slot approach as the Decision Desk tests.
// Effects run after the render, so the first tree is the actual cold loading state.
const moduleUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const source = readFileSync(new URL("../src/ProposalApplyCard.tsx", import.meta.url), "utf8");
const { code } = transformSync("ProposalApplyCard.tsx", source, { lang: "tsx", jsx: { runtime: "automatic" } });
const imports = {
  react: moduleUrl(`
    export const createContext = value => ({ value });
    export const useContext = context => context.value;
    export const useState = (initial) => {
      const hooks = globalThis.u10Hooks;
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
      globalThis.u10Hooks.effects.push(() => {
        effect.cleanup?.();
        Object.assign(effect, { deps, cleanup: fn() });
      });
    };
    const same = (a, b) => a?.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  `),
  "./userName": moduleUrl("export const getDeviceRole = () => 'owner'; export const getLocalReadOnly = () => false; export const useDeviceRole = () => 'owner'; export const useLocalReadOnly = () => false;"),
  "./useSkin": moduleUrl("export const useSkin = () => globalThis.u10Skin ?? false;"),
  "./pinActions": moduleUrl("export const openBriefEditor = () => { throw Error('Unexpected navigation'); };"),
  "./proposalApplyLogic": new URL("../src/proposalApplyLogic.ts", import.meta.url).href,
};
const { ProposalApplyCard, ProposalApplyView } = await import(moduleUrl(
  code.replace(/from "([^"]+)"/g, (_, specifier) => `from ${JSON.stringify(imports[specifier] ?? import.meta.resolve(specifier))}`),
));

const proposalId = "prop-c01da010";
const teamId = "fixture-studio";
const laneId = "deploy";
const revisionTwo = {
  id: proposalId, title: "Deploy the accessibility preview", status: "open", revision: 2,
  targetSha: "a".repeat(40),
  promise: { kind: "deliver", direction: "Deploy to Preview", spendingLimit: { maxUnits: 2 } },
};
const expectedRequest = { team: teamId, lane: laneId, proposalId, revision: 2, targetSha: revisionTwo.targetSha };

function controls(tree, testId) {
  if (!isValidElement(tree)) return [];
  const own = tree.props["data-testid"] === testId ? [tree] : [];
  return own.concat(Children.toArray(tree.props.children).flatMap(child => controls(child, testId)));
}

function fixture(t) {
  const hooks = { cursor: 0, state: [], effects: [] };
  globalThis.u10Hooks = hooks;
  const unmount = () => {
    for (const slot of hooks.state) slot?.cleanup?.();
    hooks.state = [];
  };
  t.after(() => { unmount(); delete globalThis.u10Hooks; });
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });

  const state = { proposal: structuredClone(revisionTwo), authorizationState: "none", reads: 0, writes: [] };
  t.mock.method(globalThis, "fetch", async (path, init) => {
    const url = new URL(path, "http://fixture.invalid");
    if (url.pathname === "/__vibesquad/proposals/find") {
      assert.deepEqual(Object.fromEntries(url.searchParams), { teamId, proposalId });
      state.reads++;
      return Response.json({ ok: true, laneId, proposal: state.proposal, authorizationState: state.authorizationState });
    }
    assert.equal(url.pathname, "/__vibesquad/proposals/authorize");
    assert.equal(init.method, "POST");
    const body = JSON.parse(init.body);
    state.writes.push(body);
    if (body.revision !== state.proposal.revision || body.targetSha !== state.proposal.targetSha) {
      return Response.json({ ok: false, error: "Revision changed" }, { status: 409 });
    }
    state.authorizationState = "authorized";
    state.proposal.buildAuthorization = { revision: body.revision };
    return Response.json({ ok: true });
  });

  const render = () => {
    hooks.cursor = 0;
    const card = ProposalApplyCard({ teamId, proposalId });
    for (const effect of hooks.effects.splice(0)) effect();
    return card.type === ProposalApplyView ? ProposalApplyView(card.props) : card;
  };
  const click = (id) => {
    const buttons = controls(render(), id);
    assert.equal(buttons.length, 1, id);
    assert.equal(buttons[0].props.disabled ?? false, false, id);
    buttons[0].props.onClick();
  };
  const load = async () => {
    const loading = render();
    assert.match(renderToStaticMarkup(loading), new RegExp(`Loading ${proposalId}`));
    assert.equal(controls(loading, "proposal-apply-btn").length, 0);
    await setImmediate();
    const card = render();
    assert.match(renderToStaticMarkup(card), /Deploy the accessibility preview/);
    assert.equal(controls(card, "proposal-apply-btn").length, 1);
    assert.deepEqual(state.writes, []);
  };
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  return { state, render, click, load, advance, unmount };
}

test("cold owner load authorizes the named proposal with one tap after 8 seconds", async (t) => {
  const card = fixture(t);
  await card.load();
  assert.equal(card.state.reads, 1);
  card.click("proposal-apply-btn");
  assert.match(renderToStaticMarkup(card.render()), /in 8s/);
  assert.equal(controls(card.render(), "proposal-apply-btn").length, 0);
  await card.advance(7999);
  assert.deepEqual(card.state.writes, []);
  await card.advance(1);
  assert.deepEqual(card.state.writes, [expectedRequest]);
  assert.match(renderToStaticMarkup(card.render()), /Authorized r2/);
  await card.advance(8000);
  assert.deepEqual(card.state.writes, [expectedRequest]);
});

test("revision changed during the cold approval window is refused and shows the diff", async (t) => {
  const card = fixture(t);
  await card.load();
  card.click("proposal-apply-btn");
  card.state.proposal.revision = 3;
  card.state.proposal.targetSha = "b".repeat(40);
  card.state.proposal.promise.direction = "Deploy to Production";
  await card.advance(8000);
  assert.deepEqual(card.state.writes, [expectedRequest]);
  assert.equal(card.state.authorizationState, "none");
  assert.equal(card.state.reads, 2);
  const tree = card.render();
  const [diff] = controls(tree, "proposal-apply-diff");
  assert.ok(diff, "the 409 refresh must show a revision diff");
  const html = renderToStaticMarkup(diff);
  assert.match(html, /Changed to r3, review again \(you saw r2, target a{12} → b{12}/);
  assert.match(html, /<del>Preview<\/del> → <ins>Production<\/ins>/);
  assert.equal(controls(tree, "proposal-apply-btn").length, 0);
  card.click("proposal-apply-review");
  assert.equal(controls(card.render(), "proposal-apply-btn").length, 1);
  assert.deepEqual(card.state.writes, [expectedRequest]);
});

test("Undo at 7,999 ms sends nothing, including after a cold remount", async (t) => {
  const card = fixture(t);
  await card.load();
  card.click("proposal-apply-btn");
  await card.advance(7999);
  card.click("proposal-apply-undo");
  await card.advance(8001);
  assert.deepEqual(card.state.writes, []);
  assert.equal(controls(card.render(), "proposal-apply-btn").length, 1);
  card.unmount();
  await card.load();
  assert.equal(card.state.reads, 2);
  assert.deepEqual(card.state.writes, []);
});

test("a list instead of the one proposal shows a message, never a crash", async (t) => {
  const card = fixture(t);
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, items: [{ laneId, proposal: revisionTwo, authorizationState: "none" }] }));
  card.render();
  await setImmediate();
  const out = card.render();
  assert.match(renderToStaticMarkup(out), /role="alert"[^>]*>Could not load this proposal</);
  assert.equal(controls(out, "proposal-apply-btn").length, 0);
});

test("the new look changes the words, not what is sent", async (t) => {
  globalThis.u10Skin = true;
  t.after(() => { delete globalThis.u10Skin; });
  const card = fixture(t);
  assert.match(renderToStaticMarkup(card.render()), /Loading this proposal/);
  await setImmediate();
  assert.match(renderToStaticMarkup(card.render()), />Go ahead</);
  card.click("proposal-apply-btn");
  await card.advance(8000);
  assert.deepEqual(card.state.writes, [expectedRequest]);
  assert.match(renderToStaticMarkup(card.render()), /Approved ✓/);
});
