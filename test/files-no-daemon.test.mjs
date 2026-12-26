import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, readFileSync, lstatSync, readdirSync, unlinkSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, parse } from "node:path";
import { fsList, fsRead, resolveInCwd, resolveBareName, handleFsRead, handleFsList, handleFsResolve, isUnsafeRoot, confineReq, _resetRescan, listFiles, listFilesAsync, hashRegularFileAsync } from "../server/file-search.mjs";
import { lookupBareName, isBareNameCandidate, _resetBareNames, invalidateBareNameMisses, sameWorkspace } from "../src/fileLinks.ts";
import { vsReadFile, vsListDirectory, VsFilesError } from "../src/vsFiles.ts";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 1, 2]);

const tmpDirs = [];
function rmSafe(root) {
  const links = [];
  let unsure = false; // fail closed: any walk error other than ENOENT means a link might be hiding, so rmSync is skipped
  const walk = (p) => {
    let st; try { st = lstatSync(p); } catch (e) { if (e?.code !== "ENOENT") unsure = true; return; }
    if (st.isSymbolicLink()) { links.push(p); return; }
    if (!st.isDirectory()) return;
    let es; try { es = readdirSync(p); } catch (e) { if (e?.code !== "ENOENT") unsure = true; return; }
    for (const e of es) walk(join(p, e));
  };
  walk(root);
  let survived = unsure;
  for (const p of links) {
    try { unlinkSync(p); } catch { try { rmdirSync(p); } catch {} }
    try { lstatSync(p); survived = true; } catch (e) { if (e?.code !== "ENOENT") survived = true; }
  }
  if (survived) { console.warn(`rmSafe: skipped rmSync of ${root} (a link survived or the walk/lstat was uncertain)`); return; }
  try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
}
test.after(() => { for (const d of tmpDirs) rmSafe(d); });

const root = realpathSync(mkdtempSync(join(tmpdir(), "vs-fs-"))); tmpDirs.push(root);
const outside = realpathSync(mkdtempSync(join(tmpdir(), "vs-out-"))); tmpDirs.push(outside);
mkdirSync(join(root, "docs/art"), { recursive: true });
mkdirSync(join(root, ".git"));
writeFileSync(join(root, "docs/art/pingrid-menu-500.png"), PNG);
writeFileSync(join(root, "README.md"), "hi");
writeFileSync(join(root, ".git/config"), "secret");
writeFileSync(join(outside, "secret.txt"), "nope");
let linked = true;
try { symlinkSync(outside, join(root, "escape"), "junction"); } catch { linked = false; }

test("list works with no daemon: dirs first, .git hidden", () => {
  const r = fsList(root, "");
  assert.deepEqual(r.entries.map((e) => e.name).filter((n) => n !== "escape"), ["docs", "README.md"]);
  assert.ok(!r.entries.some((e) => e.name === ".git"));
  assert.equal(fsList(root, "docs/art").entries[0].path, "docs/art/pingrid-menu-500.png");
});

test("read returns exact binary bytes + image mime", () => {
  const r = fsRead(root, "docs/art/pingrid-menu-500.png");
  assert.deepEqual([...r.bytes], [...PNG]);
  assert.equal(r.mime, "image/png");
  assert.equal(fsRead(root, "README.md").bytes.toString(), "hi");
});

test("path confinement: absolute, traversal, drive, ~, .git, symlink escape", () => {
  for (const bad of ["/etc/passwd", "../x", "docs/../../x", "C:\Windows\win.ini", "~/x", "\\host\share\a"]) {
    const r = fsRead(root, bad);
    assert.ok(r.error, bad);
    assert.ok([400, 403, 404].includes(r.status), bad);
  }
  assert.equal(fsRead(root, ".git/config").status, 404);
  assert.equal(resolveInCwd(root, "nope.txt").status, 404);
  if (linked) assert.equal(fsRead(root, "escape/secret.txt").status, 403);
});

test("size cap returns 413", () => {
  assert.equal(fsRead(root, "docs/art/pingrid-menu-500.png", 3).status, 413);
});

test("bare-name resolution is unique-or-nothing", () => {
  const files = ["docs/art/a.png", "src/a.png", "docs/b.png", "README.md"];
  assert.equal(resolveBareName(files, "b.png").path, "docs/b.png");
  assert.equal(resolveBareName(files, "a.png").path, null);
  assert.equal(resolveBareName(files, "a.png").count, 2);
  assert.equal(resolveBareName(files, "zzz.png").path, null);
  assert.equal(resolveBareName(files, "docs/b.png").path, null);
  assert.ok(isBareNameCandidate("pingrid-menu-500.png"));
  assert.ok(!isBareNameCandidate("e.g"));
  assert.ok(!isBareNameCandidate("docs/x.png"));
});

const mkRes = () => {
  const r = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } };
  return r;
};
const sendJson = (res, code, data) => { res.statusCode = code; res.body = JSON.stringify(data); };

test("HTTP handlers serve confined reads and resolve a bare name end to end", async () => {
  const url = (p, q) => ({ method: "GET", url: `${p}?${new URLSearchParams(q)}` });
  let res = mkRes();
  handleFsRead(url("/x", { cwd: root, path: "docs/art/pingrid-menu-500.png" }), res, [root], sendJson);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "image/png");
  assert.deepEqual([...res.body], [...PNG]);
  res = mkRes();
  handleFsRead(url("/x", { cwd: root, path: "../etc" }), res, [root], sendJson);
  assert.equal(res.statusCode, 400);
  res = mkRes();
  handleFsRead(url("/x", { cwd: outside, path: "secret.txt" }), res, [root], sendJson);
  assert.equal(res.statusCode, 403);
  res = mkRes();
  handleFsList(url("/x", { cwd: root, path: "" }), res, [root], sendJson);
  assert.equal(JSON.parse(res.body).ok, true);
  res = mkRes();
  await handleFsResolve(url("/x", { agentId: "a1", name: "README.md" }), res, () => root, sendJson, [root]);
  assert.equal(JSON.parse(res.body).path, "README.md");
});

test("client: backend unreachable → 'Can't read files', not 'File not found'", async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
    await assert.rejects(vsReadFile("/r", "a.png"), (e) => e instanceof VsFilesError && !e.notFound && /^Can't read files: fetch failed/.test(e.message));
    await assert.rejects(vsListDirectory("/r", ""), (e) => /^Can't read files:/.test(e.message));
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: "not found" }), { status: 404 });
    await assert.rejects(vsReadFile("/r", "a.png"), (e) => e.notFound === true);
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: "cwd is not a known agent or team path" }), { status: 403 });
    await assert.rejects(vsReadFile("/r", "a.png"), (e) => !e.notFound && /Can't read files: cwd is not a known/.test(e.message));
    globalThis.fetch = async () => new Response(PNG, { status: 200, headers: { "content-type": "image/png", "x-vs-size": "8" } });
    const ok = await vsReadFile("/r", "a.png");
    assert.equal(ok.mime, "image/png");
    assert.deepEqual([...ok.bytes], [...PNG]);
  } finally { globalThis.fetch = real; }
});

test("client: bare name links only when the server returns exactly one path in THIS workspace", async () => {
  _resetBareNames();
  const fake = (path, cwd = "/ws") => async () => ({ json: async () => ({ ok: true, path, cwd }) });
  assert.equal(lookupBareName("ag", "/ws", "pingrid-menu-500.png", fake("docs/art/pingrid-menu-500.png")), undefined);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(lookupBareName("ag", "/ws", "pingrid-menu-500.png"), "docs/art/pingrid-menu-500.png");
  lookupBareName("ag", "/ws", "dup.png", fake(null));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(lookupBareName("ag", "/ws", "dup.png"), null);
  assert.equal(lookupBareName("ag", "/ws", "e.g"), null);
});

test("client: early miss (workspace not known yet) is not cached; the lookup works once the workspace arrives", async () => {
  _resetBareNames();
  let calls = 0;
  const fake = async () => { calls++; return { json: async () => ({ ok: true, path: "docs/a.png", cwd: "/ws" }) }; };
  assert.equal(lookupBareName("ag", undefined, "a.png", fake), null);
  assert.equal(calls, 0, "no workspace, no request, nothing cached");
  assert.equal(lookupBareName("ag", "/ws", "a.png", fake), undefined);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(lookupBareName("ag", "/ws", "a.png"), "docs/a.png");
  // a verdict-less answer (server error) is retried, and a reconnect/workspace update re-asks every unresolved name
  let n = 0;
  const flaky = async () => (++n === 1 ? { json: async () => ({ ok: false, error: "unknown agent" }) } : { json: async () => ({ ok: true, path: "b.png", cwd: "/ws" }) });
  lookupBareName("ag", "/ws", "b.png", flaky);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(lookupBareName("ag", "/ws", "b.png", flaky), null, "failure is not a cached verdict, only throttled");
  invalidateBareNameMisses();
  assert.equal(lookupBareName("ag", "/ws", "b.png", flaky), undefined);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(lookupBareName("ag", "/ws", "b.png"), "b.png");
});

test("client: a stale or mismatched resolver answer never becomes the new workspace's hit", async () => {
  _resetBareNames();
  // The server still sees the OLD workspace while the browser already shows the new one: the echoed cwd differs, so reject.
  const stale = async () => ({ json: async () => ({ ok: true, path: "docs/old.md", cwd: "/old" }) });
  lookupBareName("ag", "/new", "old.md", stale);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(lookupBareName("ag", "/new", "old.md"), null, "rejected, throttled, not a hit");
  // A hit cached for the old workspace does not answer for the new one (key includes the workspace).
  _resetBareNames();
  const good = async () => ({ json: async () => ({ ok: true, path: "docs/x.md", cwd: "/old" }) });
  lookupBareName("ag", "/old", "x.md", good);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(lookupBareName("ag", "/old", "x.md"), "docs/x.md");
  assert.equal(lookupBareName("ag", "/new", "x.md", async () => ({ json: async () => ({ ok: true, path: null, cwd: "/new" }) })), undefined);
  assert.equal(sameWorkspace("C:\\Repo\\", "c:/repo"), true);
  assert.equal(sameWorkspace("/a/b", "/a/B"), false);
});

test("server: resolve echoes the workspace it resolved in", async () => {
  const res = mkRes();
  await handleFsResolve({ method: "GET", url: "/x?agentId=a1&name=README.md" }, res, () => root, sendJson, [root]);
  assert.equal(JSON.parse(res.body).cwd, root);
});

test("server: guarded read is bound to the source agent's authoritative workspace (mismatch rejected before reading)", async () => {
  const other = outside;
  const url = (p, q) => ({ method: "GET", url: `${p}?${new URLSearchParams(q)}` });
  {
    const read = async (q, cwdFor) => { const res = mkRes(); await handleFsRead(url("/x", q), res, [root, other], sendJson, undefined, undefined, cwdFor); return { status: res.statusCode ?? 200, body: String(res.body) }; };
    const q = { cwd: root, path: "README.md", guard: "download", agentId: "a1" };
    const ok = await read(q, async () => root);
    assert.equal(ok.status, 200);
    const moved = await read(q, async () => other); // the server now associates the agent with another workspace
    assert.equal(moved.status, 409);
    assert.match(moved.body, /workspace changed/);
    assert.ok(!/"hi"|^hi$/.test(moved.body), "nothing from the file leaked");
    const unknown = await read(q, async () => "");
    assert.equal(unknown.status, 409);
    const noAgent = await read({ cwd: root, path: "README.md", guard: "attach" }, async () => root);
    assert.equal(noAgent.status, 400);
  }
});

test("wiring: Files dock uses the VS server, file links don't select the message", () => {
  const fp = src("src/FilesPanel.tsx");
  assert.ok(!/daemonClient\.(readFile|listDirectory)/.test(fp));
  assert.match(fp, /data-testid="files-read-error"/);
  assert.match(fp, /data-testid="files-tree-error"/);
  assert.match(src("src/Timeline.tsx"), /classList\?\.contains\("tl-file-link"\)\) names\.push\("\.tl-actions"\)/);
});

// ── runner (rn-) agents + junction escape + gate ─────────────────────────────────────────────
import { agentCwdFor, agentCwdStrict, isGatedRead } from "../server/vibesquad-api.mjs";
import { mkdtempSync as mk } from "node:fs";

test("agentCwdFor: rn- id resolves via the runner record (API first, then its on-disk log), then root", async () => {
  const repoRoot = join(root, "repo-root");
  const wt = join(root, "wt-lane");
  // 1. live runner API wins
  const fake = { fetchAgent: async (id) => ({ agent: { id, cwd: wt } }) };
  assert.equal(await agentCwdFor("rn-abc123", repoRoot, { runner: fake }), wt);
  // 2. runner API down → on-disk runner log (VIBESQUAD_HOME/runner/agents/<id>.jsonl)
  const home = mk(join(tmpdir(), "vs-home-")); tmpDirs.push(home);
  mkdirSync(join(home, "runner/agents"), { recursive: true });
  writeFileSync(join(home, "runner/agents/rn-disk1.jsonl"), JSON.stringify({ type: "created", ts: 1, provider: "p", model: "m", cwd: wt, meta: {} }) + "\n");
  const prev = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  try {
    const down = { fetchAgent: async () => { throw new Error("RUNNER_DOWN"); } };
    assert.equal(await agentCwdFor("rn-disk1", repoRoot, { runner: down }), wt);
    // 3. unknown rn- id and malformed ids fall back to the repo root
    assert.equal(await agentCwdFor("rn-nope", repoRoot, { runner: down }), repoRoot);
    assert.equal(await agentCwdFor("../evil", repoRoot, { runner: down }), repoRoot); // generic Files reads keep the repo-root fallback
    // The STRICT resolver (both chat endpoints, guarded reads) never falls back: unresolved is null
    assert.equal(await agentCwdStrict("rn-disk1", { runner: down }), wt);
    assert.equal(await agentCwdStrict("rn-nope", { runner: down }), null);
    assert.equal(await agentCwdStrict("../evil", { runner: down }), null);
    assert.equal(await agentCwdStrict("not-a-runner", { runner: down }), null);
    assert.equal(await agentCwdStrict("rn-nocwd", { runner: { fetchAgent: async () => ({ agent: {} }) } }), null);
  } finally {
    if (prev === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prev;
  }
});

test("fs/resolve uses the runner agent's worktree, not the repo root", async () => {
  const wt = realpathSync(mkdtempSync(join(tmpdir(), "vs-wt-"))); tmpDirs.push(wt);
  writeFileSync(join(wt, "only-in-worktree.png"), PNG);
  const res = mkRes();
  await handleFsResolve({ method: "GET", url: "/x?agentId=rn-abc123&name=only-in-worktree.png" }, res, (id) => agentCwdFor(id, root, { runner: { fetchAgent: async () => ({ agent: { cwd: wt } }) } }), sendJson, [wt]);
  assert.equal(JSON.parse(res.body).path, "only-in-worktree.png");
});

test("junction/symlink escape (worktree node_modules) is blocked for read, list and nested paths", () => {
  const wt = realpathSync(mkdtempSync(join(tmpdir(), "vs-wt2-"))); tmpDirs.push(wt);
  writeFileSync(join(outside, "stolen.txt"), "x");
  mkdirSync(join(outside, "pkg"), { recursive: true });
  writeFileSync(join(outside, "pkg/a.js"), "x");
  let ok = true;
  try { symlinkSync(outside, join(wt, "node_modules"), "junction"); } catch { ok = false; }
  if (!ok) return;
  assert.equal(fsRead(wt, "node_modules/stolen.txt").status, 403);
  assert.equal(fsRead(wt, "node_modules/pkg/a.js").status, 403);
  assert.equal(fsList(wt, "node_modules").status, 403);
  assert.equal(fsList(wt, "node_modules/pkg").status, 403);
});

test("new routes sit behind the same owner gate as the other /__vibesquad file reads", () => {
  for (const p of ["/__vibesquad/fs/list", "/__vibesquad/fs/read", "/__vibesquad/fs/resolve", "/__vibesquad/files"]) {
    assert.equal(isGatedRead(p, p), true, p);
  }
});

test("browse roots: home dir and drive/filesystem roots are unsafe, a normal workspace is not", () => {
  assert.equal(isUnsafeRoot(homedir()), true);
  assert.equal(isUnsafeRoot(parse(root).root), true);
  assert.equal(isUnsafeRoot(""), true);
  assert.equal(isUnsafeRoot(root), false);
});

test("resolveInCwd refuses ~/.ssh, ~/.vibesquad, ~/.paseo contents but allows a workspace that lives inside ~/.paseo", () => {
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "vs-home2-"))); tmpDirs.push(fakeHome);
  mkdirSync(join(fakeHome, ".ssh"));
  writeFileSync(join(fakeHome, ".ssh/id_rsa"), "k");
  mkdirSync(join(fakeHome, ".paseo/worktrees/w1"), { recursive: true });
  writeFileSync(join(fakeHome, ".paseo/worktrees/w1/ok.txt"), "fine");
  writeFileSync(join(fakeHome, ".paseo/config.json"), "secret");
  const saved = { u: process.env.USERPROFILE, h: process.env.HOME };
  process.env.USERPROFILE = fakeHome; process.env.HOME = fakeHome;
  try {
    assert.equal(fsRead(fakeHome, ".ssh/id_rsa").status, 404);
    assert.equal(fsRead(fakeHome, ".paseo/config.json").status, 404);
    assert.equal(fsList(fakeHome, ".ssh").status, 404);
    assert.equal(fsRead(join(fakeHome, ".paseo/worktrees/w1"), "ok.txt").bytes.toString(), "fine");
  } finally {
    if (saved.u === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.u;
    if (saved.h === undefined) delete process.env.HOME; else process.env.HOME = saved.h;
  }
});

test("confineReq: a 403 rescans roots at most once per 5s", () => {
  _resetRescan();
  let fresh = 0;
  const roots = (f) => { if (f) fresh++; return [root]; };
  const bad = outside; // not under any root → 403
  assert.equal(confineReq(bad, roots, 1_000_000).status, 403);
  assert.equal(confineReq(bad, roots, 1_001_000).status, 403);
  assert.equal(confineReq(bad, roots, 1_004_999).status, 403);
  assert.equal(fresh, 1);
  assert.equal(confineReq(bad, roots, 1_005_001).status, 403);
  assert.equal(fresh, 2);
  assert.equal(confineReq(root, roots, 1_005_002).cwd, root); // allowed cwd never rescans
  assert.equal(fresh, 2);
});

test("fs/resolve confines the agent cwd (outside every root -> 403) and listFiles canonicalizes its cache key", async () => {
  const res = mkRes();
  await handleFsResolve({ method: "GET", url: "/x?agentId=rn-x&name=a.png" }, res, async () => outside, sendJson, [root]);
  assert.equal(res.statusCode, 403);
  const a = listFiles(root);
  writeFileSync(join(root, "late.md"), "x");
  assert.strictEqual(listFiles(join(root, "docs", "..")), a); // same real dir -> same cached entry
});

test("agentCwdFor prefers the on-disk runner record over the HTTP API", async () => {
  const wt = join(root, "wt-disk");
  const home = mkdtempSync(join(tmpdir(), "vs-home3-")); tmpDirs.push(home);
  mkdirSync(join(home, "runner/agents"), { recursive: true });
  writeFileSync(join(home, "runner/agents/rn-first.jsonl"), JSON.stringify({ type: "created", ts: 1, provider: "p", model: "m", cwd: wt, meta: {} }) + "\n");
  const prev = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  let calls = 0;
  try {
    assert.equal(await agentCwdFor("rn-first", root, { runner: { fetchAgent: async () => { calls++; return { agent: { cwd: "/http" } }; } } }), wt);
    assert.equal(calls, 0);
  } finally {
    if (prev === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prev;
  }
});

test("strict source resolver: unresolved agent is rejected by resolve and by guarded read, never answered from the repo root", async () => {
  const down = { fetchAgent: async () => { throw new Error("RUNNER_DOWN"); } };
  const strict = (id) => agentCwdStrict(id, { runner: down });
  const res = mkRes();
  await handleFsResolve({ method: "GET", url: "/x?agentId=rn-ghost&name=README.md" }, res, strict, sendJson, [root]);
  assert.equal(res.statusCode, 404);
  assert.equal(JSON.parse(res.body).ok, false);
  const rd = mkRes();
  const q = new URLSearchParams({ cwd: root, path: "README.md", guard: "download", agentId: "rn-ghost" });
  await handleFsRead({ method: "GET", url: `/x?${q}` }, rd, [root], sendJson, undefined, undefined, strict);
  assert.equal(rd.statusCode, 409, "expected workspace == repo root must not pass when no source cwd was established");
});

test("client: platform-aware workspace identity (POSIX backslash is a name character)", () => {
  assert.equal(sameWorkspace("/ws/a\\b", "/ws/a/b"), false);
  assert.equal(sameWorkspace("/ws/a\\b", "/ws/a\\b/"), true);
  assert.equal(sameWorkspace("C:\\Repo\\", "c:/repo"), true);
  assert.equal(sameWorkspace("C:\\Repo", "/repo"), false);
});

test("client: in-flight answer that lands after an invalidation installs no miss and no cooldown; the lookup is asked again", async () => {
  _resetBareNames();
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = async () => { await gate; return { json: async () => ({ ok: false, error: "restarting" }) }; };
  lookupBareName("ag", "/ws", "late.png", slow);
  invalidateBareNameMisses(); // reconnect while the request is in flight
  release();
  await new Promise((r) => setTimeout(r, 5));
  const good = async () => ({ json: async () => ({ ok: true, path: "docs/late.png", cwd: "/ws" }) });
  assert.equal(lookupBareName("ag", "/ws", "late.png", good), undefined, "no cooldown from the stale failure: asked again at once");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(lookupBareName("ag", "/ws", "late.png"), "docs/late.png");
});

test("client: a transient failure notifies subscribers after the cooldown so a quiet timeline recovers", async () => {
  _resetBareNames();
  const { subscribeBareNames, bareNamesVersion } = await import("../src/fileLinks.ts");
  let woke = 0;
  const off = subscribeBareNames(() => woke++);
  const realST = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...a) => { delays.push(ms); return realST(fn, 0, ...a); };
  try {
    lookupBareName("ag", "/ws", "flaky.png", async () => { throw new Error("net"); });
    await new Promise((r) => realST(r, 20));
  } finally { globalThis.setTimeout = realST; off(); }
  assert.ok(delays.some((d) => d >= 5000), "a wake-up is scheduled for the end of the cooldown");
  assert.ok(woke >= 1, "subscribers were notified");
  assert.ok(bareNamesVersion() > 0);
});

test("client: roster removal clears the recorded browser cwd", async () => {
  const { setAgentCwd, getAgentCwd, clearAgentCwd } = await import("../src/attachments.ts");
  setAgentCwd("gone1", "/ws/x");
  assert.equal(getAgentCwd("gone1"), "/ws/x");
  clearAgentCwd("gone1");
  assert.equal(getAgentCwd("gone1"), undefined);
});

test("server: POSIX backslash in a git path is a literal name, not a separator (no phantom bare-name match)", async () => {
  const { parseLsFiles, resolveBareName } = await import("../server/file-search.mjs");
  if (process.platform === "win32") return;
  const { files } = parseLsFiles("docs\\a.md\0docs/a.md\0");
  assert.deepEqual(files, ["docs\\a.md", "docs/a.md"]);
  assert.deepEqual(resolveBareName(["docs\\a.md"], "a.md"), { path: null, count: 0 });
  assert.equal(resolveBareName(["docs/a.md"], "a.md").path, "docs/a.md");
});

test("r10: guarded reads refuse backslash paths on POSIX (no wrong-file mapping); win32 keeps separator; unguarded unchanged", async () => {
  const { guardedBackslashRefused } = await import("../server/file-search.mjs");
  const d = realpathSync(mkdtempSync(join(tmpdir(), "vs-bs-"))); tmpDirs.push(d);
  mkdirSync(join(d, "docs"));
  writeFileSync(join(d, "docs/Guide.md"), "guide");
  writeFileSync(join(d, "secret.md"), "secret");
  for (const g of ["download", "attach"]) {
    const a = fsRead(d, "docs\\Guide.md", undefined, g, "linux");
    assert.equal(a.status, 404); assert.ok(!a.bytes);
    assert.equal(fsRead(d, ".\\secret.md", undefined, g, "linux").status, 404);
    assert.equal(fsRead(d, "docs/Guide.md", undefined, g, "linux").bytes.toString(), "guide");
    // win32: backslash is a separator, so the guarded read maps to docs/Guide.md
    assert.equal(fsRead(d, "docs\\Guide.md", undefined, g, "win32").bytes?.toString(), "guide");
  }
  if (process.platform !== "win32") {
    assert.equal(fsRead(d, "docs\\Guide.md", undefined, "download").status, 404);
    assert.equal(fsRead(d, "docs\\Guide.md").bytes.toString(), "guide"); // unguarded Files read unchanged
    assert.equal(fsRead(d, ".\\secret.md").bytes.toString(), "secret");
  }
  assert.equal(guardedBackslashRefused("a\\b", "linux"), true);
  assert.equal(guardedBackslashRefused("a\\b", "win32"), false);
  assert.equal(guardedBackslashRefused("a/b", "linux"), false);
});

test("L4: fingerprints refresh=1 is coalesced during cooldown and allowed again afterward", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vs-fp-cool-"))); tmpDirs.push(dir);
  const payload = Buffer.from("DUPE-CONTENT-123456");
  writeFileSync(join(dir, "a.png"), payload);
  writeFileSync(join(dir, "b.png"), payload);

  const t0 = 1_000_000;
  const first = await listFilesAsync(dir, { media: true, fingerprints: true, now: t0 });
  assert.match(first.hashes["a.png"], /^[0-9a-f]{64}$/);
  assert.equal(first.hashes["a.png"], first.hashes["b.png"]);

  // Add a third file and hammer refresh=1 within the 5s cooldown -> returns cached snapshot
  writeFileSync(join(dir, "c.png"), payload);
  const coalesced = await listFilesAsync(dir, { media: true, fingerprints: true, refresh: true, now: t0 + 1_000 });
  assert.strictEqual(coalesced, first);

  // After cooldown expires -> refresh=1 runs a fresh scan and sees c.png
  const refreshed = await listFilesAsync(dir, { media: true, fingerprints: true, refresh: true, now: t0 + 5_001 });
  assert.notStrictEqual(refreshed, first);
  assert.equal(refreshed.hashes["c.png"], refreshed.hashes["a.png"]);
});

test("L4: hashRegularFileAsync fails closed on symlinked intermediate dir or mismatched inode", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vs-fp-sym-"))); tmpDirs.push(dir);
  const extDir = realpathSync(mkdtempSync(join(tmpdir(), "vs-fp-ext-"))); tmpDirs.push(extDir);
  mkdirSync(join(dir, "sub"), { recursive: true });
  const inside = join(dir, "sub/a.png");
  const data = Buffer.from("SAME-SIZE-BYTES!!");
  writeFileSync(inside, data);
  const st = lstatSync(inside);

  // Valid regular file hashes cleanly
  const okHash = await hashRegularFileAsync(dir, "sub/a.png", inside, { size: st.size, dev: st.dev, ino: st.ino });
  assert.match(okHash, /^[0-9a-f]{64}$/);

  // Wrong inode fails closed even when size matches
  const badIno = await hashRegularFileAsync(dir, "sub/a.png", inside, { size: st.size, dev: st.dev, ino: st.ino + 1 });
  assert.equal(badIno, undefined);

  // Swapping the intermediate directory for a symlink pointing outside cwd fails closed
  const extFile = join(extDir, "a.png");
  writeFileSync(extFile, data);
  rmSync(join(dir, "sub"), { recursive: true });
  try { symlinkSync(extDir, join(dir, "sub"), "dir"); } catch { return; }
  const escaped = await hashRegularFileAsync(dir, "sub/a.png", inside, { size: st.size, dev: st.dev, ino: st.ino });
  assert.equal(escaped, undefined);
});
