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
      localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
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

test("L1 r6 (One Decide): answers visible with 12 decisions, reply beside options, badge single-line, transcript floor", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 280_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    await t.test("4: all answers of a long decision are visible on Decide with 12 decisions queued (1280x800, dark and light)", async () => {
      for (const scheme of ["dark", "light"]) {
        const page = await open(openPage, baseUrl, { items: twelve(), viewport: { width: 1280, height: 800 }, scheme });
        assert.equal(await page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" }).count(), 0);
        await page.getByTestId("shell-v2-decide-open").click();
        const desk = page.getByTestId("boring-decision-desk");
        await desk.waitFor();
        assert.match(await page.getByTestId("one-decide-count").innerText(), /^12 asks need you$/);
        assert.equal(await desk.locator("[data-ask-id]").count(), 12, `${scheme}: Decide card count matches 12`);
        const card = desk.locator('[data-ask-id="ny-long"]');
        await card.scrollIntoViewIfNeeded();
        const buttons = card.locator(".boring-decision-choice");
        await buttons.first().waitFor();
        assert.ok(await buttons.count() >= 4, `${scheme}: all options shown on Decide`);
        const vp = page.viewportSize();
        for (let i = 0; i < await buttons.count(); i++) {
          const b = await buttons.nth(i).boundingBox();
          assert.ok(b && b.y >= 0 && b.y + b.height <= vp.height && b.x >= 0 && b.x + b.width <= vp.width, `${scheme}: answer ${i} fully visible (${JSON.stringify(b)})`);
        }
        const none = card.locator(".boring-decision-choice.is-not");
        for (let i = 0; i < await none.count(); i++) {
          const b = await none.nth(i).boundingBox();
          assert.ok(b && b.y >= 0 && b.y + b.height <= vp.height, `${scheme}: None of these fully visible`);
        }
        await page.close();
      }
    });

    await t.test("4b: right rail dragged to 260px at 1280x800 has no overflow and header Decide count stays visible", async () => {
      const page = await open(openPage, baseUrl, { items: twelve(), viewport: { width: 1280, height: 800 } });
      await page.addStyleTag({ content: ".shell-v2-cockpit-grid { --cockpit-chat-width: 260px !important; }" });
      await page.waitForTimeout(200);
      assert.ok(Math.abs((await railBox(page)).width - 260) <= 2, "rail is 260px wide");
      const badge = page.getByTestId("shell-v2-decide-open").locator(".shell-v2-decide-count");
      await badge.waitFor();
      assert.equal((await badge.innerText()).trim(), "12");
      const b = await badge.boundingBox();
      assert.ok(b.height < 26 && b.width > b.height * 0.8, `badge ${b.width}x${b.height} is one line`);
      assert.equal(await badge.evaluate(e => getComputedStyle(e).whiteSpace), "nowrap");
      const railOverflow = await page.getByTestId("shell-v2-right-stack").evaluate(el => el.scrollWidth > el.clientWidth + 1);
      assert.equal(railOverflow, false, "right rail does not overflow horizontally at 260px");
    });

    await t.test("1: transcript keeps its 180px floor at 1440x900 with 3 decisions and 1 chat ask on Decide", async () => {
      for (const url of ["/?team=vibesquad&focus=1", "/?team=vibesquad&focus=1&agent=station%3Atimeline"]) {
        const page = await open(openPage, baseUrl, { items: mk(3), withChat: true, viewport: { width: 1440, height: 900 }, url });
        // 3 logged decisions + 1 unanswered chat decision in the timeline = 4 on Decide.
        await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-decide-open"]')?.textContent?.includes("4"));
        await page.locator(".shell-v2-right-stack .timeline .tl-assistant").first().waitFor();
        await page.waitForTimeout(200);
        const m = await page.evaluate(() => ({ rail: document.querySelector(".shell-v2-right-stack").getBoundingClientRect().height,
          tl: document.querySelector(".shell-v2-right-stack .timeline").getBoundingClientRect().height }));
        assert.ok(m.tl >= 180, `${url}: transcript ${m.tl} of ${m.rail}`);
        await page.close();
      }
    });

    await t.test("5: the header Decide count never wraps into stacked digits at 1280x800", async () => {
      const page = await open(openPage, baseUrl, { items: twelve(), viewport: { width: 1280, height: 800 } });
      const badge = page.getByTestId("shell-v2-decide-open").locator(".shell-v2-decide-count");
      await badge.waitFor();
      assert.equal((await badge.innerText()).trim(), "12");
      const b = await badge.boundingBox();
      assert.ok(b.height < 26 && b.width > b.height * 0.8, `badge ${b.width}x${b.height} is one line`);
      assert.equal(await badge.evaluate(e => getComputedStyle(e).whiteSpace), "nowrap");
      const railOverflow = await page.getByTestId("shell-v2-right-stack").evaluate(el => el.scrollWidth > el.clientWidth + 1);
      assert.equal(railOverflow, false, "right rail does not overflow horizontally at 260px");
      assert.equal(await badge.evaluate(e => getComputedStyle(e).whiteSpace), "nowrap");
    });

    await t.test("2: a decision with options also has a reply box on Decide, sent as a custom answer", async () => {
      const page = await open(openPage, baseUrl, { items: [optionsAnswer], viewport: { width: 1440, height: 900 } });
      const bodies = [];
      await page.route("**/__vibesquad/decisions/answer", async route => { bodies.push(route.request().postDataJSON()); await route.fulfill({ json: { ok: true, results: [{ id: "ny-opts", choice: "reply", status: "delivered" }] } }); });
      await page.getByTestId("shell-v2-decide-open").click();
      const desk = page.getByTestId("boring-decision-desk");
      await desk.waitFor();
      const card = desk.locator('[data-ask-id="ny-opts"]');
      await card.waitFor();
      assert.ok(await card.locator(".boring-decision-choice").count() >= 2, "options still shown");
      const box = desk.getByTestId("boring-decision-input-ny-opts");
      await box.fill("Cinder");
      await desk.getByTestId("boring-decision-send-btn").click();
      await desk.getByTestId("boring-decision-send-now-btn").click();
      await page.waitForTimeout(400);
      assert.equal(bodies.length, 1);
      const sent = bodies[0].answers?.[0] ?? bodies[0];
      assert.equal(sent.id, "ny-opts", JSON.stringify(bodies[0]));
      assert.equal(sent.choice, "reply", JSON.stringify(bodies[0]));
      assert.equal(sent.text, "Cinder", JSON.stringify(bodies[0]));
    });

    await t.test("C1: a yes/no without a lean has no textarea; an owner-action row on Decide carries its own controls, not a link out", async () => {
      const yn = { ...deskItem("ny-yn2", "Ship it without a lean?"), lean: "", alts: [] };
      const action = { ...deskItem("ny-act", "Delete the stale scratch directories"), kind: "action", lean: "", alts: [],
        action: { verb: "sweep-apply", args: { project: "vibesquad" } } };
      const page = await open(openPage, baseUrl, { items: [yn, action], viewport: { width: 1440, height: 900 } });
      await page.getByTestId("shell-v2-decide-open").click();
      const desk = page.getByTestId("boring-decision-desk");
      await desk.waitFor();
      assert.equal(await desk.locator('[data-ask-id="ny-yn2"] textarea').count(), 0, "no textarea for a yes/no without a lean");
      const actCard = desk.locator('[data-ask-id="ny-act"]');
      await actCard.waitFor();
      assert.equal(await actCard.locator('a[href="?view=decisions"]').count(), 0, "no link out for an action row");
      assert.ok(await actCard.locator("button").count() > 0, "action row carries its own controls");
    });

    await t.test("3: Bugs hits Retry in the rail keeps working without overwriting the owner's open choice", async () => {
      const page = await open(openPage, baseUrl, { items: mk(2), viewport: { width: 1440, height: 900 }, bugs: "error", url: "/?team=vibesquad&focus=1&agent=station%3Atimeline" });
      const hits = page.locator('section[aria-label="Bugs hits"] .shell-v2-right-disclosure');
      await page.locator('section[aria-label="Bugs hits"] p[role="alert"]').waitFor();
      await hits.click();
      assert.equal(await hits.getAttribute("aria-expanded"), "false");
      await hits.click();
      assert.equal(await hits.getAttribute("aria-expanded"), "true");
      await page.locator('section[aria-label="Bugs hits"] p[role="alert"] button').click();
      await page.waitForTimeout(300);
      assert.equal(await hits.getAttribute("aria-expanded"), "true", "Bugs hits stays open after Retry");
    });
  });
});
