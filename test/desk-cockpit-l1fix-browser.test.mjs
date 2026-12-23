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
const mk = n => Array.from({ length: n }, (_, i) => deskItem(`ny-fix-${i}`, `Decision number ${i}: which way do we go?`));
const row = (text, index) => ({ item: { type: "assistant_message", text }, timestamp: new Date(1700000000000 + index * 1000).toISOString(), seqStart: index + 1 });
const chatRows = withDecision => [...(withDecision ? [row(decision, 0)] : []),
  ...Array.from({ length: 40 }, (_, i) => row("Chat update " + i + ": the quick brown fox jumps over the lazy dog.", i + 1))];
const blocked = { workId: "gate-1", project: "vibesquad", lane: "release", state: "blocked", nextAction: "Approve the release gate", promiseRef: "Release only after the owner picks a channel" };

const hitCards = [0, 1].map(i => ({ id: "hit" + i, teamId: "vibesquad", intent: "apply", status: "open", source: "owner-playtest",
  createdAt: new Date(Date.now() - i * 3600e3).toISOString(), text: "owner\n" + ["Save button overlaps the footer", "Chat scroll jumps after sending"][i], telemetry: { buildId: "b-4c2e" + i } }));
const stationUrl = "/?team=vibesquad&focus=1&agent=station%3Atimeline";

async function open(openPage, baseUrl, { items = [], withChat = false, work = [], viewport, url = "/?team=vibesquad&focus=1", scheme = "dark", bugs = "hits" }) {
  const { page } = await openPage({
    contextOptions: { viewport, colorScheme: scheme },
    initScript: `
      localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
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

test("L1 rework (One Decide): no rail Needs-you list, answers live on Decide, Build tiles and Bugs hits keep working", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 280_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    await t.test("item 1: no Needs-you list in right rail; Decide shows all decisions at 1440x900 and 2560x1440", async () => {
      const three = await open(openPage, baseUrl, { items: mk(3), viewport: { width: 1440, height: 900 } });
      assert.equal(await three.getByRole("region", { name: "Needs you" }).count(), 0, "no Needs you list in right rail");
      await three.getByTestId("shell-v2-decide-open").click();
      await three.getByTestId("boring-decision-desk").waitFor();
      for (let i = 0; i < 3; i++) assert.ok(await three.getByTestId(`boring-decision-card-ny-fix-${i}`).isVisible(), `card ${i} visible at 1440x900`);
      await three.setViewportSize({ width: 2560, height: 1440 });
      await three.waitForTimeout(200);
      for (let i = 0; i < 3; i++) assert.ok(await three.getByTestId(`boring-decision-card-ny-fix-${i}`).isVisible(), `card ${i} visible at 2560`);
      const eight = await open(openPage, baseUrl, { items: mk(8), viewport: { width: 1440, height: 900 } });
      assert.equal(await eight.getByTestId("needs-you-more-below").count(), 0, "no +N more pill in right rail");
      await eight.getByTestId("shell-v2-decide-open").click();
      await eight.getByTestId("boring-decision-desk").waitFor();
      assert.equal(await eight.locator('[data-testid^="boring-decision-card-ny-fix-"]').count(), 8, "all 8 decisions rendered on Decide");
    });

    await t.test("item 2: rail chat stays usable with no inline answer buttons; Decide shows answer buttons for both desk and chat asks", async () => {
      for (const withChat of [false, true]) {
        const page = await open(openPage, baseUrl, { items: withChat ? [] : mk(1), withChat, viewport: { width: 1440, height: 900 } });
        assert.equal(await page.getByRole("region", { name: "Needs you" }).count(), 0);
        assert.equal(await page.getByTestId("decision-do").count(), 0, "no decision-do outside Decide");
        const composer = await page.locator(".shell-v2-right-stack .composer-row textarea").boundingBox();
        const tl = await page.locator(".shell-v2-right-stack .timeline").boundingBox();
        assert.ok(composer && composer.y + composer.height <= 900, "composer on screen");
        assert.ok(tl.height >= 120, `transcript ${tl.height}px`);
        await page.getByTestId("shell-v2-decide-open").click();
        await page.getByTestId("boring-decision-desk").waitFor();
        const first = withChat
          ? page.locator('[data-testid^="decide-chat-lean-"]').first()
          : page.locator('[data-testid="boring-decision-card-ny-fix-0"] .boring-decision-choice').first();
        await first.waitFor();
        assert.ok(await first.isVisible(), `${withChat ? "chat" : "desk"} decision: first action visible on Decide`);
      }
    });

    await t.test("item 3: chat minimizes and expands at 840px; no inline decision-reply outside Decide", async () => {
      const page = await open(openPage, baseUrl, { withChat: true, viewport: { width: 840, height: 900 } });
      await page.locator(".shell-v2-right-toggle").click();
      assert.equal(await page.getByTestId("decision-more").count(), 0);
      assert.equal(await page.getByTestId("decision-reply").count(), 0);
      await page.getByRole("button", { name: "Minimize chat" }).click();
      await page.getByRole("button", { name: "Expand chat" }).waitFor();
      await page.getByRole("button", { name: "Expand chat" }).click();
      await page.getByRole("button", { name: "Minimize chat" }).waitFor();
      await page.locator(".shell-v2-right-stack .composer-row textarea").waitFor();
    });

    await t.test("item 4: strip tiles name each decision and blocked promise", async () => {
      const page = await open(openPage, baseUrl, { items: mk(2), work: [blocked], viewport: { width: 1440, height: 900 } });
      const tiles = page.getByTestId("shell-v2-build-timeline").getByTestId("shell-v2-build-node-gated").getByRole("button");
      await tiles.first().waitFor();
      const labels = await tiles.evaluateAll(els => els.map(e => e.getAttribute("aria-label")));
      for (const id of ["ny-fix-1", "ny-fix-0"]) {
        const idx = labels.findIndex(l => l.includes(`Decision number ${id.slice(-1)}`));
        assert.ok(idx >= 0, `a tile names ${id}: ${labels}`);
      }
      const gate = labels.findIndex(l => l.includes("Approve the release gate"));
      assert.ok(gate >= 0, "blocked promise tile is named by its title in the label");
    });

    await t.test("item 6 (B6): no Direction tab; no Needs-you list in rail; Decide button opens One Decide", async () => {
      for (const viewport of [{ width: 1440, height: 900 }, { width: 840, height: 900 }]) {
        const page = await open(openPage, baseUrl, { items: mk(2), withChat: true, viewport: { width: 1440, height: 900 } });
        await page.setViewportSize(viewport);
        assert.equal(await page.locator("#station-tab-direction").count(), 0, "Direction tab is gone from the cockpit strip");
        assert.equal(await page.getByRole("region", { name: "Needs you" }).count(), 0, "no Needs you list in right rail");
        assert.equal(await page.getByTestId("shell-v2-right-stack").getByRole("button", { name: "All projects" }).count(), 0, "no All projects control");
        await page.getByTestId("shell-v2-decide-open").click();
        await page.getByTestId("boring-decision-desk").waitFor();
        assert.ok(await page.getByTestId("boring-decision-card-ny-fix-0").locator(".boring-decision-choice").count() >= 3, "answers live on Decide");
      }
    });

    await t.test("rework 2: rail chat stays usable and Decide answers are visible and uncovered across viewports", async () => {
      for (const [width, height] of [[1440, 900], [1280, 800]]) for (const [pname, url] of [["build", "/?team=vibesquad&focus=1"], ["timeline", stationUrl]]) for (const bugs of ["hits", "error"]) {
        const where = `${pname} ${width}x${height} bugs ${bugs}`;
        const page = await open(openPage, baseUrl, { items: mk(6), withChat: true, viewport: { width, height }, url, bugs });
        assert.equal(await page.getByRole("region", { name: "Needs you" }).count(), 0, `${where}: no Needs you list in rail`);
        const composer = await page.locator(".shell-v2-right-stack .composer-row textarea").boundingBox();
        const tl = await page.locator(".shell-v2-right-stack .timeline").boundingBox();
        assert.ok(composer && composer.y + composer.height <= height, `${where}: composer on screen`);
        assert.ok(tl.height >= 120, `${where}: transcript ${tl.height}px`);
        await page.getByTestId("shell-v2-decide-open").click();
        await page.getByTestId("boring-decision-desk").waitFor();
        const first = page.getByTestId("boring-decision-card-ny-fix-0");
        await first.waitFor();
        const buttons = first.locator(".boring-decision-choice");
        assert.ok(await buttons.count() >= 3, `${where}: three answers on Decide`);
        await first.scrollIntoViewIfNeeded();
        const covered = await first.evaluate(card => [...card.querySelectorAll(".boring-decision-choice")].flatMap((el, i) => {
          const r = el.getBoundingClientRect(), bad = [];
          for (const [x, y] of [[.5, .5]].map(([a, b]) => [r.left + 4 + (r.width - 8) * a, r.top + 4 + (r.height - 8) * b])) {
            const hit = document.elementFromPoint(x, y);
            if (!hit || !(el === hit || el.contains(hit))) bad.push(i + ":" + (hit?.className || hit?.tagName));
          }
          return bad;
        }));
        assert.deepEqual(covered, [], `${where}: nothing over the answers on Decide`);
      }
    });

    await t.test("rework 2: Build flow tiles show their own decision title", async () => {
      const page = await open(openPage, baseUrl, { items: mk(3), viewport: { width: 1440, height: 900 } });
      const tiles = page.getByTestId("shell-v2-build-timeline").getByTestId("shell-v2-build-node-gated").locator("strong");
      await tiles.first().waitFor();
      const got = await tiles.evaluateAll(els => els.map(e => [e.textContent, e.getAttribute("title"), getComputedStyle(e).textOverflow]));
      assert.deepEqual(got.map(g => g[0]).sort(), [0, 1, 2].map(i => `Decision number ${i}: which way do we go?`));
      for (const g of got) assert.deepEqual([g[1], g[2]], [g[0], "ellipsis"]);
    });

    await t.test("rework 3: Bugs hits is open by default on Timeline and toggles cleanly", async () => {
      const page = await open(openPage, baseUrl, { items: mk(2), withChat: true, viewport: { width: 1440, height: 900 }, url: stationUrl });
      const bugs = page.getByRole("region", { name: "Bugs hits" });
      const toggle = bugs.getByRole("button", { name: /Bugs hits/ });
      const hit = bugs.getByText("Save button overlaps the footer");
      const state = async () => [await toggle.getAttribute("aria-expanded"), await hit.isVisible()];
      await hit.waitFor();
      assert.deepEqual(await state(), ["true", true], "default: hits open");
      await toggle.click();
      assert.deepEqual(await state(), ["false", false], "owner closes it");
      await toggle.click();
      assert.deepEqual(await state(), ["true", true], "owner reopens it");
    });
  });
});
