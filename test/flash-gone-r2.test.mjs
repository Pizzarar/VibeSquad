// flash-gone r2 (Review-Opus rn-6252e83326bb): (1a) a stored profile naming retired gemini-3.8-flash reads as the cheap-tier constant,
// so the digest asks it, not the retired id; (1b) a model-unavailable start (acp guard) fails over that ONE spawn and never caps the provider.
// Temp homes only: never reads or writes the host's ~/.vibesquad.
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-fgr2-")); tmpDirs.push(d); return d; };
const VS_HOME = tmp();
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = tmp();
const CAPS = path.join(VS_HOME, "capped-providers.json");
process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = CAPS;
const PROFILES = path.join(VS_HOME, "profiles.json");
process.env.VIBESQUAD_PROFILES_PATH = PROFILES;
const CWD = path.join(tmp(), "VibeSquad");
mkdirSync(CWD, { recursive: true });
writeFileSync(path.join(VS_HOME, "teams.json"), JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "bug-chaser", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));

const { RunnerBackend, providerFaultOf, capProviderOnUpstreamExit } = await import("../server/backend/runner-backend.mjs");
const { loadStoredProfiles, digestSpawnConfig, DIGEST_PROFILE, DIGEST_PROVIDER } = await import("../server/hooks/agent-duties.ts");
const { readLiveCapDoc } = await import("../server/provider-failover.mjs");
const { GEMINI_CHEAP_MODEL } = await import("../server/model-ids.mjs");
const { modelUnavailableMessage } = await import("../runner/adapters/acp.mjs");

const liveCaps = () => readLiveCapDoc({ cappedProvidersPath: CAPS, now: Date.now() }).capped;
const MSG = modelUnavailableMessage("antigravity-cli", "gemini-3.8-flash", ["gemini-4-neon-low", "gemini-4-neon-high"]);

test("r2-1a: a stored Pre-check - Flash profile on gemini-3.8-flash (any effort suffix) makes the digest ask the cheap-tier id, no cap anywhere", () => {
  for (const stored of ["gemini-3.8-flash", "gemini-3.8-flash-low", "gemini-3.8-flash-high"]) {
    writeFileSync(PROFILES, JSON.stringify({ profiles: [{ name: DIGEST_PROFILE, role: "worker", provider: "antigravity-cli", model: stored, modeId: "default", thinkingOptionId: "low" }] }));
    const p = loadStoredProfiles().find((x) => x.name === DIGEST_PROFILE);
    assert.equal(p.model, GEMINI_CHEAP_MODEL, stored);
    const cfg = digestSpawnConfig(p, DIGEST_PROFILE);
    assert.equal(cfg.provider, `antigravity-cli/${GEMINI_CHEAP_MODEL}`, stored);
    assert.ok(!cfg.provider.includes("3.8-flash"), stored);
  }
  assert.equal(DIGEST_PROVIDER, `antigravity-cli/${GEMINI_CHEAP_MODEL}`);
  writeFileSync(CAPS, JSON.stringify({ capped: {} }));
  assert.deepEqual(liveCaps(), {});
});

test("r2-1b: a model-unavailable exit is no provider fault: providerFaultOf null, capProviderOnUpstreamExit caps nothing; a real upstream exit still caps", () => {
  const unavailable = { type: "exit", code: null, error: `agy exited (code null) after: ${MSG}`, modelUnavailable: true, ts: Date.now() };
  assert.equal(providerFaultOf(unavailable), null);
  writeFileSync(CAPS, JSON.stringify({ capped: {} }));
  const calls = [];
  assert.equal(capProviderOnUpstreamExit("antigravity-cli", unavailable, { agentId: "rn-x", cap: (...a) => { calls.push(a); return {}; }, readCaps: () => ({}), log() {} }), null);
  assert.deepEqual(calls, [], "no cap written");
  // control: the upstream flag still caps the provider
  const upstream = { type: "exit", code: 1, error: "agy exited (code 1) after: Internal error", upstream: true, ts: Date.now() };
  assert.equal(providerFaultOf(upstream)?.kind, "upstream");
  assert.equal(capProviderOnUpstreamExit("antigravity-cli", upstream, { agentId: "rn-x", cap: (...a) => { calls.push(a); return {}; }, readCaps: () => ({}), log() {} })?.kind, "upstream");
  assert.equal(calls.length, 1);
});

test("r2-1b: RunnerBackend: a model-unavailable exit emits upstream_exit once (this spawn fails over), logs once, and writes no provider cap", async () => {
  writeFileSync(CAPS, JSON.stringify({ capped: {} }));
  const vs = tmp();
  const b = new RunnerBackend({ client: { vs, home: path.join(vs, "runner"), request: async () => { throw new Error("unused"); }, stream: () => ({ close() {} }) }, buildPrefix: async () => "" });
  b.live.hwm = new Map();
  b.noteSeen = () => {};
  b.emitTimeline = () => {};
  b.refreshLaneWhosHere = async () => {};
  const agent = { id: "rn-mu1", provider: "antigravity-cli", model: "gemini-3.8-flash", status: "running", cwd: CWD, labels: { role: "worker" } };
  b.fetchAgent = async () => ({ agent });
  const out = [];
  b.emitEvent = (e) => out.push(e);
  const ts = Date.now();
  for (const event of [
    { seq: 0, ts, type: "created", provider: agent.provider, model: agent.model },
    { seq: 1, ts, type: "input", text: "Unit x" },
    { seq: 2, ts, type: "error", message: MSG },
    { seq: 3, ts, type: "exit", code: null, error: `agy exited (code null) after: ${MSG}`, modelUnavailable: true },
  ]) await b.handleLogEvent({ id: agent.id, event });
  const ux = out.filter((e) => e.kind === "upstream_exit");
  assert.equal(ux.length, 1, JSON.stringify(out.map((e) => e.kind)));
  assert.match(ux[0].error, /model unavailable: antigravity-cli does not offer "gemini-3\.8-flash"/);
  assert.deepEqual(liveCaps(), {}, "other models on the provider keep routing: no provider cap");
});
