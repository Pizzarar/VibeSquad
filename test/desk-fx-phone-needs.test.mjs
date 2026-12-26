// @desk-redesign fx-phone (int UX review R1 C2): the phone cockpit has ONE ask entry, "Needs you · N". No Decide or Direction tab/label.
// Set FX_PHONE_SHOTS=<dir> to also write 390x844 viewport shots (dark+light, 5 asks and 0 asks).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { mkdirSync } from "node:fs";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const teams = ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })];
const H1 = "a".repeat(64);
const mk = (n, ask, verb, args = {}) => ({ id: `ny-0000000000000000090${n}`, kind: "action", source: "log", ask, squad: "vibesquad", lane: "desk",
  ts: Date.now(), structured: true, action: { verb, args } });
const five = [mk(1, "Scratch budget exceeded", "sweep-apply", { project: "VibeSquad" }),
  ...[2, 3, 4, 5].map(n => mk(n, `Shared main is behind origin/master (${n})`, "catch-up-shared-main"))];

async function open(openPage, baseUrl, items, theme) {
  const live = [...items];
  const { page } = await openPage({
    url: baseUrl + "/?focus=1&squad=vibesquad",
    initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.vibe":"boring","app.theme":"${theme}"}));`,
    contextOptions: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: theme },
    routeHandlers: [
      teams,
      ["**/__vibesquad/decisions", route => route.fulfill({ json: { ok: true, items: live, count: live.length, agentsOk: true, generatedAt: new Date().toISOString() } })],
      ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
    ],
  });
  return { page, live };
}

test("phone cockpit 390x844: one Needs you entry with the count, no Decide or Direction, and an ask can be answered", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, live } = await open(openPage, baseUrl, five, "dark");
    const runs = [];
    await page.route("**/__vibesquad/owner-actions/preview?*", route => route.fulfill({ json: { preview: {
      cardId: five[0].id, verb: "sweep-apply", project: "VibeSquad", previewHash: H1, liveRoster: { status: "checked", excluded: 0 },
      targets: [{ path: "/managed/VibeSquad/scratch/a", kind: "scratch", bytes: 4096, owner: "desk" }] } } }));
    await page.route("**/__vibesquad/owner-actions/run", route => {
      runs.push(route.request().postDataJSON());
      live.splice(0, 1);
      return route.fulfill({ json: { result: { outcomes: [{ path: "/managed/VibeSquad/scratch/a", action: "removed", reason: null }] } } });
    });
    const phone = page.getByTestId("phone-cockpit");
    const tabs = page.getByRole("tablist", { name: "Cockpit", exact: true });
    await tabs.waitFor();
    const entry = tabs.getByRole("tab", { name: /^Needs you/ });
    await entry.locator(".shell-v2-decide-count").getByText("5", { exact: true }).waitFor();
    assert.equal(await entry.count(), 1, "exactly one Needs you entry");
    assert.deepEqual((await tabs.getByRole("tab").allTextContents()).map(s => s.replace(/\s*\d+$/, "")), ["Home", "Chat", "Timeline", "Try", "Needs you"]);
    for (const word of ["Decide", "Direction"]) {
      assert.equal(await phone.getByText(new RegExp(`\\b${word}\\b`)).count(), 0, `no element with text ${word}`);
      assert.equal(await phone.getByRole("tab", { name: new RegExp(word) }).count(), 0);
    }
    await entry.click();
    const card = page.getByTestId(`boring-decision-card-${five[0].id}`);
    await card.getByRole("button", { name: "Review sweep" }).click();
    await card.getByRole("button", { name: "Approve", exact: true }).click();
    const track = card.getByTestId("phone-action-slide");
    await track.scrollIntoViewIfNeeded();
    const handle = await track.locator(".phone-action-slide-handle").boundingBox();
    const travel = (await track.boundingBox()).width - handle.width - 2;
    const x = Math.round(handle.x + handle.width / 2), y = Math.round(handle.y + handle.height / 2);
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, dx = 0) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: x + Math.round(dx), y }] });
    await touch("touchStart"); await touch("touchMove", travel); await touch("touchEnd");
    await page.getByTestId("sweep-result").waitFor();
    assert.match(await page.getByTestId("sweep-result").innerText(), /1 deleted/);
    assert.deepEqual(runs, [{ cardId: five[0].id, verb: "sweep-apply", previewHash: H1 }]);
    await entry.locator(".shell-v2-decide-count").getByText("4", { exact: true }).waitFor();
  });
});

test("phone cockpit 390x844 at 0 asks: Needs you has no count and still no Decide", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await open(openPage, baseUrl, [], "dark");
    const tabs = page.getByRole("tablist", { name: "Cockpit", exact: true });
    await tabs.waitFor();
    assert.equal(await tabs.getByRole("tab", { name: /^Needs you/ }).count(), 1);
    assert.equal(await tabs.getByRole("tab").filter({ hasText: /Decide|Direction/ }).count(), 0);
  });
});

test("phone cockpit shots (only with FX_PHONE_SHOTS)", { skip: skip || !process.env.FX_PHONE_SHOTS }, async t => {
  const dir = process.env.FX_PHONE_SHOTS;
  mkdirSync(dir, { recursive: true });
  for (const theme of ["dark", "light"]) for (const [name, items] of [["5asks", five], ["0asks", []]]) {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
      const { page } = await open(openPage, baseUrl, items, theme);
      await page.getByRole("tablist", { name: "Cockpit", exact: true }).waitFor();
      await page.waitForTimeout(800);
      await page.screenshot({ path: path.join(dir, `390x844-${theme}-${name}.png`) });
    });
  }
});
