import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "rolldown";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// ── the store and the shared Classic sequence, with only the runner calls faked ──
const FAKES = {
  "./paseo": `const S = globalThis.__swap;
    export const spawnTeamAgent = (r) => S.spawnTeamAgent(r), updateAgent = (id, u) => S.updateAgent(id, u), sendMessage = async (id, t) => S.calls.push(["send", id, t]);
    export const getPaseoState = () => ({ agents: S.agents });`,
  "./TeamActions": `export const buildName = (i) => ({ title: "Feat" + i.ord, labels: { team: i.team, lane: i.laneId, role: "lead", profile: i.profile, ord: i.ord } });`,
  "./TeamFeed": `export const postLog = async (t, e) => { globalThis.__swap.calls.push(["log", e.text]); };`,
  "./demoFlag": `export const DEMO = false;`,
};
const S = (globalThis.__swap = { calls: [], agents: new Map() });
const dir = mkdtempSync(join(tmpdir(), "one-chat-swap-"));
const entry = join(ROOT, "test", "one-chat-swap-entry.js");
const bundle = await rolldown({
  input: entry, platform: "node",
  plugins: [{
    name: "fakes",
    resolveId(source) { if (source === entry) return entry; if (FAKES[source]) return `\0fake:${source}`; },
    load(id) {
      if (id.startsWith("\0fake:")) return FAKES[id.slice(6)];
      if (id === entry) return `export * from "../src/oneChatSwap.ts"; export { getDraft, setDraft } from "../src/drafts.ts"; export { getProfilesState } from "../src/profiles.ts"; export { enqueueQueued, takeQueued } from "../src/composerQueue.ts";`;
    },
  }],
});
await bundle.write({ file: join(dir, "swap.mjs"), format: "esm", codeSplitting: false });
await bundle.close();
const M = await import(pathToFileURL(join(dir, "swap.mjs")));
rmSync(dir, { recursive: true, force: true });

const tick = async (until) => { for (let i = 0; i < 200 && !until(); i++) await new Promise(r => setTimeout(r, 1)); assert.ok(until(), "settled"); };
let n = 0;
function fixture({ status = "idle", ...agentExtra } = {}) {
  const lane = `lane${++n}`;
  const agent = { id: `lead${n}`, status, cwd: "/w", provider: "claude", labels: { team: "sq", lane, role: "lead", ord: "3" }, ...agentExtra };
  const lead = { kind: "lead", laneId: lane, agent };
  const worker = { kind: "worker", laneId: lane, agent: { id: `w${n}`, status: "idle", labels: { "vs.parent": agent.id } } };
  const stranger = { kind: "worker", laneId: lane, agent: { id: `x${n}`, status: "idle", labels: { "vs.parent": "other" } } };
  S.calls = [];
  S.agents = new Map([[agent.id, agent]]);
  S.spawnTeamAgent = async (r) => { S.calls.push(["spawn", r]); return { id: `new-${agent.id}` }; };
  S.updateAgent = async (id, u) => { S.calls.push(["update", id, u]); };
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ exists: true, path: "p.md" }) });
  return { view: { team: { id: "sq", name: "sq" }, lanes: [{ lane: { id: lane, name: "Feat" } }], members: [lead, worker, stranger] }, lead, agent, worker };
}
const kinds = () => S.calls.map(c => c[0]);
const profileName = "Lead - Codex";

test("swap runs the Classic sequence once, holds Switching, then settles and moves the composer", async () => {
  const f = fixture();
  let release;
  const spawn = S.spawnTeamAgent;
  S.spawnTeamAgent = async (r) => { await new Promise(r => { release = r; }); return spawn(r); };
  M.setDraft(`${f.agent.id}:draft`, "typed, not sent");
  assert.equal(M.startOneChatSwap({ ...f, profileName }), true);
  assert.equal(M.oneChatSwapFor(f.agent).phase, "switching");
  assert.equal(M.startOneChatSwap({ ...f, profileName }), false, "double start refused");
  await tick(() => release);
  // The runner can list the new lead before the spawn call returns its id: the lane still reads as switching.
  assert.equal(M.oneChatSwapFor({ id: `new-${f.agent.id}`, labels: { team: "sq", lane: f.lead.laneId } }).phase, "switching");
  release();
  await tick(() => !M.oneChatSwapFor(f.agent));
  assert.deepEqual(kinds(), ["spawn", "update", "update", "send", "log"]);
  const req = S.calls[0][1];
  assert.equal(req.labels.profile, profileName);
  assert.equal(req.labels["vs.profile-owner"], "1");
  assert.match(req.prompt, /successor lead for the Feat lane \(ord4\).*p\.md/);
  assert.equal(S.calls[1][1], f.agent.id);
  assert.equal(S.calls[1][2].labels.role, "former-lead");
  assert.deepEqual([S.calls[2][1], S.calls[2][2].labels["vs.parent"]], [f.worker.agent.id, `new-${f.agent.id}`]);
  assert.match(S.calls[4][1], /\(trigger=owner\)/, "idea-3851: app-started handoff logs trigger=owner, not trigger=self");
  assert.equal(M.getDraft(`new-${f.agent.id}:draft`), "typed, not sent");
  assert.equal(M.getDraft(`${f.agent.id}:draft`), "");
});

test("swap starts from idle only, with a reason", async () => {
  assert.equal(M.swapBlockedReason({ status: "idle" }, 0), null);
  assert.match(M.swapBlockedReason({ status: "running" }, 0), /current turn/);
  assert.match(M.swapBlockedReason({ status: "initializing" }, 0), /current turn/);
  assert.match(M.swapBlockedReason({ status: "error" }, 0) ?? "", /error/); // M3: idle means idle
  assert.match(M.swapBlockedReason({ status: "closed" }, 0) ?? "", /closed/);
  assert.match(M.swapBlockedReason({ status: "idle", pendingPermissions: [{}] }, 0), /permission/);
  assert.match(M.swapBlockedReason({ status: "idle" }, 1), /queued/);
  assert.match(M.swapBlockedReason({ status: "idle" }, 0, true) ?? "", /sending/); // M2: a Send in flight blocks the switch
  const f = fixture();
  S.agents.set(f.agent.id, { ...f.agent, status: "running" }); // a turn began after the click's render
  M.startOneChatSwap({ ...f, profileName });
  assert.match(M.oneChatSwapFor(f.agent).error, /current turn/);
  assert.deepEqual(kinds(), []);
});

test("a failed spawn keeps the draft and retry starts again; a failure after spawn never spawns twice", async () => {
  const f = fixture();
  const spawn = S.spawnTeamAgent;
  S.spawnTeamAgent = async () => { throw new Error("spawn refused"); };
  M.setDraft(`${f.agent.id}:draft`, "keep me");
  M.startOneChatSwap({ ...f, profileName });
  await tick(() => M.oneChatSwapFor(f.agent)?.phase === "failed");
  assert.equal(M.oneChatSwapFor(f.agent).error, "spawn refused");
  assert.equal(M.getDraft(`${f.agent.id}:draft`), "keep me");
  assert.equal(M.oneChatSwapFor({ id: "someone-else", labels: f.agent.labels }), undefined, "a failure stays with its own lead");

  S.spawnTeamAgent = spawn;
  const update = S.updateAgent;
  S.updateAgent = async () => { throw new Error("retire failed"); };
  assert.equal(M.retryOneChatSwap(M.oneChatSwapFor(f.agent).key), true);
  await tick(() => M.oneChatSwapFor(f.agent)?.phase === "failed");
  const failed = M.oneChatSwapFor({ id: `new-${f.agent.id}`, labels: f.agent.labels });
  assert.equal(failed.successorId, `new-${f.agent.id}`, "the error follows the chat to the new lead");
  M.dismissOneChatSwap(failed.key);
  assert.ok(M.oneChatSwapFor(f.agent), "a half-done handoff can't be dismissed");
  S.updateAgent = update;
  S.agents.set(f.agent.id, { ...f.agent, status: "running" }); // finishing is allowed whatever the old lead does
  assert.equal(M.startOneChatSwap({ ...f, profileName }), true);
  await tick(() => !M.oneChatSwapFor(f.agent));
  assert.equal(kinds().filter(k => k === "spawn").length, 1);
});

test("H1: Retry before spawn never reuses the first attempt's draft; a fresh send carries only the new text", async () => {
  const f = fixture();
  const spawn = S.spawnTeamAgent;
  S.spawnTeamAgent = async () => { throw new Error("spawn refused"); };
  M.startOneChatSwap({ ...f, profileName, draft: { text: "discarded words", onSpawned() {} } });
  await tick(() => M.oneChatSwapFor(f.agent)?.phase === "failed");
  S.spawnTeamAgent = spawn;
  const { key } = M.oneChatSwapFor(f.agent);
  assert.equal(M.retryOneChatSwap(key), false, "the snapshot is not retried");
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(kinds(), []);
  assert.equal(M.startOneChatSwap({ ...f, profileName, draft: { text: "new words", onSpawned() {} } }), true);
  await tick(() => !M.oneChatSwapFor(f.agent));
  const prompt = S.calls.find(c => c[0] === "spawn")[1].prompt;
  assert.match(prompt, /new words/);
  assert.doesNotMatch(prompt, /discarded words/);
});

test("M1: an unfinished handoff blocks a fresh switch from the successor and keeps its own Retry", async () => {
  const f = fixture();
  const update = S.updateAgent;
  S.updateAgent = async (id, u) => { if (id === f.worker.agent.id) throw new Error("reassign failed"); return update(id, u); };
  M.startOneChatSwap({ ...f, profileName });
  await tick(() => M.oneChatSwapFor(f.agent)?.phase === "failed");
  const next = { ...f.agent, id: `new-${f.agent.id}`, labels: { ...f.agent.labels, ord: "4" } };
  const before = M.oneChatSwapFor(next);
  assert.match(M.unfinishedSwapReason(before), /Retry/);
  assert.equal(M.startOneChatSwap({ view: f.view, lead: { ...f.lead, agent: next }, profileName }), false);
  assert.equal(M.oneChatSwapFor(next), before, "the lane's Retry state is untouched");
  assert.equal(M.oneChatSwapFor({ ...next, id: "third-lead" }), before, "whoever leads the lane now can still finish it");
  assert.equal(kinds().filter(k => k === "spawn").length, 1);
  S.updateAgent = update;
  assert.equal(M.retryOneChatSwap(before.key), true);
  await tick(() => !M.oneChatSwapFor(next));
  assert.deepEqual(S.calls.filter(c => c[0] === "update").at(-1).slice(1), [f.worker.agent.id, { labels: { "vs.parent": next.id } }]);
  assert.equal(M.unfinishedSwapReason(undefined), null);
});

test("M2: after a confirmed spawn, Retry needs neither the packet endpoint nor the picked profile", async () => {
  const f = fixture();
  const update = S.updateAgent;
  S.updateAgent = async () => { throw new Error("retire failed"); };
  M.startOneChatSwap({ ...f, profileName });
  await tick(() => M.oneChatSwapFor(f.agent)?.phase === "failed");
  S.updateAgent = update;
  globalThis.fetch = async () => { throw new Error("packet endpoint down"); };
  const { profiles } = M.getProfilesState();
  const saved = profiles.splice(0);
  try {
    M.retryOneChatSwap(M.oneChatSwapFor(f.agent).key);
    await tick(() => M.oneChatSwapFor(f.agent)?.phase !== "switching");
    assert.equal(M.oneChatSwapFor(f.agent)?.error, undefined);
  } finally { profiles.push(...saved); }
  assert.deepEqual(kinds(), ["spawn", "update", "update", "send", "log"]);
});

test("M1 r2: a lead that starts running while the packet loads is not switched", async () => {
  const f = fixture();
  let release;
  globalThis.fetch = () => new Promise(r => { release = () => r({ ok: true, status: 200, json: async () => ({ exists: true, path: "p.md" }) }); });
  M.startOneChatSwap({ ...f, profileName });
  await tick(() => !!release);
  S.agents.set(f.agent.id, { ...f.agent, status: "running" });
  release();
  await tick(() => M.oneChatSwapFor(f.agent)?.phase === "failed");
  assert.deepEqual(kinds(), [], "nothing spawned or retired");
  assert.match(M.oneChatSwapFor(f.agent).error, /current turn finishes/);
});

test("H1 r2: Retry of a failed one-click switch replays it as one-click, whatever the picker and composer hold now", () => {
  const key = "k";
  const oneClick = { key, phase: "failed", fromDraft: false };
  assert.equal(M.swapRetryAction(oneClick, { provider: "codex" }), "replay");
  assert.equal(M.swapRetryAction(oneClick, null), "replay");
  assert.equal(M.swapRetryAction({ ...oneClick, fromDraft: true }, { provider: "codex" }), "staged-send");
  assert.equal(M.swapRetryAction({ ...oneClick, fromDraft: true }, null), "replay");
  assert.equal(M.swapRetryAction({ ...oneClick, fromDraft: true, successorId: "n" }, { provider: "codex" }), "replay");
});

test("M3 r3: a worker that joins while the successor spawns is re-pointed too", async () => {
  const f = fixture();
  const spawn = S.spawnTeamAgent;
  S.spawnTeamAgent = async (r) => { S.agents.set("late1", { id: "late1", status: "running", labels: { "vs.parent": f.agent.id } }); return spawn(r); };
  M.startOneChatSwap({ ...f, profileName });
  await tick(() => !M.oneChatSwapFor(f.agent));
  const moved = S.calls.filter(c => c[0] === "update" && c[2].labels["vs.parent"]).map(c => c[1]);
  assert.deepEqual(moved.sort(), [f.worker.agent.id, "late1"].sort());
  assert.ok(S.calls.some(c => c[0] === "send" && c[1] === "late1"), "told to report to the new lead");
});

test("an unavailable pick fails instead of switching to another provider", async () => {
  const f = fixture();
  M.startOneChatSwap({ ...f, profileName: "Lead - Nobody" });
  await tick(() => M.oneChatSwapFor(f.agent)?.phase === "failed");
  assert.match(M.oneChatSwapFor(f.agent).error, /unavailable/);
  assert.deepEqual(kinds(), []);
});

// ── the real cockpit in demo, with the packet step held open so the in-flight state can be seen ──
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
// Optional shots. hermetic.mjs drops every other VS_* name, so it must start with VS_TEST_.
if (process.env.VS_TEST_SHOT_DIR) mkdirSync(process.env.VS_TEST_SHOT_DIR, { recursive: true });

test("One Chat composer: Switching… locks Send, failure offers Retry, settle re-enables; the Classic dialog still works", { timeout: 180_000 + BROWSER_SLOT_WAIT_MS, skip }, async t => {
  const { build, preview } = await import("vite");
  const react = (await import("@vitejs/plugin-react")).default;
  const outDir = mkdtempSync(join(tmpdir(), "one-chat-swap-dist-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  let held = false;
  await build({
    configFile: false, root: ROOT, base: "./", logLevel: "error",
    plugins: [{
      name: "hold-packet-step", enforce: "pre",
      transform(code, id) {
        if (id.endsWith("/src/paseo.ts")) return `${code}\nglobalThis.__setStatus = (id, status) => upsertLocalAgent({ ...state.agents.get(id), status });\n`;
        if (!id.endsWith("/src/leadSuccessor.ts")) return;
        const out = code.replace("if (DEMO) return { exists: true,", "if (DEMO) await globalThis.__gate?.();\n  if (DEMO) return { exists: true,");
        const both = out.replace('onStep?.("Retiring old lead…");', 'if (globalThis.__retireFails) throw new Error("retire failed");');
        held = out !== code && both !== out;
        return both;
      },
    }, react()],
    build: { outDir, emptyOutDir: true, minify: false, reportCompressedSize: false },
  });
  assert.ok(held, "gate installed");
  const serve = async () => {
    const p = await preview({ configFile: false, root: ROOT, logLevel: "error", build: { outDir }, preview: { port: 0, host: "127.0.0.1" } });
    return { server: p.httpServer, baseUrl: `http://127.0.0.1:${p.httpServer.address().port}` };
  };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, ensure: null, serve }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&view=home",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");
        globalThis.__gate = () => new Promise((ok, no) => { globalThis.__ok = ok; globalThis.__no = no; });`,
      routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
    });
    const chat = page.locator("#shell-v2-overlord-chat");
    const area = chat.locator("textarea").first();
    const send = chat.locator(".shell-v2-chat-send");
    const to = chat.getByTestId("shell-v2-right-chat-to");
    await area.waitFor({ timeout: 15_000 });
    const oldId = await to.getAttribute("data-target-id");
    await area.fill("carry on with this");
    await chat.getByTestId("composer-more-btn").click();
    const switchBtn = page.getByTestId("drawer-switch-provider-btn");
    assert.equal(await switchBtn.isDisabled(), true, "the demo lead is mid-turn");
    assert.match(await page.getByTestId("one-chat-swap-blocked").innerText(), /current turn/);
    if (process.env.VS_TEST_SHOT_DIR) await page.screenshot({ path: join(process.env.VS_TEST_SHOT_DIR, "blocked-1440.png") });
    await page.evaluate(id => globalThis.__setStatus(id, "idle"), oldId);
    const rightEdge = () => send.evaluate(el => Math.round(el.getBoundingClientRect().right));
    const sendRight = await rightEdge();
    await switchBtn.click();
    await page.waitForFunction(() => globalThis.__ok);
    assert.equal(await page.getByRole("dialog").count(), 0, "no dialog in One Chat");
    assert.equal(await send.innerText(), "Switching…");
    assert.equal(await rightEdge(), sendRight, "the button stays at the right edge");
    assert.equal(await send.isDisabled(), true);
    assert.equal(await chat.getByTestId("composer-more-btn").count(), 0, "provider controls and interrupt are away");
    await area.press("Enter");
    await area.press("Control+Enter");
    assert.equal(await area.inputValue(), "carry on with this", "keyboard send and interrupt are off too");
    if (process.env.VS_TEST_SHOT_DIR) {
      await page.screenshot({ path: join(process.env.VS_TEST_SHOT_DIR, "switching-1440.png") });
      for (const [width, height] of [[1920, 1080], [320, 720]]) {
        await page.setViewportSize({ width, height });
        await page.screenshot({ path: join(process.env.VS_TEST_SHOT_DIR, `switching-${width}.png`) });
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }

    await page.evaluate(() => { const no = globalThis.__no; globalThis.__ok = null; no(new Error("packet failed")); });
    const error = chat.getByTestId("one-chat-swap-error");
    await error.waitFor();
    assert.match(await error.innerText(), /Switch failed: packet failed/);
    assert.equal(await send.innerText(), "Send");
    assert.equal(await send.isEnabled(), true);
    assert.equal(await area.inputValue(), "carry on with this");
    if (process.env.VS_TEST_SHOT_DIR) await page.screenshot({ path: join(process.env.VS_TEST_SHOT_DIR, "failed-1440.png") });

    // H1: a staged switch's Retry goes with the composer. Emptied: no Retry. Cancelled: the failure is gone too.
    const retry = chat.getByTestId("one-chat-swap-retry");
    await retry.waitFor();
    await chat.getByRole("button", { name: "Dismiss" }).click();
    const picker = page.getByTestId("drawer-provider-select");
    const openMore = async () => { if (!await picker.isVisible()) await chat.getByTestId("composer-more-btn").click(); await picker.waitFor(); };
    await openMore();
    const current = await picker.inputValue();
    const other = await picker.locator("option").evaluateAll((os, cur) => os.map(o => o.value).find(v => v && v !== cur), current);
    const stageAndFail = async text => {
      await openMore();
      await picker.selectOption(other);
      await area.fill(text);
      await area.press("Enter");
      await page.waitForFunction(() => globalThis.__ok);
      await page.evaluate(() => { const no = globalThis.__no; globalThis.__ok = null; no(new Error("packet failed")); });
      await error.waitFor();
    };
    await stageAndFail("discard this");
    assert.equal(await retry.count(), 1);
    await area.fill("");
    assert.equal(await retry.count(), 0, "deleted draft: nothing to retry");
    assert.equal(await error.count(), 1, "the failure is still explained");
    await area.fill("carry on with this");
    assert.equal(await retry.count(), 1, "Retry is back for the new text");
    await openMore();
    await picker.selectOption(current);
    await error.waitFor({ state: "detached" });
    await stageAndFail("carry on with this");

    // The wide One Chat opens its controls popup over the failure row: close it before using Retry.
    const closeMore = async () => { if (await picker.isVisible()) { await page.keyboard.press("Escape"); await picker.waitFor({ state: "hidden" }); } };
    await closeMore();
    await retry.click();
    await page.waitForFunction(() => globalThis.__ok);
    assert.equal(await send.isDisabled(), true);
    await page.evaluate(() => { globalThis.__retireFails = true; globalThis.__ok(); });
    await page.waitForFunction(id => document.querySelector('[data-testid="shell-v2-right-chat-to"]')?.dataset.targetId !== id, oldId);
    // M1: the chat shows the new lead, but the old one isn't retired: only Retry, no fresh switch, until that is done.
    await error.waitFor();
    assert.match(await error.innerText(), /retire failed/);
    assert.equal(await chat.getByRole("button", { name: "Dismiss" }).count(), 0);
    await page.evaluate(id => globalThis.__setStatus(id, "idle"), await to.getAttribute("data-target-id"));
    await openMore();
    assert.equal(await switchBtn.isDisabled(), true);
    assert.equal(await picker.isDisabled(), true);
    assert.match(await page.getByTestId("one-chat-swap-blocked").innerText(), /isn't finished/);
    if (process.env.VS_TEST_SHOT_DIR) await page.screenshot({ path: join(process.env.VS_TEST_SHOT_DIR, "unfinished-1440.png") });
    await page.evaluate(() => { globalThis.__retireFails = false; });
    await closeMore();
    await retry.click();
    await error.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.querySelector(".shell-v2-chat-send")?.textContent === "Send");
    assert.equal(await area.inputValue(), "", "the sent draft went with the switch, not into the new composer");
    assert.equal(await error.count(), 0);

    // Classic: the same route behind its dialog, from an idle lane lead's own page.
    const classicLead = "demo-lead-ui-bois";
    const { page: classic } = await openPage({
      url: `${baseUrl}/?demo=1&agent=${classicLead}`,
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "classic")',
      routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
    });
    const classicPicker = classic.getByTestId("drawer-provider-select").first();
    const was = await classicPicker.inputValue();
    await classic.getByTestId("drawer-switch-provider-btn").first().click();
    await classic.waitForFunction(v => document.querySelector('[data-testid="drawer-provider-select"]').value !== v, was);
    assert.equal(await classic.getByRole("dialog").count(), 0, "L1: Classic's demo one-click switch stays in place");
    await classicPicker.selectOption(was);
    await classic.locator(".composer-row textarea").first().fill("over to you");
    await classic.locator(".composer-row button", { hasText: /^(Send|Queue)$/ }).first().click();
    const dialog = classic.getByRole("dialog", { name: /SPAWN SUCCESSOR/ });
    await dialog.waitFor();
    await dialog.getByRole("button", { name: /^Spawn ord/ }).click();
    await dialog.waitFor({ state: "detached" });
    assert.notEqual(await classic.evaluate(() => new URLSearchParams(location.search).get("agent")), classicLead, "Classic opens the new lead");
  });
});
