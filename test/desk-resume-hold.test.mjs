import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as scheduler from "../server/studio-scheduler.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { sendParkRequests } from "../src/featurePageActions.ts";
import { holdTargets, parseSchedulerStatus } from "../src/shellV2Logic.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

function setupScheduler(nowIso = "2026-12-23T12:00:00.000Z") {
  const dir = mkdtempSync(join(tmpdir(), "vs-h12-"));
  const homeDir = join(dir, "home");
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, "teams.json"), JSON.stringify({
    teams: [{ id: "alpha", name: "Alpha", lanes: [{ id: "hub", hub: true }, { id: "main", name: "Main" }] }],
  }));
  let now = nowIso;
  const opts = { homeDir, rootDir: dir, now: () => now, appendLog: () => {} };
  return { opts, setNow: (iso) => { now = iso; } };
}

function holdIdOf(w) {
  const at = typeof w?.heldAt === "string" && w.heldAt ? w.heldAt : null;
  if (!at) return null;
  const cp = Array.isArray(w.checkpoints) ? w.checkpoints.filter((c) => c && c.actor === "scheduler" && c.ts === at).at(-1) : null;
  return typeof cp?.id === "string" && cp.id ? cp.id : at;
}

test("H12 server: unhold refuses stale holdId even when re-held in the same millisecond, keeps new hold and reports new reason", async () => {
  const { opts } = setupScheduler("2026-12-23T12:00:00.000Z");
  const created = await scheduler.createWork({ project: "alpha", lane: "main", kind: "deliver", nextAction: "Ship build" }, opts);
  const workId = created.workId;

  // Hold A at T0.
  const holdA = await scheduler.holdHere({ workId, reason: "Hold A" }, opts);
  const holdIdA = holdIdOf(holdA);
  assert.ok(holdIdA, "hold A has a hold identity");

  // Another surface resumes and re-holds at the exact same timestamp T0 with a new reason.
  await scheduler.unhold({ workId }, opts);
  const holdB = await scheduler.holdHere({ workId, reason: "New security issue" }, opts);
  const holdIdB = holdIdOf(holdB);
  assert.ok(holdIdB, "hold B has a hold identity");
  assert.notEqual(holdIdB, holdIdA, "same-ms re-hold produces a distinct hold identity");

  // Stale confirmation for hold A must be refused with 409 HOLD_CHANGED and leave hold B in place.
  await assert.rejects(
    scheduler.unhold({ workId, holdId: holdIdA, reason: "Lift card hold (Shell v2)" }, opts),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, "HOLD_CHANGED");
      assert.match(err.message, /hold changed/i);
      assert.match(err.message, /New security issue/);
      return true;
    },
  );
  const afterRefusal = scheduler.getWork(workId, opts);
  assert.equal(afterRefusal.state, "held", "new hold stays held after stale unhold refusal");
  assert.equal(holdIdOf(afterRefusal), holdIdB);

  // Confirming with hold B's identity succeeds.
  const resumed = await scheduler.unhold({ workId, holdId: holdIdB, reason: "Lift card hold (Shell v2)" }, opts);
  assert.equal(resumed.state, "queued");

  // Existing 409 when no longer held stays.
  await assert.rejects(
    scheduler.unhold({ workId, holdId: holdIdB }, opts),
    (err) => err.status === 409 && err.code === "NOT_HELD" && err.message === "work is not held",
  );
  await assert.rejects(
    scheduler.unhold({ workId }, opts),
    (err) => err.status === 409 && err.code === "NOT_HELD" && err.message === "work is not held",
  );
});

test("H12 server: invalid holdId rejected, legacy saved held work without hold fields still resumable, project holdId checked", async () => {
  const { opts, setNow } = setupScheduler("2026-12-23T12:00:00.000Z");

  // Legacy work created directly in held state (no scheduler checkpoint, only heldAt).
  const legacyAt = await scheduler.createWork({ project: "alpha", lane: "main", kind: "deliver", state: "held" }, opts);
  assert.equal(legacyAt.heldAt, "2026-12-23T12:00:00.000Z");
  await assert.rejects(scheduler.unhold({ workId: legacyAt.workId, holdId: "" }, opts), (e) => e.status === 400);
  await assert.rejects(scheduler.unhold({ workId: legacyAt.workId, holdId: "   " }, opts), (e) => e.status === 400);
  await assert.rejects(scheduler.unhold({ workId: legacyAt.workId, holdId: null }, opts), (e) => e.status === 400);
  await assert.rejects(scheduler.unhold({ workId: legacyAt.workId, holdId: 123 }, opts), (e) => e.status === 400);
  await assert.rejects(scheduler.unhold({ workId: legacyAt.workId, holdId: "wrong-id" }, opts), (e) => e.status === 409 && e.code === "HOLD_CHANGED");
  // Resuming with heldAt fallback succeeds.
  const liftedLegacyAt = await scheduler.unhold({ workId: legacyAt.workId, holdId: legacyAt.heldAt }, opts);
  assert.equal(liftedLegacyAt.state, "queued");

  // Legacy saved state with neither heldAt nor checkpoints can still be resumed without holdId.
  const legacyBare = await scheduler.createWork({ project: "alpha", lane: "main", kind: "deliver", state: "queued" }, opts);
  const statePath = join(opts.homeDir, "studio-scheduler", "state.json");
  const raw = JSON.parse((await import("node:fs")).readFileSync(statePath, "utf8"));
  raw.work[legacyBare.workId].state = "held";
  raw.work[legacyBare.workId].heldAt = null;
  raw.work[legacyBare.workId].checkpoints = [];
  writeFileSync(statePath, JSON.stringify(raw));
  const liftedBare = await scheduler.unhold({ workId: legacyBare.workId }, opts);
  assert.equal(liftedBare.state, "queued");

  // Project-level holdId guard (uses heldAt).
  const projA = await scheduler.holdHere({ project: "alpha", reason: "Project hold A" }, opts);
  assert.equal(projA.held, true);
  await scheduler.unhold({ project: "alpha" }, opts);
  setNow("2026-12-23T12:00:05.000Z");
  const projB = await scheduler.holdHere({ project: "alpha", reason: "Project hold B" }, opts);
  assert.notEqual(projB.heldAt, projA.heldAt);
  await assert.rejects(
    scheduler.unhold({ project: "alpha", holdId: projA.heldAt }, opts),
    (e) => e.status === 409 && e.code === "HOLD_CHANGED",
  );
  assert.equal(scheduler.isProjectHeld("alpha", opts), true);
  await scheduler.unhold({ project: "alpha", holdId: projB.heldAt }, opts);
  assert.equal(scheduler.isProjectHeld("alpha", opts), false);
  await assert.rejects(
    scheduler.unhold({ project: "alpha", holdId: projB.heldAt }, opts),
    (e) => e.status === 409 && e.code === "NOT_HELD",
  );
});

test("H12 API: a refused Resume carries its code and the current hold over HTTP; the feature page skips one already lifted", async (t) => {
  const { opts } = setupScheduler();
  const api = createVibesquadMiddleware(opts.rootDir, { homeDir: opts.homeDir, backend: { listAgents: async () => [] } });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const headers = { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" };
  const call = (path, init) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { ...init, headers });
  const post = async (route, body) => {
    const r = await call(`/__vibesquad/scheduler${route}`, { method: "POST", body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const { workId } = (await post("/work", { project: "alpha", lane: "main", kind: "deliver" })).body.work;
  const held = (await post("/hold", { workId, reason: "New security issue" })).body.work;

  const changed = await post("/unhold", { workId, holdId: "old-hold" });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, "HOLD_CHANGED");
  assert.deepEqual(changed.body.hold, { workId, holdId: holdIdOf(held), heldAt: held.heldAt, reason: "New security issue" });

  const unhold = { path: "/__vibesquad/scheduler/unhold", body: { workId, holdId: holdIdOf(held), reason: "r" } };
  assert.deepEqual(await sendParkRequests([unhold], call), { done: 1, skipped: 0 });
  const gone = await post("/unhold", { workId });
  assert.deepEqual([gone.status, gone.body], [409, { ok: false, error: "work is not held", code: "NOT_HELD" }]);
  assert.deepEqual(await sendParkRequests([unhold], call), { done: 0, skipped: 1 });

  // A lifted project hold has its own wording: only the code says it is already gone.
  const project = await post("/unhold", { project: "alpha", holdId: "old-hold" });
  assert.deepEqual([project.status, project.body.code, project.body.hold.held], [409, "NOT_HELD", false]);
  assert.deepEqual(await sendParkRequests([{ path: unhold.path, body: { project: "alpha", holdId: "old-hold", reason: "r" } }], call), { done: 0, skipped: 1 });
});

test("H12 logic: holdTargets includes holdId on card, lane, and all lift requests", () => {
  const status = parseSchedulerStatus({
    ok: true,
    projects: { alpha: { project: "alpha", held: true, heldAt: "2026-12-23T12:00:10.000Z" } },
    work: [
      {
        workId: "w-cp",
        project: "alpha",
        lane: "main",
        state: "held",
        heldAt: "2026-12-23T12:00:01.000Z",
        checkpoints: [{ id: "cp_abc_123456", ts: "2026-12-23T12:00:01.000Z", actor: "scheduler", summary: "Hold reason 1" }],
      },
      {
        workId: "w-legacy",
        project: "alpha",
        lane: "main",
        state: "held",
        heldAt: "2026-12-23T12:00:02.000Z",
        checkpoints: [{ ts: "2026-12-23T12:00:02.000Z", actor: "scheduler", summary: "Legacy reason" }],
      },
    ],
  });
  const t = holdTargets(status, { projectId: "alpha", projectName: "Alpha", laneId: "main", laneName: "Main", workId: "w-cp" });
  assert.equal(t.card.lift[0].body.holdId, "cp_abc_123456");
  assert.deepEqual(t.lane.lift.map((r) => [r.body.workId, r.body.holdId]), [
    ["w-cp", "cp_abc_123456"],
    ["w-legacy", "2026-12-23T12:00:02.000Z"],
  ]);
  assert.equal(t.all.lift[0].body.holdId, "2026-12-23T12:00:10.000Z");
});

const REGISTRY = {
  teams: [
    {
      id: "alpha",
      name: "Alpha",
      color: "#8b5cf6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "main", name: "Main", code: "mn" },
      ],
    },
  ],
};

const lead = (team) => ({
  id: `lead-${team}`,
  title: `${team} Lead`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  labels: { team, lane: "hub", role: "lead" },
});

const makeHeld = (workId, reason, cpId, ts) => ({
  workId,
  project: "alpha",
  lane: "main",
  state: "held",
  waveNumber: 1,
  nextAction: "Deploy patch",
  heldAt: ts,
  updatedAt: ts,
  checkpoints: [{ id: cpId, ts, actor: "scheduler", summary: reason }],
});

test("H12 browser: confirming a stale Resume after hold changed refuses, shows new reason, keeps new hold, and refreshes", { skip }, async (t) => {
  const holdA = makeHeld("w-h12", "Hold A", "cp_a_111111", "2026-12-23T12:00:00.000Z");
  const holdB = makeHeld("w-h12", "New security issue", "cp_b_222222", "2026-12-23T12:00:00.000Z");
  let currentWork = [holdA];
  const unholdPayloads = [];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify([lead("alpha")])}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/bugs/hits*", (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({
          json: { ok: true, projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false } }, work: currentWork },
        })],
        ["**/__vibesquad/scheduler/unhold", async (r) => {
          const payload = JSON.parse(r.request().postData() || "{}");
          unholdPayloads.push(payload);
          const cur = currentWork[0];
          const curId = cur ? holdIdOf(cur) : null;
          if (!cur) return r.fulfill({ status: 409, json: { ok: false, error: "work is not held", code: "NOT_HELD" } });
          if (payload.holdId !== undefined && payload.holdId !== curId) {
            const reason = cur.checkpoints.at(-1)?.summary || "";
            return r.fulfill({ status: 409, json: { ok: false, error: `The hold changed before you confirmed. New reason: ${reason}` } });
          }
          currentWork = [];
          return r.fulfill({ json: { ok: true, work: { workId: payload.workId, state: "queued" } } });
        }],
      ],
    });

    const row = page.getByTestId("decide-held-held:w-h12");
    await row.waitFor({ timeout: 10_000 });
    await row.getByRole("button", { name: /Lift hold: Card/ }).click();
    await row.getByTestId("shell-v2-lift-confirm").waitFor({ timeout: 5_000 });

    // Server swaps Hold A for Hold B before owner confirms.
    currentWork = [holdB];
    await row.getByTestId("shell-v2-lift-yes").click();

    await row.locator('[role="alert"]').filter({ hasText: /hold changed/i }).filter({ hasText: /New security issue/ }).waitFor({ timeout: 5_000 });
    assert.equal(unholdPayloads.length, 1);
    assert.equal(unholdPayloads[0].holdId, "cp_a_111111");
    assert.equal(currentWork.length, 1, "Hold B remains in place");
    // Row refreshes to display the new reason.
    await row.filter({ hasText: /New security issue/ }).waitFor({ timeout: 5_000 });

    // Re-open confirmation for Hold B and confirm: now it lifts.
    await row.getByRole("button", { name: /Lift hold: Card/ }).click();
    await row.getByTestId("shell-v2-lift-yes").click();
    await page.getByTestId("decide-held-work").waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(unholdPayloads.length, 2);
    assert.equal(unholdPayloads[1].holdId, "cp_b_222222");
  });
});

test("H12 browser: confirming Resume on a hold already lifted elsewhere counts as done", { skip }, async (t) => {
  const holdA = makeHeld("w-h12", "Hold A", "cp_a_111111", "2026-12-23T12:00:00.000Z");
  let currentWork = [holdA];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify([lead("alpha")])}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/bugs/hits*", (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({
          json: { ok: true, projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false } }, work: currentWork },
        })],
        ["**/__vibesquad/scheduler/unhold", async (r) => {
          const payload = JSON.parse(r.request().postData() || "{}");
          const cur = currentWork[0];
          const curId = cur ? holdIdOf(cur) : null;
          if (!cur) return r.fulfill({ status: 409, json: { ok: false, error: "work is not held", code: "NOT_HELD" } });
          if (payload.holdId !== undefined && payload.holdId !== curId) {
            const reason = cur.checkpoints.at(-1)?.summary || "";
            return r.fulfill({ status: 409, json: { ok: false, error: `The hold changed before you confirmed. New reason: ${reason}` } });
          }
          currentWork = [];
          return r.fulfill({ json: { ok: true, work: { workId: payload.workId, state: "queued" } } });
        }],
      ],
    });

    const row = page.getByTestId("decide-held-held:w-h12");
    await row.waitFor({ timeout: 10_000 });
    await row.getByRole("button", { name: /Lift hold: Card/ }).click();
    await row.getByTestId("shell-v2-lift-confirm").waitFor({ timeout: 5_000 });

    // Another place lifts it before the owner confirms: that is what was asked for, so no error shows.
    currentWork = [];
    await page.evaluate(() => {
      window.__liftErrors = 0;
      document.addEventListener("vs:hold-lift-error", () => { window.__liftErrors += 1; });
    });
    const refused = page.waitForResponse((r) => r.url().endsWith("/scheduler/unhold") && r.status() === 409);
    await row.getByTestId("shell-v2-lift-yes").click();
    await refused;
    await page.getByTestId("decide-held-work").waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(await page.evaluate(() => window.__liftErrors), 0, "an already lifted hold is not a failure");
  });
});

test("H12 browser: when a background status refresh sees a new hold while confirmation is open, stale dialog closes and shows new reason", { skip }, async (t) => {
  const holdA = makeHeld("w-h12-poll", "Hold A", "cp_pa_111111", "2026-12-23T12:00:00.000Z");
  const holdB = makeHeld("w-h12-poll", "Updated policy hold", "cp_pb_222222", "2026-12-23T12:00:00.000Z");
  let currentWork = [holdA];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify([lead("alpha")])}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/bugs/hits*", (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({
          json: { ok: true, projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false } }, work: currentWork },
        })],
      ],
    });

    const row = page.getByTestId("decide-held-held:w-h12-poll");
    await row.waitFor({ timeout: 10_000 });
    await row.getByRole("button", { name: /Lift hold: Card/ }).click();
    await row.getByTestId("shell-v2-lift-confirm").waitFor({ timeout: 5_000 });

    currentWork = [holdB];
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));

    await row.getByTestId("shell-v2-lift-confirm").waitFor({ state: "detached", timeout: 5_000 });
    await row.locator('[role="alert"]').filter({ hasText: /hold changed/i }).filter({ hasText: /Updated policy hold/ }).waitFor({ timeout: 5_000 });
    await row.filter({ hasText: /Updated policy hold/ }).waitFor({ timeout: 5_000 });
  });
});

test("H10 browser: phone worker chat Open in Decide switches to Decide at the ask ID and Back returns to worker chat", { skip }, async (t) => {
  const workerAgent = {
    id: "rn-worker-h10",
    title: "Main · worker-h10",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/alpha",
    labels: { team: "alpha", lane: "main", role: "worker" },
  };
  const summary = "Pick storage format for H10?";
  const offerText = [
    "```vs:decision",
    `summary: ${summary}`,
    "decides: which file format we persist",
    "do: Use JSON lines",
    "alt: Use SQLite",
    "```",
  ].join("\n");
  const entries = [
    { item: { type: "assistant_message", text: offerText }, timestamp: new Date(Date.now() - 60_000).toISOString(), seqStart: 1 },
  ];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?riff=1&calm=1&team=alpha&agent=${encodeURIComponent(workerAgent.id)}`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: `localStorage.setItem("vs.skin","off");localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify([lead("alpha"), workerAgent])}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/bugs/hits*", (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({ json: { ok: true, projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false } }, work: [] } })],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({
          json: { entries: r.request().url().includes(workerAgent.id) ? entries : [], hasOlder: false },
        })],
      ],
    });

    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    const card = page.getByTestId("decision-card-inline").filter({ hasText: summary });
    await card.waitFor({ timeout: 10_000 });
    const askId = await card.getAttribute("data-ask-id");
    assert.ok(askId, "worker chat decision card carries ask id");

    await card.getByTestId(`decision-jump-${askId}`).click();

    // Decide must mount and show that exact targeted ask, and worker chat header must be gone.
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("phone-worker-head").isVisible(), false, "worker chat header is hidden after Open in Decide");
    const target = page.locator(`[data-ask-id="${askId}"][data-targeted="true"]`);
    await target.waitFor({ timeout: 5_000 });
    assert.equal(await target.isVisible(), true);

    // Browser Back should return sensibly to the worker chat.
    await page.goBack();
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 5_000 });
    await page.waitForFunction((id) => new URLSearchParams(location.search).get("agent") === id, workerAgent.id, { timeout: 5_000 });
  });
});
