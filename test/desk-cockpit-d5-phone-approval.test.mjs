import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

async function slide(page, track, fraction) {
  await track.scrollIntoViewIfNeeded();
  const handle = await track.locator(".phone-action-slide-handle").boundingBox();
  const { width } = await track.boundingBox();
  assert.ok(handle.width >= 44 && handle.height >= 44);
  const x = Math.round(handle.x + handle.width / 2);
  const y = Math.round(handle.y + handle.height / 2);
  const endX = x + Math.round((width - handle.width - 2) * fraction);
  // Real finger slides span >0ms; zero-duration CDP touch events on touch-action:none trigger Chromium's tap suppression on the next tap.
  const ts = Date.now() / 1000;
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 0 }], timestamp: ts });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: endX, y, id: 0 }], timestamp: ts + 0.05 });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: ts + 0.1 });
  } finally {
    await cdp.detach();
  }
}

async function pickAndVerify(tabs, name) {
  const tab = tabs.getByRole("tab", { name, exact: name !== "Needs you" });
  await tab.tap();
  assert.equal(await tab.getAttribute("aria-selected"), "true", `expected "${name}" tab to become selected`);
}

test("320px Android Shell v2 approval slides, survives real tab switch to Try, undoes and rechecks the reviewed revision", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const proposal = { id: "prop-d5aa1234", title: "Preview build", status: "open", revision: 2, targetSha: "a".repeat(40),
      promise: { kind: "deliver", direction: "Deploy to Preview", spendingLimit: { maxUsd: 12 } } };
    const item = { proposal, laneId: "vibesquad", authorizationState: "none" };
    const writes = [];
    let proposalsUnavailable = true;
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&focus=1`, defaultTimeout: 8_000,
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");`,
      contextOptions: { viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36" },
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [{ projectId: "vibesquad", playable: [{ kind: "storybook", label: "Test preview", href: "/test-preview" }] }] } })],
        ["**/__vibesquad/proposals/find?*", route => {
          const query = new URL(route.request().url()).searchParams;
          if (proposalsUnavailable && query.has("pending")) return route.fulfill({ status: 503, json: { error: "Unavailable" } });
          const items = query.get("teamId") === "vibesquad" && item.authorizationState === "none" ? [item] : [];
          return route.fulfill({ json: { ok: true, ...(query.has("pending") ? { items } : item) } });
        }],
        ["**/__vibesquad/proposals/authorize", route => {
          const body = route.request().postDataJSON();
          writes.push(body);
          if (body.revision !== proposal.revision || body.targetSha !== proposal.targetSha) {
            return route.fulfill({ status: 409, json: { ok: false, error: "Revision changed" } });
          }
          item.authorizationState = "authorized";
          return route.fulfill({ json: { ok: true } });
        }],
      ],
    });
    const cockpit = page.getByTestId("phone-cockpit");
    const tabs = page.getByRole("tablist", { name: "Cockpit", exact: true });
    await tabs.waitFor();
    assert.equal(await cockpit.getAttribute("data-android"), "true");
    assert.ok(await cockpit.locator(".phone-bar").evaluate(el => parseFloat(getComputedStyle(el).paddingTop) >= 36));
    // proposals/find returns 503 above while proposalsUnavailable=true, so Needs you shows the unknown marker "—".
    const tabLabels = (await tabs.getByRole("tab").allTextContents()).map(label => label.replace(/\s*\d+$/, ""));
    assert.deepEqual(tabLabels, ["Home", "Chat", "Try", "Needs you—"]);
    assert.equal(await tabs.evaluate(el => el.getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth), true);
    await pickAndVerify(tabs, "Try");
    await page.getByTestId("phone-try-card").getByText("Test preview").waitFor();
    await pickAndVerify(tabs, "Home");
    await page.getByTestId("phone-home").waitFor();
    await page.getByText("Open chat", { exact: true }).waitFor();
    await pickAndVerify(tabs, "Chat");
    assert.equal(await page.getByRole("tablist", { name: "Chats" }).count(), 0);
    await page.locator('.phone-cockpit[data-surface="overlord"]').waitFor();
    await pickAndVerify(tabs, "Needs you");
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await retry.waitFor();
    assert.deepEqual(await retry.evaluate(el => {
      const text = document.createRange();
      text.selectNodeContents(el);
      const header = el.parentElement;
      return { lines: text.getClientRects().length, whiteSpace: getComputedStyle(el).whiteSpace,
        shrink: getComputedStyle(el).flexShrink, fits: header.scrollWidth <= header.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth };
    }), { lines: 1, whiteSpace: "nowrap", shrink: "0", fits: true });
    proposalsUnavailable = false;
    await retry.tap();
    const card = page.getByTestId("proposal-apply-card");
    const track = card.getByTestId("phone-action-slide");
    const undo = page.getByTestId("proposal-apply-undo");
    await track.waitFor();
    assert.equal(await tabs.getByRole("tab", { name: /^Needs you/ }).locator(".shell-v2-decide-count").textContent(), "1");
    await page.clock.install();
    await slide(page, track, 0.2);
    assert.equal(await undo.count(), 0);
    await slide(page, track, 1);
    await undo.waitFor();
    assert.match(await page.getByTestId("proposal-apply-wait").innerText(), /in 8s/);
    assert.deepEqual(writes, []);
    await pickAndVerify(tabs, "Try");
    await page.getByTestId("phone-try").waitFor();
    assert.equal(await undo.isVisible(), true, "Undo strip must stay visible after switching to Try");
    assert.equal(await undo.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const tabs = document.querySelector(".shell-v2-phone-tabs").getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return rect.right <= innerWidth && rect.bottom < tabs.top && el.contains(hit);
    }), true);
    await undo.tap();
    await page.clock.fastForward(8_100);
    assert.deepEqual(writes, []);

    await pickAndVerify(tabs, "Needs you");
    await slide(page, track, 1);
    await undo.waitFor();
    proposal.revision = 3;
    proposal.targetSha = "b".repeat(40);
    proposal.promise.direction = "Deploy to Production";
    await page.clock.fastForward(8_100);
    const diff = card.getByTestId("proposal-apply-diff");
    await diff.waitFor();
    assert.match(await diff.innerText(), /Changed to r3/);
    assert.match(await diff.innerText(), /Preview.*Production/s);
    assert.equal(await track.count(), 0);
    assert.deepEqual(writes, [{ team: "vibesquad", lane: "vibesquad", proposalId: proposal.id, revision: 2, targetSha: "a".repeat(40) }]);
    await card.getByTestId("proposal-apply-review").click();
    await diff.waitFor({ state: "detached" });
    await slide(page, track, 1);
    await undo.waitFor();
    await page.clock.fastForward(8_100);
    await card.getByText("Authorized r3 ✓", { exact: true }).first().waitFor();
    assert.deepEqual(writes.map(body => [body.revision, body.targetSha]), [[2, "a".repeat(40)], [3, "b".repeat(40)]]);
    await page.getByTestId("phone-more").click();
    await page.getByRole("button", { name: "Back to Classic" }).click();
    await page.getByRole("tablist", { name: "Cockpit surfaces" }).waitFor();
    await page.getByTestId("phone-more").click();
    await page.getByRole("button", { name: "Try Shell v2" }).click();
    await tabs.waitFor();
  });
});

test("320px Android Shell v2 approval sends exactly once after real tab switches to Home and Try", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const proposal = { id: "prop-d5once01", title: "Preview build once", status: "open", revision: 4, targetSha: "c".repeat(40),
      promise: { kind: "deliver", direction: "Deploy once", spendingLimit: { maxUsd: 5 } } };
    const item = { proposal, laneId: "vibesquad", authorizationState: "none" };
    const writes = [];
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&focus=1`, defaultTimeout: 8_000,
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");`,
      contextOptions: { viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36" },
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [{ projectId: "vibesquad", playable: [{ kind: "storybook", label: "Test preview", href: "/test-preview" }] }] } })],
        ["**/__vibesquad/proposals/find?*", route => {
          const query = new URL(route.request().url()).searchParams;
          const items = query.get("teamId") === "vibesquad" && item.authorizationState === "none" ? [item] : [];
          return route.fulfill({ json: { ok: true, ...(query.has("pending") ? { items } : item) } });
        }],
        ["**/__vibesquad/proposals/authorize", route => {
          writes.push(route.request().postDataJSON());
          item.authorizationState = "authorized";
          return route.fulfill({ json: { ok: true } });
        }],
      ],
    });
    const tabs = page.getByRole("tablist", { name: "Cockpit", exact: true });
    await tabs.waitFor();
    await pickAndVerify(tabs, "Needs you");
    const track = page.getByTestId("phone-action-slide");
    const undo = page.getByTestId("proposal-apply-undo");
    await track.waitFor();
    await page.clock.install();
    await slide(page, track, 1);
    await undo.waitFor();
    // Switch to Home: tab really changes, Undo stays visible, nothing sent early.
    await pickAndVerify(tabs, "Home");
    await page.getByTestId("phone-home").waitFor();
    assert.equal(await undo.isVisible(), true, "Undo strip must stay visible on Home");
    assert.deepEqual(writes, []);
    // Switch to Try: tab really changes, Undo stays visible, nothing sent early.
    await pickAndVerify(tabs, "Try");
    await page.getByTestId("phone-try").waitFor();
    assert.equal(await undo.isVisible(), true, "Undo strip must stay visible on Try");
    assert.deepEqual(writes, []);
    // Let the 8s window expire while on Try -> sent exactly once.
    await page.clock.fastForward(8_100);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="proposal-apply-undo"]').length === 0);
    assert.deepEqual(writes, [{ team: "vibesquad", lane: "vibesquad", proposalId: proposal.id, revision: 4, targetSha: "c".repeat(40) }]);
    // Extra time never sends a second time.
    await page.clock.fastForward(10_000);
    assert.equal(writes.length, 1);
  });
});

test("360x640 phone decision-desk Undo survives tab switches (Undo cancels, send-once, and project switch keeps origin)", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const registry = {
      folders: [],
      teams: [
        { id: "alpha", name: "Alpha Game", color: "#9b72e8", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }] },
        { id: "beta", name: "Beta Tool", color: "#4fd6cf", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }] },
      ],
    };
    const decisions = [
      { id: "ny-d5-1", kind: "yesno", source: "log", ask: "Ship the HUD?", decides: "Updates HUD.", lean: "Yes", alts: ["No"], squad: "alpha", lane: "hub", ts: Date.now() - 60_000, structured: true },
    ];
    for (const mode of ["undo", "send"]) {
      const posts = [];
      const { page } = await openPage({
        url: `${baseUrl}/?team=alpha`,
        initScript: `localStorage.setItem("vs.vibePicked", "1");`,
        contextOptions: { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36" },
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: registry })],
          ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: decisions } })],
          ["**/__vibesquad/decisions/answer", route => {
            const body = route.request().postDataJSON();
            posts.push(body);
            return route.fulfill({ json: { ok: true, results: body.answers.map(a => ({ id: a.id, choice: a.choice, status: "delivered" })) } });
          }],
          ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
          ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [{ projectId: "alpha", name: "Alpha Game", playable: [{ kind: "storybook", label: "Test preview", href: "/test-preview" }] }] } })],
        ],
      });
      const tabs = page.getByRole("tablist", { name: "Cockpit", exact: true });
      await tabs.waitFor();
      await pickAndVerify(tabs, "Needs you");
      await page.getByTestId("boring-decision-lean-ny-d5-1").waitFor();
      await page.clock.install();
      await page.getByTestId("boring-decision-lean-ny-d5-1").tap();
      await page.getByTestId("boring-decision-undo-msg").waitFor();
      await pickAndVerify(tabs, "Home");
      await page.getByTestId("phone-home").waitFor();
      const parked = page.getByTestId("phone-parked-decision-undo");
      await parked.waitFor();
      assert.equal(posts.length, 0);
      if (mode === "undo") {
        await page.getByTestId("phone-parked-decision-undo-btn").tap();
        await parked.waitFor({ state: "detached" });
        await page.clock.fastForward(8_000);
        assert.equal(posts.length, 0);
      } else {
        await pickAndVerify(tabs, "Try");
        await page.getByTestId("phone-try").waitFor();
        await parked.waitFor();
        // Switch project pill to Beta mid-countdown: the answer stays bound to ny-d5-1 (alpha).
        await page.getByTestId("phone-squad-pill").tap();
        await page.getByTestId("phone-squad-menu").getByRole("option", { name: /Beta Tool/ }).tap();
        assert.equal(posts.length, 0);
        await page.clock.fastForward(6_000);
        assert.equal(posts.length, 1);
        assert.equal(posts[0].answers[0].id, "ny-d5-1");
        await page.clock.fastForward(8_000);
        assert.equal(posts.length, 1);
      }
      await page.close();
    }
  });
});
