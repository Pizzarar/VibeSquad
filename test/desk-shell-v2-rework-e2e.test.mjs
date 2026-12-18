// Shell v2 U3 rework checks in the real app: a lift confirmation closes when its target moves, and at 700px every
// unresolved card (77 here) can be found in the card picker, opened and held. Screenshots: $VS_TEST_SHELL_V2_SCREENSHOTS.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const screenshots = process.env.VS_TEST_SHELL_V2_SCREENSHOTS || join(homedir(), ".cache", "vs-test-tmp", "desk-shell-v2");
const pw = resolvePlaywright({ npx: false });
const skip = browserSkipReason({ pw, exe: findBrowser() });

const card = (workId, state, name) => ({ workId, project: "vibesquad", lane: "vibesquad", state, nextAction: name, promiseRef: "proposal:prop-13" });
const crowd = () => [
  card("held-a", "held", "Held A"), card("held-b", "held", "Held B"),
  ...Array.from({ length: 75 }, (_, i) => card(`c${i}`, i % 3 ? "blocked" : "queued", `Card ${i}`)),
];

async function session(t, viewport, work, body) {
  mkdirSync(screenshots, { recursive: true });
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
    const status = { projects: { vibesquad: { project: "vibesquad", held: false } }, work };
    const writes = [];
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/scheduler/**", route => {
          const request = route.request();
          if (request.method() === "GET") return route.fulfill({ json: { ok: true, ...status, events: [], pending: {} } });
          const { workId } = request.postDataJSON();
          const path = new URL(request.url()).pathname.replace("/__vibesquad/scheduler", "");
          writes.push([path, workId]);
          const item = status.work.find(w => w.workId === workId);
          if (item) item.state = path === "/hold" ? "held" : "queued";
          return route.fulfill({ json: { ok: true } });
        }],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport, colorScheme: "light" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")`,
      defaultTimeout: 8_000,
    });
    await page.getByTestId("boring-station-bar").waitFor();
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.getByTestId("shell-v2-track-summary").waitFor();
    await body({ page, writes, id: name => page.getByTestId(name) });
  });
}

test("a lift confirmation closes when the selected card changes", { timeout: 90_000, skip }, async t => {
  await session(t, { width: 1440, height: 900 }, crowd().slice(0, 2).concat([card("run", "active", "Running")]), async ({ page, writes, id }) => {
    await page.getByRole("button", { name: "Held A · vibesquad · held" }).click();
    await id("shell-v2-hold-card").click();
    assert.match(await id("shell-v2-lift-confirm").innerText(), /Held A/);
    await page.getByRole("button", { name: "Held B · vibesquad · held" }).click();
    await id("shell-v2-lift-confirm").waitFor({ state: "detached" });
    // Reopen on B, then pick a card that is not held: closed again, nothing sent.
    await id("shell-v2-hold-card").click();
    assert.match(await id("shell-v2-lift-confirm").innerText(), /Held B/);
    await page.getByRole("button", { name: "Running · vibesquad · active" }).evaluate(node => node.click()); // the open prompt overlaps this segment
    await id("shell-v2-lift-confirm").waitFor({ state: "detached" });
    assert.deepEqual(writes, []);
  });
});

test("at 700px the last of 77 cards is found in the picker, opened and held", { timeout: 90_000, skip }, async t => {
  await session(t, { width: 700, height: 844 }, crowd(), async ({ page, writes, id }) => {
    assert.match(await id("shell-v2-track-summary").innerText(), /^0\/77 done/);
    await id("shell-v2-picker-toggle").focus();
    await page.keyboard.press("Enter");
    const items = id("shell-v2-picker-item");
    assert.equal(await items.count(), 77);
    assert.match(await items.last().innerText(), /Card 74\n.*(blocked|queued)/);
    await page.screenshot({ path: join(screenshots, "rework-picker-700x844.png"), animations: "disabled" });
    await items.last().click();
    assert.match(await id("shell-v2-selection").innerText(), /^Card: Card 74/);
    assert.equal(await id("shell-v2-picker-list").count(), 0);
    await id("shell-v2-hold-card").click();
    await page.getByRole("button", { name: /^Lift hold: Card/ }).waitFor();
    assert.deepEqual(writes, [["/hold", "c74"]]);
    // Escape closes the picker.
    await id("shell-v2-picker-toggle").click();
    await id("shell-v2-picker-list").waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await id("shell-v2-picker-list").count(), 0);
  });
});
