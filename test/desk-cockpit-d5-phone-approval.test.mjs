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
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: endX, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

test("320px Android Shell v2 approval slides, survives tab switches, undoes and rechecks the reviewed revision", { skip }, async t => {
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
    const pick = name => tabs.getByRole("tab", { name, exact: name !== "Needs you" }).tap();
    await tabs.waitFor();
    assert.equal(await cockpit.getAttribute("data-android"), "true");
    assert.ok(await cockpit.locator(".phone-bar").evaluate(el => parseFloat(getComputedStyle(el).paddingTop) >= 36));
    // proposals/find returns 503 above while proposalsUnavailable=true, so Needs you shows the unknown marker "—".
    const tabLabels = (await tabs.getByRole("tab").allTextContents()).map(label => label.replace(/\s*\d+$/, ""));
    assert.deepEqual(tabLabels, ["Home", "Chat", "Try", "Needs you—"]);
    assert.equal(await tabs.evaluate(el => el.getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth), true);
    await pick("Try");
    await page.getByTestId("phone-try-card").getByText("Test preview").waitFor();
    await pick("Home");
    await page.getByTestId("phone-home").waitFor();
    await page.getByText("Open chat", { exact: true }).waitFor();
    await pick("Chat");
    assert.equal(await page.getByRole("tablist", { name: "Chats" }).count(), 0);
    await page.locator('.phone-cockpit[data-surface="overlord"]').waitFor();
    await pick("Needs you");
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
    await pick("Try");
    assert.equal(await undo.isVisible(), true);
    assert.equal(await undo.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const tabs = document.querySelector(".shell-v2-phone-tabs").getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return rect.right <= innerWidth && rect.bottom < tabs.top && el.contains(hit);
    }), true);
    await undo.tap();
    await page.clock.fastForward(8_100);
    assert.deepEqual(writes, []);

    await pick("Needs you");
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
