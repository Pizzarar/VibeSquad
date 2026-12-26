// SB4: Storybook API (buildSnapshot, routes, auth guard) + `vs storybook check`. Fake repo only; never the real project repo.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { makeFakeRepo, git } from "./storybook-fake-repo.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb4-"));
process.env.VIBESQUAD_HOME = path.join(tmp, "home"); // fetch stamps live here, never the real home
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
delete process.env.VIBESQUAD_TEAMS_FILE;
const fake = makeFakeRepo();
after(() => { fake.cleanup(); fs.rmSync(tmp, { recursive: true, force: true }); });

const { buildSnapshot, buildSnapshotDetailed, clearStorybookCache, probeProject, resolveProject, summaryLine } = await import("../server/storybook/api.mjs");
const { isSafeGitDir, inspectGitDir } = await import("../server/storybook/git-read.mjs");
const { validateSnapshot } = await import("../server/storybook/schema.mjs");
const { commandStorybook } = await import("../cli/vs.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { localTokenHeaders } = await import("../server/local-token.mjs");
const { getLocalToken } = await import("../server/auth.mjs");
getLocalToken(); // mints the owner token under the temp VIBESQUAD_HOME

const teams = [{ id: "efi", paths: ["nope-dir", "fake-efi"] }, { id: "other", paths: ["x"] }];
const resolvePath = (p) => (p === "fake-efi" ? fake.clone : null);
const mkChecks = (findings) => { const f = async () => { f.calls++; return findings; }; f.calls = 0; return f; };
const FIND = [
  { check: "#2", severity: "error", entityRef: null, msg: "a", source: null },
  { check: "#2", severity: "warn", entityRef: null, msg: "b", source: null },
  { check: "#10", severity: "info", entityRef: null, msg: "c", source: null },
];
const deps = (extra = {}) => ({ teams, resolvePath, runChecks: mkChecks(FIND), ...extra });

test("resolveProject: team.paths -> repo; unknown / adapter-less team -> null", async () => {
  assert.equal((await resolveProject("efi", { teams, resolvePath })).repoPath, fake.clone);
  assert.equal(await resolveProject("other", { teams, resolvePath }), null); // no adapter
  assert.equal(await resolveProject("nope", { teams, resolvePath }), null);
  assert.equal(await resolveProject("efi", { teams: [{ id: "efi", paths: ["zzz"] }], resolvePath }), null); // path does not resolve
});

test("buildSnapshot: valid snapshot at origin/<default> sha with findings filled", async () => {
  clearStorybookCache();
  const d = deps();
  const snap = await buildSnapshot("efi", d);
  assert.equal(snap.sha, fake.sha);
  assert.equal(snap.ref, "origin/main");
  assert.equal(snap.findings.length, 3);
  assert.deepEqual(validateSnapshot(snap), { ok: true, errors: [] });
  assert.equal(d.runChecks.calls, 1);
});

test("cache hit per sha; new sha rebuilds", async () => {
  clearStorybookCache();
  const d = deps();
  const a = await buildSnapshot("efi", d);
  const b = await buildSnapshot("efi", d);
  assert.equal(a, b);
  assert.equal(d.runChecks.calls, 1);
  fs.writeFileSync(path.join(fake.origin, "NEW.txt"), "x");
  git(fake.origin, "add", "-A"); git(fake.origin, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "two");
  git(fake.clone, "fetch", "-q", "origin");
  const c = await buildSnapshot("efi", d);
  assert.notEqual(c.sha, a.sha);
  assert.equal(d.runChecks.calls, 2);
});

test("coalescing: concurrent builds for one project run the adapter once", async () => {
  clearStorybookCache();
  let release; const gate = new Promise((r) => { release = r; });
  const slow = async () => { slow.calls++; await gate; return []; }; slow.calls = 0;
  const d = deps({ runChecks: slow });
  const ps = [buildSnapshot("efi", d), buildSnapshot("efi", d), buildSnapshot("efi", d)];
  await new Promise((r) => setTimeout(r, 300));
  release();
  const [a, b, c] = await Promise.all(ps);
  assert.equal(slow.calls, 1);
  assert.equal(a, b); assert.equal(b, c);
});

test("runChecks missing module -> findings [] + warning; throwing checks -> warning, no crash", async () => {
  clearStorybookCache();
  // no injected runChecks: ./checks/index.mjs may or may not exist on this branch
  const snap = await buildSnapshot("efi", { teams, resolvePath });
  assert.ok(Array.isArray(snap.findings));
  clearStorybookCache();
  const boom = await buildSnapshot("efi", deps({ runChecks: async () => { throw new Error("kaput"); } }));
  assert.deepEqual(boom.findings, []);
  assert.ok(boom.warnings.some((w) => /checks failed: kaput/.test(w)));
});

test("refresh: fetch rate-limited to once per hour, then rebuilds", async () => {
  clearStorybookCache();
  const home = path.join(tmp, "stamp-home");
  const d = deps({ fetchOpts: { home } });
  const r1 = await buildSnapshotDetailed("efi", { ...d, refresh: true });
  assert.equal(r1.fetch.fetched, true);
  assert.ok(Date.parse(r1.fetch.nextFetchAt) > Date.now() + 59 * 60 * 1000);
  const r2 = await buildSnapshotDetailed("efi", { ...d, refresh: true });
  assert.equal(r2.fetch.fetched, false);
  assert.equal(r2.fetch.skipped, "rate-limited");
  assert.equal(r2.fetch.nextFetchAt, r1.fetch.nextFetchAt);
  assert.equal(r2.snapshot.sha, r1.snapshot.sha);
});

test("summaryLine + CLI: line format, --json shape, usage exit 2, report-only exit 0", async () => {
  clearStorybookCache();
  const snap = await buildSnapshot("efi", deps());
  assert.equal(summaryLine(snap), `[STORYBOOK] sha=${snap.sha.slice(0, 8)} #2=2 #10=1 total=3`);
  assert.equal(summaryLine({ sha: "abcdef1234", findings: [] }), "[STORYBOOK] sha=abcdef12 total=0");
  const run = async (flags, build) => { let o = "", e = ""; const code = await commandStorybook(flags, { out: (s) => { o += s; }, err: (s) => { e += s; }, build }); return { code, o, e }; };
  const ok = await run({ _: ["check", "efi"] }, async () => snap);
  assert.deepEqual([ok.code, ok.o], [0, `[STORYBOOK] sha=${snap.sha.slice(0, 8)} #2=2 #10=1 total=3\n`]);
  const js = await run({ _: ["check", "efi"], json: true }, async () => snap);
  const parsed = JSON.parse(js.o);
  assert.equal(js.code, 0);
  assert.deepEqual(Object.keys(parsed), ["schemaVersion", "project", "ref", "sha", "generatedAt", "entities", "findings", "warnings", "commitDate", "fetchedAt", "glossary", "arc", "progress", "defaultRef", "availableRefs"]);
  assert.equal(parsed.findings.length, 3);
  assert.equal((await run({ _: [] })).code, 2);
  assert.equal((await run({ _: ["check"] })).code, 2);
  assert.equal((await run({ _: ["check", "a", "b"] })).code, 2);
  assert.equal((await run({ _: ["bogus", "efi"] })).code, 2);
  const bad = await run({ _: ["check", "nope"] }, async () => { throw new Error("unknown storybook project: nope"); });
  assert.equal(bad.code, 0);
  assert.match(bad.e, /unknown storybook project/);
});

// ---- HTTP: routes behind the real VS API middleware (the auth guard serve.mjs sits behind) ----
const ROOT = path.join(tmp, "root");
fs.mkdirSync(ROOT);
fs.writeFileSync(path.join(ROOT, "teams.json"), JSON.stringify({ teams: [{ id: "sq", name: "Sq", paths: [], lanes: [] }] }));
const httpChecks = mkChecks(FIND);
const mw = createVibesquadMiddleware(ROOT, { storybook: deps({ runChecks: httpChecks, fetchOpts: { home: path.join(tmp, "http-home") } }) }); // L3: routes live inside the middleware
const srv = http.createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end("no"); }));
const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));
const call = (method, url, headers = {}) => new Promise((resolve, reject) => {
  const rq = http.request({ host: "127.0.0.1", port, method, path: url, headers }, (res) => {
    let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode, body: b }));
  });
  rq.on("error", reject); rq.end();
});

test("HTTP GET /api/storybook/:project -> snapshot; unknown project -> 404 {error}", async () => {
  clearStorybookCache();
  const ok = await call("GET", "/api/storybook/efi");
  assert.equal(ok.status, 200);
  assert.match(JSON.parse(ok.body).sha, /^[0-9a-f]{40}$/);
  assert.equal(JSON.parse(ok.body).findings.length, 3);
  const none = await call("GET", "/api/storybook/nope");
  assert.equal(none.status, 404);
  assert.match(JSON.parse(none.body).error, /unknown storybook project/);
  assert.equal((await call("GET", "/api/storybook/other")).status, 404); // team without adapter
});

test("HTTP POST refresh -> snapshot + {fetched,nextFetchAt}; wrong method 405", async () => {
  clearStorybookCache();
  const r = JSON.parse((await call("POST", "/api/storybook/efi/refresh", localTokenHeaders())).body);
  assert.equal(typeof r.fetched, "boolean");
  assert.ok(r.nextFetchAt);
  assert.equal(r.findings.length, 3);
  assert.equal((await call("GET", "/api/storybook/efi/refresh")).status, 405);
  assert.equal((await call("POST", "/api/storybook/efi", localTokenHeaders())).status, 405);
});

test("HEAD probe: 200 for a real project, 404 unknown/adapter-less, no snapshot built, no host path", async () => {
  clearStorybookCache();
  const before = httpChecks.calls;
  const ok = await call("HEAD", "/api/storybook/efi");
  assert.equal(ok.status, 200);
  assert.equal(ok.body, "");
  assert.equal((await call("HEAD", "/api/storybook/nope")).status, 404);
  assert.equal((await call("HEAD", "/api/storybook/other")).status, 404);
  assert.equal((await call("HEAD", "/api/storybook/other?probe=1")).status, 204);
  assert.equal((await call("HEAD", "/api/storybook/efi?probe=1")).status, 200);
  assert.equal(httpChecks.calls, before, "probe must not build a snapshot or run checks");
  const g = await call("GET", "/api/storybook/efi"); // the first real GET builds (checks run once)
  assert.equal(g.status, 200);
  assert.equal(httpChecks.calls, before + 1);
  // unresolvable ref: 404 with no host path, still no build
  const bare = fs.mkdtempSync(path.join(tmp, "bare-probe-"));
  git(bare, "init", "-q");
  const checks = mkChecks([]);
  const w = console.warn; console.warn = () => {};
  try {
    await assert.rejects(probeProject("efi", { teams, resolvePath: () => bare, runChecks: checks }), (e) => {
      assert.equal(e.status, 404);
      assert.doesNotMatch(e.message, /\//);
      assert.doesNotMatch(e.message, new RegExp(bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      return true;
    });
  } finally { console.warn = w; }
  assert.equal(checks.calls, 0);
  assert.equal((await call("HEAD", "/api/storybook/efi/refresh", localTokenHeaders())).status, 405);
});

test("auth: refresh (a write) needs the owner; a trusted non-owner gets the read-only refusal", async () => {
  const r = await call("POST", "/api/storybook/efi/refresh");
  assert.equal(r.status, 403);
  assert.doesNotMatch(r.body, /entities/);
});

test("auth: an untrusted (non-loopback Host) caller is refused on both routes, no snapshot leaks", async () => {
  clearStorybookCache();
  for (const [m, u] of [["GET", "/api/storybook/efi"], ["POST", "/api/storybook/efi/refresh"]]) {
    const r = await call(m, u, { host: "evil.example" });
    assert.ok([401, 403].includes(r.status), `${m} ${u} -> ${r.status}`);
    assert.doesNotMatch(r.body, /entities/);
  }
});

test("REAL checks/index.mjs runs against the fake repo (findings non-empty, signature runChecks(snap, adapter, {reader}))", async () => {
  clearStorybookCache();
  const snap = await buildSnapshot("efi", { teams, resolvePath });
  assert.ok(snap.findings.length > 0, "real runChecks produced findings");
  assert.ok(!snap.warnings.some((w) => /checks (failed|module)/.test(w)), snap.warnings.join("|"));
  assert.ok(snap.findings.some((f) => f.check === "#8"), `check ids: ${[...new Set(snap.findings.map((f) => f.check))]}`);
});

test("M1: a 404 for an unresolvable ref carries no host path", async () => {
  clearStorybookCache();
  const bare = fs.mkdtempSync(path.join(tmp, "bare-"));
  git(bare, "init", "-q");
  const warns = []; const w = console.warn; console.warn = (m) => warns.push(String(m));
  try {
    await assert.rejects(buildSnapshot("efi", { teams, resolvePath: () => bare, runChecks: mkChecks([]) }), (e) => {
      assert.equal(e.status, 404);
      assert.doesNotMatch(e.message, /\//);
      assert.match(e.message, /ref not resolvable/);
      return true;
    });
  } finally { console.warn = w; }
  assert.ok(warns.some((m) => m.includes(bare) || /cannot resolve/.test(m)), "detail logged server-side");
});

test("M2: a refresh never skips fetchRepo by joining a plain build that a third caller restarted", async () => {
  clearStorybookCache();
  let release; const gate = new Promise((r) => { release = r; });
  let fetches = 0;
  const fetchRepo = async () => { fetches++; return { fetched: true, nextAllowedAt: Date.now() + 3600e3 }; };
  const slow = async () => { await gate; return []; };
  const d = { teams, resolvePath, runChecks: slow, fetchRepo };
  const p1 = buildSnapshotDetailed("efi", d); // plain, in flight
  let p3;
  p1.then(() => { p3 = buildSnapshotDetailed("efi", { ...d, runChecks: async () => [] }); }); // registered before the refresh waiter: starts a new plain build the instant p1 settles
  const r = buildSnapshotDetailed("efi", { ...d, refresh: true });
  release();
  const [, rr] = await Promise.all([p1, r]);
  await p3;
  assert.equal(fetches, 1, "refresh ran fetchRepo exactly once");
  assert.equal(rr.fetch?.fetched, true);
});

test("security: resolveProject and isSafeGitDir refuse symlinked .git, crafted gitfiles, commondir, and out-of-root worktrees", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, "git-confine-"));
  const other = makeFakeRepo();
  const real = makeFakeRepo();
  try {
    // 1. Symlinked .git directory -> refused
    const symRepo = path.join(dir, "sym-repo");
    fs.mkdirSync(symRepo);
    fs.symlinkSync(path.join(other.clone, ".git"), path.join(symRepo, ".git"));
    assert.equal(isSafeGitDir(symRepo), false);
    assert.equal(inspectGitDir(symRepo).status, 403);
    assert.equal(await resolveProject("efi", { teams: [{ id: "efi", paths: ["s"] }], resolvePath: () => symRepo }), null);

    // 2. Crafted .git file pointing directly to another repo's .git -> refused
    const craftRepo = path.join(dir, "craft-repo");
    fs.mkdirSync(craftRepo);
    fs.writeFileSync(path.join(craftRepo, ".git"), `gitdir: ${path.join(other.clone, ".git")}\n`);
    assert.equal(isSafeGitDir(craftRepo, { allowedRoots: [dir, other.root] }), false);
    assert.equal(inspectGitDir(craftRepo, { allowedRoots: [dir, other.root] }).status, 403);
    assert.equal(await resolveProject("efi", { teams: [{ id: "efi", paths: ["c"] }], resolvePath: () => craftRepo, allowedGitRoots: [dir, other.root] }), null);

    // 3. Regular .git directory with a commondir file -> refused
    const commonRepo = makeFakeRepo();
    try {
      fs.writeFileSync(path.join(commonRepo.clone, ".git", "commondir"), `${path.join(other.clone, ".git")}\n`);
      assert.equal(isSafeGitDir(commonRepo.clone), false);
      assert.equal(inspectGitDir(commonRepo.clone).status, 403);
    } finally {
      commonRepo.cleanup();
    }

    // 4. Genuine linked worktree: refused when outside allowedRoots (or none passed), accepted when inside allowedRoots
    const linked = path.join(dir, "linked-wt");
    git(real.clone, "worktree", "add", "-q", "-b", "wt-branch", linked, "main");
    assert.equal(isSafeGitDir(linked), false, "no allowedRoots fails closed for linked worktree");
    assert.equal(isSafeGitDir(linked, { allowedRoots: [dir] }), false, "commonDirReal outside allowedRoots is refused");
    assert.equal(await resolveProject("efi", { teams: [{ id: "efi", paths: ["l"] }], resolvePath: () => linked, allowedGitRoots: [dir] }), null);
    assert.equal(isSafeGitDir(linked, { allowedRoots: [real.root] }), true, "valid linked worktree inside allowedRoots succeeds");
    assert.equal((await resolveProject("efi", { teams: [{ id: "efi", paths: ["l"] }], resolvePath: () => linked, allowedGitRoots: [real.root] }))?.repoPath, linked);
  } finally {
    other.cleanup();
    real.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("freshness + ref query param: commitDate, fetchedAt, availableRefs, review-branch read without touching main, and 400 on bad refs", async () => {
  clearStorybookCache();
  const f = makeFakeRepo();
  const localRoot = path.join(tmp, "ref-root");
  const stampHome = path.join(tmp, "ref-home");
  fs.mkdirSync(localRoot, { recursive: true });
  const localMw = createVibesquadMiddleware(localRoot, {
    storybook: {
      teams: [{ id: "efi", paths: ["f"] }],
      resolvePath: (p) => (p === "f" ? f.clone : null),
      runChecks: mkChecks([]),
      fetchOpts: { home: stampHome },
    },
  });
  const localSrv = http.createServer((req, res) => localMw(req, res, () => { res.statusCode = 404; res.end("no"); }));
  const localPort = await new Promise((r) => localSrv.listen(0, "127.0.0.1", () => r(localSrv.address().port)));
  const reqJson = (method, url, headers = {}) => new Promise((resolve, reject) => {
    const rq = http.request({ host: "127.0.0.1", port: localPort, method, path: url, headers }, (res) => {
      let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(b) }));
    });
    rq.on("error", reject); rq.end();
  });

  try {
    // 1. Default snapshot includes commitDate, fetchedAt: null (never fetched), defaultRef, availableRefs
    const s0 = await reqJson("GET", "/api/storybook/efi");
    assert.equal(s0.status, 200);
    assert.equal(s0.body.ref, "origin/main");
    assert.equal(s0.body.defaultRef, "origin/main");
    assert.deepEqual(s0.body.availableRefs, ["origin/main"]);
    assert.ok(s0.body.commitDate && Number.isFinite(Date.parse(s0.body.commitDate)));
    assert.equal(s0.body.fetchedAt, null);

    // 2. Refresh records fetchedAt
    const rf = await reqJson("POST", "/api/storybook/efi/refresh", localTokenHeaders());
    assert.equal(rf.status, 200);
    assert.equal(rf.body.fetched, true);
    assert.ok(rf.body.fetchedAt && Number.isFinite(Date.parse(rf.body.fetchedAt)));

    // 3. Create a review branch in a linked worktree with a changed item name; main checkout stays untouched
    const revBranch = "storybook/review-2026-12-26";
    const wtDir = path.join(f.root, "wt-review");
    git(f.clone, "worktree", "add", "-q", "-b", revBranch, wtDir, "origin/main");
    const itemsPath = path.join(wtDir, "data/items.json");
    const updatedItems = fs.readFileSync(itemsPath, "utf8").replace("Scrap Metal", "Salvaged Metal");
    fs.writeFileSync(itemsPath, updatedItems);
    git(wtDir, "add", "data/items.json");
    git(wtDir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "apply review edit");
    const revSha = git(wtDir, "rev-parse", "HEAD");
    const mainHeadBefore = git(f.clone, "rev-parse", "HEAD");
    const mainItemsBefore = fs.readFileSync(path.join(f.clone, "data/items.json"), "utf8");

    // 4. Default snapshot now lists both refs in availableRefs, still reads origin/main data
    const sDef = await reqJson("GET", "/api/storybook/efi");
    assert.equal(sDef.status, 200);
    assert.equal(sDef.body.ref, "origin/main");
    assert.deepEqual(sDef.body.availableRefs, ["origin/main", revBranch]);
    assert.match(JSON.stringify(sDef.body.entities), /Scrap Metal/);
    assert.doesNotMatch(JSON.stringify(sDef.body.entities), /Salvaged Metal/);

    // 5. Explicit ?ref=storybook/review-... reads the applied change without touching main checkout
    const sRev = await reqJson("GET", `/api/storybook/efi?ref=${encodeURIComponent(revBranch)}`);
    assert.equal(sRev.status, 200);
    assert.equal(sRev.body.ref, revBranch);
    assert.equal(sRev.body.sha, revSha);
    assert.ok(sRev.body.commitDate && Number.isFinite(Date.parse(sRev.body.commitDate)));
    assert.match(JSON.stringify(sRev.body.entities), /Salvaged Metal/);
    assert.equal(git(f.clone, "rev-parse", "HEAD"), mainHeadBefore);
    assert.equal(fs.readFileSync(path.join(f.clone, "data/items.json"), "utf8"), mainItemsBefore);

    // 6. Disallowed / invalid refs -> 400
    for (const q of [
      "?ref=main",
      "?ref=origin%2Fnope",
      "?ref=--upload-pack%3Dx",
      "?ref=..%2Fmain",
      "?ref=storybook%2Freview-missing",
      "?ref=origin%2Fmain&ref=storybook%2Freview-2026-12-26",
    ]) {
      const bad = await reqJson("GET", `/api/storybook/efi${q}`);
      assert.equal(bad.status, 400, `expected 400 for ${q}, got ${bad.status}: ${JSON.stringify(bad.body)}`);
    }

    // 7. Cache distinguishes origin/main and review branch even when pointing at the same SHA
    const sameBranch = "storybook/review-2026-12-25";
    git(f.clone, "branch", sameBranch, "origin/main");
    const aSame = await reqJson("GET", "/api/storybook/efi?ref=origin%2Fmain");
    const bSame = await reqJson("GET", `/api/storybook/efi?ref=${encodeURIComponent(sameBranch)}`);
    assert.equal(aSame.body.sha, bSame.body.sha);
    assert.equal(aSame.body.ref, "origin/main");
    assert.equal(bSame.body.ref, sameBranch);
  } finally {
    await new Promise((r) => { localSrv.closeAllConnections?.(); localSrv.close(() => r()); });
    f.cleanup();
  }
});
