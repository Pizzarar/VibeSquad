// @Dra M3b fix H1: the mock seat's text-only mode end to end at the runner layer (claude adapter argv, agent env, fail-closed).
import "./helpers/clean-env.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createClaudeAdapter, effectivePermissionMode, isTextOnlyAgent } from "../runner/adapters/claude.mjs";
import { PROTECTED_LABEL_KEYS, agentEnv, requireTextOnlySupport } from "../runner/runner.mjs";
import { SEAT_LABELS } from "../server/mock-seat.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });

function fakeSpawn() {
  const impl = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    impl.calls.push({ file, args, opts });
    return child;
  };
  impl.calls = [];
  return impl;
}
const seatMeta = { role: "worker", profile: "Implement", labels: { ...SEAT_LABELS }, permissionMode: "auto" };

function start(meta, t) {
  const root = mkdtempSync(path.join(tmpRoot, "vs-seat-argv-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const spawnImpl = fakeSpawn();
  const adapter = createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: true, mcpPath: "vs-mcp.mjs", promptsDir: path.join(root, "prompts") });
  adapter.start({ id: "rn-seat", cwd: root, env: {}, meta, emit() {}, onExit() {} });
  return { args: spawnImpl.calls[0].args, root, adapter };
}

test("text-only seat: --tools \"\", strict MCP with no config, dontAsk, no extras", (t) => {
  const { args, root, adapter } = start({ ...seatMeta, labels: { ...seatMeta.labels, "vs.mcp": "playwright" } }, t);
  assert.equal(adapter.textOnly, true);
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(!args.includes("--mcp-config"), "no MCP server config at all");
  assert.ok(!args.includes("--allowedTools"));
  assert.ok(args.includes("--no-session-persistence"), "the seat keeps no Claude session file (fix2 H1)");
  assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk", "an auto/bypass modeId cannot widen it");
  assert.equal(effectivePermissionMode({ ...seatMeta, permissionMode: "bypassPermissions" }), "dontAsk");
  let files = [];
  try { files = readdirSync(path.join(root, "prompts")); } catch { /* nothing written */ }
  assert.ok(!files.some(f => f.endsWith(".mcp.json")), "no MCP config file written");
});

test("an ordinary worker keeps its tools and MCP (null path: label absent or another value)", (t) => {
  for (const labels of [{ role: "worker" }, { role: "worker", "vs.tools": "all" }]) {
    const { args } = start({ role: "worker", labels }, t);
    assert.ok(!args.includes("--tools"));
    assert.ok(args.includes("--mcp-config"));
    assert.equal(isTextOnlyAgent({ labels }), false);
  }
});

test("text-only agent env carries no VS_AGENT_TOKEN; a normal one does", () => {
  const base = { PATH: process.env.PATH, VS_AGENT_TOKEN: "inherited" };
  assert.equal(agentEnv("rn-1", seatMeta, base, { token: "secret", provider: "claude" }).VS_AGENT_TOKEN, undefined);
  assert.equal(agentEnv("rn-2", { role: "worker", labels: {} }, base, { token: "secret", provider: "claude" }).VS_AGENT_TOKEN, "secret");
});

test("fail closed: a provider without a text-only mode refuses the seat; the label cannot be patched away", () => {
  assert.throws(() => requireTextOnlySupport({ start() {} }, "codex", seatMeta), /no text-only/);
  assert.throws(() => requireTextOnlySupport(undefined, "x", seatMeta), /no text-only/);
  assert.doesNotThrow(() => requireTextOnlySupport({ textOnly: true }, "claude", seatMeta));
  assert.doesNotThrow(() => requireTextOnlySupport({ start() {} }, "codex", { labels: {} }));
  assert.ok(PROTECTED_LABEL_KEYS.includes("vs.tools"));
});
