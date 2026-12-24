import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before, after } from "node:test";
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import {
  handleRunnerApi,
  hasArchivedQueryParams,
  queryArchivedAgents,
  slimArchivedAgent,
} from "../server/runner-api.mjs";
import { archivedQueryString } from "../src/runnerBridge.ts";
import {
  REPO_ROOT,
  findBrowser,
  resolvePlaywright,
  browserSkipReason,
  closeBrowser,
  closeServer,
  DEFAULT_LAUNCH_TIMEOUT_MS,
} from "../scripts/ui-overlap/env.mjs";

// Pure helper mirrors matching src/archivedQuery.ts + src/CommandPalette.tsx (Node cannot load .tsx/react directly).
function dateBucket(iso, now = Date.now()) {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "older";
  const d = new Date(now);
  const startToday = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (t >= startToday) return "today";
  if (t >= startToday - 86_400_000) return "yesterday";
  return "older";
}
function dateBucketBounds(bucket, now = Date.now()) {
  const d = new Date(now);
  const startToday = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (bucket === "today") return { since: startToday };
  if (bucket === "yesterday") return { since: startToday - 86_400_000, until: startToday };
  return { until: startToday - 86_400_000, includeUndated: true };
}
function mergeArchivedMembers(local, queried, isDeleted) {
  const seen = new Set();
  const out = [];
  for (const m of [...local, ...queried]) {
    if (isDeleted(m.agent.id) || seen.has(m.agent.id)) continue;
    seen.add(m.agent.id);
    out.push(m);
  }
  return out;
}

const sampleAgent = (id, overrides = {}) => ({
  id,
  provider: "claude",
  model: "claude-opus-4-6",
  cwd: `/work/${id}`,
  title: `Agent ${id}`,
  status: "closed",
  resumable: false,
  lost: false,
  availableModes: [{ id: "auto", label: "Auto" }],
  thinkingOptions: [{ id: "high", label: "high" }],
  pendingPermissions: [{ id: "p1", toolName: "Bash" }],
  usage: { inputTokens: 12345, outputTokens: 6789, totalCostUsd: 1.5 },
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T12:00:00.000Z",
  archivedAt: "2026-12-20T12:05:00.000Z",
  labels: {
    team: "vibesquad",
    lane: "bugs",
    role: "worker",
    ord: "2",
    "vs.review-verdict": "PASS",
    "vs.review-head": "deadbeef",
    "secret-ish-extra": "drop-me",
    backend: "runner",
  },
  backend: "runner",
  ...overrides,
});

test("slimArchivedAgent keeps UI fields and drops heavy/unrelated fields", () => {
  const full = sampleAgent("rn-1");
  const slim = slimArchivedAgent(full);
  assert.equal(slim.id, "rn-1");
  assert.equal(slim.provider, "claude");
  assert.equal(slim.model, "claude-opus-4-6");
  assert.equal(slim.cwd, "/work/rn-1");
  assert.equal(slim.title, "Agent rn-1");
  assert.equal(slim.status, "closed");
  assert.equal(slim.archivedAt, full.archivedAt);
  assert.equal(slim.updatedAt, full.updatedAt);
  assert.equal(slim.labels.team, "vibesquad");
  assert.equal(slim.labels.lane, "bugs");
  assert.equal(slim.labels.role, "worker");
  assert.equal(slim.labels.ord, "2");
  assert.equal(slim.labels["vs.review-verdict"], undefined);
  assert.equal(slim.labels["secret-ish-extra"], undefined);
  assert.equal(slim.availableModes, undefined);
  assert.equal(slim.thinkingOptions, undefined);
  assert.equal(slim.pendingPermissions, undefined);
  assert.equal(slim.usage, undefined);
  assert.ok(JSON.stringify(slim).length < JSON.stringify(full).length * 0.6);
});

test("queryArchivedAgents filters, sorts newest-first, pages, and matches stripped labels", () => {
  const all = [
    sampleAgent("rn-live", { archivedAt: null }),
    sampleAgent("rn-old", { archivedAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-09T00:00:00Z", title: "Old fix" }),
    sampleAgent("rn-mid", { archivedAt: "2026-12-15T00:00:00Z", updatedAt: "2026-12-22T00:00:00Z", title: "Mid alpha", labels: { team: "alpha", lane: "ade", role: "worker", "vs.review-verdict": "HOLD" } }),
    sampleAgent("rn-new", { archivedAt: "2026-12-20T00:00:00Z", updatedAt: "2026-12-19T00:00:00Z", title: "New lane-only", labels: { lane: "bugs", role: "lead" } }),
    sampleAgent("rn-undated", { archivedAt: "2026-12-01T00:00:00Z", updatedAt: undefined, title: "Undated older" }),
  ];

  assert.equal(hasArchivedQueryParams(new URLSearchParams("archived=1")), false);
  assert.equal(hasArchivedQueryParams(new URLSearchParams("archived=1&slim=1")), true);

  // Paging + default newest archivedAt first
  const p1 = queryArchivedAgents(all, new URLSearchParams("archived=1&slim=1&limit=2&offset=0"));
  assert.equal(p1.total, 4);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.nextOffset, 2);
  assert.deepEqual(p1.agents.map((a) => a.id), ["rn-new", "rn-mid"]);
  assert.equal(p1.agents[0].availableModes, undefined);

  const p2 = queryArchivedAgents(all, new URLSearchParams("archived=1&slim=1&limit=2&offset=2"));
  assert.equal(p2.hasMore, false);
  assert.equal(p2.nextOffset, null);
  assert.deepEqual(p2.agents.map((a) => a.id), ["rn-old", "rn-undated"]);

  // sort=updated puts rn-mid first
  const byUpd = queryArchivedAgents(all, new URLSearchParams("archived=1&slim=1&sort=updated&limit=2"));
  assert.deepEqual(byUpd.agents.map((a) => a.id), ["rn-mid", "rn-new"]);

  // limit=0 returns count only
  const zero = queryArchivedAgents(all, new URLSearchParams("archived=1&slim=1&limit=0"));
  assert.equal(zero.total, 4);
  assert.equal(zero.hasMore, true);
  assert.deepEqual(zero.agents, []);

  // Multi-term q matches stripped label keys
  const qRes = queryArchivedAgents(all, new URLSearchParams("archived=1&slim=1&q=verdict%3DHOLD+alpha"));
  assert.deepEqual(qRes.agents.map((a) => a.id), ["rn-mid"]);

  // team + teamLanes includes lane-only agents without labels.team
  const teamRes = queryArchivedAgents(all, new URLSearchParams("archived=1&slim=1&team=vibesquad&teamLanes=bugs,hub"));
  assert.deepEqual(teamRes.agents.map((a) => a.id), ["rn-new", "rn-old", "rn-undated"]);

  // team + lane is strict AND (PinRemove contract)
  const laneRes = queryArchivedAgents(all, new URLSearchParams("archived=1&slim=1&team=vibesquad&lane=bugs"));
  assert.deepEqual(laneRes.agents.map((a) => a.id), ["rn-old", "rn-undated"]);

  // Date bounds with includeUndated
  const untilMs = Date.parse("2026-12-15T00:00:00Z");
  const olderRes = queryArchivedAgents(all, new URLSearchParams(`archived=1&slim=1&until=${untilMs}&includeUndated=1`));
  assert.deepEqual(olderRes.agents.map((a) => a.id), ["rn-old", "rn-undated"]);
});

test("handleRunnerApi keeps bare ?archived=1 compatible, serves slim queries, and blocks testers", async () => {
  const backend = {
    listAgents: async () => [sampleAgent("rn-1"), sampleAgent("rn-2", { archivedAt: null })],
  };
  const call = async (url, caller) => {
    const out = {};
    await handleRunnerApi(
      { url, method: "GET" },
      {},
      { readBody: async () => ({}), sendJson: (_r, status, body) => Object.assign(out, { status, body }), backend, caller, testerTeams: () => [] },
    );
    return out;
  };
  const slim = await call("/__vibesquad/runner/agents?archived=1&slim=1&limit=10", { kind: "owner" });
  assert.equal(slim.status, 200);
  assert.equal(slim.body.slim, true);
  assert.equal(slim.body.total, 1);
  assert.equal(slim.body.agents[0].availableModes, undefined);

  const tester = await call("/__vibesquad/runner/agents?archived=1&slim=1&limit=10", { kind: "tester", id: "t1", allowedTeams: ["vibesquad"] });
  assert.equal(tester.status, 403);
});

test("client helpers: archivedQueryString, dateBucketBounds, mergeArchivedMembers, archivedQueryKey", () => {
  const qs = archivedQueryString({ slim: true, q: " fix ", team: "vibesquad", teamLanes: ["bugs", "hub"], sort: "updated", limit: 50, offset: 0 });
  const p = new URLSearchParams(qs);
  assert.equal(p.get("archived"), "1");
  assert.equal(p.get("slim"), "1");
  assert.equal(p.get("q"), "fix");
  assert.equal(p.get("teamLanes"), "bugs,hub");
  assert.equal(p.get("sort"), "updated");
  assert.equal(p.get("limit"), "50");

  const now = new Date(2026, 11, 24, 15, 30, 0).getTime();
  const todayB = dateBucketBounds("today", now);
  const yestB = dateBucketBounds("yesterday", now);
  const olderB = dateBucketBounds("older", now);
  assert.equal(dateBucket(new Date(todayB.since).toISOString(), now), "today");
  assert.equal(dateBucket(new Date(todayB.since - 1).toISOString(), now), "yesterday");
  assert.equal(dateBucket(new Date(yestB.since).toISOString(), now), "yesterday");
  assert.equal(dateBucket(new Date(olderB.until - 1).toISOString(), now), "older");
  assert.equal(olderB.includeUndated, true);

  const mk = (id, tag) => ({ agent: { id, tag } });
  const merged = mergeArchivedMembers(
    [mk("a", "local"), mk("del", "local")],
    [mk("a", "slim"), mk("b", "slim"), mk("del", "slim")],
    (id) => id === "del",
  );
  assert.deepEqual(merged.map((m) => `${m.agent.id}:${m.agent.tag}`), ["a:local", "b:slim"]);
});

test("static source checks: no startup loadArchived and hardDeleteAgent never reloads full archive", () => {
  const app = fs.readFileSync(path.join(REPO_ROOT, "src/App.tsx"), "utf8");
  assert.doesNotMatch(app, /loadArchived\(\)/);
  assert.match(app, /hasAnyArchived\(\)/);
  const ops = fs.readFileSync(path.join(REPO_ROOT, "src/paseoAgentOps.ts"), "utf8");
  assert.doesNotMatch(ops, /loadArchived/);
  assert.match(ops, /removeLocalArchivedAgent\(id\)/);
  const pinRm = fs.readFileSync(path.join(REPO_ROOT, "src/PinRemove.tsx"), "utf8");
  assert.doesNotMatch(pinRm, /loadArchived/);
  assert.match(pinRm, /useArchivedQuery/);
});

// ---- real browser e2e with ~20,000 archived agents --------------------------------------------------------

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
let pw, exe, server, baseUrl, browser, unavailable;
const requests = [];
const unarchived = new Set();
const archivedPosted = [];

const makeArchivedFixture = (n) =>
  Array.from({ length: n }, (_, i) => {
    const ts = new Date(Date.now() - i * 60_000).toISOString();
    const team = i % 2 === 0 ? "vibesquad" : "alpha";
    const lane = i % 2 === 0 ? "bugs" : "ade";
    return {
      id: `rn-arch-${String(i).padStart(5, "0")}`,
      provider: i % 2 === 0 ? "claude" : "codex",
      model: i % 2 === 0 ? "claude-opus-4-6" : "gpt-5.4",
      cwd: `/home/user/projects/${team}/worktrees/${lane}-${i}`,
      title: i === 42 ? "Needle archived banana" : `Worker task #${i} in ${lane}`,
      status: "closed",
      availableModes: [{ id: "auto", label: "Auto" }, { id: "default", label: "Default" }],
      thinkingOptions: [{ id: "high", label: "high" }],
      pendingPermissions: [],
      usage: { inputTokens: 12000, outputTokens: 3000, totalCostUsd: 0.4 },
      createdAt: ts,
      updatedAt: ts,
      archivedAt: ts,
      labels: { team, lane, role: "worker", ord: "1", "vs.review-verdict": "PASS", backend: "runner" },
      backend: "runner",
    };
  });

const archivedFixture = makeArchivedFixture(20000);
const liveFixture = [
  {
    id: "rn-live-0001",
    provider: "claude",
    model: "claude-opus-4-6",
    cwd: "/home/user/projects/vibesquad",
    title: "★ VibeSquad Overlord",
    status: "idle",
    availableModes: [{ id: "auto", label: "Auto" }],
    thinkingOptions: [{ id: "high", label: "high" }],
    pendingPermissions: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", backend: "runner" },
    backend: "runner",
  },
];
const TEAMS = {
  teams: [
    { id: "vibesquad", name: "VibeSquad", color: "#7c5cff", paths: ["/home/user/projects/vibesquad"], lanes: [{ id: "vibesquad", name: "Hub", code: "hub", state: "pinned" }, { id: "bugs", name: "Bug Chaser", code: "bug", state: "pinned" }] },
    { id: "alpha", name: "Alpha", color: "#38bdf8", paths: ["/home/user/projects/alpha"], lanes: [{ id: "ade", name: "ADE", code: "ade", state: "pinned" }] },
  ],
};

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  const dist = path.join(REPO_ROOT, "dist");
  if (!existsSync(path.join(dist, "index.html"))) { unavailable = "dist/ not built"; return; }
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    const full = p + url.search;
    const send = (obj, status = 200) => {
      const buf = Buffer.from(JSON.stringify(obj));
      requests.push({ method: req.method, path: full, bytes: buf.byteLength, status });
      res.writeHead(status, { "content-type": "application/json", "content-length": String(buf.byteLength) });
      res.end(buf);
    };
    if (p === "/api/teams") return send(TEAMS);
    if (p === "/__vibesquad/runner/status") return send({ enabled: true });
    if (p === "/__vibesquad/runner/events") {
      requests.push({ method: req.method, path: full, bytes: 0, status: 200 });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ kind: "connected" })}\n\n`);
      res.write(`data: ${JSON.stringify({ kind: "roster", agents: liveFixture })}\n\n`);
      return;
    }
    if (p === "/__vibesquad/runner/agents" && req.method === "GET") {
      if (url.searchParams.get("archived") === "1") {
        if (hasArchivedQueryParams(url.searchParams)) {
          return send(queryArchivedAgents(archivedFixture.filter((a) => !unarchived.has(a.id)), url.searchParams));
        }
        return send({ enabled: true, agents: archivedFixture });
      }
      return send({ enabled: true, agents: liveFixture });
    }
    const actionMatch = p.match(/^\/__vibesquad\/runner\/agents\/(rn-[^/]+)\/(unarchive|archive|resume)$/);
    if (actionMatch && req.method === "POST") {
      const [, id, act] = actionMatch;
      if (act === "unarchive") {
        unarchived.add(id);
        return send({ ok: true });
      }
      if (act === "archive") {
        archivedPosted.push(id);
        return send({ ok: true });
      }
      if (act === "resume") {
        const hit = archivedFixture.find((a) => a.id === id) ?? liveFixture[0];
        return send({ ok: true, agent: { ...hit, archivedAt: null, status: "idle" } });
      }
    }
    if (p.match(/^\/__vibesquad\/runner\/agents\/rn-[^/]+\/timeline$/)) {
      return send({ entries: [], hasOlder: false, startCursor: null });
    }
    if (p.startsWith("/__vibesquad/runner/agents/rn-")) {
      const id = p.split("/").pop();
      const hit = archivedFixture.find((a) => a.id === id) ?? liveFixture.find((a) => a.id === id);
      if (!hit) return send({ error: "no such agent" }, 404);
      return send({ agent: unarchived.has(id) ? { ...hit, archivedAt: null, status: "idle" } : hit });
    }
    if (p === "/__vibesquad/health") return send({ ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad", "alpha"] });
    if (p === "/__vibesquad/profiles") return send({ providers: [] });
    if (p === "/__vibesquad/roles") return send({ roles: {} });
    if (p === "/__vibesquad/settings") return send({});
    if (p === "/__vibesquad/decisions") return send({ items: [] });
    if (p === "/__vibesquad/inbox") return send({ ok: true, cards: [] });
    if (p === "/__vibesquad/scheduler/status") return send({ work: [], projects: {} });
    if (p === "/__vibesquad/proposals/find") return send({ ok: true, items: [] });
    if (p === "/__vibesquad/providers/usage") return send({ byProvider: {} });
    if (p === "/__vibesquad/providers/quota-alerts") return send([]);
    if (p === "/__vibesquad/log") return send([]);
    if (p.startsWith("/__vibesquad/") || p.startsWith("/api/")) return send({});
    const fp = path.join(dist, p === "/" ? "index.html" : p);
    if (!existsSync(fp) || statSync(fp).isDirectory()) { res.statusCode = 404; return res.end("nf"); }
    res.setHeader("content-type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
    createReadStream(fp).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: DEFAULT_LAUNCH_TIMEOUT_MS });
});

after(async () => {
  await closeBrowser(browser, { force: true });
  await closeServer(server);
});

test("e2e (20k archived): zero archived fetch at start; palette search, deep link, restore, and delete stay slim", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  requests.length = 0;
  unarchived.clear();
  archivedPosted.length = 0;
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(() => {
    localStorage.setItem("vs.vibeMigratedNormal", "1");
    localStorage.setItem("vs.skin", "off");
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "fun", "app.theme": "light" }));
  });
  try {
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("sidebar").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(800);
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`);

    // 1. Zero archived requests at startup!
    assert.deepEqual(requests.filter((r) => r.path.includes("archived=1")), [], "app start must make no archived request");

    // 2. Open palette (Ctrl+K) -> slim paged request only
    await page.keyboard.press("Control+k");
    await page.getByTestId("command-palette-input").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(400);
    const paletteReqs = requests.filter((r) => r.path.includes("archived=1"));
    assert.ok(paletteReqs.length >= 1, "palette should query archived on demand");
    assert.ok(paletteReqs.every((r) => r.path.includes("slim=1") && r.path.includes("limit=50")), `palette must use slim paged query, got ${JSON.stringify(paletteReqs)}`);
    assert.ok(paletteReqs.every((r) => r.bytes < 64_000), `palette archived response must stay small, got ${paletteReqs.map((r) => r.bytes)}`);

    // 3. Search for an archived agent not on page 1 -> finds it via server query & opens single record
    await page.getByTestId("command-palette-input").fill("banana");
    await page.waitForTimeout(400);
    const item = page.getByTestId("command-palette-item").filter({ hasText: "Needle archived banana" }).first();
    await item.waitFor({ timeout: 10_000 });
    await item.click();
    await page.waitForTimeout(500);
    const singleReq = requests.find((r) => r.path === "/__vibesquad/runner/agents/rn-arch-00042");
    assert.ok(singleReq, "opening an archived agent from palette fetches the single full agent record");
    assert.ok(singleReq.bytes < 4096);

    // 4. Hard delete from palette removes locally without reloading archived list
    await page.keyboard.press("Control+k");
    await page.getByTestId("command-palette-input").fill("Delete Agent: Needle archived banana");
    await page.waitForTimeout(400);
    await page.getByTestId("command-palette-item").filter({ hasText: "Delete Agent: Needle archived banana" }).first().click();
    const confirmBtn = page.getByTestId("agent-op-confirm");
    await confirmBtn.waitFor({ timeout: 10_000 });
    const beforeDel = requests.filter((r) => r.path.includes("archived=1")).length;
    await confirmBtn.click();
    await page.waitForTimeout(400);
    assert.ok(archivedPosted.includes("rn-arch-00042"), "delete posts archive for the single agent");
    const afterDel = requests.filter((r) => r.path.includes("archived=1"));
    assert.equal(afterDel.length, beforeDel, "hard delete must not reload the archived list");
    assert.ok(requests.filter((r) => r.path.includes("archived=1")).every((r) => r.path.includes("slim=1")), "no full archived request ever made");

    // 5. Direct cold deep-link opens an archived agent by id with zero full archived request, and Restore works
    const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx2.addInitScript(() => {
      localStorage.setItem("vs.vibeMigratedNormal", "1");
      localStorage.setItem("vs.skin", "off");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.firstRunDone", "1");
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "fun", "app.theme": "light" }));
    });
    const page2 = await ctx2.newPage();
    const errors2 = [];
    page2.on("pageerror", (e) => errors2.push(String(e)));
    const beforeLink = requests.length;
    await page2.goto(`${baseUrl}/?agent=rn-arch-00100`, { waitUntil: "domcontentloaded" });
    await page2.waitForTimeout(1000);
    assert.deepEqual(errors2, [], `deep-link page errors: ${errors2.join("; ")}`);
    const linkReqs = requests.slice(beforeLink);
    assert.deepEqual(linkReqs.filter((r) => r.path.includes("archived=1")), [], "deep-link must not load full archived list");
    assert.ok(linkReqs.some((r) => r.path === "/__vibesquad/runner/agents/rn-arch-00100"), "deep-link fetches single archived agent");
    const resumeBtn = page2.getByTestId("drawer-resume-btn").first();
    if (!(await resumeBtn.isVisible().catch(() => false))) {
      const moreToggle = page2.getByTestId("drawer-more-toggle").first();
      if (await moreToggle.isVisible().catch(() => false)) await moreToggle.click();
    }
    await resumeBtn.waitFor({ timeout: 5_000 }).catch(async () => {
      const txt = await page2.evaluate(() => document.body.innerText.slice(0, 600));
      const btns = await page2.evaluate(() => [...document.querySelectorAll("button")].map((b) => b.getAttribute("data-testid") || b.textContent?.trim()).slice(0, 40));
      throw new Error(`drawer-resume-btn missing; text=${JSON.stringify(txt)}; btns=${JSON.stringify(btns)}`);
    });
    await resumeBtn.click();
    await page2.waitForTimeout(400);
    assert.ok(unarchived.has("rn-arch-00100"), "restore button unarchives the opened archived agent");
    await ctx2.close();
  } finally {
    await ctx.close();
  }
});
