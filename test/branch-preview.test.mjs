import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { checkRef, freePort, isOurPreview, listPreviews, startPreview, stopPreview } from "../server/branch-preview.mjs";
import { getJudgingSession, getVersion, listVersions, pinJudgingSession, registerVersion } from "../server/playable-versions.mjs";

const tmp = process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp", "ts2");
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
const listening = (port) => new Promise((ok) => { const c = connect({ port, host: "127.0.0.1" }); c.once("connect", () => { c.destroy(); ok(true); }); c.once("error", () => ok(false)); });
const fakeBuild = async (cwd) => { mkdirSync(join(cwd, "dist"), { recursive: true }); writeFileSync(join(cwd, "dist", "index.html"), "<h1>preview</h1>"); };

function fixture(t) {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "bp-"));
  const repo = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home");
  mkdirSync(repo); mkdirSync(root); mkdirSync(home);
  git(repo, "init", "-q", "-b", "master");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one");
  git(repo, "branch", "feat/x");
  const live = join(base, "runtime"); mkdirSync(live); writeFileSync(join(live, "build-stamp.json"), "{}");
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
    for (const p of listPreviews("demo", { home })) {
      try { await stopPreview({ project: "demo", ref: p.ref, repoRoot: repo, root, home }); } catch {
        if (isOurPreview(p)) { try { process.kill(p.pid, "SIGTERM"); } catch {} }
      }
    }
    rmSync(base, { recursive: true, force: true });
  });
  return { base, repo, root, home, live, opts: { homeDir: home }, cleanup: (fn) => cleanups.push(fn) };
}

test("preview serves on its own port, registers the sha, leaves live dirs alone, stop frees port + scratch", async (t) => {
  const f = fixture(t);
  const before = readdirSync(f.live).join();
  const sha = git(f.repo, "rev-parse", "feat/x");
  const p = await startPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts });
  f.cleanup(() => stopPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home }));
  assert.equal(p.sha, sha);
  assert.notEqual(p.port, 4180);
  assert.match(p.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(await (await fetch(p.url)).text(), "<h1>preview</h1>");
  assert.equal((await fetch(p.url, { method: "POST" })).status, 405);
  assert.equal((await fetch(p.url + "..%2f..%2fetc/passwd")).status, 200); // falls back to index.html, never the file
  assert.equal(await (await fetch(p.url + "..%2f..%2fetc/passwd")).text(), "<h1>preview</h1>");
  const v = getVersion("demo", p.versionId, f.opts);
  assert.equal(v.commit, sha);
  assert.equal(v.branch, "feat/x");
  assert.equal(listVersions("demo", f.opts).length, 1);
  assert.equal(readdirSync(f.live).join(), before);
  assert.ok(p.scratch.startsWith(join(f.root, "demo") + "/"));
  assert.equal(listPreviews("demo", { home: f.home })[0].running, true);
  const again = await startPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts });
  assert.equal(again.reused, true);
  assert.equal(again.port, p.port);

  const r = await stopPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home });
  assert.equal(r.stopped, true);
  for (let i = 0; i < 30 && (await listening(p.port)); i++) await new Promise((r2) => setTimeout(r2, 100));
  assert.equal(await listening(p.port), false);
  assert.equal(existsSync(p.scratch), false);
  assert.equal(listPreviews("demo", { home: f.home }).length, 0);
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});

test("bad refs are refused before git or scratch is touched", async (t) => {
  const f = fixture(t);
  for (const ref of ["--upload-pack=x", "../etc", "a/../b", "", "x y", "a;b", "refs/heads/", "-f"]) {
    assert.throws(() => checkRef(ref), { code: "BAD_REF" }, ref);
  }
  await assert.rejects(startPreview({ project: "demo", ref: "no-such-branch", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts }), { code: "BAD_REF" });
  assert.deepEqual(readdirSync(f.root), []);
  assert.equal(listVersions("demo", f.opts).length, 0);
});

test("failed build cleans the scratch worktree and registers nothing", async (t) => {
  const f = fixture(t);
  await assert.rejects(startPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: async () => { throw new Error("boom"); }, registerOpts: f.opts }), /boom/);
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
  assert.equal(listVersions("demo", f.opts).length, 0);
});

// ---- TS7: pinned preview, badge, hits ----
import { addHit, checkRepro, listHits, verifyHit } from "../server/preview-hits.mjs";
import { previewStatus } from "../server/branch-preview.mjs";

const commit = (repo, msg, file) => {
  if (file) writeFileSync(join(repo, file[0]), file[1]);
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", msg);
  return git(repo, "rev-parse", "HEAD");
};

test("pin does not advance without refresh; refresh advances and badge numbers are right; sweep guard present", async (t) => {
  const f = fixture(t);
  const o = { project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts };
  const pinned = git(f.repo, "rev-parse", "feat/x");
  const p = await startPreview(o);
  f.cleanup(() => stopPreview(o));
  assert.equal(p.pinnedSha, pinned);
  assert.equal(p.behind, 0);
  assert.ok(existsSync(join(p.scratch, ".vs-keep")));
  // branch moves 2 commits ahead
  git(f.repo, "checkout", "-q", "feat/x");
  commit(f.repo, "two"); const tip = commit(f.repo, "three");
  const again = await startPreview(o);
  assert.equal(again.reused, true);
  assert.equal(again.pinnedSha, pinned);
  assert.equal(again.port, p.port);
  const live = await (await fetch(p.url + "__preview.json")).json();
  assert.deepEqual({ pinnedSha: live.pinnedSha, tipSha: live.tipSha, behind: live.behind, resolved: live.resolved }, { pinnedSha: pinned, tipSha: tip, behind: 2, resolved: 0 });
  assert.equal(previewStatus({ project: "demo", ref: "feat/x", home: f.home }).behind, 2);
  assert.equal(listVersions("demo", f.opts).length, 1);
  // a hit resolved on the newer commit counts
  const hit = await addHit({ project: "demo", ref: "feat/x", sha: pinned, text: "x broken", repro: ["node", "ok.mjs"], home: f.home });
  assert.equal(hit.sha, pinned);
  const ok = join(f.repo, "ok.mjs"); writeFileSync(ok, "process.exit(0)");
  commit(f.repo, "four", ["ok.mjs", "process.exit(0)"]);
  const v = await verifyHit({ project: "demo", id: hit.id, repoRoot: f.repo, root: f.root, home: f.home });
  assert.equal(v.status, "resolved");
  assert.equal((await (await fetch(p.url + "__preview.json")).json()).resolved, 1);
  // explicit refresh advances the pin
  const newTip = git(f.repo, "rev-parse", "feat/x");
  const r = await startPreview({ ...o, refresh: true });
  assert.equal(r.pinnedSha, newTip);
  assert.equal(r.behind, 0);
  assert.equal(r.resolved, 0);
  assert.notEqual(r.versionId, p.versionId);
  assert.equal(getVersion("demo", r.versionId, f.opts).commit, newTip);
  assert.equal(listVersions("demo", f.opts).length, 2);
});

test("hit tagged with sha; repro pass on HEAD auto-closes, fail keeps open", async (t) => {
  const f = fixture(t);
  commit(f.repo, "base", ["pass.mjs", "process.exit(0)"]);
  writeFileSync(join(f.repo, "fail.mjs"), "process.exit(3)");
  const head = commit(f.repo, "head", ["fail.mjs", "process.exit(3)"]);
  const mk = (repro) => addHit({ project: "demo", ref: "master", sha: head, text: "bug", repro, home: f.home });
  const a = await mk(["node", "pass.mjs"]), b = await mk(["node", "fail.mjs"]), c = await mk(null);
  assert.equal(a.sha, head);
  const o = { project: "demo", repoRoot: f.repo, root: f.root, home: f.home };
  assert.equal((await verifyHit({ ...o, id: a.id })).status, "resolved");
  const vb = await verifyHit({ ...o, id: b.id });
  assert.equal(vb.status, "open");
  assert.equal(vb.lastVerify.code, 3);
  await assert.rejects(verifyHit({ ...o, id: c.id }), { code: "NO_REPRO" });
  assert.equal(listHits("demo", { status: "open", home: f.home }).length, 2);
  assert.equal(listHits("demo", { status: "resolved", home: f.home })[0].resolvedSha, head);
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});

test("unsafe repro refused", async (t) => {
  const f = fixture(t);
  for (const r of ["rm -rf /", ["sh", "-c", "id"], ["bash"], ["node", "/etc/passwd"], ["node", "../x.js"], ["node", "-e", "1"], ["git", "push"], [], ["node", 5], ["node", "a\0b"], ["npm", "~/x"]]) {
    assert.throws(() => checkRepro(r), { code: "UNSAFE_REPRO" }, JSON.stringify(r));
    await assert.rejects(addHit({ project: "demo", ref: "master", sha: "abcdef0", text: "t", repro: r, home: f.home }), { code: "UNSAFE_REPRO" });
  }
  assert.deepEqual(checkRepro(["node", "test/a.mjs", "--flag"]), ["node", "test/a.mjs", "--flag"]);
  assert.equal(listHits("demo", { home: f.home }).length, 0);
});

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitUntil = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return Boolean(await fn());
};

test("idea-2991: branch-preview-serve exits promptly and releases port when piped stdin closes", async (t) => {
  const f = fixture(t);
  const dist = join(f.base, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.html"), "<h1>stdin-watch</h1>");
  const port = await freePort();
  const serveScript = new URL("../server/branch-preview-serve.mjs", import.meta.url).pathname;
  const child = spawn(process.execPath, [serveScript, dist, String(port)], { stdio: ["pipe", "pipe", "ignore"] });
  f.cleanup(() => {
    if (child.exitCode === null && child.signalCode === null) { try { child.kill("SIGKILL"); } catch {} }
  });
  await new Promise((ok, no) => {
    let buf = "";
    const timer = setTimeout(() => no(new Error("preview server did not report ready")), 5000);
    child.stdout.on("data", (d) => { buf += d; if (/preview .* on \d+/.test(buf)) { clearTimeout(timer); ok(); } });
    child.once("exit", (code) => { clearTimeout(timer); no(new Error(`exited early (${code})`)); });
  });
  assert.equal(await listening(port), true);
  const exited = new Promise((ok) => child.once("exit", (code, sig) => ok({ code, sig })));
  child.stdin.end();
  const res = await Promise.race([exited, new Promise((_, no) => setTimeout(() => no(new Error("server did not exit on stdin close")), 3000))]);
  assert.equal(res.code, 0);
  assert.equal(await waitUntil(async () => !(await listening(port))), true, "port must be released");
});

test("idea-2991: preview server exits promptly and releases port when parent test process is SIGKILLed", async (t) => {
  const f = fixture(t);
  const bpUrl = new URL("../server/branch-preview.mjs", import.meta.url).href;
  const script = `
    import { mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { startPreview } from ${JSON.stringify(bpUrl)};
    process.stdin.resume();
    process.stdin.once("end", () => process.exit(0));
    process.stdin.once("close", () => process.exit(0));
    setTimeout(() => process.exit(0), 30_000).unref();
    const fakeBuild = async (cwd) => { mkdirSync(join(cwd, "dist"), { recursive: true }); writeFileSync(join(cwd, "dist", "index.html"), "<h1>kill</h1>"); };
    const p = await startPreview({ project: "demo", ref: "feat/x", repoRoot: ${JSON.stringify(f.repo)}, root: ${JSON.stringify(f.root)}, home: ${JSON.stringify(f.home)}, build: fakeBuild, registerOpts: { homeDir: ${JSON.stringify(f.home)} } });
    process.stdout.write(JSON.stringify({ pid: p.pid, port: p.port, cfg: p.cfg }) + "\\n");
  `;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, NODE_TEST_CONTEXT: "child-v8" },
  });
  parent.stdin.on("error", () => {});
  let preview = null;
  f.cleanup(async () => {
    if (parent.exitCode === null && parent.signalCode === null) {
      try { parent.kill("SIGKILL"); } catch {}
    }
    if (preview) {
      try { await stopPreview({ project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home }); } catch {}
      if (isOurPreview(preview)) { try { process.kill(preview.pid, "SIGKILL"); } catch {} }
    }
  });
  preview = await new Promise((ok, no) => {
    let out = "", err = "";
    const timer = setTimeout(() => no(new Error(`parent timed out: ${err}`)), 10_000);
    parent.stderr.on("data", (d) => { err += d; });
    parent.stdout.on("data", (d) => {
      out += d;
      const line = out.split("\n").find((l) => l.startsWith("{"));
      if (line) { clearTimeout(timer); ok(JSON.parse(line)); }
    });
    parent.once("exit", (code) => { clearTimeout(timer); no(new Error(`parent exited early (${code}): ${err}`)); });
  });
  const previewPort = preview.port;
  assert.equal(pidAlive(preview.pid), true);
  assert.equal(await listening(previewPort), true);
  // Abruptly kill the parent test process (t.after never runs)
  parent.kill("SIGKILL");
  const previewGone = await waitUntil(() => !pidAlive(preview.pid), 3000);
  if (previewGone) preview = null;
  assert.equal(previewGone, true, "preview server must exit when parent dies");
  assert.equal(await waitUntil(async () => !(await listening(previewPort)), 3000), true, "port must be released after parent dies");
});

test("idea-2991: fixture teardown stops preview server before deleting state dir", async (t) => {
  let leaked = null;
  await t.test("inner subtest relying on fixture cleanup", async (sub) => {
    const f = fixture(sub);
    const o = { project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts };
    const p = await startPreview(o);
    f.cleanup(() => stopPreview(o));
    leaked = { pid: p.pid, port: p.port };
    assert.equal(await listening(p.port), true);
  });
  assert.ok(leaked);
  assert.equal(await waitUntil(() => !pidAlive(leaked.pid), 3000), true, "preview server must be stopped when subtest finishes");
  assert.equal(await waitUntil(async () => !(await listening(leaked.port)), 3000), true, "port must be released when subtest finishes");
});

test("idea-3176: same-SHA dead-server restart keeps pinned version and judging undo target", async (t) => {
  const f = fixture(t);
  const o = { project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts };
  const p = await startPreview(o);
  f.cleanup(() => stopPreview(o));
  // Register a second version and pin it so p.versionId becomes previousPinnedVersionId (undo target).
  await pinJudgingSession("demo", p.versionId, f.opts);
  const other = await registerVersion({ project: "demo", kind: "worktree", branch: "master", commit: git(f.repo, "rev-parse", "master"), title: "other" }, f.opts);
  await pinJudgingSession("demo", other.versionId, f.opts);
  assert.equal(getJudgingSession("demo", f.opts).previousPinnedVersionId, p.versionId);

  // Kill the preview server abruptly (simulating a dead server with scratch still on disk).
  process.kill(p.pid, "SIGKILL");
  assert.equal(await waitUntil(() => !pidAlive(p.pid), 3000), true);

  // A failed same-SHA restart must NOT prune the existing pinned version or clear previousPinnedVersionId,
  // and must clear its dead port/url/runnablePath so the kept version never points at a dead port.
  await assert.rejects(
    startPreview({ ...o, build: async () => { throw new Error("transient build failure"); } }),
    /transient build failure/,
  );
  const keptAfterFail = getVersion("demo", p.versionId, f.opts);
  assert.equal(keptAfterFail.status, "ready", "failed same-SHA restart must not prune pinned version");
  assert.equal(keptAfterFail.launchScript, null, "kept version must not point at dead launchScript");
  assert.equal(keptAfterFail.runnablePath, null, "kept version must not point at deleted scratch");
  assert.equal(keptAfterFail.meta?.port, null, "kept version must not point at dead port");
  assert.equal(keptAfterFail.meta?.url, null, "kept version must not point at dead url");
  assert.equal(getJudgingSession("demo", f.opts).previousPinnedVersionId, p.versionId, "judging undo target must survive failed same-SHA restart");

  // A succeeding same-SHA restart reuses the version, restores live port/url, and keeps undo target.
  const p2 = await startPreview(o);
  assert.equal(p2.versionId, p.versionId);
  const liveAgain = getVersion("demo", p.versionId, f.opts);
  assert.equal(liveAgain.status, "ready");
  assert.equal(liveAgain.meta?.port, p2.port);
  assert.equal(liveAgain.launchScript, p2.url);
  assert.equal(getJudgingSession("demo", f.opts).previousPinnedVersionId, p.versionId);

  // u10-followups: if the pin file is missing when a dead server restarts (so prior.versionId cannot be reused),
  // the old version is pruned instead of orphaned.
  process.kill(p2.pid, "SIGKILL");
  assert.equal(await waitUntil(() => !pidAlive(p2.pid), 3000), true);
  const { pinFile } = await import("../server/preview-read.mjs");
  rmSync(pinFile("demo", "feat/x", f.home), { force: true });
  const p2b = await startPreview(o);
  assert.notEqual(p2b.versionId, p2.versionId);
  assert.equal(getVersion("demo", p2.versionId, f.opts).status, "pruned", "unreusable prior version must be pruned, not orphaned");
  assert.equal(getVersion("demo", p2b.versionId, f.opts).status, "ready");

  // Refreshing to a NEW SHA DOES prune the outgoing version.
  git(f.repo, "checkout", "-q", "feat/x");
  const newSha = commit(f.repo, "advance for refresh");
  const p3 = await startPreview({ ...o, refresh: true });
  assert.equal(p3.pinnedSha, newSha);
  assert.notEqual(p3.versionId, p2b.versionId);
  assert.equal(getVersion("demo", p2b.versionId, f.opts).status, "pruned", "outgoing version must be pruned when SHA changes");
  assert.equal(getVersion("demo", p3.versionId, f.opts).status, "ready");
});

test("idea-3150: stopPreview and checkRepro do not run repo-wide git worktree prune against unrelated moved worktrees", async (t) => {
  const f = fixture(t);
  const o = { project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts };
  const p = await startPreview(o);
  f.cleanup(() => stopPreview(o));

  // Create another lane's worktree, stage work, and move its folder (as before `git worktree repair`).
  const otherWt = join(f.base, "other-wt");
  const movedWt = join(f.base, "other-wt-moved");
  git(f.repo, "worktree", "add", "-b", "other-lane", otherWt);
  writeFileSync(join(otherWt, "wip.txt"), "staged work");
  git(otherWt, "add", "wip.txt");
  const { renameSync } = await import("node:fs");
  renameSync(otherWt, movedWt);
  const otherAdmin = join(f.repo, ".git", "worktrees", "other-wt");
  assert.ok(existsSync(otherAdmin), "sanity: other worktree admin dir exists before stopPreview");

  // Stopping our preview must clean up only our scratch worktree, never wiping other-wt's admin dir.
  await stopPreview(o);
  assert.ok(existsSync(otherAdmin), "stopPreview must not prune unrelated moved worktree metadata");

  // Repairing the moved worktree must still succeed and preserve staged work.
  git(f.repo, "worktree", "repair", movedWt);
  assert.match(git(movedWt, "status", "--short"), /A\s+wip\.txt/);
});

test("branch-preview-serve: Godot manifest-verified .gz, ETag matching sent bytes, mismatch fallback, dynamic gzip caps, and non-Godot no-store", async (t) => {
  const { createHash } = await import("node:crypto");
  const { gzipSync, gunzipSync } = await import("node:zlib");
  const http = await import("node:http");
  const { createPreviewServer } = await import("../server/branch-preview-serve.mjs");
  const f = fixture(t);
  const dist = join(f.base, "dist");
  mkdirSync(dist, { recursive: true });
  const wasmBytes = Buffer.from("\x00asm\x01\x00\x00\x00" + "A".repeat(4096));
  const wasmGz = gzipSync(wasmBytes);
  const pckBytes = Buffer.from("GDPC" + "B".repeat(4096));
  const bigBytes = Buffer.from("BIG!" + "Z".repeat(8192));
  writeFileSync(join(dist, "index.html"), "<!doctype html><head></head><h1>game</h1>");
  writeFileSync(join(dist, "index.wasm"), wasmBytes);
  writeFileSync(join(dist, "index.wasm.gz"), wasmGz);
  writeFileSync(join(dist, "index.pck"), pckBytes);
  writeFileSync(join(dist, "big.pck"), bigBytes);

  const sha = (buf) => createHash("sha256").update(buf).digest("hex");
  const gzManifest = {
    "/index.wasm": { srcSize: wasmBytes.length, srcSha256: sha(wasmBytes), gzSize: wasmGz.length, gzSha256: sha(wasmGz) },
  };
  const srv = createPreviewServer(dist, {
    pinnedSha: "111111111111",
    isGodot: true,
    gzManifest,
    maxDynamicGzipBytes: 6000,
    maxDynamicGzipStreams: 2,
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => srv.close(() => ok())));
  const port = srv.address().port;

  const rawGet = (p, path, headers = {}) => new Promise((ok, no) => {
    http.get({ host: "127.0.0.1", port: p, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on("error", no);
  });

  // Precompressed .wasm.gz served ONLY when manifest matches both src and gz
  const wasmRes = await rawGet(port, "/index.wasm", { "accept-encoding": "gzip" });
  assert.equal(wasmRes.status, 200);
  assert.equal(wasmRes.headers["content-type"], "application/wasm");
  assert.equal(wasmRes.headers["content-encoding"], "gzip");
  assert.equal(wasmRes.headers["cache-control"], "no-cache");
  assert.match(wasmRes.headers["vary"], /Accept-Encoding/i);
  assert.ok(wasmRes.headers["etag"]);
  assert.deepEqual(gunzipSync(wasmRes.body), wasmBytes);

  // Unchanged build returns 304 Not Modified
  const wasm304 = await rawGet(port, "/index.wasm", { "accept-encoding": "gzip", "if-none-match": wasmRes.headers["etag"] });
  assert.equal(wasm304.status, 304);
  assert.equal(wasm304.body.length, 0);

  // Framed HTML ETag reflects framed bytes and differs from unframed HTML ETag
  const plainHtml = await rawGet(port, "/index.html");
  const framedHtml = await rawGet(port, "/index.html", { "sec-fetch-dest": "iframe" });
  assert.notEqual(plainHtml.headers["etag"], framedHtml.headers["etag"]);
  const framed304 = await rawGet(port, "/index.html", { "sec-fetch-dest": "iframe", "if-none-match": framedHtml.headers["etag"] });
  assert.equal(framed304.status, 304);

  // Dynamic gzip fallback for .pck (no .pck.gz, under size cap)
  const pckRes = await rawGet(port, "/index.pck", { "accept-encoding": "gzip" });
  assert.equal(pckRes.status, 200);
  assert.equal(pckRes.headers["content-type"], "application/octet-stream");
  assert.equal(pckRes.headers["content-encoding"], "gzip");
  assert.deepEqual(gunzipSync(pckRes.body), pckBytes);

  // M3: file above maxDynamicGzipBytes is sent uncompressed
  const bigRes = await rawGet(port, "/big.pck", { "accept-encoding": "gzip" });
  assert.equal(bigRes.status, 200);
  assert.equal(bigRes.headers["content-encoding"], undefined);
  assert.deepEqual(bigRes.body, bigBytes);

  // M2 mismatch test: tampered .gz is refused and real index.wasm is served instead
  writeFileSync(join(dist, "index.wasm.gz"), gzipSync(Buffer.from("TAMPERED_BYTES")));
  const tamperedRes = await rawGet(port, "/index.wasm", { "accept-encoding": "gzip", "if-none-match": wasmRes.headers["etag"] });
  assert.equal(tamperedRes.status, 200);
  assert.notEqual(tamperedRes.headers["etag"], wasmRes.headers["etag"]);
  assert.deepEqual(gunzipSync(tamperedRes.body), wasmBytes, "tampered .gz must never be served");

  // M2 source-changed test: changed index.wasm invalidates ETag and ignores stale .gz
  const wasmBytes2 = Buffer.from("\x00asm\x01\x00\x00\x00" + "C".repeat(5000));
  writeFileSync(join(dist, "index.wasm"), wasmBytes2);
  writeFileSync(join(dist, "index.wasm.gz"), wasmGz);
  const wasmFresh = await rawGet(port, "/index.wasm", { "accept-encoding": "gzip", "if-none-match": wasmRes.headers["etag"] });
  assert.equal(wasmFresh.status, 200);
  assert.notEqual(wasmFresh.headers["etag"], wasmRes.headers["etag"]);
  assert.deepEqual(gunzipSync(wasmFresh.body), wasmBytes2);

  // M3 stream cap test: maxDynamicGzipStreams=0 forces uncompressed even below size cap
  const srvNoStream = createPreviewServer(dist, { isGodot: true, maxDynamicGzipBytes: 6000, maxDynamicGzipStreams: 0 });
  await new Promise((ok) => srvNoStream.listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => srvNoStream.close(() => ok())));
  const noStreamRes = await rawGet(srvNoStream.address().port, "/index.pck", { "accept-encoding": "gzip" });
  assert.equal(noStreamRes.status, 200);
  assert.equal(noStreamRes.headers["content-encoding"], undefined);
  assert.deepEqual(noStreamRes.body, pckBytes);

  // L3: non-Godot preview server keeps cache-control: no-store and no ETag
  const srvPlain = createPreviewServer(dist, { pinnedSha: "111111111111" });
  await new Promise((ok) => srvPlain.listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => srvPlain.close(() => ok())));
  const nonGodotRes = await rawGet(srvPlain.address().port, "/index.html");
  assert.equal(nonGodotRes.status, 200);
  assert.equal(nonGodotRes.headers["cache-control"], "no-store");
  assert.equal(nonGodotRes.headers["etag"], undefined);
});

test("stopPreview clears launch fields without reviving a pruned version or re-queuing into incomingVersionIds", async (t) => {
  const f = fixture(t);
  const { pruneVersion } = await import("../server/playable-versions.mjs");
  const o = { project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts };
  const p = await startPreview(o);
  f.cleanup(() => stopPreview(o));
  const other = await registerVersion({ project: "demo", kind: "worktree", branch: "master", commit: git(f.repo, "rev-parse", "master"), title: "other" }, f.opts);
  await pinJudgingSession("demo", other.versionId, f.opts);
  await pruneVersion("demo", p.versionId, f.opts);
  assert.equal(getVersion("demo", p.versionId, f.opts).status, "pruned");
  assert.equal(getJudgingSession("demo", f.opts).incomingVersionIds.includes(p.versionId), false);

  await stopPreview(o);

  const afterStop = getVersion("demo", p.versionId, f.opts);
  assert.equal(afterStop.status, "pruned", "stopPreview must not flip a pruned version back to ready");
  assert.equal(afterStop.runnablePath, null);
  assert.equal(afterStop.launchScript, null);
  assert.equal(afterStop.meta?.port, null);
  assert.equal(afterStop.meta?.url, null);
  assert.equal(getJudgingSession("demo", f.opts).incomingVersionIds.includes(p.versionId), false, "stopPreview must not re-queue version into incomingVersionIds");
});

test("Solid474 L4: deferred scratch cleanup retries re-validate containment with assertManagedScratchPath", async (t) => {
  const { symlinkSync, unlinkSync } = await import("node:fs");
  const { basename } = await import("node:path");
  const { scratchNameOf } = await import("../server/managed-scratch.mjs");
  const { cancelDeferredScratchCleanup, flushDeferredScratchCleanups, pendingDeferredScratchCleanups } = await import("../server/team-worktrees.mjs");

  const f = fixture(t);
  const agentsDir = join(f.home, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  const recordAgent = (id, cwd, status) => {
    const file = join(agentsDir, `${id}.jsonl`);
    const events = [
      { type: "created", provider: "claude", cwd },
      { type: "session", sessionId: "saved-session" },
      { type: "status", status },
    ];
    writeFileSync(file, events.map((event, seq) => JSON.stringify({ ts: Date.now(), ...event, seq })).join("\n") + "\n");
  };
  // Swap <root>/<project> (not just the leaf unit dir) so removing assertManagedScratchPath
  // makes rmSync follow the symlinked parent and delete the victim folder inside evil.
  const projectDir = join(f.root, "demo");
  const evil = join(f.base, "evil");
  const swapProjectForEvilWith = (unit) => {
    const victim = join(evil, unit);
    mkdirSync(victim, { recursive: true });
    writeFileSync(join(victim, "keep.txt"), "do not delete");
    rmSync(projectDir, { recursive: true, force: true });
    symlinkSync(evil, projectDir, "dir");
    return victim;
  };

  // 1. branch-preview stopPreview deferred cleanup retry
  const o = { project: "demo", ref: "feat/x", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts };
  const p = await startPreview(o);
  t.after(() => cancelDeferredScratchCleanup(p.scratch));
  recordAgent("rn-474000000001", p.scratch, "idle");
  await stopPreview(o);
  assert.ok(pendingDeferredScratchCleanups().includes(p.scratch), "stopPreview should defer busy scratch cleanup");
  const stopVictim = swapProjectForEvilWith(basename(p.scratch));
  recordAgent("rn-474000000001", p.scratch, "exited");
  flushDeferredScratchCleanups();
  assert.equal(existsSync(join(stopVictim, "keep.txt")), true, "stopPreview retry must not follow symlinked project folder outside scratch root");
  assert.equal(pendingDeferredScratchCleanups().includes(p.scratch), false, "stopPreview retry must drop entry after EESCAPE");
  unlinkSync(projectDir);

  // 2. preview-hits verifyHit deferred cleanup retry
  git(f.repo, "checkout", "-q", "feat/x");
  const tip = commit(f.repo, "add ok repro", ["ok.mjs", "process.exit(0);\n"]);
  const hit = await addHit({ project: "demo", ref: "feat/x", sha: tip, text: "verify symlink", repro: ["node", "ok.mjs"], home: f.home });
  const verifyUnit = scratchNameOf(`verify-${hit.id}`, "unit");
  const verifyScratch = join(projectDir, verifyUnit);
  t.after(() => cancelDeferredScratchCleanup(verifyScratch));
  recordAgent("rn-474000000002", verifyScratch, "idle");
  const vr = await verifyHit({ project: "demo", id: hit.id, repoRoot: f.repo, root: f.root, home: f.home });
  assert.equal(vr.lastVerify?.passed, true);
  assert.ok(pendingDeferredScratchCleanups().includes(verifyScratch), "verifyHit should defer busy scratch cleanup");
  const verifyVictim = swapProjectForEvilWith(verifyUnit);
  recordAgent("rn-474000000002", verifyScratch, "exited");
  flushDeferredScratchCleanups();
  assert.equal(existsSync(join(verifyVictim, "keep.txt")), true, "verifyHit retry must not follow symlinked project folder outside scratch root");
  assert.equal(pendingDeferredScratchCleanups().includes(verifyScratch), false, "verifyHit retry must drop entry after EESCAPE");
});
