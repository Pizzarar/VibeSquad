import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import {
  LESSONS_BEGIN,
  LESSONS_END,
  STANDING_RULES,
  appendLesson,
  readLessons,
  renderLessonsDigest,
  resolveLessonsStorePath,
} from "../server/lessons.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tempStore = () => join(mkdtempSync(join(tmpdir(), "vs-lessons-")), "lessons.jsonl");

const BASE_TS = Date.parse("2026-11-03T12:00:00.000Z");

function lesson(overrides = {}) {
  return {
    category: "windows",
    title: "PowerShell UTF-8 BOM corrupts JSON",
    cause: "Set-Content writes a BOM that JSON.parse rejects",
    rule: "Use node fs.writeFileSync(..., 'utf8')",
    refs: ["docs/PLAN_BUGS_BATCH1.md"],
    ...overrides,
  };
}

describe("lessons · resolveLessonsStorePath", () => {
  it("defaults to the VibeSquad home dir", () => {
    assert.match(resolveLessonsStorePath(), /lessons\.jsonl$/);
    assert.ok(!resolveLessonsStorePath().includes(join("docs", "LESSONS.jsonl")));
  });

  it("uses <rootDir>/docs/LESSONS.jsonl when rootDir is given", () => {
    const root = join(tmpdir(), "repo");
    assert.equal(resolveLessonsStorePath(root), join(root, "docs", "LESSONS.jsonl"));
  });
});

describe("lessons · appendLesson", () => {
  it("writes one UTF-8 JSONL line with no BOM and returns the saved entry", () => {
    const store = tempStore();
    const saved = appendLesson(lesson(), { storePath: store });

    assert.ok(saved.id);
    assert.ok(saved.createdAt);
    assert.equal(saved.category, "windows");

    const raw = readFileSync(store);
    assert.equal(raw[0], 0x7b, "first byte must be '{', not a UTF-8 BOM");
    const text = raw.toString("utf8");
    assert.ok(!text.startsWith("\uFEFF"));
    const lines = text.trim().split("\n");
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), saved);
  });

  it("appends successive lessons as separate lines", () => {
    const store = tempStore();
    appendLesson(lesson({ id: "a" }), { storePath: store });
    appendLesson(lesson({ id: "b", category: "identity" }), { storePath: store });
    const lines = readFileSync(store, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).id, "a");
    assert.equal(JSON.parse(lines[1]).id, "b");
  });

  it("generates a unique id when omitted and honors an explicit id", () => {
    const store = tempStore();
    const withId = appendLesson(lesson({ id: "explicit-1" }), { storePath: store });
    const noId = appendLesson(lesson(), { storePath: store });
    assert.equal(withId.id, "explicit-1");
    assert.ok(noId.id && noId.id !== "explicit-1");
  });

  it("rejects invalid entries", () => {
    const store = tempStore();
    assert.throws(() => appendLesson(null, { storePath: store }), /must be an object/);
    assert.throws(() => appendLesson({}, { storePath: store }), /category is required/);
    assert.throws(() => appendLesson(lesson({ title: "" }), { storePath: store }), /title is required/);
    assert.throws(() => appendLesson(lesson({ cause: "   " }), { storePath: store }), /cause is required/);
    assert.throws(() => appendLesson(lesson({ rule: undefined }), { storePath: store }), /rule is required/);
    assert.throws(() => appendLesson(lesson({ refs: ["ok", 42] }), { storePath: store }), /refs entries must be strings/);
  });

  it("writes through rootDir (docs/LESSONS.jsonl)", () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-lessons-root-"));
    const saved = appendLesson(lesson(), { rootDir: dir });
    assert.ok(existsSync(join(dir, "docs", "LESSONS.jsonl")));
    assert.equal(readLessons({ rootDir: dir }).length, 1);
    assert.equal(readLessons({ rootDir: dir })[0].id, saved.id);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("lessons · readLessons", () => {
  function seed(store) {
    appendLesson(
      lesson({ id: "old", category: "paseo", createdAt: new Date(BASE_TS - 2000).toISOString(), title: "spawn hang" }),
      { storePath: store },
    );
    appendLesson(
      lesson({ id: "mid", category: "worktrees", createdAt: new Date(BASE_TS - 1000).toISOString(), title: "worktree sprawl" }),
      { storePath: store },
    );
    appendLesson(
      lesson({ id: "new", category: "paseo", createdAt: new Date(BASE_TS).toISOString(), title: "paseo ls deadlock" }),
      { storePath: store },
    );
  }

  it("returns entries newest first", () => {
    const store = tempStore();
    seed(store);
    const all = readLessons({ storePath: store });
    assert.deepEqual(all.map((l) => l.id), ["new", "mid", "old"]);
  });

  it("filters by category (case-insensitive)", () => {
    const store = tempStore();
    seed(store);
    const paseo = readLessons({ category: "PASEO", storePath: store });
    assert.deepEqual(paseo.map((l) => l.id), ["new", "old"]);
  });

  it("filters by a case-insensitive query across fields", () => {
    const store = tempStore();
    seed(store);
    const hits = readLessons({ query: "SPRAWL", storePath: store });
    assert.deepEqual(hits.map((l) => l.id), ["mid"]);
    const none = readLessons({ query: "does-not-exist", storePath: store });
    assert.equal(none.length, 0);
  });

  it("applies the limit", () => {
    const store = tempStore();
    seed(store);
    assert.equal(readLessons({ storePath: store, limit: 2 }).length, 2);
    assert.equal(readLessons({ storePath: store, limit: 0 }).length, 0);
  });

  it("returns [] for a missing store", () => {
    assert.deepEqual(readLessons({ storePath: join(tmpdir(), "nope", "missing.jsonl") }), []);
  });

  it("skips malformed lines instead of throwing", () => {
    const store = tempStore();
    appendLesson(lesson({ id: "good" }), { storePath: store });
    appendFileSync(store, "{ not json }\n", "utf8");
    appendLesson(lesson({ id: "good2" }), { storePath: store });
    const all = readLessons({ storePath: store });
    assert.deepEqual(all.map((l) => l.id), ["good2", "good"]);
  });
});

describe("lessons · renderLessonsDigest", () => {
  it("wraps content in the begin/end markers and includes standing rules", () => {
    const digest = renderLessonsDigest({ storePath: join(tmpdir(), "missing.jsonl") });
    assert.ok(digest.startsWith(LESSONS_BEGIN));
    assert.ok(digest.endsWith(LESSONS_END));
    assert.match(digest, /vs who lead/);
    assert.match(digest, /VibeSquad standing rules/);
  });

  it("lists recent logged lessons", () => {
    const store = tempStore();
    appendLesson(
      lesson({ id: "l1", category: "paseo", title: "CLI deadlock on every turn" }),
      { storePath: store },
    );
    const digest = renderLessonsDigest({ storePath: store });
    assert.match(digest, /\[paseo\] CLI deadlock on every turn/);
  });
});

describe("lessons · docs/LESSONS.md catalog", () => {
  it("exists and documents the core lessons", () => {
    const catalogPath = join(ROOT, "docs", "LESSONS.md");
    assert.ok(existsSync(catalogPath), "docs/LESSONS.md must exist");
    const text = readFileSync(catalogPath, "utf8");
    // Paseo CLI / spawn hang
    assert.match(text, /paseo ls/i);
    assert.match(text, /spawn hang/i);
    // Worktree sanctuary
    assert.match(text, /worktree/i);
    assert.match(text, /LOCALAPPDATA/i);
    // Provider cap failover
    assert.match(text, /failover/i);
    assert.match(text, /Claude/i);
    // BOM lesson
    assert.match(text, /BOM/i);
    assert.match(text, /Set-Content|writeFileSync/i);
  });
});

describe("UX Reviewer alongside standing rule (UX_REVIEW_PROCESS 3B)", () => {
  it("is a standing rule naming the Normal-mode UI files, non-blocking alongside review, fix-before-finished, the owner override and the inbox routing", () => {
    const rule = STANDING_RULES.find((r) => r.startsWith("A plan phase touching Normal-mode UI"));
    assert.ok(rule, "rule present");
    for (const f of ["src/Boring*.tsx", "src/boring*.ts", "src/boring.css", "src/Timeline.tsx", "src/PermissionCard.tsx", "src/BoringContextPanel.tsx"]) assert.ok(rule.includes(f), f);
    assert.match(rule, /UX Review runs alongside:.*without waiting for it/);
    assert.match(rule, /fix its critical and major findings before you call the phase finished/);
    assert.match(rule, /unless the owner overrides/);
    assert.match(rule, /Buddy's own look check doesn't count/);
    assert.match(rule, /inbox cards/);
    assert.ok(renderLessonsDigest({ storePath: tempStore() }).includes(`- ${rule}`), "rendered into the injected digest");
  });
});

describe("coordinated drain standing rule (PLAN_COORDINATED_DRAIN D0)", () => {
  it("is a standing rule (injected into every role), <=300 chars, names the drain handshake and the owner gate", () => {
    const rule = STANDING_RULES.find((r) => r.startsWith("Shared-machine actions"));
    assert.ok(rule, "rule present");
    assert.ok(rule.length <= 300, `${rule.length} chars`);
    assert.match(rule, /vs restart, full-suite slot, runtime sync/);
    assert.match(rule, /holders' leads to drain/);
    assert.match(rule, /`drained`/);
    assert.match(rule, /`<action>-done`/);
    assert.match(rule, /No timer retries/);
    assert.match(rule, /`--kill-background` only with the owner's per-run OK/);
    assert.ok(renderLessonsDigest({ storePath: tempStore() }).includes(`- ${rule}`), "rendered into the injected digest");
  });
});

it("sanctuaryRuleDir derives from the managed root: ~ on POSIX (R11)", async () => {
  const { sanctuaryRuleDir } = await import("../server/lessons.mjs");
  assert.equal(sanctuaryRuleDir({ platform: "linux", env: {}, home: "/home/u", root: "/home/u/.vibesquad/worktrees" }), "~/.vibesquad/worktrees");
  assert.equal(sanctuaryRuleDir({ platform: "linux", env: {}, home: "/home/u", root: "/srv/wt" }), "/srv/wt");
  assert.equal(sanctuaryRuleDir({ platform: "linux", env: {}, home: "/home/u", root: "/home/user2/wt" }), "/home/user2/wt");
});

// win32 path semantics (drive letters, case-insensitive prefix) only exist on a win32 host (path.resolve is host-specific).
it("sanctuaryRuleDir keeps the %LOCALAPPDATA% token on win32 (R11)", { skip: process.platform !== "win32" && "win32 path semantics need a win32 host" }, async () => {
  const { sanctuaryRuleDir } = await import("../server/lessons.mjs");
  assert.equal(
    sanctuaryRuleDir({ platform: "win32", env: { LOCALAPPDATA: String.raw`C:\X\Local` }, root: String.raw`C:\X\Local\VibeSquad\worktrees` }),
    String.raw`%LOCALAPPDATA%\VibeSquad\worktrees`,
  );
  assert.equal(sanctuaryRuleDir({ platform: "linux", env: {}, home: "/home/u", root: "/home/u/.vibesquad/worktrees" }), "~/.vibesquad/worktrees");
  // Prefix collision: C:\App2 must not be treated as being under C:\App.
  assert.equal(
    sanctuaryRuleDir({ platform: "win32", env: { LOCALAPPDATA: String.raw`C:\App` }, root: String.raw`C:\App2\worktrees` }),
    String.raw`C:\App2\worktrees`,
  );
  assert.equal(
    sanctuaryRuleDir({ platform: "win32", env: { LOCALAPPDATA: String.raw`C:\App` }, root: String.raw`C:\App` }),
    "%LOCALAPPDATA%",
  );
  assert.equal(sanctuaryRuleDir({ platform: "linux", env: {}, home: "/home/u", root: "/srv/wt" }), "/srv/wt");
  assert.equal(sanctuaryRuleDir({ platform: "linux", env: {}, home: "/home/u", root: "/home/user2/wt" }), "/home/user2/wt");
  const rule = STANDING_RULES.find((r) => r.startsWith("Run unit work in"));
  if (process.platform === "win32") assert.ok(rule.startsWith(String.raw`Run unit work in \`%LOCALAPPDATA%\VibeSquad\worktrees\<repo>\<unit>\`; never`.replaceAll("\\`", "`")));
});

it("R1: the routing standing rule names roles, not model-named profiles, and the best-use yardstick", () => {
  const rule = STANDING_RULES.find((r) => r.startsWith("Route by role name"));
  assert.ok(rule, "routing rule present");
  assert.match(rule, /stakes picks the model/);
  assert.match(rule, /provider\/model only to override/);
  assert.match(rule, /first-try PASS, then fix-after-merge, then fit; \$ only breaks ties/);
  assert.doesNotMatch(rule, / - (Sonnet|Opus|Gemini|DSP|DSF|Flash|Haiku|Claude)\b/);
  assert.ok(rule.length <= 400, `${rule.length} chars`);
});

it("vs lesson add defaults category to VS_LANE and supports --scope team", async () => {
  const { spawnSync } = await import("node:child_process");
  const vsHome = mkdtempSync(join(tmpdir(), "vs-lesson-cli-"));
  const cliPath = join(ROOT, "cli", "vs.mjs");
  try {
    const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^VS_/.test(k)));
    const r1 = spawnSync(process.execPath, [cliPath, "lesson", "add", "Lane default", "Keep it in lane", "--json"], {
      encoding: "utf8",
      env: { ...baseEnv, VIBESQUAD_HOME: vsHome, VS_LANE: "ui-bois" },
    });
    assert.equal(r1.status, 0, r1.stderr);
    const l1 = JSON.parse(r1.stdout);
    assert.equal(l1.category, "ui-bois");
    assert.equal(l1.scope, undefined);

    const r2 = spawnSync(process.execPath, [cliPath, "lesson", "add", "Team rule", "Applies to squad", "--scope", "team", "--json"], {
      encoding: "utf8",
      env: { ...baseEnv, VIBESQUAD_HOME: vsHome, VS_LANE: "ui-bois", VS_TEAM: "vibesquad" },
    });
    assert.equal(r2.status, 0, r2.stderr);
    const l2 = JSON.parse(r2.stdout);
    assert.equal(l2.scope, "team");
    assert.equal(l2.team, "vibesquad");

    const rBad = spawnSync(process.execPath, [cliPath, "lesson", "add", "Bad", "Scope", "--scope", "global"], {
      encoding: "utf8",
      env: { ...baseEnv, VIBESQUAD_HOME: vsHome },
    });
    assert.notEqual(rBad.status, 0);
    assert.match(rBad.stderr, /--scope/);

    const r3 = spawnSync(process.execPath, [cliPath, "lesson", "add", "Fallback", "No lane env", "--json"], {
      encoding: "utf8",
      env: { ...baseEnv, VIBESQUAD_HOME: vsHome },
    });
    assert.equal(r3.status, 0, r3.stderr);
    assert.equal(JSON.parse(r3.stdout).category, "general");

    // M2: --scope team without --team or VS_TEAM must be refused.
    const rNoTeam = spawnSync(process.execPath, [cliPath, "lesson", "add", "Orphan", "No team", "--scope", "team"], {
      encoding: "utf8",
      env: { ...baseEnv, VIBESQUAD_HOME: vsHome },
    });
    assert.notEqual(rNoTeam.status, 0);
    assert.match(rNoTeam.stderr, /--team|VS_TEAM/);

    // M2: --team flag without a value must also be refused.
    const rBoolTeam = spawnSync(process.execPath, [cliPath, "lesson", "add", "Orphan", "Bool team", "--scope", "team", "--team"], {
      encoding: "utf8",
      env: { ...baseEnv, VIBESQUAD_HOME: vsHome },
    });
    assert.notEqual(rBoolTeam.status, 0);
    assert.match(rBoolTeam.stderr, /--team|VS_TEAM/);
  } finally {
    rmSync(vsHome, { recursive: true, force: true });
  }
});

it("M2: normalize/append reject scope=team without team, and stored team lessons without team are hidden from everyone", () => {
  const store = tempStore();
  assert.throws(() => appendLesson(lesson({ scope: "team" }), { storePath: store }), /team is required/);
  assert.throws(() => appendLesson(lesson({ scope: "team", team: "   " }), { storePath: store }), /team is required/);

  // Simulate a legacy stored team lesson with no team field.
  appendFileSync(
    store,
    JSON.stringify({ id: "orphan-team", category: "general", scope: "team", title: "Orphan team rule", cause: "legacy", rule: "must hide", createdAt: new Date(BASE_TS).toISOString() }) + "\n",
    "utf8",
  );
  appendLesson(lesson({ id: "scoped-a", scope: "team", team: "squad-a", title: "Squad A rule" }), { storePath: store });

  assert.deepEqual(readLessons({ storePath: store }).map((l) => l.id), ["scoped-a"]);
  assert.deepEqual(readLessons({ scope: "team", storePath: store }), []);
  assert.deepEqual(readLessons({ scope: "team", team: "squad-a", storePath: store }).map((l) => l.id), ["scoped-a"]);
  assert.deepEqual(readLessons({ scope: "team", team: "squad-b", storePath: store }), []);
  assert.doesNotMatch(renderLessonsDigest({ storePath: store }), /Orphan team rule/);
});
