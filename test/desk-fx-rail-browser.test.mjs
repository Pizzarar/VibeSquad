import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// fx-rail (@desk-redesign): All projects is an in-rail scope switch (C3), More is readable at 0 and 5 asks (M1/M2),
// a proposals reply with HTTP 200 is never called a failure (m5), the palette drafts with the rail collapsed (Desk76 M1).
// FX_SHOTS=<dir> also saves the review shots.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const SHOTS = process.env.FX_SHOTS;
const ask = (id, squad = "vibesquad") => ({ id, squad, lane: "desk", ask: `Ask ${id}`, kind: "yesno", decides: "Sets things.", lean: "Yes", alts: ["Yes", "No"], ts: Date.now() });
const COCKPIT = "/?demo=1&riff=1&calm=1&team=vibesquad";

async function visit(t, { items, width = 1440, height = 900, path = COCKPIT, proposals, routes = [] }, body) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
        ...(proposals ? [["**/__vibesquad/proposals/find?*", proposals]] : []),
        ...routes,
      ],
      url: baseUrl + path,
      contextOptions: { viewport: { width, height } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    await page.getByTestId("shell-v2-needs-chip").first().waitFor();
    await body(page);
  });
}
const shot = (page, name) => SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined;
const inViewport = (page, locator) => locator.evaluate(el => {
  const r = el.getBoundingClientRect();
  const top = document.elementFromPoint(r.left + Math.min(8, r.width / 2), r.top + Math.min(4, r.height / 2));
  return { visible: r.height > 4 && r.top >= 0 && r.bottom <= innerHeight + 1, covered: !(top === el || el.contains(top) || top?.contains(el)), r: { top: r.top, bottom: r.bottom, h: r.height } };
});

test("Other projects' asks are one line that points to the Decision Desk; the rail count is the Decide total", { skip, timeout: 120_000 }, async t => {
  await visit(t, { items: [ask("a1"), ask("o1", "studio"), ask("o2", "studio")] }, async page => {
    const rail = page.getByTestId("shell-v2-right-stack");
    const needs = rail.getByRole("region", { name: "Needs you" });
    await needs.locator('[data-need-id="a1"]').waitFor();
    assert.equal(await needs.locator('[data-need-id="o1"]').count(), 0, "this project only is listed; no scope switch");
    assert.equal(await needs.getByRole("button", { name: "All projects" }).count(), 0, "no All projects control");
    assert.equal(await needs.getByText(/This project only|hidden by filter/).count(), 0);
    assert.equal((await needs.locator(".shell-v2-right-count").innerText()).trim(), "3", "the Decide total");
    const elsewhere = needs.getByTestId("needs-you-elsewhere");
    assert.match(await elsewhere.innerText(), /^2 more in other lanes\/projects → Decision Desk$/);
    assert.equal(await page.getByTestId("shell-v2-decide-open").count(), 0, "no Decide button");
    assert.equal(await page.locator("#station-tab-direction").count(), 0, "no Direction tab");
    await shot(page, "all-projects-1440x900-dark");
    await elsewhere.getByRole("link").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    assert.equal(await page.getByTestId("shell-v2-right-stack").count(), 1, "the rail stays beside the Decision Desk");
  });
});

test("0 asks: the chip opens the rail and Done recently is on screen", { skip, timeout: 120_000 }, async t => {
  await visit(t, { items: [] }, async page => {
    await page.getByTestId("shell-v2-needs-chip").first().click();
    const done = page.getByTestId("shell-v2-right-stack").getByText("Done recently").first();
    await done.waitFor();
    await page.waitForTimeout(400);
    await shot(page, "zero-asks-after-chip-1440x900-dark");
    const seen = await inViewport(page, done);
    assert.ok(seen.visible && !seen.covered, `Done recently is in view and uncovered ${JSON.stringify(seen)}`);
    const label = page.getByTestId("shell-v2-right-stack").getByText(/^Decisions/).first();
    if (await label.count()) assert.ok(await label.evaluate(el => el.getBoundingClientRect().height < 40), "Decisions label does not break mid-word");
  });
});

test("5 asks with More open: filter pills fully visible, cards still listed", { skip, timeout: 120_000 }, async t => {
  await visit(t, { items: [1, 2, 3, 4, 5].map(n => ask(`a${n}`)) }, async page => {
    const rail = page.getByTestId("shell-v2-right-stack");
    await rail.getByTestId("needs-you-more-toggle").click();
    const more = rail.getByTestId("needs-you-more");
    await more.waitFor();
    await page.waitForTimeout(400);
    const pills = more.locator('[data-testid^="boring-decision-pill-"]');
    assert.ok(await pills.count() >= 1, "filter pills render");
    for (const pill of await pills.all()) {
      const seen = await inViewport(page, pill);
      assert.ok(seen.visible && !seen.covered, `pill fully visible ${JSON.stringify(seen)}`);
    }
    const first = await more.evaluate(el => ({ top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, vh: innerHeight }));
    assert.ok(first.bottom <= first.vh, `More ends inside the viewport ${JSON.stringify(first)}`);
    await shot(page, "five-asks-more-open-1440x900-dark");
  });
});

test("proposals error copy never says HTTP 200", { skip, timeout: 120_000 }, async t => {
  // A 200 whose body is not the expected shape: the cause is the body, never the status.
  await visit(t, { items: [], proposals: route => route.fulfill({ status: 200, json: { ok: true } }) }, async page => {
    await page.getByTestId("shell-v2-needs-chip").first().click();
    const rail = page.getByTestId("shell-v2-right-stack");
    await rail.getByTestId("needs-you-more").waitFor();
    await page.waitForTimeout(800);
    const text = await rail.innerText();
    assert.equal(/HTTP 200/.test(text), false, "no HTTP 200 failure copy");
    if (/Could not read proposals/.test(text)) assert.match(text, /no proposal list/);
  });
});

async function paletteNeverSends(t, { hideStack, noChat = false }) {
  const sends = [];
  // noChat: both agents are plain workers, so no project or hub Overlord and no live lead exists anywhere: resolveRightChatTarget finds no agent.
  const role = noChat ? "worker" : "lead";
  const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex", cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role } };
  const beta = { id: "rn-beta", title: "Beta Overlord", status: "idle", provider: "codex", cwd: "/workspace/other", labels: { team: "other", lane: "hub", role } };
  const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }] }, { id: "other", name: "Other", lanes: [{ id: "hub", name: "Hub", hub: true }] }];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1024, height: 800 } },
      initScript: `
        localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class { constructor() { setTimeout(() => { this.onopen(); this.onmessage({ data: JSON.stringify({ kind: "roster", agents: [${JSON.stringify(agent)}, ${JSON.stringify(beta)}] }) }); }, 0); } close() {} };`,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad", "other"] } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/runner\/agents\/[^/]+\/input/, route => { sends.push(route.request().url()); return route.fulfill({ json: { ok: true } }); }],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1",
    });
    await page.getByTestId("shell-v2-right-stack").waitFor();
    // Simulate "no rail chat mounted" (a lane chat in the centre, rail collapsed): the id the old gate looked for is gone.
    await page.locator("#shell-v2-overlord-chat").evaluate(el => { el.id = "gone"; }).catch(() => {});
    assert.equal(await page.locator(".shell-v2-cockpit-grid #shell-v2-overlord-chat").count(), 0);
    assert.equal(await page.locator(".shell-v2-cockpit-grid").count(), 1, "still the cockpit");
    await page.keyboard.press("Control+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const input = palette.getByTestId("command-palette-input");
    await input.fill("Beta");
    await palette.getByRole("button", { name: /^agent Beta Overlord/ }).waitFor();
    await input.press("Tab");
    await input.fill("status please");
    // Fold-on guard: the cockpit grid stays but no One Chat is on screen (the stack is gone), so the palette cannot hand off to a visible chat.
    if (hideStack) await page.evaluate(() => document.querySelectorAll(".shell-v2-right-stack").forEach(el => el.classList.replace("shell-v2-right-stack", "gone-stack")));
    await input.press("Enter");
    // F13: One Chat is on screen (or the guard stages a draft), so the palette hands the ask to its draft and closes; Send stays explicit.
    if (hideStack || noChat) await palette.getByText(/Nothing was sent/).waitFor();
    else await palette.waitFor({ state: "hidden" });
    await page.waitForTimeout(900);
    assert.deepEqual(sends, [], "nothing posted");
    if (noChat) {
      // No chat to show a draft: the ask stays in the box, nothing is staged, and the note says nothing was sent.
      assert.equal(await palette.getByText(/No .* chat to draft in here\. Nothing was sent\./).count(), 1);
      assert.equal(await input.inputValue(), "status please", "the ask stays in the box");
      const staged = await page.evaluate(() => Object.entries(localStorage).filter(([k, v]) => k.startsWith("vs.draft:") && v.includes("status please")));
      assert.deepEqual(staged, [], "no draft was staged under any key");
      return;
    }
    const drafts = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith("vs.draft:")));
    const landed = drafts.filter(([, v]) => v.includes("status please"));
    assert.equal(landed.length, 1, `draft text landed once: ${JSON.stringify(drafts)}`);
    assert.ok(landed[0][0].includes("rn-beta"), `the draft sits under the chosen recipient's key, which has a chat to show it: ${landed[0][0]}`);
    // The guard path (no One Chat on screen) says so; the hand-off path closes the palette instead.
    if (hideStack) assert.equal(await palette.getByText(/Added to the .* chat draft\. Nothing was sent\./).count(), 1);
  });
}

test("palette drafts at 1024 with the rail collapsed and never sends", { skip, timeout: 120_000 }, t => paletteNeverSends(t, { hideStack: false }));
test("palette fold-on guard (CommandPalette staged-draft branch): cockpit grid present, One Chat stripped from the screen, drafts under the recipient and never sends", { skip, timeout: 120_000 }, t => paletteNeverSends(t, { hideStack: true }));
test("palette no-chat branch: no chat to draft in, the ask stays in the box with the 'Nothing was sent' note", { skip, timeout: 120_000 }, t => paletteNeverSends(t, { hideStack: false, noChat: true }));
