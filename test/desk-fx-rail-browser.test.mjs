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
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
        ...(proposals ? [["**/__vibesquad/proposals/find?*", proposals]] : []),
        ...routes,
      ],
      url: baseUrl + path,
      contextOptions: { viewport: { width, height } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    await page.getByTestId("shell-v2-decide-open").waitFor();
    await body(page);
  });
}
const shot = (page, name) => SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined;
const inViewport = (page, locator) => locator.evaluate(el => {
  const r = el.getBoundingClientRect();
  const top = document.elementFromPoint(r.left + Math.min(8, r.width / 2), r.top + Math.min(4, r.height / 2));
  return { visible: r.height > 4 && r.top >= 0 && r.bottom <= innerHeight + 1, covered: !(top === el || el.contains(top) || top?.contains(el)), r: { top: r.top, bottom: r.bottom, h: r.height } };
});

test("All projects' asks are visible on Decide; the Decide button shows the total across awake projects", { skip }, async t => {
  await visit(t, { items: [ask("a1"), ask("o1", "studio"), ask("o2", "studio")] }, async page => {
    const rail = page.getByTestId("shell-v2-right-stack");
    assert.equal(await rail.getByRole("region", { name: "Needs you" }).count(), 0, "One Decide: no Needs you region in rail");
    assert.equal(await page.getByTestId("shell-v2-needs-chip").count(), 0, "One Decide: no needs chip");
    assert.equal(await page.locator("#station-tab-direction").count(), 0, "no Direction tab");
    const decideBtn = page.getByTestId("shell-v2-decide-open");
    await decideBtn.locator(".shell-v2-decide-count").getByText("3", { exact: true }).waitFor();
    await shot(page, "all-projects-1440x900-dark");
    await decideBtn.click();
    const view = page.getByTestId("boring-decisions-view");
    await view.waitFor();
    await view.getByTestId("one-decide-count").getByText("3 asks need you", { exact: true }).waitFor();
    for (const id of ["a1", "o1", "o2"]) {
      await view.getByTestId(`boring-decision-card-${id}`).waitFor();
    }
    assert.equal(await page.getByTestId("shell-v2-right-stack").count(), 1, "the rail stays beside Decide");
  });
});

test("0 asks: Decide opens cleanly and More shows Done recently", { skip }, async t => {
  await visit(t, { items: [] }, async page => {
    await page.getByTestId("shell-v2-decide-open").click();
    const view = page.getByTestId("boring-decisions-view");
    await view.waitFor();
    await view.getByTestId("one-decide-count").getByText("0 asks need you", { exact: true }).waitFor();
    const more = view.locator("details").filter({ has: page.locator("summary", { hasText: /^More: Done recently/ }) });
    await more.locator("summary").click();
    const done = more.getByRole("region", { name: "Done recently" });
    await done.waitFor();
    await page.waitForTimeout(400);
    await shot(page, "zero-asks-after-chip-1440x900-dark");
    const seen = await inViewport(page, done);
    assert.ok(seen.visible && !seen.covered, `Done recently is in view and uncovered ${JSON.stringify(seen)}`);
  });
});

test("More fold scrolls only on open, not on first render, refresh, or close", { skip }, async t => {
  let decisionHits = 0;
  await visit(t, {
    items: [],
    routes: [["**/__vibesquad/decisions", route => { decisionHits += 1; return route.fulfill({ json: { items: [] } }); }]],
  }, async page => {
    await page.getByTestId("shell-v2-decide-open").click();
    const view = page.getByTestId("boring-decisions-view");
    await view.waitFor();
    await view.getByTestId("one-decide-count").getByText("0 asks need you", { exact: true }).waitFor();
    const getScroll = () => view.evaluate(el => {
      let cur = el;
      while (cur && cur !== document.documentElement) {
        if (cur.scrollHeight > cur.clientHeight + 2 && /(auto|scroll)/.test(getComputedStyle(cur).overflowY)) {
          return cur.scrollTop;
        }
        cur = cur.parentElement;
      }
      return document.scrollingElement?.scrollTop ?? 0;
    });
    const setScroll = (val) => view.evaluate((el, top) => {
      let cur = el;
      while (cur && cur !== document.documentElement) {
        if (cur.scrollHeight > cur.clientHeight + 2 && /(auto|scroll)/.test(getComputedStyle(cur).overflowY)) {
          cur.scrollTop = top;
          return;
        }
        cur = cur.parentElement;
      }
      if (document.scrollingElement) document.scrollingElement.scrollTop = top;
    }, val);

    assert.equal(await getScroll(), 0, "first render does not scroll");
    const more = view.locator("details").filter({ has: page.locator("summary", { hasText: /^More: Done recently/ }) });
    await more.locator("summary").click();
    const done = more.getByRole("region", { name: "Done recently" });
    await done.waitFor();
    await page.waitForTimeout(200);
    const seen = await inViewport(page, done);
    assert.ok(seen.visible && !seen.covered, `Done recently is in view after opening More: ${JSON.stringify(seen)}`);
    const afterOpenScroll = await getScroll();

    const hitsBefore = decisionHits;
    await page.evaluate(() => document.querySelector('[data-testid="boring-decision-refresh"]')?.click());
    await page.waitForTimeout(300);
    assert.ok(decisionHits > hitsBefore, "refresh actually fetched decisions");
    assert.equal(await getScroll(), afterOpenScroll, "data refresh while More is open does not scroll");

    await setScroll(0);
    assert.equal(await getScroll(), 0);
    await more.locator("summary").evaluate(el => el.click());
    await page.waitForTimeout(150);
    assert.equal(await more.evaluate(el => el.open), false, "More closed");
    assert.equal(await getScroll(), 0, "closing More does not scroll");
  });
});

test("5 asks on Decide: filter pills fully visible, cards still listed", { skip }, async t => {
  await visit(t, { items: [1, 2, 3, 4, 5].map(n => ask(`a${n}`)) }, async page => {
    await page.getByTestId("shell-v2-decide-open").click();
    const view = page.getByTestId("boring-decisions-view");
    await view.waitFor();
    await view.getByTestId("one-decide-count").getByText("5 asks need you", { exact: true }).waitFor();
    const pills = view.locator('[data-testid^="boring-decision-pill-"]');
    await pills.first().waitFor();
    assert.ok(await pills.count() >= 1, "filter pills render");
    for (const pill of await pills.all()) {
      const seen = await inViewport(page, pill);
      assert.ok(seen.visible && !seen.covered, `pill fully visible ${JSON.stringify(seen)}`);
    }
    for (const n of [1, 2, 3, 4, 5]) {
      assert.equal(await view.getByTestId(`boring-decision-card-a${n}`).count(), 1, `card a${n} is listed`);
    }
    await shot(page, "five-asks-more-open-1440x900-dark");
  });
});

test("proposals error copy never says HTTP 200", { skip }, async t => {
  // A 200 whose body is not the expected shape: the cause is the body, never the status.
  await visit(t, { items: [], proposals: route => route.fulfill({ status: 200, json: { ok: true } }) }, async page => {
    await page.getByTestId("shell-v2-decide-open").click();
    const view = page.getByTestId("boring-decisions-view");
    await view.waitFor();
    await page.waitForTimeout(800);
    const text = await view.innerText();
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
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1024, height: 800 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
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

test("palette drafts at 1024 with the rail collapsed and never sends", { skip }, t => paletteNeverSends(t, { hideStack: false }));
test("palette fold-on guard (CommandPalette staged-draft branch): cockpit grid present, One Chat stripped from the screen, drafts under the recipient and never sends", { skip }, t => paletteNeverSends(t, { hideStack: true }));
test("palette no-chat branch: no chat to draft in, the ask stays in the box with the 'Nothing was sent' note", { skip }, t => paletteNeverSends(t, { hideStack: false, noChat: true }));
