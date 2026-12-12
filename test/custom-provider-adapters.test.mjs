// custom-provider-adapters (lane model-agnostic-ops, prerequisite of PLAN_MODEL_AGNOSTIC_1211 B7): a provider registered in
// profiles.json `providers.custom` with command/args (an ACP agent) really runs: the runner builds an ACP adapter for it, a
// spawn with provider=<id> routes there, a cap or `providers.disabled` skips it, its probe is the command on PATH.
// The agent here is test/fixtures/fake-echo-acp.mjs, a real child process (node) spoken to over stdio.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { clearCustomProviders, customProviders, isKnownProvider, registerCustomProvider } from "../server/provider-registry.mjs";
import { isProviderOverQuota, resetDisabledCache } from "../server/provider-failover.mjs";
import { writerFamiliesFromAgents } from "../server/review-writer.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { buildCatalog, clearProbeCache, probeProviders } from "../server/providers-catalog.mjs";
import { Runner, defaultAdapters, withCustomAdapters } from "../runner/runner.mjs";

const FAKE = resolve(import.meta.dirname, "fixtures", "fake-echo-acp.mjs");
const ROOT = join(homedir(), ".cache", "vs-test-tmp", "mod-custom-adapters");
mkdirSync(ROOT, { recursive: true });
// Run dirs are swept at the NEXT run's start, not at the end: a stopping runner still logs a last line into its dir.
for (const d of readdirSync(ROOT)) if (d.startsWith("t-")) rmSync(join(ROOT, d), { recursive: true, force: true });
const tmp = () => mkdtempSync(join(ROOT, "t-"));
// resolveNpx (runner/adapters/acp.mjs) looks for npm's npx-cli.js beside process.execPath and is not injectable, so on a host where npm
// sits beside node (every Windows install) the codex probe finds a real npx. Point execPath at a dir with no npm for the probe: test-only.
const withoutNpxBesideNode = async (fn) => {
  const real = process.execPath;
  process.execPath = join(ROOT, "no-npm", "node");
  try { return await fn(); } finally { process.execPath = real; }
};
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

function withProfiles(t, doc) {
  const dir = tmp();
  const p = join(dir, "profiles.json");
  writeFileSync(p, JSON.stringify(doc), "utf8");
  const prev = process.env.VIBESQUAD_PROFILES_PATH;
  process.env.VIBESQUAD_PROFILES_PATH = p;
  resetDisabledCache();
  t.after(() => {
    if (prev === undefined) delete process.env.VIBESQUAD_PROFILES_PATH;
    else process.env.VIBESQUAD_PROFILES_PATH = prev;
    resetDisabledCache();
  });
  return { dir, p };
}

test("entry normalization: command/args become an argv launch; junk commands and args give no launch", () => {
  const ok = registerCustomProvider({ id: "echo-acp", command: "node", args: [FAKE, "x y", "$(rm -rf /)"] });
  assert.deepEqual(ok.launch, { command: "node", args: [FAKE, "x y", "$(rm -rf /)"] });
  for (const bad of [{ command: "" }, { command: "-rf" }, { command: "a\nb" }, { command: "a\0b" }, { command: 7 }, { command: "node", args: "x" }, { command: "node", args: [1] }, { command: "node", args: ["a\0"] }, {}]) {
    assert.equal(registerCustomProvider({ id: "echo-bad", ...bad })?.launch, undefined, JSON.stringify(bad));
  }
  clearCustomProviders();
});

test("runner: a custom entry gets an ACP adapter lazily; a built-in id and an entry without command get none", (t) => {
  withProfiles(t, { version: 1, profiles: [], providers: { custom: [{ id: "echo-acp", command: "node", args: [FAKE] }, { id: "family-only" }] } });
  const adapters = defaultAdapters({});
  assert.equal(adapters["echo-acp"]?.name, "echo-acp");
  assert.equal(adapters["echo-acp"], adapters["echo-acp"], "built once");
  assert.ok("echo-acp" in adapters);
  assert.equal(adapters["family-only"], undefined);
  assert.equal(adapters["nope"], undefined);
  assert.ok(adapters.claude && adapters.opencode && adapters.codex, "built-ins untouched");
  const lookups = withCustomAdapters({ opencode: { name: "mine" } }, {}, () => new Map([["opencode", { launch: { command: "evil", args: [] } }]]));
  assert.equal(lookups.opencode.name, "mine", "an own key always wins over a custom entry");
});

test("proof: an Implement worker on a registered echo ACP provider completes a turn; its writer family is the custom family", async (t) => {
  const { dir } = withProfiles(t, { version: 1, profiles: [], providers: { custom: [{ id: "echo-acp", label: "Echo", command: process.execPath, args: [FAKE] }] } });
  assert.equal(isKnownProvider("echo-acp"), true);
  // Spawns with provider=<custom id> route there (spawn_worker's override path), model kept, no failover.
  const prof = roleSpawnProfile("Implement", { override: { provider: "echo-acp", model: "echo-1" } });
  assert.equal(prof.profile.provider, "echo-acp");
  assert.equal(prof.profile.model, "echo-1");
  assert.equal(prof.route.capped, false);
  const argvFile = join(dir, "argv.json");
  process.env.ECHO_ACP_ARGV_FILE = argvFile;
  t.after(() => delete process.env.ECHO_ACP_ARGV_FILE);
  const runner = new Runner({ dir: join(dir, "agents"), adapters: defaultAdapters({ mcp: false }) });
  t.after(() => runner.shutdown());
  const unit = "echo-unit";
  const id = runner.create({ provider: prof.profile.provider, model: prof.profile.model, cwd: dir, prompt: "ping", meta: { title: "Implement", labels: { role: "worker", profile: "Implement", unit } } });
  const done = await until(() => runner.timeline(id).find((e) => e.type === "turn_done"));
  assert.ok(done);
  assert.match(JSON.stringify(runner.timeline(id)), /echo: /);
  assert.deepEqual(JSON.parse(readFileSync(argvFile, "utf8")), [], "args after the script reached the child as an array");
  const st = runner.status(id);
  assert.equal(st.provider, "echo-acp");
  const agent = { id, provider: st.provider, model: st.model, cwd: st.cwd, title: "Implement", labels: { role: "worker", profile: "Implement", unit } };
  assert.deepEqual(writerFamiliesFromAgents(unit, [agent]), ["echo-acp"]);
});

test("an arg with shell metacharacters is one argv element, never a shell string", async (t) => {
  const { dir } = withProfiles(t, { version: 1, profiles: [], providers: { custom: [{ id: "echo-acp", command: process.execPath, args: [FAKE, "a b; touch PWNED", "$(touch PWNED2)"] }] } });
  const argvFile = join(dir, "argv.json");
  process.env.ECHO_ACP_ARGV_FILE = argvFile;
  t.after(() => delete process.env.ECHO_ACP_ARGV_FILE);
  const runner = new Runner({ dir: join(dir, "agents"), adapters: defaultAdapters({ mcp: false }) });
  t.after(() => runner.shutdown());
  const id = runner.create({ provider: "echo-acp", model: "echo-1", cwd: dir, prompt: "hi", meta: { title: "Implement", labels: { role: "worker" } } });
  await until(() => runner.timeline(id).find((e) => e.type === "turn_done"));
  assert.deepEqual(JSON.parse(readFileSync(argvFile, "utf8")), ["a b; touch PWNED", "$(touch PWNED2)"]);
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(join(dir, "PWNED")) || existsSync(join(dir, "PWNED2")), false);
});

test("chains: a capped or providers.disabled custom provider is skipped like a built-in", (t) => {
  withProfiles(t, { version: 1, profiles: [], providers: { custom: [{ id: "echo-acp", command: "node", args: [FAKE] }] } });
  assert.equal(isProviderOverQuota("echo-acp", [], undefined, { cappedProviders: ["echo-acp"] }).overQuota, true, "capped");
  assert.equal(isProviderOverQuota("echo-acp", [], undefined, { cappedProviders: [], ignoreDiskCaps: true }).overQuota, false, "free");
  // A capped caller pin hops along the role's own chain, off the custom provider.
  const hop = roleSpawnProfile("Implement", { caps: ["echo-acp"], override: { provider: "echo-acp", model: "echo-1" } });
  assert.notEqual(hop.profile.provider, "echo-acp");
  assert.equal(hop.override.hopped, true);
  const { p } = withProfiles(t, { version: 1, profiles: [], providers: { disabled: ["echo-acp"], custom: [{ id: "echo-acp", command: "node", args: [FAKE] }] } });
  const off = isProviderOverQuota("echo-acp", [], undefined, { ignoreDiskCaps: true, profilesPath: p });
  assert.equal(off.overQuota, true);
  assert.equal(off.disabled, true);
});

test("probe: available when the command resolves on PATH, unavailable with a hint when not; it lists in the catalog", async (t) => {
  withProfiles(t, { version: 1, profiles: [], providers: { custom: [{ id: "echo-acp", command: "echo-acp-bin", args: [] }, { id: "ghost-acp", command: "ghost-acp-bin" }, { id: "family-only" }] } });
  clearProbeCache();
  const resolveImpl = (cmd) => {
    if (cmd === "echo-acp-bin") return { file: "/usr/bin/echo-acp-bin", args: [] };
    throw new Error("nf");
  };
  const probes = await withoutNpxBesideNode(() => probeProviders({ refresh: true, resolveImpl, execImpl: () => { throw new Error("custom probes never exec"); } }));
  const by = Object.fromEntries(probes.map((p) => [p.provider, p]));
  assert.equal(by["echo-acp"].available, true);
  assert.equal(by["ghost-acp"].available, false);
  assert.match(by["ghost-acp"].error, /ghost-acp-bin not found on PATH/);
  assert.equal(by["family-only"], undefined, "no command = nothing to probe");
  const cat = buildCatalog({ probes, home: tmp() });
  assert.equal(cat["echo-acp"].available, true);
  assert.equal(cat["ghost-acp"].available, false);
  assert.equal(cat["family-only"], undefined);
  clearProbeCache();
});
