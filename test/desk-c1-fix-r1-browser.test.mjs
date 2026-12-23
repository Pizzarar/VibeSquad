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
      localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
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
    await t.test("M1: at 1024x800 with the rail collapsed, the header Needs-you chip expands the rail and focuses Needs you", async () => {
      const page = await open(openPage, baseUrl, { state: { items: [item("ny-a", "Ship tonight?")] }, viewport: { width: 1024, height: 800 } });
      const toggle = page.locator(".shell-v2-right-toggle");
      assert.equal(await toggle.getAttribute("aria-expanded"), "false", "rail starts collapsed");
      assert.equal(await page.locator('section[aria-label="Needs you"]').count(), 0, "Needs you not mounted while collapsed");
      await page.getByTestId("shell-v2-needs-chip").click();
      const disclosure = page.locator('section[aria-label="Needs you"] .shell-v2-right-disclosure');
      await disclosure.waitFor();
      await page.waitForFunction(() => document.activeElement?.classList.contains("shell-v2-right-disclosure"));
      assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
      assert.ok(await page.locator('[data-need-id="ny-a"]').isVisible(), "the list is mounted and shows the row");
      assert.equal(await page.getByTestId("shell-v2-decide-sheet").count(), 0, "no fallback sheet opened");
    });

    await t.test("M2: the chip count is this project's rail count; an ask only in another project is still listed, and the \"N more in other lanes/projects → Decision Desk\" line says where the rest is", async () => {
      const state = { items: [item("ny-b", "Which colour?", { squad: "other" })] };
      const page = await open(openPage, baseUrl, { state, viewport: { width: 1440, height: 900 } });
      // Nothing in this project: the rail lists the other project's ask, and the chip number is the rail's number.
      await page.locator('[data-need-id="ny-b"]').waitFor();
      assert.equal(await page.getByTestId("shell-v2-decide-open").count(), 0, "no Decide button");
      assert.equal(await page.getByTestId("shell-v2-decide-others").count(), 0, "no separate other-projects link");
      assert.equal((await page.getByTestId("needs-chip-count").innerText()).trim(), (await page.locator('section[aria-label="Needs you"] .shell-v2-right-count').innerText()).trim());
      // Parity: one ask in this project, one elsewhere: chip count equals the rail count and the chip says '+1 other'.
      const page2 = await open(openPage, baseUrl, { state: { items: [item("ny-c", "Ship tonight?"), item("ny-d", "Which colour?", { squad: "other" })] }, viewport: { width: 1440, height: 900 } });
      await page2.locator('[data-need-id="ny-c"]').waitFor();
      const head = (await page2.getByTestId("needs-chip-count").innerText()).trim();
      const rail = (await page2.locator('section[aria-label="Needs you"] .shell-v2-right-count').innerText()).trim();
      assert.equal(head, "2", "one number everywhere: the Decide total, this project's ask plus the other project's");
      assert.equal(head, rail);
      assert.match(await page2.getByTestId("needs-you-elsewhere").innerText(), /^1 more in other lanes\/projects → Decision Desk$/);
      assert.equal(await page2.locator('[data-need-id="ny-d"]').count(), 0, "the other project's ask is not in this project's list");
      assert.equal(await page2.getByText(/hidden by filter|This project only/).count(), 0);
      await page2.getByTestId("needs-you-elsewhere").getByRole("link").click();
      await page2.locator('[data-need-id="ny-d"], [data-testid="boring-decision-card-ny-d"]').first().waitFor();
    });

    await t.test("M3: an owner action is a rail row (Direction is gone) and is not run until the owner asks", async () => {
      const run = [];
      const page = await open(openPage, baseUrl, { state: { items: [sweepItem] }, viewport: { width: 1440, height: 900 }, url: "/?team=vibesquad&focus=1&agent=station%3Adirection",
        routes: [["**/__vibesquad/owner-actions/run", route => { run.push(1); return route.fulfill({ json: { result: { outcomes: [] } } }); }]] });
      const row = page.locator('[data-need-id="ny-sweep"]');
      await row.getByRole("button", { name: "Review sweep" }).waitFor();
      assert.equal(await page.getByTestId("boring-decision-card-ny-sweep").count(), 0, "no Direction card");
      assert.equal(await page.getByTestId("boring-decision-rail-link-ny-sweep").count(), 0, "no Direction link");
      assert.equal(await page.locator("#station-tab-direction").count(), 0, "no Direction tab");
      assert.equal(await row.getByRole("button", { name: /^(Approve|Confirm deletion)/ }).count(), 0, "the row only offers Review before the owner opens it");
      assert.equal(run.length, 0, "nothing ran");
    });

    await t.test("M5: the rail keeps the sweep's kept/failed paths after the row refreshes away", async () => {
      const state = { items: [sweepItem] };
      const run = [];
      const page = await open(openPage, baseUrl, { state, viewport: { width: 1440, height: 900 }, routes: [
        [/\/__vibesquad\/owner-actions\/preview/, route => route.fulfill({ json: { preview } })],
        ["**/__vibesquad/owner-actions/run", route => { run.push(1); state.items = []; return route.fulfill({ json: { result: { outcomes: [
          { path: "/s/kept-one", action: "kept", reason: "pinned with .vs-keep" }, { path: "/s/failed-one", action: "failed", reason: "EBUSY" }, { path: "/s/gone", action: "removed", reason: null }] } } }); }],
      ] });
      const row = page.locator('[data-need-id="ny-sweep"]');
      await row.waitFor();
      await row.getByRole("button", { name: "Review sweep" }).click();
      await row.getByRole("button", { name: "Approve" }).click();
      await row.getByRole("button", { name: "Confirm deletion" }).click();
      const result = page.getByTestId("sweep-result");
      await result.waitFor();
      await page.waitForFunction(() => !document.querySelector('[data-need-id="ny-sweep"]'));
      assert.equal(run.length, 1);
      const text = await result.innerText();
      for (const part of ["1 deleted", "1 kept", "1 failed", "/s/kept-one", "pinned with .vs-keep", "/s/failed-one", "EBUSY"]) assert.ok(text.includes(part), `${part} in: ${text}`);
      await result.getByRole("button", { name: "Close" }).click();
      assert.equal(await page.getByTestId("sweep-result").count(), 0);
    });

    await t.test("r2 M2: a local-only notice the portfolio counts but the rail filters out shows no '+N other' on the chip", async () => {
      const notice = { id: "ny-notice", squad: "vibesquad", lane: "usage", ask: "72% left, resets 5pm", askerId: "plugin", ts: Date.now(), source: "log" };
      const page = await open(openPage, baseUrl, { state: { items: [notice] }, viewport: { width: 1440, height: 900 } });
      await page.getByTestId("shell-v2-needs-chip").waitFor();
      await page.waitForTimeout(400);
      assert.equal((await page.getByTestId("needs-chip-count").innerText()).trim(), "0");
      assert.equal(await page.locator(".shell-v2-needs-chip-hidden").count(), 0);
      assert.equal(await page.getByTestId("shell-v2-decide-others").count(), 0);
    });

    await t.test("r2 M1: the app host carries data-rail-wide=1091 so the rail uses the 1091px breakpoint", async () => {
      const page = await open(openPage, baseUrl, { state: { items: [] }, viewport: { width: 1440, height: 900 } });
      assert.equal(await page.getByTestId("boring-app").getAttribute("data-rail-wide"), "1091");
    });

    await t.test("r2 M5: closing Needs you while a sweep runs still shows the arriving result", async () => {
      const state = { items: [sweepItem] };
      const page = await open(openPage, baseUrl, { state, viewport: { width: 1440, height: 900 }, routes: [
        [/\/__vibesquad\/owner-actions\/preview/, route => route.fulfill({ json: { preview } })],
        ["**/__vibesquad/owner-actions/run", async route => { await new Promise(r => setTimeout(r, 1200)); state.items = []; await route.fulfill({ json: { result: { outcomes: [
          { path: "/s/kept-one", action: "kept", reason: "pinned with .vs-keep" }, { path: "/s/gone", action: "removed", reason: null }] } } }); }],
      ] });
      const row = page.locator('[data-need-id="ny-sweep"]');
      await row.waitFor();
      await row.getByRole("button", { name: "Review sweep" }).click();
      await row.getByRole("button", { name: "Approve" }).click();
      await row.getByRole("button", { name: "Confirm deletion" }).click();
      const disclosure = page.locator('section[aria-label="Needs you"] .shell-v2-right-disclosure');
      await disclosure.click();
      assert.equal(await disclosure.getAttribute("aria-expanded"), "false", "list closed mid-action");
      await page.getByTestId("sweep-result").waitFor({ state: "visible" });
      assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
    });

    for (const ownBox of [true, false]) await t.test(`L1: at 1280x800 an open decision with long options and 12 queued keeps its ${ownBox ? "reply box" : "Answer in One Chat button"} in view without scrolling the rail`, async () => {
      const long = ["Approve the whole stack and let the release lane merge every slice tonight without waiting for review",
        "Re-slice s0 into smaller reviewable pieces and hold the rest until the owner has looked at each one in turn",
        "Hold everything until the Monday sync and ask the Hub to collect the open questions from every lane first"];
      const open1 = item("ny-reply", "Which name should the release carry across every lane?", { kind: "answer", lean: long[0], alts: long });
      const queued = Array.from({ length: 11 }, (_, i) => item(`ny-q${i}`, `Queued decision ${i}: which way?`));
      const page = await open(openPage, baseUrl, { state: { items: [open1, ...queued] }, viewport: { width: 1280, height: 800 }, ownBox });
      const row = page.locator('[data-need-id="ny-reply"]');
      await row.waitFor();
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:rail-reveal-need", { detail: { id: "ny-reply", n: 77 } })));
      const inView = async selectors => {
        const m = await page.evaluate(names => ({
          stack: document.querySelector(".shell-v2-right-stack").scrollTop, vh: innerHeight,
          list: document.querySelector('section[aria-label="Needs you"] > .shell-v2-right-disclosure-body').getBoundingClientRect(),
          controls: names.map(name => document.querySelector(`[data-need-id="ny-reply"] ${name}`).getBoundingClientRect()),
        }), selectors);
        assert.equal(m.stack, 0, "the rail itself is not scrolled");
        for (const r of m.controls) assert.ok(r.top >= m.list.top - 1 && r.bottom <= m.list.bottom + 1 && r.bottom <= m.vh, `reply control in view: ${JSON.stringify(m)}`);
      };
      if (ownBox) {
        await page.getByRole("textbox", { name: /Which name should the release carry/ }).waitFor();
        await page.waitForTimeout(400);
        await inView(["textarea", ".shell-v2-right-reply button"]);
        return;
      }
      const answer = row.getByTestId("decision-answer-in-one-chat");
      await answer.waitFor();
      await page.waitForTimeout(400);
      await inView([".shell-v2-right-reply-chat button"]);
      await answer.click();
      await row.getByTestId("decision-armed-hint").waitFor();
      assert.equal(await answer.getAttribute("aria-pressed"), "true");
      await inView([".shell-v2-right-reply-chat button", ".shell-v2-right-reply-chat span"]);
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
