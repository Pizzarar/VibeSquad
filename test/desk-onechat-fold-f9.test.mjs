import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// F9 (docs/PLAN_DESK_ONECHAT_FOLD.md): with the fold ON the successor dialog has no "Initial prompt" box (the first prompt is
// `/spawn lead <prompt>` in One Chat); OFF, or no One Chat, keeps the box.
const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const now = new Date().toISOString();
const agent = (id, title, team, lane, role) => ({ id, title, provider: "claude", status: "idle", labels: { team, lane, role }, cwd: `/projects/${team}`, createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false });
const roster = [
  agent("rn-garden-ovl", "Garden Overlord", "garden", "garden", "lead"),
  agent("rn-catalog-buddy", "Catalog Buddy", "garden", "catalog", "brainstorm"),
  agent("rn-catalog-lead", "Seed Catalog Lead", "garden", "catalog", "lead"),
  agent("rn-orchard-ovl", "Orchard Overlord", "orchard", "orchard", "lead"),
  agent("rn-pears-buddy", "Pears Buddy", "orchard", "pears", "brainstorm"),
];
const project = (id, name, lane, laneName) => ({ id, name, color: "#2d7562", paths: [name], lanes: [{ id, name: `${name} desk`, hub: true }, { id: lane, name: laneName }] });
const teams = { teams: [project("garden", "Garden", "catalog", "Seed Catalog"), project("orchard", "Orchard", "pears", "Pear Trees")] };


async function open({ openPage, baseUrl }, { fold, f0, theme = "dark", width = 1920, spawns, stale = true } = {}) {
  const { page, context } = await openPage({
    url: `${baseUrl}/?team=garden&agent=rn-catalog-lead`,
    defaultTimeout: 10_000,
    contextOptions: { viewport: { width, height: 900 } },
    initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); ${stale ? `localStorage.setItem("vs.draft:handoff:rn-catalog-lead:prompt", "STALE-DRAFT-FROM-FLAG-OFF");` : ""} localStorage.setItem("vs.shell", "v2");
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": ${JSON.stringify(theme)} }));
      ${fold === undefined ? "" : `localStorage.setItem("vs.onechat.fold.f9", ${JSON.stringify(fold)});`}
      ${f0 === undefined ? "" : `localStorage.setItem("vs.onechat.fold.f0", ${JSON.stringify(f0)});`}`,
    routes: async (ctx) => {
      await ctx.route("**/api/teams", (route) => route.fulfill({ json: teams }));
      await ctx.route("**/__vibesquad/**", (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/spawn") && route.request().method() === "POST") {
          spawns?.push(route.request().postData() ?? "");
          return route.fulfill({ json: { agent: agent("rn-new-lead", "New Lead", "garden", "catalog", "lead") } });
        }
        if (path.endsWith("/handoff")) return route.fulfill({ json: { exists: true, path: "/packets/catalog.md" } });
        if (path.endsWith("/health")) return route.fulfill({ json: { ok: true, localAccess: "owner" } });
        if (path.endsWith("/first-run/status")) return route.fulfill({ status: 404 });
        if (path.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true, lanes: [] } });
        if (path.endsWith("/runner/events")) return route.fulfill({ contentType: "text/event-stream", body: `retry: 60000\ndata: ${JSON.stringify({ kind: "roster", agents: roster })}\n\n` });
        if (path.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        if (path.endsWith("/inbox") || path.endsWith("/log")) return route.fulfill({ json: path.endsWith("/log") ? [] : { cards: [] } });
        if (path.endsWith("/decisions")) return route.fulfill({ json: { items: [] } });
        return route.fulfill({ json: {} });
      });
    },
  });
  await page.getByTestId("boring-agent-menu-btn").first().click();
  await page.getByTestId("boring-handoff-btn").click();
  const modal = page.getByText("Current lead", { exact: false });
  await modal.waitFor();
  return { page, context };
}

const run = (name, fn) => test(name, async (t) => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable);
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, fn);
});

run("fold ON (default): One Chat on screen, so the dialog has no prompt box, only the hint; Spawn stays enabled", async (session) => {
  const shots = new URL("../docs/shots/desk-oc-f9/", import.meta.url).pathname; // kept: the task asks for committed shots
  mkdirSync(shots, { recursive: true });
  for (const theme of ["dark", "light"]) {
    const { page, context } = await open(session, { theme });
    assert.ok(await page.locator("#shell-v2-overlord-chat").count(), "One Chat is on screen");
    assert.equal(await page.getByText("Initial prompt", { exact: true }).count(), 0);
    await page.getByTestId("handoff-prompt-in-onechat").waitFor();
    assert.match(await page.getByTestId("handoff-prompt-in-onechat").innerText(), /\/spawn lead <prompt>/);
    assert.ok(await page.getByRole("button", { name: /^Spawn ord/ }).isEnabled(), "Spawn stays enabled with the box hidden");
    await page.screenshot({ path: join(shots, `handoff-fold-on-1920-${theme}.png`), animations: "disabled" });
    await context.close();
  }
});

run("1000: One Chat is a drawer (always-open rail starts at 1091px), so there is nowhere to type /spawn and the box stays", async (session) => {
  const { page, context } = await open(session, { width: 1000 });
  assert.equal(await page.locator("#shell-v2-overlord-chat").count(), 0);
  await page.getByText("Initial prompt", { exact: true }).waitFor();
  assert.equal(await page.getByTestId("handoff-prompt-in-onechat").count(), 0);
  await page.screenshot({ path: new URL("../docs/shots/desk-oc-f9/handoff-no-onechat-1000-dark.png", import.meta.url).pathname, animations: "disabled" });
  await context.close();
});

run("fold OFF: the Initial prompt box is back and holds the default first prompt", async (session) => {
  const { page, context } = await open(session, { fold: "0", stale: false });
  const box = page.locator("textarea").last();
  await page.getByText("Initial prompt", { exact: true }).waitFor();
  assert.match(await box.inputValue(), /You are the successor lead/);
  assert.equal(await page.getByTestId("handoff-prompt-in-onechat").count(), 0);
  await context.close();
});

run("f0 OFF: /spawn lead is disabled in One Chat, so the Initial prompt box stays", async (session) => {
  const { page, context } = await open(session, { f0: "0", stale: false });
  assert.ok(await page.locator("#shell-v2-overlord-chat").count(), "One Chat is on screen");
  await page.getByText("Initial prompt", { exact: true }).waitFor();
  assert.equal(await page.getByTestId("handoff-prompt-in-onechat").count(), 0);
  await context.close();
});

run("first prompt: folded sends the handoff brief, never the stale hidden draft; flag off still sends the draft", async (session) => {
  const sent = [];
  const on = await open(session, { spawns: sent });
  await on.page.getByRole("button", { name: /^Spawn ord/ }).click();
  await on.page.waitForFunction(() => !document.body.innerText.includes("Current lead"));
  assert.equal(sent.length, 1, "one spawn request captured");
  assert.match(sent[0], /You are the successor lead/);
  assert.doesNotMatch(sent[0], /STALE-DRAFT-FROM-FLAG-OFF/);
  await on.context.close();
  const off = [];
  const o = await open(session, { fold: "0", spawns: off });
  await o.page.getByRole("button", { name: /^Spawn ord/ }).click();
  await o.page.waitForFunction(() => !document.body.innerText.includes("Current lead"));
  assert.match(off[0], /STALE-DRAFT-FROM-FLAG-OFF/);
  await o.context.close();
});
