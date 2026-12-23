import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex",
  cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "release", name: "Release" }] }];
const chatAsk = "Pick how to land the stalled slices";
const decision = "```vs:decision\nsummary: " + chatAsk + "\ndo: Approve the whole stack\nalt: Re-slice s0 into smaller reviewable pieces\nalt: Hold\n```";
const deskItem = (id, ask) => ({ id, squad: "vibesquad", lane: "hub", ask, ts: Date.now(), source: "log", structured: true,
  kind: "yesno", decides: "What lands tonight", lean: "Ship it", alts: ["Ship it", "Hold"] });
const mkOld = n => Array.from({ length: n }, (_, i) => deskItem(`ny-fix-${i}`, `Decision number ${i}: which way do we go?`));
const row = (text, index) => ({ item: { type: "assistant_message", text }, timestamp: new Date(1700000000000 + index * 1000).toISOString(), seqStart: index + 1 });
const chatRows = withDecision => [...(withDecision ? [row(decision, 0)] : []),
  ...Array.from({ length: 40 }, (_, i) => row("Chat update " + i + ": the quick brown fox jumps over the lazy dog.", i + 1))];
const blocked = { workId: "gate-1", project: "vibesquad", lane: "release", state: "blocked", nextAction: "Approve the release gate", promiseRef: "Release only after the owner picks a channel" };

const hitCards = [0, 1].map(i => ({ id: "hit" + i, teamId: "vibesquad", intent: "apply", status: "open", source: "owner-playtest",
  createdAt: new Date(Date.now() - i * 3600e3).toISOString(), text: "owner\n" + ["Save button overlaps the footer", "Chat scroll jumps after sending"][i], telemetry: { buildId: "b-4c2e" + i } }));
async function open(openPage, baseUrl, { items = [], withChat = false, work = [], viewport, url = "/?team=vibesquad&focus=1", scheme = "dark", bugs = "hits", ownBox = false }) {
  const { page } = await openPage({
    contextOptions: { viewport, colorScheme: scheme },
    initScript: `
      localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
      ${ownBox ? 'localStorage.setItem("vs.onechat.fold.f1", "0");' : ""} // the row's own reply box; the One Chat path: desk-onechat-fold-f1
      window.EventSource = class { constructor() { window.emitRunner = e => this.onmessage({ data: JSON.stringify(e) });
        setTimeout(() => { this.onopen(); window.emitRunner({ kind: "roster", agents: [${JSON.stringify(agent)}] }); }, 0); } close() {} };
    `,
    routeHandlers: [
      ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
      [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
      ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
      ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
      ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
      [/\/__vibesquad\/inbox(?:\?|$)/, route => bugs === "error" ? route.fulfill({ status: 500, json: { ok: false } }) : route.fulfill({ json: { ok: true, cards: hitCards } })],
      ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
      ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work, projects: {} } })],
      ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries: chatRows(withChat), hasOlder: false } })],
    ],
    url: baseUrl + url,
  });
  await page.getByTestId("shell-v2-right-stack").waitFor();
  return page;
}
const skip = browserSkipReason({ pw, exe });
const listBox = page => page.locator('section[aria-label="Needs you"] > .shell-v2-right-disclosure-body');
const inside = async (page, loc) => {
  const l = await listBox(page).boundingBox(), b = await loc.boundingBox();
  return !!b && b.y >= l.y - 1 && b.y + b.height <= l.y + l.height + 1;
};


const long = ["Approve the whole stack and let the release lane merge every slice tonight without waiting for review",
  "Re-slice s0 into smaller reviewable pieces and hold the rest until the owner has looked at each one in turn",
  "Hold everything until the Monday sync and ask the Hub to collect the open questions from every lane first",
  "Cancel the release train entirely and re-plan the whole milestone from the current master tip tomorrow"];
const longItem = { ...deskItem("ny-long", "Pick how to land the stalled slices across every lane"), decides: "Whether the release lane may merge tonight, which changes what the owner reviews tomorrow and what the Hub schedules next week", lean: long[0], alts: long };
const mk = n => Array.from({ length: n }, (_, i) => deskItem(`ny-fix-${i}`, `Decision number ${i}: which way do we go?`));
const free = { id: "ny-free", squad: "vibesquad", lane: "hub", ask: "What should the release be called?", ts: Date.now(), source: "log", structured: true, kind: "answer", decides: "The release name" };
const railBox = page => page.getByTestId("shell-v2-right-stack").boundingBox();
const fullyVisible = async (page, loc) => {
  const l = await listBox(page).boundingBox(), b = await loc.boundingBox(), vp = page.viewportSize();
  return !!b && b.y >= l.y - 1 && b.y + b.height <= l.y + l.height + 1 && b.y + b.height <= vp.height;
};
const reveal = (page, id) => page.evaluate(i => window.dispatchEvent(new CustomEvent("vs:rail-reveal-need", { detail: { id: i, n: 900 + Math.floor(Math.random() * 1e6) } })), id);

test("L1 r4: rail reaches every decision, answers stay readable, closed list gives room back", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 280_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    await t.test("UX major: every answer of an open decision is fully visible at 1280x800 (Build and Timeline) and 1440x900", async () => {
      for (const url of ["/?team=vibesquad&focus=1", "/?team=vibesquad&focus=1&agent=station%3Atimeline"]) {
        for (const [viewport, scheme] of [[{ width: 1280, height: 800 }, "dark"], [{ width: 1280, height: 800 }, "light"], [{ width: 1440, height: 900 }, "dark"]]) {
          const page = await open(openPage, baseUrl, { items: [longItem], withChat: false, viewport, url, work: [], scheme });
          const buttons = page.locator('[data-need-id="ny-long"] .boring-decision-choice');
          await buttons.first().waitFor();
          await page.waitForTimeout(250);
          if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${url.includes("timeline") ? "timeline" : "build"}-${viewport.width}x${viewport.height}-${scheme}-long-answers.png` });
          if (process.env.PROBE) console.error(url, viewport.width, JSON.stringify(await page.evaluate(() => [...document.querySelectorAll(".shell-v2-right-stack, .shell-v2-right-panels, .shell-v2-right-panels > *, .shell-v2-right-panels > section > .shell-v2-right-disclosure-body, .shell-v2-right-decision")].map(e => [e.className.toString().slice(0, 28), Math.round(e.getBoundingClientRect().top), Math.round(e.getBoundingClientRect().height), e.scrollHeight]))));
          assert.ok(await buttons.count() >= 4);
          for (let i = 0; i < await buttons.count(); i++) assert.ok(await fullyVisible(page, buttons.nth(i)), `${url} ${viewport.width}: answer ${i} fully visible`);
          const texts = await buttons.evaluateAll(els => els.map(e => e.scrollHeight <= e.clientHeight + 1 && e.scrollWidth <= e.clientWidth + 1));
          assert.ok(texts.every(Boolean), "answers wrap, none clipped inside its own button");
          const reason = await page.locator('[data-need-id="ny-long"] .shell-v2-right-reason').evaluate(e => e.scrollHeight <= e.clientHeight + 1);
          assert.ok(reason, `${url} ${viewport.width}: the open decision's reason is readable in full`);
          const tl = await page.locator(".shell-v2-right-stack .timeline").boundingBox();
          assert.ok(tl.height >= 120 - 1, `transcript ${tl.height}`);
          const composer = await page.locator(".shell-v2-right-stack .composer-row textarea").boundingBox();
          assert.ok(composer && composer.y + composer.height <= viewport.height, "composer on screen");
          // "+N more" counts only unseen rows: one decision, already open, shows no pill.
          assert.equal(await page.getByTestId("needs-you-more-below").count(), 0);
          await page.close();
        }
      }
    });

    await t.test("shots (SHOTS=dir): an ordinary open decision", { skip: !process.env.SHOTS }, async () => {
      for (const url of ["/?team=vibesquad&focus=1", "/?team=vibesquad&focus=1&agent=station%3Atimeline"]) {
        for (const viewport of [{ width: 1280, height: 800 }, { width: 1440, height: 900 }]) {
          const page = await open(openPage, baseUrl, { items: mk(3), viewport, url });
          await page.locator('[data-need-id="ny-fix-0"] .shell-v2-right-fold').click();
          await page.waitForTimeout(300);
          await page.screenshot({ path: `${process.env.SHOTS}/${url.includes("timeline") ? "timeline" : "build"}-${viewport.width}x${viewport.height}-dark-open.png` });
          await page.close();
        }
      }
    });

    await t.test("UX major: a chat decision's expanded alternatives stay visible at 1280x800", async () => {
      const page = await open(openPage, baseUrl, { withChat: true, viewport: { width: 1280, height: 800 } });
      await page.getByTestId("decision-more").click();
      await page.waitForTimeout(250);
      const alts = page.locator('[data-testid="needs-you-chat-decision"] .decision-card button');
      const n = await alts.count();
      for (let i = 0; i < n; i++) assert.ok(await fullyVisible(page, alts.nth(i)), `chat card control ${i} (${await alts.nth(i).innerText()}) visible`);
    });

    await t.test("M1: the rail reaches the sixth decision (+N more expands, link opens that row) and free text is answered in the rail", async () => {
      const items = [...mk(7), free];
      const page = await open(openPage, baseUrl, { items, viewport: { width: 1440, height: 900 }, ownBox: true });
      const bodies = [];
      await page.route("**/__vibesquad/decisions/answer", async route => { bodies.push(route.request().postDataJSON()); await route.fulfill({ json: { ok: true, results: [{ id: "ny-free", choice: "reply", status: "delivered" }] } }); });
      await page.locator('[data-need-id="ny-fix-0"]').waitFor();
      assert.equal(await page.locator('[data-need-id="ny-fix-5"]').count(), 0, "past the limit: not listed yet");
      await reveal(page, "ny-fix-5");
      await page.waitForFunction(() => document.querySelector('[data-need-id="ny-fix-5"] .shell-v2-right-fold')?.getAttribute("aria-expanded") === "true");
      assert.ok(await page.locator('[data-need-id="ny-fix-5"] .boring-decision-choice').first().isVisible(), "its answers render in the rail");
      await page.reload();
      await page.locator('[data-need-id="ny-fix-0"]').waitFor();
      await page.getByRole("button", { name: /^\d+ more$/ }).click();
      await page.locator('[data-need-id="ny-free"]').waitFor();
      await reveal(page, "ny-free");
      const box = page.getByRole("textbox", { name: /What should the release be called/ });
      await box.waitFor();
      assert.equal(await page.locator('[data-need-id="ny-free"] a[href="?view=decisions"]').count(), 0, "no link out for a free-text decision");
      await box.fill("Aurora");
      await page.locator('[data-need-id="ny-free"]').getByRole("button", { name: "Send" }).click();
      await page.waitForFunction(() => true);
      await page.waitForTimeout(300);
      assert.match(JSON.stringify(bodies), /"reply"/);
      assert.match(JSON.stringify(bodies), /Aurora/);
    });

    await t.test("M2: closing Needs you clears the open state (transcript floor, Bugs hits)", async () => {
      const page = await open(openPage, baseUrl, { items: mk(1), viewport: { width: 1440, height: 900 }, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline" });
      await page.locator('[data-need-id="ny-fix-0"] .boring-decision-choice').first().waitFor();
      assert.equal(await page.locator(".shell-v2-right-panels").getAttribute("data-decision-open"), "true");
      await page.locator('section[aria-label="Needs you"] .shell-v2-right-disclosure').click();
      assert.equal(await page.locator(".shell-v2-right-panels").getAttribute("data-decision-open"), null);
      const hits = page.locator('section[aria-label="Bugs hits"] .shell-v2-right-disclosure');
      await page.waitForFunction(() => document.querySelector('[aria-label="Bugs hits"] .shell-v2-right-disclosure')?.getAttribute("aria-expanded") === "true");
      assert.equal(await hits.getAttribute("aria-expanded"), "true");
      assert.ok((await page.locator(".shell-v2-right-stack .timeline").boundingBox()).height >= 180 - 1);
    });

    await t.test("R5 M1: a folded free-text decision shows no reply form or error; the draft survives fold and unfold", async () => {
      const page = await open(openPage, baseUrl, { items: [free, ...mk(1)], viewport: { width: 1440, height: 900 }, ownBox: true });
      await page.route("**/__vibesquad/decisions/answer", route => route.fulfill({ json: { ok: false, error: "Hub is offline" }, status: 200 }));
      const li = page.locator('[data-need-id="ny-free"]');
      const fold = li.locator(".shell-v2-right-fold");
      assert.equal(await fold.getAttribute("aria-expanded"), "false");
      assert.equal(await li.locator("textarea").count(), 0, "folded: no textarea");
      await fold.click();
      const box = li.getByRole("textbox");
      await box.fill("Aurora");
      await li.getByRole("button", { name: "Send" }).click();
      await li.getByRole("alert").waitFor();
      await fold.click();
      assert.equal(await li.locator("textarea").count(), 0, "folded: no textarea");
      assert.equal(await li.getByRole("button", { name: "Send" }).count(), 0, "folded: no Send");
      assert.equal(await li.getByRole("alert").count(), 0, "folded: no error");
      await fold.click();
      assert.equal(await li.getByRole("textbox").inputValue(), "Aurora", "draft kept");
    });

    await t.test("R5 L1: focus returns to the textarea after a failed reply and lands on the first new row after N more", async () => {
      const page = await open(openPage, baseUrl, { items: [free, ...mk(6)], viewport: { width: 1440, height: 900 }, ownBox: true });
      await page.route("**/__vibesquad/decisions/answer", route => route.fulfill({ json: { ok: false, error: "Hub is offline" } }));
      const li = page.locator('[data-need-id="ny-free"]');
      await li.locator(".shell-v2-right-fold").click();
      await li.getByRole("textbox").fill("Aurora");
      await li.getByRole("button", { name: "Send" }).click();
      await li.getByRole("alert").waitFor();
      await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
      await page.reload();
      await page.locator('[data-need-id="ny-fix-0"]').waitFor();
      await page.getByRole("button", { name: /^\d+ more$/ }).click();
      await page.waitForFunction(() => { const li = document.activeElement?.closest("[data-need-id]"); return !!li && [...li.parentElement.children].indexOf(li) === 5; });
      assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY");
    });

    await t.test("R5 minor: one '+N more' click shows every decision (no second pill); folded titles clamp to 2 lines with a tooltip", async () => {
      const items = mk(12).map((it, i) => ({ ...it, ask: `Approve the redesigned cockpit layout slice number ${i} for the release lane tonight` }));
      const page = await open(openPage, baseUrl, { items, viewport: { width: 1280, height: 800 } });
      const pill = page.getByTestId("needs-you-more-below");
      await pill.waitFor();
      await pill.click();
      await page.waitForTimeout(400);
      assert.equal(await page.locator('[data-need-id^="ny-fix-"]').count(), 12, "all decisions rendered after one click");
      await page.waitForFunction(() => (() => { const li = document.activeElement?.closest("[data-need-id]"); return !!li && [...li.parentElement.children].indexOf(li) === 5; }));
      assert.equal(await page.getByRole("button", { name: /^\d+ more$/ }).count(), 0, "no second N more link");
      const info = await page.locator(".shell-v2-right-fold").first().evaluate(e => { const t = e.querySelector(".shell-v2-right-fold-text"); const lh = parseFloat(getComputedStyle(t).lineHeight) || 18; return { title: e.title, h: t.clientHeight, lh }; });
      assert.match(info.title, /number 0 for the release lane tonight/);
      assert.ok(info.h <= info.lh * 2 + 2, `folded title at most 2 lines (${info.h}px)`);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/build-1280x800-dark-12-decisions.png` });
    });

    await t.test("UX minor: same-prefix gate tiles show a distinguishing part (3 lines) and keep the full title as a tooltip", async () => {
      const gates = [1, 2, 3].map(i => ({ ...deskItem(`ny-pre-${i}`, `Approve the redesigned cockpit layout slice: decision ${i}`) }));
      const page = await open(openPage, baseUrl, { items: gates, viewport: { width: 1440, height: 900 } });
      const titles = page.getByTestId("shell-v2-build-timeline").getByTestId("shell-v2-build-node-gated").locator("strong");
      await titles.first().waitFor();
      const info = await titles.evaluateAll(els => els.map(e => ({ text: e.textContent, title: e.title, clipped: e.scrollHeight > e.clientHeight + 1 })));
      assert.equal(info.length, 3);
      for (const [i, row] of info.entries()) {
        assert.equal(row.title, row.text);
        assert.equal(row.clipped, false, `${row.text} is not clipped`);
        assert.match(row.text, new RegExp(`decision ${i + 1}$`));
      }
    });
  });
});
