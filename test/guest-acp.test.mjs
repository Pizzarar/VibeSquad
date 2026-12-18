// idea-2831: Grok Build as a Conference guest over ACP (ask mode, every permission cancelled, throwaway cwd, hard timeout).
// A real node child running test/fixtures/fake-acp-guest.mjs stands in for `grok agent stdio` (never the real CLI).
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const council = await import("../server/council-ask.mjs");
const { PROVIDERS, getAllowedGuestTools } = await import("../server/provider-registry.mjs");

const FAKE = fileURLToPath(new URL("./fixtures/fake-acp-guest.mjs", import.meta.url));
const SEAT = { provider: "grok", model: "grok-sub/grok-4.7" };
const base = { disabledProviders: [], cappedProviders: {}, ignoreDiskCaps: true };
const work = mkdtempSync(path.join(os.tmpdir(), "vs-guest-acp-test-"));
test.after(() => rmSync(work, { recursive: true, force: true }));

function fakeSpawn(mode, out, spawned = []) {
  return (file, args, opts) => {
    assert.equal(file, "grok"); assert.deepEqual(args, ["agent", "stdio"]);
    const c = spawn(process.execPath, [FAKE], { ...opts, env: { ...opts.env, FAKE_MODE: mode, FAKE_OUT: out } });
    spawned.push(c);
    return c;
  };
}
const facts = (f) => readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("seat listed available when the pool is not capped; label and read-only tools", () => {
  const seat = council.findSeat(SEAT, base);
  assert.equal(seat.available, true);
  assert.equal(seat.reason, undefined);
  assert.deepEqual(seat.toolsAllowed, ["read_file"]);
  // 4.6 / 4.5 trial rows are outside the canary's scope.
  assert.equal(council.findSeat({ provider: "grok", model: "grok-sub/grok-4.6" }, base).available, false);
});

test("guestSeats: capped, disabled and known-full usage make the seat unavailable", () => {
  assert.equal(council.findSeat(SEAT, { ...base, cappedProviders: ["grok-sub"] }).reason, "capped");
  assert.equal(council.findSeat(SEAT, { ...base, disabledProviders: ["grok-sub"] }).reason, "disabled");
  const full = [{ id: "grok-sub", status: "ok", usedPct: 100, checkedAt: Date.now() }];
  assert.equal(council.findSeat(SEAT, { ...base, usageProviders: full }).available, false);
});

test("registry: the acp guest needs its canary record and an in-scope model; no tools-off claim", () => {
  const entry = PROVIDERS.grok;
  assert.equal(entry.oneShotToolsOff, undefined);
  assert.deepEqual(getAllowedGuestTools(entry, "grok-sub/grok-4.7"), ["read_file"]);
  assert.equal(getAllowedGuestTools(entry, "grok-sub/grok-4.5"), null);
  assert.equal(getAllowedGuestTools({ ...entry, guestCanary: undefined }, "grok-sub/grok-4.7"), null);
  assert.equal(getAllowedGuestTools({ ...entry, guestCanary: { probedAt: "x" } }, "grok-sub/grok-4.7"), null);
});

test("ok run: ask mode, mcpServers [], throwaway empty cwd (not the repo), cleaned up", async () => {
  const out = path.join(work, "ok.jsonl");
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("ok", out), capOpts: base, timeoutMs: 5000 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, "hello owner");
  const [session, mode] = facts(out);
  assert.deepEqual(session.mcpServers, []);
  assert.equal(mode.mode, "ask");
  assert.match(session.paramsCwd, /vs-guest-acp-.*[\\/]cwd$/);
  assert.notEqual(path.resolve(session.paramsCwd), path.resolve(process.cwd()));
  assert.equal(existsSync(session.paramsCwd), false, "throwaway dir removed after the run");
});

test("a permission request / tool call is cancelled and logged; the run still completes", async () => {
  const out = path.join(work, "perm.jsonl");
  const warns = [];
  const orig = console.warn; console.warn = (...a) => warns.push(a.join(" "));
  let r;
  try { r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("perm", out), capOpts: base, timeoutMs: 5000 }); }
  finally { console.warn = orig; }
  assert.equal(r.ok, true, r.error);
  const reply = facts(out).find((f) => f.permissionReply);
  assert.deepEqual(reply.permissionReply, { outcome: { outcome: "cancelled" } });
  assert.ok(warns.some((w) => /permission-denied/.test(w) && /write \/etc\/x/.test(w)), warns.join("\n"));
  assert.ok(warns.some((w) => /tool-call/.test(w)));
});

test("hard timeout kills the guest process", async () => {
  const out = path.join(work, "hang.jsonl");
  const spawned = [];
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("hang", out, spawned), capOpts: base, timeoutMs: 600 });
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.equal(r.dispatched, true);
  const child = spawned[0];
  await new Promise((res) => (child.exitCode !== null || child.signalCode ? res() : child.once("exit", res)));
  assert.ok(child.exitCode !== null || child.signalCode, "child exited");
});

test("unavailable seat never spawns", async () => {
  let spawned = false;
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: () => { spawned = true; }, capOpts: { ...base, cappedProviders: ["grok-sub"] } });
  assert.equal(r.ok, false); assert.equal(r.dispatched, false); assert.equal(spawned, false);
});
