import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { splitIdeaDump } from "../server/inbox.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// F11 (docs/PLAN_DESK_ONECHAT_FOLD.md): the Idea Inbox box is replaced by `/idea <text>` in One Chat. A pasted dump splits exactly as the box did (the server
// makes one card per non-empty line, blank lines just separate), through the same intake route. Fold OFF (vs.onechat.fold.f11 or f0 = "0") or no One Chat on screen = the old box.
const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const shots = process.env.VS_TEST_SHOT_DIR;
if (shots) mkdirSync(shots, { recursive: true });
const DUMP = "dark mode for the inbox\nwith a toggle\n\nsplit tabs\n\n\nbulk archive";

async function open({ openPage, baseUrl }, { flags = {}, theme = "dark", width = 1440, path = "/?demo=&team=vibesquad&tab=inbox", shell = "v2", draft } = {}) {
  const posts = [];
  const { page, context } = await openPage({
    url: baseUrl + path,
    defaultTimeout: 10_000,
    contextOptions: { viewport: { width, height: 900 }, colorScheme: theme },
    initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", ${JSON.stringify(shell)});
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": ${JSON.stringify(theme)} }));
      ${Object.entries(flags).map(([k, v]) => `localStorage.setItem("vs.onechat.fold.${k}", ${JSON.stringify(v)});`).join("\n")}
      ${draft ? `localStorage.setItem("vs.draft.inbox:draft", ${JSON.stringify(draft)});` : ""}`,
    routes: async (ctx) => {
      await ctx.route("**/__vibesquad/inbox*", (route) => {
        if (route.request().method() !== "POST") return route.fulfill({ json: { cards: [] } });
        posts.push(route.request().postDataJSON());
        return route.fulfill({ json: { added: [{}, {}, {}], cards: [], summary: "parked 3 ideas → Inbox" } });
      });
    },
  });
  const inbox = page.getByTestId("idea-inbox");
  await inbox.waitFor();
  if (!(await inbox.locator(".inbox-body").count())) await inbox.locator(".inbox-toggle").click();
  const chat = page.locator("#shell-v2-overlord-chat");
  return { page, context, posts, inbox, chat, box: chat.locator(".composer-row textarea"), oldBox: inbox.locator("textarea.inbox-input"), hint: inbox.getByTestId("inbox-park-in-onechat") };
}

const run = (name, fn) => test(name, async (t) => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable);
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, fn);
});

run("fold ON: the box is a hint; /idea with a dump parks a dump split like the old box through the intake route", async (session) => {
  for (const theme of ["dark", "light"]) {
    const ui = await open(session, { theme });
    await ui.hint.waitFor();
    assert.equal(await ui.oldBox.count(), 0, "no idea textarea in the inbox");
    assert.match(await ui.hint.innerText(), /\/idea/);
    await ui.box.fill(`/idea ${DUMP}`);
    await ui.box.press("Enter");
    await ui.chat.locator("[data-testid^=one-chat-receipt]:visible").first().waitFor();
    assert.match(await ui.chat.locator("[data-testid^=one-chat-receipt]:visible").first().innerText(), /parked 3 ideas → Inbox$/, "receipt echoed");
    assert.equal(ui.posts.length, 1);
    assert.equal(ui.posts[0].text, DUMP, "the whole dump goes to the route, which splits on blank lines");
    assert.equal(ui.posts[0].splitDump, true);
    assert.deepEqual(splitIdeaDump(ui.posts[0].text, ui.posts[0].splitDump), ["dark mode for the inbox", "with a toggle", "split tabs", "bulk archive"], "same split as the old box: one card per non-empty line");
    if (shots) await ui.page.screenshot({ path: join(shots, `idea-fold-1440-${theme}.png`), animations: "disabled" });
    await ui.context.close();
  }
});

run("fold OFF (f11 or f0): the old box is back and parks the same payload shape", async (session) => {
  for (const flags of [{ f11: "0" }, { f0: "0" }]) {
    const ui = await open(session, { flags });
    await ui.oldBox.waitFor();
    assert.equal(await ui.hint.count(), 0);
    await ui.oldBox.fill(DUMP);
    await ui.inbox.locator(".inbox-park-btn").click();
    for (let i = 0; i < 40 && !ui.posts.length; i++) await ui.page.waitForTimeout(50);
    assert.equal(ui.posts[0].text, DUMP);
    assert.equal(ui.posts[0].splitDump, true);
    assert.equal(ui.posts[0].source, "ui");
    await ui.context.close();
  }
});

run("no One Chat on screen: the old box stays; a stale hidden draft never sends while folded", async (session) => {
  const none = await open(session, { shell: "classic" });
  assert.equal(await none.chat.count(), 0, "classic shell has no One Chat");
  await none.oldBox.waitFor();
  assert.equal(await none.hint.count(), 0);
  await none.context.close();
  const ui = await open(session, { draft: "STALE-DRAFT" });
  await ui.hint.waitFor();
  await ui.box.fill("/idea fresh one");
  await ui.box.press("Enter");
  for (let i = 0; i < 40 && !ui.posts.length; i++) await ui.page.waitForTimeout(50);
  assert.equal(ui.posts.length, 1);
  assert.equal(ui.posts[0].text, "fresh one");
  assert.doesNotMatch(JSON.stringify(ui.posts), /STALE-DRAFT/);
  await ui.context.close();
});

run("live guard: a minimized One Chat still takes /idea; losing its composer brings the box back, reopening hides it again", async (session) => {
  const ui = await open(session);
  await ui.hint.waitFor();
  // One Chat is open from 1091px up; a folded rail (narrow screens) still needs its toggle.
  const toggle = ui.page.locator('.shell-v2-right-toggle[aria-expanded="false"]');
  assert.equal(await toggle.isVisible(), false, "the rail is open at 1440 (no visible folded toggle)");
  await ui.chat.getByRole("button", { name: "Minimize chat" }).click();
  await ui.page.waitForTimeout(900); // two looks of useFoldReady
  assert.equal(await ui.hint.count(), 1, "the hint stays: the composer is still on screen");
  assert.equal(await ui.oldBox.count(), 0);
  await ui.box.fill("/idea while minimized");
  await ui.box.press("Enter");
  await ui.chat.getByTestId("one-chat-receipt-latest").waitFor();
  assert.deepEqual(ui.posts.map(p => p.text), ["while minimized"]);
  await ui.page.evaluate(() => { document.querySelector("#shell-v2-overlord-chat").style.display = "none"; });
  await ui.oldBox.waitFor();
  assert.equal(await ui.hint.count(), 0);
  // Back, but below the rail's edge (hiding it reset the rail's scroll): the box stays until the composer can be seen.
  await ui.page.evaluate(() => { document.querySelector("#shell-v2-overlord-chat").style.display = ""; });
  await ui.page.waitForTimeout(900);
  // In the wide rail the composer is back on screen at once; only a rail that scrolled it off keeps the box until it is seen.
  await ui.box.scrollIntoViewIfNeeded();
  await ui.hint.waitFor();
  assert.equal(await ui.oldBox.count(), 0);
  await ui.context.close();
});
