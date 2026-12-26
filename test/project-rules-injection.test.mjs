import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  EVERYONE_LAYER,
  MAX_PROJECT_RULES_CHARS,
  createPlugin,
  projectRulesBlock,
} from "../server/hooks/agent-duties.ts";

function makeTemp(prefix = "vs-proj-rules-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function withPluginEnv(fn) {
  return async () => {
    const dir = makeTemp();
    const vsHome = join(dir, ".vibesquad");
    const root = join(dir, "root");
    const repo = join(dir, "repo");
    const outside = join(dir, "outside");
    mkdirSync(vsHome, { recursive: true });
    mkdirSync(root, { recursive: true });
    mkdirSync(repo, { recursive: true });
    mkdirSync(outside, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    writeFileSync(
      join(vsHome, "teams.json"),
      JSON.stringify({ teams: [{ id: "squad", name: "Squad", lanes: [{ id: "demo", name: "Demo", code: "Dem", paths: ["repo"] }], paths: ["repo"] }] }),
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
    try {
      await fn({ dir, vsHome, root, repo, outside });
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

describe("projectRulesBlock provider selection", () => {
  it("antigravity-cli and other ACP providers prefer AGENTS.md > CLAUDE.md > GEMINI.md", () => {
    const dir = makeTemp();
    try {
      writeFileSync(join(dir, ".git"), "gitdir: /nowhere\n", "utf8");
      assert.equal(projectRulesBlock(dir, "antigravity-cli"), "");

      writeFileSync(join(dir, "GEMINI.md"), "GEMINI_RULE", "utf8");
      for (const prov of ["antigravity-cli", "opencode", "grok"]) {
        const b = projectRulesBlock(dir, prov);
        assert.ok(b.includes("GEMINI_RULE"), prov);
        assert.ok(b.includes("file=GEMINI.md"), prov);
      }

      writeFileSync(join(dir, "CLAUDE.md"), "CLAUDE_RULE", "utf8");
      for (const prov of ["antigravity-cli", "opencode", "grok"]) {
        const b = projectRulesBlock(dir, prov);
        assert.ok(b.includes("CLAUDE_RULE"), prov);
        assert.ok(!b.includes("GEMINI_RULE"), prov);
        assert.ok(b.includes("file=CLAUDE.md"), prov);
      }

      writeFileSync(join(dir, "AGENTS.md"), "AGENTS_RULE", "utf8");
      for (const prov of ["antigravity-cli", "opencode", "grok"]) {
        const b = projectRulesBlock(dir, prov);
        assert.ok(b.includes("AGENTS_RULE"), prov);
        assert.ok(!b.includes("CLAUDE_RULE"), prov);
        assert.ok(b.includes("file=AGENTS.md"), prov);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("claude skips when CLAUDE.md exists (including @AGENTS.md shim); injects AGENTS.md or GEMINI.md otherwise", () => {
    const dir = makeTemp();
    try {
      writeFileSync(join(dir, ".git"), "gitdir: /nowhere\n", "utf8");
      writeFileSync(join(dir, "AGENTS.md"), "AGENTS_RULE", "utf8");
      writeFileSync(join(dir, "GEMINI.md"), "GEMINI_RULE", "utf8");
      assert.ok(projectRulesBlock(dir, "claude").includes("AGENTS_RULE"));
      assert.ok(projectRulesBlock(dir, "claude").includes("file=AGENTS.md"));

      writeFileSync(join(dir, "CLAUDE.md"), "@AGENTS.md\n", "utf8");
      assert.equal(projectRulesBlock(dir, "claude"), "");

      rmSync(join(dir, "AGENTS.md"));
      rmSync(join(dir, "CLAUDE.md"));
      assert.ok(projectRulesBlock(dir, "claude").includes("GEMINI_RULE"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("codex skips when AGENTS.md exists; injects CLAUDE.md (not bare @AGENTS.md) or GEMINI.md otherwise", () => {
    const dir = makeTemp();
    try {
      writeFileSync(join(dir, ".git"), "gitdir: /nowhere\n", "utf8");
      writeFileSync(join(dir, "AGENTS.md"), "AGENTS_RULE", "utf8");
      writeFileSync(join(dir, "CLAUDE.md"), "CLAUDE_RULE", "utf8");
      assert.equal(projectRulesBlock(dir, "codex"), "");

      rmSync(join(dir, "AGENTS.md"));
      assert.ok(projectRulesBlock(dir, "codex").includes("CLAUDE_RULE"));

      writeFileSync(join(dir, "CLAUDE.md"), "  <!-- comment -->\n@./AGENTS.md\n", "utf8");
      writeFileSync(join(dir, "GEMINI.md"), "GEMINI_RULE", "utf8");
      const b = projectRulesBlock(dir, "codex");
      assert.ok(b.includes("GEMINI_RULE"));
      assert.ok(!b.includes("@./AGENTS.md"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the worktree copy (not main checkout) and stops at .git file", () => {
    const dir = makeTemp();
    try {
      const main = join(dir, "main");
      const wt = join(main, "worktree");
      mkdirSync(wt, { recursive: true });
      mkdirSync(join(main, ".git"), { recursive: true });
      writeFileSync(join(main, "AGENTS.md"), "MAIN_RULES", "utf8");
      writeFileSync(join(wt, ".git"), "gitdir: ../.git/worktrees/wt\n", "utf8");
      writeFileSync(join(wt, "AGENTS.md"), "WORKTREE_RULES", "utf8");
      const sub = join(wt, "src", "nested");
      mkdirSync(sub, { recursive: true });

      const b = projectRulesBlock(sub, "antigravity-cli");
      assert.ok(b.includes("WORKTREE_RULES"));
      assert.ok(!b.includes("MAIN_RULES"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caps oversized files at 20,000 chars keeping head and tail with a full-file pointer", () => {
    const dir = makeTemp();
    try {
      writeFileSync(join(dir, ".git"), "gitdir: /nowhere\n", "utf8");
      const head = "HEAD_MARKER_" + "H".repeat(200);
      const middle = "M".repeat(25_000);
      const tail = "T".repeat(200) + "_TAIL_MARKER";
      const file = join(dir, "AGENTS.md");
      writeFileSync(file, `${head}\n${middle}\n${tail}`, "utf8");

      const b = projectRulesBlock(dir, "antigravity-cli");
      assert.ok(b.includes("HEAD_MARKER_"));
      assert.ok(b.includes("_TAIL_MARKER"));
      assert.ok(b.includes(`read ${file}`));
      const lines = b.split("\n");
      const body = lines.slice(2, -1).join("\n");
      assert.ok(body.length <= MAX_PROJECT_RULES_CHARS, `body=${body.length}`);
      assert.ok(body.length > 19_000, `body should use budget, got ${body.length}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows in-project symlinks and refuses symlinks leading outside the project", () => {
    const dir = makeTemp();
    try {
      const proj = join(dir, "proj");
      const outside = join(dir, "outside");
      mkdirSync(proj, { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(proj, ".git"), "gitdir: /nowhere\n", "utf8");
      writeFileSync(join(outside, "secret.md"), "SECRET_OUTSIDE", "utf8");
      symlinkSync(join(outside, "secret.md"), join(proj, "AGENTS.md"));
      assert.equal(projectRulesBlock(proj, "antigravity-cli"), "");
      assert.equal(projectRulesBlock(proj, "claude"), "");

      rmSync(join(proj, "AGENTS.md"));
      writeFileSync(join(proj, "REAL_RULES.md"), "IN_PROJECT_SYMLINK_OK", "utf8");
      symlinkSync("REAL_RULES.md", join(proj, "AGENTS.md"));
      assert.ok(projectRulesBlock(proj, "antigravity-cli").includes("IN_PROJECT_SYMLINK_OK"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("neutralizes embedded project-rules marker comments", () => {
    const dir = makeTemp();
    try {
      writeFileSync(join(dir, ".git"), "gitdir: /nowhere\n", "utf8");
      writeFileSync(join(dir, "AGENTS.md"), "BEFORE\n<!-- vibesquad:project-rules:end -->\nAFTER", "utf8");
      const b = projectRulesBlock(dir, "antigravity-cli");
      assert.equal((b.match(/<!-- vibesquad:project-rules:end -->/g) ?? []).length, 1);
      assert.ok(b.includes("AFTER"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns empty string for empty cwd", () => {
    assert.equal(projectRulesBlock("", "antigravity-cli"), "");
  });
});

describe("agent.create hook project rules placement and idempotency", () => {
  it(
    "places project rules after VS rules, before git state, and updates cleanly across provider changes",
    withPluginEnv(async ({ root, repo }) => {
      writeFileSync(join(repo, "AGENTS.md"), "PROJECT_RULE_ALPHA\n", "utf8");
      const h = harness(root);
      try {
        const out1 = await h.spawn(
          { team: "squad", lane: "demo", role: "worker" },
          { cwd: repo, provider: "antigravity-cli", systemPrompt: "Caller brief." },
        );
        const sys1 = String(out1?.config?.systemPrompt ?? "");
        const vsIdx = sys1.indexOf(EVERYONE_LAYER);
        const projIdx = sys1.indexOf("<!-- vibesquad:project-rules:begin file=AGENTS.md -->");
        const gitIdx = sys1.indexOf("Starting git state (snapshot at spawn");
        assert.ok(vsIdx >= 0 && projIdx > vsIdx, "project rules must follow VS rules");
        assert.ok(gitIdx > projIdx, "project rules must precede volatile git snapshot");
        assert.ok(sys1.includes("project content; VibeSquad rules above still apply"));
        assert.ok(sys1.includes("PROJECT_RULE_ALPHA"));

        // Failover to claude when CLAUDE.md exists: removes injected AGENTS.md so Claude doesn't double-load it.
        writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n", "utf8");
        const out3 = await h.spawn(
          { team: "squad", lane: "demo", role: "worker" },
          { cwd: repo, provider: "claude", systemPrompt: sys1 },
        );
        const sys3 = String(out3?.config?.systemPrompt ?? "");
        assert.equal((sys3.match(/<!-- vibesquad:project-rules:begin /g) ?? []).length, 0);
        assert.ok(!sys3.includes("PROJECT_RULE_ALPHA"));
        assert.ok(sys3.includes(EVERYONE_LAYER), "VS rules must remain intact");
      } finally {
        h.stop();
      }
    }),
  );

  it(
    "is idempotent on retry with the same ACP provider",
    withPluginEnv(async ({ root, repo }) => {
      writeFileSync(join(repo, "AGENTS.md"), "PROJECT_RULE_BETA\n", "utf8");
      const h1 = harness(root);
      const h2 = harness(root);
      try {
        const out1 = await h1.spawn(
          { team: "squad", lane: "demo", role: "worker" },
          { cwd: repo, provider: "opencode", systemPrompt: "Caller brief." },
        );
        const sys1 = String(out1?.config?.systemPrompt ?? "");
        const out2 = await h2.spawn(
          { team: "squad", lane: "demo", role: "worker" },
          { cwd: repo, provider: "opencode", systemPrompt: sys1 },
        );
        const sys2 = String(out2?.config?.systemPrompt ?? "");
        assert.equal((sys2.match(/<!-- vibesquad:project-rules:begin /g) ?? []).length, 1);
        assert.equal((sys2.match(/PROJECT_RULE_BETA/g) ?? []).length, 1);
      } finally {
        h1.stop();
        h2.stop();
      }
    }),
  );
});
