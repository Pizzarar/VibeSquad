// idea-2895 (1219D-C1): the volatile "Starting git state" line rides after the lane artifact and
// lessons blocks so the stable bytes form a longer cacheable prefix. Pure reorder: every other line
// is byte-identical to the old composition (git line right after the composed prefix/notes/caller parts).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  EVERYONE_LAYER,
  composeSpawnPromptParts,
  createPlugin,
  inspectGitSpawnState,
  injectedPrefix,
  laneArtifactBlock,
  laneBriefBlock,
  lessonsDigestBlock,
  placeGitStateLast,
} from "../server/hooks/agent-duties.ts";
import { LESSONS_END, appendLesson } from "../server/lessons.mjs";

const GIT_PREFIX = "Starting git state (snapshot at spawn";
const ART_END = "<!-- vibesquad:lane-artifact:end -->";
const LANE = "demo";
const ROLES = [
  ["lead", { role: "lead" }],
  ["brainstorm", { role: "brainstorm" }],
  ["worker", { role: "worker" }],
  ["review", { role: "worker", job: "review" }],
];
const PROVIDERS = ["claude", "codex", "antigravity-cli", "opencode", "grok"];
// Grok has no Buddy rung (inactive-or-role-tier): brainstorm×grok never spawns (explicit lead×grok is allowed, idea-2976).
const NO_RUNG = new Set(["brainstorm×grok"]);
const CALLER = "Caller notes for this spawn.\nSecond caller line.";

const sorted = (s) => s.split("\n").slice().sort();
const gitIdx = (lines) => lines.findIndex((l) => l.startsWith(GIT_PREFIX));
const count = (s) => s.split("\n").filter((l) => l.startsWith(GIT_PREFIX)).length;

function withEnv(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-git-order-"));
    const vsHome = join(dir, ".vibesquad");
    const root = join(dir, "root");
    const repo = join(dir, "repo");
    mkdirSync(vsHome, { recursive: true });
    mkdirSync(join(root, "docs", "lanes", LANE), { recursive: true });
    mkdirSync(join(root, "docs", "brainstorm"), { recursive: true });
    writeFileSync(join(root, "docs", "lanes", LANE, "SPEC.md"), "# demo SPEC\n\nStable lane spec line.\n", "utf8");
    writeFileSync(join(root, "docs", "lanes", LANE, "TASKS.json"), JSON.stringify({ laneId: LANE, units: [{ id: "u1", status: "todo" }] }), "utf8");
    writeFileSync(join(root, "docs", "brainstorm", `${LANE}.md`), "## Done when\n- demo ships\n", "utf8");
    writeFileSync(
      join(vsHome, "teams.json"),
      JSON.stringify({ teams: [{ id: "squad", name: "Squad", lanes: [{ id: LANE, name: "Demo", code: "Dem", paths: ["repo"] }], paths: ["repo"] }] }),
      "utf8",
    );
    writeFileSync(join(vsHome, "profiles.json"), JSON.stringify({ profiles: [] }), "utf8");
    appendLesson({ category: LANE, title: "demo lane lesson", cause: "c", rule: "r" }, { storePath: join(vsHome, "lessons.jsonl") });
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const prev = {
      VIBESQUAD_HOME: process.env.VIBESQUAD_HOME,
      VIBESQUAD_TEAMS_FILE: process.env.VIBESQUAD_TEAMS_FILE,
      VIBESQUAD_PROFILES_PATH: process.env.VIBESQUAD_PROFILES_PATH,
    };
    process.env.VIBESQUAD_HOME = vsHome;
    process.env.VIBESQUAD_TEAMS_FILE = join(vsHome, "teams.json");
    process.env.VIBESQUAD_PROFILES_PATH = join(vsHome, "profiles.json");
    try {
      await fn({ vsHome, root, repo });
    } finally {
      for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function harness(root) {
  const before = new Map();
  const server = {
    before: (name, fn) => (before.set(name, fn), () => before.delete(name)),
    on: () => () => {},
  };
  const stop = createPlugin({ startWatcher: false, briefRoot: root, setLabels: async () => {}, archiveAgent: async () => {} })(server);
  const spawn = async (labels, config) => {
    const req = { config: { title: "T", ...config }, labels };
    return (await before.get("agent.create")({ request: req })) ?? req;
  };
  return { stop, spawn };
}

describe("idea-2895: git snapshot after lane artifact + lessons", () => {
  for (const [roleName, roleLabels] of ROLES) {
    for (const provider of PROVIDERS) {
      it(
        `${roleName} × ${provider}: same lines as the old composition, git line after artifact and lessons`,
        withEnv(async ({ root, repo }) => {
          const h = harness(root);
          let out;
          try {
            // Grok's auto route needs live usage; an explicit model is the routable grok spawn.
            const spawn = h.spawn({ team: "squad", lane: LANE, ...roleLabels }, { cwd: repo, provider, ...(provider === "grok" ? { model: "grok-4.7" } : {}), systemPrompt: CALLER });
            if (NO_RUNG.has(`${roleName}×${provider}`)) {
              // No ladder rung: the spawn is refused, so no prompt ships for this pair.
              await assert.rejects(spawn, { code: "NO_ELIGIBLE_POOL" });
              return;
            }
            out = await spawn;
          } finally {
            h.stop();
          }
          const sys = String(out?.config?.systemPrompt ?? "");

          // Old composition (pre-idea-2895): prefix, notes, caller, git, [brief], artifact, lessons.
          const prefix = injectedPrefix(roleLabels.role, repo);
          const git = await inspectGitSpawnState(repo);
          assert.ok(git?.startsWith(GIT_PREFIX), "fixture repo yields a git snapshot");
          const lessons = lessonsDigestBlock({ lane: LANE, role: roleLabels.role });
          assert.ok(lessons.endsWith(LESSONS_END), "fixture lane has a lessons block");
          const old = [
            composeSpawnPromptParts(prefix, "", CALLER, git).join("\n\n"),
            roleLabels.role === "brainstorm" ? laneBriefBlock(root, LANE) : "",
            laneArtifactBlock(root, LANE),
            lessons,
          ]
            .filter(Boolean)
            .join("\n\n");
          assert.ok(sys.startsWith(EVERYONE_LAYER), "prefix leads");

          // (a) byte-identical lines apart from order; only the git line moved.
          assert.deepEqual(sorted(sys), sorted(old), "same multiset of lines");
          const lines = sys.split("\n");
          const oldLines = old.split("\n");
          assert.ok(gitIdx(oldLines) < oldLines.indexOf(ART_END), "old order had git before the artifact");
          const drop = (ls) => {
            const i = gitIdx(ls);
            return [...ls.slice(0, i - 1), ...ls.slice(i + 1)]; // the git line and its blank separator
          };
          assert.deepEqual(drop(lines), drop(oldLines), "everything but the git line keeps its order");

          // (b) git line after both end markers, exactly once, last.
          const gi = gitIdx(lines);
          assert.equal(count(sys), 1);
          assert.ok(gi > lines.indexOf(ART_END), "git after the lane artifact end marker");
          assert.ok(gi > lines.indexOf(LESSONS_END), "git after the lessons end marker");
          assert.equal(gi, lines.length - 1, "git line is the last line");
        }),
      );
    }
  }

  it(
    "re-composed prompt (resume/handoff: incoming prompt already carries prefix, git, artifact, lessons) keeps exactly one git line, last",
    withEnv(async ({ root, repo }) => {
      const h = harness(root);
      try {
        const first = await h.spawn({ team: "squad", lane: LANE, role: "lead" }, { cwd: repo, provider: "claude", systemPrompt: CALLER });
        const sys1 = String(first.config.systemPrompt);
        assert.equal(count(sys1), 1);
        // Resume: the composed prompt comes back in; the lessons step strips and re-appends its block.
        const again = await h.spawn({ team: "squad", lane: LANE, role: "lead" }, { cwd: repo, provider: "claude", systemPrompt: sys1 });
        const sys2 = String(again.config.systemPrompt);
        assert.equal(count(sys2), 1, "one git line after re-compose");
        const lines = sys2.split("\n");
        assert.equal(gitIdx(lines), lines.length - 1, "git line still last");
        assert.ok(gitIdx(lines) > lines.indexOf(LESSONS_END));
        assert.deepEqual(sorted(sys2), sorted(sys1), "re-compose changes no lines");

        // A legacy prompt with the git line before the artifact (old order) gets it moved, not duplicated.
        const legacy = sys1.split("\n");
        const gi = gitIdx(legacy);
        const gitLine = legacy[gi];
        legacy.splice(gi - 1, 2);
        const artAt = legacy.findIndex((l) => l.startsWith("<!-- vibesquad:lane-artifact:begin"));
        legacy.splice(artAt, 0, gitLine, "");
        const legacySys = legacy.join("\n");
        const fixed = await h.spawn({ team: "squad", lane: LANE, role: "lead" }, { cwd: repo, provider: "claude", systemPrompt: legacySys });
        const sys3 = String(fixed.config.systemPrompt);
        assert.equal(count(sys3), 1);
        assert.equal(sys3, sys1, "legacy order re-composes to the new order");
      } finally {
        h.stop();
      }
    }),
  );
});

describe("placeGitStateLast", () => {
  const G = `${GIT_PREFIX} — re-check before commit/push/merge): branch=b, origin=0 behind / 0 ahead, dirty=0 files.`;
  it("moves a mid-prompt git part to the end with its separator", () => {
    assert.equal(placeGitStateLast(`A\n\n${G}\n\nB\nC`), `A\n\nB\nC\n\n${G}`);
  });
  it("leaves an already-last line and git-free prompts untouched", () => {
    assert.equal(placeGitStateLast(`A\n\n${G}`), `A\n\n${G}`);
    assert.equal(placeGitStateLast(`A\n\n${G}\n`), `A\n\n${G}\n`);
    assert.equal(placeGitStateLast("A\n\nB"), "A\n\nB");
    assert.equal(placeGitStateLast(""), "");
  });
  it("collapses duplicate git lines to the first", () => {
    assert.equal(placeGitStateLast(`${G}\n\nA\n\n${G.replace("b,", "c,")}`), `A\n\n${G}`);
  });
  it("ignores a mid-line mention", () => {
    const s = `see "${GIT_PREFIX}" below\n\nB`;
    assert.equal(placeGitStateLast(s), s);
  });
});
