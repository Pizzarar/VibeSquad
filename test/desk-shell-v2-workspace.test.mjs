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

test("Shell v2 shares its Promise selection with the desktop workspace and fits narrow viewports", { skip }, async t => {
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
        initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      });
      const id = name => page.getByTestId(name);
      const workspace = id("shell-v2-workspace");
      if (width <= 600) {
        await id("phone-cockpit").waitFor();
        assert.equal(await workspace.count(), 0);
      } else {
        await id("shell-v2-promise-slot").first().waitFor();
        const alpha = page.getByRole("button", { name: /^Verify workspace layout · / });
        await alpha.click();
        assert.match(await id("shell-v2-selection").innerText(), /Verify workspace layout/);
        if (width < 768) {
          assert.equal(await workspace.count(), 0);
        } else {
          // One Needs-you: no Selected-card column. The picked slot expands inline on the track.
          assert.equal(await id("shell-v2-selected-card").count(), 0);
          assert.equal(await alpha.getAttribute("aria-expanded"), "true");
          const alphaRow = id("shell-v2-track-row-alpha").or(alpha.locator("xpath=ancestor::li[1]"));
          assert.equal((await alphaRow.locator(".shell-v2-slot-chip").innerText()).trim().toLowerCase(), "queued for build"); // desk108 M4: a scheduler-only active row (no running agent) is not "building"
          assert.equal(await workspace.locator('[data-weird-slot="chrome"]').count(), 0);
          assert.equal(await alphaRow.locator('[data-weird-slot="stamp"]').count(), 0);
          const beta = id("shell-v2-promise-slot").filter({ hasText: "Review the first pass" });
          await beta.click();
          assert.equal(await beta.getAttribute("aria-expanded"), "true");
          assert.equal(await alpha.getAttribute("aria-expanded"), "false");
          await id("shell-v2-slot-open").click();
          await id("boring-chat-column").waitFor();
          assert.match(await id("shell-v2-selection").innerText(), /Review the first pass/);
          const bounds = await workspace.locator(":scope > *").evaluateAll(columns =>
            columns.map(column => ({ left: column.getBoundingClientRect().left, right: column.getBoundingClientRect().right })));
          assert.equal(bounds.length, 1, "the workspace is the center column alone outside the Decision Desk page");
          // Decision answers live on the Decision Desk page (and in the rail); open it for the batch box.
          await id("boring-station-bar").getByRole("button", { name: /^Decide/ }).click();
          await workspace.getByTestId("boring-decision-desk").waitFor();
          const deskBounds = await workspace.locator(":scope > *").evaluateAll(columns =>
            columns.map(column => ({ left: column.getBoundingClientRect().left, right: column.getBoundingClientRect().right })));
          assert.equal(deskBounds.length, 2);
          // The batch box appears once an answer is queued.
          assert.equal(await id("boring-decision-send-btn").count(), 0);
          await workspace.getByTestId("boring-decision-desk").locator(".boring-decision-choice").first().click();
          const send = id("boring-decision-send-btn");
          await send.scrollIntoViewIfNeeded();
          const sendBounds = await send.boundingBox();
          assert.ok(sendBounds.x >= deskBounds[0].left && sendBounds.x + sendBounds.width <= deskBounds[0].right);
          assert.ok(await send.evaluate(button => button.scrollWidth <= button.clientWidth));
          assert.ok(deskBounds[0].right <= deskBounds[1].left + 1 && deskBounds[1].right <= width, JSON.stringify({ deskBounds, width }));
        }
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      if (screenshots) await page.screenshot({ path: join(screenshots, `workspace-${width}x${height}-${colorScheme}.png`), animations: "disabled" });
      if (width >= 768) {
        if (!(await workspace.getByTestId("boring-decision-desk").count())) await id("boring-station-bar").getByRole("button", { name: /^Decide/ }).click();
        await workspace.getByTestId("boring-decision-desk").waitFor();
        assert.match(await workspace.getByRole("region", { name: "Chat", exact: true }).innerText(), /Open a lane to chat/);
        assert.match(await id("shell-v2-selection").innerText(), /Review the first pass/);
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
          url: baseUrl + "/?demo=1&riff=1",
          contextOptions: { viewport: { width, height }, colorScheme: theme },
          initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        });
        const track = page.getByTestId("shell-v2-track");
        if (schedulerError) {
          await track.getByTestId("shell-v2-live-lane").first().waitFor();
          await track.getByRole("button", { name: "Retry progress refresh", exact: true }).waitFor();
          assert.equal(await track.getAttribute("data-compact-error"), null, tag);
          assert.equal(await track.locator(".shell-v2-slot-vignette").isVisible(), false, tag);
        } else {
          await page.getByTestId("shell-v2-promise-slot").first().waitFor();
          await page.getByRole("button", { name: /^Verify workspace layout · / }).click();
        }
        assert.equal(await page.locator("#home-decide").count(), 0, tag);
        await page.keyboard.press("Control+j");

        const chat = page.getByTestId("shell-v2-workspace").getByRole("region", { name: "Chat", exact: true });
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

test("Shell v2 clicking a lane row on the Promise track expands inline with its inspector (idea-3147)", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { ok: true, projects: {}, work: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      defaultTimeout: 8_000,
    });
    const row = page.getByTestId("shell-v2-live-lane").first();
    await row.waitFor();
    assert.equal(await page.getByTestId("shell-v2-live-lane-inspector").count(), 0);
    const toggle = row.locator(".shell-v2-slot-toggle");
    const name = await toggle.getAttribute("title");
    await toggle.click();
    const card = page.getByTestId("shell-v2-live-lane-inspector");
    await card.waitFor();
    assert.ok(name);
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    await toggle.click();
    await card.waitFor({ state: "detached" });
  });
});

for (const stageFixture of [false, true]) test(`An expanded Live track row keeps its own state and shows one inspector${stageFixture ? " with Exploring proposal stages and no scheduled work" : ""} (idea-3147 W1 M1/R3-M1)`, { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { ok: true, projects: {}, work: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: stageFixture ? { vibesquad: {
          riffbot: { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false },
          "art-direction": { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false },
        } } : {} } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      defaultTimeout: 8_000,
    });
    const rows = page.getByTestId("shell-v2-live-lane");
    await rows.first().waitFor();
    const count = await rows.count();
    assert.ok(count > 1);
    let checked = 0;
    for (let i = 0; i < count; i++) {
      const row = rows.nth(i);
      const chip = (await row.locator(".shell-v2-slot-chip").innerText()).trim();
      await row.locator(".shell-v2-slot-toggle").click();
      assert.equal(await page.getByTestId("shell-v2-live-lane-inspector").count(), 1, `row ${i}: one inline inspector`);
      const inspectorText = (await page.getByTestId("shell-v2-live-lane-inspector").innerText()).trim();
      assert.ok(inspectorText.includes(chip), `row ${i}: row chip says "${chip}", inspector says "${inspectorText}"`);
      assert.equal((await row.locator(".shell-v2-slot-chip").innerText()).trim(), chip, `row ${i}: the chip is the same state before and after opening`);
      assert.equal(await page.getByTestId("shell-v2-selected-lane-card").count(), 0);
      checked++;
      await row.locator(".shell-v2-slot-toggle").click();
    }
    assert.equal(checked, count);
  });
});

test("Expanded Exploring lane keeps its stage and Open lane opens that lane, not the Desk audit worker (idea-3147 W1 M2/m1)", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { ok: true, work, projects: { vibesquad: { project: "vibesquad", held: false } } } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: { vibesquad: {
          riffbot: { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false },
        } } } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      defaultTimeout: 8_000,
    });
    await page.getByRole("button", { name: /^Exploring · \d+/ }).click(); // collapsed to a header line until opened (B5)
    const cards = page.locator(".shell-v2-exploring-card");
    await cards.first().waitFor();
    const exploringCount = await cards.count();
    const seen = [];
    for (let i = 0; i < exploringCount; i++) {
      const row = cards.nth(i);
      const rowState = await row.getAttribute("data-state");
      seen.push(rowState);
      await row.click();
      const text = (await page.getByTestId("shell-v2-exploring-inspector").innerText()).trim();
      assert.ok(text.startsWith(rowState), `exploring row ${i}: row says "${rowState}", inspector says "${text}"`);
      await row.click();
    }
    assert.ok(seen.includes("Running"), `fixture needs a running exploring lane, saw ${seen}`); // RiffBot-only-running: the row says Running
    const riff = page.locator(".shell-v2-exploring-card").filter({ hasText: /riffbot/i }).first();
    await riff.waitFor();
    await riff.click();
    const card = page.getByTestId("shell-v2-exploring-inspector");
    assert.match((await card.innerText()).trim(), /^\w+ · Exploring/); // the row's state, then the stage
    await card.getByRole("link", { name: "Open lane" }).click();
    await page.getByTestId("boring-crumb-lane").waitFor();
    assert.match(await page.getByTestId("boring-agent-name").innerText(), /^RiffBot/);
    assert.doesNotMatch(await page.getByTestId("boring-agent-name").innerText(), /Audit/);
  });
});

test("Exploring row for a legacy inbox lane (no registry entry) is selectable and expands inline (idea-3147 W1 code-review M1)", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { ok: true, work, projects: { vibesquad: { project: "vibesquad", held: false } } } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: { vibesquad: {
          "legacy-inbox-lane": { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false },
        } } } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      defaultTimeout: 8_000,
    });
    await page.getByRole("button", { name: /^Exploring · \d+/ }).click(); // collapsed to a header line until opened (B5)
    const row = page.locator(".shell-v2-exploring-card").filter({ hasText: /legacy-inbox-lane/ });
    await row.waitFor();
    await row.click();
    assert.equal(await row.getAttribute("aria-pressed"), "true");
    const card = page.getByTestId("shell-v2-exploring-inspector");
    await card.waitFor();
    // No conversation/pin/lane view behind this lane: the inspector offers no Open lane link rather than a dead one.
    assert.equal(await card.getByRole("link", { name: "Open lane" }).count(), 0);
    const disabled = card.getByTestId("shell-v2-exploring-open-disabled");
    assert.equal(await disabled.isDisabled(), true);
    assert.equal(await disabled.getAttribute("title"), "No conversation for this lane yet.");
  });
});

test("a pending proposal replacing the Live rows drops the open lane inspector (idea-3147 W1 code-review M2)", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let calls = 0;
    const pending = { laneId: "desk", authorizationState: "none", proposal: {
      id: "prop-w1m2", title: "Preview build", status: "open", revision: 1,
      promise: { kind: "deliver", direction: "Deploy to Preview", spendingLimit: { maxUsd: 12 } },
    } };
    const { page } = await openPage({
      routeHandlers: [
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { ok: true, projects: {}, work: [] } })],
        ["**/__vibesquad/proposals/find?*", route => {
          // First load fails (shows "Retry proposals"); the retry returns a pending proposal for every project.
          if (++calls <= 12 && !route.request().url().includes("__retry")) return route.fulfill({ status: 503, json: { ok: false } });
          return route.fulfill({ json: { ok: true, items: [pending] } });
        }],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      defaultTimeout: 8_000,
    });
    const rows = page.getByTestId("shell-v2-live-lane");
    await rows.first().waitFor();
    await rows.first().locator(".shell-v2-slot-toggle").click();
    await page.getByTestId("shell-v2-live-lane-inspector").waitFor();
    calls = 100; // later loads succeed
    await page.getByRole("button", { name: "Retry proposals" }).click();
    await page.getByTestId("shell-v2-promise-slot").first().waitFor();
    assert.equal(await rows.count(), 0);
    assert.equal(await page.getByTestId("shell-v2-live-lane-inspector").count(), 0);
  });
});
