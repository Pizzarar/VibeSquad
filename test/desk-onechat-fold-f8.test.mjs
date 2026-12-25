import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// F8 (docs/PLAN_DESK_ONECHAT_FOLD.md): the council question is typed as `/council <question>` in One Chat; the dialog only picks
// the guest and the context. Fold OFF, or no One Chat on screen, keeps the dialog with its own question box.
const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const shots = process.env.VS_TEST_SHOT_DIR;
if (shots) mkdirSync(shots, { recursive: true });
const Q = "Is the flag the right call?";
const SEATS = [
  { provider: "claude", model: "claude-sonnet-5-5", family: "claude", label: "Claude Sonnet 5.5", available: true, toolsAllowed: [] },
  { provider: "claude", model: "claude-opus-5-5", family: "claude", label: "Claude Opus 5.5", available: true, toolsAllowed: [] },
  { provider: "codex", model: "gpt-5-codex", family: "codex", label: "GPT-5 Codex", available: false, reason: "capped" },
];

async function open({ openPage, baseUrl }, { fold, f0, shell = "v2", theme = "dark", width = 1440, height = 900, agent = "demo-hub-riff", riff = true } = {}) {
  const posts = [];
  const world = { status: "ok", http: 200 };
  const { page, context } = await openPage({
    url: `${baseUrl}/?demo=${riff ? "&riff=1" : ""}&team=vibesquad${agent ? `&agent=${agent}` : ""}`,
    defaultTimeout: 10_000,
    contextOptions: { viewport: { width, height }, colorScheme: theme },
    initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", ${JSON.stringify(shell)});
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": ${JSON.stringify(theme)} }));
      ${fold ? `localStorage.setItem("vs.onechat.fold.f8", ${JSON.stringify(fold)});` : ""}
      ${f0 ? `localStorage.setItem("vs.onechat.fold.f0", ${JSON.stringify(f0)});` : ""}`,
    routes: async (ctx) => {
      // An explicit hub RiffBot lane, so the phone's RiffBot tab opens the demo RiffBot.
      if (width < 500) await ctx.route("**/api/teams", (route) => route.fulfill({ json: { teams: [{ id: "vibesquad", name: "VibeSquad", color: "#b07cf5", paths: ["VibeSquad"], lanes: [{ id: "riffbot", name: "RiffBot", hub: true, paths: ["VibeSquad"] }, { id: "vibesquad", name: "VibeSquad", paths: ["VibeSquad"] }] }] } }));
      await ctx.route("**/__vibesquad/council/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/seats")) return route.fulfill({ json: { ok: true, seats: SEATS, preamble: "", limits: { maxPacketChars: 16000, maxOutputChars: 2500, maxQuestionChars: 2000 } } });
      if (path.endsWith("/asks")) return route.fulfill({ json: { ok: true, asks: [] } });
      const body = route.request().postDataJSON();
      posts.push(body);
      if (world.http !== 200) return route.fulfill({ status: world.http, json: { ok: false, error: "busy" } });
      return route.fulfill({ json: { ok: world.status === "ok", ask: { askId: `ask-${posts.length}`, agentId: body.agentId, guest: { ...body.guest, family: "claude", label: "Claude Sonnet 5.5" }, question: body.question, status: world.status, text: "Yes.", ts: new Date().toISOString() } } });
      });
    },
  });
  const modal = page.getByTestId("council-ask-modal");
  const box = page.locator("#shell-v2-overlord-chat .composer-row textarea");
  const askButton = async () => {
    const bar = page.getByTestId("boring-composer-ask-guest-btn");
    const more = page.getByTestId("composer-more-btn");
    await bar.or(more).first().waitFor();
    if (await bar.count()) return bar.first().click();
    await more.first().click();
    await page.getByTestId("composer-ask-guest-btn").click();
  };
  return { page, context, posts, world, modal, box, askButton, oneChatError: page.locator("#shell-v2-overlord-chat").getByTestId("send-error") };
}

const run = (name, fn) => test(name, async (t) => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable);
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, fn);
});

run("fold ON: RiffBot's button types /council in One Chat, which opens a picker without a question box", async (session) => {
  for (const theme of ["dark", "light"]) {
    const ui = await open(session, { theme });
    await ui.askButton();
    await ui.page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat .composer-row textarea"));
    assert.equal(await ui.box.inputValue(), "/council ");
    assert.equal(await ui.modal.count(), 0, "the dialog waits for the question");
    await ui.page.keyboard.type(Q); // the caret is after the verb
    assert.equal(await ui.box.inputValue(), `/council ${Q}`);
    if (shots) await ui.page.screenshot({ path: join(shots, `one-chat-verb-1440-${theme}.png`), animations: "disabled" });
    await ui.page.keyboard.press("Enter");
    await ui.modal.getByTestId("council-seat").first().waitFor();
    assert.equal(await ui.modal.locator("textarea, input[type=text]").count(), 0, "no text box");
    assert.equal(await ui.modal.getByTestId("council-asked").innerText(), Q);
    const checks = ui.modal.getByTestId("council-msg-check");
    await checks.first().waitFor();
    assert.ok(await ui.modal.locator("[data-testid=council-msg-check]:checked").count() > 0, "the last exchange is ticked, as before");
    assert.ok(await ui.modal.evaluate((el) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + 20)) && Math.abs(r.left + r.width / 2 - innerWidth / 2) < 2; }), "centred over the whole cockpit");
    if (shots) await ui.page.screenshot({ path: join(shots, `picker-1440-${theme}.png`), animations: "disabled" });

    // Cancel loses nothing.
    await ui.page.keyboard.press("Escape");
    await ui.modal.waitFor({ state: "detached" });
    await ui.page.waitForFunction((v) => document.querySelector("#shell-v2-overlord-chat .composer-row textarea").value === v, `/council ${Q}`);
    assert.deepEqual(ui.posts, []);

    // Sent once, with the old route's payload.
    await ui.box.press("Enter");
    await ui.modal.locator("[data-testid=council-send]:enabled").click();
    await ui.modal.waitFor({ state: "detached" });
    assert.equal(ui.posts.length, 1);
    const { packet, ...rest } = ui.posts[0];
    assert.deepEqual(rest, { agentId: "demo-hub-riff", guest: { provider: "claude", model: "claude-sonnet-5-5" }, question: Q, lane: "RiffBot" });
    assert.match(packet, /^(Owner|RiffBot): /);
    assert.equal(await ui.box.inputValue(), "");
    await ui.page.locator("#shell-v2-overlord-chat [data-testid^=one-chat-receipt]:visible").filter({ hasText: `Claude Sonnet 5.5 answered "${Q}"` }).first().waitFor();
    await ui.page.getByTestId("tl-guest-card").first().waitFor();
    if (shots) await ui.page.screenshot({ path: join(shots, `answered-1440-${theme}.png`), animations: "disabled" });
    await ui.context.close();
  }
});

run("fold ON: nothing ticked sends the question alone; a refusal keeps the picker; a timeout leaves an error receipt", async (session) => {
  const ui = await open(session, { agent: "" });
  await ui.box.fill(`/council ${Q}`);
  await ui.box.press("Enter");
  await ui.modal.locator("[data-testid=council-msg-check]:checked").first().waitFor();
  const ticked = ui.modal.locator("[data-testid=council-msg-check]:checked");
  while (await ticked.count()) await ticked.first().uncheck();
  ui.world.http = 409;
  await ui.modal.locator("[data-testid=council-send]:enabled").click();
  await ui.modal.getByTestId("council-send-error").waitFor();
  assert.equal(ui.posts[0].packet, `Owner: ${Q}`);
  Object.assign(ui.world, { http: 200, status: "timeout" });
  await ui.modal.getByTestId("council-send").click();
  await ui.modal.waitFor({ state: "detached" });
  await ui.page.locator("#shell-v2-overlord-chat [data-testid^=one-chat-receipt]:visible").filter({ hasText: `did not answer in time. You asked: ${Q}` }).first().waitFor();
  // Too long for the server: refused before the picker, and the text stays editable.
  const long = `/council ${"x".repeat(2001)}`;
  await ui.box.fill(long);
  await ui.box.press("Enter");
  await ui.oneChatError.getByText(/2001 characters. The limit is 2000/).waitFor();
  assert.equal(await ui.box.inputValue(), long);
  assert.equal(await ui.modal.count(), 0);
  assert.equal(ui.posts.length, 2);
  await ui.context.close();
});

run("fold ON: text already in One Chat becomes the question, and a second click does not stack verbs", async (session) => {
  const ui = await open(session);
  const fold = ui.page.locator('.shell-v2-right-stack > .shell-v2-right-toggle[aria-expanded="false"]');
  assert.equal(await fold.isVisible(), false, "the rail is open at 1440 (no visible folded toggle)");
  await ui.box.fill("Half a thought");
  await ui.askButton();
  await ui.page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat .composer-row textarea"));
  assert.equal(await ui.box.inputValue(), "/council Half a thought");
  await ui.askButton();
  await ui.page.waitForTimeout(200);
  assert.equal(await ui.box.inputValue(), "/council Half a thought");
  assert.equal(await ui.modal.count(), 0);
  await ui.context.close();
});

run("fold ON without a RiffBot: the verb says so and keeps the text", async (session) => {
  const ui = await open(session, { agent: "", riff: false });
  await ui.box.fill(`/council ${Q}`);
  await ui.box.press("Enter");
  await ui.oneChatError.getByText(/RiffBot isn't running/).waitFor();
  assert.equal(await ui.box.inputValue(), `/council ${Q}`);
  assert.equal(await ui.modal.count(), 0);
  await ui.context.close();
});

run("fold OFF, verbs off, Classic or phone: the button opens the dialog with its question box", async (session) => {
  for (const options of [{ fold: "off" }, { f0: "off" }, { shell: "classic" }, { shell: "classic", width: 320, height: 720, agent: "" }]) {
    const label = JSON.stringify(options);
    const ui = await open(session, options);
    if (options.width) await ui.page.getByTestId("phone-tab-riffbot").click();
    await ui.askButton();
    await ui.modal.getByTestId("council-question").waitFor();
    assert.ok((await ui.modal.getByTestId("council-question").inputValue()).length > 0, `${label}: prefilled as before`);
    assert.equal(await ui.modal.getByTestId("council-asked").count(), 0, label);
    await ui.context.close();
  }
});
