import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// One Chat fold F1 (idea-3240): a decision's typed reply goes through One Chat, behind the "Answering: <ask>" chip on its Needs you row.
// The row keeps its option buttons; the reply takes the same route and payload as the old box.
const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const shots = process.env.VS_TEST_SHOT_DIR;
if (shots) mkdirSync(shots, { recursive: true });

const overlord = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex",
  cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "release", name: "Release" }] }];
const base = { squad: "vibesquad", lane: "hub", ts: 1, source: "log", structured: true };
const free = { ...base, id: "ny-free", ask: "What should the release be called?", kind: "answer", decides: "The release name" };
const options = { ...base, id: "ny-opts", ask: "Which channel ships first?", kind: "answer", decides: "The first channel", lean: "Beta", alts: ["Beta", "Stable"] };
const yesno = { ...base, id: "ny-yn", ask: "Ship tonight?", kind: "yesno", decides: "What lands tonight", lean: "Ship it", alts: ["Ship it", "Hold"] };
const chatRows = Array.from({ length: 12 }, (_, i) => ({ item: { type: "assistant_message", text: `Chat update ${i}: the release lane is on its way.` },
  timestamp: new Date(1700000000000 + i * 1000).toISOString(), seqStart: i + 1 }));

/** The element is drawn in this theme colour. */
const paintedAs = (el, token, prop = "borderTopColor") => el.evaluate((node, [name, key]) => {
  const probe = node.appendChild(document.createElement("i"));
  probe.style.color = `var(${name})`;
  const want = getComputedStyle(probe).color;
  probe.remove();
  return getComputedStyle(node)[key] === want;
}, [token, prop]);

test("decision reply: One Chat chip resolves the decision; flag off or no composer keeps the box", async t => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable); // a skip is not a pass
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 280_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const open = async ({ items = [free, options, yesno], flags = {}, scheme = "dark", viewport = { width: 1440, height: 900 }, agents = [overlord] } = {}) => {
      const answers = [];
      const toAgents = [];
      const reply = { next: null, hold: null };
      const { page } = await openPage({
        defaultTimeout: 10_000,
        contextOptions: { viewport, colorScheme: scheme },
        initScript: `
          localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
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
          ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
          ["**/__vibesquad/decisions/answer", async route => {
            const batch = route.request().postDataJSON().answers;
            answers.push(batch);
            if (reply.hold) await reply.hold;
            const result = reply.next ?? { status: "delivered" };
            await route.fulfill({ json: { ok: result.status === "delivered", results: [{ id: batch[0].id, choice: batch[0].choice, ...result }] } });
          }],
          ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
          ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
          [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries: chatRows, hasOlder: false } })],
        ],
        url: `${baseUrl}/?team=vibesquad&focus=1`,
      });
      page.on("request", r => { if (r.method() === "POST" && /\/runner\/agents\//.test(r.url())) toAgents.push(r.url()); });
      const chat = page.locator("#shell-v2-overlord-chat");
      const row = id => page.locator(`[data-need-id="${id}"]`);
      const unfold = async id => {
        const fold = row(id).locator(".shell-v2-right-fold");
        await fold.waitFor();
        if (await fold.getAttribute("aria-expanded") === "false") await fold.click();
      };
      return {
        page, answers, toAgents, reply, chat, row, unfold,
        area: chat.locator(".composer textarea").first(),
        armed: chat.getByTestId("one-chat-armed"),
        arm: id => row(id).getByTestId("decision-answer-in-one-chat"),
        hint: id => row(id).getByTestId("decision-armed-hint"),
        box: id => row(id).locator("textarea"),
        receipt: chat.locator("[data-testid^=one-chat-receipt]:visible").last(),
        focused: () => page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat .composer textarea")),
        shoot: async name => { if (shots) await page.screenshot({ path: join(shots, `${name}-1440-${scheme}.png`), animations: "disabled" }); },
      };
    };

    for (const scheme of ["dark", "light"]) await t.test(`chip, send, same payload (${scheme})`, async () => {
      const ui = await open({ scheme });
      await ui.area.waitFor();
      await ui.unfold("ny-opts");
      await ui.arm("ny-opts").waitFor();
      assert.equal(await ui.box("ny-opts").count(), 0, "no second input");
      assert.equal(await ui.row("ny-opts").locator(".boring-decision-choice").count(), 2, "the option buttons stay");
      assert.equal(await ui.armed.count(), 0, "opening a row does not take over the chat");
      assert.equal(await ui.arm("ny-opts").getAttribute("aria-pressed"), "false");
      assert.equal(await ui.hint("ny-opts").count(), 0);
      const look = () => ui.arm("ny-opts").evaluate(el => { const s = getComputedStyle(el); return { fill: s.backgroundColor, outline: s.outlineStyle }; });
      const idle = await look();
      assert.notEqual(idle.fill, "rgba(0, 0, 0, 0)", "a filled button, not bare text");
      await ui.shoot("card");
      await ui.arm("ny-opts").click();
      await ui.focused();
      assert.match(await ui.armed.innerText(), /^Answering: Which channel ships first\?/);
      assert.equal(await ui.arm("ny-opts").innerText(), "Answering in One Chat");
      assert.equal(await ui.arm("ny-opts").getAttribute("aria-pressed"), "true");
      assert.deepEqual([idle.outline, (await look()).outline], ["none", "solid"], "armed looks different");
      assert.match(await ui.hint("ny-opts").innerText(), /Esc in that box cancels/);
      assert.equal(await ui.armed.getAttribute("data-tone"), "blocking", "an agent waits on this answer");
      assert.ok(await paintedAs(ui.armed, "--st-attn"), "amber");
      await ui.area.fill("  Nightly, then beta ");
      await ui.shoot("chip");
      await ui.area.press("Enter");
      await ui.row("ny-opts").waitFor({ state: "detached" });
      assert.deepEqual(ui.answers, [[{ id: "ny-opts", choice: "reply", text: "Nightly, then beta" }]]);
      assert.equal(await ui.armed.count(), 0, "one send only");
      assert.equal(await ui.area.inputValue(), "");
      await ui.page.waitForFunction(() => /Answering: Which channel ships first\? · sent: Nightly, then beta/.test(document.querySelector("#shell-v2-overlord-chat").innerText));
      await ui.shoot("sent");
      assert.deepEqual(ui.toAgents, [], "the chat's own agent got nothing");
    });

    await t.test("failure keeps the text and the chip; a double Enter sends once; answered elsewhere is not called sent", async () => {
      const ui = await open();
      await ui.unfold("ny-free");
      await ui.arm("ny-free").click();
      ui.reply.next = { status: "failed", error: "Recipient offline" };
      await ui.area.fill("Aurora");
      await ui.area.press("Enter");
      await ui.chat.getByTestId("send-error").waitFor();
      assert.match(await ui.chat.getByTestId("send-error").innerText(), /Recipient offline/);
      assert.equal(await ui.area.inputValue(), "Aurora");
      assert.match(await ui.armed.innerText(), /^Answering: What should the release be called\?/);
      await ui.focused();

      const gate = Promise.withResolvers();
      ui.reply.hold = gate.promise;
      ui.reply.next = { status: "rejected", error: "already answered", already: true };
      await ui.area.press("Enter");
      await ui.area.press("Enter");
      await ui.page.waitForTimeout(200);
      assert.equal(ui.answers.length, 2);
      assert.equal(await ui.arm("ny-free").isDisabled(), true, "busy while the reply is out");
      gate.resolve();
      await ui.row("ny-free").waitFor({ state: "detached" });
      await ui.page.waitForFunction(() => /not sent, already answered: Aurora/.test(document.querySelector("#shell-v2-overlord-chat").innerText));
      assert.equal(ui.answers.length, 2);
      assert.deepEqual(ui.toAgents, []);
    });

    await t.test("Esc clears; a second row takes the chip; an option click closes its own chip; yes/no has no reply", async () => {
      const ui = await open();
      for (const id of ["ny-free", "ny-opts", "ny-yn"]) await ui.unfold(id);
      assert.equal(await ui.arm("ny-yn").count() + await ui.box("ny-yn").count(), 0);
      await ui.arm("ny-free").click();
      await ui.focused();
      await ui.area.press("Escape");
      assert.equal(await ui.armed.count(), 0);
      assert.equal(await ui.arm("ny-free").innerText(), "Answer in One Chat");
      assert.equal(await ui.arm("ny-free").getAttribute("aria-pressed"), "false");
      assert.equal(await ui.hint("ny-free").count(), 0);
      await ui.arm("ny-free").click();
      await ui.arm("ny-opts").click();
      assert.match(await ui.armed.innerText(), /^Answering: Which channel/);
      assert.deepEqual([await ui.arm("ny-free").getAttribute("aria-pressed"), await ui.arm("ny-opts").getAttribute("aria-pressed")], ["false", "true"]);
      // ny-free leaves: the chip is ny-opts's now and stays.
      await ui.arm("ny-free").click();
      await ui.arm("ny-opts").click();
      await ui.row("ny-yn").getByRole("button", { name: "Ship it" }).click();
      await ui.row("ny-yn").waitFor({ state: "detached" });
      assert.equal(await ui.armed.count(), 1, "another decision's answer leaves the chip");
      await ui.row("ny-opts").getByRole("button", { name: "Stable" }).click();
      await ui.row("ny-opts").waitFor({ state: "detached" });
      await ui.armed.waitFor({ state: "detached" });
      assert.deepEqual(ui.answers, [[{ id: "ny-yn", choice: "alt:0" }], [{ id: "ny-opts", choice: "alt:1" }]]);
    });

    await t.test("a minimized chat still takes the reply and shows the receipt", async () => {
      const ui = await open();
      await ui.unfold("ny-free");
      await ui.chat.getByRole("button", { name: "Minimize chat" }).click();
      await ui.arm("ny-free").click();
      await ui.focused();
      assert.equal(await ui.armed.isVisible(), true);
      await ui.area.fill("Borealis");
      await ui.area.press("Enter");
      await ui.row("ny-free").waitFor({ state: "detached" });
      assert.deepEqual(ui.answers, [[{ id: "ny-free", choice: "reply", text: "Borealis" }]]);
      assert.match(await ui.chat.getByTestId("one-chat-receipt-latest").innerText(), /sent: Borealis$/);
    });

    await t.test("the composer goes and comes: chip cleared, box back, typed text never hidden", async () => {
      const ui = await open();
      await ui.unfold("ny-free");
      await ui.arm("ny-free").click();
      await ui.armed.waitFor();
      const emit = list => ui.page.evaluate(agents => window.emitRunner({ kind: "roster", agents }), list);
      await emit([{ ...overlord, status: "closed" }]);
      await ui.chat.getByTestId("shell-v2-right-chat-none").waitFor();
      await ui.box("ny-free").waitFor();
      await emit([overlord]);
      await ui.arm("ny-free").waitFor();
      assert.equal(await ui.armed.count(), 0, "a lost chat does not come back armed");
      await emit([{ ...overlord, status: "closed" }]);
      await ui.box("ny-free").fill("typed here");
      await emit([overlord]);
      await ui.area.waitFor();
      await ui.page.waitForTimeout(300);
      assert.equal(await ui.box("ny-free").inputValue(), "typed here");
      await ui.row("ny-free").getByRole("button", { name: "Send" }).click();
      await ui.row("ny-free").waitFor({ state: "detached" });
      assert.deepEqual(ui.answers, [[{ id: "ny-free", choice: "reply", text: "typed here" }]]);
    });

    await t.test("narrow drawer: the composer comes into view; closing the drawer clears the chip", async () => {
      const ui = await open({ viewport: { width: 700, height: 844 } });
      const toggle = ui.page.locator(".shell-v2-right-toggle");
      await toggle.click();
      await ui.unfold("ny-free");
      await ui.arm("ny-free").click();
      await ui.focused();
      const box = await ui.area.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= 844, JSON.stringify(box));
      assert.ok(await ui.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      await toggle.click();
      await ui.row("ny-free").waitFor({ state: "detached" });
      assert.equal(await ui.page.getByTestId("one-chat-armed").count(), 0);
    });

    for (const scheme of shots ? ["dark", "light"] : ["dark"]) await t.test(`answered elsewhere or drawer closed mid-typing: the draft stays behind a notice and does not go to the Overlord (${scheme})`, async () => {
      const items = [free, yesno];
      const ui = await open({ items, scheme });
      await ui.unfold("ny-free");
      await ui.arm("ny-free").click();
      await ui.area.fill("Aurora");
      items.shift(); // the next poll (15 s) no longer lists it
      await ui.row("ny-free").waitFor({ state: "detached", timeout: 25_000 });
      await ui.page.waitForFunction(() => /^No longer open here: What should the release be called\?/.test(document.querySelector("#shell-v2-overlord-chat [data-testid=one-chat-armed]")?.innerText));
      assert.equal(await ui.armed.getAttribute("data-tone"), "err", "a warning, not a normal chip");
      assert.ok(await paintedAs(ui.armed, "--st-err"), "red border");
      assert.ok(await paintedAs(ui.armed.locator("span"), "--st-err", "color"), "red text");
      await ui.shoot("closed");
      for (let i = 0; i < 2; i++) { // a second Enter is held too
        await ui.area.press("Enter");
        await ui.chat.getByTestId("send-error").waitFor();
        assert.match(await ui.chat.getByTestId("send-error").innerText(), /no longer open here/);
        assert.equal(await ui.area.inputValue(), "Aurora");
        assert.equal(await ui.armed.count(), 1);
      }
      assert.deepEqual([ui.answers, ui.toAgents], [[], []]);
      await ui.area.press("Escape");
      assert.equal(await ui.armed.count(), 0);
      assert.equal(await ui.area.inputValue(), "Aurora", "the owner decides what happens to the text");

      const narrow = await open({ viewport: { width: 700, height: 844 } });
      const toggle = narrow.page.locator(".shell-v2-right-toggle");
      await toggle.click();
      await narrow.unfold("ny-free");
      await narrow.arm("ny-free").click();
      await narrow.area.fill("Aurora");
      await toggle.click();
      await narrow.row("ny-free").waitFor({ state: "detached" });
      assert.match(await narrow.armed.innerText(), /^No longer open here/);
      await toggle.click();
      await narrow.unfold("ny-free");
      await narrow.arm("ny-free").click();
      assert.match(await narrow.armed.innerText(), /^Answering: What should/);
      await narrow.area.press("Enter");
      await narrow.row("ny-free").waitFor({ state: "detached" });
      assert.deepEqual(narrow.answers, [[{ id: "ny-free", choice: "reply", text: "Aurora" }]]);
    });

    await t.test("flag f1 off, or f0 off: the old box, same payload", async () => {
      for (const flags of [{ f1: "0" }, { f1: "off" }, { f0: "0" }]) {
        const why = JSON.stringify(flags);
        const ui = await open({ flags });
        await ui.area.waitFor();
        await ui.unfold("ny-free");
        await ui.box("ny-free").waitFor();
        await ui.page.waitForTimeout(200);
        assert.equal(await ui.box("ny-free").getAttribute("placeholder"), "Type your answer", why);
        assert.equal(await ui.arm("ny-free").count(), 0, why);
        await ui.box("ny-free").fill(" Aurora ");
        await ui.row("ny-free").getByRole("button", { name: "Send" }).click();
        await ui.row("ny-free").waitFor({ state: "detached" });
        assert.deepEqual(ui.answers, [[{ id: "ny-free", choice: "reply", text: "Aurora" }]], why);
        await ui.page.close();
      }
    });
  });
});
