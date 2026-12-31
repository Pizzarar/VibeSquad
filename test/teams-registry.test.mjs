import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { laneWorkingDir } from "../server/brainstorm.mjs";
import { resolveTeamsFilePath, resolveTeamsWritePath, validateTeamsBody } from "../server/teams-file.mjs";
import { createVibesquadMiddleware, performBrainstormRestart, resetBrainstormRestartState, seedDefaultPack } from "../server/vibesquad-api.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

const ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_IGNORE_HOME_TEAMS"];

// Never touches the real ~/.vibesquad: VIBESQUAD_HOME points at a temp dir for every test.
function withEnv(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-teams-registry-test-"));
    const repo = join(dir, "projects", "VibeSquad");
    const vsHome = join(dir, ".vibesquad");
    mkdirSync(repo, { recursive: true });
    mkdirSync(vsHome, { recursive: true });
    const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.VIBESQUAD_HOME = vsHome;
    try {
      await fn({ dir, repo, vsHome });
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const writeJson = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

async function withServer(rootDir, fn) {
  const srv = createServer(createVibesquadMiddleware(rootDir));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${srv.address().port}`);
  } finally {
    await new Promise((r) => srv.close(r));
  }
}

test(
  "resolver order: TEAMS_FILE > VIBESQUAD_HOME > repo teams.json > example; writes never hit the example",
  withEnv(async ({ dir, repo, vsHome }) => {
    writeJson(join(repo, "teams.example.json"), { teams: [] });
    assert.equal(resolveTeamsFilePath(repo), join(repo, "teams.example.json"));
    assert.equal(resolveTeamsWritePath(repo), join(vsHome, "teams.json"), "example-only saves go to the home file");

    writeJson(join(repo, "teams.json"), { teams: [] });
    assert.equal(resolveTeamsFilePath(repo), join(repo, "teams.json"));
    assert.equal(resolveTeamsWritePath(repo), join(repo, "teams.json"));

    writeJson(join(vsHome, "teams.json"), { teams: [] });
    assert.equal(resolveTeamsFilePath(repo), join(vsHome, "teams.json"));

    process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
    assert.equal(resolveTeamsFilePath(repo), join(repo, "teams.json"));
    delete process.env.VIBESQUAD_IGNORE_HOME_TEAMS;

    const explicit = join(dir, "explicit.json");
    process.env.VIBESQUAD_TEAMS_FILE = explicit;
    assert.equal(resolveTeamsFilePath(repo), join(vsHome, "teams.json"), "a missing TEAMS_FILE falls through on read");
    writeJson(explicit, { teams: [] });
    assert.equal(resolveTeamsFilePath(repo), explicit);
    assert.equal(resolveTeamsWritePath(repo), explicit);
  }),
);

test(
  "GET /api/teams identifies the bundled fallback and a real registry with the same teams",
  withEnv(async ({ repo, vsHome }) => {
    const bundled = JSON.parse(readFileSync(new URL("../teams.example.json", import.meta.url), "utf8"));
    writeJson(join(repo, "teams.example.json"), bundled);
    await withServer(repo, async (base) => {
      const get = async () => {
        const response = await fetch(`${base}/api/teams`);
        assert.equal(response.status, 200);
        return response.json();
      };
      const fallback = await get();
      assert.deepEqual(fallback.teams.map((team) => team.id), ["efi", "site", "vibesquad"]);
      assert.equal(fallback.example, true);

      for (const real of [join(repo, "teams.json"), join(vsHome, "teams.json")]) {
        writeJson(real, { ...bundled, example: true });
        const configured = await get();
        assert.deepEqual(configured.teams, fallback.teams);
        assert.equal(configured.example, false);
      }
    });
  }),
);

test(
  "GET /api/teams returns the home file and PUT writes it back, keeping other top-level keys",
  withEnv(async ({ repo, vsHome }) => {
    writeJson(join(repo, "teams.json"), { teams: [{ id: "repo-only", name: "Repo", lanes: [], paths: [] }] });
    const homeFile = join(vsHome, "teams.json");
    writeJson(homeFile, {
      leadFlagTokens: 123_000,
      customKey: { keep: true },
      teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "pinned", name: "Pinned" }], paths: ["VibeSquad"] }],
    });
    await withServer(repo, async (base) => {
      const got = await (await fetch(`${base}/api/teams`)).json();
      assert.deepEqual(got.teams.map((t) => t.id), ["vibesquad"]);
      assert.equal(got.teams[0].lanes[0].id, "pinned");

      const teams = [{ ...got.teams[0], lanes: [...got.teams[0].lanes, { id: "fresh", name: "Fresh", state: "pinned" }] }];
      const put = await fetch(`${base}/api/teams`, { method: "PUT", headers: ownerHeaders({ "content-type": "application/json" }), body: JSON.stringify({ teams }) });
      assert.equal(put.status, 200);

      const saved = readJson(homeFile);
      assert.deepEqual(saved.teams[0].lanes.map((l) => l.id), ["pinned", "fresh"]);
      assert.deepEqual(saved.customKey, { keep: true });
      assert.equal(saved.leadFlagTokens, 123_000);
      assert.equal(readJson(join(repo, "teams.json")).teams[0].id, "repo-only", "repo teams.json untouched");

      const again = await (await fetch(`${base}/__vibesquad/teams`)).json();
      assert.deepEqual(again.teams[0].lanes.map((l) => l.id), ["pinned", "fresh"]);
    });
  }),
);

test("team validation rejects shared log keys and preserves distinct IDs", () => {
  const teams = (...ids) => ids.map((id) => ({ id }));
  for (const [first, second, key] of [
    ["alpha", "alpha-", "alpha"],
    ["-beta", "beta-", "beta"],
    ["Alpha", "alpha-", "alpha"],
    ["-", "vibesquad", "vibesquad"],
  ]) {
    assert.throws(() => validateTeamsBody(teams(first, second)), {
      code: "AMBIGUOUS_ID",
      message: `team IDs ${first} and ${second} share the sanitized log key ${key}`,
    });
  }
  assert.doesNotThrow(() => validateTeamsBody(teams("alpha-", "a--b", "a-b", "Other_Team")));
});

test(
  "PUT /api/teams rejects a colliding addition or ID update and saves a distinct ID",
  withEnv(async ({ repo, vsHome }) => {
    const file = join(vsHome, "teams.json");
    const alpha = { id: "alpha" };
    const beta = { id: "beta" };
    writeJson(file, { teams: [alpha, beta] });
    const before = readFileSync(file, "utf8");
    await withServer(repo, async (base) => {
      const put = (teams) => fetch(`${base}/api/teams`, {
        method: "PUT", headers: ownerHeaders({ "content-type": "application/json" }), body: JSON.stringify({ teams }),
      });
      const colliding = { id: "alpha-" };
      for (const teams of [[alpha, beta, colliding], [alpha, colliding]]) {
        const rejected = await put(teams);
        assert.equal(rejected.status, 400);
        assert.match(await rejected.text(), /alpha and alpha- share the sanitized log key alpha/);
        assert.equal(readFileSync(file, "utf8"), before);
      }

      const distinct = { id: "gamma-" };
      const saved = await put([alpha, beta, distinct]);
      assert.equal(saved.status, 200, await saved.text());
      assert.deepEqual(readJson(file).teams.map(({ id }) => id), ["alpha", "beta", "gamma-"]);
    });
  }),
);

test(
  "PUT seeds each new pitch, keeps it out of the registry and response, and preserves existing briefs",
  withEnv(async ({ repo, vsHome }) => {
    const file = join(vsHome, "teams.json");
    const brief = (id) => join(repo, id, "docs", "brainstorm", `${id}.md`);
    const team = (id) => ({ id, name: id, paths: [join(repo, id)], lanes: [{ id, hub: true }] });
    const existing = team("existing");
    const pitched = team("pitched");
    const cloned = team("cloned");
    const empty = team("empty");
    for (const squad of [existing, pitched, cloned, empty]) mkdirSync(squad.paths[0]);
    mkdirSync(dirname(brief("cloned")), { recursive: true });
    writeFileSync(brief("cloned"), "Checked-in brief\n");
    writeJson(file, { teams: [existing] });
    await withServer(repo, async (base) => {
      const put = (teams) => fetch(`${base}/api/teams`, {
        method: "PUT",
        headers: ownerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ teams }),
      });
      for (const invalid of ["x".repeat(8_001), null, 42]) {
        const response = await put([existing, { ...pitched, seedPitch: invalid }]);
        assert.equal(response.status, 400);
        assert.deepEqual(readJson(file).teams, [existing]);
        assert.equal(existsSync(brief("pitched")), false);
      }
      const response = await put([
        { ...existing, seedPitch: ["ignored even though invalid"] },
        { ...pitched, seedPitch: "  First\u0000 paragraph.\r\n\r\nSecond\tparagraph.\u0085  " },
        { ...cloned, seedPitch: "Keep the checked-in brief." },
        { ...empty, seedPitch: "" },
      ]);
      assert.equal(response.status, 200);
      const cleanTeams = [existing, pitched, cloned, empty];
      assert.deepEqual((await response.json()).teams, cleanTeams);
      assert.deepEqual(readJson(file).teams, cleanTeams);
      assert.match(readFileSync(brief("pitched"), "utf8"), /## Pitch\nFirst paragraph\.\n\nSecond\tparagraph\.\n$/);
      assert.equal(existsSync(brief("existing")), false);
      assert.equal(readFileSync(brief("cloned"), "utf8"), "Checked-in brief\n");
      assert.equal(readFileSync(brief("empty"), "utf8"), [
        "# Brainstorm Summary · EMPTY (`empty`)",
        "",
        "> Rolling team brief (< ~5k tokens). Updated on every decision.",
        "",
        "## Who's here",
        "- (VibeSquad fills this in)",
        "",
        "## Done when",
        "- (what makes this team finished)",
        "",
        "## Decided",
        "- (none recorded yet)",
        "",
        "## Open",
        "- (none recorded yet)",
        "",
        "## In flight",
        "- (none recorded yet)",
        "",
        "## Teams",
        "- (none yet: one line per Team, state + current block)",
        "",
        "## Unsplit threads",
        "- (none yet)",
        "",
      ].join("\n"));
    });
  }),
);

test(
  "PUT with only the example present creates the home file",
  withEnv(async ({ repo, vsHome }) => {
    writeJson(join(repo, "teams.example.json"), { teams: [], exampleKey: 1 });
    await withServer(repo, async (base) => {
      const teams = [{ id: "t", name: "T", lanes: [], paths: [] }];
      const put = await fetch(`${base}/__vibesquad/teams`, { method: "POST", headers: ownerHeaders({ "content-type": "application/json" }), body: JSON.stringify({ teams }) });
      assert.equal(put.status, 200);
    });
    const saved = readJson(join(vsHome, "teams.json"));
    assert.equal(saved.teams[0].id, "t");
    assert.equal(saved.exampleKey, 1);
    assert.deepEqual(readJson(join(repo, "teams.example.json")).teams, [], "example untouched");
  }),
);

test(
  "quick start with no old agent runs in the lane's repo, not the VibeSquad root",
  withEnv(async ({ dir, repo, vsHome }) => {
    const game = join(dir, "projects", "MyGame");
    mkdirSync(game, { recursive: true });
    mkdirSync(join(repo, "docs", "brainstorm"), { recursive: true });
    writeJson(join(vsHome, "teams.json"), {
      teams: [
        { id: "efi", name: "EFI", paths: ["MyGame", "mygame-"], lanes: [{ id: "efi-pin", name: "EFI Pin", paths: ["MyGame"] }, { id: "bare", name: "Bare" }] },
        { id: "nowhere", name: "Nowhere", paths: ["does-not-exist"], lanes: [{ id: "lost", name: "Lost" }] },
      ],
    });

    assert.equal(laneWorkingDir("efi", "efi-pin", repo), game);
    assert.equal(laneWorkingDir("efi", "bare", repo), game, "falls back to the team paths");
    assert.equal(laneWorkingDir("nowhere", "lost", repo), null);

    const profilesPath = join(vsHome, "profiles.json");
    seedDefaultPack(profilesPath);
    resetBrainstormRestartState();
    const created = [];
    const daemon = {
      async fetchAgents() {
        return [];
      },
      async createAgent(req) {
        created.push(req);
        return { id: "new-1", labels: {} };
      },
      async archiveAgent() {},
      async updateAgent() {},
      async cancelAgent() {},
    };
    const r = await performBrainstormRestart(
      { reason: "start-brainstorm", mode: "quick-start", teamId: "efi", laneId: "efi-pin", profile: "Brainstorm", agentClient: daemon, profilesPath },
      repo,
    );
    assert.equal(r.ok, true);
    assert.equal(created.length, 1);
    assert.equal(created[0].config.cwd, game);
    assert.equal(created[0].labels.lane, "efi-pin");
  }),
);

test(
  "vibeMode round-trips through PUT /api/teams and is absent by default",
  withEnv(async ({ repo, vsHome }) => {
    const homeFile = join(vsHome, "teams.json");
    writeJson(homeFile, { teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [], paths: [] }] });
    await withServer(repo, async (base) => {
      const got = await (await fetch(`${base}/api/teams`)).json();
      assert.equal(got.teams[0].vibeMode, undefined);
      const teams = [{ ...got.teams[0], vibeMode: true }];
      const put = await fetch(`${base}/api/teams`, { method: "PUT", headers: ownerHeaders({ "content-type": "application/json" }), body: JSON.stringify({ teams }) });
      assert.equal(put.status, 200);
      assert.equal(readJson(homeFile).teams[0].vibeMode, true);
      assert.equal((await (await fetch(`${base}/api/teams`)).json()).teams[0].vibeMode, true);
    });
  }),
);

test(
  "studioEnabled round-trips true and false through PUT /api/teams and rejects a non-boolean with 400",
  withEnv(async ({ repo, vsHome }) => {
    const homeFile = join(vsHome, "teams.json");
    writeJson(homeFile, { teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [], paths: [] }] });
    await withServer(repo, async (base) => {
      const get = async () => (await fetch(`${base}/api/teams`)).json();
      const put = (team, revision) => fetch(`${base}/api/teams`, {
        method: "PUT", headers: ownerHeaders({ "content-type": "application/json" }), body: JSON.stringify({ teams: [team], revision }),
      });
      let got = await get();
      assert.equal(got.teams[0].studioEnabled, undefined);
      for (const value of [true, false]) {
        const res = await put({ ...got.teams[0], studioEnabled: value }, got.revision);
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(readJson(homeFile).teams[0].studioEnabled, value);
        got = await get();
        assert.equal(got.teams[0].studioEnabled, value);
      }
      const before = readFileSync(homeFile, "utf8");
      const bad = await put({ ...got.teams[0], studioEnabled: "yes" }, got.revision);
      assert.equal(bad.status, 400);
      assert.match(await bad.text(), /bad studioEnabled/);
      assert.equal(readFileSync(homeFile, "utf8"), before);
      assert.equal((await get()).teams[0].studioEnabled, false);
    });
  }),
);

test(
  "gameProject round-trips true and false through PUT /api/teams and rejects a non-boolean with 400",
  withEnv(async ({ repo, vsHome }) => {
    const homeFile = join(vsHome, "teams.json");
    writeJson(homeFile, { teams: [{ id: "efi", name: "Game", lanes: [], paths: [] }] });
    await withServer(repo, async (base) => {
      const get = async () => (await fetch(`${base}/api/teams`)).json();
      const put = (team, revision) => fetch(`${base}/api/teams`, {
        method: "PUT", headers: ownerHeaders({ "content-type": "application/json" }), body: JSON.stringify({ teams: [team], revision }),
      });
      let got = await get();
      assert.equal(got.teams[0].gameProject, undefined);
      for (const value of [true, false]) {
        const res = await put({ ...got.teams[0], gameProject: value }, got.revision);
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(readJson(homeFile).teams[0].gameProject, value);
        got = await get();
        assert.equal(got.teams[0].gameProject, value);
      }
      const before = readFileSync(homeFile, "utf8");
      const bad = await put({ ...got.teams[0], gameProject: "yes" }, got.revision);
      assert.equal(bad.status, 400);
      assert.match(await bad.text(), /bad gameProject/);
      assert.equal(readFileSync(homeFile, "utf8"), before);
      assert.equal((await get()).teams[0].gameProject, false);
    });
  }),
);

test(
  "N1 amendment: unrelated settings save preserves leadTurnHandoff zero at both scopes",
  withEnv(async ({ repo, vsHome }) => {
    const homeFile = join(vsHome, "teams.json");
    const team = { id: "vibesquad", name: "VibeSquad", lanes: [], paths: [] };
    writeJson(homeFile, { leadTurnHandoff: 0, teams: [{ ...team, leadTurnHandoff: 0 }] });
    await withServer(repo, async (base) => {
      const { revision } = await (await fetch(`${base}/api/teams`)).json();
      const saved = await fetch(`${base}/api/teams`, {
        method: "PUT",
        headers: ownerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ teams: [{ ...team, name: "Renamed" }], revision }),
      });
      assert.equal(saved.status, 200, await saved.clone().text());
      const next = readJson(homeFile);
      assert.equal(next.teams[0].leadTurnHandoff, 0);
      assert.equal(next.leadTurnHandoff, 0);
    });
  }),
);

test(
  "r5 M5: leftover saved leadTurnHandoff setting is ignored without error",
  withEnv(async ({ repo, vsHome }) => {
    const homeFile = join(vsHome, "teams.json");
    writeJson(homeFile, {
      leadTurnHandoff: 80,
      teams: [{ id: "vibesquad", name: "VibeSquad", leadTurnHandoff: 60, lanes: [], paths: [] }],
    });
    await withServer(repo, async (base) => {
      const get = async () => (await fetch(`${base}/api/teams`)).json();
      const got = await get();
      const put1 = await fetch(`${base}/api/teams`, {
        method: "PUT",
        headers: ownerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ leadTurnHandoff: "ignored", teams: [{ ...got.teams[0], vibeMode: true }], revision: got.revision }),
      });
      assert.equal(put1.status, 200, await put1.clone().text());
      assert.equal("leadTurnHandoff" in readJson(homeFile), false, "top-level leftover leadTurnHandoff dropped on save");
    });
  }),
);
