import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, cleanupShotsDir, findBrowser, resolvePlaywright, shotsDir, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// F13 (docs/PLAN_DESK_ONECHAT_FOLD.md): with the fold ON a palette ask becomes a One Chat draft; OFF sends as before.
const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const now = new Date().toISOString();
const agent = (id, title, team, lane, role) => ({ id, title, provider: "claude", status: "idle", labels: { team, lane, role }, cwd: `/projects/${team}`, createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false });
const roster = [
  agent("rn-garden-ovl", "Garden Overlord", "garden", "garden", "lead"),
  agent("rn-catalog-buddy", "Catalog Buddy", "garden", "catalog", "brainstorm"),
  agent("rn-orchard-ovl", "Orchard Overlord", "orchard", "orchard", "lead"),
  agent("rn-pears-buddy", "Pears Buddy", "orchard", "pears", "brainstorm"),
];
const project = (id, name, lane, laneName) => ({ id, name, color: "#2d7562", paths: [name], lanes: [{ id, name: `${name} desk`, hub: true }, { id: lane, name: laneName }] });
const teams = { teams: [project("garden", "Garden", "catalog", "Seed Catalog"), project("orchard", "Orchard", "pears", "Pear Trees")] };

async function open({ openPage, baseUrl }, { fold, shell = "v2", theme = "dark", agentId, draft, noOverlord, width = 1440 } = {}) {
  const sends = [];
  const replies = [];
  const { page, context } = await openPage({
    url: `${baseUrl}/?team=garden${agentId ? `&agent=${agentId}` : ""}`,
    defaultTimeout: 10_000,
    contextOptions: { viewport: { width, height: 900 } },
    initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", ${JSON.stringify(shell)});
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": ${JSON.stringify(theme)} }));
      ${fold === undefined ? "" : `localStorage.setItem("vs.onechat.fold.f13", ${JSON.stringify(fold)});`}
      ${draft ? `localStorage.setItem("vs.draft:rn-garden-ovl:draft", ${JSON.stringify(draft)});` : ""}`,
    routes: async (ctx) => {
      await ctx.route("**/api/teams", (route) => route.fulfill({ json: teams }));
      await ctx.route("**/__vibesquad/**", (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/health")) return route.fulfill({ json: { ok: true, localAccess: "owner" } });
        if (path.endsWith("/first-run/status")) return route.fulfill({ status: 404 });
        if (path.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true, lanes: [] } });
        if (path.endsWith("/runner/events")) return route.fulfill({ contentType: "text/event-stream", body: `retry: 60000\ndata: ${JSON.stringify({ kind: "roster", agents: noOverlord ? roster.filter((a) => a.id !== "rn-garden-ovl") : roster })}\n\n` });
        const input = path.match(/\/runner\/agents\/([^/]+)\/input$/);
        if (input) {
          sends.push({ to: input[1], text: route.request().postDataJSON().text });
          return route.fulfill({ json: { ok: true } });
        }
        if (path.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        if (path.endsWith("/inbox")) return route.fulfill({ json: { cards: [{ id: "idea-17", title: "Catalog Labels", teamId: "garden", laneId: "catalog" }] } });
        if (path.endsWith("/log")) return route.fulfill({ json: [] });
        if (path.endsWith("/decisions")) return route.fulfill({ json: { items: [{ id: "ny-1", ask: "Sort the catalog?", squad: "garden", lane: "catalog", ts: Date.now(), asker: { id: "rn-catalog-buddy", title: "Catalog Buddy", live: true } }] } });
        if (path.endsWith("/decisions/answer")) {
          replies.push(route.request().postDataJSON());
          return route.fulfill({ json: { ok: true, results: [{ id: "ny-1", choice: "reply", status: "delivered", target: "rn-catalog-buddy" }] } });
        }
        return route.fulfill({ json: {} });
      });
    },
  });
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const input = palette.getByTestId("command-palette-input");
  const bind = async (query, label) => {
    await page.keyboard.press("Control+k");
    await input.fill(query);
    await palette.getByTestId("command-palette-item").filter({ hasText: label }).first().waitFor();
    await input.press("Tab");
    await palette.locator(".boring-palette-chip").waitFor();
  };
  const box = page.locator("#shell-v2-overlord-chat .composer-row textarea");
  /** The visible One Chat belongs to `id`, holds exactly `text`, and has the cursor. */
  const drafted = async (id, text) => {
    await palette.waitFor({ state: "hidden" });
    await page.locator(`#shell-v2-overlord-chat [data-target-id="${id}"]`).waitFor({ state: "attached" });
    await page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat .composer-row textarea"));
    assert.equal(await box.inputValue(), text);
  };
  return { page, context, palette, input, bind, box, drafted, sends, replies };
}

const run = (name, fn) => test(name, async (t) => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable);
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, fn);
});

run("fold ON (default): lane and card asks are drafted with unchanged text, nothing is sent", async (session) => {
  const shots = shotsDir("desk-oc-f13");
  mkdirSync(shots, { recursive: true });
  for (const theme of ["dark", "light"]) {
    const ui = await open(session, { theme });
    await ui.box.waitFor();
    await ui.bind("Seed Catalog", "Seed Catalog");
    await ui.palette.getByRole("status").getByText("→ Draft to Overlord (not sent)", { exact: true }).waitFor();
    await ui.input.press("Enter"); // an empty ask still jumps, it never drafts
    await ui.palette.waitFor({ state: "hidden" });
    await ui.page.goto(ui.page.url().replace(/\?.*/, "?team=garden"));
    await ui.box.waitFor();
    await ui.bind("Seed Catalog", "Seed Catalog");
    await ui.input.fill("  What needs review? ");
    await ui.palette.getByRole("status").getByText("→ Draft to Overlord (not sent) · Enter to draft", { exact: true }).waitFor();
    await ui.page.screenshot({ path: join(shots, `palette-ask-1440-${theme}.png`), animations: "disabled" });
    await ui.input.press("Enter");
    await ui.drafted("rn-garden-ovl", "[lane: Seed Catalog] What needs review?");
    await ui.page.screenshot({ path: join(shots, `one-chat-draft-1440-${theme}.png`), animations: "disabled" });
    await ui.bind("idea-17", "Catalog Labels");
    await ui.input.fill("Update the labels.");
    await ui.input.press("Enter");
    await ui.drafted("rn-garden-ovl", "[lane: Seed Catalog] What needs review?\n[idea-17] Update the labels.");
    assert.deepEqual(ui.sends, [], "no direct send");
    // The owner's own Send delivers it, once, to the One Chat's recipient.
    await ui.box.press("Enter");
    await ui.page.waitForFunction(() => !document.querySelector("#shell-v2-overlord-chat .composer-row textarea").value);
    assert.deepEqual(ui.sends, [{ to: "rn-garden-ovl", text: "[lane: Seed Catalog] What needs review?\n[idea-17] Update the labels." }]);
    await ui.context.close();
  }
  cleanupShotsDir(shots);
});

run("fold ON: an existing draft is kept, and the right stack is open beside a lane chat", async (session) => {
  const ui = await open(session, { agentId: "rn-catalog-buddy", draft: "Half a thought" });
  await ui.page.locator(".shell-v2-center footer.composer textarea").first().waitFor();
  assert.equal(await ui.box.count(), 1, "the One Chat is open at 1440 beside a lane chat (the rail is wide from 1091px)");
  await ui.bind("Catalog Buddy", "Catalog Buddy");
  await ui.input.fill("Pause for now.");
  await ui.input.press("Enter");
  await ui.drafted("rn-garden-ovl", "Half a thought\n[agent: Catalog Buddy] Pause for now.");
  assert.deepEqual(ui.sends, []);
  await ui.context.close();
});

run("fold ON: an ask about another project opens that project's One Chat, not the one on screen", async (session) => {
  for (const agentId of [undefined, "rn-catalog-buddy"]) {
    const ui = await open(session, { agentId });
    await ui.page.locator(".shell-v2-right-stack").waitFor();
    await ui.bind("Pear Trees", "Pear Trees");
    await ui.input.fill("Prune these?");
    await ui.input.press("Enter");
    await ui.drafted("rn-orchard-ovl", "[lane: Pear Trees] Prune these?");
    assert.equal(await ui.page.evaluate(() => localStorage.getItem("vs.draft:rn-garden-ovl:draft")), null);
    assert.deepEqual(ui.sends, []);
    await ui.context.close();
  }
});

run("fold ON: a decision reply still goes to the Decision Desk", async (session) => {
  const ui = await open(session);
  await ui.box.waitFor();
  await ui.bind("ny-1", "Sort the catalog?");
  await ui.palette.getByRole("status").getByText("→ Catalog Buddy", { exact: true }).waitFor();
  await ui.input.fill("By season.");
  await ui.input.press("Enter");
  await ui.palette.getByRole("status").getByText("Sent to Catalog Buddy", { exact: true }).waitFor();
  assert.deepEqual(ui.replies, [{ answers: [{ id: "ny-1", choice: "reply", text: "By season." }] }]);
  assert.equal(await ui.box.inputValue(), "");
  assert.deepEqual(ui.sends, []);
  await ui.context.close();
});

run("fold OFF, or a layout without a One Chat, sends to the object's agent as before", async (session) => {
  for (const options of [{ fold: "off" }, { shell: "classic" }]) {
    const ui = await open(session, options);
    if (options.fold) await ui.box.waitFor();
    else await ui.page.getByTestId("boring-sidebar-search-btn").waitFor();
    await ui.bind("Seed Catalog", "Seed Catalog");
    await ui.palette.getByRole("status").getByText("→ Catalog Buddy", { exact: true }).waitFor();
    await ui.input.fill("What needs review?");
    await ui.input.press("Enter");
    await ui.palette.getByRole("status").getByText("Sent to Catalog Buddy", { exact: true }).waitFor();
    assert.deepEqual(ui.sends, [{ to: "rn-catalog-buddy", text: "What needs review?" }]);
    if (options.fold) assert.equal(await ui.box.inputValue(), "");
    await ui.context.close();
  }
});

run("fold ON with no project Overlord: the draft falls back to the live lead found, labelled, never sent", async (session) => {
  const ui = await open(session, { noOverlord: true });
  await ui.page.locator(".shell-v2-right-stack").waitFor();
  await ui.bind("Seed Catalog", "Seed Catalog");
  await ui.palette.getByRole("status").getByText("→ Draft to Orchard desk Lead · Orchard (not sent)", { exact: true }).waitFor();
  await ui.input.fill("What needs review?");
  await ui.input.press("Enter");
  await ui.drafted("rn-orchard-ovl", "[lane: Seed Catalog] What needs review?");
  assert.deepEqual(ui.sends, [], "a fallback draft is never sent");
  await ui.context.close();
});

run("phone 320: no One Chat on screen, so the ask sends directly and the footer says so", async (session) => {
  const ui = await open(session, { width: 320 });
  await ui.page.waitForSelector("body");
  assert.equal(await ui.page.locator(".shell-v2-right-stack").count(), 0, "no One Chat at 320");
  await ui.page.keyboard.press("Control+k");
  await ui.input.fill("Seed Catalog");
  await ui.palette.getByTestId("command-palette-item").filter({ hasText: "Seed Catalog" }).first().waitFor();
  await ui.input.press("Tab");
  await ui.palette.locator(".boring-palette-chip").waitFor();
  await ui.palette.getByRole("status").getByText("→ Catalog Buddy", { exact: true }).waitFor();
  await ui.input.fill("What needs review?");
  await ui.input.press("Enter");
  await ui.palette.getByRole("status").getByText("Sent to Catalog Buddy", { exact: true }).waitFor();
  assert.deepEqual(ui.sends, [{ to: "rn-catalog-buddy", text: "What needs review?" }]);
  await ui.context.close();
});
