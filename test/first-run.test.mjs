// First-run checklist (server/first-run.mjs): a provider whose CLI is not on PATH but which the runner can
// launch through a package runner (the npx fallback) counts as installed when the provider is logged in.
import test from "node:test";
import assert from "node:assert/strict";
import { inspectFirstRunStatus } from "../server/first-run.mjs";
import { PROVIDERS } from "../server/provider-registry.mjs";

const CODEX = PROVIDERS.codex;
const HOME = "/agent-home";
const BIN = "/agent-bin";

// The registry drives the fallback: the provider names the package runner and its login file.
const fallback = CODEX.setup.launchFallback;
assert.equal(fallback.runner, "npx");
assert.deepEqual(CODEX.setup.credentialHome, { env: "CODEX_HOME", dir: ".codex", files: ["auth.json"] });

const status = async ({ files, env = {}, platform = "linux" }) => {
  const set = new Set(files);
  return inspectFirstRunStatus({
    env: { PATH: BIN, HOME, ...env },
    platform,
    augmentPath: async () => [],
    exists: (file) => set.has(file),
    probeVersions: false,
  });
};

const codex = (st) => st.providers.find((p) => p.id === "codex");

test("first run: the CLI on PATH counts Codex as installed", async () => {
  const st = await status({ files: [`${BIN}/codex-acp`] });
  assert.equal(codex(st).installed, true);
  assert.equal(codex(st).installedVia, "cli");
  assert.equal(codex(st).launchRunner, null);
});

test("first run: no CLI but npx and a Codex login count Codex as installed", async () => {
  const st = await status({ files: [`${BIN}/npx`, `${HOME}/.codex/auth.json`] });
  assert.equal(codex(st).installed, true);
  assert.equal(codex(st).installedVia, "runner");
  assert.equal(codex(st).launchRunner, "npx");
  assert.equal(codex(st).loggedIn, true);
  assert.equal(st.ready, true);
});

test("first run: no CLI and npx but no Codex login leave Codex uninstalled", async () => {
  const st = await status({ files: [`${BIN}/npx`] });
  assert.equal(codex(st).installed, false);
  assert.equal(codex(st).installedVia, null);
  assert.equal(codex(st).loggedIn, false);
  assert.equal(st.ready, false);
});

test("first run: no CLI and a Codex login but no npx leave Codex uninstalled", async () => {
  const st = await status({ files: [`${HOME}/.codex/auth.json`] });
  assert.equal(codex(st).installed, false);
  assert.equal(codex(st).installedVia, null);
});

test("first run: the Codex login under CODEX_HOME counts as logged in", async () => {
  const st = await status({
    files: [`${BIN}/npx`, "/codex-home/auth.json"],
    env: { CODEX_HOME: "/codex-home" },
  });
  assert.equal(codex(st).installed, true);
  assert.equal(codex(st).installedVia, "runner");
  assert.equal(codex(st).loggedIn, true);
});

test("first run: with CODEX_HOME set the home-dir login file no longer counts", async () => {
  const st = await status({
    files: [`${BIN}/npx`, `${HOME}/.codex/auth.json`],
    env: { CODEX_HOME: "/codex-home" },
  });
  assert.equal(codex(st).installed, false);
  assert.equal(codex(st).loggedIn, false);
});

test("first run: the fallback is registry-driven, so a provider without one never counts", async () => {
  const registry = {
    acme: {
      cli: "acme-cli", label: "Acme",
      models: [{ id: "acme-main", status: "active" }],
      setup: { credentials: [".acme/auth.json"] },
    },
  };
  const st = await inspectFirstRunStatus({
    registry, env: { PATH: BIN, HOME }, platform: "linux", augmentPath: async () => [],
    exists: (file) => new Set([`${BIN}/npx`, `${HOME}/.acme/auth.json`]).has(file), probeVersions: false,
  });
  assert.deepEqual(st.providers.map((p) => [p.id, p.installed, p.installedVia]), [["acme", false, null]]);
});

test("first run: a provider with a fallback but no login file stays uninstalled", async () => {
  const registry = {
    acme: {
      cli: "acme-cli", label: "Acme",
      models: [{ id: "acme-main", status: "active" }],
      setup: { credentials: [".acme/auth.json"], launchFallback: { runner: "npx", package: "acme-acp" } },
    },
  };
  const st = await inspectFirstRunStatus({
    registry, env: { PATH: BIN, HOME }, platform: "linux", augmentPath: async () => [],
    exists: (file) => new Set([`${BIN}/npx`]).has(file), probeVersions: false,
  });
  assert.deepEqual(st.providers.map((p) => [p.id, p.installed]), [["acme", false]]);
});
