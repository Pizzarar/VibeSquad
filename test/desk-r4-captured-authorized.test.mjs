import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { applyToProposal, assertAuthorizedPromise, authorizeProposalBuild, readLaneProposals, revokeProposalBuild, setProposalPromise, upsertProposal } from "../server/proposals.mjs";
import { laneStageBadges } from "../src/laneStage.ts";
import { directionServer, team } from "./helpers/desk-direction.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

const stagePath = "/__vibesquad/proposals/stages";
const findPath = "/__vibesquad/proposals/find";
const exampleTeamsDoc = JSON.parse(readFileSync(join(import.meta.dirname, "..", "teams.example.json"), "utf8"));
const exampleTeamIds = new Set(exampleTeamsDoc.teams.map(t => t.id.toLowerCase()));
const polledTeamIds = calls => calls
  .filter(([, path]) => path === findPath)
  .map(([, , query]) => new URLSearchParams(query).get("teamId")?.toLowerCase())
  .filter(Boolean);
const owner = { kind: "owner", id: "owner" };
const promise = {
  kind: "explore", curiosity: "Is a smaller menu quicker?", experiment: "Profile it", spendingLimit: { maxUnits: 1 },
};
const cases = [
  ["captured", [], ["Captured"]],
  ["exploring", ["none"], ["Exploring"]],
  ["authorized", ["authorized"], ["Authorized"]],
  ["exploring", ["stale"], ["Exploring", "Authorization stale"]],
  ["exploring", ["revoked"], ["Exploring", "Authorization revoked"]],
  ["authorized", ["authorized", "stale", "revoked", "none"], ["Authorized", "stale · revoked"]],
];

test("stage badges preserve the lane stage and distinguish stale and revoked authorization", () => {
  for (const [stage, authorizationStates, labels] of cases) {
    assert.deepEqual(laneStageBadges({ stage, authorizationStates }).map(badge => badge.label), labels);
  }
});

async function seedStudio(t) {
  const { home, file, base } = await directionServer(t);
  const laneIds = ["captured", "exploring", "authorized", "stale", "revoked", "corrupt", "spec", "combined"];
  writeFileSync(file, JSON.stringify({ teams: [
    { ...team, lanes: laneIds.map(id => ({ id, name: `Stage ${id}` })) },
  ] }));
  for (const lane of ["exploring", "authorized", "stale", "revoked", "corrupt"]) {
    upsertProposal(team.id, lane, { id: "menu", title: "Menu", ...(lane === "exploring" ? {} : { promise }) }, owner, home);
  }
  const input = { proposalId: "menu", revision: 1 };
  for (const lane of ["authorized", "stale", "revoked"]) {
    authorizeProposalBuild(team.id, lane, input, owner, home);
  }
  upsertProposal(team.id, "stale", { id: "menu", title: "Revised menu" }, owner, home);
  revokeProposalBuild(team.id, "revoked", input, owner, home);
  for (const id of ["current", "outdated", "withdrawn"]) {
    upsertProposal(team.id, "combined", { id, title: id, promise }, owner, home);
    authorizeProposalBuild(team.id, "combined", { proposalId: id, revision: 1 }, owner, home);
  }
  upsertProposal(team.id, "combined", { id: "outdated", title: "Revised" }, owner, home);
  revokeProposalBuild(team.id, "combined", { proposalId: "withdrawn", revision: 1 }, owner, home);
  mkdirSync(join(home, "docs", "lanes", "spec"), { recursive: true });
  writeFileSync(join(home, "docs", "lanes", "spec", "SPEC.md"), "# Existing spec");
  writeFileSync(join(home, "docs", "lanes", "corrupt", "PROPOSALS.json"), "invalid");
  return { home, base };
}

test("owner authorization requires terms, while legacy authorized captures remain readable", async (t) => {
  const { home, base } = await directionServer(t);
  const { proposal } = applyToProposal(team.id, "design", {
    sourceRef: "message:rn-111/123", text: "Try a smaller menu", kind: "explore", title: "Menu",
  }, owner, home);
  const readStage = async () => {
    const response = await fetch(base + stagePath, { headers: ownerHeaders() });
    assert.equal(response.status, 200);
    return (await response.json()).stages.studio.design;
  };
  const authorize = (revision) => authorizeProposalBuild(team.id, "design", { proposalId: proposal.id, revision }, owner, home);
  const file = join(home, "docs", "lanes", "design", "PROPOSALS.json");
  const before = readFileSync(file, "utf8");
  const response = await fetch(base + "/__vibesquad/proposals/authorize", {
    method: "POST",
    headers: { ...ownerHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ team: team.id, lane: "design", proposalId: proposal.id, revision: proposal.revision }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "PROPOSAL_PROMISE_MISSING");
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(await readStage(), { stage: "exploring", authorizationStates: ["none"], hasAuthorizedPromise: false });

  const legacy = JSON.parse(before);
  legacy.proposals[0].buildAuthorization = {
    revision: proposal.revision, authorizedBy: owner, authorizedAt: legacy.updatedAt,
  };
  writeFileSync(file, JSON.stringify(legacy));
  assert.equal(assertAuthorizedPromise(team.id, "design", proposal.id, home).reason, "promise_missing");
  assert.deepEqual(await readStage(), { stage: "exploring", authorizationStates: ["authorized"], hasAuthorizedPromise: false });
  const listed = await fetch(base + "/__vibesquad/proposals?team=studio&lane=design", { headers: ownerHeaders() });
  assert.equal(listed.status, 200);
  const { proposals } = await listed.json();
  assert.equal(proposals[0].id, proposal.id);
  assert.equal(proposals[0].authorizationState, "authorized");

  const { proposal: withTerms } = setProposalPromise(team.id, "design", proposal.id, promise, owner, home);
  assert.equal((await readStage()).hasAuthorizedPromise, false);
  authorize(withTerms.revision);
  assert.equal(assertAuthorizedPromise(team.id, "design", proposal.id, home).authorized, true);
  assert.deepEqual(await readStage(), { stage: "authorized", authorizationStates: ["authorized"], hasAuthorizedPromise: true });
});

test("studio summary agrees with the lane API and rejects writes", async (t) => {
  const { home, base } = await seedStudio(t);
  const request = (path, method = "GET", headers = ownerHeaders()) => fetch(base + path, { method, headers });
  const before = readFileSync(join(home, "docs", "lanes", "authorized", "PROPOSALS.json"), "utf8");
  const response = await request(stagePath);
  assert.equal(response.status, 200);
  const { stages } = await response.json();
  assert.deepEqual(stages, { studio: {
    captured: { stage: "captured", authorizationStates: [], hasAuthorizedPromise: false },
    exploring: { stage: "exploring", authorizationStates: ["none"], hasAuthorizedPromise: false },
    authorized: { stage: "authorized", authorizationStates: ["authorized"], hasAuthorizedPromise: true },
    stale: { stage: "exploring", authorizationStates: ["stale"], hasAuthorizedPromise: false },
    revoked: { stage: "exploring", authorizationStates: ["revoked"], hasAuthorizedPromise: false },
    spec: { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false },
    combined: { stage: "authorized", authorizationStates: ["authorized", "stale", "revoked"], hasAuthorizedPromise: true },
  } });
  for (const [lane, summary] of Object.entries(stages.studio)) {
    const reply = await request(`/__vibesquad/proposals?team=studio&lane=${lane}`);
    assert.equal(reply.status, 200);
    const doc = await reply.json();
    assert.equal(summary.stage, doc.stage);
    assert.deepEqual(summary.authorizationStates, doc.proposals.map(proposal => proposal.authorizationState));
  }
  for (const method of ["POST", "PATCH", "DELETE"]) {
    assert.equal((await request(stagePath, method)).status, 405);
  }
  assert.equal((await request(stagePath, "GET", {})).status, 403);
  assert.equal(readFileSync(join(home, "docs", "lanes", "authorized", "PROPOSALS.json"), "utf8"), before);
  assert.equal(readLaneProposals(team.id, "captured", home).proposals.length, 0);
});

test("studio summary reads legacy Inbox lanes through the proposal store", async (t) => {
  const { home, base } = await seedStudio(t);
  writeFileSync(join(home, "inbox.json"), JSON.stringify([
    { id: "idea-1", teamId: team.id, laneId: "main-game", status: "parked" },
    { id: "idea-2", teamId: team.id, laneId: "main-game", status: "parked" },
    { id: "idea-3", teamId: team.id, laneId: "corrupt", status: "parked" },
  ]));
  const readStages = async () => {
    const response = await fetch(base + stagePath, { headers: ownerHeaders() });
    assert.equal(response.status, 200);
    return (await response.json()).stages.studio;
  };
  const stages = await readStages();
  assert.deepEqual(stages["main-game"], { stage: "captured", authorizationStates: [], hasAuthorizedPromise: false });
  assert.equal(stages.corrupt, undefined);
  upsertProposal(team.id, "main-game", { id: "menu", title: "Menu" }, owner, home);
  assert.deepEqual((await readStages())["main-game"], { stage: "exploring", authorizationStates: ["none"], hasAuthorizedPromise: false });
});

test("stage summary preserves BOM-prefixed registry, inbox and proposal bytes", async (t) => {
  const { home, base } = await seedStudio(t);
  const inbox = join(home, "inbox.json");
  writeFileSync(inbox, JSON.stringify([{ id: "idea-1", teamId: team.id, laneId: "main-game", status: "parked" }]));
  const files = [join(home, "teams.json"), inbox, join(home, "docs", "lanes", "authorized", "PROPOSALS.json")];
  const before = files.map(file => {
    const bytes = Buffer.concat([Buffer.from("\uFEFF"), readFileSync(file)]);
    writeFileSync(file, bytes);
    return bytes;
  });

  const response = await fetch(base + stagePath, { headers: ownerHeaders() });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).stages.studio, {
    captured: { stage: "captured", authorizationStates: [], hasAuthorizedPromise: false },
    exploring: { stage: "exploring", authorizationStates: ["none"], hasAuthorizedPromise: false },
    authorized: { stage: "authorized", authorizationStates: ["authorized"], hasAuthorizedPromise: true },
    stale: { stage: "exploring", authorizationStates: ["stale"], hasAuthorizedPromise: false },
    revoked: { stage: "exploring", authorizationStates: ["revoked"], hasAuthorizedPromise: false },
    spec: { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false },
    combined: { stage: "authorized", authorizationStates: ["authorized", "stale", "revoked"], hasAuthorizedPromise: true },
    "main-game": { stage: "captured", authorizationStates: [], hasAuthorizedPromise: false },
  });
  for (const [index, file] of files.entries()) {
    assert.ok(readFileSync(file).equals(before[index]), `${file} bytes changed`);
  }
});

test("stage summary authenticates a paired owner without writing auth files", async (t) => {
  const { home, base } = await directionServer(t);
  const token = "paired-owner-token";
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const devices = join(home, "devices.json");
  const before = Buffer.from(`\uFEFF${JSON.stringify({ devices: [{ id: "device-1", role: "owner", tokenHash }] })}`);
  writeFileSync(devices, before);

  const response = await fetch(base + stagePath, { headers: { "x-vs-device-token": token } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).stages.studio.design, { stage: "captured", authorizationStates: [], hasAuthorizedPromise: false });
  assert.ok(readFileSync(devices).equals(before), "devices.json bytes changed");
  assert.throws(() => readFileSync(join(home, "local-token")), { code: "ENOENT" });
});

test("Inbox and Palette render real lane stages via GET in dark and light", { timeout: 120_000 + BROWSER_SLOT_WAIT_MS }, async (t) => {
  const { home, base } = await seedStudio(t);
  const laneIds = ["captured", "exploring", "authorized", "stale", "revoked", "combined"];
  writeFileSync(join(home, "inbox.json"), JSON.stringify([...laneIds, "main-game"].map((laneId, i) => ({
    id: `idea-${i + 1}`, title: `Inbox ${laneId}`, text: "Review this idea.", laneId, teamId: team.id,
    scope: "UI", status: "parked", createdAt: new Date().toISOString(),
    ...(laneId === "revoked" ? { parkedAt: new Date().toISOString() } : {}),
  }))));
  const { chromium } = resolvePlaywright({ npx: false });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      const proposalCalls = [];
      const api = async route => {
        const req = route.request();
        const { pathname, search } = new URL(req.url());
        if (pathname.startsWith("/__vibesquad/proposals")) proposalCalls.push([req.method(), pathname, search]);
        if (pathname === "/__vibesquad/health") return route.fulfill({ json: { localAccess: "owner" } });
        if (!["/api/teams", "/__vibesquad/inbox", stagePath].includes(pathname)) {
          return route.fulfill({ status: 404, json: {} });
        }
        const response = await fetch(base + pathname + search, { method: req.method(), headers: ownerHeaders() });
        return route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
      };
      const { page, context } = await openPage({
        label: theme,
        url: baseUrl + "/?team=studio",
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width: 1024, height: 768 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 8_000,
      });
      await page.getByRole("button", { name: "Projects", exact: true }).click();
      await page.locator("#station-projects-list").getByRole("button", { name: "Studio", exact: true }).click();
      assert.equal(await page.locator('html[data-vibe="boring"]').getAttribute("data-theme"), theme);
      await page.getByTestId("boring-tab-inbox").click();
      const deferred = page.getByTestId("inbox-deferred");
      const deferredToggle = deferred.getByRole("button", { name: /Deferred \(1\)$/ });
      assert.equal(await deferredToggle.getAttribute("aria-expanded"), "false");
      await deferredToggle.click();
      const palette = page.getByTestId("command-palette");
      for (let i = 0; i < laneIds.length; i++) {
        const card = page.getByTestId(`inbox-card-idea-${i + 1}`);
        await card.locator(".lane-stage-badge").first().waitFor();
        const [stage, ...warnings] = cases[i][2];
        assert.deepEqual(await card.locator(".lane-stage-badge").allTextContents(), [`Lane: ${stage}`, ...warnings]);
        await card.getByRole("img", { name: `Lane stage: ${stage}` }).waitFor();
        for (const warning of await card.locator(".lane-stage-badge").all()) {
          assert.match(await warning.getAttribute("aria-label"), /^Lane /);
        }
      }
      const legacyCard = page.getByTestId("inbox-card-idea-7");
      await legacyCard.getByText("Lane: Captured").waitFor();
      await page.getByTestId("inbox-deferred").getByText("Authorization revoked").waitFor();
      await page.keyboard.press("Control+k");
      const input = palette.getByTestId("command-palette-input");
      for (const [i, lane] of laneIds.entries()) {
        await input.fill(`Stage ${lane}`);
        const row = palette.getByRole("button", { name: new RegExp(`^lane Stage ${lane}\\b`) });
        await row.locator(".lane-stage-badge").first().waitFor();
        assert.deepEqual(await row.locator(".lane-stage-badge").allTextContents(), cases[i][2]);
        if (theme === "light") {
          await row.hover();
          const colors = await row.locator(".lane-stage-badge").evaluateAll(badges =>
            badges.map(badge => {
              const { color, backgroundColor, borderTopColor } = getComputedStyle(badge);
              return [color, backgroundColor, borderTopColor];
            }));
          for (const colorsOfBadge of colors) {
            assert.deepEqual(colorsOfBadge, ["rgb(53, 39, 68)", "rgb(255, 255, 255)", "rgb(53, 39, 68)"]);
          }
        }
      }
      await input.fill("Inbox revoked");
      await palette.getByRole("button", { name: /^card Inbox revoked/ }).getByText("Authorization revoked").waitFor();
      await input.fill("Inbox main-game");
      await palette.getByRole("button", { name: /^card Inbox main-game/ }).getByText("Captured").waitFor();
      await page.keyboard.press("Escape");
      const specDir = join(home, "docs", "lanes", "main-game");
      mkdirSync(specDir, { recursive: true });
      writeFileSync(join(specDir, "SPEC.md"), "# Legacy lane spec");
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await legacyCard.getByText("Lane: Exploring").waitFor();
      const stageCalls = proposalCalls.filter(([method, path, query]) => method === "GET" && path === stagePath && query === "");
      const pollCalls = proposalCalls.filter(([method, path, query]) => method === "GET" && path === findPath && query === `?teamId=${team.id}&pending=1`);
      const unexpectedCalls = proposalCalls.filter(([method, path, query]) =>
        !(method === "GET" && ((path === stagePath && query === "") || (path === findPath && query === `?teamId=${team.id}&pending=1`))));
      assert.deepEqual(unexpectedCalls, []);
      assert.deepEqual(polledTeamIds(proposalCalls).filter(id => exampleTeamIds.has(id)), []);
      assert.ok(stageCalls.length >= 3);
      assert.ok(pollCalls.length >= 1);
      await context.close();
      writeFileSync(join(specDir, "SPEC.md"), "");
    }
  });
});

test("Classic usePendingProposalsPoll waits for authoritative teams across delayed, failed, example, and cached cold starts", { timeout: 120_000 + BROWSER_SLOT_WAIT_MS }, async (t) => {
  const { base } = await seedStudio(t);
  const authTeamsResponse = await fetch(base + "/api/teams", { headers: ownerHeaders() });
  assert.equal(authTeamsResponse.status, 200);
  const authTeamsBody = await authTeamsResponse.text();
  const baseInit = `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}))`;
  const waitForStudioPoll = async (proposalCalls) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (proposalCalls.some(([m, p, q]) => m === "GET" && p === findPath && q === `?teamId=${team.id}&pending=1`)) return;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for GET ${findPath}?teamId=${team.id}&pending=1; saw ${JSON.stringify(proposalCalls)}`);
  };
  const assertNoFixtureOrBadCalls = (proposalCalls) => {
    const unexpected = proposalCalls.filter(([method, path, query]) =>
      !(method === "GET" && ((path === stagePath && query === "") || (path === findPath && query === `?teamId=${team.id}&pending=1`))));
    assert.deepEqual(unexpected, []);
    assert.deepEqual(polledTeamIds(proposalCalls).filter(id => exampleTeamIds.has(id)), []);
  };
  const { chromium } = resolvePlaywright({ npx: false });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
    // 1. Cold start with delayed /api/teams: zero proposals/find calls until /api/teams resolves.
    {
      const proposalCalls = [];
      let releaseTeams;
      let teamsHits = 0;
      const teamsRequested = new Promise(resolve => {
        releaseTeams = resolve;
      });
      let fulfillTeams;
      const gate = new Promise(resolve => { fulfillTeams = resolve; });
      const api = async route => {
        const req = route.request();
        const { pathname, search } = new URL(req.url());
        if (pathname.startsWith("/__vibesquad/proposals")) {
          proposalCalls.push([req.method(), pathname, search]);
          if (pathname === findPath) return route.fulfill({ json: { ok: true, items: [], complete: true } });
        }
        if (pathname === "/__vibesquad/health") return route.fulfill({ json: { localAccess: "owner" } });
        if (pathname === "/api/teams") {
          teamsHits++;
          releaseTeams();
          await gate;
          return route.fulfill({ status: 200, contentType: "application/json", body: authTeamsBody });
        }
        if (["/__vibesquad/inbox", stagePath].includes(pathname)) {
          const response = await fetch(base + pathname + search, { method: req.method(), headers: ownerHeaders() });
          return route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
        }
        return route.fulfill({ status: 404, json: {} });
      };
      const { page, context } = await openPage({
        label: "delayed",
        url: baseUrl + "/",
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width: 1024, height: 768 }, colorScheme: "dark" },
        initScript: baseInit,
        defaultTimeout: 8_000,
      });
      await teamsRequested;
      await page.getByRole("button", { name: "Projects", exact: true }).waitFor();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.waitForTimeout(400);
      assert.ok(teamsHits >= 1);
      assert.deepEqual(proposalCalls.filter(([, path]) => path === findPath), [], "delayed cold start must not poll proposals/find");
      assertNoFixtureOrBadCalls(proposalCalls);
      fulfillTeams();
      await waitForStudioPoll(proposalCalls);
      assertNoFixtureOrBadCalls(proposalCalls);
      await context.close();
    }

    // 2. Cold start with failing /api/teams (500): zero proposals/find calls until retry succeeds.
    {
      const proposalCalls = [];
      let failTeams = true;
      let failedHits = 0;
      const api = async route => {
        const req = route.request();
        const { pathname, search } = new URL(req.url());
        if (pathname.startsWith("/__vibesquad/proposals")) {
          proposalCalls.push([req.method(), pathname, search]);
          if (pathname === findPath) return route.fulfill({ json: { ok: true, items: [], complete: true } });
        }
        if (pathname === "/__vibesquad/health") return route.fulfill({ json: { localAccess: "owner" } });
        if (pathname === "/api/teams") {
          if (failTeams) {
            failedHits++;
            return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
          }
          return route.fulfill({ status: 200, contentType: "application/json", body: authTeamsBody });
        }
        if (["/__vibesquad/inbox", stagePath].includes(pathname)) {
          const response = await fetch(base + pathname + search, { method: req.method(), headers: ownerHeaders() });
          return route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
        }
        return route.fulfill({ status: 404, json: {} });
      };
      const { page, context } = await openPage({
        label: "failed",
        url: baseUrl + "/",
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width: 1024, height: 768 }, colorScheme: "dark" },
        initScript: baseInit,
        defaultTimeout: 8_000,
      });
      await page.getByRole("button", { name: "Projects", exact: true }).waitFor();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.waitForTimeout(400);
      assert.ok(failedHits >= 1);
      assert.deepEqual(proposalCalls.filter(([, path]) => path === findPath), [], "failed /api/teams must not poll proposals/find");
      assertNoFixtureOrBadCalls(proposalCalls);
      failTeams = false;
      await waitForStudioPoll(proposalCalls);
      assertNoFixtureOrBadCalls(proposalCalls);
      await context.close();
    }

    // 3. Server returning teams.example.json fallback (example: true): zero proposals/find calls.
    {
      const proposalCalls = [];
      let exampleHits = 0;
      const api = async route => {
        const req = route.request();
        const { pathname, search } = new URL(req.url());
        if (pathname.startsWith("/__vibesquad/proposals")) {
          proposalCalls.push([req.method(), pathname, search]);
          if (pathname === findPath) return route.fulfill({ json: { ok: true, items: [], complete: true } });
        }
        if (pathname === "/__vibesquad/health") return route.fulfill({ json: { localAccess: "owner" } });
        if (pathname === "/api/teams") {
          exampleHits++;
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ...exampleTeamsDoc, revision: "ex-rev-1", example: true }),
          });
        }
        if (["/__vibesquad/inbox", stagePath].includes(pathname)) {
          const response = await fetch(base + pathname + search, { method: req.method(), headers: ownerHeaders() });
          return route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
        }
        return route.fulfill({ status: 404, json: {} });
      };
      const { page, context } = await openPage({
        label: "example",
        url: baseUrl + "/",
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width: 1024, height: 768 }, colorScheme: "dark" },
        initScript: baseInit,
        defaultTimeout: 8_000,
      });
      await page.getByRole("button", { name: "Projects", exact: true }).waitFor();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.waitForTimeout(400);
      assert.ok(exampleHits >= 1);
      assert.deepEqual(proposalCalls.filter(([, path]) => path === findPath), [], "example:true registry must not poll proposals/find");
      assertNoFixtureOrBadCalls(proposalCalls);
      await context.close();
    }

    // 4. Stale revisioned localStorage cache with example IDs while /api/teams is delayed: waits for server.
    {
      const proposalCalls = [];
      let releaseTeams;
      const teamsRequested = new Promise(resolve => { releaseTeams = resolve; });
      let fulfillTeams;
      const gate = new Promise(resolve => { fulfillTeams = resolve; });
      const staleCache = JSON.stringify({ revision: "ex-rev-1", teams: exampleTeamsDoc.teams });
      const api = async route => {
        const req = route.request();
        const { pathname, search } = new URL(req.url());
        if (pathname.startsWith("/__vibesquad/proposals")) {
          proposalCalls.push([req.method(), pathname, search]);
          if (pathname === findPath) return route.fulfill({ json: { ok: true, items: [], complete: true } });
        }
        if (pathname === "/__vibesquad/health") return route.fulfill({ json: { localAccess: "owner" } });
        if (pathname === "/api/teams") {
          releaseTeams();
          await gate;
          return route.fulfill({ status: 200, contentType: "application/json", body: authTeamsBody });
        }
        if (["/__vibesquad/inbox", stagePath].includes(pathname)) {
          const response = await fetch(base + pathname + search, { method: req.method(), headers: ownerHeaders() });
          return route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
        }
        return route.fulfill({ status: 404, json: {} });
      };
      const { page, context } = await openPage({
        label: "cached-example",
        url: baseUrl + "/",
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width: 1024, height: 768 }, colorScheme: "dark" },
        initScript: `${baseInit}; localStorage.setItem("vibesquad.teams", ${JSON.stringify(staleCache)})`,
        defaultTimeout: 8_000,
      });
      await teamsRequested;
      await page.getByRole("button", { name: "Projects", exact: true }).waitFor();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.waitForTimeout(400);
      assert.deepEqual(proposalCalls.filter(([, path]) => path === findPath), [], "unconfirmed cached example teams must not poll proposals/find");
      assertNoFixtureOrBadCalls(proposalCalls);
      fulfillTeams();
      await waitForStudioPoll(proposalCalls);
      assertNoFixtureOrBadCalls(proposalCalls);
      await context.close();
    }
  });
});
