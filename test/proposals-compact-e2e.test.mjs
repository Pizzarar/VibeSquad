import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const timestamp = "2026-12-16T00:00:00.000Z";
const baseProposal = {
  summary: "Full proposal details and actions.", status: "open", revision: 1,
  author: { kind: "owner", id: "owner" }, createdAt: timestamp, updatedAt: timestamp,
  comparisons: [], assumptions: [], dissents: [], refs: [],
};
const eligible = {
  ...baseProposal, id: "eligible", title: "Eligible promise", authorizationState: "none",
  promise: { kind: "explore", curiosity: "Will this help?", experiment: "Try it", spendingLimit: { maxUnits: 1 } },
};
const authorized = {
  ...baseProposal, id: "authorized", title: "Authorized promise", authorizationState: "authorized",
  promise: { kind: "explore", curiosity: "Will this help?", experiment: "Try it", spendingLimit: { maxUnits: 1 } },
  buildAuthorization: { revision: 1, authorizedAt: timestamp, authorizedBy: { kind: "owner", id: "owner" } },
};
const registry = {
  teams: [{ id: "studio", name: "Studio", color: "#58a6ff", paths: [], lanes: [
    { id: "studio", name: "Hub", hub: true }, { id: "design", name: "Design", code: "des" },
  ] }],
  folders: [],
};

async function api(route, state) {
  const req = route.request();
  const { pathname, searchParams } = new URL(req.url());
  if (pathname === "/api/teams") return route.fulfill({ json: registry });
  if (pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, localAccess: state.access } });
  if (pathname === "/__vibesquad/proposals" && req.method() === "GET") {
    assert.equal(searchParams.has("scope"), false);
    return route.fulfill({ json: { ok: true, proposals: state.proposals, stage: state.stage } });
  }
  if (pathname === "/__vibesquad/lessons") return route.fulfill({ json: { ok: true, lessons: [] } });
  if (pathname === "/__vibesquad/brainstorm-summary") {
    return route.fulfill({ json: { ok: true, content: "", path: "docs/brainstorm/design.md" } });
  }
  if (pathname === "/__vibesquad/proposals/authorize" || pathname === "/__vibesquad/proposals/revoke-authorization") {
    state.authorizationWrites.push(pathname);
  }
  return route.fulfill({ status: 404, json: { ok: false, error: "Not mocked" } });
}

async function openProposals(page, initialView) {
  await page.evaluate((view) => window.dispatchEvent(new CustomEvent("vs:open-brief", {
    detail: { squadId: "studio", laneId: "design", laneName: "Design", ...(view ? { initialView: view } : {}) },
  })), initialView);
  if (!initialView) {
    const brief = page.getByRole("dialog", { name: "Brief · Design", exact: true });
    await brief.getByRole("button", { name: "Proposals", exact: true }).click();
  }
  const dialog = page.getByRole("dialog", { name: "Proposals · Design", exact: true });
  const view = dialog.locator('section[aria-label="Proposals"]');
  const mode = initialView === "all" ? "All" : initialView === "authorized" ? "Authorized" : "Compact";
  await view.getByRole("button", { name: mode, exact: true, pressed: true }).waitFor();
  await view.locator("p").filter({ hasText: /^Stage / }).waitFor();
  return view;
}

function row(view, title) {
  return view.locator("article").filter({ hasText: title });
}

function disclosure(proposalRow) {
  return proposalRow.getByRole("button", { name: /^(?:Show|Hide) details$/, exact: true });
}

function fullSummary(scope) {
  return scope.locator("p").filter({ hasText: baseProposal.summary });
}

for (const theme of ["dark", "light"]) {
  test(`Compact Proposals keep details and owner actions accessible in ${theme}`, { skip }, async t => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 240_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const openStatePage = async state => {
        const { page, context } = await openPage({
          url: baseUrl + "/?team=studio",
          routes: null,
          routeHandlers: [[/\/(api|__vibesquad)\//, route => api(route, state)]],
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
          initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
          defaultTimeout: 8_000,
        });
        await page.locator('html[data-vibe="boring"]').waitFor();
        await page.getByRole("button", { name: "Projects", exact: true }).waitFor();
        assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
        return { page, context };
      };

      const ownerState = { access: "owner", proposals: [eligible, authorized], stage: "authorized", authorizationWrites: [] };
      const { page, context } = await openStatePage(ownerState);
      const view = await openProposals(page);
      const eligibleRow = row(view, eligible.title);
      const authorizedRow = row(view, authorized.title);
      const eligibleToggle = disclosure(eligibleRow);
      const authorizedToggle = disclosure(authorizedRow);
      assert.equal(await view.getByRole("button", { name: "Compact", exact: true }).getAttribute("aria-pressed"), "true");
      assert.equal(await view.locator("article").count(), 2);
      for (const [proposalRow, toggle] of [[eligibleRow, eligibleToggle], [authorizedRow, authorizedToggle]]) {
        assert.equal(await toggle.getAttribute("aria-expanded"), "false");
        assert.equal(await fullSummary(proposalRow).count(), 0);
      }

      const add = view.getByRole("button", { name: "Add proposal", exact: true });
      assert.equal(await add.isEnabled(), true);
      await add.click();
      let editor = view.getByRole("form", { name: "Edit proposal", exact: true });
      await editor.getByLabel(/^Title/).fill("Unsaved new proposal");
      await eligibleToggle.focus();
      await page.keyboard.press("Enter");
      assert.equal(await eligibleToggle.getAttribute("aria-expanded"), "true");
      assert.equal(await authorizedToggle.getAttribute("aria-expanded"), "false");
      assert.equal(await editor.getByLabel(/^Title/).inputValue(), "Unsaved new proposal");
      await editor.getByRole("button", { name: "Cancel edit", exact: true }).click();
      await fullSummary(eligibleRow).waitFor();

      const edit = eligibleRow.getByRole("button", { name: "Edit proposal", exact: true });
      assert.equal(await edit.isEnabled(), true);
      await edit.click();
      editor = view.getByRole("form", { name: "Edit proposal", exact: true });
      await editor.getByLabel(/^Title/).fill("Unsaved proposal revision");
      await authorizedToggle.focus();
      await page.keyboard.press("Enter");
      assert.equal(await authorizedToggle.getAttribute("aria-expanded"), "true");
      assert.equal(await editor.getByLabel(/^Title/).inputValue(), "Unsaved proposal revision");
      await eligibleToggle.click();
      assert.equal(await eligibleToggle.getAttribute("aria-expanded"), "false");
      assert.equal(await fullSummary(eligibleRow).count(), 0);
      assert.equal(await editor.getByLabel(/^Title/).inputValue(), "Unsaved proposal revision");
      await editor.getByRole("button", { name: "Cancel edit", exact: true }).click();

      await eligibleToggle.click();
      const authorize = eligibleRow.getByRole("button", { name: "Authorize build (rev 1)", exact: true });
      const revoke = eligibleRow.getByRole("button", { name: "Revoke", exact: true });
      assert.equal(await authorize.isEnabled(), true);
      assert.equal(await revoke.isEnabled(), false);
      assert.equal(await authorizedRow.getByRole("button", { name: "Authorize build (rev 1)", exact: true }).isEnabled(), false);
      assert.equal(await authorizedRow.getByRole("button", { name: "Revoke", exact: true }).isEnabled(), true);
      await authorizedToggle.click();
      assert.equal(await authorizedToggle.getAttribute("aria-expanded"), "false");
      assert.equal(await fullSummary(authorizedRow).count(), 0);
      assert.deepEqual(ownerState.authorizationWrites, []);

      const all = await openProposals(page, "all");
      assert.equal(await all.getByRole("button", { name: "All", exact: true }).getAttribute("aria-pressed"), "true");
      assert.equal(await all.getByRole("button", { name: /^(?:Show|Hide) details$/ }).count(), 0);
      assert.equal(await fullSummary(all).count(), 2);
      const authorizedView = await openProposals(page, "authorized");
      assert.equal(await authorizedView.getByRole("button", { name: "Authorized", exact: true }).getAttribute("aria-pressed"), "true");
      assert.equal(await authorizedView.locator("article").count(), 1);
      await fullSummary(row(authorizedView, authorized.title)).waitFor();
      assert.deepEqual(ownerState.authorizationWrites, []);
      await context.close();

      const emptyState = { access: "owner", proposals: [], stage: "captured", authorizationWrites: [] };
      const { page: emptyPage, context: emptyContext } = await openStatePage(emptyState);
      const emptyView = await openProposals(emptyPage);
      assert.equal(await emptyView.locator("article").count(), 0);
      assert.equal(await emptyView.locator("p.muted").textContent(), "No proposals yet.");
      const emptyAdd = emptyView.getByRole("button", { name: "Add proposal", exact: true });
      assert.equal(await emptyAdd.isEnabled(), true);
      await emptyAdd.click();
      await emptyView.getByRole("form", { name: "Edit proposal", exact: true }).getByText("Add proposal", { exact: true }).waitFor();
      await emptyContext.close();

      const guestState = { access: "read-only", proposals: [eligible, authorized], stage: "authorized", authorizationWrites: [] };
      const { page: guestPage, context: guestContext } = await openStatePage(guestState);
      await guestPage.getByTestId("read-only-banner").waitFor();
      const guestView = await openProposals(guestPage);
      const guestEligible = row(guestView, eligible.title);
      await disclosure(guestEligible).click();
      await guestEligible.getByRole("button", { name: "Edit proposal", exact: true }).waitFor();
      await disclosure(row(guestView, authorized.title)).click();
      assert.equal(await guestView.getByRole("button", { name: /^Authorize build/ }).count(), 0);
      assert.equal(await guestView.getByRole("button", { name: "Revoke", exact: true }).count(), 0);
      assert.equal(await guestView.getByRole("button", { name: "Since last read", exact: true }).count(), 0);
      assert.deepEqual(guestState.authorizationWrites, []);
      await guestContext.close();
    });
  });
}

for (const width of [1920, 320]) {
  test(`Desk Proposals keep same-ID lane rows and actions independent at ${width}px`, { skip }, async t => {
    const hub = { ...eligible, laneId: "studio", title: "Hub promise" };
    let feature = { ...eligible, laneId: "design", title: "Design promise" };
    const stale = { ...eligible, id: "stale", laneId: "retired", title: "Retired lane promise" };
    const writes = [];
    let failEdit = true;
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page, context } = await openPage({
        url: baseUrl + "/?team=studio&focus=needs-you",
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, async route => {
          const req = route.request();
          const url = new URL(req.url());
          const path = url.pathname;
          if (path === "/__vibesquad/proposals" && req.method() === "GET") {
            assert.equal(url.searchParams.get("lane"), "studio");
            assert.equal(url.searchParams.get("team"), "studio");
            assert.equal(url.searchParams.get("scope"), "team");
            return route.fulfill({ json: { ok: true, scope: "team", teamId: "studio", laneId: "studio", proposals: [hub, stale, { ...feature, authorizationState: feature.buildAuthorization?.revokedAt ? "revoked" : feature.buildAuthorization ? "authorized" : "none" }] } });
          }
          if (path.startsWith("/__vibesquad/proposals") && req.method() === "POST") {
            const body = req.postDataJSON();
            writes.push({ path, body });
            if (path.endsWith("/authorize")) feature = { ...feature, buildAuthorization: authorized.buildAuthorization };
            else if (path.endsWith("/revoke-authorization")) feature = {
              ...feature, buildAuthorization: { ...feature.buildAuthorization, revokedAt: timestamp },
            };
            else if (failEdit) {
              failEdit = false;
              return route.fulfill({ status: 409, json: { ok: false, error: "Save conflict" } });
            } else feature = { ...feature, ...body.patch, revision: 2 };
            const { laneId, authorizationState, ...record } = feature;
            return route.fulfill({ json: { ok: true, doc: { laneId, proposals: [record] } } });
          }
          return api(route, { access: "owner" });
        }]],
        contextOptions: { viewport: { width, height: width === 320 ? 740 : 1080 } },
        initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1")',
      });
      const insets = width === 320 ? { top: 24, right: 8, bottom: 20, left: 8 } : { top: 0, right: 0, bottom: 0, left: 0 };
      if (width === 320) {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
      }
      await page.locator('html[data-vibe="boring"]').waitFor();
      const openDesk = async () => {
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:open-brief", {
          detail: { squadId: "studio", laneId: "studio", laneName: "Desk" },
        })));
        await page.getByRole("dialog", { name: "Brief · Desk" }).getByRole("button", { name: "Proposals", exact: true }).click();
      };
      await openDesk();
      const dialog = page.getByRole("dialog", { name: "Proposals · Desk" });
      const hubRow = row(dialog, hub.title);
      const featureRow = row(dialog, feature.title);
      await hubRow.getByText("Lane · Desk", { exact: true }).waitFor();
      await featureRow.getByText("Lane · Design", { exact: true }).waitFor();
      await row(dialog, stale.title).getByText("Lane · retired", { exact: true }).waitFor();
      const bounds = await dialog.boundingBox();
      assert.ok(bounds.x >= insets.left && bounds.x + bounds.width <= width - insets.right);
      assert.ok(bounds.y >= insets.top && bounds.y + bounds.height <= page.viewportSize().height - insets.bottom);
      await disclosure(featureRow).click();
      assert.equal(await disclosure(hubRow).getAttribute("aria-expanded"), "false");
      const authorize = featureRow.getByRole("button", { name: "Authorize build (rev 1)" });
      await authorize.evaluate(button => { button.click(); button.click(); });
      const revoke = featureRow.getByRole("button", { name: "Revoke", exact: true });
      await revoke.click();
      await featureRow.getByText("Revoked", { exact: true }).waitFor();
      await featureRow.getByRole("button", { name: "Edit proposal", exact: true }).click();
      const editor = featureRow.getByRole("form", { name: "Edit proposal" });
      await editor.getByLabel(/^Title/).fill("Updated design promise");
      const save = editor.getByRole("button", { name: "Save changes" });
      await save.click();
      await dialog.getByText("Save conflict", { exact: true }).waitFor();
      assert.equal(await editor.getByLabel(/^Title/).inputValue(), "Updated design promise");
      await save.click();
      await row(dialog, "Updated design promise").waitFor();
      await hubRow.waitFor();
      assert.deepEqual(writes.map(({ path, body }) => [path.split("/").at(-1), body.lane, body.team, body.proposalId]), [
        ["authorize", "design", "studio", eligible.id], ["revoke-authorization", "design", "studio", eligible.id],
        ["proposals", "design", "studio", eligible.id], ["proposals", "design", "studio", eligible.id],
      ]);
      await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
      await dialog.waitFor({ state: "hidden" });
      await openDesk();
      await row(dialog, "Updated design promise").waitFor();
      await hubRow.waitFor();
    });
  });
}
