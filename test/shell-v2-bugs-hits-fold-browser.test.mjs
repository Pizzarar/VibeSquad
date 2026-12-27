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
const decisionMd = "```vs:decision\nsummary: " + chatAsk + "\ndo: Approve the whole stack\nalt: Re-slice s0 into smaller reviewable pieces\nalt: Hold\n```";
const deskItem = (id, ask) => ({ id, squad: "vibesquad", lane: "hub", ask, ts: Date.now(), source: "log", structured: true,
  kind: "yesno", decides: "What lands tonight", lean: "Ship it", alts: ["Ship it", "Hold"] });
const mkOld = n => Array.from({ length: n }, (_, i) => deskItem(`ny-fix-${i}`, `Decision number ${i}: which way do we go?`));
const row = (text, index) => ({ item: { type: "assistant_message", text }, timestamp: new Date(1700000000000 + index * 1000).toISOString(), seqStart: index + 1 });
const chatRows = withDecision => [...(withDecision ? [row(decisionMd, 0)] : []),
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


const mk = n => Array.from({ length: n }, (_, i) => deskItem(`ny-fix-${i}`, `Decision number ${i}: which way do we go?`));
const TL = "/?team=vibesquad&focus=1&agent=station%3Atimeline";
const SHOTS = process.env.VS_TEST_POLISH_SHOTS || "";

// idea-4025: the Bugs hits header keeps its pinned count in a narrow rail, and the short-window fold keeps the header (with count) and hides only the body.
test("Bugs hits header keeps its pinned count at <=340px and the header stays in a short window", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 100_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    await t.test("narrow rail (1280x800): pinned count visible, header does not overflow", async () => {
      const page = await open(openPage, baseUrl, { items: mk(2), viewport: { width: 1280, height: 800 }, url: TL });
      const pinned = page.locator('section[aria-label="Bugs hits"] > header .shell-v2-right-pinned');
      await pinned.waitFor();
      const box = await page.locator('section[aria-label="Bugs hits"] > header').evaluate(el => ({ cw: el.clientWidth, w: el.getBoundingClientRect().width }));
      assert.ok(box.w <= 340, `rail header ${box.w}px must be <= 340 for this check`);
      assert.ok(await pinned.isVisible(), "pinned count must stay visible at <=340px");
      assert.match((await pinned.innerText()).trim(), /^· 2/);
      assert.equal(await pinned.locator(".shell-v2-right-pinned-word").isVisible(), false, "only the word 'pinned' gives way");
      const clipped = await pinned.evaluate(el => el.scrollWidth > el.clientWidth + 1);
      assert.equal(clipped, false, "the count is not clipped");
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/bugs-hits-narrow-1280x800.png`, clip: { x: 880, y: 0, width: 400, height: 800 } });
    });
    await t.test("short window with decisions queued (1280x700): header + count stay visible", async () => {
      const page = await open(openPage, baseUrl, { items: mk(2), viewport: { width: 1280, height: 700 }, url: TL });
      const rail = page.getByTestId("shell-v2-right-stack");
      const hitsSection = rail.locator('section[aria-label="Bugs hits"]');
      await hitsSection.waitFor();
      // The rail no longer renders data-decision-open (9edfeeb1d), so the short-window display:none rule never matches: the header must stay.
      assert.equal(await page.locator(".shell-v2-right-panels[data-decision-open]").count(), 0);
      assert.ok(await hitsSection.isVisible(), "Bugs hits header stays visible while a decision is open");
      assert.match(await hitsSection.locator("header").innerText(), /2/);
      assert.ok(await hitsSection.locator("header .shell-v2-right-pinned").isVisible(), "the pinned count stays in the short window");
      const hb = await hitsSection.locator("header").boundingBox();
      assert.ok(hb && hb.y >= 0 && hb.y + hb.height <= 700, `header inside the 700px window (${JSON.stringify(hb)})`);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/bugs-hits-fold-1280x700.png`, clip: { x: 880, y: 0, width: 400, height: 700 } });
    });
  });
});
