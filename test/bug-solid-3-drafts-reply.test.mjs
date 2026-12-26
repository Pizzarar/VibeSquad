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

function makeStorage() {
  const data = new Map();
  return {
    data,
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
  stub("oneChatFoldReady.mjs", `export const foldTarget = () => null; export const useFoldReady = () => false;`);
  stub("oneChatPrefill.mjs", `export const getOneChatArmed = () => ({ chip: null }); export const setOneChatChip = () => {};`);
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

  assert.equal(getDraft("ctx-answer:42"), "Keep this important reply", `expected failed text saved in ctx-answer draft, got ${JSON.stringify(getDraft("ctx-answer:42"))}`);
  assert.ok(toasts.some((m) => m.includes("network down") && /draft/i.test(m)), `expected toast to mention failure and saved draft, got ${JSON.stringify(toasts)}`);

  // Reopening the form shows the saved draft.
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
  const afterRace = getDraft("ctx-answer:43");
  assert.ok(afterRace.includes("First attempt") && afterRace.includes("Newer typed text"), `expected both texts kept without overwrite, got ${JSON.stringify(afterRace)}`);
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
