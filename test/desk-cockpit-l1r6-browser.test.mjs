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


const twelve = () => [longItem, ...mk(11)];
const optionsAnswer = { ...free, id: "ny-opts", ask: "Which name should the release carry?", kind: "answer", lean: "Aurora", alts: ["Aurora", "Borealis"] };

test("L1 r6: long answers with 12 decisions, reply beside options, Retry keeps the owner's choice, badge, transcript", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 280_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    await t.test("4: all answers of the open decision are fully visible with 12 decisions queued (1280x800, Build and Timeline, dark and light)", async () => {
      for (const url of ["/?team=vibesquad&focus=1", "/?team=vibesquad&focus=1&agent=station%3Atimeline"]) {
        for (const scheme of ["dark", "light"]) {
          const page = await open(openPage, baseUrl, { items: twelve(), viewport: { width: 1280, height: 800 }, url, scheme });
          await page.locator('[data-need-id="ny-long"]').waitFor();
          await reveal(page, "ny-long");
          const buttons = page.locator('[data-need-id="ny-long"] .boring-decision-choice');
          await buttons.first().waitFor();
          await page.waitForTimeout(400);
          if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${url.includes("timeline") ? "timeline" : "build"}-1280x800-${scheme}-12-long-answers.png` });
          assert.ok(await buttons.count() >= 4);
          for (let i = 0; i < await buttons.count(); i++) assert.ok(await fullyVisible(page, buttons.nth(i)), `${url} ${scheme}: answer ${i} fully visible`);
          const none = page.locator('[data-need-id="ny-long"] .boring-decision-choice.is-not');
          for (let i = 0; i < await none.count(); i++) assert.ok(await fullyVisible(page, none.nth(i)), "None of these fully visible");
          // The open row's title sits at the list's top edge (scrollRowIntoList), so its first action is in view without scrolling the list further.
          const rowTop = await page.locator('[data-need-id="ny-long"] .shell-v2-right-fold').boundingBox(), listTop = await listBox(page).boundingBox();
          assert.ok(rowTop.y - listTop.y >= -1 && rowTop.y - listTop.y <= 20, `${url} ${scheme}: open row title at the list top (${rowTop.y} vs ${listTop.y})`);
          await page.close();
        }
      }
    });

    await t.test("4b: dragged to 260px at 1280x800 the long answers and None of these stay fully visible", async () => {
      const page = await open(openPage, baseUrl, { items: twelve(), viewport: { width: 1280, height: 800 } });
      await page.addStyleTag({ content: ".shell-v2-cockpit-grid { --cockpit-chat-width: 260px !important; }" });
      await page.locator('[data-need-id="ny-long"]').waitFor();
      await reveal(page, "ny-long");
      await page.waitForTimeout(400);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/rail-260-1280x800.png` });
      assert.ok(Math.abs((await railBox(page)).width - 260) <= 2, "rail is 260px wide");
      // Header h2 at 260px: the count stays inside the header (the scope gives way first), clear of Expand.
      const head = await page.evaluate(() => {
        const header = document.querySelector('section[aria-label="Needs you"] > header'), box = node => node?.getBoundingClientRect();
        const count = box(header.querySelector(".shell-v2-right-count")), expand = box(header.querySelector(".shell-v2-right-expand")), h = box(header);
        return { count, expand, h, overflow: header.scrollWidth > header.clientWidth + 1 };
      });
      assert.ok(head.count && head.count.width > 0 && (head.count.right <= head.expand.left + 1 || head.count.bottom <= head.expand.top + 1) && head.count.right <= head.h.right && head.count.left >= head.h.left, `count visible in header: ${JSON.stringify(head)}`);
      assert.equal(head.overflow, false, "header does not overflow at 260px");
      const buttons = page.locator('[data-need-id="ny-long"] .boring-decision-choice');
      assert.ok(await buttons.count() >= 4);
      for (let i = 0; i < await buttons.count(); i++) assert.ok(await fullyVisible(page, buttons.nth(i)), `answer ${i} fully visible at 260px`);
      const none = page.locator('[data-need-id="ny-long"] .boring-decision-choice.is-not');
      for (let i = 0; i < await none.count(); i++) assert.ok(await fullyVisible(page, none.nth(i)), "None of these fully visible at 260px");
    });

    await t.test("1: with three folded decisions the transcript keeps its 180px floor at 1440x900, titles keep two lines (half-rail with two decisions: l1-columns test)", async () => {
      for (const url of ["/?team=vibesquad&focus=1", "/?team=vibesquad&focus=1&agent=station%3Atimeline"]) {
        const page = await open(openPage, baseUrl, { items: mk(3), withChat: true, viewport: { width: 1440, height: 900 }, url });
        await page.locator('[data-need-id="ny-fix-2"]').waitFor();
        await page.locator(".shell-v2-right-stack .timeline .tl-assistant").first().waitFor();
        await page.waitForTimeout(300);
        const m = await page.evaluate(() => ({ rail: document.querySelector(".shell-v2-right-stack").getBoundingClientRect().height,
          tl: document.querySelector(".shell-v2-right-stack .timeline").getBoundingClientRect().height,
          clamp: getComputedStyle(document.querySelector('[data-need-id="ny-fix-0"] .shell-v2-right-fold-text')).webkitLineClamp }));
        assert.ok(m.tl >= 180, `${url}: transcript ${m.tl} of ${m.rail}`);
        assert.equal(m.clamp, "2");
        await page.close();
      }
    });

    await t.test("5: the Needs you count never wraps into stacked digits at 1280x800", async () => {
      const page = await open(openPage, baseUrl, { items: twelve(), viewport: { width: 1280, height: 800 } });
      const badge = page.locator('section[aria-label="Needs you"] .shell-v2-right-count');
      await badge.waitFor();
      assert.equal((await badge.innerText()).trim(), "12");
      const b = await badge.boundingBox();
      assert.ok(b.height < 26 && b.width > b.height * 0.8, `badge ${b.width}x${b.height} is one line`);
      assert.equal(await badge.evaluate(e => getComputedStyle(e).whiteSpace), "nowrap");
    });

    await t.test("2: a decision with options also has a reply box and Send, sent as a custom answer", async () => {
      const page = await open(openPage, baseUrl, { items: [optionsAnswer], viewport: { width: 1440, height: 900 }, ownBox: true });
      const bodies = [];
      await page.route("**/__vibesquad/decisions/answer", async route => { bodies.push(route.request().postDataJSON()); await route.fulfill({ json: { ok: true, results: [{ id: "ny-opts", choice: "reply", status: "delivered" }] } }); });
      const row = page.locator('[data-need-id="ny-opts"]');
      await row.waitFor();
      assert.equal(await row.locator(".boring-decision-choice").count(), 2, "options still shown");
      const box = page.getByRole("textbox", { name: /Which name should the release carry/ });
      await box.waitFor();
      const send = row.getByRole("button", { name: "Send" });
      assert.equal(await send.isDisabled(), true, "empty reply cannot be sent");
      await box.fill("Cinder");
      await send.click();
      await page.waitForTimeout(400);
      assert.equal(bodies.length, 1);
      const sent = bodies[0].answers?.[0] ?? bodies[0];
      assert.equal(sent.id, "ny-opts", JSON.stringify(bodies[0]));
      assert.equal(sent.choice, "reply", JSON.stringify(bodies[0]));
      assert.equal(sent.text, "Cinder", JSON.stringify(bodies[0]));
    });

    await t.test("2 null path: a yes/no decision with options gets no reply box", async () => {
      const page = await open(openPage, baseUrl, { items: [deskItem("ny-yn", "Ship tonight?")], viewport: { width: 1440, height: 900 } });
      await page.locator('[data-need-id="ny-yn"] .boring-decision-choice').first().waitFor();
      assert.equal(await page.getByRole("textbox", { name: /Ship tonight/ }).count(), 0);
    });

    await t.test("C1: a yes/no without a lean has no textarea; an owner-action row has its own control, not an Open Decision Desk link", async () => {
      const yn = { ...deskItem("ny-yn2", "Ship it without a lean?"), lean: "", alts: [] };
      const action = { ...deskItem("ny-act", "Delete the stale scratch directories"), kind: "action", lean: "", alts: [],
        action: { verb: "sweep-apply", args: { project: "vibesquad" } } };
      const page = await open(openPage, baseUrl, { items: [yn, action], viewport: { width: 1440, height: 900 } });
      await page.locator('[data-need-id="ny-act"]').waitFor();
      await reveal(page, "ny-yn2");
      await page.waitForTimeout(300);
      assert.equal(await page.getByRole("textbox", { name: /Ship it without a lean/ }).count(), 0, "no textarea for a yes/no");
      await reveal(page, "ny-act");
      await page.waitForTimeout(300);
      assert.equal(await page.locator('[data-need-id="ny-act"] a[href="?view=decisions"]').count(), 0, "no link out for an action row");
      assert.ok(await page.locator('[data-need-id="ny-act"] button:not(.shell-v2-right-fold)').count() > 0, "action row carries its own controls");
    });

    await t.test("3: Retry during a Bugs hits peek does not overwrite the owner's closed choice", async () => {
      const page = await open(openPage, baseUrl, { items: mk(2), viewport: { width: 1440, height: 900 }, bugs: "error", url: "/?team=vibesquad&focus=1&agent=station%3Atimeline" });
      const hits = page.locator('section[aria-label="Bugs hits"] .shell-v2-right-disclosure');
      await page.locator('section[aria-label="Bugs hits"] p[role="alert"]').waitFor();
      await hits.click(); // owner closes it
      assert.equal(await hits.getAttribute("aria-expanded"), "false");
      await page.locator('[data-need-id="ny-fix-0"] .shell-v2-right-fold').click(); // a decision opens
      await hits.click(); // peek
      assert.equal(await hits.getAttribute("aria-expanded"), "true");
      await page.locator('section[aria-label="Bugs hits"] p[role="alert"] button').click();
      await page.waitForTimeout(300);
      await page.locator('[data-need-id="ny-fix-0"] .shell-v2-right-fold').click(); // decision folds: the owner's choice returns
      await page.locator('section[aria-label="Needs you"] .shell-v2-right-disclosure').click();
      await page.waitForTimeout(200);
      assert.equal(await hits.getAttribute("aria-expanded"), "false", "Bugs hits stays closed as the owner left it");
    });
  });
});
