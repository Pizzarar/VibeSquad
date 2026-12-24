import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const screenshots = process.env.VS_TEST_SHELL_V2_SCREENSHOTS;
const work = [
  { workId: "alpha", project: "vibesquad", lane: "_desk", state: "active", nextAction: "Verify workspace layout", promiseRef: "proposal:prop-13" },
  { workId: "beta", project: "vibesquad", lane: "_desk", state: "blocked", nextAction: "Review the first pass", promiseRef: "proposal:prop-14" },
];

test("Shell v2 desktop workspace (Decide, batch box, Chat) fits narrow viewports; no Promise track column (removed 12-22)", { skip }, async t => {
  if (screenshots) mkdirSync(screenshots, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const [width, height, colorScheme] of [
      [1440, 900, "dark"], [1440, 900, "light"], [1280, 720, "dark"], [1280, 720, "light"], [700, 844, "dark"], [600, 844, "dark"],
    ]) {
      const writes = [];
      const { page, context } = await openPage({
        routeHandlers: [["**/__vibesquad/scheduler/status", route => route.fulfill({
          json: { ok: true, work, projects: { vibesquad: { project: "vibesquad", held: false } } },
        })], ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [
          { id: "ws1", squad: "vibesquad", lane: "desk", ask: "Ship the layout?", kind: "yesno", decides: "Sets the next step.", lean: "Yes", alts: ["Yes", "No"], ts: Date.now() },
        ] } })], ["**/__vibesquad/judgments", route => {
          writes.push(route.request().method());
          return route.fulfill({ json: { ok: true } });
        }]],
        url: baseUrl + "/?demo=1&riff=1",
        contextOptions: { viewport: { width, height }, colorScheme },
        initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      });
      const id = name => page.getByTestId(name);
      const workspace = id("shell-v2-workspace");
      if (width <= 600) {
        await id("phone-cockpit").waitFor();
        assert.equal(await workspace.count(), 0);
      } else {
        await workspace.or(id("boring-main")).first().waitFor();
        assert.equal(await id("shell-v2-track").count(), 0, "no Promise track column");
        if (width < 768) {
          assert.equal(await workspace.count(), 0);
        } else {
          await workspace.waitFor();
          assert.equal(await id("shell-v2-selected-card").count(), 0);
          const bounds = await workspace.locator(":scope > *").evaluateAll(columns =>
            columns.map(column => ({ left: column.getBoundingClientRect().left, right: column.getBoundingClientRect().right })));
          assert.equal(bounds.length, 1, "the workspace is the center column alone outside the Decision Desk page");
          // One Decide page: single center column (left Needs-you column hides while Decide is open).
          await id("boring-station-bar").getByRole("button", { name: /^Decide/ }).click();
          await workspace.getByTestId("boring-decision-desk").waitFor();
          const deskBounds = await workspace.locator(":scope > *").evaluateAll(columns =>
            columns.map(column => ({ left: column.getBoundingClientRect().left, right: column.getBoundingClientRect().right })));
          assert.equal(deskBounds.length, 1);
          // The batch box appears once an answer is queued.
          assert.equal(await id("boring-decision-send-btn").count(), 0);
          await workspace.getByTestId("boring-decision-desk").locator(".boring-decision-choice").first().click();
          const send = id("boring-decision-send-btn");
          await send.scrollIntoViewIfNeeded();
          const sendBounds = await send.boundingBox();
          assert.ok(sendBounds.x >= deskBounds[0].left && sendBounds.x + sendBounds.width <= deskBounds[0].right);
          assert.ok(await send.evaluate(button => button.scrollWidth <= button.clientWidth));
          assert.ok(deskBounds[0].right <= width, JSON.stringify({ deskBounds, width }));
        }
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      if (screenshots) await page.screenshot({ path: join(screenshots, `workspace-${width}x${height}-${colorScheme}.png`), animations: "disabled" });
      if (width >= 768) {
        if (!(await workspace.getByTestId("boring-decision-desk").count())) await id("boring-station-bar").getByRole("button", { name: /^Decide/ }).click();
        await workspace.getByTestId("boring-decision-desk").waitFor();
        assert.equal(await workspace.getByRole("region", { name: "Chat", exact: true }).count(), 0, "One Decide occupies the full workspace without a side-by-side Chat column");
        await id("shell-v2-back-classic").click();
        assert.equal(await workspace.count(), 0);
        await id("boring-decisions-view").waitFor();
      }
      assert.deepEqual(writes, []);
      await context.close();
    }
  });
});

test("workspace Chat keeps permission actions and transcript visible at 720p", { skip }, async t => {
  if (screenshots) mkdirSync(screenshots, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      for (const [width, height, schedulerError] of [[1280, 720, true], [1280, 720, false], [1440, 900, false]]) {
        const tag = `${width}x${height}-${theme}-${schedulerError ? "error" : "ready"}`;
        const { page, context } = await openPage({
          routeHandlers: [["**/__vibesquad/scheduler/status", route => schedulerError
            ? route.fulfill({ status: 503, json: { ok: false } })
            : route.fulfill({ json: { ok: true, work, projects: {} } })]],
          url: baseUrl + "/?demo=1&riff=1&agent=demo-aud",
          contextOptions: { viewport: { width, height }, colorScheme: theme },
          initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        });
        await page.getByTestId("shell-v2-workspace").waitFor();
        assert.equal(await page.getByTestId("shell-v2-track").count(), 0, tag);
        assert.equal(await page.locator("#home-decide").count(), 0, tag);

        const chat = page.getByRole("region", { name: "Chat", exact: true });
        // The deny note is typed in One Chat (always open from 1091px up), so the card holds its chip, not a second input.
        for (const action of ["perm-allow-btn", "perm-deny-btn", "perm-deny-note-chat"]) {
          const control = chat.getByTestId(action);
          await control.waitFor();
          const visibleRatio = await control.evaluate(element => new Promise(resolve => {
            const observer = new IntersectionObserver(([entry]) => {
              observer.disconnect();
              resolve(entry.intersectionRatio);
            });
            observer.observe(element);
          }));
          assert.equal(visibleRatio, 1, `${tag}: ${action} fully visible`);
          assert.ok(await control.evaluate(element => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
          }), `${tag}: ${action} unobstructed`);
        }

        const transcript = await chat.locator(".timeline").boundingBox();
        assert.ok(transcript?.height >= 150, `${tag}: transcript height ${transcript?.height}`);
        const composer = await chat.locator(".composer").boundingBox();
        assert.ok(composer.y + composer.height <= height, `${tag}: composer within viewport`);
        assert.ok(composer.height <= (await chat.boundingBox()).height * 0.4, tag);

        if (screenshots) await page.screenshot({ path: join(screenshots, `rework-r1-${tag}.png`), animations: "disabled" });

        const modelToggle = chat.getByRole("button", { name: "Model settings" });
        assert.equal(await modelToggle.isVisible(), height === 720, tag);
        if (height === 720) {
          const config = chat.getByTestId("boring-composer-cfg");
          assert.equal(await config.isVisible(), false, tag);
          await modelToggle.click();
          assert.equal(await config.isVisible(), true, tag);
          await modelToggle.click();
          assert.equal(await config.isVisible(), false, tag);
        }
        await context.close();
      }
    }
  });
});
