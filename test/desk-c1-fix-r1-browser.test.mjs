import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// C1 fix r1 (@desk-redesign): Decide reveals the rail at every layout (M1), header count = rail count (M2), Direction does not run owner
// actions (M3), palette draft routing is cockpit only (M4), the rail keeps owner-action outcomes (M5), reply box in view at 1280x800 (L1).
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex",
  cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }] },
  { id: "other", name: "Other", lanes: [{ id: "hub", name: "Hub", hub: true }] }];
const item = (id, ask, extra = {}) => ({ id, squad: "vibesquad", lane: "hub", ask, ts: Date.now(), source: "log", structured: true,
  kind: "yesno", decides: "What lands tonight", lean: "Ship it", alts: ["Ship it", "Hold"], ...extra });
const sweepItem = item("ny-sweep", "Delete the stale scratch directories", { kind: "action", lean: "", alts: [], action: { verb: "sweep-apply", args: { project: "vibesquad" } } });
const preview = { cardId: "ny-sweep", verb: "sweep-apply", project: "vibesquad", previewHash: "h1", liveRoster: { status: "checked", excluded: 0 },
  targets: [{ path: "/s/kept-one", kind: "scratch", bytes: 10, capped: false, owner: null }, { path: "/s/failed-one", kind: "scratch", bytes: 10, capped: false, owner: null }] };

async function open(openPage, baseUrl, { state, viewport, url = "/?team=vibesquad&focus=1", routes = [], ownBox = false }) {
  const { page } = await openPage({
    contextOptions: { viewport },
    initScript: `
      localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
      ${ownBox ? 'localStorage.setItem("vs.onechat.fold.f1", "0");' : ""} // the row's own reply box instead of "Answer in One Chat"
      window.EventSource = class { constructor() { window.emitRunner = e => this.onmessage({ data: JSON.stringify(e) });
        setTimeout(() => { this.onopen(); window.emitRunner({ kind: "roster", agents: [${JSON.stringify(agent)}] }); }, 0); } close() {} };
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

test("C1 fix r1", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 280_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    await t.test("M1: at 1024x800 with the rail collapsed, the header Decide button opens One Decide directly with the ask visible", async () => {
      const page = await open(openPage, baseUrl, { state: { items: [item("ny-a", "Ship tonight?")] }, viewport: { width: 1024, height: 800 } });
      const toggle = page.locator(".shell-v2-right-toggle");
      assert.equal(await toggle.getAttribute("aria-expanded"), "false", "rail starts collapsed");
      assert.equal(await page.locator('section[aria-label="Needs you"]').count(), 0, "Needs you not in rail");
      assert.equal(await page.getByTestId("shell-v2-needs-chip").count(), 0, "One Decide replaces needs chip");
      await page.getByTestId("shell-v2-decide-open").click();
      await page.getByTestId("boring-decision-desk").waitFor();
      assert.ok(await page.getByTestId("boring-decision-card-ny-a").isVisible(), "One Decide shows the ask");
      assert.equal(await page.getByTestId("shell-v2-decide-sheet").count(), 0, "no fallback sheet opened");
    });

    await t.test("M2: header Decide count matches One Decide across projects and shows every awake ask", async () => {
      const state = { items: [item("ny-b", "Which colour?", { squad: "other" })] };
      const page = await open(openPage, baseUrl, { state, viewport: { width: 1440, height: 900 } });
      assert.equal(await page.locator('section[aria-label="Needs you"]').count(), 0, "no Needs you in rail");
      assert.equal(await page.getByTestId("shell-v2-decide-others").count(), 0, "no separate other-projects link");
      await page.getByTestId("shell-v2-decide-open").waitFor();
      await page.waitForFunction(() => /1/.test(document.querySelector('[data-testid="shell-v2-decide-open"]')?.textContent ?? ""));
      // Parity: one ask in this project, one elsewhere: Decide total is 2 and One Decide shows both.
      const page2 = await open(openPage, baseUrl, { state: { items: [item("ny-c", "Ship tonight?"), item("ny-d", "Which colour?", { squad: "other" })] }, viewport: { width: 1440, height: 900 } });
      await page2.waitForFunction(() => /2/.test(document.querySelector('[data-testid="shell-v2-decide-open"]')?.textContent ?? ""));
      assert.equal(await page2.getByTestId("needs-you-elsewhere").count(), 0, "no rail elsewhere link under One Decide");
      await page2.getByTestId("shell-v2-decide-open").click();
      await page2.getByTestId("boring-decision-desk").waitFor();
      await page2.getByTestId("boring-decision-card-ny-c").waitFor();
      await page2.getByTestId("boring-decision-card-ny-d").waitFor();
      assert.match(await page2.getByTestId("one-decide-count").innerText(), /^2 asks need you$/);
    });

    await t.test("M3: an owner action lives on One Decide (Direction is gone) and is not run until the owner asks", async () => {
      const run = [];
      const page = await open(openPage, baseUrl, { state: { items: [sweepItem] }, viewport: { width: 1440, height: 900 }, url: "/?team=vibesquad&focus=1&agent=station%3Adirection",
        routes: [["**/__vibesquad/owner-actions/run", route => { run.push(1); return route.fulfill({ json: { result: { outcomes: [] } } }); }]] });
      assert.equal(await page.locator("#station-tab-direction").count(), 0, "no Direction tab");
      assert.equal(await page.locator('section[aria-label="Needs you"]').count(), 0, "no rail Needs you");
      await page.getByTestId("shell-v2-decide-open").click();
      const card = page.getByTestId("boring-decision-card-ny-sweep");
      await card.getByRole("button", { name: "Review sweep" }).waitFor();
      assert.equal(await card.getByRole("button", { name: /^(Approve|Confirm deletion)/ }).count(), 0, "the card only offers Review before the owner opens it");
      assert.equal(run.length, 0, "nothing ran");
    });

    await t.test("M5: One Decide keeps the sweep's kept/failed paths after the row refreshes away", async () => {
      const state = { items: [sweepItem] };
      const run = [];
      const page = await open(openPage, baseUrl, { state, viewport: { width: 1440, height: 900 }, routes: [
        [/\/__vibesquad\/owner-actions\/preview/, route => route.fulfill({ json: { preview } })],
        ["**/__vibesquad/owner-actions/run", route => { run.push(1); state.items = []; return route.fulfill({ json: { result: { outcomes: [
          { path: "/s/kept-one", action: "kept", reason: "pinned with .vs-keep" }, { path: "/s/failed-one", action: "failed", reason: "EBUSY" }, { path: "/s/gone", action: "removed", reason: null }] } } }); }],
      ] });
      await page.getByTestId("shell-v2-decide-open").click();
      const card = page.getByTestId("boring-decision-card-ny-sweep");
      await card.waitFor();
      await card.getByRole("button", { name: "Review sweep" }).click();
      await card.getByRole("button", { name: "Approve" }).click();
      await card.getByRole("button", { name: "Confirm deletion" }).click();
      const result = page.getByTestId("sweep-result");
      await result.waitFor();
      await page.waitForFunction(() => !document.querySelector('[data-testid="boring-decision-card-ny-sweep"]'));
      assert.equal(run.length, 1);
      const text = await result.innerText();
      for (const part of ["1 deleted", "1 kept", "1 failed", "/s/kept-one", "pinned with .vs-keep", "/s/failed-one", "EBUSY"]) assert.ok(text.includes(part), `${part} in: ${text}`);
      await result.getByRole("button", { name: "Close" }).click();
      assert.equal(await page.getByTestId("sweep-result").count(), 0);
    });

    await t.test("r2 M2: Decide button equals the ask cards shown (no needs-chip or separate '+N other' link)", async () => {
      const notice = { id: "ny-notice", squad: "vibesquad", lane: "usage", ask: "72% left, resets 5pm", askerId: "plugin", ts: Date.now(), source: "log" };
      const page = await open(openPage, baseUrl, { state: { items: [notice] }, viewport: { width: 1440, height: 900 } });
      await page.getByTestId("shell-v2-decide-open").waitFor();
      await page.waitForFunction(() => /1$/.test((document.querySelector('[data-testid="shell-v2-decide-open"]')?.textContent ?? "").trim()));
      assert.equal(await page.getByTestId("shell-v2-needs-chip").count(), 0);
      assert.equal(await page.getByTestId("shell-v2-decide-others").count(), 0);
      await page.getByTestId("shell-v2-decide-open").click();
      await page.getByTestId("boring-decision-card-ny-notice").waitFor();
      assert.equal(await page.locator('[data-testid^="boring-decision-card-"]').count(), 1, "badge matches ask cards shown on Decide");
    });

    await t.test("r2 M1: the app host carries data-rail-wide=1091 so the rail uses the 1091px breakpoint", async () => {
      const page = await open(openPage, baseUrl, { state: { items: [] }, viewport: { width: 1440, height: 900 } });
      assert.equal(await page.getByTestId("boring-app").getAttribute("data-rail-wide"), "1091");
    });

    await t.test("r2 M5: One Decide shows the arriving sweep result after the action completes", async () => {
      const state = { items: [sweepItem] };
      const page = await open(openPage, baseUrl, { state, viewport: { width: 1440, height: 900 }, routes: [
        [/\/__vibesquad\/owner-actions\/preview/, route => route.fulfill({ json: { preview } })],
        ["**/__vibesquad/owner-actions/run", async route => { await new Promise(r => setTimeout(r, 1200)); state.items = []; await route.fulfill({ json: { result: { outcomes: [
          { path: "/s/kept-one", action: "kept", reason: "pinned with .vs-keep" }, { path: "/s/gone", action: "removed", reason: null }] } } }); }],
      ] });
      await page.getByTestId("shell-v2-decide-open").click();
      const card = page.getByTestId("boring-decision-card-ny-sweep");
      await card.waitFor();
      await card.getByRole("button", { name: "Review sweep" }).click();
      await card.getByRole("button", { name: "Approve" }).click();
      await card.getByRole("button", { name: "Confirm deletion" }).click();
      await page.getByTestId("sweep-result").waitFor({ state: "visible" });
    });

    await t.test("L1 (One Decide): rail holds no decision reply boxes; options and reply live on Decide at 1280x800", async () => {
      const long = ["Approve the whole stack and let the release lane merge every slice tonight without waiting for review",
        "Re-slice s0 into smaller reviewable pieces and hold the rest until the owner has looked at each one in turn",
        "Hold everything until the Monday sync and ask the Hub to collect the open questions from every lane first"];
      const open1 = item("ny-reply", "Which name should the release carry across every lane?", { kind: "answer", lean: long[0], alts: long });
      const queued = Array.from({ length: 11 }, (_, i) => item(`ny-q${i}`, `Queued decision ${i}: which way?`));
      const page = await open(openPage, baseUrl, { state: { items: [open1, ...queued] }, viewport: { width: 1280, height: 800 }, ownBox: true });
      assert.equal(await page.locator('section[aria-label="Needs you"]').count(), 0, "no Needs you in rail");
      await page.getByTestId("shell-v2-decide-open").click();
      const card = page.getByTestId("boring-decision-card-ny-reply");
      await card.waitFor();
      assert.equal(await card.locator(".boring-decision-choice").count(), 3, "all 3 options visible without a click");
      assert.ok(await page.getByTestId("boring-decision-input-ny-reply").isVisible(), "reply box visible on Decide");
    });

    await t.test("M4: in the cockpit an ask to the chat's agent becomes a draft; the same palette outside the cockpit grid sends", async () => {
      for (const cockpit of [true, false]) {
        const sends = [];
        const page = await open(openPage, baseUrl, { state: { items: [] }, viewport: { width: 1440, height: 900 }, routes: [
          [/\/runner\/agents\/rn-overlord\/input/, route => { sends.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); }],
        ] });
        await page.locator("#shell-v2-overlord-chat [data-target-id]").waitFor({ state: "attached" });
        if (!cockpit) await page.evaluate(() => { document.querySelector(".shell-v2-cockpit-grid")?.classList.remove("shell-v2-cockpit-grid"); document.querySelector(".shell-v2-right-stack")?.classList.remove("shell-v2-right-stack"); });
        await page.keyboard.press("Control+k");
        const palette = page.getByRole("dialog", { name: "Command palette" });
        const input = palette.getByTestId("command-palette-input");
        await input.fill("Overlord");
        await palette.getByRole("button", { name: /^agent Overlord/ }).waitFor();
        await input.press("Tab");
        await input.fill("status please");
        await input.press("Enter");
        await page.waitForTimeout(600);
        if (cockpit) {
          assert.equal(sends.length, 0, "cockpit: nothing sent");
          // F13: the ask lands in One Chat's draft and the palette closes.
          await palette.waitFor({ state: "hidden" });
          assert.equal(await page.locator("#shell-v2-overlord-chat .composer-row textarea").inputValue(), "[agent: Overlord] status please");
        } else {
          assert.equal(sends.length, 1, "outside the cockpit: Enter sends as before");
        }
        await page.close();
      }
    });
  });
});
