import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// C1 fix r3 (@desk-redesign): palette never posts in the cockpit (any recipient), embedded Direction is not a second Needs you surface,
// full option text readable on keyboard focus, the needs-you-elsewhere Decision Desk link never truncates. Helpers copied from desk-c1-fix-r1-browser.
// (r1 header): Decide reveals the rail at every layout (M1), header count = rail count (M2), Direction does not run owner
// actions (M3), palette draft routing is cockpit only (M4), the rail keeps owner-action outcomes (M5), reply box in view at 1280x800 (L1).
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const beta = { id: "rn-beta", title: "Beta Overlord", status: "idle", provider: "codex",
  cwd: "/workspace/other", labels: { team: "other", lane: "hub", role: "lead" } };
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex",
  cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }] },
  { id: "other", name: "Other", lanes: [{ id: "hub", name: "Hub", hub: true }] }];
const item = (id, ask, extra = {}) => ({ id, squad: "vibesquad", lane: "hub", ask, ts: Date.now(), source: "log", structured: true,
  kind: "yesno", decides: "What lands tonight", lean: "Ship it", alts: ["Ship it", "Hold"], ...extra });
const sweepItem = item("ny-sweep", "Delete the stale scratch directories", { kind: "action", lean: "", alts: [], action: { verb: "sweep-apply", args: { project: "vibesquad" } } });
const preview = { cardId: "ny-sweep", verb: "sweep-apply", project: "vibesquad", previewHash: "h1", liveRoster: { status: "checked", excluded: 0 },
  targets: [{ path: "/s/kept-one", kind: "scratch", bytes: 10, capped: false, owner: null }, { path: "/s/failed-one", kind: "scratch", bytes: 10, capped: false, owner: null }] };

async function open(openPage, baseUrl, { state, viewport, url = "/?team=vibesquad&focus=1", routes = [] }) {
  const { page } = await openPage({
    contextOptions: { viewport },
    initScript: `
      localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
      window.EventSource = class { constructor() { window.emitRunner = e => this.onmessage({ data: JSON.stringify(e) });
        setTimeout(() => { this.onopen(); window.emitRunner({ kind: "roster", agents: [${JSON.stringify(agent)}, ${JSON.stringify(beta)}] }); }, 0); } close() {} };
    `,
    routeHandlers: [
      ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
      [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
      ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
      ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad", "other"] } })],
      ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
      [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
      ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: state.items } })],
      ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
      ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries: [], hasOlder: false } })],
      ...routes,
    ],
    url: baseUrl + url,
  });
  await page.getByTestId("shell-v2-right-stack").waitFor();
  return page;
}

test("C1 fix r3", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 280_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    await t.test("P1: an ask to another project's Overlord stages a draft for it; Enter never posts in the cockpit", async () => {
      const sends = [];
      const page = await open(openPage, baseUrl, { state: { items: [] }, viewport: { width: 1440, height: 900 }, routes: [
        [/\/runner\/agents\/[^/]+\/input/, route => { sends.push(route.request().url()); return route.fulfill({ json: { ok: true } }); }],
      ] });
      await page.locator("#shell-v2-overlord-chat [data-target-id]").waitFor({ state: "attached" });
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("dialog", { name: "Command palette" });
      const input = palette.getByTestId("command-palette-input");
      await input.fill("Beta");
      await palette.getByRole("button", { name: /^agent Beta Overlord/ }).waitFor();
      await input.press("Tab");
      await input.fill("status please");
      await input.press("Enter");
      // F13: the ask is drafted in that project's One Chat (the palette closes and the project opens); Send stays explicit.
      await palette.waitFor({ state: "hidden" });
      await page.waitForFunction(() => new URL(location.href).searchParams.get("team") === "other");
      await page.waitForFunction(() => /status please/.test(document.querySelector("#shell-v2-overlord-chat .composer-row textarea")?.value ?? ""));
      await page.waitForTimeout(500);
      assert.deepEqual(sends, [], "nothing posted");
    });

    await t.test("D1: embedded Direction shows no all-clear text and no batch composer; the rail is the one Needs you surface", async () => {
      const page = await open(openPage, baseUrl, { state: { items: [item("ny-a", "Ship tonight?")] }, viewport: { width: 1440, height: 900 }, url: "/?team=vibesquad&focus=1&agent=station%3Adirection" });
      await page.locator('section[aria-label="Needs you"] [data-need-id="ny-a"]').waitFor();
      await page.waitForTimeout(500);
      assert.equal(await page.getByText("All clear. Nobody needs you.").count(), 0, "no all-clear text while the rail has rows");
      assert.equal(await page.getByTestId("boring-decision-bar").count(), 0, "no batch bar");
      assert.equal(await page.getByTestId("boring-decision-send-btn").count(), 0, "no batch Send");
    });

    await t.test("O1/A1: at 1280x800 a focused long option shows in full, and the Decision Desk link is not truncated", async () => {
      const long = ["Approve the whole stack and let the release lane merge every slice tonight without waiting for review",
        "Re-slice s0 into smaller reviewable pieces and hold the rest until the owner has looked at each one in turn",
        "Hold everything until the Monday sync and ask the Hub to collect the open questions from every lane first"];
      const open1 = item("ny-reply", "Which name should the release carry across every lane?", { kind: "answer", lean: long[0], alts: long.map(o => `${o}. ${o}.`) });
      const page = await open(openPage, baseUrl, { state: { items: [open1, item("ny-elsewhere", "An ask in another project", { squad: "other" })] }, viewport: { width: 1280, height: 800 } });
      await page.locator('[data-need-id="ny-reply"]').waitFor();
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:rail-reveal-need", { detail: { id: "ny-reply", n: 1 } })));
      const choices = page.locator('[data-need-id="ny-reply"] .boring-decision-choice');
      await choices.first().waitFor();
      const choice = choices.nth(1);
      const folded = await choice.evaluate(el => el.getBoundingClientRect().height);
      await choice.focus();
      const full = await choice.evaluate(el => ({ h: el.getBoundingClientRect().height, clamp: getComputedStyle(el).webkitLineClamp, text: el.textContent }));
      assert.ok(full.h > folded + 4, `focused option grows past its three-line clamp (${folded} -> ${full.h})`);
      assert.equal(full.clamp, "none", "no line clamp on focus");
      const link = page.getByTestId("needs-you-elsewhere").getByRole("link");
      await link.waitFor();
      assert.ok(await link.evaluate(el => el.scrollWidth <= el.clientWidth), "the Decision Desk link is not truncated");
    });
  });
});
