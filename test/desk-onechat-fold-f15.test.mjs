import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// One Chat fold F15 (idea-3240): a station's "Send to lane" addresses the next One Chat send to that lane and drafts the station
// context there. The menu itself sends nothing; the owner presses Enter. Flag off or no One Chat composer = the old direct send.
const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const shots = process.env.VS_TEST_SHOT_DIR;
if (shots) mkdirSync(shots, { recursive: true });

const agent = (id, title, lane) => ({ id, title, status: "idle", provider: "codex", cwd: "/workspace/project", labels: { team: "vibesquad", lane, role: "lead" } });
const overlord = agent("rn-overlord", "Overlord", "hub");
const release = agent("rn-release", "Release · Lead 3", "release");
const art = agent("rn-art", "Art · Lead 2", "art");
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "release", name: "Release" }, { id: "art", name: "Art" }] }];
// The ask comes first; "Looking at" shows only when it adds something to "Station".
const ask = "Fix on lean; continue ordinary reversible work. Gates: secrets, delete, money, Tier A review independence, irreversible, public-outward.";
const context = `${ask}\nProject: Project\nStation: Gallery`;
const count = (text, part) => text.split(part).length - 1;

test("station Send to lane: retarget and draft, never a direct send; flag off or no composer sends as before", async t => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable); // a skip is not a pass
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 280_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const open = async ({ flags = {}, scheme = "dark", agents = [overlord, release, art], viewport = { width: 1440, height: 900 } } = {}) => {
      const sent = [];
      const reply = { status: 200 };
      const { page } = await openPage({
        defaultTimeout: 10_000,
        contextOptions: { viewport, colorScheme: scheme },
        initScript: `
          localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "${scheme}" }));
          for (const [k, v] of Object.entries(${JSON.stringify(flags)})) localStorage.setItem("vs.onechat.fold." + k, v);
          window.EventSource = class { constructor() { window.emitRunner = e => this.onmessage({ data: JSON.stringify(e) });
            setTimeout(() => { this.onopen(); window.emitRunner({ kind: "roster", agents: ${JSON.stringify(agents)} }); }, 0); } close() {} };`,
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
          [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
          ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
          ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
          ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
          [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
          ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
          ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
          ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
          [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries: [], hasOlder: false } })],
          [/\/runner\/agents\/[^/]+\/input$/, async route => {
            sent.push([new URL(route.request().url()).pathname.split("/").at(-2), route.request().postDataJSON().text]);
            await route.fulfill({ status: reply.status, json: reply.status === 200 ? { ok: true } : { error: "Lane offline" } });
          }],
        ],
        url: `${baseUrl}/?team=vibesquad&focus=1`,
      });
      const chat = page.locator("#shell-v2-overlord-chat");
      const panel = page.getByTestId("shell-v2-station-panel");
      const menu = panel.locator(".shell-v2-station-menu");
      const strip = page.getByTestId("shell-v2-station-strip");
      await page.getByTestId("shell-v2-cockpit-grid").waitFor();
      const folded = page.locator(".shell-v2-cockpit-stations:not([open]) > summary"); // narrow cockpit: the strip sits under "Stations"
      if (await folded.count()) await folded.click();
      await strip.getByRole("button", { name: "Gallery", exact: true }).click();
      await panel.waitFor();
      return {
        page, sent, reply, chat, panel, menu,
        area: chat.locator(".composer textarea").first(),
        armed: chat.getByTestId("one-chat-armed"),
        result: panel.locator(".shell-v2-station-result"),
        openMenu: async () => { await panel.getByRole("button", { name: "Send to lane" }).click(); await menu.waitFor(); },
        pick: lane => menu.getByRole("button", { name: lane, exact: true }).click(),
        focused: () => page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat .composer textarea")),
        shoot: async name => { if (shots) await page.screenshot({ path: join(shots, `${name}-1440-${scheme}.png`), animations: "disabled" }); },
      };
    };

    for (const scheme of ["dark", "light"]) await t.test(`retarget, draft, Enter sends the direct-send text to the lane (${scheme})`, async () => {
      const ui = await open({ scheme });
      await ui.area.waitFor();
      await ui.openMenu();
      await ui.menu.getByText("Nothing is sent until you press Send in One Chat.").waitFor();
      await ui.shoot("menu");
      await ui.pick("Release");
      await ui.focused();
      assert.match(await ui.armed.innerText(), /^To: Release/);
      assert.equal(await ui.armed.getAttribute("data-tone"), "neutral", "the owner started this: no needs-you amber");
      assert.equal(await ui.area.inputValue(), context);
      assert.equal(await ui.area.evaluate(el => el.selectionStart), context.length, "typing adds to the end");
      assert.match(await ui.result.innerText(), /One Chat draft for Release\. Nothing was sent\. Press Send in One Chat to send\.$/);
      assert.equal(await ui.area.evaluate(el => el.scrollHeight <= el.clientHeight + 1), true, "the whole draft is readable without scrolling");
      assert.equal(await ui.menu.count(), 0);
      await ui.shoot("draft");
      assert.deepEqual(ui.sent, [], "a click never sends");
      await ui.area.press("Enter");
      await ui.armed.waitFor({ state: "detached" });
      assert.deepEqual(ui.sent, [["rn-release", context]], "same agent and text as the direct send");
      assert.equal(await ui.area.inputValue(), "");

      // One send only: the next message is the Overlord's again.
      await ui.area.fill("and you?");
      await ui.area.press("Enter");
      await ui.page.waitForFunction(() => !document.querySelector("#shell-v2-overlord-chat .composer textarea").value);
      assert.deepEqual(ui.sent[1], ["rn-overlord", "and you?"]);
    });

    await t.test("another lane moves the draft; Ask Overlord takes the chat back; Esc cancels only the lane", async () => {
      const ui = await open();
      await ui.area.waitFor();
      await ui.area.fill("My note");
      await ui.openMenu();
      await ui.pick("Release");
      await ui.focused();
      assert.equal(await ui.area.inputValue(), `My note\n${context}`, "typed text is kept");
      await ui.openMenu();
      await ui.pick("Art");
      await ui.focused();
      assert.match(await ui.armed.innerText(), /^To: Art/);
      assert.equal(count(await ui.area.inputValue(), context), 1, "no second copy");
      // Real key presses on whatever has focus: locator.press would refocus the box and hide a lost focus.
      await ui.page.keyboard.press("Escape");
      await ui.armed.waitFor({ state: "detached" });
      assert.equal(await ui.panel.count(), 1, "that Esc did not close the station");
      assert.equal(count(await ui.area.inputValue(), context), 1);
      await ui.page.keyboard.press("Escape");
      await ui.panel.waitFor({ state: "detached" }); // with no chip, Esc closes the station as before
      await ui.page.getByTestId("shell-v2-station-strip").getByRole("button", { name: "Gallery", exact: true }).click();
      await ui.openMenu();
      await ui.pick("Art");
      await ui.armed.waitFor();
      await ui.panel.getByRole("button", { name: "Ask Overlord", exact: true }).click();
      await ui.armed.waitFor({ state: "detached" });
      assert.deepEqual(ui.sent, []);
    });

    await t.test("Esc on a composer button closes the station; only the message box keeps it for the chip", async () => {
      const ui = await open();
      await ui.area.waitFor();
      await ui.openMenu();
      await ui.pick("Release");
      await ui.focused();
      await ui.armed.getByRole("button").focus();
      await ui.page.keyboard.press("Escape");
      await ui.panel.waitFor({ state: "detached" });
      assert.match(await ui.armed.innerText(), /^To: Release/, "the lane stays picked");
      assert.deepEqual(ui.sent, []);
    });

    await t.test("a pinned spot is named after the ask", async () => {
      const ui = await open();
      await ui.area.waitFor();
      await ui.panel.getByRole("button", { name: "Pin a hit" }).click();
      await ui.panel.getByRole("heading", { name: "Concept: coming later" }).click();
      await ui.openMenu();
      await ui.pick("Release");
      await ui.focused();
      const pinned = context.replace("\nProject:", "\nLooking at: Concept: coming later\nProject:");
      assert.equal(await ui.area.inputValue(), pinned);
      // Back on the station with no pin, the pinned draft is a different ask: it does not count as a copy of this one.
      const strip = ui.page.getByTestId("shell-v2-station-strip");
      await strip.getByRole("button", { name: "Usage", exact: true }).click();
      await strip.getByRole("button", { name: "Gallery", exact: true }).click();
      await ui.openMenu();
      await ui.pick("Release");
      await ui.result.waitFor();
      assert.equal(await ui.area.inputValue(), `${pinned}\n${context}`);
    });

    await t.test("1920 and 1280 wide: the menu fits and the draft's box is on screen", async () => {
      for (const viewport of [{ width: 1920, height: 1080 }, { width: 1280, height: 800 }]) {
        const ui = await open({ viewport });
        await ui.area.waitFor();
        await ui.openMenu();
        await ui.pick("Release"); // a real click: fails when something covers the button
        await ui.focused();
        await ui.armed.waitFor();
        const box = await ui.area.boundingBox();
        assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, `${viewport.width}: ${JSON.stringify(box)}`);
        assert.equal(await ui.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${viewport.width}: no sideways scroll`);
        assert.deepEqual(ui.sent, []);
      }
    });

    await t.test("a minimized chat opens; a failed send keeps the text and the lane", async () => {
      const ui = await open();
      await ui.area.waitFor();
      await ui.chat.getByRole("button", { name: "Minimize chat" }).click();
      await ui.openMenu();
      await ui.pick("Release");
      await ui.focused();
      assert.equal(await ui.chat.locator(".shell-v2-right-chat[data-minimized]").count(), 0);
      ui.reply.status = 409;
      await ui.area.press("Enter");
      await ui.chat.getByTestId("send-error").waitFor();
      assert.equal(await ui.area.inputValue(), context);
      assert.match(await ui.armed.innerText(), /^To: Release/);
    });

    await t.test("the chat going away under an open menu sends nothing", async () => {
      const ui = await open();
      await ui.area.waitFor();
      await ui.openMenu();
      await ui.menu.getByText(/Nothing is sent/).waitFor();
      // Hide and click in one task, before the menu can notice.
      await ui.page.evaluate(() => {
        document.querySelector("#shell-v2-overlord-chat .composer").style.display = "none";
        [...document.querySelectorAll(".shell-v2-station-menu button")].find(b => b.textContent === "Release").click();
      });
      await ui.panel.getByRole("alert").getByText(/Nothing was sent/).waitFor();
      assert.deepEqual(ui.sent, []);
      assert.equal(await ui.area.inputValue(), "");
    });

    await t.test("flag f15 or f0 off, or no One Chat composer: the old direct send", async () => {
      for (const opts of [{ flags: { f15: "0" } }, { flags: { f15: "off" } }, { flags: { f0: "0" } }, { hide: true }]) {
        const why = JSON.stringify(opts);
        const ui = await open(opts);
        await ui.area.waitFor();
        if (opts.hide) await ui.page.addStyleTag({ content: "#shell-v2-overlord-chat .composer { display: none !important; }" });
        await ui.openMenu();
        assert.equal(await ui.menu.getByText(/Nothing is sent/).count(), 0, why);
        await ui.pick("Release");
        await ui.result.getByText("Sent to Release.").waitFor();
        assert.deepEqual(ui.sent, [["rn-release", context]], why);
        assert.equal(await ui.armed.count(), 0, why);
        assert.equal(await ui.area.inputValue(), "", why);
      }
    });
  });
});
