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
  const tab = tabs.getByRole("tab", { name, exact: name !== "Needs you" && name !== "Try" });
  await tab.tap();
  const handle = await tab.elementHandle();
  await tab.page().waitForFunction(el => el.getAttribute("aria-selected") === "true", handle, { timeout: 5_000 });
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
    assert.ok(await cockpit.locator(".phone-bar").evaluate(el => parseFloat(getComputedStyle(el).paddingTop) >= 32));
    // proposals/find returns 503 above while proposalsUnavailable=true, so Needs you shows the unknown marker "—".
    const tabLabels = (await tabs.getByRole("tab").allTextContents()).map(label => label.replace(/\s*\d+$/, ""));
    assert.deepEqual(tabLabels, ["Home", "Chat", "Timeline", "Try", "Needs you—"]);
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
    const retry = page.getByTestId("boring-proposals-waiting").getByRole("button", { name: "Retry proposals", exact: true });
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
    const cardVisible = await card.innerText();
    assert.ok(!cardVisible.includes(proposal.id), `phone card should hide raw proposal id: ${cardVisible}`);
    assert.ok(!cardVisible.includes(proposal.targetSha), `phone card should shorten full commit SHA: ${cardVisible}`);
    assert.ok(cardVisible.includes(proposal.targetSha.slice(0, 8)), `phone card should show short commit SHA: ${cardVisible}`);
    assert.equal(await card.getAttribute("data-proposal-id"), proposal.id);
    assert.equal(await card.locator(".phone-action-diff strong").textContent(), "Approve “Preview build”");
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
    const oldLook = page.getByRole("button", { name: "Old look", exact: true });
    await oldLook.waitFor();
    assert.equal(await oldLook.getAttribute("data-testid"), "phone-shell-toggle");
    await oldLook.click();
    const classicTabs = page.getByRole("tablist", { name: "Cockpit surfaces", exact: true });
    await classicTabs.waitFor();
    await tabs.waitFor({ state: "detached" });
    assert.deepEqual(await page.evaluate(() => ({
      shell: localStorage.getItem("vs.shell"),
      skin: localStorage.getItem("vs.skin"),
      dataSkin: document.documentElement.dataset.skin ?? null,
    })), { shell: "classic", skin: "off", dataSkin: null });
    await page.getByTestId("phone-more").click();
    const tryShellV2 = page.getByRole("button", { name: "Try Shell v2", exact: true });
    await tryShellV2.waitFor();
    assert.equal(await tryShellV2.getAttribute("data-testid"), "phone-shell-toggle");
    await tryShellV2.click();
    await tabs.waitFor();
    await classicTabs.waitFor({ state: "detached" });
    assert.deepEqual(await page.evaluate(() => ({
      shell: localStorage.getItem("vs.shell"),
      skin: localStorage.getItem("vs.skin"),
      dataSkin: document.documentElement.dataset.skin ?? null,
    })), { shell: "v2", skin: "final-mock", dataSkin: "final-mock" });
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
    const authorizeDone = page.waitForResponse(r => r.url().includes("/__vibesquad/proposals/authorize") && r.request().method() === "POST");
    await page.clock.fastForward(8_100);
    await authorizeDone;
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

test("360x640 phone decision Undo names answer and question, handles multiple answers, and ellipsizes long text without hiding controls", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const longAsk = "Should we replace the entire HUD header, footer, rail badges, and status pills across every phone and desktop viewport right now?";
    const longReply = "Keep the compact top bar with a subtle pulse indicator and defer the larger layout overhaul until after the next owner playtest";
    const registry = {
      folders: [],
      teams: [{ id: "alpha", name: "Alpha Game", color: "#9b72e8", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }] }],
    };
    const decisions = [
      { id: "ny-u1", kind: "pick", source: "log", ask: "Ship the new HUD layout?", decides: "Updates HUD.", lean: "Ship it", alts: ["Keep old"], squad: "alpha", lane: "hub", ts: Date.now() - 60_000, structured: true },
      { id: "ny-u2", kind: "answer", source: "log", ask: longAsk, decides: "Sets rollout.", lean: "", alts: [], squad: "alpha", lane: "hub", ts: Date.now() - 30_000, structured: true },
    ];
    const posts = [];
    const { page } = await openPage({
      url: `${baseUrl}/?team=alpha`,
      initScript: `localStorage.setItem("vs.vibePicked", "1");`,
      contextOptions: { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36" },
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: decisions } })],
        ["**/__vibesquad/decisions/answer", route => {
          posts.push(route.request().postDataJSON());
          return route.fulfill({ json: { ok: true, results: [] } });
        }],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } })],
      ],
    });
    const tabs = page.getByRole("tablist", { name: "Cockpit", exact: true });
    await tabs.waitFor();
    await pickAndVerify(tabs, "Needs you");
    await page.getByTestId("boring-decision-lean-ny-u1").waitFor();

    // 1. Single short answer names answer and question on Needs and on parked Home strip without cutting "Ship it" at 320px or 390px.
    await page.getByTestId("boring-decision-lean-ny-u1").tap();
    const undoMsg = page.getByTestId("boring-decision-undo-msg");
    await undoMsg.waitFor();
    assert.match(await undoMsg.textContent(), /Sending "Ship it" for "Ship the new HUD layout\?" in \ds/);
    await pickAndVerify(tabs, "Home");
    const parked = page.getByTestId("phone-parked-decision-undo");
    await parked.waitFor();
    const parkedText = await page.getByTestId("phone-parked-decision-undo-msg").textContent();
    assert.match(parkedText, /in \ds/);
    assert.ok(parkedText.includes("Ship it"), `expected answer in parked strip: ${parkedText}`);
    assert.ok(parkedText.includes("Ship the new HUD layout?"), `expected question in parked strip: ${parkedText}`);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 640 });
      await page.waitForTimeout(60);
      const shortFit = await page.evaluate(() => {
        const vw = innerWidth;
        const btn = document.querySelector('[data-testid="phone-parked-decision-undo-btn"]')?.getBoundingClientRect();
        const ansEl = document.querySelector(".shell-v2-phone-undo-ans");
        const askEl = document.querySelector(".shell-v2-phone-undo-ask");
        return {
          overflow: document.documentElement.scrollWidth > vw,
          undoVisible: Boolean(btn && btn.width > 0 && btn.right <= vw + 1),
          ansText: ansEl?.textContent ?? "",
          ansCut: Boolean(ansEl && ansEl.scrollWidth > ansEl.clientWidth + 1),
          askVisible: Boolean(askEl && askEl.getBoundingClientRect().width > 0 && askEl.getBoundingClientRect().right <= vw + 1),
          askCut: Boolean(askEl && askEl.scrollWidth > askEl.clientWidth + 1),
        };
      });
      assert.equal(shortFit.overflow, false, `short answer overflow at ${width}`);
      assert.equal(shortFit.undoVisible, true, `Undo hidden at ${width}`);
      assert.equal(shortFit.ansText, "\"Ship it\"", `unexpected ansText at ${width}: ${shortFit.ansText}`);
      assert.equal(shortFit.ansCut, false, `short answer cut at ${width}`);
      assert.equal(shortFit.askVisible, true, `ask hidden at ${width}`);
      if (width === 320) assert.equal(shortFit.askCut, true, "question should shorten first at 320px");
      if (process.env.UNDO_SHOTS) {
        const { mkdirSync } = await import("node:fs");
        const { join } = await import("node:path");
        mkdirSync(process.env.UNDO_SHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.UNDO_SHOTS, `undo-short-${width}.png`) });
      }
    }
    await page.setViewportSize({ width: 360, height: 640 });
    await page.getByTestId("phone-parked-decision-undo-btn").tap();
    await parked.waitFor({ state: "detached" });

    // 2. Long answer + long question ellipsizes without hiding countdown, Undo, or Send now at 320px, 360px, and 390px.
    await pickAndVerify(tabs, "Needs you");
    await page.getByTestId("decide-mock-q-ny-u2").tap();
    await page.getByTestId("boring-decision-input-ny-u2").fill(longReply);
    await page.getByTestId("decide-mock-reply-send-ny-u2").tap();
    await undoMsg.waitFor();
    const needsFit = await page.evaluate(() => {
      const vw = innerWidth;
      const undo = document.querySelector('[data-testid="boring-decision-undo-btn"]')?.getBoundingClientRect();
      const sendNow = document.querySelector('[data-testid="boring-decision-send-now-btn"]')?.getBoundingClientRect();
      const msg = document.querySelector('[data-testid="boring-decision-undo-msg"]');
      const askEl = msg?.querySelector(".boring-decision-undo-ask");
      const tailEl = msg?.querySelector(".boring-decision-undo-fix:last-child");
      const tr = tailEl?.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth > vw,
        tailVisible: Boolean(tr && tr.width > 0 && tr.right <= vw + 1),
        undoVisible: Boolean(undo && undo.width > 0 && undo.right <= vw + 1),
        sendNowVisible: Boolean(sendNow && sendNow.width > 0 && sendNow.right <= vw + 1),
        ellipsized: Boolean(askEl && getComputedStyle(askEl).textOverflow === "ellipsis" && askEl.scrollWidth > askEl.clientWidth),
      };
    });
    assert.deepEqual(needsFit, { overflow: false, tailVisible: true, undoVisible: true, sendNowVisible: true, ellipsized: true });

    await pickAndVerify(tabs, "Home");
    await parked.waitFor();
    for (const width of [320, 360, 390]) {
      await page.setViewportSize({ width, height: 640 });
      await page.waitForTimeout(60);
      const parkedFit = await page.evaluate(() => {
        const vw = innerWidth;
        const btn = document.querySelector('[data-testid="phone-parked-decision-undo-btn"]')?.getBoundingClientRect();
        const head = document.querySelector(".shell-v2-phone-undo-head")?.getBoundingClientRect();
        const ansEl = document.querySelector(".shell-v2-phone-undo-ans");
        const askEl = document.querySelector(".shell-v2-phone-undo-ask");
        const ar = askEl?.getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth > vw,
          headVisible: Boolean(head && head.width > 0 && head.right <= vw + 1),
          undoVisible: Boolean(btn && btn.width > 0 && btn.right <= vw + 1),
          ansEllipsized: Boolean(ansEl && getComputedStyle(ansEl).textOverflow === "ellipsis" && ansEl.scrollWidth > ansEl.clientWidth),
          askVisible: Boolean(ar && ar.width > 0 && ar.right <= vw + 1),
          ellipsized: Boolean(askEl && getComputedStyle(askEl).textOverflow === "ellipsis" && askEl.scrollWidth > askEl.clientWidth),
        };
      });
      assert.deepEqual(parkedFit, { overflow: false, headVisible: true, undoVisible: true, ansEllipsized: true, askVisible: true, ellipsized: true }, `long answer fit at ${width}`);
      if (process.env.UNDO_SHOTS && width === 320) {
        const { mkdirSync } = await import("node:fs");
        const { join } = await import("node:path");
        mkdirSync(process.env.UNDO_SHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.UNDO_SHOTS, "undo-long-320.png") });
      }
    }
    await page.getByTestId("phone-parked-decision-undo-btn").tap();
    await parked.waitFor({ state: "detached" });
    await page.close();

    // 3. Multiple answers show count + chosen answers (batch Send bar on classic skin).
    const multi = await openPage({
      url: `${baseUrl}/?team=alpha`,
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.shell", "v2");`,
      contextOptions: { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36" },
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: decisions } })],
        ["**/__vibesquad/decisions/answer", route => {
          posts.push(route.request().postDataJSON());
          return route.fulfill({ json: { ok: true, results: [] } });
        }],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } })],
      ],
    });
    const mPage = multi.page;
    const mTabs = mPage.getByRole("tablist", { name: "Cockpit", exact: true });
    await mTabs.waitFor();
    await pickAndVerify(mTabs, "Needs you");
    await mPage.getByTestId("boring-decision-lean-ny-u1").tap();
    await mPage.getByTestId("boring-decision-input-ny-u2").fill("Ship after playtest");
    await mPage.getByTestId("boring-decision-send-btn").tap();
    const mUndo = mPage.getByTestId("boring-decision-undo-msg");
    await mUndo.waitFor();
    const multiText = await mUndo.textContent();
    assert.match(multiText, /Sending 2 answers in \ds/);
    assert.ok(multiText.includes("Ship it"), `expected first chosen answer in multi-answer strip: ${multiText}`);
    assert.ok(multiText.includes("Ship after playtest"), `expected second chosen answer in multi-answer strip: ${multiText}`);
    assert.ok(!multiText.includes("Ship the new HUD layout?"), `expected answers, not question, in multi-answer strip: ${multiText}`);
    for (const width of [320, 360, 390]) {
      await mPage.setViewportSize({ width, height: 640 });
      await mPage.waitForTimeout(60);
      const needsMultiFit = await mPage.evaluate(() => {
        const vw = innerWidth;
        const bar = document.querySelector('[data-testid="boring-decision-bar"]')?.getBoundingClientRect();
        const msg = document.querySelector('[data-testid="boring-decision-undo-msg"]');
        const headEl = msg?.querySelector(".boring-decision-undo-head");
        const sepEl = msg?.querySelector(".boring-decision-undo-sep");
        const ansEl = msg?.querySelector(".boring-decision-undo-ans");
        const headRect = headEl?.getBoundingClientRect();
        const ansRect = ansEl?.getBoundingClientRect();
        const items = [...(ansEl?.querySelectorAll(".boring-decision-undo-ans-item") ?? [])].map((el) => {
          const r = el.getBoundingClientRect();
          return {
            text: el.textContent ?? "",
            visible: r.width > 0 && r.height > 0 && r.right <= vw + 1 && Boolean(bar && r.right <= bar.right + 1) && Boolean(ansRect && r.right <= ansRect.right + 1),
            clipped: el.scrollWidth > el.clientWidth + 1,
          };
        });
        return {
          overflow: document.documentElement.scrollWidth > vw,
          stacked: Boolean(headRect && ansRect && ansRect.top >= headRect.bottom - 1),
          sepHidden: Boolean(sepEl && getComputedStyle(sepEl).display === "none"),
          headClipped: Boolean(!headEl || !bar || !headRect || headEl.scrollWidth > headEl.clientWidth + 1 || headRect.right > bar.right + 1),
          ansClipped: Boolean(!ansEl || !bar || !ansRect || ansEl.scrollWidth > ansEl.clientWidth + 1 || ansRect.right > bar.right + 1),
          items,
        };
      });
      assert.equal(needsMultiFit.overflow, false, `Needs you multi-answer Undo overflowed at ${width}px`);
      assert.equal(needsMultiFit.stacked, true, `Needs you multi-answer Undo head/answers not stacked at ${width}px`);
      assert.equal(needsMultiFit.sepHidden, true, `Needs you multi-answer Undo separator should hide when stacked at ${width}px`);
      assert.equal(needsMultiFit.headClipped, false, `Needs you multi-answer Undo head clipped at ${width}px`);
      assert.equal(needsMultiFit.ansClipped, false, `Needs you multi-answer Undo answer line clipped at ${width}px`);
      assert.equal(needsMultiFit.items.length, 2, `expected 2 answer items at ${width}px`);
      assert.deepEqual(
        needsMultiFit.items.map((i) => ({ text: i.text, visible: i.visible, clipped: i.clipped })),
        [
          { text: "Ship it, ", visible: true, clipped: false },
          { text: "Ship after playtest", visible: true, clipped: false },
        ],
        `both answer names must be fully visible without clipping at ${width}px`,
      );
      if (process.env.UNDO_SHOTS) {
        const { mkdirSync } = await import("node:fs");
        const { join } = await import("node:path");
        mkdirSync(process.env.UNDO_SHOTS, { recursive: true });
        await mPage.screenshot({ path: join(process.env.UNDO_SHOTS, `undo-multi-needs-${width}.png`) });
      }
    }
    await mPage.setViewportSize({ width: 360, height: 640 });
    await pickAndVerify(mTabs, "Home");
    const mParked = mPage.getByTestId("phone-parked-decision-undo");
    await mParked.waitFor();
    const multiParked = await mPage.getByTestId("phone-parked-decision-undo-msg").textContent();
    assert.match(multiParked, /Sending 2 answers in \ds/);
    assert.ok(multiParked.includes("Ship it, Ship after playtest"), `expected chosen answers in multi parked strip: ${multiParked}`);
    assert.ok(!multiParked.includes("First:"), `did not expect First: prefix in multi parked strip: ${multiParked}`);
    await mPage.setViewportSize({ width: 320, height: 640 });
    await mPage.waitForTimeout(60);
    const multiOverflow = await mPage.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    assert.equal(multiOverflow, false, "multi-answer parked strip overflowed at 320px");
    await mPage.getByTestId("phone-parked-decision-undo-btn").tap();
    assert.equal(posts.length, 0);
    await mPage.close();
  });
});

test("360x640 phone decision send failure and closed-elsewhere while on Home show once in AnswerNoticeDock and keep failed draft open", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const registry = {
      folders: [],
      teams: [{ id: "alpha", name: "Alpha Game", color: "#9b72e8", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }] }],
    };
    for (const mode of ["failed", "already"]) {
      let items = [
        { id: "ny-fail-1", kind: "yesno", source: "log", ask: "Ship the failed ask?", decides: "Tests failure dock.", lean: "Yes", alts: ["No"], squad: "alpha", lane: "hub", ts: Date.now() - 60_000, structured: true },
      ];
      let answerCalls = 0;
      const { page } = await openPage({
        url: `${baseUrl}/?team=alpha`,
        initScript: `localStorage.setItem("vs.vibePicked", "1");`,
        contextOptions: { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36" },
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: registry })],
          ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
          ["**/__vibesquad/decisions/answer", route => {
            answerCalls++;
            const body = route.request().postDataJSON();
            if (mode === "failed") {
              return route.fulfill({
                json: { ok: false, results: body.answers.map(a => ({ id: a.id, choice: a.choice, status: "failed", error: "delivery failed" })) },
              });
            }
            items = [];
            return route.fulfill({
              json: { ok: true, results: body.answers.map(a => ({ id: a.id, choice: a.choice, status: "rejected", already: true, error: "already answered" })) },
            });
          }],
          ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
          ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } })],
        ],
      });
      const tabs = page.getByRole("tablist", { name: "Cockpit", exact: true });
      await tabs.waitFor();
      await pickAndVerify(tabs, "Needs you");
      await page.getByTestId("boring-decision-lean-ny-fail-1").waitFor();
      await page.clock.install();
      if (mode === "failed") {
        await page.getByTestId("boring-decision-input-ny-fail-1").fill("Keep this draft");
        await page.getByTestId("decide-mock-reply-send-ny-fail-1").tap();
      } else {
        await page.getByTestId("boring-decision-lean-ny-fail-1").tap();
      }
      await page.getByTestId("boring-decision-undo-msg").waitFor();
      await pickAndVerify(tabs, "Home");
      await page.getByTestId("phone-home").waitFor();
      await page.getByTestId("phone-parked-decision-undo").waitFor();

      await page.clock.fastForward(6_000);
      const dock = page.getByTestId("answer-notice-dock");
      await dock.waitFor({ timeout: 5_000 });
      assert.equal(answerCalls, 1);
      assert.equal(await page.getByTestId("phone-parked-decision-undo").count(), 0);
      const notice = page.getByTestId("answer-notice-ny-fail-1");
      assert.equal(await notice.count(), 1, `${mode}: notice must appear once on Home`);
      const text = await notice.textContent();
      assert.ok(text.includes("Ship the failed ask?"), `${mode}: notice names ask: ${text}`);
      if (mode === "failed") {
        assert.match(text, /Not sent \(delivery failed\), kept as a draft/);
      } else {
        assert.match(text, /Not sent, already answered/);
      }

      // Switch back to Needs you: shown once (no duplicate banner), and for failed the draft and ask remain open.
      await pickAndVerify(tabs, "Needs you");
      assert.equal(await page.getByTestId("answer-notice-ny-fail-1").count(), 1, `${mode}: notice shown once on Needs`);
      assert.equal(await page.getByTestId("boring-decision-banner").count(), 0, `${mode}: no duplicate banner`);
      if (mode === "failed") {
        const input = page.getByTestId("boring-decision-input-ny-fail-1");
        await input.waitFor();
        assert.equal(await input.inputValue(), "Keep this draft", "failed draft must remain after returning to Needs");
      }
      await page.close();
    }
  });
});

test("360x640 leaving Needs you during refreshDecisions after a failed or partly failed send shows the failure notice once with no duplicate banner", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const registry = {
      folders: [],
      teams: [{ id: "alpha", name: "Alpha Game", color: "#9b72e8", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }] }],
    };
    for (const mode of ["failed", "partial"]) {
      const items = mode === "failed"
        ? [{ id: "ny-rfail-1", kind: "yesno", source: "log", ask: "Ship while refreshing?", decides: "Tests flip during refresh.", lean: "Yes", alts: ["No"], squad: "alpha", lane: "hub", ts: Date.now() - 60_000, structured: true }]
        : [
            { id: "ny-rfail-1", kind: "yesno", source: "log", ask: "Ship while refreshing?", decides: "Fails in partial batch.", lean: "Yes", alts: ["No"], squad: "alpha", lane: "hub", ts: Date.now() - 60_000, structured: true },
            { id: "ny-rfail-2", kind: "yesno", source: "log", ask: "Keep the other answer?", decides: "Delivers in partial batch.", lean: "Yes", alts: ["No"], squad: "alpha", lane: "hub", ts: Date.now() - 50_000, structured: true },
          ];
      let afterAnswer = false;
      let refreshStarted = false;
      let releaseRefresh = () => {};
      let answerCalls = 0;
      const { page } = await openPage({
        url: `${baseUrl}/?team=alpha`,
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.shell", "v2");`,
        contextOptions: { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36" },
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: registry })],
          ["**/__vibesquad/decisions", async route => {
            if (afterAnswer && !refreshStarted) {
              refreshStarted = true;
              await new Promise(resolve => { releaseRefresh = resolve; });
            }
            return route.fulfill({ json: { items } });
          }],
          ["**/__vibesquad/decisions/answer", route => {
            answerCalls++;
            afterAnswer = true;
            const body = route.request().postDataJSON();
            const results = body.answers.map(a => (
              a.id === "ny-rfail-1"
                ? { id: a.id, choice: a.choice, status: "failed", error: "delivery failed" }
                : { id: a.id, choice: a.choice, status: "delivered" }
            ));
            return route.fulfill({ json: { ok: false, results } });
          }],
          ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
          ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } })],
        ],
      });
      const tabs = page.getByRole("tablist", { name: "Cockpit", exact: true });
      await tabs.waitFor();
      await pickAndVerify(tabs, "Needs you");
      await page.getByTestId("boring-decision-input-ny-rfail-1").waitFor();
      await page.getByTestId("boring-decision-input-ny-rfail-1").fill("Draft kept during refresh");
      if (mode === "partial") {
        await page.getByTestId("boring-decision-lean-ny-rfail-2").tap();
      }
      await page.getByTestId("boring-decision-send-btn").tap();
      await page.getByTestId("boring-decision-send-now-btn").tap();

      for (let i = 0; i < 100 && !refreshStarted; i++) await page.waitForTimeout(20);
      assert.equal(refreshStarted, true, `${mode}: refreshDecisions should be in flight`);

      // User leaves Needs you while refreshDecisions() is still awaiting.
      await pickAndVerify(tabs, "Home");
      await page.getByTestId("phone-home").waitFor();

      releaseRefresh();
      const dock = page.getByTestId("answer-notice-dock");
      await dock.waitFor({ timeout: 5_000 });
      assert.equal(answerCalls, 1);
      const notice = page.getByTestId("answer-notice-ny-rfail-1");
      assert.equal(await notice.count(), 1, `${mode}: failure notice must appear exactly once`);
      assert.match(await notice.textContent(), /Not sent \(delivery failed\), kept as a draft/);
      assert.match(await notice.textContent(), /Ship while refreshing\?/);

      // Returning to Needs you keeps exactly one notice and no duplicate banner.
      await pickAndVerify(tabs, "Needs you");
      assert.equal(await page.getByTestId("answer-notice-ny-rfail-1").count(), 1, `${mode}: still exactly one notice on Needs`);
      assert.equal(await page.getByTestId("boring-decision-banner").count(), 0, `${mode}: no duplicate banner after flipping`);
      assert.equal(await page.getByTestId("boring-decision-input-ny-rfail-1").inputValue(), "Draft kept during refresh");
      await page.close();
    }
  });
});

test("320px phone approval countdown uses proposal title and falls back to plain words, never raw id", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const tc of [
      { id: "prop-d5title1", title: "Preview build", expect: /Approving “Preview build” in 8s\./ },
      { id: "prop-d5blank1", title: "   ", expect: /Approving this proposal in 8s\./ },
    ]) {
      const proposal = { id: tc.id, title: tc.title, status: "open", revision: 2, targetSha: "d".repeat(40),
        promise: { kind: "deliver", direction: "Deploy", spendingLimit: { maxUsd: 5 } } };
      const item = { proposal, laneId: "vibesquad", authorizationState: "none" };
      const { page } = await openPage({
        url: `${baseUrl}/?demo=1&focus=1`, defaultTimeout: 8_000,
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");`,
        contextOptions: { viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36" },
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
          ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
          ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } })],
          ["**/__vibesquad/proposals/find?*", route => {
            const query = new URL(route.request().url()).searchParams;
            const items = query.get("teamId") === "vibesquad" ? [item] : [];
            return route.fulfill({ json: { ok: true, ...(query.has("pending") ? { items } : item) } });
          }],
        ],
      });
      const tabs = page.getByRole("tablist", { name: "Cockpit", exact: true });
      await tabs.waitFor();
      await pickAndVerify(tabs, "Needs you");
      const track = page.getByTestId("phone-action-slide");
      await track.waitFor();
      await page.clock.install();
      await slide(page, track, 1);
      const waitEl = page.getByTestId("proposal-apply-wait");
      await waitEl.waitFor();
      const text = await waitEl.innerText();
      assert.match(text, tc.expect);
      assert.ok(!text.includes(tc.id), `approval countdown must not show raw id ${tc.id}: ${text}`);
      await page.getByTestId("proposal-apply-undo").tap();
      await page.close();
    }
  });
});
