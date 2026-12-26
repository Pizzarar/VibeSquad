import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createPlugin } from "../server/hooks/agent-duties.ts";

function setup(direction) {
  const dir = mkdtempSync(join(tmpdir(), "vs-worker-dir-"));
  const vsHome = join(dir, ".vibesquad");
  const root = join(dir, "root");
  const repo = join(dir, "repo");
  mkdirSync(vsHome, { recursive: true });
  mkdirSync(root, { recursive: true });
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(
    join(vsHome, "teams.json"),
    JSON.stringify({
      teams: [
        {
          id: "squad",
          name: "Squad",
          ...(direction ? { direction } : {}),
          lanes: [{ id: "demo", name: "Demo", code: "Dem", paths: ["repo"] }],
          paths: ["repo"],
        },
      ],
    }),
    "utf8",
  );
  writeFileSync(join(vsHome, "profiles.json"), JSON.stringify({ profiles: [] }), "utf8");
  const prev = {
    VIBESQUAD_HOME: process.env.VIBESQUAD_HOME,
    VIBESQUAD_TEAMS_FILE: process.env.VIBESQUAD_TEAMS_FILE,
    VIBESQUAD_PROFILES_PATH: process.env.VIBESQUAD_PROFILES_PATH,
  };
  process.env.VIBESQUAD_HOME = vsHome;
  process.env.VIBESQUAD_TEAMS_FILE = join(vsHome, "teams.json");
  process.env.VIBESQUAD_PROFILES_PATH = join(vsHome, "profiles.json");

  const before = new Map();
  const stop = createPlugin({ startWatcher: false, briefRoot: root, setLabels: async () => {}, archiveAgent: async () => {} })({
    before: (name, fn) => (before.set(name, fn), () => before.delete(name)),
    on: () => () => {},
  });
  const spawn = async (labels, config) => {
    const req = { config: { title: "T", ...config }, labels };
    return (await before.get("agent.create")({ request: req })) ?? req;
  };
  return {
    spawn,
    cleanup() {
      stop();
      for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      rmSync(dir, { recursive: true, force: true });
    },
    repo,
    vsHome,
  };
}

test("workers get one Direction line when releaseFreeze or polishStopped is set", async () => {
  const ctx = setup({ polishStopped: true, releaseFreeze: { commit: "abc123", release: "1.0.0", items: ["a", "b"] } });
  try {
    const out = await ctx.spawn(
      { team: "squad", lane: "demo", role: "worker" },
      { cwd: ctx.repo, provider: "claude", systemPrompt: "Task." },
    );
    const sys = String(out?.config?.systemPrompt ?? "");
    const lines = sys.split("\n").filter((l) => l.startsWith("Direction: "));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /polishStopped=true/);
    assert.match(lines[0], /releaseFreeze=abc123/);
    assert.match(lines[0], /release=1\.0\.0/);
    assert.match(lines[0], /items=2/);
    assert.ok(sys.indexOf("Direction: ") < sys.indexOf("Starting git state"), "Direction precedes volatile git snapshot");
  } finally {
    ctx.cleanup();
  }
});

test("workers get no Direction line when direction is unset or empty", async () => {
  const ctx = setup(undefined);
  try {
    const out = await ctx.spawn(
      { team: "squad", lane: "demo", role: "worker" },
      { cwd: ctx.repo, provider: "claude", systemPrompt: "Task." },
    );
    const sys = String(out?.config?.systemPrompt ?? "");
    assert.ok(!sys.includes("<!-- vibesquad:direction -->"));
    assert.ok(!sys.includes("Direction: "));
  } finally {
    ctx.cleanup();
  }
});

test("stale Direction line is stripped from a reused worker prompt when direction clears", async () => {
  const ctx = setup(undefined);
  try {
    const out = await ctx.spawn(
      { team: "squad", lane: "demo", role: "worker" },
      { cwd: ctx.repo, provider: "claude", systemPrompt: "Task.\n\n<!-- vibesquad:direction -->\nDirection: polishStopped=true" },
    );
    const sys = String(out?.config?.systemPrompt ?? "");
    assert.ok(!sys.includes("Direction: polishStopped=true"));
    assert.ok(!sys.includes("<!-- vibesquad:direction -->"));
  } finally {
    ctx.cleanup();
  }
});
