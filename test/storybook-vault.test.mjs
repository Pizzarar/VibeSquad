// Storybook Obsidian vault round-trip unit & integration tests (Block B1).
// Uses invented fictional fixtures only — never real game data or repos.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const BASE_TMP = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), ".cache", "vs-test-tmp", "sb-vault");
fs.mkdirSync(BASE_TMP, { recursive: true });
const tmp = fs.mkdtempSync(path.join(BASE_TMP, "sb-vault-"));
const origHome = process.env.VIBESQUAD_HOME;
const origWorktreesDir = process.env.VIBESQUAD_WORKTREES_DIR;
process.env.VIBESQUAD_HOME = path.join(tmp, "vs-home");
process.env.VIBESQUAD_WORKTREES_DIR = path.join(tmp, "worktrees");
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
delete process.env.VIBESQUAD_TEAMS_FILE;

after(() => {
  if (origHome === undefined) delete process.env.VIBESQUAD_HOME;
  else process.env.VIBESQUAD_HOME = origHome;
  if (origWorktreesDir === undefined) delete process.env.VIBESQUAD_WORKTREES_DIR;
  else process.env.VIBESQUAD_WORKTREES_DIR = origWorktreesDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const { parseVaultFiles, registerVaultFormat, getVaultFormat, listVaultFormats, sanitizeVaultRelPath } = await import("../server/storybook/vault-format.mjs");
await import("../server/storybook/vault-formats/export-v1.mjs");
const { buildWindowsReadCommand, isValidSshHost, normalizeVaultConfig, parseRemoteReadPayload, readLocalVault, readSshVault } = await import("../server/storybook/vault-dropoff.mjs");
const { applyVaultChanges, computeVaultDiff, getVaultStatus, resolveVaultConfig, seedVaultBaseline, undoVaultApply } = await import("../server/storybook/vault.mjs");
const { handleStorybookVaultRoute } = await import("../server/storybook/api.mjs");
const { locked } = await import("../server/storybook/marks.mjs");

// Invented fictional vault pages matching the 29-page export format contract
const FIXTURE_FILES = {
  "Start here.md": "# Harbor Watch: Storybook\n\nIntro notes.\n",
  "Quests - all in order.md": [
    "# All quests",
    "",
    "## Bram",
    "",
    "### 1. Salt Rope",
    "`bram_1`",
    "",
    "> Bring thirty coils of dry salt rope to the slipway.",
    "",
    "**Objective:** Deliver 30 x Salt Rope",
    "",
    "**My notes:**",
    "",
    "### 2. Lantern Count",
    "`bram_2`",
    "",
    "> Count the red lanterns along the breakwater before fog rolls in.",
    "",
    "**Objective:** Extract from [[Slipway]] 2 times",
    "",
    "**My notes:**",
    "",
  ].join("\n"),
  "Characters/Traders/Bram.md": [
    "# Bram",
    "",
    "Trader. In-game description: *Rope and lantern seller by the north quay.*",
    "",
    "## Who",
    "Keeps dry hemp and tallow lamps ready for night boats.",
    "",
    "## Questline",
    "",
    "### 1. Salt Rope",
    "`bram_1`",
    "",
    "> Bring thirty coils of dry salt rope to the slipway.",
    "",
    "**Objective:** Deliver 30 x Salt Rope",
    "",
    "**My notes:**",
    "",
    "### 2. Lantern Count",
    "`bram_2`",
    "",
    "> Count the red lanterns along the breakwater before fog rolls in.",
    "",
    "**Objective:** Extract from [[Slipway]] 2 times",
    "",
    "**My notes:**",
    "",
    "## Reaction lines",
    "",
    "- **Getting suspicious** (`bram.wary`): 'Saw you hauling lamp oil for the clerk.'",
    "- **Angry with you** (`bram.sore`): 'Try tying a knot with wet twine instead.'",
    "",
    "## Make-up jobs",
    "",
    "- **Dry the Pier** (12 x Rope Coil): 'Bring me {qty} dry coils and we are square.'",
    "",
  ].join("\n"),
  "Locations/Slipway.md": [
    "# Slipway",
    "",
    "`slipway` | Danger: Low",
    "",
    "**Long-raid event:** A timber barge drifted onto the slipway. The crew secured the hatch.",
    "",
    "**My notes:**",
    "",
  ].join("\n"),
  "Lines/System voice.md": [
    "# System voice",
    "",
    "## Data: locations",
    "",
    "- A timber barge drifted onto the slipway. The crew secured the hatch. `locations.json:slipway.text`",
    "",
    "## Screen: Pier",
    "",
    "- Boat is already away. `pier_view.gd:42`",
    "",
  ].join("\n"),
  "Characters/Squad/Nora.md": "# Nora\n\n## Who\nDeckhand.\n\n**My notes:**\n",
};

function writeVault(dir, files) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

// Minimal invented git repo with a stubbed tools/review_pack.py that applies owner_rewrite to data/*.json
function makeStubGameRepo(root) {
  const origin = path.join(root, "origin.git");
  const work = path.join(root, path.basename(root) + "-work");
  fs.mkdirSync(work, { recursive: true });
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@local", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@local" } });

  const questData = {
    questlines: {
      bram: {
        steps: [
          { id: "bram_1", title: "Salt Rope", story: "STORY-TODO: Bring thirty coils of dry salt rope to the slipway." },
          { id: "bram_2", title: "Lantern Count", story: "STORY-TODO: Count the red lanterns along the breakwater before fog rolls in." },
        ],
      },
    },
  };
  const relData = {
    traders: {
      bram: {
        lines: {
          wary: "STORY-TODO: 'Saw you hauling lamp oil for the clerk.'",
          sore: "STORY-TODO: 'Try tying a knot with wet twine instead.'",
        },
      },
    },
  };
  const locData = [
    { id: "slipway", display_name: "Slipway", long_haul: { text: "STORY-TODO: A timber barge drifted onto the slipway. The crew secured the hatch." } },
  ];

  const csvRows = [
    ["group", "source", "file", "line", "data_path", "id", "current_text", "where_seen", "length_budget", "tags", "confidence", "appendix", "owner_rewrite", "status", "speaker", "owner_note", "reviewed_hash"],
    ["Data: questlines", "data", "data/questlines.json", "5", JSON.stringify(["questlines", "bram", "steps", 0, "story"]), "bram_1.story", questData.questlines.bram.steps[0].story, "quests", "", "", "", "", "", "DRAFT", "Bram", "", ""],
    ["Data: questlines", "data", "data/questlines.json", "6", JSON.stringify(["questlines", "bram", "steps", 1, "story"]), "bram_2.story", questData.questlines.bram.steps[1].story, "quests", "", "", "", "", "", "DRAFT", "Bram", "", ""],
    ["Data: trader_relations", "data", "data/trader_relations.json", "5", JSON.stringify(["traders", "bram", "lines", "wary"]), "traders.bram.lines.wary", relData.traders.bram.lines.wary, "relations", "", "", "", "", "", "DRAFT", "Bram", "", ""],
    ["Data: trader_relations", "data", "data/trader_relations.json", "6", JSON.stringify(["traders", "bram", "lines", "sore"]), "traders.bram.lines.sore", relData.traders.bram.lines.sore, "relations", "", "", "", "", "", "DRAFT", "Bram", "", ""],
    ["Data: locations", "data", "data/locations.json", "3", JSON.stringify([0, "long_haul", "text"]), "slipway.text", locData[0].long_haul.text, "locations", "", "", "", "", "", "DRAFT", "", "", ""],
  ];
  const pyCell = (v) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const csvText = "\uFEFF" + csvRows.map((r) => r.map(pyCell).join(",")).join("\n") + "\n";

  const stubReviewPack = `#!/usr/bin/env python3
import csv, json, os, sys
SHEET = "docs/review/text_review.csv"

def get_at(doc, path):
    cur = doc
    for p in path: cur = cur[p]
    return cur

def set_at(doc, path, val):
    cur = doc
    for p in path[:-1]: cur = cur[p]
    cur[path[-1]] = val

def read_rows():
    with open(SHEET, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f)), csv.DictReader(open(SHEET, encoding="utf-8-sig", newline="")).fieldnames

def write_rows(fieldnames, rows):
    with open(SHEET, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, lineterminator="\\n")
        w.writeheader()
        w.writerows(rows)

args = sys.argv[1:]
if "--check" in args:
    sys.exit(0)
if "--apply" in args:
    dry = "--yes" not in args
    rows, fieldnames = read_rows()
    applied = 0
    for r in rows:
        rw = (r.get("owner_rewrite") or "").strip()
        if r.get("status") == "OWNER-OK" and rw and r.get("source") == "data":
            fp = r["file"]
            dp = json.loads(r["data_path"])
            if not dry:
                doc = json.load(open(fp, encoding="utf-8"))
                set_at(doc, dp, rw)
                json.dump(doc, open(fp, "w", encoding="utf-8"), indent=2)
                r["current_text"] = rw
                r["owner_rewrite"] = ""
            print(f"UPDATE {fp} {r['id']}")
            applied += 1
    if not dry and applied:
        write_rows(fieldnames, rows)
    print(f"applied={applied}")
    sys.exit(0)
if "--write" in args:
    rows, fieldnames = read_rows()
    for r in rows:
        if r.get("source") == "data":
            doc = json.load(open(r["file"], encoding="utf-8"))
            r["current_text"] = get_at(doc, json.loads(r["data_path"]))
    write_rows(fieldnames, rows)
    sys.exit(0)
sys.exit(0)
`;

  fs.mkdirSync(path.join(work, "data"), { recursive: true });
  fs.mkdirSync(path.join(work, "docs", "review"), { recursive: true });
  fs.mkdirSync(path.join(work, "tools"), { recursive: true });
  fs.writeFileSync(path.join(work, "data", "questlines.json"), JSON.stringify(questData, null, 2));
  fs.writeFileSync(path.join(work, "data", "trader_relations.json"), JSON.stringify(relData, null, 2));
  fs.writeFileSync(path.join(work, "data", "locations.json"), JSON.stringify(locData, null, 2));
  fs.writeFileSync(path.join(work, "docs", "review", "text_review.csv"), csvText);
  fs.writeFileSync(path.join(work, "tools", "review_pack.py"), stubReviewPack);

  git(work, "init", "-q", "-b", "main");
  git(work, "config", "commit.gpgsign", "false");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "init harbor fixture");
  execFileSync("git", ["clone", "-q", "--bare", work, origin]);
  git(work, "remote", "add", "origin", origin);
  git(work, "fetch", "-q", "origin");
  return { origin, work };
}

test("vault format registry allows registering additional formats", () => {
  registerVaultFormat({
    id: "custom-test-v1",
    label: "Custom test format",
    parseFile: (rel, raw) => ({ role: "canonical", title: rel, fileHash: String(raw.length), residualHash: "0", blocks: [], tracked: [] }),
  });
  assert.ok(getVaultFormat("custom-test-v1"));
  assert.ok(listVaultFormats().some((f) => f.id === "export-v1"));
  assert.ok(listVaultFormats().some((f) => f.id === "custom-test-v1"));
  const res = parseVaultFiles({ "page.md": "hello", "skip.txt": "nope", "../bad.md": "x", ".obsidian/a.md": "y" }, { formatId: "custom-test-v1" });
  assert.deepEqual(Object.keys(res.files), ["page.md"]);
});

test("export-v1 unchanged round trip produces zero changes even with CRLF and BOM", () => {
  const baseDir = path.join(tmp, "rt-base");
  const liveDir = path.join(tmp, "rt-live");
  writeVault(baseDir, FIXTURE_FILES);
  const crlfBom = Object.fromEntries(Object.entries(FIXTURE_FILES).map(([k, v]) => [k, "\uFEFF" + v.replace(/\n/g, "\r\n")]));
  crlfBom["ignore-me.png"] = "not markdown";
  crlfBom[".obsidian/workspace.json"] = "{}";
  writeVault(liveDir, crlfBom);

  const home = path.join(tmp, "rt-home");
  seedVaultBaseline("harbor", baseDir, { home });
  const parsedBase = parseVaultFiles(readLocalVault(baseDir).files, { formatId: "export-v1" });
  const parsedLive = parseVaultFiles(readLocalVault(liveDir).files, { formatId: "export-v1" });
  assert.equal(Object.keys(parsedLive.files).length, Object.keys(FIXTURE_FILES).length);

  const diff = computeVaultDiff({
    baselineFiles: Object.fromEntries(Object.entries(parsedBase.files).map(([k, v]) => [k, { ...v, blocks: Object.fromEntries(v.blocks.map((b) => [b.id, b])), tracked: Object.fromEntries(v.tracked.map((t) => [t.key, t])) }])),
    parsedFiles: parsedLive.files,
    rowsById: new Map(),
  });
  assert.equal(diff.ready.length, 0);
  assert.equal(diff.conflicts.length, 0);
  assert.equal(diff.seen.length, 0);
});

test("diff detects every change type without silently dropping anything", () => {
  const baseDir = path.join(tmp, "types-base");
  const liveDir = path.join(tmp, "types-live");
  const home = path.join(tmp, "types-home");
  const { work } = makeStubGameRepo(path.join(tmp, "types-repo"));
  writeVault(baseDir, FIXTURE_FILES);
  const modified = { ...FIXTURE_FILES };
  // Quest edit, reaction edit, objective edit, note edit, unkeyed line edit, prose edit
  modified["Characters/Traders/Bram.md"] = FIXTURE_FILES["Characters/Traders/Bram.md"]
    .replace("Bring thirty coils of dry salt rope to the slipway.", "Bring twenty coils of dry salt rope before high tide.")
    .replace("'Saw you hauling lamp oil for the clerk.'", "'Saw you hauling lamp oil down by the clerk's shed.'")
    .replace("**Objective:** Deliver 30 x Salt Rope", "**Objective:** Deliver 20 x Salt Rope")
    .replace("**My notes:**", "**My notes:** Maybe raise the reward later.")
    .replace("- **Dry the Pier** (12 x Rope Coil): 'Bring me {qty} dry coils and we are square.'", "- **Dry the Pier** (12 x Rope Coil): 'Bring me {qty} dry coils and I'll forget it.'")
    .replace("Keeps dry hemp and tallow lamps ready for night boats.", "Keeps dry hemp, oakum, and tallow lamps ready.");
  // Location long-haul edit
  modified["Locations/Slipway.md"] = FIXTURE_FILES["Locations/Slipway.md"]
    .replace("A timber barge drifted onto the slipway. The crew secured the hatch.", "A timber barge grounded on the slipway. The crew forced the hatch.");
  // Code line edit + unkeyed line
  modified["Lines/System voice.md"] = FIXTURE_FILES["Lines/System voice.md"]
    .replace("Boat is already away.", "Your boat is already at sea.")
    + "- Brand new line without an ID.\n";
  // New page
  modified["Characters/Squad/Newbie.md"] = "# Newbie\n\nFresh draft.\n";
  // Deleted page
  delete modified["Characters/Squad/Nora.md"];

  writeVault(liveDir, modified);
  seedVaultBaseline("harbor", baseDir, { home });

  return getVaultStatus("harbor", {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
  }).then((st) => {
    assert.equal(st.reachable, true);
    assert.deepEqual(st.ready.map((r) => r.id).sort(), ["bram.wary", "bram_1", "locations.json:slipway.text"]);
    assert.equal(st.conflicts.length, 0);
    const kinds = new Set(st.seen.map((s) => s.kind));
    assert.ok(kinds.has("objective_edit"), "missing objective_edit");
    assert.ok(kinds.has("note"), "missing note");
    assert.ok(kinds.has("unkeyed_line"), "missing unkeyed_line");
    assert.ok(kinds.has("code_line"), "missing code_line");
    assert.ok(kinds.has("new_page"), "missing new_page");
    assert.ok(kinds.has("deleted_page"), "missing deleted_page");
    // History snapshot saved on forge
    const histDir = path.join(home, "storybook", "harbor", "vault-history");
    const log = execFileSync("git", ["log", "--oneline"], { cwd: histDir, encoding: "utf8" }).trim().split("\n");
    assert.equal(log.length, 2, "expected baseline + changed-read history commits");
  });
});

test("duplicate ID edited differently on two pages triggers picker and refuses auto-apply", async () => {
  const baseDir = path.join(tmp, "dup-base");
  const liveDir = path.join(tmp, "dup-live");
  const home = path.join(tmp, "dup-home");
  const { work } = makeStubGameRepo(path.join(tmp, "dup-repo"));
  writeVault(baseDir, FIXTURE_FILES);
  const edited = { ...FIXTURE_FILES };
  edited["Characters/Traders/Bram.md"] = FIXTURE_FILES["Characters/Traders/Bram.md"]
    .replace("Bring thirty coils of dry salt rope to the slipway.", "Version from Bram page.");
  edited["Quests - all in order.md"] = FIXTURE_FILES["Quests - all in order.md"]
    .replace("Bring thirty coils of dry salt rope to the slipway.", "Version from overview page.");
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });

  const st = await getVaultStatus("harbor", {
    repoPath: work, home, allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
  });
  assert.equal(st.ready.length, 0);
  assert.equal(st.conflicts.length, 1);
  assert.equal(st.conflicts[0].kind, "duplicate");
  assert.equal(st.conflicts[0].options.length, 2);

  // Applying without picking fails cleanly
  await assert.rejects(() => applyVaultChanges("harbor", {}, {
    repoPath: work, home, allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
  }), /Nothing selected/);

  // Picking one option applies ONLY that text (with hashes of what the owner saw)
  const chosen = st.conflicts[0].options.find((o) => o.relPath === "Quests - all in order.md");
  const res = await applyVaultChanges("harbor", {
    picks: {
      bram_1: {
        source: chosen.source,
        hash: chosen.hash,
        baseHash: st.conflicts[0].baseHash,
        liveHash: st.conflicts[0].liveHash,
      },
    },
  }, {
    repoPath: work, home, allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
  });
  assert.equal(res.appliedCount, 1);
  assert.equal(res.inMainGame, false);
});

test("three-way conflict blocks automatic apply when game text also changed", async () => {
  const baseDir = path.join(tmp, "3w-base");
  const liveDir = path.join(tmp, "3w-live");
  const home = path.join(tmp, "3w-home");
  const { work, origin } = makeStubGameRepo(path.join(tmp, "3w-repo"));
  // Change game text for bram_1 on origin/main after baseline
  const qlPath = path.join(work, "data", "questlines.json");
  const ql = JSON.parse(fs.readFileSync(qlPath, "utf8"));
  ql.questlines.bram.steps[0].story = "STORY-TODO: New wording from the game repo.";
  fs.writeFileSync(qlPath, JSON.stringify(ql, null, 2));
  execFileSync("python3", ["tools/review_pack.py", "--write"], { cwd: work });
  execFileSync("git", ["add", "-A"], { cwd: work });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "game moved"], { cwd: work, env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@l" } });
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: work });
  execFileSync("git", ["fetch", "-q", "origin"], { cwd: work });

  writeVault(baseDir, FIXTURE_FILES);
  const edited = { ...FIXTURE_FILES };
  edited["Characters/Traders/Bram.md"] = FIXTURE_FILES["Characters/Traders/Bram.md"]
    .replace("Bring thirty coils of dry salt rope to the slipway.", "Owner wording from Obsidian.");
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });

  const st = await getVaultStatus("harbor", {
    repoPath: work, home, allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
  });
  assert.equal(st.ready.length, 0);
  assert.equal(st.conflicts.length, 1);
  assert.equal(st.conflicts[0].kind, "three_way");
  assert.equal(st.conflicts[0].liveText, "New wording from the game repo.");
  assert.equal(st.conflicts[0].text, "Owner wording from Obsidian.");
  // Unpicked 3-way conflict must not auto-apply
  await assert.rejects(() => applyVaultChanges("harbor", {}, {
    repoPath: work, home, allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
  }), /Nothing selected/);
  // keep-game without hashes is refused with 409 so a stale screen cannot settle a changed conflict
  await assert.rejects(() => applyVaultChanges("harbor", { picks: { bram_1: { action: "keep-game" } } }, {
    repoPath: work, home, allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
  }), (err) => err?.status === 409 && /Could not verify what you saw/i.test(err.message));
  // keep-mine applies owner wording intentionally (with hashes of what the owner saw)
  const c0 = st.conflicts[0];
  const res = await applyVaultChanges("harbor", {
    picks: {
      bram_1: {
        action: "keep-mine",
        baseHash: c0.baseHash,
        liveHash: c0.liveHash,
        textHash: c0.textHash,
      },
    },
  }, {
    repoPath: work, home, allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
  });
  assert.equal(res.appliedCount, 1);
  const revQuest = JSON.parse(execFileSync("git", ["show", `${res.branch}:data/questlines.json`], { cwd: work, encoding: "utf8" }));
  assert.equal(revQuest.questlines.bram.steps[0].story, "Owner wording from Obsidian.");
  assert.ok(origin);
});

test("duplicate ID edited identically on two pages collapses cleanly to one ready change", async () => {
  const baseDir = path.join(tmp, "dup-same-base");
  const liveDir = path.join(tmp, "dup-same-live");
  const home = path.join(tmp, "dup-same-home");
  const { work } = makeStubGameRepo(path.join(tmp, "dup-same-repo"));
  writeVault(baseDir, FIXTURE_FILES);
  const edited = { ...FIXTURE_FILES };
  const nextLine = "Bring twenty coils of dry hemp before sunrise.";
  edited["Characters/Traders/Bram.md"] = FIXTURE_FILES["Characters/Traders/Bram.md"]
    .replace("Bring thirty coils of dry salt rope to the slipway.", nextLine);
  edited["Quests - all in order.md"] = FIXTURE_FILES["Quests - all in order.md"]
    .replace("Bring thirty coils of dry salt rope to the slipway.", nextLine);
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });

  const st = await getVaultStatus("harbor", {
    repoPath: work, home, allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
  });
  assert.equal(st.conflicts.length, 0);
  assert.equal(st.ready.length, 1);
  assert.equal(st.ready[0].id, "bram_1");
  assert.equal(st.ready[0].text, nextLine);
});

test("unreachable SSH host falls back to cached last read with no hang", async () => {
  const baseDir = path.join(tmp, "unreach-base");
  const home = path.join(tmp, "unreach-home");
  writeVault(baseDir, FIXTURE_FILES);
  seedVaultBaseline("harbor", baseDir, { home });

  const st = await getVaultStatus("harbor", {
    repoPath: null,
    home,
    vaultConfig: { transport: "ssh", host: "vault-host", path: "C:\\Vaults\\Harbor Watch" },
    execFileFn: (_cmd, _args, _opts, cb) => cb(Object.assign(new Error("connect failed"), { killed: true }), "", "timeout"),
  });
  assert.equal(st.configured, true);
  assert.equal(st.reachable, false);
  assert.equal(st.cached, true);
  assert.match(st.error, /Timed out/);
  assert.equal(st.ready.length, 0);
});

test("hostile file names, quotes, Unicode, caps, and SSH command escaping are safe", () => {
  assert.equal(isValidSshHost("vault-host"), true);
  assert.equal(isValidSshHost("-oProxyCommand=bad"), false);
  assert.equal(isValidSshHost("host;id"), false);
  assert.equal(sanitizeVaultRelPath("../secret.md"), null);
  assert.equal(sanitizeVaultRelPath(".obsidian/notes.md"), null);
  assert.equal(sanitizeVaultRelPath("C:\\Windows\\a.md"), null);
  assert.equal(sanitizeVaultRelPath("Characters/Café 'quote' $(id) `x`.md"), "Characters/Café 'quote' $(id) `x`.md");

  const hostilePath = "C:\\Vaults\\Bob's \"Notes\" $(whoami) `test` — Café";
  const encoded = buildWindowsReadCommand(hostilePath);
  const decodedScript = Buffer.from(encoded, "base64").toString("utf16le");
  assert.ok(!decodedScript.includes("$(whoami)"), "raw hostile path must never appear in PowerShell script");
  assert.ok(decodedScript.includes(Buffer.from(hostilePath, "utf8").toString("base64")));

  const rel = "Characters/Café 'n' $(id).md";
  const content = "\uFEFFLine 1\r\nLine 2 — naïve\r\n";
  const payload = JSON.stringify({
    ok: true,
    files: [
      { relB64: Buffer.from(rel, "utf8").toString("base64"), contentB64: Buffer.from(content, "utf8").toString("base64"), size: Buffer.byteLength(content) },
      { relB64: Buffer.from("../evil.md", "utf8").toString("base64"), contentB64: Buffer.from("nope", "utf8").toString("base64"), size: 4 },
    ],
    skipped: [],
    truncated: false,
    totalBytes: Buffer.byteLength(content),
  });
  const parsed = parseRemoteReadPayload(`** SSH banner **\n${payload}`);
  assert.deepEqual(Object.keys(parsed.files), [rel]);
  assert.equal(parsed.files[rel], content);
  assert.ok(parsed.skipped.some((s) => s.reason === "unsafe-path"));

  // Local caps + symlink + hostile filename
  const capDir = path.join(tmp, "cap-vault");
  writeVault(capDir, {
    "a 'quote' $(id).md": "one",
    "b — café.md": "two",
    "c.md": "three",
    "huge.md": "x".repeat(200),
    "notes.txt": "ignored",
  });
  const capped = readLocalVault(capDir, { maxFiles: 2, maxFileBytes: 100 });
  assert.equal(capped.fileCount, 2);
  assert.equal(capped.truncated, true);
  assert.ok(capped.files["a 'quote' $(id).md"]);
});

test("unconfigured project returns configured=false cleanly", async () => {
  assert.equal(await resolveVaultConfig("demo", { teams: [{ id: "demo" }], settings: {} }), null);
  assert.equal(normalizeVaultConfig(null), null);
  const st = await getVaultStatus("demo", { teams: [{ id: "demo" }], settings: {} });
  assert.deepEqual(st, { configured: false, project: "demo" });
});

test("Apply then Undo round-trip on a temp repo updates only the edited line and cleanly reverts", async () => {
  const baseDir = path.join(tmp, "apply-base");
  const liveDir = path.join(tmp, "apply-live");
  const home = path.join(tmp, "apply-home");
  const { work } = makeStubGameRepo(path.join(tmp, "apply-repo"));
  writeVault(baseDir, FIXTURE_FILES);
  const edited = { ...FIXTURE_FILES };
  edited["Characters/Traders/Bram.md"] = FIXTURE_FILES["Characters/Traders/Bram.md"]
    .replace("Bring thirty coils of dry salt rope to the slipway.", "Bring twelve clean coils of salt rope tonight.");
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });

  const cfg = { transport: "local", path: liveDir, format: "export-v1" };
  const before = await getVaultStatus("harbor", { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: cfg });
  assert.equal(before.ready.length, 1);

  const expected = Object.fromEntries(before.ready.map((r) => [r.id, { beforeHash: r.beforeHash, afterHash: r.afterHash }]));
  const applied = await applyVaultChanges("harbor", { ids: before.ready.map((r) => r.id), expected }, { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: cfg });
  assert.equal(applied.ok, true);
  assert.equal(applied.appliedCount, 1);
  assert.equal(applied.canUndo, true);
  assert.equal(applied.inMainGame, false);
  assert.match(applied.message, /not in the main game/i);

  // Main checkout stays untouched
  const mainQuest = JSON.parse(fs.readFileSync(path.join(work, "data", "questlines.json"), "utf8"));
  assert.match(mainQuest.questlines.bram.steps[0].story, /thirty coils/);

  // Review branch holds the exact new line
  const revQuest = JSON.parse(execFileSync("git", ["show", `${applied.branch}:data/questlines.json`], { cwd: work, encoding: "utf8" }));
  assert.equal(revQuest.questlines.bram.steps[0].story, "Bring twelve clean coils of salt rope tonight.");
  assert.equal(revQuest.questlines.bram.steps[1].story, mainQuest.questlines.bram.steps[1].story);

  // Re-reading vault shows 0 pending changes (and Undo available!)
  const afterApply = await getVaultStatus("harbor", { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: cfg });
  assert.equal(afterApply.ready.length, 0);
  assert.equal(afterApply.lastApply.canUndo, true);

  // Undo restores the original line on the review branch in a clean commit
  const undone = await undoVaultApply("harbor", { repoPath: work, home, allowedGitRoots: [tmp] });
  assert.equal(undone.ok, true);
  assert.equal(undone.undoneCount, 1);
  const restored = JSON.parse(execFileSync("git", ["show", `${applied.branch}:data/questlines.json`], { cwd: work, encoding: "utf8" }));
  assert.equal(restored.questlines.bram.steps[0].story, mainQuest.questlines.bram.steps[0].story);
});

test("HTTP vault write routes enforce owner-only access", async () => {
  const { work } = makeStubGameRepo(path.join(tmp, "http-repo"));
  const home = path.join(tmp, "http-home");
  const req = (method, url, caller, body) =>
    new Promise((resolve) => {
      let status = 200;
      let raw = "";
      const fakeReq = Object.assign(new http.IncomingMessage(null), { method, url, headers: {}, body });
      const fakeRes = {
        setHeader() {},
        get statusCode() { return status; },
        set statusCode(v) { status = v; },
        end(d) { raw = String(d ?? ""); resolve({ status, body: JSON.parse(raw || "{}") }); },
      };
      const handled = handleStorybookVaultRoute(fakeReq, fakeRes, {
        caller,
        vaultHome: home,
        allowedGitRoots: [tmp],
        resolveProject: async (k) => (k === "harbor" ? { key: "harbor", repoPath: work, adapter: {} } : null),
        vaultConfig: null,
      });
      assert.equal(handled, true);
    });

  const agentApply = await req("POST", "/api/storybook/harbor/vault/apply", { kind: "agent", id: "a1" }, {});
  assert.equal(agentApply.status, 403);
  const agentUndo = await req("POST", "/api/storybook/harbor/vault/undo", { kind: "agent", id: "a1" }, {});
  assert.equal(agentUndo.status, 403);
  const agentSeed = await req("POST", "/api/storybook/harbor/vault/seed", { kind: "agent", id: "a1" }, { path: tmp });
  assert.equal(agentSeed.status, 403);
  const ownerGet = await req("GET", "/api/storybook/harbor/vault", { kind: "owner" });
  assert.equal(ownerGet.status, 200);
  assert.equal(ownerGet.body.configured, false);
});

test("M2: /vault/seed rejects request paths and uses only configured vault or baselinePath", async () => {
  const { work } = makeStubGameRepo(path.join(tmp, "m2-repo"));
  const baseDir = path.join(tmp, "m2-base");
  const liveDir = path.join(tmp, "m2-live");
  const home = path.join(tmp, "m2-home");
  writeVault(baseDir, FIXTURE_FILES);
  writeVault(liveDir, FIXTURE_FILES);

  const makeReq = (body, vaultConfig) =>
    new Promise((resolve) => {
      let status = 200;
      let raw = "";
      const fakeReq = Object.assign(new http.IncomingMessage(null), { method: "POST", url: "/api/storybook/harbor/vault/seed", headers: {}, body });
      const fakeRes = {
        setHeader() {},
        get statusCode() { return status; },
        set statusCode(v) { status = v; },
        end(d) { raw = String(d ?? ""); resolve({ status, body: JSON.parse(raw || "{}") }); },
      };
      const handled = handleStorybookVaultRoute(fakeReq, fakeRes, {
        caller: { kind: "owner" },
        vaultHome: home,
        allowedGitRoots: [tmp],
        resolveProject: async (k) => (k === "harbor" ? { key: "harbor", repoPath: work, adapter: {} } : null),
        vaultConfig,
      });
      assert.equal(handled, true);
    });

  // Request-supplied path must be refused even for owner
  const withPath = await makeReq({ path: baseDir }, { transport: "local", path: liveDir });
  assert.equal(withPath.status, 400);
  assert.match(withPath.body.error, /cannot be provided/i);

  // Remote SSH vault with no configured baselinePath refuses to seed
  const remoteNoBase = await makeReq({}, { transport: "ssh", host: "vault-host", path: "C:\\Vaults\\Harbor" });
  assert.equal(remoteNoBase.status, 400);
  assert.match(remoteNoBase.body.error, /baselinePath/i);

  // Configured baselinePath seeds cleanly with empty body
  const withBase = await makeReq({}, { transport: "ssh", host: "vault-host", path: "C:\\Vaults\\Harbor", baselinePath: baseDir });
  assert.equal(withBase.status, 200);
  assert.equal(withBase.body.ok, true);
  assert.equal(withBase.body.fileCount, Object.keys(FIXTURE_FILES).length);

  // Configured local vault seeds from cfg.path when baselinePath is absent
  const withLocal = await makeReq({}, { transport: "local", path: liveDir });
  assert.equal(withLocal.status, 200);
  assert.equal(withLocal.body.ok, true);
  assert.equal(withLocal.body.fileCount, Object.keys(FIXTURE_FILES).length);
});

test("L1: remote PowerShell walk skips ReparsePoint directories without -Recurse", () => {
  const encoded = buildWindowsReadCommand("C:\\Vaults\\Harbor Watch");
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  assert.ok(!/-Recurse\b/i.test(script), "PowerShell script must not use Get-ChildItem -Recurse");
  assert.ok(script.includes("FileAttributes]::ReparsePoint"), "must check ReparsePoint attribute");
  assert.ok(script.includes("reason = 'reparse-point'"), "must record skipped reparse points");
  assert.ok(script.includes("reason = 'unreadable'"), "must catch locked/unreadable files individually");
  assert.ok(script.includes("$item.PSIsContainer") && script.includes("$queue.Enqueue($full)"), "must only enqueue non-reparse directories");
});

test("L2: after another commit on review branch, status explains why Undo is unavailable and Undo still refuses", async () => {
  const baseDir = path.join(tmp, "l2-base");
  const liveDir = path.join(tmp, "l2-live");
  const home = path.join(tmp, "l2-home");
  const { work } = makeStubGameRepo(path.join(tmp, "l2-repo"));
  writeVault(baseDir, FIXTURE_FILES);
  const edited = { ...FIXTURE_FILES };
  edited["Characters/Traders/Bram.md"] = FIXTURE_FILES["Characters/Traders/Bram.md"]
    .replace("Bring thirty coils of dry salt rope to the slipway.", "Bring ten dry coils to the dock.");
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });

  const cfg = { transport: "local", path: liveDir, format: "export-v1" };
  const pre = await getVaultStatus("harbor", { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: cfg });
  const applied = await applyVaultChanges("harbor", {
    ids: pre.ready.map((r) => r.id),
    expected: Object.fromEntries(pre.ready.map((r) => [r.id, { beforeHash: r.beforeHash, afterHash: r.afterHash }])),
  }, { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: cfg });
  assert.equal(applied.canUndo, true);

  // Simulate someone else committing on the review branch worktree
  const wtList = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: work, encoding: "utf8" });
  const wtPath = wtList.split("\n\n").find((blk) => blk.includes(`refs/heads/${applied.branch}`))?.match(/^worktree (.+)$/m)?.[1];
  assert.ok(wtPath, "expected review worktree");
  fs.writeFileSync(path.join(wtPath, "OTHER.txt"), "external commit\n", "utf8");
  execFileSync("git", ["add", "OTHER.txt"], { cwd: wtPath });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "external"], {
    cwd: wtPath,
    env: { ...process.env, GIT_AUTHOR_NAME: "Other", GIT_AUTHOR_EMAIL: "o@l", GIT_COMMITTER_NAME: "Other", GIT_COMMITTER_EMAIL: "o@l" },
  });

  const st = await getVaultStatus("harbor", { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: cfg });
  assert.equal(st.lastApply.canUndo, false);
  assert.match(st.lastApply.undoUnavailableReason, /someone else committed/i);

  await assert.rejects(
    () => undoVaultApply("harbor", { repoPath: work, home, allowedGitRoots: [tmp] }),
    /Something else changed/,
  );
});

test("L3: renamed or copied page that was also edited shows the changed text", () => {
  const baseDir = path.join(tmp, "l3-base");
  const copiedDir = path.join(tmp, "l3-copy");
  const renamedDir = path.join(tmp, "l3-rename");
  const home = path.join(tmp, "l3-home");
  writeVault(baseDir, FIXTURE_FILES);
  const editedBram = FIXTURE_FILES["Characters/Traders/Bram.md"]
    .replace("Bring thirty coils of dry salt rope to the slipway.", "Bring nine coils of braided hemp at dusk.");

  // Copied & edited
  writeVault(copiedDir, { ...FIXTURE_FILES, "Characters/Traders/Bram copy.md": editedBram });
  seedVaultBaseline("harbor", baseDir, { home });
  const parsedBase = parseVaultFiles(readLocalVault(baseDir).files, { formatId: "export-v1" });
  const baseStateFiles = Object.fromEntries(
    Object.entries(parsedBase.files).map(([k, v]) => [k, { ...v, blocks: Object.fromEntries(v.blocks.map((b) => [b.id, b])), tracked: Object.fromEntries(v.tracked.map((t) => [t.key, t])) }]),
  );
  const copyDiff = computeVaultDiff({ baselineFiles: baseStateFiles, parsedFiles: parseVaultFiles(readLocalVault(copiedDir).files, { formatId: "export-v1" }).files });
  const copyEntry = copyDiff.seen.find((s) => s.kind === "new_page" && s.relPath === "Characters/Traders/Bram copy.md");
  assert.ok(copyEntry, "expected new_page entry for copied page");
  assert.equal(copyEntry.edits?.length, 1);
  assert.equal(copyEntry.edits[0].before, "Bring thirty coils of dry salt rope to the slipway.");
  assert.equal(copyEntry.edits[0].after, "Bring nine coils of braided hemp at dusk.");
  assert.match(copyEntry.detail, /1 edited line/);
  assert.match(copyEntry.detail, /Bram\.md/);

  // Renamed & edited
  const renamed = { ...FIXTURE_FILES, "Characters/Traders/Bram v2.md": editedBram };
  delete renamed["Characters/Traders/Bram.md"];
  writeVault(renamedDir, renamed);
  const renameDiff = computeVaultDiff({ baselineFiles: baseStateFiles, parsedFiles: parseVaultFiles(readLocalVault(renamedDir).files, { formatId: "export-v1" }).files });
  const renameEntry = renameDiff.seen.find((s) => s.kind === "new_page" && s.relPath === "Characters/Traders/Bram v2.md");
  assert.ok(renameEntry, "expected new_page entry for renamed page");
  assert.equal(renameEntry.edits?.length, 1);
  assert.equal(renameEntry.edits[0].after, "Bring nine coils of braided hemp at dusk.");
});

test("L4: unreadable/locked file never fails whole read and is never treated as deleted", async () => {
  const baseDir = path.join(tmp, "l4-base");
  const home = path.join(tmp, "l4-home");
  writeVault(baseDir, FIXTURE_FILES);
  seedVaultBaseline("harbor", baseDir, { home });

  const remaining = { ...FIXTURE_FILES };
  delete remaining["Characters/Squad/Nora.md"];

  const st = await getVaultStatus("harbor", {
    repoPath: null,
    home,
    vaultConfig: { transport: "local", path: baseDir, format: "export-v1" },
    readVaultFn: async () => ({
      files: remaining,
      skipped: [{ rel: "Characters/Squad/Nora.md", reason: "unreadable" }],
      truncated: false,
      totalBytes: 100,
      fileCount: Object.keys(remaining).length,
    }),
  });
  assert.equal(st.reachable, true);
  assert.ok(st.warnings.some((w) => /Could not read 1 file/i.test(w)));
  assert.ok(!st.seen.some((s) => s.kind === "deleted_page" && s.relPath === "Characters/Squad/Nora.md"), "must never treat unreadable file as deleted");
  const unred = st.seen.find((s) => s.kind === "unreadable" && s.relPath === "Characters/Squad/Nora.md");
  assert.ok(unred, "must show unreadable entry");
  assert.equal(unred.label, "Could not be read");

  // Previous cache copy of unreadable file is preserved
  const cachedNora = path.join(home, "storybook", "harbor", "vault-cache", "Characters", "Squad", "Nora.md");
  assert.ok(fs.existsSync(cachedNora), "cached copy of unreadable file must be preserved");
  // Local read also skips unreadable files without throwing when not running as root
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const lockedDir = path.join(tmp, "l4-local");
    writeVault(lockedDir, FIXTURE_FILES);
    const target = path.join(lockedDir, "Characters", "Squad", "Nora.md");
    fs.chmodSync(target, 0o000);
    try {
      const localRes = readLocalVault(lockedDir);
      assert.ok(localRes.skipped.some((s) => s.rel === "Characters/Squad/Nora.md" && s.reason === "unreadable"));
      assert.ok(localRes.files["Start here.md"]);
    } finally {
      fs.chmodSync(target, 0o644);
    }
  }
});

test("E1: stale ready text or missing/unmatched hashes return 409 and apply nothing", async () => {
  const baseDir = path.join(tmp, "e1-base");
  const liveDir = path.join(tmp, "e1-live");
  const home = path.join(tmp, "e1-home");
  const { work } = makeStubGameRepo(path.join(tmp, "e1-repo"));
  writeVault(baseDir, FIXTURE_FILES);
  const ed = (t) => ({
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", t),
  });
  writeVault(liveDir, ed("Text A seen by owner."));
  seedVaultBaseline("harbor", baseDir, { home });
  const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };

  const st = await getVaultStatus("harbor", o);
  assert.equal(st.ready[0].text, "Text A seen by owner.");

  // Missing hash refused
  await assert.rejects(
    () => applyVaultChanges("harbor", { ids: [st.ready[0].id] }, o),
    (err) => err.status === 409 && Array.isArray(err.changedIds) && err.changedIds.includes("bram_1"),
  );

  // Stale hash after vault changed to B -> 409 naming changed item, nothing applied
  writeVault(liveDir, ed("Text B never seen."));
  await assert.rejects(
    () => applyVaultChanges("harbor", {
      ids: [st.ready[0].id],
      expected: { [st.ready[0].id]: { beforeHash: st.ready[0].beforeHash, afterHash: st.ready[0].afterHash } },
    }, o),
    (err) => err.status === 409 && /Bram · Salt Rope/.test(err.message) && err.changedIds.includes("bram_1"),
  );

  // Unmatched id refused
  await assert.rejects(
    () => applyVaultChanges("harbor", {
      ids: ["does_not_exist"],
      expected: { does_not_exist: { beforeHash: "aa", afterHash: "bb" } },
    }, o),
    (err) => err.status === 409 && err.changedIds.includes("does_not_exist"),
  );

  // Verify no review branch was created / nothing was applied
  const branches = execFileSync("git", ["branch", "--list", "storybook/review-*"], { cwd: work, encoding: "utf8" }).trim();
  assert.equal(branches, "", "no review branch should be created on 409");
});

test("E2: duplicate picks require matching option, base, and live hashes", async () => {
  const baseDir = path.join(tmp, "e2-base");
  const liveDir = path.join(tmp, "e2-live");
  const home = path.join(tmp, "e2-home");
  const { work } = makeStubGameRepo(path.join(tmp, "e2-repo"));
  writeVault(baseDir, FIXTURE_FILES);
  const ed = (t) => ({
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "Bram page version."),
    "Quests - all in order.md": FIXTURE_FILES["Quests - all in order.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", t),
  });
  writeVault(liveDir, ed("Overview version one."));
  seedVaultBaseline("harbor", baseDir, { home });
  const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };

  const st = await getVaultStatus("harbor", o);
  const c = st.conflicts[0];
  const opt = c.options.find((q) => q.relPath.startsWith("Quests"));

  assert.ok(c.liveHash);
  const pick = { source: opt.source, hash: opt.hash, baseHash: c.baseHash };
  await assert.rejects(
    () => applyVaultChanges("harbor", { picks: { bram_1: pick } }, o),
    (err) => err.status === 409 && err.changedIds.includes("bram_1"),
  );
  await assert.rejects(
    () => applyVaultChanges("harbor", { picks: { bram_1: { ...pick, liveHash: "stale" } } }, o),
    (err) => err.status === 409 && err.changedIds.includes("bram_1"),
  );

  // Missing option hash refused
  await assert.rejects(
    () => applyVaultChanges("harbor", { picks: { bram_1: { source: opt.source } } }, o),
    (err) => err.status === 409 && err.changedIds.includes("bram_1"),
  );

  // Changed option text -> 409 naming the changed item, nothing applied
  writeVault(liveDir, ed("Overview version TWO unseen."));
  await assert.rejects(
    () => applyVaultChanges("harbor", {
      picks: {
        bram_1: { source: opt.source, hash: opt.hash, baseHash: c.baseHash, liveHash: c.liveHash },
      },
    }, o),
    (err) => err.status === 409 && /Bram · Salt Rope/.test(err.message) && err.changedIds.includes("bram_1"),
  );

  // Changed baseHash refused too
  const st2 = await getVaultStatus("harbor", o);
  const c2 = st2.conflicts[0];
  const opt2 = c2.options.find((q) => q.relPath.startsWith("Quests"));
  await assert.rejects(
    () => applyVaultChanges("harbor", {
      picks: {
        bram_1: { source: opt2.source, hash: opt2.hash, baseHash: "deadbeef", liveHash: c2.liveHash },
      },
    }, o),
    (err) => err.status === 409 && err.changedIds.includes("bram_1"),
  );

  const branches = execFileSync("git", ["branch", "--list", "storybook/review-*"], { cwd: work, encoding: "utf8" }).trim();
  assert.equal(branches, "", "no review branch should be created on 409");

  const result = await applyVaultChanges("harbor", {
    picks: {
      bram_1: { source: opt2.source, hash: opt2.hash, baseHash: c2.baseHash, liveHash: c2.liveHash },
    },
  }, o);
  assert.equal(result.appliedCount, 1);
});

test("E3: unreadable folder keeps cached copies and history so later offline read shows zero false deletions", async () => {
  const baseDir = path.join(tmp, "e3-base");
  const home = path.join(tmp, "e3-home");
  writeVault(baseDir, FIXTURE_FILES);
  seedVaultBaseline("harbor", baseDir, { home });

  const noChars = Object.fromEntries(Object.entries(FIXTURE_FILES).filter(([k]) => !k.startsWith("Characters/")));
  noChars["Start here.md"] = "# Harbor Watch: Storybook\n\nUpdated intro.\n";
  const o = { repoPath: null, home, vaultConfig: { transport: "local", path: baseDir, format: "export-v1" } };

  const st1 = await getVaultStatus("harbor", {
    ...o,
    readVaultFn: async () => ({
      files: noChars,
      skipped: [{ rel: "Characters", reason: "unreadable" }],
      truncated: false,
      fileCount: Object.keys(noChars).length,
    }),
  });
  assert.equal(st1.seen.filter((s) => s.kind === "deleted_page").length, 0, "no false deletions on skipped folder");
  assert.ok(st1.seen.some((s) => s.kind === "unreadable" && s.relPath === "Characters"));
  assert.ok(st1.seen.some((s) => s.kind === "unreadable" && s.relPath === "Characters/Traders/Bram.md"));
  assert.ok(st1.seen.some((s) => s.kind === "unreadable" && s.relPath === "Characters/Squad/Nora.md"));

  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const cacheFiles = walk(path.join(home, "storybook", "harbor", "vault-cache"));
  assert.equal(cacheFiles.length, Object.keys(FIXTURE_FILES).length, "all cached files under skipped folder must survive");

  // History snapshot also keeps the skipped folder's files
  const histDir = path.join(home, "storybook", "harbor", "vault-history");
  const trackedInHist = execFileSync("git", ["ls-files"], { cwd: histDir, encoding: "utf8" }).trim().split("\n").filter(Boolean);
  assert.ok(trackedInHist.includes("Characters/Traders/Bram.md"), "history must keep Bram.md");
  assert.ok(trackedInHist.includes("Characters/Squad/Nora.md"), "history must keep Nora.md");

  // Later offline read falls back to cache with zero false deletions
  const st2 = await getVaultStatus("harbor", {
    ...o,
    readVaultFn: async () => { throw new Error("down"); },
  });
  assert.equal(st2.cached, true);
  assert.equal(st2.seen.filter((s) => s.kind === "deleted_page").length, 0, "offline cache must show no false deletions");

  // Once readable again, returns cleanly to 0 changes
  const st3 = await getVaultStatus("harbor", o);
  assert.equal(st3.seen.length, 0);
  assert.equal(st3.ready.length, 0);
});

test("E4: copy under a new file name shows its changed text and Apply uses only the original", async () => {
  const baseDir = path.join(tmp, "e4-base");
  const liveDir = path.join(tmp, "e4-live");
  const home = path.join(tmp, "e4-home");
  const { work } = makeStubGameRepo(path.join(tmp, "e4-repo"));
  writeVault(baseDir, FIXTURE_FILES);
  const bramTxt = FIXTURE_FILES["Characters/Traders/Bram.md"];
  const slipTxt = FIXTURE_FILES["Locations/Slipway.md"];
  const live = {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": bramTxt.replace("Bring thirty coils of dry salt rope to the slipway.", "Original page edit."),
    "Copy of Bram.md": bramTxt.replace("Bring thirty coils of dry salt rope to the slipway.", "Copy page edit."),
    "Copy of Slipway.md": slipTxt.replace("A timber barge drifted onto the slipway. The crew secured the hatch.", "Copy slipway edit."),
  };
  writeVault(liveDir, live);
  seedVaultBaseline("harbor", baseDir, { home });
  const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };

  const st = await getVaultStatus("harbor", o);
  const copyBram = st.seen.find((s) => s.kind === "new_page" && s.relPath === "Copy of Bram.md");
  assert.ok(copyBram, "expected new_page entry for Copy of Bram.md");
  assert.equal(copyBram.edits?.length, 1);
  assert.equal(copyBram.edits[0].before, "Bring thirty coils of dry salt rope to the slipway.");
  assert.equal(copyBram.edits[0].after, "Copy page edit.");

  const copySlip = st.seen.find((s) => s.kind === "new_page" && s.relPath === "Copy of Slipway.md");
  assert.ok(copySlip, "expected new_page entry for Copy of Slipway.md");
  assert.equal(copySlip.edits?.length, 1);
  assert.equal(copySlip.edits[0].after, "Copy slipway edit.");

  assert.equal(st.ready.length, 1);
  assert.equal(st.ready[0].text, "Original page edit.");
  const r = await applyVaultChanges("harbor", {
    ids: st.ready.map((q) => q.id),
    expected: Object.fromEntries(st.ready.map((q) => [q.id, { beforeHash: q.beforeHash, afterHash: q.afterHash }])),
  }, o);
  const rev = JSON.parse(execFileSync("git", ["show", `${r.branch}:data/questlines.json`], { cwd: work, encoding: "utf8" }));
  assert.equal(rev.questlines.bram.steps[0].story, "Original page edit.");
});

test("E6: every skip reason and early cap truncation mark pages could not be read, never deleted, and keep cache & history", async () => {
  const skipCases = [
    ["file-too-large", /too large/i],
    ["file-cap", /file limit/i],
    ["total-size-cap", /total size limit/i],
    ["symlink", /symbolic link/i],
    ["reparse-point", /reparse point/i],
    ["unreadable", /locked or unreadable/i],
  ];
  for (const [reason, pattern] of skipCases) {
    const baseDir = path.join(tmp, `e6-${reason}-base`);
    const home = path.join(tmp, `e6-${reason}-home`);
    writeVault(baseDir, FIXTURE_FILES);
    seedVaultBaseline("harbor", baseDir, { home });

    const dropped = "Locations/Slipway.md";
    const f2 = { ...FIXTURE_FILES };
    delete f2[dropped];
    f2["Start here.md"] = `# Harbor Watch\n\nEdit during ${reason}.\n`;

    const st = await getVaultStatus("harbor", {
      repoPath: null,
      home,
      vaultConfig: { transport: "local", path: baseDir, format: "export-v1" },
      readVaultFn: async () => ({
        files: f2,
        skipped: [{ rel: dropped, reason, ...(reason === "file-too-large" ? { size: 99_999_999 } : {}) }],
        truncated: false,
        fileCount: Object.keys(f2).length,
      }),
    });
    assert.equal(st.seen.filter((s) => s.kind === "deleted_page").length, 0, `${reason}: must never report deleted_page`);
    const unread = st.seen.find((s) => s.kind === "unreadable" && s.relPath === dropped);
    assert.ok(unread, `${reason}: expected unreadable entry`);
    assert.equal(unread.reason, reason);
    assert.match(unread.detail, pattern);
    assert.ok(st.warnings.some((w) => pattern.test(w)), `${reason}: warning should state reason`);

    const cached = path.join(home, "storybook", "harbor", "vault-cache", "Locations", "Slipway.md");
    assert.ok(fs.existsSync(cached), `${reason}: cache copy must survive`);
    const histDir = path.join(home, "storybook", "harbor", "vault-history");
    const tracked = execFileSync("git", ["ls-files"], { cwd: histDir, encoding: "utf8" }).trim().split("\n").filter(Boolean);
    assert.ok(tracked.includes(dropped), `${reason}: history must keep skipped file`);
  }

  // Cap truncation stopping listing early: unreached pages count as unreadable too
  const baseDir = path.join(tmp, "e6-trunc-base");
  const home = path.join(tmp, "e6-trunc-home");
  writeVault(baseDir, FIXTURE_FILES);
  seedVaultBaseline("harbor", baseDir, { home });
  const partial = { "Start here.md": FIXTURE_FILES["Start here.md"] };
  const stTrunc = await getVaultStatus("harbor", {
    repoPath: null,
    home,
    vaultConfig: { transport: "local", path: baseDir, format: "export-v1" },
    readVaultFn: async () => ({
      files: partial,
      skipped: [{ rel: "Quests - all in order.md", reason: "file-cap" }],
      truncated: true,
      truncatedReason: "file-cap",
      fileCount: 1,
    }),
  });
  assert.equal(stTrunc.seen.filter((s) => s.kind === "deleted_page").length, 0, "truncated read must never report deleted_page");
  assert.ok(stTrunc.seen.some((s) => s.kind === "unreadable" && s.relPath === "Locations/Slipway.md" && s.reason === "file-cap"));
  assert.ok(fs.existsSync(path.join(home, "storybook", "harbor", "vault-cache", "Locations", "Slipway.md")));
});

test("vault Apply never leaves half-done writes on drift, missing tool, partial REFUSED, --yes failure, code row, open contract note, or oversized text", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@l" },
  });
  const payloadFor = (st, ids) => ({
    ids,
    expected: Object.fromEntries(ids.map((id) => {
      const r = st.ready.find((x) => x.id === id);
      assert.ok(r, `expected ${id} in ready`);
      return [id, { beforeHash: r.beforeHash, afterHash: r.afterHash }];
    })),
  });

  // 1. Missing tools/review_pack.py -> 409, no review branch created
  {
    const baseDir = path.join(tmp, "atom-notool-base");
    const liveDir = path.join(tmp, "atom-notool-live");
    const home = path.join(tmp, "atom-notool-home");
    const { work } = makeStubGameRepo(path.join(tmp, "atom-notool-repo"));
    fs.rmSync(path.join(work, "tools", "review_pack.py"));
    git(work, "add", "-A");
    git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "drop tool");
    git(work, "push", "-q", "origin", "main");
    git(work, "fetch", "-q", "origin");
    writeVault(baseDir, FIXTURE_FILES);
    writeVault(liveDir, {
      ...FIXTURE_FILES,
      "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
        .replace("Bring thirty coils of dry salt rope to the slipway.", "Bring ten coils."),
    });
    seedVaultBaseline("harbor", baseDir, { home });
    const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };
    const st = await getVaultStatus("harbor", o);
    await assert.rejects(
      () => applyVaultChanges("harbor", payloadFor(st, ["bram_1"]), o),
      (err) => err.status === 409 && /review_pack\.py/i.test(err.message) && /Nothing was recorded/i.test(err.message),
    );
    assert.equal(git(work, "branch", "--list", "storybook/review-*").trim(), "");
  }

  // 2. Drifted data file -> 409, nothing committed/dirty, and retry after fixing succeeds
  {
    const baseDir = path.join(tmp, "atom-drift-base");
    const liveDir = path.join(tmp, "atom-drift-live");
    const home = path.join(tmp, "atom-drift-home");
    const { work } = makeStubGameRepo(path.join(tmp, "atom-drift-repo"));
    const qlPath = path.join(work, "data", "questlines.json");
    const origQl = fs.readFileSync(qlPath, "utf8");
    const driftedQl = JSON.parse(origQl);
    driftedQl.questlines.bram.steps[0].story = "Unexpected external drift.";
    fs.writeFileSync(qlPath, JSON.stringify(driftedQl, null, 2));
    git(work, "add", "data/questlines.json");
    git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "drift json");
    git(work, "push", "-q", "origin", "main");
    git(work, "fetch", "-q", "origin");

    writeVault(baseDir, FIXTURE_FILES);
    writeVault(liveDir, {
      ...FIXTURE_FILES,
      "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
        .replace("Bring thirty coils of dry salt rope to the slipway.", "Fresh vault wording."),
    });
    seedVaultBaseline("harbor", baseDir, { home });
    const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };
    const st = await getVaultStatus("harbor", o);
    await assert.rejects(
      () => applyVaultChanges("harbor", payloadFor(st, ["bram_1"]), o),
      (err) => err.status === 409 && /Nothing was recorded/i.test(err.message),
    );
    assert.equal(git(work, "branch", "--list", "storybook/review-*").trim(), "");

    // Fix the drift and retry: must succeed cleanly
    fs.writeFileSync(qlPath, origQl);
    git(work, "add", "data/questlines.json");
    git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "restore json");
    git(work, "push", "-q", "origin", "main");
    git(work, "fetch", "-q", "origin");
    const applied = await applyVaultChanges("harbor", payloadFor(st, ["bram_1"]), o);
    assert.equal(applied.ok, true);
    const revQl = JSON.parse(git(work, "show", `${applied.branch}:data/questlines.json`));
    assert.equal(revQl.questlines.bram.steps[0].story, "Fresh vault wording.");
  }

  // 3. Dry-run REFUSED on 1 of 2 selected edits -> 409, ZERO commits & clean sheet; retry with valid edit succeeds
  {
    const baseDir = path.join(tmp, "atom-refused-base");
    const liveDir = path.join(tmp, "atom-refused-live");
    const home = path.join(tmp, "atom-refused-home");
    const { work } = makeStubGameRepo(path.join(tmp, "atom-refused-repo"));
    const toolPath = path.join(work, "tools", "review_pack.py");
    const origTool = fs.readFileSync(toolPath, "utf8");
    const refusingTool = origTool.replace(
      'print(f"UPDATE {fp} {r[\'id\']}")',
      'if r["id"] == "traders.bram.lines.wary":\n                print(f"  REFUSED {fp} {r[\'data_path\']}: locked by test")\n                continue\n            print(f"UPDATE {fp} {r[\'id\']}")',
    );
    fs.writeFileSync(toolPath, refusingTool);
    git(work, "add", "tools/review_pack.py");
    git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "refuse wary");
    git(work, "push", "-q", "origin", "main");
    git(work, "fetch", "-q", "origin");

    writeVault(baseDir, FIXTURE_FILES);
    writeVault(liveDir, {
      ...FIXTURE_FILES,
      "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
        .replace("Bring thirty coils of dry salt rope to the slipway.", "Valid quest edit.")
        .replace("'Saw you hauling lamp oil for the clerk.'", "Refused reaction edit."),
    });
    seedVaultBaseline("harbor", baseDir, { home });
    const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };
    const st = await getVaultStatus("harbor", o);
    assert.deepEqual(st.ready.map((r) => r.id).sort(), ["bram.wary", "bram_1"]);

    await assert.rejects(
      () => applyVaultChanges("harbor", payloadFor(st, ["bram_1", "bram.wary"]), o),
      (err) => err.status === 409 && /locked by test/.test(err.message) && /Nothing was recorded/i.test(err.message),
    );
    const wtList = git(work, "worktree", "list", "--porcelain");
    const wt = wtList.split("\n\n").find((b) => b.includes("storybook/review-"))?.match(/^worktree (.+)$/m)?.[1];
    assert.ok(wt);
    assert.equal(git(wt, "status", "--porcelain").trim(), "", "worktree must be clean after REFUSED rollback");
    assert.equal(git(wt, "rev-parse", "HEAD").trim(), git(work, "rev-parse", "main").trim(), "no commit should be created");
    assert.ok(!fs.readFileSync(path.join(wt, "docs/review/text_review.csv"), "utf8").includes("Valid quest edit."));

    // Retry with only the valid edit succeeds
    const applied = await applyVaultChanges("harbor", payloadFor(st, ["bram_1"]), o);
    assert.equal(applied.ok, true);
    assert.equal(applied.appliedCount, 1);
    const revQl = JSON.parse(git(work, "show", `${applied.branch}:data/questlines.json`));
    assert.equal(revQl.questlines.bram.steps[0].story, "Valid quest edit.");
  }

  // 4. --apply --yes fails after modifying a data file -> rolled back byte-for-byte, clean sheet, no commit
  {
    const baseDir = path.join(tmp, "atom-yesfail-base");
    const liveDir = path.join(tmp, "atom-yesfail-live");
    const home = path.join(tmp, "atom-yesfail-home");
    const { work } = makeStubGameRepo(path.join(tmp, "atom-yesfail-repo"));
    const toolPath = path.join(work, "tools", "review_pack.py");
    const origTool = fs.readFileSync(toolPath, "utf8");
    fs.writeFileSync(toolPath, origTool.replace('if not dry and applied:\n        write_rows(fieldnames, rows)', 'if not dry:\n        sys.stderr.write("boom mid-apply\\n")\n        sys.exit(2)'));
    git(work, "add", "tools/review_pack.py");
    git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "fail on --yes");
    git(work, "push", "-q", "origin", "main");
    git(work, "fetch", "-q", "origin");

    writeVault(baseDir, FIXTURE_FILES);
    writeVault(liveDir, {
      ...FIXTURE_FILES,
      "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
        .replace("Bring thirty coils of dry salt rope to the slipway.", "Edit that fails mid-apply."),
    });
    seedVaultBaseline("harbor", baseDir, { home });
    const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };
    const st = await getVaultStatus("harbor", o);
    const origCsv = fs.readFileSync(path.join(work, "docs/review/text_review.csv"), "utf8");
    const origQl = fs.readFileSync(path.join(work, "data/questlines.json"), "utf8");

    await assert.rejects(
      () => applyVaultChanges("harbor", payloadFor(st, ["bram_1"]), o),
      (err) => err.status === 409 && /boom mid-apply/.test(err.message),
    );
    const wtList = git(work, "worktree", "list", "--porcelain");
    const wt = wtList.split("\n\n").find((b) => b.includes("storybook/review-"))?.match(/^worktree (.+)$/m)?.[1];
    assert.ok(wt);
    assert.equal(git(wt, "status", "--porcelain").trim(), "", "worktree must be clean after --yes failure");
    assert.equal(git(wt, "rev-parse", "HEAD").trim(), git(work, "rev-parse", "main").trim(), "no commit should be created");
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/text_review.csv"), "utf8"), origCsv);
    assert.equal(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8"), origQl);
  }

  // 5. Row with source !== "data" (code file) -> 409, no branch created
  {
    const baseDir = path.join(tmp, "atom-code-base");
    const liveDir = path.join(tmp, "atom-code-live");
    const home = path.join(tmp, "atom-code-home");
    const { work } = makeStubGameRepo(path.join(tmp, "atom-code-repo"));
    const csvPath = path.join(work, "docs/review/text_review.csv");
    fs.writeFileSync(csvPath, fs.readFileSync(csvPath, "utf8").replace(",data,data/questlines.json,", ",gd,data/questlines.json,"));
    git(work, "add", "docs/review/text_review.csv");
    git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "mark code row");
    git(work, "push", "-q", "origin", "main");
    git(work, "fetch", "-q", "origin");

    writeVault(baseDir, FIXTURE_FILES);
    writeVault(liveDir, {
      ...FIXTURE_FILES,
      "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
        .replace("Bring thirty coils of dry salt rope to the slipway.", "Edit on code row."),
    });
    seedVaultBaseline("harbor", baseDir, { home });
    const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };
    const st = await getVaultStatus("harbor", o);
    await assert.rejects(
      () => applyVaultChanges("harbor", payloadFor(st, ["bram_1"]), o),
      (err) => err.status === 409 && /code file/i.test(err.message) && /Nothing was recorded/i.test(err.message),
    );
    assert.equal(git(work, "branch", "--list", "storybook/review-*").trim(), "");
  }

  // 6. Row with NEEDS-REWRITE + open contract note -> 409, nothing recorded, clean sheet
  {
    const baseDir = path.join(tmp, "atom-contract-base");
    const liveDir = path.join(tmp, "atom-contract-live");
    const home = path.join(tmp, "atom-contract-home");
    const { work } = makeStubGameRepo(path.join(tmp, "atom-contract-repo"));
    const csvPath = path.join(work, "docs/review/text_review.csv");
    fs.writeFileSync(csvPath, fs.readFileSync(csvPath, "utf8").replace(",DRAFT,Bram,,", ",NEEDS-REWRITE,Bram,contract:c1: hold,"));
    git(work, "add", "docs/review/text_review.csv");
    git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "open contract note");
    git(work, "push", "-q", "origin", "main");
    git(work, "fetch", "-q", "origin");

    writeVault(baseDir, FIXTURE_FILES);
    writeVault(liveDir, {
      ...FIXTURE_FILES,
      "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
        .replace("Bring thirty coils of dry salt rope to the slipway.", "Edit with open contract note."),
    });
    seedVaultBaseline("harbor", baseDir, { home });
    const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };
    const st = await getVaultStatus("harbor", o);
    const origCsv = fs.readFileSync(csvPath, "utf8");
    await assert.rejects(
      () => applyVaultChanges("harbor", payloadFor(st, ["bram_1"]), o),
      (err) => err.status === 409 && /NEEDS-REWRITE/i.test(err.message) && /Nothing was recorded/i.test(err.message),
    );
    const wtList = git(work, "worktree", "list", "--porcelain");
    const wt = wtList.split("\n\n").find((b) => b.includes("storybook/review-"))?.match(/^worktree (.+)$/m)?.[1];
    assert.ok(wt);
    assert.equal(git(wt, "status", "--porcelain").trim(), "");
    assert.equal(git(wt, "rev-parse", "HEAD").trim(), git(work, "rev-parse", "main").trim());
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/text_review.csv"), "utf8"), origCsv);
  }

  // 7. Oversized text (> 4000 chars) -> 400, never silently truncated
  {
    const baseDir = path.join(tmp, "atom-big-base");
    const liveDir = path.join(tmp, "atom-big-live");
    const home = path.join(tmp, "atom-big-home");
    const { work } = makeStubGameRepo(path.join(tmp, "atom-big-repo"));
    writeVault(baseDir, FIXTURE_FILES);
    writeVault(liveDir, {
      ...FIXTURE_FILES,
      "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
        .replace("Bring thirty coils of dry salt rope to the slipway.", "x".repeat(4005)),
    });
    seedVaultBaseline("harbor", baseDir, { home });
    const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };
    const st = await getVaultStatus("harbor", o);
    await assert.rejects(
      () => applyVaultChanges("harbor", payloadFor(st, ["bram_1"]), o),
      (err) => err.status === 400 && /too long/i.test(err.message) && /Nothing was recorded/i.test(err.message),
    );
    assert.equal(git(work, "branch", "--list", "storybook/review-*").trim(), "");
  }
});

test("two pages at once with CRLF and curly quotes commit cleanly in one apply commit, reject repeat, and undo cleanly", async () => {
  const baseDir = path.join(tmp, "multi-crlf-base");
  const liveDir = path.join(tmp, "multi-crlf-live");
  const home = path.join(tmp, "multi-crlf-home");
  const { work } = makeStubGameRepo(path.join(tmp, "multi-crlf-repo"));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });

  writeVault(baseDir, FIXTURE_FILES);
  const edited = { ...FIXTURE_FILES };
  edited["Locations/Slipway.md"] = FIXTURE_FILES["Locations/Slipway.md"]
    .replace("A timber barge drifted onto the slipway. The crew secured the hatch.", "The barge\u2019s hull rests beside \u201cnew\u201d pilings.")
    .replace(/\n/g, "\r\n");
  edited["Characters/Traders/Bram.md"] = FIXTURE_FILES["Characters/Traders/Bram.md"]
    .replace("Bring thirty coils of dry salt rope to the slipway.", "Bring ten coils before the tide turns.")
    .replace("'Saw you hauling lamp oil for the clerk.'", "She set the brass lantern by the gate.");
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });

  const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };
  const st = await getVaultStatus("harbor", o);
  assert.deepEqual(st.ready.map((r) => r.id).sort(), ["bram.wary", "bram_1", "locations.json:slipway.text"]);
  assert.equal(st.seen.length, 0);

  const payload = {
    ids: st.ready.map((r) => r.id),
    expected: Object.fromEntries(st.ready.map((r) => [r.id, { beforeHash: r.beforeHash, afterHash: r.afterHash }])),
  };
  const applied = await applyVaultChanges("harbor", payload, o);
  assert.equal(applied.ok, true);
  assert.equal(applied.appliedCount, 3);
  assert.equal(applied.beforeHead, git(work, "rev-parse", "main").trim(), "single apply commit sits directly on base");

  const loc = JSON.parse(git(work, "show", `${applied.branch}:data/locations.json`));
  assert.equal(loc[0].long_haul.text, "The barge\u2019s hull rests beside \u201cnew\u201d pilings.");
  assert.ok(!loc[0].long_haul.text.includes("\r"));

  // Repeat Apply rejected cleanly
  await assert.rejects(
    () => applyVaultChanges("harbor", payload, o),
    (err) => err.status === 409 && err.code === "vault_mismatch",
  );

  // Undo restores all three files cleanly
  const undone = await undoVaultApply("harbor", { repoPath: work, home, allowedGitRoots: [tmp] });
  assert.equal(undone.ok, true);
  const locAfter = JSON.parse(git(work, "show", `${applied.branch}:data/locations.json`));
  assert.match(locAfter[0].long_haul.text, /A timber barge drifted/);
  const qlAfter = JSON.parse(git(work, "show", `${applied.branch}:data/questlines.json`));
  assert.match(qlAfter.questlines.bram.steps[0].story, /thirty coils/);
  const relAfter = JSON.parse(git(work, "show", `${applied.branch}:data/trader_relations.json`));
  assert.match(relAfter.traders.bram.lines.wary, /hauling lamp oil/);
});

test("M1/L2: staged, untracked, and uncommitted-mark files survive failed Apply and commit failure (staged stays staged)", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const payloadFor = (st, ids) => ({
    ids,
    expected: Object.fromEntries(ids.map((id) => {
      const r = st.ready.find((x) => x.id === id);
      return [id, { beforeHash: r.beforeHash, afterHash: r.afterHash }];
    })),
  });

  // 1. Failing git commit rolls back Apply while preserving staged (still staged!), untracked, and uncommitted marks.
  // Note: runGit forces core.hooksPath=/dev/null for security, so repo pre-commit hooks never run;
  // simulate a failing commit directly via a test-local git shim on PATH that rejects `commit`.
  const baseDir = path.join(tmp, "m1-hook-base");
  const liveDir = path.join(tmp, "m1-hook-live");
  const home = path.join(tmp, "m1-hook-home");
  const { work } = makeStubGameRepo(path.join(tmp, "m1-hook-repo"));
  writeVault(baseDir, FIXTURE_FILES);
  writeVault(liveDir, {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "Edit blocked by commit failure."),
  });
  seedVaultBaseline("harbor", baseDir, { home });
  const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" } };

  // Create today's review worktree with pre-existing staged file, untracked file, and uncommitted mark on bram.wary.
  const marks = (await import("../server/storybook/marks.mjs")).marksFor(work, { autoCommitMs: 0, allowedGitRoots: [tmp] });
  const waryTarget = {
    file: "data/trader_relations.json",
    data_path: JSON.stringify(["traders", "bram", "lines", "wary"]),
    where_seen: "",
    line: "4",
    seen: "'Saw you hauling lamp oil for the clerk.'",
  };
  await marks.set([{ target: waryTarget, action: "redo", note: "uncommitted mark" }]);
  const wtList = git(work, "worktree", "list", "--porcelain");
  const wt = wtList.split("\n\n").find((b) => b.includes("storybook/review-"))?.match(/^worktree (.+)$/m)?.[1];
  assert.ok(wt);
  const headBefore = git(wt, "rev-parse", "HEAD").trim();
  const origQl = fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8");
  fs.writeFileSync(path.join(wt, "staged-note.txt"), "keep staged\n");
  git(wt, "add", "staged-note.txt");
  fs.writeFileSync(path.join(wt, "untracked-note.txt"), "keep untracked\n");
  const origCsv = fs.readFileSync(path.join(wt, "docs/review/text_review.csv"), "utf8");

  // Trigger a genuine `git commit` failure inside applyIn (without touching PATH or hooks):
  // runGit intentionally sets core.hooksPath=/dev/null so repo pre-commit hooks never run;
  // clearing user.name/user.email + env author identity makes `git commit` fail right after `git add`.
  const origEnv = {
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
  };
  const tryGit = (cwd, ...args) => {
    try { return git(cwd, ...args).trim(); } catch { return null; }
  };
  const savedName = tryGit(wt, "config", "--local", "user.name");
  const savedEmail = tryGit(wt, "config", "--local", "user.email");
  tryGit(wt, "config", "--local", "--unset-all", "user.name");
  tryGit(wt, "config", "--local", "--unset-all", "user.email");
  // Set GIT_AUTHOR_NAME="" / GIT_COMMITTER_NAME="" via empty string and HOME to empty dir so global config cannot supply identity.
  const emptyHome = path.join(tmp, "m1-empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  const savedHome = process.env.HOME;

  try {
    process.env.HOME = emptyHome;
    process.env.GIT_AUTHOR_NAME = "";
    process.env.GIT_AUTHOR_EMAIL = "";
    process.env.GIT_COMMITTER_NAME = "";
    process.env.GIT_COMMITTER_EMAIL = "";
    process.env.USER = "";
    process.env.LOGNAME = "";
    const st = await getVaultStatus("harbor", o);
    await assert.rejects(
      () => applyVaultChanges("harbor", payloadFor(st, ["bram_1"]), o),
      (err) => err.status >= 400
        && /Could not save this change\. Nothing was recorded\./i.test(err.message)
        && !/empty ident|Author identity unknown/i.test(err.message)
        && /empty ident|Author identity unknown/i.test(String(err.details ?? "")),
    );
    assert.equal(git(wt, "rev-parse", "HEAD").trim(), headBefore, "HEAD unchanged after commit failure");
    assert.equal(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8"), origQl, "game data rolled back");
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/text_review.csv"), "utf8"), origCsv, "uncommitted mark kept");
    assert.equal(fs.readFileSync(path.join(wt, "untracked-note.txt"), "utf8"), "keep untracked\n", "untracked file kept");
    assert.equal(git(wt, "show", ":staged-note.txt").trim(), "keep staged", "staged file stays staged after rollback (L2)");
    assert.equal(fs.readFileSync(path.join(wt, "staged-note.txt"), "utf8"), "keep staged\n", "staged file content intact");
  } finally {
    process.env.HOME = savedHome;
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (savedName !== null) git(wt, "config", "--local", "user.name", savedName);
    if (savedEmail !== null) git(wt, "config", "--local", "user.email", savedEmail);
  }
});

test("M1: Undo works for an Apply saved by the older two-commit version", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "m1-old-undo-base");
  const home = path.join(tmp, "m1-old-undo-home");
  const { work } = makeStubGameRepo(path.join(tmp, "m1-old-undo-repo"));
  writeVault(baseDir, FIXTURE_FILES);
  seedVaultBaseline("harbor", baseDir, { home });

  const now = new Date("2026-12-26T12:00:00Z");
  const branch = "storybook/review-2026-12-26";
  const wtRoot = path.join(tmp, "m1-old-undo-wt");
  const wt = path.join(wtRoot, "storybook-review-2026-12-26");
  fs.mkdirSync(wtRoot, { recursive: true });
  git(work, "worktree", "add", "-b", branch, wt, "origin/main");

  // Simulate older two-commit Apply: commit 1 = mark sheet, commit 2 = applied JSON edit.
  const beforeHead = git(wt, "rev-parse", "HEAD").trim();
  const csvPath = path.join(wt, "docs/review/text_review.csv");
  const origCsv = fs.readFileSync(csvPath, "utf8");
  fs.writeFileSync(csvPath, origCsv.replace(",DRAFT,Bram,,", ",OWNER-OK,Bram,,"));
  git(wt, "add", "docs/review/text_review.csv");
  git(wt, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "old commit 1: mark");

  const qlPath = path.join(wt, "data/questlines.json");
  const origQl = fs.readFileSync(qlPath, "utf8");
  fs.writeFileSync(qlPath, origQl.replace("Bring thirty coils of dry salt rope to the slipway.", "Old two-commit apply."));
  git(wt, "add", "data/questlines.json");
  git(wt, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "old commit 2: apply");
  const afterHead = git(wt, "rev-parse", "HEAD").trim();

  // Save legacy vault-state.json lastApply pointing across both commits.
  const statePath = path.join(home, "storybook", "harbor", "vault-state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.lastApply = {
    branch, beforeHead, afterHead, committed: afterHead, appliedCount: 1,
    files: ["data/questlines.json"], appliedIds: ["bram_1"], at: now.toISOString(), undoneAt: null,
  };
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  const undone = await undoVaultApply("harbor", { repoPath: work, home, allowedGitRoots: [tmp], now });
  assert.equal(undone.ok, true);
  assert.equal(fs.readFileSync(qlPath, "utf8"), origQl, "two-commit apply game file restored");
  assert.equal(fs.readFileSync(csvPath, "utf8"), origCsv, "two-commit apply sheet restored");
});

test("vault-fresh-base: finished old review branch produces no false three_way warnings; Apply, Undo, and Apply again land on fresh main", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "vfb-base");
  const liveDir = path.join(tmp, "vfb-live");
  const home = path.join(tmp, "vfb-home");
  const { work } = makeStubGameRepo(path.join(tmp, "vfb-repo"));

  // Create old finished review branch with stale text (mark added then cleared).
  const oldBranch = "storybook/review-2026-11-27";
  const oldWt = path.join(tmp, "vfb-old-wt");
  git(work, "worktree", "add", "-b", oldBranch, oldWt, "origin/main");
  const oldCsvPath = path.join(oldWt, "docs/review/text_review.csv");
  const oldOrigCsv = fs.readFileSync(oldCsvPath, "utf8");
  fs.writeFileSync(oldCsvPath, oldOrigCsv.replace("Bring thirty coils of dry salt rope to the slipway.", "Month-old line."));
  git(oldWt, "add", "docs/review/text_review.csv");
  git(oldWt, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "old stale baseline");
  const oldHead = git(oldWt, "rev-parse", "HEAD").trim();

  // Move origin/main ahead on an unrelated file.
  fs.writeFileSync(path.join(work, "README.md"), "fresh main\n");
  git(work, "add", "README.md");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "fresh main");
  git(work, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");

  writeVault(baseDir, FIXTURE_FILES);
  writeVault(liveDir, {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "Fresh vault edit."),
  });
  seedVaultBaseline("harbor", baseDir, { home });
  const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" }, now: new Date("2026-12-26T12:00:00Z") };

  // No false three_way conflict! Compares with origin/main.
  const st0 = await getVaultStatus("harbor", o);
  assert.equal(st0.conflicts.length, 0, "no false both-sides-changed warning from stale finished branch");
  assert.equal(st0.ready.length, 1);
  assert.equal(st0.gameRef, "origin/main");
  assert.match(st0.compareSummary, /Latest game/);

  const payload = (st) => ({
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: st.ready[0].beforeHash, afterHash: st.ready[0].afterHash } },
  });

  // Apply -> Undo -> Apply again.
  const app1 = await applyVaultChanges("harbor", payload(st0), o);
  assert.equal(app1.ok, true);
  assert.equal(app1.branch, "storybook/review-2026-12-26");
  assert.equal(git(work, "rev-parse", oldBranch).trim(), oldHead, "old review branch untouched");

  const undo1 = await undoVaultApply("harbor", { repoPath: work, home, allowedGitRoots: [tmp], now: o.now });
  assert.equal(undo1.ok, true);

  const st1 = await getVaultStatus("harbor", o);
  assert.equal(st1.conflicts.length, 0);
  assert.equal(st1.ready.length, 1);
  const app2 = await applyVaultChanges("harbor", payload(st1), o);
  assert.equal(app2.ok, true);
  const finalQl = JSON.parse(git(work, "show", `${app2.branch}:data/questlines.json`));
  assert.equal(finalQl.questlines.bram.steps[0].story, "Fresh vault edit.");
});

test("M1/M2/L5: vault keeps stale marks after Apply/Undo, skips squash-merged branch, and excludes unrelated staged files", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "m125-base");
  const liveDir = path.join(tmp, "m125-live");
  const home = path.join(tmp, "m125-home");
  const wtRoot = path.join(tmp, "m125-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "m125-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  // Old 11-27 branch was squash-merged into main, then main edited the same file later.
  const bOld = "storybook/review-2026-11-27";
  const oldWt = path.join(wtRoot, "old-11-27");
  git(work, "worktree", "add", "-b", bOld, oldWt, "origin/main");
  fs.writeFileSync(path.join(oldWt, "README.md"), "old edit\n");
  git(oldWt, "add", "README.md");
  git(oldWt, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "old branch readme edit");
  git(work, "merge", "--squash", bOld);
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "squash old branch");
  fs.writeFileSync(path.join(work, "README.md"), "later main readme edit\n");
  git(work, "add", "README.md");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "later main edit");
  git(work, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");

  // 12-20 branch has a stale mark on bram.wary (row text will change on main).
  const bPrev = "storybook/review-2026-12-20";
  const prevWt = path.join(wtRoot, "old-12-20");
  git(work, "worktree", "add", "-b", bPrev, prevWt, "origin/main");
  const prevCsv = fs.readFileSync(path.join(prevWt, "docs/review/text_review.csv"), "utf8");
  fs.writeFileSync(
    path.join(prevWt, "docs/review/text_review.csv"),
    prevCsv.replace(",STORY-TODO,,,\n", ",NEEDS-REWRITE,old note,,\n"),
  );
  // Make sure the marked row is bram_1's sibling or wary row by marking the exact row via applyMarks.
  const M = await import("../server/storybook/marks.mjs");
  const { header, records } = M.splitRecords(prevCsv);
  const waryRow = records.map((r) => M.toObj(header, r.cells)).find((r) => r.id === "traders.bram.lines.wary");
  assert.ok(waryRow, "wary row found");
  const marked = M.applyMarks(prevCsv, [{
    target: { file: waryRow.file, data_path: waryRow.data_path, where_seen: waryRow.where_seen, line: waryRow.line, seen: M.csvUnsafe(waryRow.current_text) },
    action: "redo",
    note: "check tone",
  }]);
  fs.writeFileSync(path.join(prevWt, "docs/review/text_review.csv"), marked.text);
  git(prevWt, "add", "docs/review/text_review.csv");
  git(prevWt, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "12-20 mark");

  // Advance main on bram.wary so the 12-20 mark becomes stale.
  const mainCsv = fs.readFileSync(path.join(work, "docs/review/text_review.csv"), "utf8");
  fs.writeFileSync(path.join(work, "docs/review/text_review.csv"), mainCsv.replace(M.csvUnsafe(waryRow.current_text), "Newer wary line."));
  git(work, "add", "docs/review/text_review.csv");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "main edits wary");
  git(work, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");

  writeVault(baseDir, FIXTURE_FILES);
  writeVault(liveDir, {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "Twenty coils at dawn."),
  });
  seedVaultBaseline("harbor", baseDir, { home });
  const o = { repoPath: work, home, allowedGitRoots: [tmp], vaultConfig: { transport: "local", path: liveDir, format: "export-v1" }, now: new Date("2026-12-26T12:00:00Z"), marksOpts: { managedPath: mp } };

  const st0 = await getVaultStatus("harbor", o);
  assert.equal(st0.staleMarks.length, 1);
  assert.equal(st0.staleMarks[0].note, "check tone");
  assert.equal(st0.gameRef, "origin/main", "squash-merged 11-27 skipped, comparing with origin/main");

  const payload = (st) => ({
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: st.ready[0].beforeHash, afterHash: st.ready[0].afterHash } },
  });
  const app1 = await applyVaultChanges("harbor", payload(st0), o);
  assert.equal(app1.ok, true);

  // M1: stale mark stays visible after Apply!
  const st1 = await getVaultStatus("harbor", o);
  assert.equal(st1.staleMarks.length, 1, "stale mark remains visible after Apply");
  assert.equal(st1.staleMarks[0].note, "check tone");

  // L5: Undo, stage an unrelated file on the review worktree, Apply again -> unrelated file stays out of commit!
  await undoVaultApply("harbor", { repoPath: work, home, allowedGitRoots: [tmp], now: o.now });
  const st2 = await getVaultStatus("harbor", o);
  assert.equal(st2.staleMarks.length, 1, "stale mark remains visible after Undo");
  const todayWt = mp(work, app1.branch);
  fs.writeFileSync(path.join(todayWt, "unrelated-staged.txt"), "keep out\n");
  git(todayWt, "add", "unrelated-staged.txt");
  const app2 = await applyVaultChanges("harbor", payload(st2), o);
  const committed = git(todayWt, "diff-tree", "--no-commit-id", "--name-only", "-r", app2.committed).split("\n").filter(Boolean);
  assert.equal(committed.includes("unrelated-staged.txt"), false, "unrelated staged file excluded from Apply commit");
  assert.equal(git(todayWt, "show", ":unrelated-staged.txt").trim(), "keep out", "unrelated staged file stays staged");
});

test("baseline-advance: Apply -> Undo keeps baseline; Apply -> unmerged keeps baseline; Apply -> squash merge -> main change clears false conflict; new owner edit stays real conflict; older state file works", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "ba-base");
  const liveDir = path.join(tmp, "ba-live");
  const home = path.join(tmp, "ba-home");
  const wtRoot = path.join(tmp, "ba-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "ba-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  const A = "Bring thirty coils of dry salt rope to the slipway.";
  const B = "Bring twenty coils at dawn.";
  const C = "Bring forty coils to the north pier.";
  const D = "Bring ten dry coils to Bram himself.";

  writeVault(baseDir, FIXTURE_FILES);
  const vaultWith = (line) => ({
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"].replace(A, line),
  });
  writeVault(liveDir, vaultWith(B));
  seedVaultBaseline("harbor", baseDir, { home });

  const baseOpts = {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };
  const statePath = path.join(home, "storybook", "harbor", "vault-state.json");
  const readBramBase = () => JSON.parse(fs.readFileSync(statePath, "utf8")).files["Characters/Traders/Bram.md"].blocks.bram_1.text;

  // Verify older state file (no pendingApplied key) works without migration.
  assert.equal("pendingApplied" in JSON.parse(fs.readFileSync(statePath, "utf8")), false);
  const stOld = await getVaultStatus("harbor", { ...baseOpts, now: new Date("2026-12-26T10:00:00Z") });
  assert.equal(stOld.ready.length, 1);
  assert.equal(stOld.conflicts.length, 0);

  // 1. Apply A -> B, then Undo -> baseline must NOT move!
  const appUndo = await applyVaultChanges("harbor", {
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: stOld.ready[0].beforeHash, afterHash: stOld.ready[0].afterHash } },
  }, { ...baseOpts, now: new Date("2026-12-26T10:05:00Z") });
  assert.equal(appUndo.ok, true);
  assert.equal(readBramBase(), A, "Apply on review branch does NOT move baseline before merge");
  await undoVaultApply("harbor", { repoPath: work, home, allowedGitRoots: [tmp], now: new Date("2026-12-26T10:06:00Z") });
  assert.equal(readBramBase(), A, "Undo does NOT move baseline");
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).pendingApplied.length, 0, "Undo removes pendingApplied entry");

  // 2. Apply A -> B again (stays unmerged on review branch) -> baseline must stay A!
  const stBefore = await getVaultStatus("harbor", { ...baseOpts, now: new Date("2026-12-26T10:10:00Z") });
  const app1 = await applyVaultChanges("harbor", {
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: stBefore.ready[0].beforeHash, afterHash: stBefore.ready[0].afterHash } },
  }, { ...baseOpts, now: new Date("2026-12-26T10:11:00Z") });
  assert.equal(app1.ok, true);
  await getVaultStatus("harbor", { ...baseOpts, now: new Date("2026-12-26T10:12:00Z") });
  assert.equal(readBramBase(), A, "unmerged review branch does NOT move baseline");

  // 3. Squash-merge review branch into main (B lands in main), then main changes B -> C BEFORE owner refreshes!
  //    Also verify the owner's vault file is NEVER modified by VS.
  git(work, "merge", "--squash", app1.branch);
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "squash apply B");
  const qlC = JSON.parse(fs.readFileSync(path.join(work, "data/questlines.json"), "utf8"));
  qlC.questlines.bram.steps[0].story = C;
  fs.writeFileSync(path.join(work, "data/questlines.json"), JSON.stringify(qlC, null, 2) + "\n", "utf8");
  const csvC = fs.readFileSync(path.join(work, "docs/review/text_review.csv"), "utf8").replace(B, C);
  fs.writeFileSync(path.join(work, "docs/review/text_review.csv"), csvC, "utf8");
  git(work, "add", "data/questlines.json", "docs/review/text_review.csv");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "main replaces B with C");
  git(work, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");

  const stAfterMainC = await getVaultStatus("harbor", { ...baseOpts, now: new Date("2026-12-26T10:20:00Z") });
  assert.equal(readBramBase(), B, "landed text B becomes the line's baseline even when C followed before refresh");
  assert.equal(stAfterMainC.conflicts.length, 0, "untouched vault note after landed B + later main C is NOT a conflict");
  assert.equal(stAfterMainC.ready.length, 0);
  assert.ok(
    fs.readFileSync(path.join(liveDir, "Characters/Traders/Bram.md"), "utf8").includes(B),
    "owner's vault file was never written to",
  );

  // 4. Owner edits the line again to D after B landed -> REAL three_way conflict against main's C!
  writeVault(liveDir, vaultWith(D));
  const stRealConflict = await getVaultStatus("harbor", { ...baseOpts, now: new Date("2026-12-26T10:25:00Z") });
  assert.equal(stRealConflict.conflicts.length, 1, "new owner edit after landing is still a real conflict");
  assert.equal(stRealConflict.conflicts[0].kind, "three_way");
  assert.equal(stRealConflict.conflicts[0].baseText, B);
  assert.equal(stRealConflict.conflicts[0].liveText, C);
  assert.equal(stRealConflict.conflicts[0].text, D);
});

test("M1 round 5: landed text found past 55+ later commits touching the same data file", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "m1-55-base");
  const liveDir = path.join(tmp, "m1-55-live");
  const home = path.join(tmp, "m1-55-home");
  const wtRoot = path.join(tmp, "m1-55-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "m1-55-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  const A = "Bring thirty coils of dry salt rope to the slipway.";
  const B = "Bring twenty coils at dawn.";
  const C = "Bring forty coils to the north pier.";

  writeVault(baseDir, FIXTURE_FILES);
  const vaultWith = (line) => ({
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"].replace(A, line),
  });
  writeVault(liveDir, vaultWith(B));
  seedVaultBaseline("harbor", baseDir, { home });
  const baseOpts = {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };
  const statePath = path.join(home, "storybook", "harbor", "vault-state.json");
  const readBramBase = () => JSON.parse(fs.readFileSync(statePath, "utf8")).files["Characters/Traders/Bram.md"].blocks.bram_1.text;

  const st0 = await getVaultStatus("harbor", { ...baseOpts, now: new Date("2026-12-26T10:00:00Z") });
  const app = await applyVaultChanges("harbor", {
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: st0.ready[0].beforeHash, afterHash: st0.ready[0].afterHash } },
  }, { ...baseOpts, now: new Date("2026-12-26T10:05:00Z") });

  // Squash-merge B into main, then make 58 later commits touching data/questlines.json ending in C.
  git(work, "merge", "--squash", app.branch);
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "squash apply B");
  const qlPath = path.join(work, "data/questlines.json");
  const csvPath = path.join(work, "docs/review/text_review.csv");
  const baseQl = JSON.parse(fs.readFileSync(qlPath, "utf8"));
  for (let i = 1; i <= 58; i++) {
    const nextText = i === 58 ? C : `Intermediate revision ${i} on the pier.`;
    baseQl.questlines.bram.steps[0].story = nextText;
    fs.writeFileSync(qlPath, JSON.stringify(baseQl, null, 2) + "\n", "utf8");
    const prevCsv = fs.readFileSync(csvPath, "utf8");
    const targetPrev = i === 1 ? B : `Intermediate revision ${i - 1} on the pier.`;
    fs.writeFileSync(csvPath, prevCsv.replace(targetPrev, nextText), "utf8");
    git(work, "add", "data/questlines.json", "docs/review/text_review.csv");
    git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", `later edit ${i}`);
  }
  git(work, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");

  const stAfter = await getVaultStatus("harbor", { ...baseOpts, now: new Date("2026-12-26T11:00:00Z") });
  assert.equal(readBramBase(), B, "landed text B must be found even after 58 later commits touching the file");
  assert.equal(stAfter.conflicts.length, 0, "untouched vault note after 58 later commits must not show a false conflict");
  assert.equal(stAfter.ready.length, 0);
});

test("M2 round 5: live-version state file (no pendingApplied) seeds once from lastApply and clears false conflict after squash-merge + later game change", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "m2-legacy-base");
  const liveDir = path.join(tmp, "m2-legacy-live");
  const home = path.join(tmp, "m2-legacy-home");
  const wtRoot = path.join(tmp, "m2-legacy-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "m2-legacy-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  const A = "Bring thirty coils of dry salt rope to the slipway.";
  const B = "Bring twenty coils at dawn.";
  const C = "Bring forty coils to the north pier.";
  const D = "Bring ten dry coils to Bram himself.";

  writeVault(baseDir, FIXTURE_FILES);
  const vaultWith = (line) => ({
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"].replace(A, line),
  });
  writeVault(liveDir, vaultWith(B));
  seedVaultBaseline("harbor", baseDir, { home });
  const baseOpts = {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };
  const statePath = path.join(home, "storybook", "harbor", "vault-state.json");
  const readStateJson = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
  const writeStateJson = (s) => fs.writeFileSync(statePath, JSON.stringify(s, null, 2), "utf8");

  const st0 = await getVaultStatus("harbor", { ...baseOpts, now: new Date("2026-12-26T10:00:00Z") });
  const app = await applyVaultChanges("harbor", {
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: st0.ready[0].beforeHash, afterHash: st0.ready[0].afterHash } },
  }, { ...baseOpts, now: new Date("2026-12-26T10:05:00Z") });

  // Simulate a state file written by the live version (before pendingApplied existed).
  const liveState = readStateJson();
  delete liveState.pendingApplied;
  delete liveState.legacyLastApplySeededFor;
  writeStateJson(liveState);

  // Squash-merge B into main, then change B -> C before owner refreshes.
  git(work, "merge", "--squash", app.branch);
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "squash apply B");
  const qlC = JSON.parse(fs.readFileSync(path.join(work, "data/questlines.json"), "utf8"));
  qlC.questlines.bram.steps[0].story = C;
  fs.writeFileSync(path.join(work, "data/questlines.json"), JSON.stringify(qlC, null, 2) + "\n", "utf8");
  fs.writeFileSync(
    path.join(work, "docs/review/text_review.csv"),
    fs.readFileSync(path.join(work, "docs/review/text_review.csv"), "utf8").replace(B, C),
    "utf8",
  );
  git(work, "add", "data/questlines.json", "docs/review/text_review.csv");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "main replaces B with C");
  git(work, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");

  const st1 = await getVaultStatus("harbor", { ...baseOpts, now: new Date("2026-12-26T10:20:00Z") });
  assert.equal(st1.conflicts.length, 0, "legacy lastApply seeded once clears false conflict");
  assert.equal(st1.ready.length, 0);
  const afterState = readStateJson();
  assert.equal(afterState.files["Characters/Traders/Bram.md"].blocks.bram_1.text, B);
  assert.equal(afterState.legacyLastApplySeededFor, app.afterHead);
  assert.ok(fs.readFileSync(path.join(liveDir, "Characters/Traders/Bram.md"), "utf8").includes(B));

  // New owner edit D after seeding is still a real three_way conflict against C.
  writeVault(liveDir, vaultWith(D));
  const st2 = await getVaultStatus("harbor", { ...baseOpts, now: new Date("2026-12-26T10:25:00Z") });
  assert.equal(st2.conflicts.length, 1);
  assert.equal(st2.conflicts[0].kind, "three_way");
  assert.equal(st2.conflicts[0].baseText, B);
  assert.equal(st2.conflicts[0].liveText, C);
  assert.equal(st2.conflicts[0].text, D);
});

test("M2 round 5: Keep what the game says now settles a conflict across reads without losing the owner's vault note", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "m2-keep-base");
  const liveDir = path.join(tmp, "m2-keep-live");
  const home = path.join(tmp, "m2-keep-home");
  const { work } = makeStubGameRepo(path.join(tmp, "m2-keep-repo"));

  const A = "Bring thirty coils of dry salt rope to the slipway.";
  const B = "Owner note kept in vault.";
  const C = "Game line changed later.";
  const D = "Owner edits note again.";
  const E = "Game changes line again.";

  writeVault(baseDir, FIXTURE_FILES);
  const vaultWith = (line) => ({
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"].replace(A, line),
  });
  writeVault(liveDir, vaultWith(B));
  seedVaultBaseline("harbor", baseDir, { home });

  // Main changes A -> C (older apply that can't be seeded -> real 3-way conflict).
  const qlC = JSON.parse(fs.readFileSync(path.join(work, "data/questlines.json"), "utf8"));
  qlC.questlines.bram.steps[0].story = C;
  fs.writeFileSync(path.join(work, "data/questlines.json"), JSON.stringify(qlC, null, 2) + "\n", "utf8");
  fs.writeFileSync(
    path.join(work, "docs/review/text_review.csv"),
    fs.readFileSync(path.join(work, "docs/review/text_review.csv"), "utf8").replace(A, C),
    "utf8",
  );
  git(work, "add", "data/questlines.json", "docs/review/text_review.csv");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "main edits line");
  git(work, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");

  const opts = {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
  };
  const st0 = await getVaultStatus("harbor", opts);
  assert.equal(st0.conflicts.length, 1);
  const c0 = st0.conflicts[0];

  // Missing/stale hash refused.
  await assert.rejects(
    () => applyVaultChanges("harbor", {
      picks: { [c0.id]: { action: "keep-game", baseHash: c0.baseHash, liveHash: "stale", textHash: c0.textHash } },
    }, opts),
    (err) => err?.status === 409,
  );

  // Choosing "Keep what the game says now" settles the conflict without creating a branch or touching the vault.
  const settled = await applyVaultChanges("harbor", {
    picks: { [c0.id]: { action: "keep-game", baseHash: c0.baseHash, liveHash: c0.liveHash, textHash: c0.textHash } },
  }, opts);
  assert.equal(settled.ok, true);
  assert.equal(settled.settledCount, 1);
  assert.equal(git(work, "branch", "--list", "storybook/review-*").trim(), "", "no review branch created for keep-game only");
  assert.ok(fs.readFileSync(path.join(liveDir, "Characters/Traders/Bram.md"), "utf8").includes(B), "owner note untouched in vault");

  // Next read: conflict does NOT return!
  const st1 = await getVaultStatus("harbor", opts);
  assert.equal(st1.conflicts.length, 0, "keep-game must stay settled on the next read");

  // If owner edits their vault note to D, the conflict reappears!
  writeVault(liveDir, vaultWith(D));
  const st2 = await getVaultStatus("harbor", opts);
  assert.equal(st2.conflicts.length, 1, "new owner edit reopens settled conflict");
  assert.equal(st2.conflicts[0].text, D);

  // Revert owner note to B (still matches keptGame) -> settled again; then game changes to E -> reopens!
  writeVault(liveDir, vaultWith(B));
  assert.equal((await getVaultStatus("harbor", opts)).conflicts.length, 0);
  qlC.questlines.bram.steps[0].story = E;
  fs.writeFileSync(path.join(work, "data/questlines.json"), JSON.stringify(qlC, null, 2) + "\n", "utf8");
  fs.writeFileSync(
    path.join(work, "docs/review/text_review.csv"),
    fs.readFileSync(path.join(work, "docs/review/text_review.csv"), "utf8").replace(C, E),
    "utf8",
  );
  git(work, "add", "data/questlines.json", "docs/review/text_review.csv");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "main edits line to E");
  git(work, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");
  const st3 = await getVaultStatus("harbor", opts);
  assert.equal(st3.conflicts.length, 1, "later game change reopens settled conflict");
  assert.equal(st3.conflicts[0].liveText, E);
});

test("L2 round 5: unlanded pendingApplied entries cache checkedMainSha and drop safely when already at baseline", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "l2-cache-base");
  const liveDir = path.join(tmp, "l2-cache-live");
  const home = path.join(tmp, "l2-cache-home");
  const wtRoot = path.join(tmp, "l2-cache-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "l2-cache-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  const A = "Bring thirty coils of dry salt rope to the slipway.";
  const B = "Unmerged vault text.";
  writeVault(baseDir, FIXTURE_FILES);
  writeVault(liveDir, {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"].replace(A, B),
  });
  seedVaultBaseline("harbor", baseDir, { home });
  const opts = {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };
  const statePath = path.join(home, "storybook", "harbor", "vault-state.json");
  const readStateJson = () => JSON.parse(fs.readFileSync(statePath, "utf8"));

  const st0 = await getVaultStatus("harbor", opts);
  await applyVaultChanges("harbor", {
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: st0.ready[0].beforeHash, afterHash: st0.ready[0].afterHash } },
  }, opts);

  // Advance main with an unrelated commit so pendingApplied entry is checked and confirmed not landed.
  fs.writeFileSync(path.join(work, "unrelated.txt"), "hi\n", "utf8");
  git(work, "add", "unrelated.txt");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "unrelated");
  git(work, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");
  const mainSha = git(work, "rev-parse", "origin/main").trim();

  await getVaultStatus("harbor", opts);
  const stAfter = readStateJson();
  assert.equal(stAfter.pendingApplied.length, 1);
  assert.equal(stAfter.pendingApplied[0].checkedMainSha, mainSha, "negative result cached per mainSha");

  // Re-add a dummy entry whose hash already matches baseline + one missing ID -> both safely dropped on next read.
  const baseBlock = stAfter.files["Characters/Traders/Bram.md"].blocks.bram_1;
  stAfter.pendingApplied.push(
    { id: "bram_1", file: "data/questlines.json", dataPath: ["questlines", "bram", "steps", 0, "story"], text: baseBlock.text, hash: baseBlock.hash },
    { id: "no_such_id", file: "data/questlines.json", dataPath: ["x"], text: "y", hash: "abc" },
  );
  fs.writeFileSync(statePath, JSON.stringify(stAfter, null, 2), "utf8");
  await getVaultStatus("harbor", opts);
  const stDropped = readStateJson();
  assert.equal(stDropped.pendingApplied.length, 1, "already-at-baseline and missing-id entries safely dropped");
  assert.equal(stDropped.pendingApplied[0].text, B);
});

test("H1 round 5: unrelated-history old branch warns on vault status without locking out reads or Apply", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "h1-vault-base");
  const liveDir = path.join(tmp, "h1-vault-live");
  const home = path.join(tmp, "h1-vault-home");
  const wtRoot = path.join(tmp, "h1-vault-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "h1-vault-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  git(work, "checkout", "-q", "--orphan", "storybook/review-2026-01-01");
  git(work, "rm", "-rf", "-q", ".");
  fs.writeFileSync(path.join(work, "orphan.txt"), "unrelated\n", "utf8");
  git(work, "add", "orphan.txt");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "orphan");
  git(work, "checkout", "-q", "main");

  writeVault(baseDir, FIXTURE_FILES);
  writeVault(liveDir, {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "Fresh edit despite orphan branch."),
  });
  seedVaultBaseline("harbor", baseDir, { home });
  const opts = {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };

  const st = await getVaultStatus("harbor", opts);
  assert.equal(st.ready.length, 1);
  assert.ok(st.warnings.some((w) => w.includes("storybook/review-2026-01-01")),
    `expected vault warning naming orphan branch, got: ${JSON.stringify(st.warnings)}`);

  const app = await applyVaultChanges("harbor", {
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: st.ready[0].beforeHash, afterHash: st.ready[0].afterHash } },
  }, opts);
  assert.equal(app.ok, true);
});

test("H1 round 6: old broken branch with uncommitted edit does not block getVaultStatus or vault Apply and preserves edit byte-for-byte", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "h1r6-vault-base");
  const liveDir = path.join(tmp, "h1r6-vault-live");
  const home = path.join(tmp, "h1r6-vault-home");
  const wtRoot = path.join(tmp, "h1r6-vault-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "h1r6-vault-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  const oldBranch = "storybook/review-2026-01-04";
  const oldWt = path.resolve(mp(work, oldBranch));
  git(work, "worktree", "add", "-b", oldBranch, oldWt, "main");
  const sheetPath = path.join(oldWt, "docs/review/text_review.csv");
  const origSheet = fs.readFileSync(sheetPath, "utf8");
  fs.writeFileSync(sheetPath, origSheet.replace("OWNER-OK", "NEEDS-REWRITE") + "\n# local-unsaved\n", "utf8");
  const editBytesBefore = fs.readFileSync(sheetPath);
  const treeSha = git(oldWt, "rev-parse", "HEAD^{tree}").trim();
  const orphanSha = git(oldWt, "commit-tree", treeSha, "-m", "unrelated root").trim();
  git(oldWt, "reset", "--soft", orphanSha);

  writeVault(baseDir, FIXTURE_FILES);
  writeVault(liveDir, {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "Fresh edit despite dirty broken old branch."),
  });
  seedVaultBaseline("harbor", baseDir, { home });
  const now = new Date("2026-12-26T12:00:00Z");
  const opts = {
    repoPath: work,
    home,
    now,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };

  const st = await getVaultStatus("harbor", opts);
  assert.equal(st.ready.length, 1);
  const warn = st.warnings.find((w) => w.includes(oldBranch));
  assert.ok(warn, `expected warning naming ${oldBranch}, got: ${JSON.stringify(st.warnings)}`);
  assert.ok(warn.includes(oldWt), `expected full folder path ${oldWt} in warning: ${warn}`);
  assert.match(warn, /unsaved edits/i);
  assert.match(warn, /notes and applied lines are not shown here/i);

  const app = await applyVaultChanges("harbor", {
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: st.ready[0].beforeHash, afterHash: st.ready[0].afterHash } },
  }, opts);
  assert.equal(app.ok, true);
  assert.equal(app.branch, "storybook/review-2026-12-26");
  assert.deepEqual(fs.readFileSync(sheetPath), editBytesBefore, "uncommitted edit must remain byte for byte");
});

test("M1 round 6: broken today branch allows applying twice in a day on sibling -r02 and reuses it", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "m1r6-vault-base");
  const liveDir = path.join(tmp, "m1r6-vault-live");
  const home = path.join(tmp, "m1r6-vault-home");
  const wtRoot = path.join(tmp, "m1r6-vault-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "m1r6-vault-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  const todayBranch = "storybook/review-2026-12-26";
  git(work, "checkout", "-q", "--orphan", todayBranch);
  git(work, "rm", "-rf", "-q", ".");
  fs.writeFileSync(path.join(work, "orphan.txt"), "today orphan\n", "utf8");
  git(work, "add", "orphan.txt");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "today orphan");
  git(work, "checkout", "-q", "main");

  writeVault(baseDir, FIXTURE_FILES);
  const edited1 = {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "First edit on sibling branch."),
  };
  writeVault(liveDir, edited1);
  seedVaultBaseline("harbor", baseDir, { home });
  const now = new Date("2026-12-26T12:00:00Z");
  const opts = {
    repoPath: work,
    home,
    now,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };

  const st1 = await getVaultStatus("harbor", opts);
  const w1 = st1.warnings.find((w) => w.includes(todayBranch));
  assert.ok(w1 && !/\bold\b/i.test(w1) && !/unsaved edits/i.test(w1), `bad warning: ${w1}`);
  const app1 = await applyVaultChanges("harbor", {
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: st1.ready[0].beforeHash, afterHash: st1.ready[0].afterHash } },
  }, opts);
  assert.equal(app1.ok, true);
  assert.equal(app1.branch, `${todayBranch}-r02`);

  const edited2 = {
    ...edited1,
    "Characters/Traders/Bram.md": edited1["Characters/Traders/Bram.md"]
      .replace("Count the red lanterns along the breakwater before fog rolls in.", "Second edit reuses sibling branch."),
  };
  writeVault(liveDir, edited2);
  const st2 = await getVaultStatus("harbor", opts);
  const w2 = st2.warnings.find((w) => w.includes(todayBranch));
  assert.ok(w2 && !/\bold\b/i.test(w2) && !/unsaved edits/i.test(w2), `bad warning on second status: ${w2}`);
  const app2 = await applyVaultChanges("harbor", {
    ids: ["bram_2"],
    expected: { bram_2: { beforeHash: st2.ready[0].beforeHash, afterHash: st2.ready[0].afterHash } },
  }, opts);
  assert.equal(app2.ok, true);
  assert.equal(app2.branch, `${todayBranch}-r02`);

  const branches = git(work, "for-each-ref", "--format=%(refname:short)", "refs/heads/storybook/review-2026-12-26*").trim().split("\n").sort();
  assert.deepEqual(branches, [todayBranch, `${todayBranch}-r02`]);
});

test("L2 round 6: count-neutral landing in same file is detected as landed (not false three_way)", async () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const baseDir = path.join(tmp, "l2r6-vault-base");
  const liveDir = path.join(tmp, "l2r6-vault-live");
  const home = path.join(tmp, "l2r6-vault-home");
  const wtRoot = path.join(tmp, "l2r6-vault-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "l2r6-vault-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  const movedText = "Coils of dry salt rope wait by the dock.";
  // Seed another field in data/questlines.json with the exact same text so moving it to bram_1 is count-neutral.
  const qlPath = path.join(work, "data/questlines.json");
  const origJson = JSON.parse(fs.readFileSync(qlPath, "utf8"));
  origJson.other_slot = movedText;
  fs.writeFileSync(qlPath, JSON.stringify(origJson, null, 2) + "\n", "utf8");
  git(work, "add", "data/questlines.json");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "add duplicate elsewhere");
  git(work, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");

  writeVault(baseDir, FIXTURE_FILES);
  const edited = {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", movedText),
  };
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });
  const opts = {
    repoPath: work,
    home,
    now: new Date("2026-12-26T12:00:00Z"),
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };
  const st1 = await getVaultStatus("harbor", opts);
  assert.equal(st1.ready.length, 1);
  const app1 = await applyVaultChanges("harbor", {
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: st1.ready[0].beforeHash, afterHash: st1.ready[0].afterHash } },
  }, opts);
  assert.equal(app1.ok, true);

  // Commit C: count-neutral move (add movedText to bram_1 AND remove it from other_slot in same commit).
  const csvPath = path.join(work, "docs/review/text_review.csv");
  const cJson = JSON.parse(fs.readFileSync(qlPath, "utf8"));
  cJson.questlines.bram.steps[0].story = movedText;
  delete cJson.other_slot;
  fs.writeFileSync(qlPath, JSON.stringify(cJson, null, 2) + "\n", "utf8");
  fs.writeFileSync(csvPath, fs.readFileSync(csvPath, "utf8").replace("Bring thirty coils of dry salt rope to the slipway.", movedText), "utf8");
  git(work, "add", "data/questlines.json", "docs/review/text_review.csv");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "count-neutral move");

  // Commit D: later change bram_1 to newer text.
  const dJson = JSON.parse(fs.readFileSync(qlPath, "utf8"));
  dJson.questlines.bram.steps[0].story = "Newer slipway order from harbor master.";
  fs.writeFileSync(qlPath, JSON.stringify(dJson, null, 2) + "\n", "utf8");
  fs.writeFileSync(csvPath, fs.readFileSync(csvPath, "utf8").replace(movedText, "Newer slipway order from harbor master."), "utf8");
  git(work, "add", "data/questlines.json", "docs/review/text_review.csv");
  git(work, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "later change");
  git(work, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");

  const statePath = path.join(home, "storybook", "harbor", "vault-state.json");
  const stAfter = await getVaultStatus("harbor", opts);
  const bramBase = JSON.parse(fs.readFileSync(statePath, "utf8")).files["Characters/Traders/Bram.md"].blocks.bram_1.text;
  assert.equal(bramBase, movedText, "count-neutral landed text must advance the baseline");
  assert.equal(stAfter.conflicts.length, 0, `count-neutral landed text must not show as false conflict: ${JSON.stringify(stAfter.conflicts)}`);
});

test("M1 (Bug893): interleaved Apply during getVaultStatus refresh is preserved (lastApply + pendingApplied)", async () => {
  const baseDir = path.join(tmp, "m1b893-vault-base");
  const liveDir = path.join(tmp, "m1b893-vault-live");
  const home = path.join(tmp, "m1b893-vault-home");
  const wtRoot = path.join(tmp, "m1b893-vault-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "m1b893-vault-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  writeVault(baseDir, FIXTURE_FILES);
  const edited = {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "Interleaved apply edit."),
  };
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });
  const opts = {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };

  // Seed initial status so we have exact beforeHash/afterHash for Apply.
  const st0 = await getVaultStatus("harbor", { ...opts, now: new Date("2026-12-26T12:00:00Z") });
  assert.equal(st0.ready.length, 1);

  let releaseRefresh;
  let refreshStarted;
  const startedP = new Promise((resolve) => { refreshStarted = resolve; });
  const gateP = new Promise((resolve) => { releaseRefresh = resolve; });
  const pauseReadVault = async (cfg, o) => {
    refreshStarted();
    await gateP;
    return readLocalVault(cfg.path, o);
  };

  const refreshTime = new Date("2026-12-26T12:05:00Z");
  const refreshP = getVaultStatus("harbor", { ...opts, now: refreshTime, readVaultFn: pauseReadVault });
  await startedP;

  // Apply finishes while the refresh is paused mid-flight.
  const applyTime = new Date("2026-12-26T12:04:00Z");
  const applied = await applyVaultChanges("harbor", {
    ids: ["bram_1"],
    expected: { bram_1: { beforeHash: st0.ready[0].beforeHash, afterHash: st0.ready[0].afterHash } },
  }, { ...opts, now: applyTime });
  assert.equal(applied.ok, true);

  const statePath = path.join(home, "storybook", "harbor", "vault-state.json");
  const afterApplyState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(afterApplyState.lastApply.afterHead, applied.afterHead);
  assert.equal(afterApplyState.pendingApplied.length, 1);

  // Now let the earlier refresh complete; it must merge rather than overwrite Apply metadata.
  releaseRefresh();
  const stAfter = await refreshP;

  const afterRefreshState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.deepEqual(afterRefreshState.lastApply, afterApplyState.lastApply, "refresh must not overwrite interleaved lastApply");
  assert.deepEqual(afterRefreshState.pendingApplied, afterApplyState.pendingApplied, "refresh must not overwrite interleaved pendingApplied");
  assert.equal(afterRefreshState.lastReadAt, refreshTime.toISOString(), "refresh must still update lastReadAt");
  assert.equal(afterRefreshState.lastReachableAt, refreshTime.toISOString(), "refresh must still update lastReachableAt");
  assert.equal(stAfter.lastApply?.afterHead, applied.afterHead, "refresh return value must reflect interleaved lastApply");
});

test("M1 (rn-5ddc3c2da362): Apply interleaved after refresh HEAD read keeps Undo available without false committed-after", async () => {
  const baseDir = path.join(tmp, "m1rn5ddc-vault-base");
  const liveDir = path.join(tmp, "m1rn5ddc-vault-live");
  const home = path.join(tmp, "m1rn5ddc-vault-home");
  const wtRoot = path.join(tmp, "m1rn5ddc-vault-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "m1rn5ddc-vault-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  writeVault(baseDir, FIXTURE_FILES);
  const edited = {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "Post-HEAD-read apply edit."),
  };
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });
  const opts = {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };

  const st0 = await getVaultStatus("harbor", { ...opts, now: new Date("2026-12-26T12:00:00Z") });
  assert.equal(st0.ready.length, 1);

  let applied = null;
  let staleSha = null;
  const applyTime = new Date("2026-12-26T12:04:00Z");
  const refreshTime = new Date("2026-12-26T12:05:00Z");
  const stAfter = await getVaultStatus("harbor", {
    ...opts,
    now: refreshTime,
    afterSheetReadFn: async (sheet) => {
      staleSha = sheet.sha;
      applied = await applyVaultChanges("harbor", {
        ids: ["bram_1"],
        expected: { bram_1: { beforeHash: st0.ready[0].beforeHash, afterHash: st0.ready[0].afterHash } },
      }, { ...opts, now: applyTime });
    },
  });

  assert.equal(applied?.ok, true);
  assert.notEqual(staleSha, applied.afterHead, "refresh must have read an older HEAD before Apply landed");
  const statePath = path.join(home, "storybook", "harbor", "vault-state.json");
  const afterRefreshState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(afterRefreshState.lastApply?.afterHead, applied.afterHead);
  assert.equal(stAfter.lastApply?.afterHead, applied.afterHead, "refresh response must keep newer lastApply");
  assert.equal(stAfter.lastApply?.canUndo, true, "Undo must remain available when Apply landed after refresh read HEAD");
  assert.equal(stAfter.lastApply?.undoUnavailableReason, null, "must not falsely report committed-after for interleaved Apply");
});

test("M1 (rn-3adb85176c76): transient git error on second HEAD read keeps defined canUndo from stored Apply", async () => {
  const baseDir = path.join(tmp, "m1rn3a-vault-base");
  const liveDir = path.join(tmp, "m1rn3a-vault-live");
  const home = path.join(tmp, "m1rn3a-vault-home");
  const wtRoot = path.join(tmp, "m1rn3a-vault-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "m1rn3a-vault-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  writeVault(baseDir, FIXTURE_FILES);
  const edited = {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "Git error during second HEAD read."),
  };
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });
  const opts = {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };

  const st0 = await getVaultStatus("harbor", { ...opts, now: new Date("2026-12-26T12:00:00Z") });
  assert.equal(st0.ready.length, 1);

  let applied = null;
  let freshReadCalls = 0;
  const stAfter = await getVaultStatus("harbor", {
    ...opts,
    now: new Date("2026-12-26T12:05:00Z"),
    afterSheetReadFn: async () => {
      applied = await applyVaultChanges("harbor", {
        ids: ["bram_1"],
        expected: { bram_1: { beforeHash: st0.ready[0].beforeHash, afterHash: st0.ready[0].afterHash } },
      }, { ...opts, now: new Date("2026-12-26T12:04:00Z") });
    },
    readFreshSheetFn: async () => {
      freshReadCalls += 1;
      throw new Error("fatal: simulated transient git failure");
    },
  });

  assert.equal(applied?.ok, true);
  assert.equal(freshReadCalls, 1, "injected git error must have fired during the second HEAD read");
  assert.equal(stAfter.lastApply?.afterHead, applied.afterHead);
  assert.equal(typeof stAfter.lastApply?.canUndo, "boolean", "canUndo must never be undefined on HEAD read error");
  assert.equal(stAfter.lastApply?.canUndo, true, "canUndo must keep stored Apply undo state on transient git error");
  assert.equal(stAfter.lastApply?.undoUnavailableReason, null);
});

test("M2 (rn-3adb85176c76): Undo completing between reads returns undoneAt without false committed-after", async () => {
  const baseDir = path.join(tmp, "m2rn3a-vault-base");
  const liveDir = path.join(tmp, "m2rn3a-vault-live");
  const home = path.join(tmp, "m2rn3a-vault-home");
  const wtRoot = path.join(tmp, "m2rn3a-vault-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "m2rn3a-vault-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  writeVault(baseDir, FIXTURE_FILES);
  const edited = {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "Undo between refresh reads."),
  };
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });
  const opts = {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };

  const st0 = await getVaultStatus("harbor", { ...opts, now: new Date("2026-12-26T12:00:00Z") });
  assert.equal(st0.ready.length, 1);

  let applied = null;
  let undone = null;
  let attempts = 0;
  const stAfter = await getVaultStatus("harbor", {
    ...opts,
    now: new Date("2026-12-26T12:05:00Z"),
    afterSheetReadFn: async () => {
      applied = await applyVaultChanges("harbor", {
        ids: ["bram_1"],
        expected: { bram_1: { beforeHash: st0.ready[0].beforeHash, afterHash: st0.ready[0].afterHash } },
      }, { ...opts, now: new Date("2026-12-26T12:04:00Z") });
    },
    beforeFreshSheetReadFn: async (attempt) => {
      attempts += 1;
      if (attempt === 0) {
        undone = await undoVaultApply("harbor", { ...opts, now: new Date("2026-12-26T12:04:30Z") });
      }
    },
  });

  assert.equal(applied?.ok, true);
  assert.equal(undone?.ok, true);
  assert.equal(attempts, 1, "terminal undone record should not trigger extra retry");
  const statePath = path.join(home, "storybook", "harbor", "vault-state.json");
  const afterRefreshState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.ok(afterRefreshState.lastApply?.undoneAt, "disk state must record undoneAt");
  assert.equal(stAfter.lastApply?.undoneAt, afterRefreshState.lastApply.undoneAt, "refresh response must return fresh undoneAt from disk");
  assert.equal(stAfter.lastApply?.canUndo, false);
  assert.equal(stAfter.lastApply?.undoUnavailableReason, null, "must not report committed-after when Undo completed between reads");
});

test("M2 (rn-3adb85176c76): Apply changing across reads retries once and unsettled record returns stored undo state", async () => {
  const baseDir = path.join(tmp, "m2unsettled-vault-base");
  const liveDir = path.join(tmp, "m2unsettled-vault-live");
  const home = path.join(tmp, "m2unsettled-vault-home");
  const wtRoot = path.join(tmp, "m2unsettled-vault-wt");
  fs.mkdirSync(wtRoot, { recursive: true });
  const { work } = makeStubGameRepo(path.join(tmp, "m2unsettled-vault-repo"));
  const mp = (repo, b) => path.join(wtRoot, b.replace(/[^A-Za-z0-9._-]/g, "-"));

  writeVault(baseDir, FIXTURE_FILES);
  const edited = {
    ...FIXTURE_FILES,
    "Characters/Traders/Bram.md": FIXTURE_FILES["Characters/Traders/Bram.md"]
      .replace("Bring thirty coils of dry salt rope to the slipway.", "Unsettled interleaved Apply."),
  };
  writeVault(liveDir, edited);
  seedVaultBaseline("harbor", baseDir, { home });
  const opts = {
    repoPath: work,
    home,
    allowedGitRoots: [tmp],
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
    marksOpts: { managedPath: mp },
  };

  const st0 = await getVaultStatus("harbor", { ...opts, now: new Date("2026-12-26T12:00:00Z") });
  assert.equal(st0.ready.length, 1);

  const statePath = path.join(home, "storybook", "harbor", "vault-state.json");
  let applied = null;
  let attempts = 0;
  const sha1 = "1111111111111111111111111111111111111111";
  const sha2 = "2222222222222222222222222222222222222222";
  const stAfter = await getVaultStatus("harbor", {
    ...opts,
    now: new Date("2026-12-26T12:05:00Z"),
    afterSheetReadFn: async () => {
      applied = await applyVaultChanges("harbor", {
        ids: ["bram_1"],
        expected: { bram_1: { beforeHash: st0.ready[0].beforeHash, afterHash: st0.ready[0].afterHash } },
      }, { ...opts, now: new Date("2026-12-26T12:04:00Z") });
    },
    beforeFreshSheetReadFn: async (attempt) => {
      attempts += 1;
      const cur = JSON.parse(fs.readFileSync(statePath, "utf8"));
      const nextSha = attempt === 0 ? sha1 : sha2;
      fs.writeFileSync(statePath, JSON.stringify({
        ...cur,
        lastApply: { ...cur.lastApply, afterHead: nextSha, committed: nextSha, undoneAt: null },
      }, null, 2));
    },
  });

  assert.equal(applied?.ok, true);
  assert.equal(attempts, 2, "must retry once when stored Apply changes between reads");
  assert.equal(stAfter.lastApply?.afterHead, sha2, "must return the latest stored record");
  assert.equal(stAfter.lastApply?.canUndo, true, "unsettled record must return stored undo state");
  assert.equal(stAfter.lastApply?.undoUnavailableReason, null, "unsettled record must never report committed-after");
});

async function vaultRaceFixture(name) {
  const baseDir = path.join(tmp, `${name}-base`);
  const liveDir = path.join(tmp, `${name}-live`);
  const home = path.join(tmp, `${name}-home`);
  const { work } = makeStubGameRepo(path.join(tmp, `${name}-repo`));
  const page = "Characters/Traders/Bram.md";
  const edited = {
    ...FIXTURE_FILES,
    [page]: FIXTURE_FILES[page].replace("Bring thirty coils of dry salt rope to the slipway.", "Bring six dry coils to the dock."),
  };
  writeVault(baseDir, FIXTURE_FILES);
  writeVault(liveDir, edited);
  const now = new Date("2026-12-26T12:00:00Z");
  seedVaultBaseline("harbor", baseDir, { home, now });
  const opts = {
    home, repoPath: work, allowedGitRoots: [tmp], now,
    vaultConfig: { transport: "local", path: liveDir, format: "export-v1" },
  };
  const dir = path.join(home, "storybook", "harbor");
  const statePath = path.join(dir, "vault-state.json");
  const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
  const apply = async () => {
    const { ready: [row] } = await getVaultStatus("harbor", opts);
    return applyVaultChanges("harbor", {
      ids: [row.id],
      expected: { [row.id]: { beforeHash: row.beforeHash, afterHash: row.afterHash } },
    }, opts);
  };
  return { opts, dir, statePath, readState, liveDir, page, edited, apply };
}

test("idea-3985 M1: refresh checks a mismatched HEAD again when the Apply record is still being published", async () => {
  const { opts, statePath, readState, apply } = await vaultRaceFixture("3985-m1");
  const applied = await apply();
  const complete = readState();
  // Git already has the new Apply commit while the state file still has the preceding record.
  fs.writeFileSync(statePath, JSON.stringify({
    ...complete,
    lastApply: { ...complete.lastApply, afterHead: applied.beforeHead },
  }));
  const status = await getVaultStatus("harbor", {
    ...opts,
    beforeFreshSheetReadFn: () => fs.writeFileSync(statePath, JSON.stringify(complete)),
  });
  assert.equal(status.lastApply.afterHead, applied.afterHead);
  assert.equal(status.lastApply.canUndo, true);
  assert.equal(status.lastApply.undoUnavailableReason, null);
});

test("idea-3985 L1: Undo preserves a refresh completed while it waits for the review lock", async () => {
  const { opts, readState, liveDir, page, edited, apply } = await vaultRaceFixture("3985-l1");
  await apply();
  writeVault(liveDir, { ...edited, [page]: edited[page].replace("six dry coils", "seven dry coils") });
  const later = new Date("2026-12-26T12:05:00Z");
  let undo;
  const refreshed = await locked(opts.repoPath, async () => {
    undo = undoVaultApply("harbor", opts);
    await getVaultStatus("harbor", { ...opts, now: later });
    return readState();
  });
  assert.equal((await undo).ok, true);
  const state = readState();
  assert.equal(refreshed.lastReadAt, later.toISOString());
  assert.equal(refreshed.lastSnapshotAt, later.toISOString());
  for (const field of ["lastReadAt", "lastReachableAt", "lastSnapshotAt", "lastSnapshotHash"]) {
    assert.equal(state[field], refreshed[field], field);
  }
  assert.deepEqual(state.pendingApplied, []);
  await assert.rejects(() => undoVaultApply("harbor", opts), /no vault apply to undo/i);
});

test("idea-3985 L2: a refresh overlapping a same-time re-seed uses the new baseline and preserves its snapshot", async () => {
  const { opts, dir, readState, page, edited } = await vaultRaceFixture("3985-l2");
  const seedDir = path.join(tmp, "3985-l2-reseed");
  // Only a baseline-equal edit should disappear from the diff. A distinct seed page identifies the cache.
  const reseeded = { ...edited, "Start here.md": "# Replacement baseline\n" };
  writeVault(seedDir, reseeded);
  let seed;
  const status = await getVaultStatus("harbor", {
    ...opts,
    afterSheetReadFn: () => { seed = seedVaultBaseline("harbor", seedDir, opts); },
  });
  assert.ok(!status.ready.some(({ id }) => id === "bram_1"), "diff must use the new baseline");
  assert.equal(status.lastReadAt, null, "the discarded refresh must leave the seed's read timestamp alone");
  assert.equal(fs.readFileSync(path.join(dir, "vault-cache", "Start here.md"), "utf8"), reseeded["Start here.md"]);
  const history = path.join(dir, "vault-history");
  assert.ok(seed.historySha);
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: history, encoding: "utf8" }).trim(), seed.historySha);
  assert.equal(readState().files[page].fileHash, parseVaultFiles(reseeded).files[page].fileHash);
});

test("idea-3985 L3: an older refresh finishing last leaves newer refresh timestamps and cache intact", async () => {
  const { opts, dir, readState, liveDir, page, edited } = await vaultRaceFixture("3985-l3");
  const later = new Date("2026-12-26T12:05:00Z");
  const newer = { ...edited, [page]: edited[page].replace("six dry coils", "eight dry coils") };
  const status = await getVaultStatus("harbor", {
    ...opts,
    afterSheetReadFn: async () => {
      writeVault(liveDir, newer);
      await getVaultStatus("harbor", { ...opts, now: later });
    },
  });
  assert.equal(readState().lastReadAt, later.toISOString());
  assert.equal(readState().lastReachableAt, later.toISOString());
  assert.equal(readState().lastSnapshotAt, later.toISOString());
  assert.equal(status.lastReadAt, later.toISOString());
  assert.match(status.ready.find(({ id }) => id === "bram_1")?.text ?? "", /eight dry coils/);
  assert.equal(fs.readFileSync(path.join(dir, "vault-cache", page), "utf8"), newer[page]);
});
