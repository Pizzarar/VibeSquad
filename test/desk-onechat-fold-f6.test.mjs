// idea-3240 F6: Ctrl+K inline edit in the Files tab drafts into One Chat instead of opening its own prompt box.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import { browserSkipReason, findBrowser, REPO_ROOT, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import * as L from "../src/inlineEditLogic.ts";
import * as pending from "../src/pendingSend.ts";
import { composeMessage } from "../src/attachments.ts";

const VIEW = "one\ntwo\nthree\nfour\n";
const RANGE = { from: 2, to: 3 };

/** src/InlineEdit.tsx with its app imports stubbed; `w` is the fake world the stubs read. */
async function loadInlineEdit(w) {
  globalThis.__f6 = w;
  // A nonce per load: data: modules are cached by URL, and the stubs and the sessions map must be fresh for each test.
  const nonce = `/* ${Math.random()} */`;
  const url = (code) => `data:text/javascript,${encodeURIComponent(nonce + code)}`;
  const file = (f) => new URL(`../src/${f}.ts`, import.meta.url).href;
  const imports = {
    // Same react, but a session can be read outside a render.
    react: url(`export * from ${JSON.stringify(import.meta.resolve("react"))}; export const useSyncExternalStore = (_s, get) => get();`),
    "react/jsx-runtime": import.meta.resolve("react/jsx-runtime"),
    "./paseo": url("const w = globalThis.__f6; export const getPaseoState = () => ({ agents: w.agents }), sendMessage = (...a) => w.send(...a), subscribePaseo = (f) => (w.paseo.add(f), () => w.paseo.delete(f)), usePaseo = () => ({ agents: w.agents });"),
    "./demoFlag": url("export const DEMO = false;"),
    "./vsFiles": url("const w = globalThis.__f6; export const vsReadFile = async () => { const bytes = new TextEncoder().encode(w.disk); return { bytes, size: bytes.length, modifiedAt: 't' + w.disk.length }; }, vsWatchFile = (_c, _p, f) => { w.onDisk = f; return () => { w.onDisk = () => {}; }; }, vsWriteFile = async () => ({});"),
    "./panes": url("export const getPanes = () => ({});"),
    "./ui": url("export const cleanTitle = (t) => t ?? '';"),
    "./RightDock": url("export const openRightDockTab = () => {};"),
    "./drafts": url("const w = globalThis.__f6; export const getDraft = (k) => w.drafts[k] ?? '';"),
    "./openOneChat": file("openOneChat"),
    "./prefillOverlordChat": url("const w = globalThis.__f6; export const prefillOverlordChat = (id, t) => { const k = id + ':draft'; w.prefills++; w.drafts[k] = w.drafts[k] ? w.drafts[k] + '\\n' + t : t; };"),
    "./pendingSend": file("pendingSend"),
    "./hunkUndo": file("hunkUndo"),
    "./inlineEditLogic": file("inlineEditLogic"),
  };
  const { code } = transformSync("InlineEdit.tsx", readFileSync(new URL("../src/InlineEdit.tsx", import.meta.url), "utf8"), { lang: "tsx", jsx: { runtime: "automatic" } });
  return import(url(code.replace(/from "([^"]+)"/g, (_m, id) => `from ${JSON.stringify(imports[id] ?? import.meta.resolve(id))}`)));
}

function world({ target = "ov", cwd = "/repo" } = {}) {
  const w = { agents: new Map([["ov", { id: "ov", cwd, title: "Overlord", status: "idle" }]]), paseo: new Set(), disk: VIEW, drafts: {}, prefills: 0, sent: [], onDisk: () => {} };
  w.send = async (id, text) => { w.sent.push([id, text]); };
  // Just the DOM draftInlineEdit reads: an open One Chat panel with a recipient, and no composer box (caret is covered in the browser test).
  const panel = { querySelector: (q) => (q === "[data-target-id]" && target ? { dataset: { targetId: target } } : null) };
  globalThis.document = { querySelector: (q) => (q === "#shell-v2-overlord-chat" || q === ".shell-v2-right-stack" ? panel : null) };
  globalThis.window = { setTimeout: () => 0 };
  return w;
}
const flush = () => new Promise((r) => setTimeout(r, 5));
const session = (m) => m.useInlineSession("/repo", "src/a.ts");
const banner = (m) => renderToStaticMarkup(createElement(m.InlineEditReview, { session: session(m) }));

test("flag: default ON, \"0\" turns it off, unreadable storage stays ON", () => {
  assert.equal(L.inlineEditFolds(() => null), true);
  assert.equal(L.inlineEditFolds((k) => (k === "vs.onechat.fold.f6" ? "0" : null)), false);
  assert.equal(L.inlineEditFolds(() => { throw new Error("blocked"); }), true);
});

test("path is relative inside the One Chat agent's folder, absolute outside it", () => {
  assert.equal(L.pathForAgent("/repo", "/repo/sub", "a.ts"), "sub/a.ts");
  assert.equal(L.pathForAgent("/repo", "/wt/x", "src/a.ts"), "/wt/x/src/a.ts");
  assert.equal(L.pathForAgent(null, "/wt/x", "src/a.ts"), "/wt/x/src/a.ts");
});

test("the draft, once the slot is typed over, sends byte for byte what the old box sent", async () => {
  const w = world();
  const m = await loadInlineEdit(w);
  assert.equal(await m.startInlineEdit({ cwd: "/repo", path: "src/a.ts", agentId: "ov", agentRel: "src/a.ts", agentTitle: "Overlord", range: RANGE, instruction: "rename two to deux", viewText: VIEW }), null);
  const [[to, old]] = w.sent;
  assert.equal(await m.draftInlineEdit({ cwd: "/repo", path: "src/a.ts", range: RANGE, viewText: VIEW }), null);
  assert.equal(w.sent.length, 1, "drafting never sends");
  const typed = w.drafts[`${to}:draft`].replace(L.EDIT_SLOT, "rename two to deux");
  assert.equal(await composeMessage(typed, []), old);
  m.dismissInlineEdit("/repo", "src/a.ts");
});

test("a second Ctrl+K on the same lines doesn't add a second copy; other lines do", async () => {
  const w = world();
  const m = await loadInlineEdit(w);
  const go = (range) => m.draftInlineEdit({ cwd: "/repo", path: "src/a.ts", range, viewText: VIEW });
  await go(RANGE); await go(RANGE);
  assert.equal(w.prefills, 1);
  await go({ from: 4, to: 4 });
  assert.equal(w.prefills, 2);
  m.dismissInlineEdit("/repo", "src/a.ts");
});

test("refusals: no recipient, and a file that changed on disk; neither writes a draft", async () => {
  let w = world({ target: null });
  let m = await loadInlineEdit(w);
  const go = () => m.draftInlineEdit({ cwd: "/repo", path: "src/a.ts", range: RANGE, viewText: VIEW });
  assert.match(await go(), /no one to send this to/);
  assert.equal(w.prefills, 0);
  w = world(); w.disk = "changed\n";
  m = await loadInlineEdit(w);
  assert.match(await go(), /changed on disk/);
  assert.equal(w.prefills, 0);
});

test("the Keep/Undo review waits for the One Chat send, then shows the agent's changes", async () => {
  pending.resetPending();
  const w = world();
  const m = await loadInlineEdit(w);
  await m.draftInlineEdit({ cwd: "/repo", path: "src/a.ts", range: RANGE, viewText: VIEW });
  assert.match(banner(m), /In One Chat, not sent yet/);
  assert.doesNotMatch(banner(m), /is working/);
  // Someone else's save before the send is the new baseline, not a change to review.
  w.disk = "zero\n" + VIEW; w.onDisk(); await flush();
  assert.equal(session(m).phase, "pending");
  assert.match(banner(m), /changed after this was drafted/);
  assert.doesNotMatch(banner(m), /inline-edit-hunk"/);
  // Another message to the same agent isn't this edit.
  pending.addPending("ov", "status?");
  assert.equal(session(m).drafted, true);
  const text = w.drafts["ov:draft"].replace(L.EDIT_SLOT, "deux");
  pending.markDelivered(pending.addPending("ov", text));
  assert.equal(session(m).drafted, false);
  assert.equal(session(m).sent, text);
  assert.match(banner(m), /Overlord is working/);
  w.disk = w.disk.replace("two", "deux"); w.onDisk(); await flush();
  assert.match(banner(m), /1 change to review \(\+1 −1\)/);
  m.dismissInlineEdit("/repo", "src/a.ts");
});

test("a failed One Chat send keeps the review open for its Retry; dismissing stops watching", async () => {
  pending.resetPending();
  const w = world();
  const m = await loadInlineEdit(w);
  await m.draftInlineEdit({ cwd: "/repo", path: "src/a.ts", range: RANGE, viewText: VIEW });
  const id = pending.addPending("ov", w.drafts["ov:draft"]);
  pending.failPending(id, "offline");
  assert.equal(session(m).phase, "pending");
  pending.retryPending(id); pending.markDelivered(id);
  w.agents.set("ov", { ...w.agents.get("ov"), status: "running" }); w.paseo.forEach((f) => f());
  w.agents.set("ov", { ...w.agents.get("ov"), status: "idle" }); w.paseo.forEach((f) => f()); await flush();
  assert.equal(session(m).phase, "untouched");
  m.dismissInlineEdit("/repo", "src/a.ts");
  assert.equal(w.paseo.size, 0);
  assert.equal(session(m), null);
});

// ---- the real app -------------------------------------------------------------------------------

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const SHOTS = process.env.UPDATE_SHOTS === "1" ? path.join(REPO_ROOT, "docs", "shots", "desk-oc-f6") : null;

async function openFiles(openPage, baseUrl, { fold, theme = "dark", width = 1440, height = 900, skin = "off", agent = "demo-lead-vs" }) {
  const { page } = await openPage({
    url: baseUrl + `/?demo=1&riff=1&team=vibesquad&agent=${agent}`,
    contextOptions: { viewport: { width, height }, colorScheme: theme },
    initScript: `for (const [k, v] of Object.entries(${JSON.stringify({ "vs.skin": skin, "vs.vibePicked": "1", "vs.shell": "v2", "vs.context-panel.tab": "Files", ...(fold ? {} : { "vs.onechat.fold.f6": "0" }) })})) localStorage.setItem(k, v)`,
    routeHandlers: [["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
  });
  await page.getByTestId("boring-context-panel").waitFor({ timeout: 20_000 });
  if (await page.getByTestId("boring-context-panel").getAttribute("data-open") === "false") await page.getByTestId("boring-context-toggle").click();
  return page;
}
async function ctrlK(page) {
  await page.getByTestId("files-edit-btn").click();
  const editor = page.getByTestId("files-editor-textarea");
  await editor.evaluate((el) => { el.focus(); el.setSelectionRange(0, 3); });
  await page.keyboard.press("Control+k");
}
async function openDemoFile(page) {
  const row = page.getByTestId("boring-context-body").getByText(/\.(ts|tsx|json|mjs)$/).first();
  await row.waitFor({ timeout: 15_000 });
  await row.click();
  await page.getByTestId("files-edit-btn").waitFor({ timeout: 15_000 });
}
// Visible = inside the viewport AND not clipped by any scrolling/overflow ancestor (the Files panel clips at ~520px at 1440).
const visibleBox = () => {
  const el = document.querySelector('[data-testid="inline-edit-status"]');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  let top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom);
  for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
    if (getComputedStyle(p).overflowY === "visible") continue;
    const c = p.getBoundingClientRect();
    top = Math.max(top, c.top); bottom = Math.min(bottom, c.bottom);
  }
  return { full: r.height > 0 && bottom - top >= r.height - 1, top, bottom, rect: { y: r.top, h: r.height } };
};
const statusInView = async (page) => {
  await page.getByTestId("inline-edit-status").waitFor({ timeout: 10_000 });
  await page.waitForFunction(`(${visibleBox})()?.full`, null, { timeout: 5_000 }).catch(() => {});
  const v = await page.evaluate(visibleBox);
  assert.ok(v && v.full, `Keep/Undo status is fully visible (viewport and panel clip): ${JSON.stringify(v)}`);
};
const shot = async (page, name) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name) }); } };

for (const theme of ["dark", "light"]) {
  test(`flag ON (${theme}): Ctrl+K opens One Chat with the draft and the slot selected; no prompt box`, { skip }, async (t) => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
      const page = await openFiles(openPage, baseUrl, { fold: true, theme });
      await openDemoFile(page);
      await ctrlK(page);
      const box = page.locator("#shell-v2-overlord-chat .composer textarea");
      await page.waitForFunction((slot) => {
        const el = document.activeElement;
        return el instanceof HTMLTextAreaElement && !!el.closest("#shell-v2-overlord-chat") && el.value.slice(el.selectionStart, el.selectionEnd) === slot;
      }, L.EDIT_SLOT, { timeout: 10_000 });
      assert.match(await box.inputValue(), /^Edit .+ line 1: \[what should change\]\. Only change those lines/);
      assert.equal(await page.getByTestId("inline-edit-box").count(), 0);
      assert.equal(await page.getByTestId("inline-edit-input").count(), 0);
      assert.match(await page.getByTestId("inline-edit-status").innerText(), /In One Chat, not sent yet/);
      await statusInView(page);
      const r = await box.boundingBox();
      const vp = page.viewportSize();
      assert.ok(r && r.y >= 0 && r.y + r.height <= vp.height + 1 && r.x >= 0 && r.x + r.width <= vp.width + 1, `One Chat text box is inside the viewport: ${JSON.stringify(r)}`);
      await shot(page, `1440-${theme}-after.png`);
      await page.keyboard.type("add a title");
      assert.match(await box.inputValue(), /line 1: add a title\. Only change/);
    });
  });
  test(`flag OFF (${theme}): the old prompt box still opens in the Files tab`, { skip }, async (t) => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
      const page = await openFiles(openPage, baseUrl, { fold: false, theme });
      await openDemoFile(page);
      await ctrlK(page);
      await page.getByTestId("inline-edit-input").waitFor({ timeout: 10_000 });
      assert.equal(await page.getByTestId("inline-edit-send").count(), 1);
      assert.equal(await page.getByTestId("inline-edit-status").count(), 0);
      await shot(page, `1440-${theme}-before.png`);
    });
  });
}

for (const [width, height] of [[1920, 1080]]) {
  test(`flag ON at ${width}px: draft box is inside the viewport`, { skip }, async (t) => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
      const page = await openFiles(openPage, baseUrl, { fold: true, width, height });
      await openDemoFile(page);
      await ctrlK(page);
      const box = page.locator("#shell-v2-overlord-chat .composer textarea");
      await page.waitForFunction((slot) => {
        const el = document.activeElement;
        return el instanceof HTMLTextAreaElement && !!el.closest("#shell-v2-overlord-chat") && el.value.slice(el.selectionStart, el.selectionEnd) === slot;
      }, L.EDIT_SLOT, { timeout: 10_000 });
      await statusInView(page);
      const r = await box.boundingBox();
      assert.ok(r && r.y >= 0 && r.y + r.height <= height + 1, `box inside viewport vertically: ${JSON.stringify(r)}`);
      await shot(page, `${width}-dark-after.png`);
    });
  });
}

test("narrow new look: Ctrl+K brings the chat in front of the page, also the second time on the same lines", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    // In the new look (idea-3616 / c770f3751), Overlord links focus One Chat directly; a worker opens the page drawer with Files.
    const page = await openFiles(openPage, baseUrl, { fold: true, skin: "final-mock", width: 1000, agent: "demo-impl-1" });
    const flip = page.getByTestId("shell-v2-chat-switch");
    const box = page.locator("#shell-v2-overlord-chat .composer textarea");
    const slotSelected = () => page.waitForFunction((slot) => {
      const el = document.activeElement;
      return el instanceof HTMLTextAreaElement && !!el.closest("#shell-v2-overlord-chat") && el.value.slice(el.selectionStart, el.selectionEnd) === slot;
    }, L.EDIT_SLOT, { timeout: 10_000 });
    await openDemoFile(page);
    await ctrlK(page);
    await slotSelected();
    assert.equal(await flip.innerText(), "Back to page");
    const draft = await box.inputValue();
    await flip.click();
    assert.equal(await box.isVisible(), false);
    await page.getByTestId("files-editor-textarea").evaluate((el) => { el.focus(); el.setSelectionRange(0, 3); });
    await page.keyboard.press("Control+k");
    await slotSelected();
    assert.equal(await flip.innerText(), "Back to page");
    assert.equal(await box.inputValue(), draft, "no second copy");
  });
});

test("flag ON at 320px: no Files panel or One Chat shell, so Ctrl+K never reaches the fold (phone keeps the old path)", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=demo-lead-vs",
      contextOptions: { viewport: { width: 320, height: 700 } },
      initScript: `for (const [k, v] of Object.entries({"vs.skin":"off","vs.vibePicked":"1","vs.shell":"v2","vs.context-panel.tab":"Files"})) localStorage.setItem(k, v)`,
      routeHandlers: [["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
    });
    await page.waitForLoadState("load");
    await page.waitForTimeout(1500);
    assert.equal(await page.locator("#shell-v2-overlord-chat .composer textarea").count(), 0, "no One Chat composer at 320px");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "no horizontal overflow at 320px");
    await shot(page, "320-dark-after.png");
  });
});
