import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";
import { buildBrainstormInitialPrompt, readBrainstormSummary, writeBrainstormSummary } from "../server/brainstorm.mjs";
import { laneWorkingDir, projectWorkingDir, resolveProjectPath } from "../server/brief-path.mjs";

const prevTeams = process.env.VIBESQUAD_TEAMS_FILE;
afterEach(() => {
  if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
  else process.env.VIBESQUAD_TEAMS_FILE = prevTeams;
});

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });

function setup() {
  const base = mkdtempSync(join(tmpdir(), "vs-brief-path-")); tmpDirs.push(base);
  const runtime = join(base, "runtime"); // stands in for %LOCALAPPDATA%\VibeSquad\runtime
  const project = join(base, "MyProj");
  mkdirSync(runtime, { recursive: true });
  mkdirSync(join(project, "docs", "brainstorm"), { recursive: true });
  const teamsFile = join(base, "teams.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: "myproj", name: "MyProj", paths: ["MyProj"], lanes: [{ id: "myproj", name: "MyProj", aliases: ["mp"] }] }] }));
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  return { runtime, project };
}

test("Buddy start prompt carries the project brief, not the blank template, when rootDir is the runtime folder", () => {
  const { runtime, project } = setup();
  writeFileSync(join(project, "docs", "brainstorm", "myproj.md"), "# Brief\n## Decided\n- ship the real thing\n");
  const summary = readBrainstormSummary("myproj", runtime);
  const prompt = buildBrainstormInitialPrompt({ laneId: "myproj", laneUpper: "MYPROJ", summaryContent: summary.content, latestPlan: "docs/PLAN_X.md" });
  assert.ok(prompt.includes("ship the real thing"));
  assert.ok(!prompt.includes("VibeSquad fills this in"));
});

test("writes land in the project dir, and a missing brief is one line, not the skeleton", () => {
  const { runtime, project } = setup();
  assert.equal(readBrainstormSummary("myproj", runtime).content, "(no brief yet)");
  writeBrainstormSummary("myproj", "# new\n", runtime);
  assert.equal(readFileSync(join(project, "docs", "brainstorm", "myproj.md"), "utf8"), "# new\n");
  assert.ok(!existsSync(join(runtime, "docs", "brainstorm", "myproj.md")));
});

test("a lane alias resolves to the project dir and the canonical brief", () => {
  const { runtime, project } = setup();
  writeFileSync(join(project, "docs", "brainstorm", "myproj.md"), "alias brief text");
  assert.equal(readBrainstormSummary("mp", runtime).content, "alias brief text");
  writeBrainstormSummary("MP", "written via alias", runtime);
  assert.equal(readFileSync(join(project, "docs", "brainstorm", "myproj.md"), "utf8"), "written via alias");
  assert.ok(!existsSync(join(runtime, "docs", "brainstorm")));
});

test("a stale runtime brief is ignored once the project dir resolves", () => {
  const { runtime } = setup();
  mkdirSync(join(runtime, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(runtime, "docs", "brainstorm", "myproj.md"), "STALE runtime copy");
  assert.equal(readBrainstormSummary("myproj", runtime).content, "(no brief yet)");
});

test("with no project dir the rootDir brief is used (dev)", () => {
  const { runtime } = setup();
  mkdirSync(join(runtime, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(runtime, "docs", "brainstorm", "unknown-lane.md"), "dev brief");
  assert.equal(readBrainstormSummary("unknown-lane", runtime).content, "dev brief");
});

test("idea-1392: resolveProjectPath allows a ..x child project and rejects .., ../x, root itself, and outside absolute or other-drive paths", () => {
  const outer = mkdtempSync(join(tmpdir(), "vs-brief-1392-")); tmpDirs.push(outer);
  const outsideAbs = mkdtempSync(join(tmpdir(), "vs-brief-1392-out-")); tmpDirs.push(outsideAbs);
  const base = join(outer, "projects");
  const runtime = join(base, "runtime");
  const dotdotProj = join(base, "..x");
  const dotdotSub = join(dotdotProj, "nested");
  const outsideSibling = join(outer, "outside");
  const outsideDotdot = join(outer, "..x");
  mkdirSync(runtime, { recursive: true });
  mkdirSync(join(dotdotProj, "docs", "brainstorm"), { recursive: true });
  mkdirSync(dotdotSub, { recursive: true });
  mkdirSync(outsideSibling, { recursive: true });
  mkdirSync(outsideDotdot, { recursive: true });

  assert.equal(resolveProjectPath("..x", runtime), dotdotProj);
  assert.equal(resolveProjectPath(dotdotProj, runtime), dotdotProj);
  assert.equal(resolveProjectPath(join("..x", "nested"), runtime), dotdotSub);

  const teamsFile = join(outer, "teams.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: "dotteam", name: "Dot", paths: ["..x"], lanes: [{ id: "dotlane", name: "Dot" }] }] }));
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  writeFileSync(join(dotdotProj, "docs", "brainstorm", "dotlane.md"), "dotdot brief");
  assert.equal(readBrainstormSummary("dotlane", runtime).content, "dotdot brief");

  assert.equal(resolveProjectPath(".", runtime), null, 'root itself (rel === "") stays excluded');
  assert.equal(resolveProjectPath(base, runtime), null, "root itself by absolute path stays excluded");
  assert.equal(resolveProjectPath("..", runtime), null, '".." is outside');
  assert.equal(resolveProjectPath(outer, runtime), null, "parent of base is outside");
  assert.equal(resolveProjectPath("../outside", runtime), null, '"../x" is outside');
  assert.equal(resolveProjectPath("../..x", runtime), null, '"../..x" is outside');
  assert.equal(resolveProjectPath(outsideAbs, runtime), null, "outside absolute path");
  const otherDrive = process.platform === "win32"
    ? `${base[0].toUpperCase() === "C" ? "D" : "C"}:\\vs-outside-proj`
    : "/vs-outside-project-root";
  assert.equal(resolveProjectPath(otherDrive, runtime), null, "outside other-drive / rooted path");
});

test("projectWorkingDir never leaves the named project, even when another project owns the lane id", () => {
  const { runtime, project } = setup();
  const own = join(project, "..", "Own"); mkdirSync(own);
  const teams = [
    { id: "myproj", name: "MyProj", paths: ["MyProj"], lanes: [{ id: "shared", name: "Shared" }, { id: "nofolder", name: "x" }] },
    { id: "own", name: "Own", paths: ["Own"], lanes: [] },
    { id: "nofolder", name: "No folder", paths: [], lanes: [] },
  ];
  assert.equal(laneWorkingDir("nofolder", "nofolder", runtime, teams), project, "the wide lookup crosses projects");
  assert.equal(projectWorkingDir("nofolder", "nofolder", runtime, teams), null);
  assert.equal(projectWorkingDir("own", "shared", runtime, teams), own);
  assert.equal(projectWorkingDir("MyProj", "shared", runtime, teams), project);
  assert.equal(projectWorkingDir("gone", "shared", runtime, teams), null);
});
