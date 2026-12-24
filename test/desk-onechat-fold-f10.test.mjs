import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, cleanupShotsDir, findBrowser, resolvePlaywright, shotsDir, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// F10 (docs/PLAN_DESK_ONECHAT_FOLD.md): the standup feed is read-only while One Chat can take `/log`; otherwise it keeps its input.
const src = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

test("/log takes exactly the `vs log` types the server lets the app write", () => {
  const list = (text, re) => [...re.exec(text)[1].matchAll(/"([a-z-]+)"/g)].map((m) => m[1]).sort();
  const server = src("server/vibesquad-api.mjs");
  const client = list(src("src/TeamFeed.tsx"), /export const UI_LOG_TYPES = \[([^\]]+)\]/);
  assert.deepEqual(client, list(server, /const UI_LOG_TYPES = new Set\(\[([^\]]+)\]/), "quoted names only: the two LEGACY_* constants are old spellings");
  const cli = list(src("cli/vs.mjs"), /const LOG_TYPES = \[([^\]]+)\]/);
  assert.deepEqual(client.filter((t) => !cli.includes(t)), []);
  assert.deepEqual(cli.filter((t) => !client.includes(t)), ["audit-delta", "blocker", "done", "restart-feedback", "tokens-per-plan"], "agents only: the server refuses these from the app");
  assert.match(src("src/oneChatVerbs.ts"), /UI_LOG_TYPES\.includes\(type\)/);
});

const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const now = new Date().toISOString();
const agent = (id, title, team) => ({ id, title, provider: "claude", status: "idle", labels: { team, lane: team, role: "lead" }, cwd: `/projects/${team}`, createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false });
const garden = agent("rn-garden-ovl", "Garden Overlord", "garden");
const hub = agent("rn-hub-ovl", "Hub Overlord", "vibesquad");
const project = (id, name) => ({ id, name, color: "#2d7562", paths: [name], lanes: [{ id, name: `${name} desk`, hub: true }] });
const teams = { teams: [project("garden", "Garden"), project("vibesquad", "VibeSquad")] };
const HINT = "To add a line, type /log <type> <text> in One Chat.";

async function open({ openPage, baseUrl }, { store = {}, theme = "dark", width = 1440, shell = "v2", agents = [garden, hub], down = () => false } = {}) {
  const posts = [];
  const sends = [];
  const log = [{ ts: new Date(Date.now() - 60_000).toISOString(), agent: "★ LEAD · Garden", lane: "garden", type: "decision", text: "Plant the beds in rows.", refs: [] }];
  const { page, context } = await openPage({
    url: `${baseUrl}/?team=garden&tab=standup`,
    defaultTimeout: 10_000,
    contextOptions: { viewport: { width, height: 900 }, colorScheme: theme },
    initScript: `for (const [k, v] of Object.entries(${JSON.stringify({ "vs.skin": "off", "vs.vibePicked": "1", "vs.shell": shell, "vs.prefs.v1": JSON.stringify({ "app.theme": theme }), ...store })})) localStorage.setItem(k, v);`,
    routes: async (ctx) => {
      await ctx.route("**/api/teams", (route) => route.fulfill({ json: teams }));
      await ctx.route("**/__vibesquad/**", (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/health")) return route.fulfill({ json: { ok: true, localAccess: "owner" } });
        if (path.endsWith("/first-run/status")) return route.fulfill({ status: 404 });
        if (path.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true, lanes: [] } });
        if (path.endsWith("/runner/events")) return route.fulfill({ contentType: "text/event-stream", body: `retry: 60000\ndata: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
        if (/\/runner\/agents\/[^/]+\/input$/.test(path)) { sends.push(path); return route.fulfill({ json: { ok: true } }); }
        if (path.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        if (path.endsWith("/inbox")) return route.fulfill({ json: { cards: [] } });
        if (path.endsWith("/decisions")) return route.fulfill({ json: { items: [] } });
        if (path.endsWith("/log")) {
          if (route.request().method() !== "POST") return route.fulfill({ json: log });
          if (down()) return route.fulfill({ status: 500, json: { error: "log is down" } });
          const body = route.request().postDataJSON();
          posts.push(body);
          const entry = { ts: new Date().toISOString(), agent: "you", lane: "garden", type: body.type, text: body.text, refs: [] };
          log.push(entry);
          return route.fulfill({ json: entry });
        }
        return route.fulfill({ json: {} });
      });
    },
  });
  const feed = page.locator(".team-feed");
  await feed.getByText("Plant the beds in rows.").waitFor({ timeout: 20_000 });
  const chat = page.locator("#shell-v2-overlord-chat");
  return { page, context, feed, chat, posts, sends, hint: feed.getByTestId("feed-log-hint"), old: feed.locator("textarea"), box: chat.locator(".composer-row textarea") };
}

const run = (name, fn) => test(name, async (t) => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable);
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, fn);
});

run("fold ON (default): the feed is read-only and /log posts what the old input posted", async (session) => {
  const shots = shotsDir("desk-oc-f10");
  mkdirSync(shots, { recursive: true });
  let down = false;
  for (const theme of ["dark", "light"]) {
    const ui = await open(session, { theme, down: () => down });
    await ui.hint.waitFor();
    assert.equal(await ui.hint.locator("span").innerText(), HINT);
    assert.equal(await ui.feed.locator("textarea, input").count(), 0, "read-only");
    await ui.page.screenshot({ path: join(shots, `feed-readonly-1440-${theme}.png`), animations: "disabled" });

    await ui.hint.getByRole("button", { name: "Open /log" }).click();
    await ui.page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat .composer-row textarea"));
    assert.equal(await ui.box.inputValue(), "/log you ");
    await ui.page.keyboard.type("Water before noon.");
    down = true; // a failed post keeps the text and adds no line
    await ui.box.press("Enter");
    await ui.chat.getByTestId("send-error").waitFor();
    assert.equal(await ui.box.inputValue(), "/log you Water before noon.");
    assert.equal(await ui.feed.getByText("Water before noon.").count(), 0);
    down = false;
    await ui.box.press("Enter");
    await ui.feed.getByText("Water before noon.").waitFor({ timeout: 5_000 }); // before the feed's own 10s refresh
    assert.equal(await ui.feed.getByText("Water before noon.").count(), 1);
    assert.deepEqual(ui.posts, [{ team: "garden", type: "you", text: "Water before noon." }]);
    assert.deepEqual(ui.sends, [], "never sent to the agent");
    await ui.page.screenshot({ path: join(shots, `log-posted-1440-${theme}.png`), animations: "disabled" });

    // A draft already in One Chat is not touched.
    await ui.box.fill("half a thought");
    await ui.hint.getByRole("button").click();
    await ui.page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat .composer-row textarea"));
    assert.equal(await ui.box.inputValue(), "half a thought");
    await ui.context.close();
  }
  cleanupShotsDir(shots);
  const wide = await open(session, { width: 1920 });
  await wide.hint.waitFor();
  assert.ok(await wide.hint.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "the hint fits at 1920px");
  await wide.context.close();
});

run("the old input stays: flag off, F0 off, Classic, a hub chat, or text left in it", async (session) => {
  const shots = shotsDir("desk-oc-f10");
  mkdirSync(shots, { recursive: true });
  const cases = {
    "flag off": { store: { "vs.onechat.fold.f10": "0" } },
    "flag off, light": { store: { "vs.onechat.fold.f10": "off" }, theme: "light" },
    "no /log without F0": { store: { "vs.onechat.fold.f0": "0" } },
    "Classic has no One Chat": { shell: "classic" },
    "the hub's chat would log to the hub": { agents: [hub] },
  };
  for (const [name, options] of Object.entries(cases)) {
    const ui = await open(session, options);
    // Without its own Overlord the project opens the hub's chat only on request.
    if (options.agents) {
      await ui.page.getByTestId("shell-v2-message-other").click();
      await ui.box.waitFor();
    }
    await ui.page.waitForTimeout(300);
    assert.equal(await ui.hint.count(), 0, name);
    assert.match(await ui.old.getAttribute("placeholder"), /^Post as owner/, name);
    if (name.startsWith("flag off")) await ui.page.screenshot({ path: join(shots, `flag-off-1440-${options.theme ?? "dark"}.png`), animations: "disabled" });
    await ui.old.fill("Water before noon.");
    await ui.feed.getByRole("button", { name: "Post as owner" }).click();
    await ui.feed.getByText("Water before noon.").first().waitFor();
    await ui.page.waitForFunction(() => document.querySelector(".team-feed textarea")?.value === "");
    assert.deepEqual(ui.posts, [{ team: "garden", type: "you", text: "Water before noon." }], name);
    await ui.context.close();
  }
  const ui = await open(session, { store: { "vs.draft:feed:garden:draft": "Not posted yet" } });
  await ui.box.waitFor();
  assert.equal(await ui.old.inputValue(), "Not posted yet");
  await ui.old.press("Enter");
  await ui.hint.waitFor();
  assert.equal(ui.posts.length, 1);
  await ui.context.close();
  cleanupShotsDir(shots);
});
