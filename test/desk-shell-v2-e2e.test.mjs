// Shell v2 U3 UI check: drives the real app (?demo) in Classic, flips to Shell v2 and back, places and lifts holds,
// and writes screenshots for the UX review (dark + light at 1280x720, 1440x900, 1920x1080 and 700x844; plus 390x844, where the phone cockpit owns the screen).
// Screenshots: $VS_TEST_SHELL_V2_SCREENSHOTS, else ~/.cache/vs-test-tmp/desk-shell-v2.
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

const fixture = () => ({
  projects: { vibesquad: { project: "vibesquad", held: false, spendingLimit: { maxUsd: 600, maxTokens: 2_000_000 } } },
  work: [
    ["w-done-1", "vibesquad", "done", "Station bar"], ["w-done-2", "vibesquad", "done", "Project page"],
    ["w-active", "vibesquad", "active", "Shell v2 frame"], ["w-blocked", "riffbot", "blocked", "Cast drawer"],
    ["w-queued", "vibesquad", "queued", "Phone tabs"],
  ].map(([workId, lane, state, nextAction], i) => ({
    workId, project: "vibesquad", lane, state, nextAction, promiseRef: "proposal:prop-13", spend: { usd: 31.25 * i, tokens: 120_000 * i },
  })),
});

for (const theme of ["dark", "light"]) {
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }, { width: 700, height: 844 }]) {
    const tag = `${viewport.width}x${viewport.height}-${theme}`;
    test(`Shell v2 frame, Promise track, spend pill and Hold at ${tag}`, { timeout: 120_000, skip }, async t => {
      mkdirSync(screenshots, { recursive: true });
      await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
        let status = fixture();
        const writes = [];
        let statusReads = 0;
        const scheduler = async route => {
          const request = route.request();
          const path = new URL(request.url()).pathname.replace("/__vibesquad/scheduler", "");
          if (request.method() === "GET") {
            statusReads += 1;
            return route.fulfill({ json: { ok: true, ...status, events: [], pending: {} } });
          }
          const body = request.postDataJSON();
          writes.push([path, body.workId ?? body.project]);
          const held = path === "/hold";
          if (body.workId) {
            const item = status.work.find(w => w.workId === body.workId);
            if (held) Object.assign(item, { beforeHold: item.state, state: "held" });
            else item.state = item.beforeHold === "blocked" ? "blocked" : "queued";
          } else status.projects[body.project].held = held;
          return route.fulfill({ json: { ok: true } });
        };
        const { page } = await openPage({
          routeHandlers: [
            ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
            ["**/__vibesquad/scheduler/**", scheduler],
            ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
            ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: { vibesquad: {
              vibesquad: { stage: "authorized", authorizationStates: ["authorized"], hasAuthorizedPromise: true },
              riffbot: { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false },
            } } } })],
          ],
          url: baseUrl + "/?demo=1&riff=1",
          contextOptions: { viewport, colorScheme: theme },
          initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
          defaultTimeout: 8_000,
        });
        // Every request that can change something. GET and HEAD are reads (the app probes /api/storybook/<project> with HEAD).
        const sentWrites = [];
        page.on("request", request => { if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) sentWrites.push(`${request.method()} ${new URL(request.url()).pathname}`); });
        const station = page.getByTestId("boring-station-bar");
        const frame = page.getByTestId("shell-v2-frame");
        const id = name => page.getByTestId(name);
        const shot = name => page.screenshot({ path: join(screenshots, `${name}-${tag}.png`), animations: "disabled" });
        const stored = key => page.evaluate(k => localStorage.getItem(k), key);
        // At 87rem and below, secondary actions live behind "More stations".
        const enterV2 = async () => {
          const more = station.getByRole("button", { name: "More stations", exact: true });
          if (await more.isVisible()) await more.click();
          await id("boring-shell-v2-btn").click();
        };
        const box = async locator => { const b = await locator.boundingBox(); return [Math.round(b.width), Math.round(b.height)]; };

        // Classic is the default: no frame, no pill, no scheduler read.
        await station.waitFor();
        await station.getByRole("button", { name: "Projects", exact: true }).click();
        await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
        await id("boring-crumb-project").waitFor();
        assert.equal(await frame.count(), 0);
        assert.equal(await id("boring-spend-pill").count(), 0);
        assert.equal(await page.getByTestId("boring-app").getAttribute("data-shell"), null);
        assert.equal(statusReads, 0);
        const classicUrl = page.url();
        const classicMain = await page.getByTestId("boring-main").boundingBox();
        await shot("classic");

        // One tap in, same screen underneath.
        await enterV2();
        await frame.waitFor();
        assert.equal(await stored("vs.shell"), "v2");
        assert.equal(page.url(), classicUrl);
        assert.equal(await id("boring-shell-v2-btn").count(), 0);
        assert.equal(await id("shell-v2-project").innerText(), "VibeSquad");
        await id("shell-v2-promise-slot").first().waitFor();
        assert.equal(await page.locator('[data-metric="Cards"] b').innerText(), "2/5");
        assert.equal(await id("shell-v2-promise-slot").count(), 5);
        assert.equal(await id("boring-spend-usd").innerText(), "$313 / $600");
        assert.equal(await id("boring-spend-tokens").innerText(), "1.2M / 2M tok");
        // The frame and the bar fit the window: nothing scrolls sideways or is clipped.
        const fits = await page.evaluate(() => [...document.querySelectorAll(".shell-v2-frame button:not(.shell-v2-station-strip button), .station-spend, .shell-v2-frame [data-weird-slot]")]
          .filter(node => { const r = node.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth + 0.5 || r.width === 0; }).length);
        assert.equal(fits, 0);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        // Weird-layer slots: fixed boxes, empty.
        assert.deepEqual(await box(frame.locator(".shell-v2-slot-mascot")), [40, 40]);
        assert.deepEqual(await box(frame.locator(".shell-v2-slot-mascot-more")), [24, 24]);
        assert.deepEqual(await box(id("shell-v2-track").locator(".shell-v2-slot-stamp")), [72, 20]);
        assert.equal((await box(id("shell-v2-track").locator(".shell-v2-slot-chrome")))[1], 6);
        assert.equal(await frame.locator("[data-weird-slot] > *").count(), 0);
        assert.equal(await frame.locator("[data-weird-slot] button, [data-weird-slot] a, [data-weird-slot] input").count(), 0);
        await shot("v2-track");

        // Hold Card: off until a card is picked, then one tap, no confirmation.
        assert.equal(await id("shell-v2-hold-card").isDisabled(), true);
        assert.equal(await id("shell-v2-hold-lane").isDisabled(), true);
        await page.getByRole("button", { name: /^Shell v2 frame · .* · Building$/ }).click();
        assert.match(await id("shell-v2-selection").innerText(), /^Card: Shell v2 frame · .* · active$/);
        await id("shell-v2-hold-card").click();
        await page.getByRole("button", { name: "Lift hold: Card (Shell v2 frame)" }).waitFor();
        assert.deepEqual(writes, [["/hold", "w-active"]]);
        assert.equal(await id("shell-v2-lift-confirm").count(), 0);
        // Lifting asks first; Keep held sends nothing.
        await id("shell-v2-hold-card").click();
        await id("shell-v2-lift-confirm").waitFor();
        assert.equal(await id("shell-v2-lift-no").evaluate(node => node === document.activeElement), true);
        await shot("v2-lift-confirm");
        await id("shell-v2-lift-no").click();
        assert.equal(await id("shell-v2-lift-confirm").count(), 0);
        assert.equal(writes.length, 1);
        await id("shell-v2-hold-card").click();
        await page.keyboard.press("Escape");
        assert.equal(await id("shell-v2-lift-confirm").count(), 0);
        assert.equal(writes.length, 1);
        await id("shell-v2-hold-card").click();
        await id("shell-v2-lift-yes").click();
        await page.getByRole("button", { name: "Hold Card (Shell v2 frame)" }).waitFor();
        assert.deepEqual(writes.at(-1), ["/unhold", "w-active"]);

        // Hold Lane holds every holdable card in the card's lane; Hold All is the project hold.
        writes.length = 0;
        await id("shell-v2-hold-lane").click();
        await page.locator('[data-testid="shell-v2-hold-lane"][aria-pressed="true"]').waitFor();
        assert.deepEqual(writes, [["/hold", "w-active"], ["/hold", "w-queued"]]);
        await id("shell-v2-hold-all").click();
        await page.locator('[data-testid="shell-v2-hold-all"][aria-pressed="true"]').waitFor();
        assert.deepEqual(writes.at(-1), ["/hold", "vibesquad"]);
        assert.equal(await id("shell-v2-track").getByText("All held", { exact: true }).count(), 1);
        assert.equal(await page.locator('.shell-v2-slot[data-state="held"]').count(), 2);
        await shot("v2-held");

        // Plain mode hides what is inside a slot and moves nothing.
        const layout = () => page.evaluate(() => [...document.querySelectorAll(".shell-v2-frame, .shell-v2-frame button, .shell-v2-frame [data-weird-slot], [data-testid=boring-main]")]
          .map(node => { const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join(","); }).join(" "));
        await page.evaluate(() => document.querySelector('[data-weird-slot="mascot"]').append(Object.assign(document.createElement("i"), { id: "art-probe", textContent: "art" })));
        const before = await layout();
        await page.evaluate(() => { localStorage.setItem("vs.plain", "1"); window.dispatchEvent(new Event("vs:plain-changed")); });
        await page.waitForFunction(() => document.documentElement.dataset.plain === "1");
        assert.equal(await page.locator("#art-probe").evaluate(node => getComputedStyle(node).visibility), "hidden");
        assert.equal(await layout(), before);
        await page.evaluate(() => { localStorage.removeItem("vs.plain"); window.dispatchEvent(new Event("vs:plain-changed")); document.querySelector("#art-probe").remove(); });
        await page.waitForFunction(() => !("plain" in document.documentElement.dataset));

        // The empty pane fits its header and at most two lines of status.
        status = { projects: {}, work: [] };
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await id("shell-v2-track-empty").waitFor();
        assert.match(await id("shell-v2-track-empty").innerText(), /^No scheduled work in VibeSquad yet · \+1 exploring$/);
        const emptyHeight = (await box(id("shell-v2-track")))[1];
        assert.ok(emptyHeight <= 96, `Empty Promise track is ${emptyHeight}px tall`);
        assert.equal(await id("boring-spend-usd").innerText(), "$0");
        await shot("v2-empty");

        // Back to Classic in one tap. The flips themselves sent nothing: every write above is a hold or a lift.
        const sent = sentWrites.length;
        const reads = statusReads;
        await id("shell-v2-back-classic").click();
        await frame.waitFor({ state: "detached" });
        assert.equal(await stored("vs.shell"), null);
        assert.equal(await id("boring-spend-pill").count(), 0);
        assert.equal(page.url(), classicUrl);
        assert.deepEqual(await page.getByTestId("boring-main").boundingBox(), classicMain);
        await enterV2();
        await frame.waitFor();
        await id("shell-v2-back-classic").click();
        await frame.waitFor({ state: "detached" });
        assert.equal(sentWrites.length, sent);
        assert.deepEqual(sentWrites.filter(write => !/^POST \/__vibesquad\/scheduler\/(hold|unhold)$/.test(write)), []);
        assert.equal(statusReads, reads + 1); // one read for the second v2 visit, none in Classic
      });
    });
  }
}

// Phone widths (600px and under) mount the phone cockpit, not the desktop shell. Shell v2 does not draw there
// (the phone layout is U6), and a stored vs.shell=v2 must not break it or send a scheduler request.
for (const theme of ["dark", "light"]) {
  test(`Shell v2 stays out of the phone cockpit at 390x844-${theme}`, { timeout: 120_000, skip }, async t => {
    mkdirSync(screenshots, { recursive: true });
    await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
      let schedulerRequests = 0;
      const { page } = await openPage({
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
          ["**/__vibesquad/scheduler/**", route => { schedulerRequests += 1; return route.fulfill({ json: { ok: true, ...fixture(), events: [], pending: {} } }); }],
        ],
        url: baseUrl + "/?demo=1&riff=1",
        contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 8_000,
      });
      await page.locator(".phone-cockpit").first().waitFor();
      assert.equal(await page.getByTestId("shell-v2-frame").count(), 0);
      assert.equal(await page.getByTestId("boring-station-bar").count(), 0);
      assert.equal(await page.getByTestId("boring-spend-pill").count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(schedulerRequests, 0);
      await page.screenshot({ path: join(screenshots, `phone-cockpit-390x844-${theme}.png`), animations: "disabled" });
    });
  });
}
