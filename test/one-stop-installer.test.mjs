// First-run checklist (server/first-run.mjs): only an agent CLI is required; there is no Paseo to detect, install or start.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { PROVIDERS } from "../server/provider-registry.mjs";
import * as firstRun from "../server/first-run.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

const ROOT = join(fileURLToPath(import.meta.url), "../../");
const tmp = mkdtempSync(join(tmpdir(), "vs-first-run-"));
test.after(() => { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} });

// An empty PATH/APPDATA means no agent CLI is found on the test machine.
const cleanEnv = { PATH: "", APPDATA: join(tmp, "no-appdata"), LOCALAPPDATA: join(tmp, "no-local") };

async function withApi(opts, fn) {
  const mw = createVibesquadMiddleware(ROOT, { firstRun: opts });
  const server = createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end(); }));
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((ok) => server.close(ok));
  }
}

test("GET /__vibesquad/first-run/status has the agent-CLI shape and no Paseo block", async () => {
  await withApi({ env: cleanEnv, probeVersions: false }, async (base) => {
    const r = await fetch(`${base}/__vibesquad/first-run/status`);
    assert.equal(r.status, 200);
    const s = await r.json();
    for (const k of ["providers", "claude", "gemini", "git", "ready"]) assert.ok(k in s, `missing ${k}`);
    for (const k of ["paseo", "pinnedPaseoVersion"]) assert.ok(!(k in s), `${k} is gone`);
    assert.deepEqual(s.providers.map(({ id, cli }) => [id, cli]), Object.entries(PROVIDERS).map(([id, { cli }]) => [id, cli]));
    assert.match(s.claude.installUrl, /anthropic/);
    assert.match(s.git.installUrl, /git-scm/);
  });
});

test("first run requires the Codex ACP adapter to count Codex as installed", async () => {
  for (const bin of ["codex", PROVIDERS.codex.cli]) {
    const hasAdapter = bin === PROVIDERS.codex.cli;
    const st = await firstRun.inspectFirstRunStatus({
      env: { PATH: "/agent-bin" },
      platform: "linux",
      augmentPath: async () => [],
      exists: (file) => file === `/agent-bin/${bin}`,
      probeVersions: false,
    });
    assert.deepEqual(st.providers.filter((p) => p.installed).map((p) => p.id), hasAdapter ? ["codex"] : []);
    assert.equal(st.git.installed, false);
    assert.equal(st.ready, hasAdapter);
  }
});

test("first run checks Codex and OpenCode credential locations", async () => {
  for (const dataHome of ["", "/agent-data"]) {
    const env = { PATH: "/agent-bin", HOME: "/agent-home", XDG_DATA_HOME: dataHome };
    const files = new Set(["/agent-home/.codex/auth.json", `${dataHome || "/agent-home/.local/share"}/opencode/auth.json`]);
    const status = await firstRun.inspectFirstRunStatus({
      env, platform: "linux", augmentPath: async () => [], exists: (file) => files.has(file), probeVersions: false,
    });
    for (const [id, hint] of [["codex", "Run 'codex login'"], ["opencode", "Run 'opencode auth login'"]]) {
      const provider = status.providers.find((p) => p.id === id);
      assert.equal(provider.loggedIn, true);
      assert.equal(provider.loginHint, hint);
    }
  }
});

test("first run discovers a new provider with registry setup metadata", async () => {
  const registry = {
    acme: {
      cli: "acme-cli", label: "Acme",
      models: [{ id: "acme-main", status: "active" }],
      setup: { aliases: ["acme"], dataCredentials: "acme/auth.json", loginHint: "Run acme login" },
    },
  };
  const files = new Set(["/agent-bin/acme", "/agent-data/acme/auth.json"]);
  const result = await firstRun.inspectFirstRunStatus({
    registry, env: { PATH: "/agent-bin", HOME: "/agent-home", XDG_DATA_HOME: "/agent-data" },
    platform: "linux", augmentPath: async () => [], probeVersions: false, exists: file => files.has(file),
  });
  assert.equal(result.ready, true);
  assert.deepEqual(result.providers.map(({ id, installed, loggedIn, loginHint }) => [id, installed, loggedIn, loginHint]),
    [["acme", true, true, "Run acme login"]]);
});

test("the Paseo installer / daemon starter exports and the install-paseo route are gone", async () => {
  for (const name of ["ensurePaseoDaemon", "findPaseoCli", "managedPaseoPrefix", "PINNED_PASEO_VERSION", "isDaemonListening"]) {
    assert.ok(!(name in firstRun), `${name} is gone`);
  }
  await withApi({ env: cleanEnv, probeVersions: false }, async (base) => {
    const r = await fetch(`${base}/__vibesquad/first-run/install-paseo`, { method: "POST", headers: ownerHeaders() });
    assert.equal(r.status, 404);
  });
});

test("third-party licenses credit Node.js and keep the Paseo credit without a Paseo package", () => {
  const text = readFileSync(join(ROOT, "public", "THIRD-PARTY-LICENSES.txt"), "utf8");
  assert.match(text, /Copyright Node\.js contributors/);
  assert.match(text, /originally built on\s+Paseo/i);
  assert.doesNotMatch(text, /@getpaseo\/cli@/);
});
