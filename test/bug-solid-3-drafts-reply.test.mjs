// idea-2605: failed send after the reply form closes must not lose typed text,
// and PinGrid QuickReply must not send twice on same-tick submits.
// Note: DecisionCard.tsx (the old chat-pin) no longer has a send path after One Decide (9b62b69b3).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { transformSync } from "rolldown/utils";

const ROOT = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "vs-bug-solid-3-reply-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const reactUrl = import.meta.resolve("react");

function makeHookHarness() {
  const slots = [];
  const effects = [];
  const cleanups = [];
  const h = {
    i: 0,
    slots,
    effects,
    cleanups,
    begin() { h.i = 0; h.effects.length = 0; },
    flushEffects() {
      for (const { idx, fn, deps } of h.effects) {
        const prev = h.slots[idx];
        const changed = !prev || !deps || deps.length !== prev.deps?.length || deps.some((d, j) => !Object.is(d, prev.deps[j]));
        if (changed) {
          prev?.cleanup?.();
          const cleanup = fn();
          h.slots[idx] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
          h.cleanups[idx] = h.slots[idx].cleanup;
        }
      }
    },
    unmount() {
      for (let idx = 0; idx < h.slots.length; idx++) {
        const c = h.cleanups[idx];
        if (c) { c(); h.cleanups[idx] = undefined; }
      }
    },
  };
  return h;
}

function walk(node, pred, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) { for (const c of node) walk(c, pred, out); return out; }
  if (typeof node !== "object") return out;
  if (pred(node)) out.push(node);
  const children = node.props?.children;
  if (children) walk(children, pred, out);
  return out;
}

function makeStorage(initial = new Map()) {
  const data = new Map(initial);
  return {
    data,
    get length() { return data.size; },
    key(i) { return [...data.keys()][i] ?? null; },
    getItem(k) { return data.has(k) ? data.get(k) : null; },
    setItem(k, v) { data.set(k, String(v)); },
    removeItem(k) { data.delete(k); },
    clear() { data.clear(); },
  };
}

function setupGlobals(storage) {
  globalThis.localStorage = storage;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  globalThis.document = {
    hidden: false,
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
  };
}

function writeReactHooksStub(targetDir) {
  writeFileSync(join(targetDir, "react-hooks.mjs"), `
export * from ${JSON.stringify(reactUrl)};
export const useState = (init) => {
  const h = globalThis.__h; const k = h.i++;
  if (!(k in h.slots)) h.slots[k] = { v: typeof init === "function" ? init() : init };
  const set = (next) => { h.slots[k].v = typeof next === "function" ? next(h.slots[k].v) : next; };
  return [h.slots[k].v, set];
};
export const useRef = (init) => {
  const h = globalThis.__h; const k = h.i++;
  if (!(k in h.slots)) h.slots[k] = { current: init };
  return h.slots[k];
};
export const useCallback = (fn) => fn;
export const useMemo = (fn) => fn();
export const useLayoutEffect = (fn, deps) => { const h = globalThis.__h; const k = h.i++; h.effects.push({ idx: k, fn, deps }); };
export const useEffect = (fn, deps) => { const h = globalThis.__h; const k = h.i++; h.effects.push({ idx: k, fn, deps }); };
export const useSyncExternalStore = (_sub, get) => get();
`);
}

function writeDraftsStub(targetDir) {
  const code = transformSync("drafts.ts", readFileSync(join(ROOT, "src", "drafts.ts"), "utf8"), { lang: "ts" }).code
    .replace(/from "react"/g, 'from "./react-hooks.mjs"');
  writeFileSync(join(targetDir, "drafts.mjs"), code);
}

test("idea-2605: ContextAnswerForm preserves typed text on failure after form unmounts", async () => {
  const storage = makeStorage();
  setupGlobals(storage);
  const sub = join(dir, "ctx");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(sub, { recursive: true });
  writeReactHooksStub(sub);
  writeDraftsStub(sub);

  const toasts = [];
  const receipts = [];
  const prefilled = [];
  globalThis.__toasts = toasts;
  globalThis.__receipts = receipts;
  globalThis.__prefilled = prefilled;

  const stub = (name, body) => writeFileSync(join(sub, name), body);
  stub("chatContext.mjs", `export const closeContextAnswer = () => {}; export const useContextAnswer = () => null;`);
  stub("IdeaInbox.mjs", `export const isImeComposing = () => false; export const shouldComposerSubmit = () => false;`);
  stub("oneChatFoldReady.mjs", `export const foldTarget = () => null; export const useFoldReady = () => Boolean(globalThis.__foldReady);`);
  stub("oneChatPrefill.mjs", `export const getOneChatArmed = () => ({ chip: globalThis.__armedChip ?? null }); export const setOneChatChip = (c) => { globalThis.__armedChip = c; };`);
  stub("oneChatReceipts.mjs", `export const addOneChatReceipt = (...a) => globalThis.__receipts.push(a);`);
  stub("PinIdeas.mjs", `export const showPinToast = (msg) => globalThis.__toasts.push(msg);`);
  stub("prefillOverlordChat.mjs", `export const focusOneChat = () => {}; export const prefillOverlordChat = (...a) => globalThis.__prefilled.push(a);`);
  stub("prefs.mjs", `export const usePref = () => ["enter"];`);
  stub("userName.mjs", `export const useDeviceRole = () => "owner"; export const useLocalReadOnly = () => false;`);
  stub("sendGuard.mjs", transformSync("sendGuard.ts", readFileSync(join(ROOT, "src", "sendGuard.ts"), "utf8"), { lang: "ts" }).code);

  const src = readFileSync(join(ROOT, "src", "ContextAnswerForm.tsx"), "utf8");
  const code = transformSync("ContextAnswerForm.tsx", src, { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
    .replace(/from "react"/g, 'from "./react-hooks.mjs"')
    .replace(/from "\.\/([A-Za-z0-9_-]+)"/g, 'from "./$1.mjs"')
    + "\nexport { AnswerForm };\n";
  writeFileSync(join(sub, "ContextAnswerForm.mjs"), code);

  const { AnswerForm } = await import(pathToFileURL(join(sub, "ContextAnswerForm.mjs")).href);
  const { getDraft } = await import(pathToFileURL(join(sub, "drafts.mjs")).href);

  let rejectSend;
  const answer = {
    requestId: 42,
    agentId: "rn-ctx",
    question: "Which build?",
    send: () => new Promise((_res, rej) => { rejectSend = rej; }),
  };

  const h = makeHookHarness();
  globalThis.__h = h;
  const render = () => { h.begin(); const tree = AnswerForm({ answer }); h.flushEffects(); return tree; };

  let tree = render();
  const textarea = walk(tree, (n) => n.type === "textarea")[0];
  assert.ok(textarea, "expected textarea");
  textarea.props.onChange({ target: { value: "Keep this important reply" } });
  tree = render();

  const form = walk(tree, (n) => n.type === "form")[0];
  form.props.onSubmit({ preventDefault() {} });
  assert.ok(rejectSend, "send should be in flight");

  // Close/unmount the form while send is in flight, then fail the send.
  h.unmount();
  rejectSend(new Error("network down"));
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(getDraft("ctx-answer:42"), "", "ContextAnswerForm must not persist drafts to localStorage");
  assert.equal([...storage.data.keys()].some((k) => k.includes("ctx-answer:")), false, "localStorage must not receive ctx-answer keys");
  assert.ok(toasts.some((m) => m.includes("network down") && /draft/i.test(m)), `expected toast to mention failure and saved draft, got ${JSON.stringify(toasts)}`);

  // Reopening the same request in the same page shows the in-memory draft.
  const h2 = makeHookHarness();
  globalThis.__h = h2;
  const reopened = (() => { h2.begin(); const t = AnswerForm({ answer }); h2.flushEffects(); return t; })();
  const reopenedBox = walk(reopened, (n) => n.type === "textarea")[0];
  assert.ok(reopenedBox, "expected reopened textarea");
  assert.equal(reopenedBox.props.value, "Keep this important reply");

  // Failed send after unmount must not overwrite newer text typed in a reopened form.
  let rejectOld;
  const answerRace = {
    requestId: 43,
    agentId: "rn-ctx",
    question: "Race check?",
    send: () => new Promise((_res, rej) => { rejectOld = rej; }),
  };
  const h3 = makeHookHarness();
  globalThis.__h = h3;
  const render3 = () => { h3.begin(); const t = AnswerForm({ answer: answerRace }); h3.flushEffects(); return t; };
  let t3 = render3();
  walk(t3, (n) => n.type === "textarea")[0].props.onChange({ target: { value: "First attempt" } });
  t3 = render3();
  walk(t3, (n) => n.type === "form")[0].props.onSubmit({ preventDefault() {} });
  h3.unmount();

  const h4 = makeHookHarness();
  globalThis.__h = h4;
  const render4 = () => { h4.begin(); const t = AnswerForm({ answer: answerRace }); h4.flushEffects(); return t; };
  let t4 = render4();
  walk(t4, (n) => n.type === "textarea")[0].props.onChange({ target: { value: "Newer typed text" } });
  rejectOld(new Error("timeout"));
  await new Promise((r) => setTimeout(r, 20));
  const h5 = makeHookHarness();
  globalThis.__h = h5;
  const afterRaceTree = (() => { h5.begin(); const t = AnswerForm({ answer: answerRace }); h5.flushEffects(); return t; })();
  const afterRace = walk(afterRaceTree, (n) => n.type === "textarea")[0].props.value;
  assert.ok(afterRace.includes("First attempt") && afterRace.includes("Newer typed text"), `expected both texts kept without overwrite, got ${JSON.stringify(afterRace)}`);
});

let ctxReloadSeq = 0;
async function loadContextFormWithChat(storage) {
  setupGlobals(storage);
  const sub = join(dir, `ctx-reload-${++ctxReloadSeq}`);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(sub, { recursive: true });
  writeReactHooksStub(sub);
  const stub = (name, body) => writeFileSync(join(sub, name), body);
  stub("panes.mjs", `export const openAgent = () => {};`);
  stub("IdeaInbox.mjs", `export const isImeComposing = () => false; export const shouldComposerSubmit = () => false;`);
  stub("oneChatFoldReady.mjs", `export const foldTarget = () => null; export const useFoldReady = () => Boolean(globalThis.__foldReady);`);
  stub("oneChatPrefill.mjs", `export const getOneChatArmed = () => ({ chip: globalThis.__armedChip ?? null }); export const setOneChatChip = (c) => { globalThis.__armedChip = c; };`);
  stub("oneChatReceipts.mjs", `export const addOneChatReceipt = () => {};`);
  stub("PinIdeas.mjs", `export const showPinToast = (msg) => globalThis.__toasts?.push(msg);`);
  stub("prefillOverlordChat.mjs", `export const focusOneChat = () => {}; export const prefillOverlordChat = () => {};`);
  stub("prefs.mjs", `export const usePref = () => ["enter"];`);
  stub("userName.mjs", `export const useDeviceRole = () => "owner"; export const useLocalReadOnly = () => false;`);
  stub("sendGuard.mjs", transformSync("sendGuard.ts", readFileSync(join(ROOT, "src", "sendGuard.ts"), "utf8"), { lang: "ts" }).code);

  const chatSrc = readFileSync(join(ROOT, "src", "chatContext.ts"), "utf8");
  const chatCode = transformSync("chatContext.ts", chatSrc, { lang: "ts" }).code
    .replace(/from "react"/g, 'from "./react-hooks.mjs"')
    .replace(/from "\.\/([A-Za-z0-9_-]+)"/g, 'from "./$1.mjs"');
  writeFileSync(join(sub, "chatContext.mjs"), chatCode);

  const formSrc = readFileSync(join(ROOT, "src", "ContextAnswerForm.tsx"), "utf8");
  const formCode = transformSync("ContextAnswerForm.tsx", formSrc, { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
    .replace(/from "react"/g, 'from "./react-hooks.mjs"')
    .replace(/from "\.\/([A-Za-z0-9_-]+)"/g, 'from "./$1.mjs"')
    + "\nexport { AnswerForm };\n";
  writeFileSync(join(sub, "ContextAnswerForm.mjs"), formCode);

  const chat = await import(pathToFileURL(join(sub, "chatContext.mjs")).href);
  const form = await import(pathToFileURL(join(sub, "ContextAnswerForm.mjs")).href);
  return { chat, form };
}

test("ContextAnswerForm: never leaks across reload counter reset, agent/question change, and purges legacy localStorage keys", async () => {
  const storage = makeStorage(new Map([
    ["vs.draft:ctx-answer:1", "Stale secret for agent A"],
    ["ctx-answer:2", "Legacy raw key"],
    ["vs.draft:pin-reply:keep", "Unrelated draft stays"],
  ]));

  const page1 = await loadContextFormWithChat(storage);
  assert.equal(storage.getItem("vs.draft:ctx-answer:1"), null, "legacy vs.draft:ctx-answer key must be purged on load");
  assert.equal(storage.getItem("ctx-answer:2"), null, "legacy ctx-answer key must be purged on load");
  assert.equal(storage.getItem("vs.draft:pin-reply:keep"), "Unrelated draft stays", "unrelated drafts must remain");

  // Agent A opens first request -> requestId 1.
  page1.chat.openContextAnswer({
    agentId: "agent-a",
    question: "Deploy prod?",
    send: async () => {},
  }, () => {});
  const h1 = makeHookHarness();
  globalThis.__h = h1;
  const render1 = () => { h1.begin(); const t = page1.form.ContextAnswerForm({ agentId: "agent-a" }); h1.flushEffects(); return t; };
  const inner1 = render1();
  const h1Inner = makeHookHarness();
  globalThis.__h = h1Inner;
  const render1Inner = () => { h1Inner.begin(); const t = page1.form.AnswerForm({ answer: inner1.props.answer }); h1Inner.flushEffects(); return t; };
  assert.equal(inner1.props.answer.requestId, 1);
  let t1 = render1Inner();
  walk(t1, (n) => n.type === "textarea")[0].props.onChange({ target: { value: "Agent A confidential draft" } });
  t1 = render1Inner();
  assert.equal(walk(t1, (n) => n.type === "textarea")[0].props.value, "Agent A confidential draft");
  assert.equal([...storage.data.keys()].some((k) => k.includes("ctx-answer:")), false, "typing must not write ctx-answer to localStorage");

  // Same-page different agent or different question with colliding requestId must not see A's draft.
  for (const other of [
    { requestId: 1, agentId: "agent-b", question: "Deploy prod?", send: async () => {} },
    { requestId: 1, agentId: "agent-a", question: "Delete database?", send: async () => {} },
  ]) {
    const ho = makeHookHarness();
    globalThis.__h = ho;
    const to = (() => { ho.begin(); const t = page1.form.AnswerForm({ answer: other }); ho.flushEffects(); return t; })();
    assert.equal(walk(to, (n) => n.type === "textarea")[0].props.value, "", "colliding requestId for other agent/question must start empty");
  }

  // Real reload: fresh module instances share the same localStorage, counter restarts at 1 for agent B.
  const page2 = await loadContextFormWithChat(storage);
  page2.chat.openContextAnswer({
    agentId: "agent-b",
    question: "Approve refund?",
    send: async () => {},
  }, () => {});
  const h2 = makeHookHarness();
  globalThis.__h = h2;
  const inner2 = (() => { h2.begin(); const t = page2.form.ContextAnswerForm({ agentId: "agent-b" }); h2.flushEffects(); return t; })();
  assert.equal(inner2.props.answer.requestId, 1, "counter restarted at 1 after reload");
  const h2Inner = makeHookHarness();
  globalThis.__h = h2Inner;
  const t2 = (() => { h2Inner.begin(); const t = page2.form.AnswerForm({ answer: inner2.props.answer }); h2Inner.flushEffects(); return t; })();
  assert.equal(walk(t2, (n) => n.type === "textarea")[0].props.value, "", "agent B must never see agent A's draft after reload");
});

test("ContextAnswerForm: fromChat success clears an older draft held for that request", async () => {
  const storage = makeStorage();
  const page = await loadContextFormWithChat(storage);
  const sent = [];
  const answer = {
    requestId: 7,
    agentId: "agent-chat",
    question: "Which target?",
    send: async (text) => { sent.push(text); },
  };

  globalThis.__foldReady = true;
  globalThis.__armedChip = null;
  const h = makeHookHarness();
  globalThis.__h = h;
  const render = () => { h.begin(); const t = page.form.AnswerForm({ answer }); h.flushEffects(); return t; };

  // Mount folded so One Chat chip is armed.
  let tree = render();
  const chip = globalThis.__armedChip;
  assert.ok(chip, "expected One Chat chip armed");

  // Click "Answer in One Chat" / type an older draft in the form box (simulating older draft held for this request).
  const ansBtn = walk(tree, (n) => n.type === "button" && n.props.children === "Answer in One Chat")[0];
  assert.ok(ansBtn);
  // Simulate box holding an older draft by switching via textarea onChange after revealing it via send failure or direct memory draft:
  // If we unmount after typing, wait — to type into the box while chip is already armed, temporarily turn off fold and re-render.
  globalThis.__foldReady = false;
  tree = render();
  walk(tree, (n) => n.type === "textarea")[0].props.onChange({ target: { value: "Older draft in box" } });
  tree = render();
  assert.equal(walk(tree, (n) => n.type === "textarea")[0].props.value, "Older draft in box");

  // Send a DIFFERENT reply via One Chat's chip.
  const receipt = await chip.payload.send("Newer reply from One Chat");
  assert.deepEqual(sent, ["Newer reply from One Chat"]);
  assert.match(receipt, /sent: Newer reply from One Chat/);

  // Reopen the same request: older draft must have been cleared.
  h.unmount();
  const h2 = makeHookHarness();
  globalThis.__h = h2;
  const reopened = (() => { h2.begin(); const t = page.form.AnswerForm({ answer }); h2.flushEffects(); return t; })();
  assert.equal(walk(reopened, (n) => n.type === "textarea")[0].props.value, "", "older draft must be cleared after fromChat success");
});

test("ContextAnswerForm: failed mounted send shows 'Not sent, your text is kept.' before raw error", async () => {
  const storage = makeStorage();
  const page = await loadContextFormWithChat(storage);
  globalThis.__foldReady = false;
  const answer = {
    requestId: 8,
    agentId: "agent-err",
    question: "Retry?",
    send: async () => { throw new Error("runner offline"); },
  };
  const h = makeHookHarness();
  globalThis.__h = h;
  const render = () => { h.begin(); const t = page.form.AnswerForm({ answer }); h.flushEffects(); return t; };

  let tree = render();
  walk(tree, (n) => n.type === "textarea")[0].props.onChange({ target: { value: "Keep me" } });
  tree = render();
  walk(tree, (n) => n.type === "form")[0].props.onSubmit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  tree = render();
  const alert = walk(tree, (n) => n.props?.role === "alert")[0];
  assert.ok(alert, "expected role=alert on failed send");
  assert.equal(alert.props.children, "Not sent, your text is kept. runner offline");
  assert.equal(walk(tree, (n) => n.type === "textarea")[0].props.value, "Keep me");
});

test("idea-2605: PinGrid QuickReply sends once on same-tick double submit and keeps text on failure after unmount", async () => {
  const storage = makeStorage();
  setupGlobals(storage);
  const sub = join(dir, "pingrid");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(sub, { recursive: true });
  writeReactHooksStub(sub);
  writeDraftsStub(sub);

  const sent = [];
  const toasts = [];
  let rejectNext = null;
  globalThis.__sent = sent;
  globalThis.__toasts = toasts;
  globalThis.__sendHandler = (id, msg) => new Promise((_res, rej) => {
    sent.push([id, msg]);
    rejectNext = rej;
  });

  const stub = (name, body) => writeFileSync(join(sub, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
  stub("AttentionList.mjs", "export const AttentionBadge = () => null;");
  stub("paseo.mjs", "export const getPaseoState = () => ({ agents: new Map() }); export const markAgentRead = () => {}; export const sendMessage = (id, msg) => globalThis.__sendHandler(id, msg);");
  stub("runnerBridge.mjs", "export const isRunnerId = () => false; export const runnerHandle = () => null;");
  stub("demoFlag.mjs", "export const DEMO = false;");
  stub("oneChatPrefill.mjs", "export const oneChatFoldOn = () => false; export const setOneChatRecipient = () => {};");
  stub("paletteOneChat.mjs", "export const oneChatOnScreen = () => false;");
  stub("openOneChat.mjs", "export const openOneChat = async () => false;");
  stub("prefillOverlordChat.mjs", "export const focusOneChat = () => {};");
  stub("CommandPalette.mjs", "export const openContextMenu = () => {};");
  stub("demo.mjs", "export const demoTimeline = () => [];");
  stub("pins.mjs", "export const chipIconSrc = () => ''; export const hasLooksDone = () => false; export const isActivePinWorker = () => false; export const pinMembers = () => []; export const gridPinsForSquad = () => []; export const hubPinForSquad = () => null; export const isHubPin = () => false; export const liveBuddyDupes = () => []; export const liveBuddyId = () => null; export const looksDoneFor = () => null; export const LOOKS_DONE_MARKER = ''; export const perfectionPin = () => null; export const pinsForSquad = () => ({ pinned: [] }); export const quickBugsChipState = () => ({}); export const quickWorkflowsChipState = () => ({}); export const SEND_TO_MARKER = ''; export const snapChipSize = (n) => n; export const topicOfBrainstorm = () => ''; export const withoutSpinOffFence = (l) => l;");
  stub("pinActions.mjs", "export const createQuickBugsPin = () => {}; export const createQuickWorkflowsPin = () => {}; export const keepPinBuddy = async () => ({ failed: [] }); export const openBriefEditor = () => {}; export const openPin = async () => null;");
  stub("pinFocus.mjs", "export const openPinMember = () => {}; export const usePinFocus = () => null;");
  stub("panes.mjs", "export const useIsShown = () => true;");
  stub("PinIdeas.mjs", "export const IdeaBox = () => null; export const IdeaPlusTile = () => null; export const noteSendTo = () => {}; export const SendToCard = () => null; export const showPinToast = (m) => globalThis.__toasts.push(m); export const SpinOffCard = () => null; export const useSendTo = () => null; export const useSpinOff = () => null;");
  stub("PinMenu.mjs", "export const PinMenu = () => null;");
  stub("PinDone.mjs", "export const DoneRow = () => null; export const DoneShelf = () => null; export const LooksDoneCard = () => null; export const useDoneShelfOpen = () => [false, () => {}];");
  stub("teams.mjs", "export const countsAsNeedsYou = () => false; export const getBrainstormThresholds = () => ({}); export const isHubLane = () => false; export const isHubLaneId = () => false; export const saveTeams = () => {}; export const laneCodeOf = () => ''; export const ordOf = () => 0;");
  stub("ui.mjs", "export const ConfirmButton = () => null; export const StatusDot = () => null; export const usePaneClass = () => '';");
  stub("pixel.mjs", "export const Avatar = () => null; export const TeamEmblem = () => null;");
  stub("UsageDashboard.mjs", "export const UsageDashboard = () => null;");
  stub("identity.mjs", "export const laneCodeFor = () => ''; export const agentDisplayName = () => '';");
  stub("PixelIcon.mjs", "export const PixelIcon = () => null;");
  stub("pinFocusLogic.mjs", "export const pickLead = () => null;");
  stub("useBotFace.mjs", "export const useDpr = () => 1; export const useImageOk = () => false; export const useTheme = () => 'dark';");
  stub("uiScale.mjs", "export const useUiScale = () => 1;");
  stub("sendGuard.mjs", transformSync("sendGuard.ts", readFileSync(join(ROOT, "src", "sendGuard.ts"), "utf8"), { lang: "ts" }).code);

  const src = readFileSync(join(ROOT, "src", "PinGrid.tsx"), "utf8");
  const code = transformSync("PinGrid.tsx", src, { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
    .replace(/from "react"/g, 'from "./react-hooks.mjs"')
    .replace(/from "\.\/([A-Za-z0-9_-]+)"/g, 'from "./$1.mjs"')
    + "\nexport { QuickReply };\n";
  writeFileSync(join(sub, "PinGrid.mjs"), code);

  const { QuickReply } = await import(pathToFileURL(join(sub, "PinGrid.mjs")).href);
  const { getDraft } = await import(pathToFileURL(join(sub, "drafts.mjs")).href);
  const pin = { lane: { id: "bug", name: "Bugs" }, brainstorm: { agent: { id: "rn-buddy-1" } } };

  const h = makeHookHarness();
  globalThis.__h = h;
  const render = () => { h.begin(); const tree = QuickReply({ pin }); h.flushEffects(); return tree; };

  let tree = render();
  const input = walk(tree, (n) => n.type === "input")[0];
  assert.ok(input, "expected reply input");
  input.props.onChange({ target: { value: "Do not send twice" } });
  tree = render();

  const form = walk(tree, (n) => n.type === "form")[0];
  // Two same-tick submits before React re-renders.
  form.props.onSubmit({ preventDefault() {} });
  form.props.onSubmit({ preventDefault() {} });
  assert.equal(sent.length, 1, `expected single send on same-tick double submit, got ${sent.length}`);

  // Unmount while in flight, then fail: text must be preserved where it can be resent.
  h.unmount();
  rejectNext(new Error("runner unreachable"));
  await new Promise((r) => setTimeout(r, 20));

  const savedDraft = getDraft("pin-reply:rn-buddy-1");
  assert.equal(savedDraft, "Do not send twice", `expected failed text saved in draft, got ${JSON.stringify(savedDraft)}`);
  assert.ok(toasts.some((m) => m.includes("runner unreachable") && /draft/i.test(m)), `expected toast on unmount failure, got ${JSON.stringify(toasts)}`);

  // Failed send must not overwrite newer text typed since submit.
  let resolveSecond;
  globalThis.__sendHandler = (id, msg) => new Promise((res, rej) => {
    sent.push([id, msg]);
    if (msg === "Old reply") rejectNext = rej;
    else resolveSecond = res;
  });
  const h2 = makeHookHarness();
  globalThis.__h = h2;
  const render2 = () => { h2.begin(); const t = QuickReply({ pin: { lane: { id: "bug", name: "Bugs" }, brainstorm: { agent: { id: "rn-buddy-2" } } } }); h2.flushEffects(); return t; };
  let t2 = render2();
  walk(t2, (n) => n.type === "input")[0].props.onChange({ target: { value: "Old reply" } });
  t2 = render2();
  walk(t2, (n) => n.type === "form")[0].props.onSubmit({ preventDefault() {} });
  h2.unmount();

  const h3 = makeHookHarness();
  globalThis.__h = h3;
  const render3 = () => { h3.begin(); const t = QuickReply({ pin: { lane: { id: "bug", name: "Bugs" }, brainstorm: { agent: { id: "rn-buddy-2" } } } }); h3.flushEffects(); return t; };
  let t3 = render3();
  walk(t3, (n) => n.type === "input")[0].props.onChange({ target: { value: "Newer reply" } });
  rejectNext(new Error("still down"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getDraft("pin-reply:rn-buddy-2"), "Newer reply", "failed send must not overwrite newer typed text");

  // Successful send clears draft only when unchanged since submit.
  t3 = render3();
  walk(t3, (n) => n.type === "form")[0].props.onSubmit({ preventDefault() {} });
  t3 = render3();
  walk(t3, (n) => n.type === "input")[0].props.onChange({ target: { value: "Edited while sending" } });
  resolveSecond();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getDraft("pin-reply:rn-buddy-2"), "Edited while sending", "success must not clear newer edits");

  t3 = render3();
  walk(t3, (n) => n.type === "form")[0].props.onSubmit({ preventDefault() {} });
  resolveSecond();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getDraft("pin-reply:rn-buddy-2"), "", "success clears unchanged draft");
});
