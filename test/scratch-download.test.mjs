import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const localToken = "ab".repeat(32);
const deviceToken = "synthetic-owner-token";
const testerToken = "synthetic-tester-token";
const hash = (data) => createHash("sha256").update(data).digest("hex");

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "scratch-download-"));
  const root = join(home, ".vibesquad", "scratch");
  const state = join(root, "custom-state");
  const secrets = join(root, "secret-vault");
  for (const dir of [state, secrets]) mkdirSync(dir, { recursive: true });
  const env = { HOME: home, VIBESQUAD_HOME: state, VIBESQUAD_SECRETS_DIR: secrets };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  writeFileSync(join(state, "local-token"), localToken);
  writeFileSync(join(state, "devices.json"), JSON.stringify({ devices: [
    { id: "owner", role: "owner", tokenHash: hash(deviceToken) },
    { id: "tester", role: "bug-tester", tokenHash: hash(testerToken) },
  ] }));
  const project = join(root, "Project", "unit");
  mkdirSync(project, { recursive: true });
  const file = join(project, "kit.zip");
  writeFileSync(file, "fake ZIP");

  const { createScratchDownloadRoute, SCRATCH_DOWNLOAD_PATH, SCRATCH_ROOT_PATH } = await import("../server/scratch-download.mjs");
  const { createSyntheticRequest, createSyntheticResponse } = await import("../server/relay-tunnel.mjs");
  const route = createScratchDownloadRoute({ root });
  async function request(path = file, opts = {}) {
    const {
      headers = { "x-vibesquad-token": localToken }, relay, local = !relay,
      handler = route, responseHook, url = SCRATCH_DOWNLOAD_PATH, method = "POST",
    } = opts;
    const req = createSyntheticRequest({
      method, path: url, headers: { "content-type": "application/json", ...headers },
      body: Buffer.from(JSON.stringify({ path })), deviceId: relay,
    });
    if (!relay) delete req.relayDevice;
    if (local) {
      req.socket.localAddress = req.socket.remoteAddress = "127.0.0.1";
      req.socket.encrypted = false;
      req.headers.host = "127.0.0.1:4180";
    } else if (!relay) {
      req.headers.host = "forge.test";
    }
    const res = createSyntheticResponse();
    let error;
    res.on("error", (err) => { error = err; });
    const closed = new Promise((done) => res.once("close", done));
    responseHook?.(res);
    await handler(req, res);
    await closed;
    return { ...res.result(), error };
  }

  return { home, root, state, secrets, project, file, request, createScratchDownloadRoute, SCRATCH_ROOT_PATH };
}

const linux = { skip: process.platform !== "linux" };

test("an authenticated owner can download a scratch delivery", linux, async (t) => {
  const { project, request, root, SCRATCH_ROOT_PATH } = await fixture(t);
  const file = join(project, 'café; "kit".zip');
  writeFileSync(file, "fake ZIP");
  const out = await request(file);
  assert.equal(out.status, 200);
  assert.equal(out.body.toString(), "fake ZIP");
  assert.equal(out.headers["content-length"], "8");
  assert.equal(out.headers["content-type"], "application/octet-stream");
  assert.equal(out.headers["cache-control"], "no-store");
  assert.equal(out.headers["content-disposition"], "attachment; filename=\"caf__ _kit_.zip\"; filename*=UTF-8''caf%C3%A9%3B%20%22kit%22.zip");
  assert.deepEqual(JSON.parse((await request(file, { url: SCRATCH_ROOT_PATH })).body), { root });
  assert.equal((await request(file, { method: "GET" })).status, 405);
  const empty = join(project, "empty");
  writeFileSync(empty, "");
  assert.equal((await request(empty)).body.length, 0);
});

test("owner credentials grant access and origin checks follow the credential used", linux, async (t) => {
  const { request } = await fixture(t);
  assert.equal((await request(undefined, { headers: {} })).status, 403);
  const agent = { "x-vs-agent-id": "rn-fake", "x-vs-agent-token": "fake-agent-token" };
  assert.equal((await request(undefined, { headers: agent })).status, 403);
  assert.equal((await request(undefined, { headers: { ...agent, "x-vibesquad-token": localToken } })).status, 403);
  const deviceRequest = async (headers) => (await request(undefined, { headers, local: false })).status;
  const cookie = { cookie: `vs_device=${deviceToken}` };
  const foreign = { origin: "https://other.test", "sec-fetch-site": "cross-site" };
  assert.equal(await deviceRequest({ ...cookie, ...foreign }), 403);
  assert.equal(await deviceRequest({ ...cookie, "sec-fetch-site": "same-site" }), 403);
  assert.equal(await deviceRequest({ ...cookie, origin: "https://forge.test", "sec-fetch-site": "same-origin" }), 200);
  assert.equal(await deviceRequest({ ...cookie, ...foreign, "x-vs-device-token": "malformed!" }), 403);
  assert.equal(await deviceRequest({ ...cookie, "x-vs-device-token": "malformed!" }), 403);
  assert.equal(await deviceRequest({ ...cookie, ...foreign, "x-vs-device-token": " " }), 403);
  assert.equal(await deviceRequest({ ...cookie, ...foreign, "x-vs-device-token": deviceToken }), 200);
  assert.equal(await deviceRequest({ "x-vs-device-token": testerToken }), 403);
  assert.equal((await request(undefined, { relay: "owner" })).status, 200);
  assert.equal((await request(undefined, { relay: "tester" })).status, 403);

  const localCookie = { cookie: `vs_local=${hash(`vs_local-cookie:${localToken}`)}` };
  assert.equal((await request(undefined, { headers: { ...localCookie, ...foreign, "x-vibesquad-token": "invalid" } })).status, 403);
  assert.equal((await request(undefined, { headers: { ...localCookie, origin: "http://127.0.0.1:4180" } })).status, 200);
});

test("symlinked, missing-at-boot, and replaced roots fail closed", linux, async (t) => {
  const { createScratchDownloadRoute, file, root, request, SCRATCH_ROOT_PATH } = await fixture(t);
  const oldRoot = `${root}-old`;
  renameSync(root, oldRoot);
  const missing = createScratchDownloadRoute({ root });
  symlinkSync(oldRoot, root);
  const symlinked = createScratchDownloadRoute({ root });
  assert.equal((await request(file, { handler: symlinked })).status, 403);
  for (const handler of [missing, symlinked]) {
    const out = await request(file, { handler, url: SCRATCH_ROOT_PATH });
    assert.equal(out.status, 200);
    assert.deepEqual(JSON.parse(out.body), { root: null });
  }
  rmSync(root);
  mkdirSync(join(root, "Project", "unit"), { recursive: true });
  writeFileSync(file, "replacement");
  assert.equal((await request(file)).status, 403);
  assert.equal((await request(file, { handler: missing })).status, 403);
});

test("rejects files in TLS directories aliased into scratch", linux, async (t) => {
  const { home, state, project, request } = await fixture(t);
  for (const [stateDir, key] of [[join(home, ".vibesquad"), "server.key"], [state, "ca.key"]]) {
    const target = join(project, key + "-dir");
    mkdirSync(target);
    symlinkSync(target, join(stateDir, "tls"));
    const path = join(target, key);
    writeFileSync(path, "synthetic private key");
    const out = await request(path);
    assert.equal(out.status, 403, path);
    assert.doesNotMatch(out.body.toString(), /synthetic private key/);
  }
});

test("symlinks, hard links, FIFOs, traversal and directories are refused", linux, async (t) => {
  const { home, root, project, file, request } = await fixture(t);
  const outside = join(home, "outside");
  writeFileSync(outside, "outside");
  symlinkSync(outside, join(project, "outside-link"));
  symlinkSync(project, join(root, "inside-link"));
  symlinkSync(home, join(root, "outside-dir"));
  linkSync(outside, join(project, "hard-link"));
  execFileSync("mkfifo", [join(project, "fifo")]);
  for (const denied of [
    join(project, "outside-link"), join(root, "inside-link", "kit.zip"), join(root, "outside-dir", "outside"), outside,
    join(project, "hard-link"), join(project, "fifo"), `${project}/../unit/kit.zip`, project, file + "/",
  ]) assert.equal((await request(denied)).status, 403, denied);
});

test("protects default state, a custom state home, secrets, environment files and git internals", linux, async (t) => {
  const { createScratchDownloadRoute, home, state, secrets, root, project, request } = await fixture(t);
  const defaultState = join(home, ".vibesquad");
  const fakeTls = join(defaultState, "tls", "server.key");
  const denied = [
    fakeTls, join(state, "tls", "server.key"), join(state, "local-token"), join(secrets, "test.secret"),
    join(project, "local-token"), join(project, ".env.production"), join(project, ".git", "config"),
    join(project, ".git", "HEAD"),
  ];
  for (const path of denied) {
    if (path === join(state, "local-token")) continue; // the fixture already wrote a synthetic token here
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "fake protected bytes");
  }
  for (const path of denied) assert.equal((await request(path)).status, 403, path);
  const broad = createScratchDownloadRoute({ root: home });
  assert.equal((await request(fakeTls, { handler: broad })).status, 403);
  assert.equal((await request(join(root, "Project", "unit", "kit.zip"), { handler: broad })).status, 403);
  const alias = join(home, "vault-alias");
  symlinkSync(secrets, alias);
  const old = process.env.VIBESQUAD_SECRETS_DIR;
  process.env.VIBESQUAD_SECRETS_DIR = alias;
  try {
    assert.equal((await request(join(secrets, "test.secret"))).status, 403);
  } finally {
    process.env.VIBESQUAD_SECRETS_DIR = old;
  }
});

test("size is capped and the response aborts on shrink but excludes bytes appended during streaming", linux, async (t) => {
  const { file, request } = await fixture(t);
  truncateSync(file, 32 * 1024 * 1024 + 1);
  assert.equal((await request()).status, 413);
  truncateSync(file, 0);
  const payload = Buffer.alloc(256 * 1024, 0x41);
  const afterFirstChunk = (mutate) => (res) => {
    const write = res._write.bind(res);
    res._write = (chunk, encoding, done) => {
      res._write = write;
      mutate();
      write(chunk, encoding, done);
    };
  };
  writeFileSync(file, payload);
  const shrink = await request(file, { responseHook: afterFirstChunk(() => truncateSync(file, 64 * 1024)) });
  assert.match(shrink.error?.message ?? "", /shrank/);
  assert.ok(shrink.body.length < payload.length);
  writeFileSync(file, payload);
  const grow = await request(file, { responseHook: afterFirstChunk(() => appendFileSync(file, "extra")) });
  assert.equal(grow.error, undefined);
  assert.deepEqual(grow.body, payload);
});

test("non-Linux refuses downloads", async (t) => {
  const { createScratchDownloadRoute, root, file, request, SCRATCH_ROOT_PATH } = await fixture(t);
  const handler = createScratchDownloadRoute({ root, platform: "darwin" });
  assert.equal((await request(file, { handler })).status, 403);
  const out = await request(file, { handler, url: SCRATCH_ROOT_PATH });
  assert.equal(out.status, 200);
  assert.deepEqual(JSON.parse(out.body), { root: null });
});
