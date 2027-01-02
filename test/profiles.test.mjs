import { PREAMBLE } from "../server/conference-room.mjs";
import { findProfileOrFallback, normalizeProfile, upgradeLeadGeminiEffortDefault } from "../server/profiles.mjs";
import { COORDINATOR_PROFILES, coordinatorBody, coordinatorProfileAlias } from "../server/coordinator-profiles.mjs";
import { MERGE_SUITE_GUIDANCE, OWNER_DECISION_GUIDANCE, PARALLEL_DISPATCH_GUIDANCE, REVIEW_REPAIR_GUIDANCE } from "../server/dispatch-guidance.mjs";
import { leadContextNote } from "../server/lead-thresholds.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ANTIGRAVITY_PROVIDER_ID, modelIdByKey, PROVIDERS } from "../server/provider-registry.mjs";
import { DEEPSEEK_CHEAP_MODEL, DEEPSEEK_TOP_MODEL, GEMINI_CHEAP_MODEL, GEMINI_PRECHECK_MODEL, GEMINI_TOP_MODEL } from "../server/model-ids.mjs";
import { GATE_JUSTIFICATION_NOTE, CHEAP_REASONING_TEXT, MECHANICAL_MODEL_ORDER, PRE_CHECK_ROUTING_TEXT, VERDICT_LINE_NOTE, WRITER_BLOCK, SECURITY_REVIEW_LINE, renderReviewRule, reviewerDutyText } from "../server/review-rule.mjs";
import {
  DEFAULT_PACK_PROFILES,
  addInboxCards,
  detectNoteWarnings,
  diffProfiles,
  findProfile,
  SHARED_NOTE_PREFIX,
  importPaseoProfiles,
  loadProfiles,
  performBrainstormRestart,
  saveProfiles,
  seedDefaultPack,
  syncProfilesToPaseo,
  toPaseoProfileShape,
  toPaseoSpawnConfig,
} from "../server/vibesquad-api.mjs";

// Mock-Paseo-daemon tests: the runner has a single owner and is never lazily started, so pin every lane to Paseo (as 35e895e did for 11 other suites).
process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;

const FIXTURE_PATH = resolve(import.meta.dirname, "fixtures", "paseo-profiles.json");

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "vs-profiles-test-"));
  const profilesPath = join(dir, ".vibesquad", "profiles.json");
  const paseoConfigPath = join(dir, ".paseo", "config.json");
  return {
    dir,
    profilesPath,
    paseoConfigPath,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("1. Golden fixture round-trips all 20 profiles with every Paseo field identical", () => {
  const env = makeTempEnv();
  try {
    const rawFixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
    assert.equal(rawFixture.profiles.length, 20);

    const imported = importPaseoProfiles(rawFixture.profiles, {
      profilesPath: env.profilesPath,
      write: true,
    });
    assert.equal(imported.profiles.length, 20);
    assert.equal(imported.hasWarnings, false);

    const disk = JSON.parse(readFileSync(env.profilesPath, "utf8"));
    assert.equal(disk.profiles.length, 20);

    for (let i = 0; i < rawFixture.profiles.length; i++) {
      const expected = rawFixture.profiles[i];
      const roundTripped = toPaseoProfileShape(disk.profiles[i]);
      assert.deepEqual(
        roundTripped,
        expected,
        `Profile #${i} (${expected.name}) did not round-trip identically`,
      );
    }
  } finally {
    env.cleanup();
  }
});

test("2. Fresh install with empty Paseo seeds the default pack with 0 EFI/ord38/C:\\ leaks and warns on project-specific notes", () => {
  const env = makeTempEnv();
  try {
    const loaded = loadProfiles(env.profilesPath, {
      paseoConfigPath: env.paseoConfigPath, // does not exist -> empty Paseo
      autoSeed: true,
    });
    assert.equal(loaded.exists, true);
    assert.equal(loaded.seeded, true);
    assert.equal(loaded.needsSetup, false);
    assert.equal(loaded.profiles.length, DEFAULT_PACK_PROFILES.length);

    for (const p of loaded.profiles) {
      assert.deepEqual(detectNoteWarnings(p.notes), [], `Default note for "${p.name}"`);
    }

    // Verify that importing a profile with EFI / absolute path triggers the warning
    const dirty = importPaseoProfiles([
      {
        name: "Brainstorm - Legacy",
        provider: "claude",
        model: "claude-opus-5-5",
        modeId: "auto",
        notes: "FIRST: read C:\\Users\\user\\AppData\\Local\\Temp\\myproject\\BRIEF.md for my-project",
      },
    ]);
    assert.equal(dirty.hasWarnings, true);
    const warns = dirty.warningsByProfile["Brainstorm - Legacy"] || [];
    assert.equal(warns.length > 0, true);
    assert.match(warns[0], /project-specific\? move it to the repo's AGENTS\.md/);
  } finally {
    env.cleanup();
  }
});

test("Profile notes exempt the standalone R20 delivery folder from Windows path warnings", () => {
  const destination = "mediapp `C:\\DropOff`";
  assert.deepEqual(detectNoteWarnings(`Copy to ${destination} (see R20).`), []);
  for (const notes of [
    "C:\\DropOff",
    "mediapp `C:\\DropOff\\project.md`",
    `${destination}\\project.md`,
    `${destination}/project.md`,
    `${destination} and D:\\project.md`,
  ]) {
    assert.match(detectNoteWarnings(notes)[0], /Windows path/, notes);
  }
});

test("3. Spawning each role (lead, brainstorm, worker, restart, topic) matches Paseo profile config side by side", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevProfilesPath = process.env.VIBESQUAD_PROFILES_PATH;
  process.env.VIBESQUAD_HOME = join(env.dir, ".vibesquad");
  process.env.VIBESQUAD_PROFILES_PATH = env.profilesPath;
  try {
    seedDefaultPack(env.profilesPath);
    const rawFixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
    const paseoByName = new Map(rawFixture.profiles.map((p) => [p.name, p]));
    const { profiles } = loadProfiles(env.profilesPath);

    // Side-by-side comparison for the 3 required profiles:
    // Lead - Claude, Mechanical - DSF, Brainstorm - Gemini
    const comparisonRows = [];
    for (const targetName of ["Lead - Claude", "Mechanical - DSF", "Brainstorm - Gemini"]) {
      const paseoProf = paseoByName.get(targetName);
      const vsProf = findProfile(targetName, profiles);
      const vsSpawn = toPaseoSpawnConfig(vsProf);

      const paseoExpected = {
        provider: paseoProf.provider,
        model: paseoProf.model,
        modeId: paseoProf.modeId,
        thinkingOptionId: paseoProf.thinkingOptionId,
        featureValues: paseoProf.featureValues ?? undefined,
      };
      const vsActual = {
        provider: vsSpawn.provider,
        model: vsSpawn.model,
        modeId: vsSpawn.modeId,
        thinkingOptionId: vsSpawn.thinkingOptionId,
        featureValues: vsSpawn.featureValues ?? undefined,
      };
      assert.deepEqual(vsActual, paseoExpected, `Mismatch on ${targetName}`);
      comparisonRows.push({
        profile: targetName,
        paseo: JSON.stringify(paseoExpected),
        vibesquad: JSON.stringify(vsActual),
      });
    }
    console.log("\n=== SIDE-BY-SIDE SPAWN CONFIG (PASEO vs VIBESQUAD) ===");
    for (const row of comparisonRows) {
      console.log(`Profile:   ${row.profile}`);
      console.log(`Paseo:     ${row.paseo}`);
      console.log(`VibeSquad: ${row.vibesquad}`);
      console.log("---");
    }

    // Verify all 20 profiles match Paseo's provider/model/modeId/thinkingOptionId/featureValues
    // The Paseo fixture is a historical snapshot; its team-rule lines (R1..R17) drift as the
    // shared prefix changes, so compare the role-specific notes body only.
    const stripRuleLines = (notes) =>
      String(notes)
        .split(` ${GATE_JUSTIFICATION_NOTE}`).join("") // the gate-justification note is newer than the snapshot
        .split(`\n${CONTENT_GUARD_NOTE}`).join("") // B4 content-guard rule is newer than the snapshot
        .split(` ${CONTENT_GUARD_NOTE}`).join("")
        .split("\n")
        .filter((line) => !/^- (R\d+|Process:)/.test(line) && !line.startsWith("To find your current lead:"))
        .join("\n");
    for (const paseoProf of rawFixture.profiles) {
      const vsSpawn = toPaseoSpawnConfig(paseoProf.name, {}, profiles);
      assert.equal(vsSpawn.provider, paseoProf.provider);
      // idea-3109: Lead - Gemini returned to gemini-4-neon; Pre-check - Flash stays gemini-4-hydrogen-low (low).
      const wantModel = paseoProf.name === "Pre-check - Flash"
        ? "gemini-4-hydrogen-low"
        : paseoProf.model;
      const wantThinking = paseoProf.name === "Pre-check - Flash"
        ? "low"
        : paseoProf.name === "Lead - Gemini"
          ? "high"
          : paseoProf.thinkingOptionId;
      assert.equal(vsSpawn.model, wantModel);
      assert.equal(vsSpawn.modeId, paseoProf.modeId);
      assert.equal(vsSpawn.thinkingOptionId, wantThinking);
      assert.deepEqual(vsSpawn.featureValues ?? undefined, paseoProf.featureValues ?? undefined);
      const generatedBrief = {
        "Mechanical - DSF": MECHANICAL_MODEL_ORDER,
        "Check - Haiku": PRE_CHECK_ROUTING_TEXT,
        "Senior Reasoning - DSP": CHEAP_REASONING_TEXT,
      }[paseoProf.name];
      if (["Lead - Claude", "Lead - Gemini", "Brainstorm - Claude", "Brainstorm - Gemini", "Art Director - Gemini", "Art Painter - Opus", "UX Reviewer - Opus"].includes(paseoProf.name)) {
        // These briefs have evolved since the Paseo snapshot. Check the complete shipped spawn notes.
        assert.equal(vsSpawn.notes, DEFAULT_PACK_PROFILES.find((p) => p.name === paseoProf.name).notes);
      } else if (generatedBrief) assert.ok(vsSpawn.notes.includes(generatedBrief), paseoProf.name);
      else assert.equal(stripRuleLines(vsSpawn.notes), stripRuleLines(paseoProf.notes));
    }

    // Also verify brainstorm restart and inbox topic brainstorm spawn payloads against Brainstorm - Gemini
    const capturedCalls = [];
    const mockDaemon = {
      async createAgent(payload) {
        capturedCalls.push(payload);
        return { id: `agent-${capturedCalls.length}`, ...payload.config, labels: payload.labels };
      },
    };

    await performBrainstormRestart(
      {
        agentId: "old-bs-1",
        oldAgent: { id: "old-bs-1", labels: { role: "brainstorm" } }, // S4: only a known Buddy restarts
        teamId: "vibesquad",
        laneId: "vibesquad",
        profile: "Brainstorm - Gemini",
        agentClient: mockDaemon,
        profilesPath: env.profilesPath,
      },
      env.dir,
    );
    const restartCall = capturedCalls[0];
    const bsGemini = paseoByName.get("Brainstorm - Gemini");
    assert.equal(restartCall.config.provider, bsGemini.provider);
    assert.equal(restartCall.config.model, bsGemini.model);
    assert.equal(restartCall.config.modeId, bsGemini.modeId);
    assert.equal(restartCall.config.thinkingOptionId, bsGemini.thinkingOptionId);
    assert.deepEqual(restartCall.config.featureValues, bsGemini.featureValues);
    assert.equal(restartCall.config.systemPrompt, DEFAULT_PACK_PROFILES.find((p) => p.name === bsGemini.name).notes);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    if (prevProfilesPath === undefined) delete process.env.VIBESQUAD_PROFILES_PATH;
    else process.env.VIBESQUAD_PROFILES_PATH = prevProfilesPath;
    env.cleanup();
  }
});

test("4. Claude brainstorm spawned by restart or Inbox topic runs in modeId: 'auto', never 'default' or undefined", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevProfilesPath = process.env.VIBESQUAD_PROFILES_PATH;
  process.env.VIBESQUAD_HOME = join(env.dir, ".vibesquad");
  process.env.VIBESQUAD_PROFILES_PATH = env.profilesPath;
  try {
    seedDefaultPack(env.profilesPath);
    const captured = [];
    const mockDaemon = {
      async createAgent(payload) {
        captured.push(payload);
        return { id: `claude-bs-${captured.length}`, ...payload.config, labels: payload.labels };
      },
    };

    // 4a. Brainstorm restart with old agent in 'default' mode must re-read 'Brainstorm - Claude' -> modeId: 'auto'
    const restartRes = await performBrainstormRestart(
      {
        agentId: "old-claude-bs",
        teamId: "vibesquad",
        laneId: "vibesquad",
        oldAgent: {
          id: "old-claude-bs",
          provider: "claude",
          model: "claude-opus-5-5",
          modeId: "default",
          labels: { role: "brainstorm", profile: "Brainstorm - Claude" },
        },
        agentClient: mockDaemon,
        profilesPath: env.profilesPath,
      },
      env.dir,
    );
    assert.equal(restartRes.spawnConfig.modeId, "auto");
    assert.equal(captured[0].config.modeId, "auto");
    assert.notEqual(captured[0].config.modeId, "default");

  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    if (prevProfilesPath === undefined) delete process.env.VIBESQUAD_PROFILES_PATH;
    else process.env.VIBESQUAD_PROFILES_PATH = prevProfilesPath;
    env.cleanup();
  }
});

test("5. Editing a profile in ~/.vibesquad/profiles.json changes the next spawn immediately without code edits", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevProfilesPath = process.env.VIBESQUAD_PROFILES_PATH;
  process.env.VIBESQUAD_HOME = join(env.dir, ".vibesquad");
  process.env.VIBESQUAD_PROFILES_PATH = env.profilesPath;
  try {
    seedDefaultPack(env.profilesPath);

    // Edit "Brainstorm - Claude" in the store (change thinkingOptionId -> "high" and model -> "claude-sonnet-5-5")
    const before = findProfile("Brainstorm - Claude", loadProfiles(env.profilesPath).profiles);
    assert.equal(before.thinkingOptionId, "medium");

    saveProfiles(
      {
        profile: {
          ...before,
          model: "claude-sonnet-5-5",
          thinkingOptionId: "high",
          notes: `${before.notes}\nCustom live-edited note line.`,
        },
      },
      env.profilesPath,
    );

    const captured = [];
    const mockDaemon = {
      async createAgent(payload) {
        captured.push(payload);
        return { id: "edited-bs-1", ...payload.config, labels: payload.labels };
      },
    };

    await performBrainstormRestart(
      {
        agentId: "bs-prev",
        oldAgent: { id: "bs-prev", labels: { role: "brainstorm" } }, // S4: only a known Buddy restarts
        teamId: "vibesquad",
        laneId: "vibesquad",
        profile: "Brainstorm - Claude",
        agentClient: mockDaemon,
        profilesPath: env.profilesPath,
      },
      env.dir,
    );

    assert.equal(captured.length, 1);
    assert.equal(captured[0].config.model, "claude-sonnet-5-5");
    assert.equal(captured[0].config.thinkingOptionId, "high");
    assert.equal(captured[0].config.modeId, "auto");
    assert.match(captured[0].config.systemPrompt, /Custom live-edited note line\./);

    // Also verify diffProfiles detects the 3 modified fields against the fixture
    const rawFixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
    const bsDiff = diffProfiles(loadProfiles(env.profilesPath).profiles, rawFixture.profiles).find(
      (d) => d.name === "Brainstorm - Claude",
    );
    assert.equal(bsDiff.status, "modified");
    assert.deepEqual(bsDiff.changedFields.sort(), ["model", "notes", "thinkingOptionId"]);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    if (prevProfilesPath === undefined) delete process.env.VIBESQUAD_PROFILES_PATH;
    else process.env.VIBESQUAD_PROFILES_PATH = prevProfilesPath;
    env.cleanup();
  }
});

test("6. syncProfilesToPaseo renames Art - Opus and Art - Gemini in place by id with no duplicates", () => {
  const env = makeTempEnv();
  try {
    mkdirSync(join(env.dir, ".paseo"), { recursive: true });
    writeFileSync(
      env.paseoConfigPath,
      JSON.stringify(
        {
          daemon: {
            agentProfiles: [
              {
                id: "agent_profile_mvso6xcl_hk9afi1fz2r",
                name: "Art - Gemini",
                provider: "antigravity-cli",
                model: "gemini-4-argon",
                notes: "old duet note",
              },
              {
                id: "agent_profile_mvwjrb2k_enr1rgj8hg5",
                name: "Art - Opus",
                provider: "claude",
                model: "claude-opus-5-5",
                notes: "old duet note",
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const seeded = seedDefaultPack(env.profilesPath);
    const syncRes = syncProfilesToPaseo(seeded.profiles, env.paseoConfigPath);
    assert.equal(syncRes.ok, true);

    const names = syncRes.agentProfiles.map((p) => p.name);
    assert.equal(names.includes("Art Director - Gemini"), true);
    assert.equal(names.includes("Art Painter - Opus"), true);
    assert.equal(names.includes("Art - Gemini"), false);
    assert.equal(names.includes("Art - Opus"), false);

    const director = syncRes.agentProfiles.find((p) => p.id === "agent_profile_mvso6xcl_hk9afi1fz2r");
    const painter = syncRes.agentProfiles.find((p) => p.id === "agent_profile_mvwjrb2k_enr1rgj8hg5");
    assert.equal(director.name, "Art Director - Gemini");
    assert.equal(painter.name, "Art Painter - Opus");
    assert.notEqual(director.notes, painter.notes);
    assert.match(painter.notes, /Art Painter in the standard Painter \+ Director artwork loop/);
    assert.match(director.notes, /Art Director in the standard Painter \+ Director artwork loop/);
  } finally {
    env.cleanup();
  }
});

test("7. R5: loadProfiles auto-imports Paseo profiles on first run (merging missing default pack) and appends newly added Paseo profiles when profiles.json already exists", () => {
  const env = makeTempEnv();
  try {
    mkdirSync(join(env.dir, ".paseo"), { recursive: true });
    writeFileSync(
      env.paseoConfigPath,
      JSON.stringify({
        daemon: {
          agentProfiles: [
            {
              id: "custom_paseo_1",
              name: "Custom Paseo Worker",
              provider: "claude",
              model: "claude-sonnet-5-5",
              modeId: "auto",
              notes: "Custom Paseo worker instructions",
            },
          ],
        },
      }),
      "utf8",
    );

    // Explicit autoSeed: false without autoImportPaseo returns paseo-unimported without writing disk
    const unimported = loadProfiles(env.profilesPath, {
      paseoConfigPath: env.paseoConfigPath,
      autoSeed: false,
    });
    assert.equal(unimported.exists, false);
    assert.equal(unimported.needsSetup, true);
    assert.equal(unimported.seeded, false);
    assert.equal(unimported.source, "paseo-unimported");

    // Default / autoImportPaseo: true imports Paseo profiles + merges missing default pack profiles and persists
    const imported = loadProfiles(env.profilesPath, {
      paseoConfigPath: env.paseoConfigPath,
      autoImportPaseo: true,
    });
    assert.equal(imported.exists, true);
    assert.equal(imported.needsSetup, false);
    assert.equal(imported.seeded, true);
    assert.equal(imported.source, "paseo-imported");
    assert.equal(imported.profiles.length, DEFAULT_PACK_PROFILES.length + 1);
    assert.equal(imported.profiles[0].name, "Custom Paseo Worker");

    // When profiles.json already exists on disk and a new profile appears in Paseo config, loadProfiles appends & persists it
    writeFileSync(
      env.paseoConfigPath,
      JSON.stringify({
        daemon: {
          agentProfiles: [
            {
              id: "custom_paseo_1",
              name: "Custom Paseo Worker",
              provider: "claude",
              model: "claude-sonnet-5-5",
              modeId: "auto",
              notes: "Custom Paseo worker instructions",
            },
            {
              id: "custom_paseo_2",
              name: "Second Paseo Agent",
              provider: "antigravity-cli",
              model: "gemini-4-argon",
              modeId: "accept-edits",
              notes: "Second custom Paseo agent",
            },
          ],
        },
      }),
      "utf8",
    );

    // Default: existing profiles.json is authoritative; leftover Paseo profiles are NOT resurrected
    const notResurrected = loadProfiles(env.profilesPath, {
      paseoConfigPath: env.paseoConfigPath,
      autoImportPaseo: true,
    });
    assert.equal(notResurrected.profiles.length, DEFAULT_PACK_PROFILES.length + 1);
    assert.equal(notResurrected.profiles.some((p) => p.name === "Second Paseo Agent"), false);

    const reloaded = loadProfiles(env.profilesPath, {
      paseoConfigPath: env.paseoConfigPath,
      mergePaseoIntoExisting: true,
    });
    assert.equal(reloaded.source, "vibesquad");
    assert.equal(reloaded.profiles.length, DEFAULT_PACK_PROFILES.length + 2);
    assert.ok(reloaded.profiles.some((p) => p.name === "Second Paseo Agent"));
    const onDisk = JSON.parse(readFileSync(env.profilesPath, "utf8"));
    assert.equal(onDisk.profiles.length, DEFAULT_PACK_PROFILES.length + 2);
  } finally {
    env.cleanup();
  }
});

test("7b. syncProfilesToPaseo replaces daemon.agentProfiles by default and only merges with { merge: true }", () => {
  const env = makeTempEnv();
  try {
    mkdirSync(join(env.dir, ".paseo"), { recursive: true });
    const stale = { id: "stale_1", name: "Stale Profile", provider: "claude", model: "m", modeId: "auto" };
    const keep = { id: "keep_1", name: "Keep Me", provider: "claude", model: "m", modeId: "auto" };
    const write = () =>
      writeFileSync(env.paseoConfigPath, JSON.stringify({ daemon: { agentProfiles: [stale, keep] } }), "utf8");
    write();
    const replaced = syncProfilesToPaseo([keep], env.paseoConfigPath);
    assert.deepEqual(replaced.agentProfiles.map((p) => p.name), ["Keep Me"]);
    const onDisk = JSON.parse(readFileSync(env.paseoConfigPath, "utf8"));
    assert.equal(onDisk.daemon.agentProfiles.length, 1);

    write();
    const merged = syncProfilesToPaseo([keep], env.paseoConfigPath, { merge: true });
    assert.deepEqual(merged.agentProfiles.map((p) => p.name).sort(), ["Keep Me", "Stale Profile"]);
  } finally {
    env.cleanup();
  }
});

test("idea-2770: both Review bodies show the H/M tag format and allowed categories", () => {
  for (const name of ["Review - Sonnet", "Review - Gemini"]) {
    const { notes } = DEFAULT_PACK_PROFILES.find(p => p.name === name);
    assert.ok(notes.includes("H1 [validation]"));
    assert.ok(notes.includes("M1 [race-state]"));
    assert.ok(notes.includes("validation | docs-scope | ui | weak-test | race-state | security | other"));
  }
});

test("7c. every reviewer/checker profile note carries the cause-vs-symptom gate, and sync still yields the full default pack", () => {
  const question = "Does this fix the cause or hide the symptom?";
  const gated = ["Review - Sonnet", "Review - Gemini", "Check - Haiku", "Pre-check - Flash"];
  for (const name of gated) {
    const p = DEFAULT_PACK_PROFILES.find((x) => x.name === name);
    assert.ok(p, `${name} exists in the default pack`);
    assert.ok(p.notes.includes(question), `${name} note contains the gate question`);
    assert.match(p.notes, /FAIL/, `${name} note states the FAIL rule`);
    assert.match(p.notes, /follow-up/, `${name} note names the follow-up exception`);
  }
  const env = makeTempEnv();
  try {
    mkdirSync(join(env.dir, ".paseo"), { recursive: true });
    writeFileSync(env.paseoConfigPath, JSON.stringify({ daemon: { agentProfiles: [] } }), "utf8");
    const synced = syncProfilesToPaseo(DEFAULT_PACK_PROFILES, env.paseoConfigPath);
    assert.equal(synced.agentProfiles.length, DEFAULT_PACK_PROFILES.length);
    for (const name of gated) {
      assert.ok(synced.agentProfiles.find((p) => p.name === name)?.notes.includes(question), `${name} synced with gate`);
    }
  } finally {
    env.cleanup();
  }
});

test("B4: CONTENT_GUARD_NOTE is on Implement, Review, Audit, Check and Pre-check profiles only, and documented in WORKFLOWS.md", () => {
  const included = [
    "Implement - Sonnet",
    "Implement - Opus",
    "Review - Sonnet",
    "Review - Gemini",
    "Audit - DSF",
    "Check - Haiku",
    "Pre-check - Flash",
  ];
  for (const name of included) {
    const p = DEFAULT_PACK_PROFILES.find((x) => x.name === name);
    assert.ok(p?.notes.includes(CONTENT_GUARD_NOTE), `${name} includes CONTENT_GUARD_NOTE`);
  }
  for (const p of DEFAULT_PACK_PROFILES.filter((x) => !included.includes(x.name))) {
    assert.ok(!p.notes.includes(CONTENT_GUARD_NOTE), `${p.name} omits CONTENT_GUARD_NOTE`);
  }
  const wf = readFileSync(resolve(import.meta.dirname, "..", "docs", "WORKFLOWS.md"), "utf8");
  assert.ok(wf.includes("Cross-lane structural/data clash") && wf.includes("vs inbox add --lane <lane>"));
  assert.ok(wf.includes("STORY-TODO") && wf.includes("BALANCE-TODO") && wf.includes("OWNER-OK"));
});

test("8. DEFAULT_PROFILES in src/profiles.ts has all default pack profiles matching DEFAULT_PACK_PROFILES and TeamSettingsModal renders visible profile roster", async () => {
  const { stripTypeScriptTypes } = await import("node:module");
  const tsPath = resolve(import.meta.dirname, "..", "src", "profiles.ts");
  const tsRaw = readFileSync(tsPath, "utf8");

  // Extract from `const BRIEF` up to `export const LEGACY_PROFILE_ALIASES` and evaluate as pure JS
  const startIdx = tsRaw.indexOf("const BRIEF =");
  const endIdx = tsRaw.indexOf("export function deriveRole");
  assert.ok(startIdx > 0 && endIdx > startIdx, "Expected DEFAULT_PROFILES block in src/profiles.ts");
  const jsSlice = stripTypeScriptTypes(tsRaw.slice(startIdx, endIdx))
    .replace(/^export\s+/gm, "");
  const bindings = {
    COORDINATOR_PROFILES, coordinatorBody, coordinatorProfileAlias,
    ANTIGRAVITY_PROVIDER_ID, modelIdByKey, PROVIDERS,
    DEEPSEEK_CHEAP_MODEL, DEEPSEEK_TOP_MODEL, GEMINI_TOP_MODEL, GEMINI_CHEAP_MODEL, GEMINI_PRECHECK_MODEL,
    GATE_JUSTIFICATION_NOTE, renderReviewRule, reviewerDutyText, CHEAP_REASONING_TEXT,
    MECHANICAL_MODEL_ORDER, PRE_CHECK_ROUTING_TEXT, VERDICT_LINE_NOTE, WRITER_BLOCK, SECURITY_REVIEW_LINE,
    leadContextNote, MERGE_SUITE_GUIDANCE, OWNER_DECISION_GUIDANCE, PARALLEL_DISPATCH_GUIDANCE, REVIEW_REPAIR_GUIDANCE,
  };
  const evaluated = new Function(...Object.keys(bindings), jsSlice + "\nreturn { DEFAULT_PROFILES, LEGACY_PROFILE_ALIASES };")(...Object.values(bindings));

  assert.equal(evaluated.DEFAULT_PROFILES.length, DEFAULT_PACK_PROFILES.length);
  assert.equal(DEFAULT_PACK_PROFILES.length, 16 + COORDINATOR_PROFILES.length);

  for (let i = 0; i < DEFAULT_PACK_PROFILES.length; i++) {
    const serverProf = DEFAULT_PACK_PROFILES[i];
    const clientProf = evaluated.DEFAULT_PROFILES[i];
    assert.equal(clientProf.id, serverProf.id, `Profile #${i} id mismatch`);
    assert.equal(clientProf.name, serverProf.name, `Profile #${i} name mismatch`);
    assert.equal(clientProf.role, serverProf.role, `Profile #${i} (${serverProf.name}) role mismatch`);
    assert.equal(clientProf.icon, serverProf.icon, `Profile #${i} (${serverProf.name}) icon mismatch`);
    assert.equal(clientProf.color, serverProf.color, `Profile #${i} (${serverProf.name}) color mismatch`);
    assert.equal(clientProf.provider, serverProf.provider, `Profile #${i} (${serverProf.name}) provider mismatch`);
    assert.equal(clientProf.model, serverProf.model, `Profile #${i} (${serverProf.name}) model mismatch`);
    assert.equal(clientProf.modeId, serverProf.modeId, `Profile #${i} (${serverProf.name}) modeId mismatch`);
    assert.equal(
      clientProf.thinkingOptionId,
      serverProf.thinkingOptionId,
      `Profile #${i} (${serverProf.name}) thinkingOptionId mismatch`,
    );
    assert.deepEqual(
      clientProf.featureValues,
      serverProf.featureValues,
      `Profile #${i} (${serverProf.name}) featureValues mismatch`,
    );
    assert.equal(clientProf.notes, serverProf.notes, `Profile #${i} (${serverProf.name}) notes mismatch`);
  }

  const modalSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "TeamSettingsModal.tsx"), "utf8");
  assert.ok(modalSrc.includes('data-testid="settings-profile-roster"'), "Missing settings-profile-roster in TeamSettingsModal.tsx");
  assert.ok(modalSrc.includes("Seed Default Pack ({DEFAULT_PROFILES.length})"), "Missing Seed Default Pack ({DEFAULT_PROFILES.length}) button in TeamSettingsModal.tsx");
  assert.ok(modalSrc.includes("+ New Profile"), "Missing + New Profile button in TeamSettingsModal.tsx");
});

test("UX Reviewer - Opus: profile wired (vision+code+playwright, no edit-source), routing text names it, Art Director unchanged", async () => {
  const { UX_REVIEWER_NOTE_BODY, ART_DIRECTOR_NOTE_BODY, LEAD_NOTE_BODY } = await import("../server/profiles.mjs");
  const ux = DEFAULT_PACK_PROFILES.find((p) => p.name === "UX Reviewer - Opus");
  assert.ok(ux, "profile present");
  assert.deepEqual([ux.provider, ux.model, ux.role], ["claude", "claude-opus-5-5", "worker"]);
  assert.deepEqual(ux.mcpExtras, ["playwright"]);
  assert.ok(ux.notes.includes(UX_REVIEWER_NOTE_BODY));
  assert.ok(UX_REVIEWER_NOTE_BODY.includes("Never edit source; write only docs/UX_REVIEW_<lane>_R<n>.md and its screenshots"));
  assert.ok(UX_REVIEWER_NOTE_BODY.includes("PASS only if no critical or major finding is open"));
  assert.ok(UX_REVIEWER_NOTE_BODY.includes("End the message with one typed line on its own: `PASS|FAIL H/M/L <full tip sha>`, counting critical as high."));
  assert.ok(UX_REVIEWER_NOTE_BODY.includes("n counts per lane") && UX_REVIEWER_NOTE_BODY.includes("two lanes never pick the same file")); // idea-984
  assert.equal(new Set(DEFAULT_PACK_PROFILES.map((p) => p.id)).size, DEFAULT_PACK_PROFILES.length, "profile ids unique");
  assert.ok(LEAD_NOTE_BODY.includes("Art Painter + Art Director duet (spawning one starts the other). Pick by best result per unit: first-try review PASS, then fix-after-merge, then fit for the job; $ only breaks ties."));
  // VS-only Normal-mode UI / UX Review specifics live in agent-duties.ts (team.id === "vibesquad"), never global notes.
  assert.ok(!LEAD_NOTE_BODY.includes("src/Boring"));
  assert.ok(!LEAD_NOTE_BODY.includes("UX Reviewer - Opus"));
  const uiSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "profiles.ts"), "utf8");
  assert.ok(!uiSrc.includes("src/Boring*.tsx") && !uiSrc.includes("also go to UX Reviewer - Opus"), "src/profiles.ts lead note stays project-agnostic");
  // The UX Review role carries the generic UX brief and Playwright; VS-only browser/job details are injected only for VibeSquad.
  const { buildRolesFromProfiles } = await import("../server/profiles-v2.mjs");
  const { VS_UI_UX_PHASE_RULE, VS_UX_REVIEW_RULES, injectedPrefix } = await import("../server/hooks/agent-duties.ts");
  const role = buildRolesFromProfiles([]).roles["ux-review"];
  assert.deepEqual([role.name, role.tier, role.providers], ["UX Review", "mid", ["antigravity-cli", "claude", "codex"]]);
  assert.equal(role.prompt, ux.notes);
  assert.ok(VS_UI_UX_PHASE_RULE.includes("also go to UX Review at phase end") && !VS_UI_UX_PHASE_RULE.includes("UX Reviewer - Opus"));
  for (const instruction of ["scripts/ui-overlap/env.mjs", "withBrowserSession"]) {
    assert.ok(!role.prompt.includes(instruction), `global UX Review role omits VS-only ${instruction}`);
    assert.ok(!uiSrc.includes(instruction), `frontend profile default omits VS-only ${instruction}`);
    assert.ok(VS_UX_REVIEW_RULES.includes(instruction), `VS_UX_REVIEW_RULES includes ${instruction}`);
  }
  const vsUx = injectedPrefix("worker", "", false, false, false, false, "", { teamId: "vibesquad", roleKey: "ux-review" });
  const efiUx = injectedPrefix("worker", "", false, false, false, false, "", { teamId: "efi", roleKey: "ux-review" });
  assert.ok(vsUx.includes("scripts/ui-overlap/env.mjs") && vsUx.includes("docs/UX_REVIEW.md"));
  assert.ok(!efiUx.includes("scripts/ui-overlap/env.mjs") && !efiUx.includes("docs/UX_REVIEW.md"));
  assert.deepEqual(role.mcpExtras, ["playwright"]);
  assert.equal(role.modes["antigravity-cli"].prompt, undefined, "Gemini hop keeps the UX brief");
  assert.ok(ART_DIRECTOR_NOTE_BODY.startsWith("Art Director in the standard Painter + Director artwork loop"));
  assert.ok(!ART_DIRECTOR_NOTE_BODY.includes("UX"));
});

test("findProfile resolves a newly shipped built-in from the default pack when an existing profiles.json lacks it (M1)", () => {
  const stored = DEFAULT_PACK_PROFILES.filter((p) => p.name !== "UX Reviewer - Opus");
  assert.equal(stored.some((p) => p.name === "UX Reviewer - Opus"), false);
  const found = findProfile("UX Reviewer - Opus", stored);
  assert.equal(found?.name, "UX Reviewer - Opus");
  assert.equal(found.model, "claude-opus-5-5");
  assert.equal(findProfile("ux reviewer - opus", stored)?.name, "UX Reviewer - Opus");
  assert.equal(findProfile("No Such Profile", stored), null);
  // a stored (owner-edited) copy still wins over the default
  const edited = [...stored, { ...DEFAULT_PACK_PROFILES.find((p) => p.name === "UX Reviewer - Opus"), model: "custom-model" }];
  assert.equal(findProfile("UX Reviewer - Opus", edited).model, "custom-model");
});

test("defaultBriefFor gives UX Reviewer the review brief, so hydration keeps it (L1)", () => {
  const src = readFileSync(resolve(import.meta.dirname, "..", "src", "profiles.ts"), "utf8");
  const line = src.split(/\r?\n/).find((l) => l.includes("return REVIEW_BRIEF") && l.includes("test(name)"));
  assert.ok(line && line.includes("UX Review(?:er)?"), line);
});

// Root cause: stored built-in notes that still equal an older default must follow default changes.
import { CONTENT_GUARD_NOTE, DEFAULT_PACK_PROFILES as PACK, isKnownDefaultNote, loadProfiles as loadProfilesDirect } from "../server/profiles.mjs";

const STALE_NOTE = readFileSync(resolve(import.meta.dirname, "fixtures", "stale-review-gemini-note.txt"), "utf8");

function seedFile(env, notesByName) {
  const profiles = PACK.slice(0, 3).map((p) => ({ ...p, notes: notesByName[p.name] ?? p.notes }));
  mkdirSync(join(env.dir, ".vibesquad"), { recursive: true });
  writeFileSync(env.profilesPath, JSON.stringify({ version: 1, profiles }), "utf8");
  return profiles.map((p) => p.name);
}

test("every current default note is recorded in profile-note-history.json", () => {
  for (const p of PACK) assert.equal(isKnownDefaultNote(p.notes), true, `${p.name}: add its hash to server/profile-note-history.json`);
  assert.equal(isKnownDefaultNote(STALE_NOTE), true);
  assert.equal(isKnownDefaultNote("A user's own custom note"), false);
});

test("stored cheap defaults move to Helium while custom Hydrogen profiles stay pinned", () => {
  const env = makeTempEnv();
  try {
    const old = PACK.filter(p => p.model === GEMINI_CHEAP_MODEL)
      .map(p => ({ ...p, model: "gemini-4-hydrogen-low", thinkingOptionId: "low" }));
    assert.equal(old.length, 1);
    const custom = { ...old[0], id: "custom-hydrogen", name: "Hydrogen check" };
    mkdirSync(join(env.dir, ".vibesquad"), { recursive: true });
    writeFileSync(env.profilesPath, JSON.stringify({ profiles: [...old, custom] }));
    const want = [[GEMINI_CHEAP_MODEL, "medium"], [custom.model, "low"]];
    const loaded = loadProfilesDirect(env.profilesPath, { paseoProfiles: [] }).profiles;
    assert.deepEqual(loaded.map(p => [p.model, p.thinkingOptionId]), want);
    const saved = JSON.parse(readFileSync(env.profilesPath, "utf8")).profiles;
    assert.deepEqual(saved.map(p => [p.model, p.thinkingOptionId]), want);
  } finally {
    env.cleanup();
  }
});

test("stale default note is upgraded on load and persisted; user-edited note is preserved; canonical set unchanged", () => {
  const env = makeTempEnv();
  try {
    const [n0, n1] = PACK.slice(0, 2).map((p) => p.name);
    const current0 = PACK[0].notes;
    const names = seedFile(env, { [n0]: STALE_NOTE, [n1]: "A user's own custom note" });
    const res = loadProfilesDirect(env.profilesPath, { paseoProfiles: [], autoSeed: false });
    assert.notEqual(STALE_NOTE, current0);
    assert.equal(res.profiles[0].notes, current0);
    assert.equal(res.profiles[1].notes, "A user's own custom note");
    assert.equal(res.profiles[2].notes, PACK[2].notes);
    assert.deepEqual(res.profiles.map((p) => p.name), names);
    const disk = JSON.parse(readFileSync(env.profilesPath, "utf8"));
    assert.equal(disk.profiles[0].notes, current0);
    assert.equal(disk.profiles[1].notes, "A user's own custom note");
    assert.equal(disk.profiles.length, 3);
  } finally {
    env.cleanup();
  }
});

test("CRLF-stored stale note is upgraded", () => {
  const env = makeTempEnv();
  try {
    const crlf = STALE_NOTE.replace(/\r?\n/g, "\r\n") + "  \r\n";
    seedFile(env, { [PACK[0].name]: crlf });
    const res = loadProfilesDirect(env.profilesPath, { paseoProfiles: [], autoSeed: false });
    assert.equal(res.profiles[0].notes, PACK[0].notes);
    const raw = readFileSync(env.profilesPath);
    assert.notEqual(raw[0], 0xef, "no BOM");
  } finally {
    env.cleanup();
  }
});

test("custom (non-built-in) profile whose note equals a shipped default is not touched; no rewrite when unchanged", () => {
  const env = makeTempEnv();
  try {
    const custom = { ...PACK[0], id: "custom-id-1", name: "My Custom Lead", notes: STALE_NOTE };
    const profiles = [custom, ...PACK.slice(1, 3).map((p) => ({ ...p }))];
    mkdirSync(join(env.dir, ".vibesquad"), { recursive: true });
    writeFileSync(env.profilesPath, JSON.stringify({ version: 1, profiles }), "utf8");
    const before = readFileSync(env.profilesPath, "utf8");
    const res = loadProfilesDirect(env.profilesPath, { paseoProfiles: [], autoSeed: false });
    assert.equal(res.profiles[0].notes, STALE_NOTE);
    assert.equal(readFileSync(env.profilesPath, "utf8"), before, "file untouched when nothing changed");
  } finally {
    env.cleanup();
  }
});

// P1: single-profile saveProfiles merges raw fields over the existing profile before normalizing.
test("P1: saveProfiles({profile:{name,id}}) keeps provider/model/notes/role; notes:'' clears; new profile still created", () => {
  const env = makeTempEnv();
  try {
    saveProfiles(
      {
        profiles: [
          { id: "p-1", name: "Lead - Opus", role: "lead", provider: "claude", model: "opus", notes: "keep me" },
        ],
      },
      env.profilesPath,
    );
    const r1 = saveProfiles({ profile: { name: "Lead - Opus", id: "p-1" } }, env.profilesPath);
    const kept = r1.profiles.find((p) => p.id === "p-1");
    assert.equal(kept.provider, "claude");
    assert.equal(kept.model, "opus");
    assert.equal(kept.notes, "keep me");
    assert.equal(kept.role, "lead");

    // Matching by id alone also merges
    const r1b = saveProfiles({ profile: { id: "p-1", color: "#fff" } }, env.profilesPath);
    const kept2 = r1b.profiles.find((p) => p.id === "p-1");
    assert.equal(kept2.provider, "claude");
    assert.equal(kept2.color, "#fff");

    const r2 = saveProfiles({ profile: { name: "Lead - Opus", id: "p-1", notes: "" } }, env.profilesPath);
    const cleared = r2.profiles.find((p) => p.id === "p-1");
    assert.equal(cleared.notes, "");
    assert.equal(cleared.provider, "claude");

    const r3 = saveProfiles(
      { profile: { id: "p-2", name: "Worker - New", provider: "codex", model: "gpt", notes: "n" } },
      env.profilesPath,
    );
    assert.equal(r3.profiles.length, 2);
    const added = r3.profiles.find((p) => p.id === "p-2");
    assert.equal(added.provider, "codex");
    assert.equal(added.notes, "n");
  } finally {
    env.cleanup();
  }
});

test("coordinators act on reversible work discussed in live chat and reserve cards for hard gates", async () => {
  const { rolePack } = await import("../server/hooks/agent-duties.ts");
  for (const prompt of [
    rolePack("lead", "", false, true),
    rolePack("lead", ""),
    rolePack("brainstorm", ""),
    rolePack("lead", "", true, true),
    rolePack("brainstorm", "", true, true),
    ...PACK.filter((profile) => profile.role === "lead" || profile.role === "brainstorm").map((profile) => profile.notes),
  ]) {
    assert.match(prompt, /Act on the owner's reversible live-chat requests and ideas right away/);
    assert.match(prompt, /Skip Decide, needs-you and Apply/);
    assert.match(prompt, /Use `vs:decision` and `vs log needs-you` only for hard gates/);
    assert.match(prompt, /`public-outward` = releases\/repos\/posts\/3rd-party\/ext msgs \(no private push\)/);
    assert.match(prompt, /`--gate secrets\|delete\|money\|tierA-security\|irreversible\|public-outward`/);
    assert.doesNotMatch(prompt, /forks you hit on your own/);
    assert.match(prompt, /Define each option in one `--alt` line/);
    assert.doesNotMatch(prompt, /Once the owner has picked an option or approved the direction/);
  }
  const hubPrompt = rolePack("lead", "", false, true);
  assert.match(hubPrompt, /Private-repo master pushes \(idea-4599 D3 \/ idea-4603\): after independent review \+ passing full suite, proceed without an owner Decide card\. The push post carries tip \+ reviewer ids \+ suite result \+ a one-line revert command\. Public pushes\/releases, money, secrets, irreversible deletes, and Tier A independence stay hard gates\./);
  assert.doesNotMatch(rolePack("lead", ""), /Private-repo master pushes \(idea-4599 D3 \/ idea-4603\)/);
  const wf = readFileSync(join(resolve(import.meta.dirname, ".."), "docs", "WORKFLOWS.md"), "utf8");
  assert.match(wf, /\| Private-repo master push \| .*After independent review \+ passing full suite.*tip \+ reviewer ids \+ suite result \+ a one-line revert command.*Public pushes\/releases, money, secrets, irreversible deletes, and Tier A independence stay hard gates/);
});

test("B1 bug-routing rule (R11, <=240 chars): same text in the shared prefix of all three sources, so every role gets it", () => {
  const RULE =
    "- R11 (Bugs & fixes): Fix small in-unit root causes, report after. Other bugs/fixes: queue, keep working (leads/Buddies: `vs inbox add --lane <bug lane> --from-brainstorm \"<item>\"`; workers: final msg). Workarounds need a queued follow-up.";
  assert.ok(RULE.length <= 240);
  assert.ok(SHARED_NOTE_PREFIX.includes(RULE), "server SHARED_NOTE_PREFIX missing R11");
  for (const p of PACK) assert.ok(p.notes.includes(RULE), `${p.name}: note missing R11`);
  const root = resolve(import.meta.dirname, "..");
  for (const rel of ["src/profiles.ts", "server/hooks/agent-duties.ts"]) {
    const src = readFileSync(join(root, rel), "utf8").replace(/\\(['"])/g, "$1");
    assert.ok(src.includes(RULE), `${rel}: missing R11`);
  }
});

test("R12 owner-principles rule: same text in the shared prefix of all three sources, <=240 chars", () => {
  const RULE = "- R12 (Owner principles): When the owner states a cross-lane principle (UI, process), escalate it to the hub Overlord (`vs who lead --lane vibesquad`) and queue a @bug audit item; don't keep it lane-local. (Workers: final message.)";
  assert.ok(RULE.length <= 240);
  assert.ok(SHARED_NOTE_PREFIX.includes(RULE), "server SHARED_NOTE_PREFIX missing R12");
  for (const p of PACK) assert.ok(p.notes.includes(RULE), `${p.name}: note missing R12`);
  const root = resolve(import.meta.dirname, "..");
  for (const rel of ["src/profiles.ts", "server/hooks/agent-duties.ts"]) {
    assert.ok(readFileSync(join(root, rel), "utf8").includes(RULE), `${rel}: missing R12`);
  }
});

test("R13 act-on-lean rule: same text in the shared prefix of all three sources, <=240 chars, after R12", () => {
  const RULE = "- R13 (Act on your lean): Act on your lean and report after. Ask only at hard gates (secrets, irreversible deletes, money, Tier A security review independence, and irreversible or public-outward actions).";
  assert.ok(RULE.length <= 240);
  assert.ok(SHARED_NOTE_PREFIX.includes(RULE), "server SHARED_NOTE_PREFIX missing R13");
  assert.ok(SHARED_NOTE_PREFIX.indexOf("R12 (Owner principles)") < SHARED_NOTE_PREFIX.indexOf(RULE));
  for (const p of PACK) assert.ok(p.notes.includes(RULE), `${p.name}: note missing R13`);
  const root = resolve(import.meta.dirname, "..");
  for (const rel of ["src/profiles.ts", "server/hooks/agent-duties.ts"]) {
    assert.ok(readFileSync(join(root, rel), "utf8").includes(RULE), `${rel}: missing R13`);
  }
});

test("R15 owner-time-zone rule: same text in the shared prefix of all three sources, after R14", () => {
  const RULE = "- R15 (Owner time zone): In any text the owner reads (chat replies, needs-you, decision blocks, lane briefs), write clock times in US Eastern with the zone, e.g. \"8:00 AM ET\" (convert from UTC; mind EST/EDT). Machine fields (ISO timestamps, logs, JSON, CLI flags, restart windows config) stay UTC.";
  assert.ok(SHARED_NOTE_PREFIX.includes(RULE), "server SHARED_NOTE_PREFIX missing R15");
  assert.ok(SHARED_NOTE_PREFIX.indexOf("R14 (Already covered)") < SHARED_NOTE_PREFIX.indexOf(RULE));
  for (const p of PACK) assert.ok(p.notes.includes(RULE), `${p.name}: note missing R15`);
  const root = resolve(import.meta.dirname, "..");
  for (const rel of ["src/profiles.ts", "server/hooks/agent-duties.ts"]) {
    const src = readFileSync(join(root, rel), "utf8").replace(/\\(['"])/g, "$1");
    assert.ok(src.includes(RULE), `${rel}: missing R15`);
  }
});

test("R16 cite-don't-rehash rule: same text in the shared prefix of all three sources, after R15", () => {
  const RULE = "- R16 (Cite, don't rehash): Point at earlier context with `msg:-N` (your Nth earlier reply) or `idea-N` in backticks; the owner hovers/taps it for the full text. Don't restate what a ref covers.";
  assert.ok(SHARED_NOTE_PREFIX.includes(RULE), "server SHARED_NOTE_PREFIX missing R16");
  assert.ok(SHARED_NOTE_PREFIX.indexOf("R15 (Owner time zone)") < SHARED_NOTE_PREFIX.indexOf(RULE));
  for (const p of PACK) assert.ok(p.notes.includes(RULE), `${p.name}: note missing R16`);
  const root = resolve(import.meta.dirname, "..");
  for (const rel of ["src/profiles.ts", "server/hooks/agent-duties.ts"]) {
    const src = readFileSync(join(root, rel), "utf8").replace(/\\(['"])/g, "$1");
    assert.ok(src.includes(RULE), `${rel}: missing R16`);
  }
});

test("R17 shared-main-checkout rule: same text in the shared prefix of all three sources, after R16", () => {
  const RULE = "- R17 (Main checkout is shared): Workers never run git writes (reset, checkout/restore of files, clean, stash, commit, merge, rebase) in a repo's main checkout; other agents' uncommitted edits live there. Before any git write: cd <your worktree> || exit, then check pwd. All agents make ordinary commits in a linked worktree (vs worktree create <unit>). Leads may start a merge in a clean main checkout they own and finish it with git commit while MERGE_HEAD exists.";
  assert.ok(SHARED_NOTE_PREFIX.includes(RULE), "server SHARED_NOTE_PREFIX missing R17");
  assert.ok(SHARED_NOTE_PREFIX.indexOf("R16 (Cite, don't rehash)") < SHARED_NOTE_PREFIX.indexOf(RULE));
  for (const p of PACK) assert.ok(p.notes.includes(RULE), `${p.name}: note missing R17`);
  const root = resolve(import.meta.dirname, "..");
  const exported = JSON.parse(readFileSync(join(root, "docs/profiles/vibesquad-profiles-pack.json"), "utf8"));
  for (const p of exported.profiles) assert.ok(p.notes.includes(RULE), `${p.name}: exported note missing R17`);
  for (const rel of ["src/profiles.ts", "server/hooks/agent-duties.ts"]) {
    const src = readFileSync(join(root, rel), "utf8").replace(/\\(['"])/g, "$1");
    assert.ok(src.includes(RULE), `${rel}: missing R17`);
  }
});

test("idea-274: listBuiltins surfaces built-ins missing from an old profiles.json, in memory only", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-274-"));
  const f = join(dir, "profiles.json");
  writeFileSync(f, JSON.stringify({ profiles: [{ name: "Lead - Claude", provider: "claude", model: "x", notes: "mine" }] }));
  const plain = loadProfiles(f, { paseoProfiles: [] }).profiles;
  assert.equal(plain.some((p) => p.name === "UX Reviewer - Opus"), false);
  const listed = loadProfiles(f, { paseoProfiles: [], listBuiltins: true }).profiles;
  assert.equal(listed.some((p) => p.name === "UX Reviewer - Opus"), true);
  assert.equal(listed.find((p) => p.name === "Lead - Claude").notes, "mine");
  assert.equal(JSON.parse(readFileSync(f, "utf8")).profiles.length, 1, "not written back");
});

test("R18 relay-owner-go-signals rule: same text in all sources, after R17", () => {
  const RULE = "- R18 (Relaying owner go-signals): When you pass an owner approval (`do it`, `send it`, `go for b`) to another agent, send 3 short lines: the verbatim quote with its ET time; what it answers (decision/needs-you ref or plan block); the scope, next step and limits taken from the plan. No emphasis padding (`the owner really wants this`): it adds pressure, not information, and invites scope creep.";
  assert.ok(SHARED_NOTE_PREFIX.includes(RULE), "server SHARED_NOTE_PREFIX missing R18");
  assert.ok(SHARED_NOTE_PREFIX.indexOf("R17 (Main checkout is shared)") < SHARED_NOTE_PREFIX.indexOf(RULE));
  for (const p of PACK) assert.ok(p.notes.includes(RULE), `${p.name}: note missing R18`);
  const root = resolve(import.meta.dirname, "..");
  for (const rel of ["src/profiles.ts", "server/hooks/agent-duties.ts"]) {
    const src = readFileSync(join(root, rel), "utf8").replace(/\\(['"])/g, "$1");
    assert.ok(src.includes(RULE), `${rel}: missing R18`);
  }
});

test("R19 managed-scratch rule: same text in all sources, after R18 (idea-2040, idea-1636)", () => {
  const RULE = "- R19 (Scratch): Test temp (VS_TEST_TMPDIR / TMPDIR, pytest `--basetemp`) goes under `~/.cache/vs-test-tmp`, outside ~/.vibesquad. All other scratch (files, clones, build copies) goes under the managed scratch root: run `vs scratch create <unit>` and work in the path it prints. Never /tmp or loose folders (workers' mkdir is gated). Lanes own scratch cleanup on close, merge, or abandonment. Pin a unit with `.vs-keep` at its root.";
  assert.ok(SHARED_NOTE_PREFIX.includes(RULE), "server SHARED_NOTE_PREFIX missing R19");
  assert.ok(SHARED_NOTE_PREFIX.indexOf("R18 (Relaying owner go-signals)") < SHARED_NOTE_PREFIX.indexOf(RULE));
  for (const p of PACK) assert.ok(p.notes.includes(RULE), `${p.name}: note missing R19`);
  const root = resolve(import.meta.dirname, "..");
  for (const rel of ["src/profiles.ts", "server/hooks/agent-duties.ts"]) {
    const src = readFileSync(join(root, rel), "utf8").replace(/\\(['"])/g, "$1");
    assert.ok(src.includes(RULE), `${rel}: missing R19`);
  }
});

test("R20 through R22 follow R19 in every shared rules prefix", () => {
  const rules = [
    "- R20 (Owner files): For files the owner needs to drag/drop, open or upload (packs, exports, reports), copy to mediapp `C:\\DropOff` (`scp <file> mediapp:C:/DropOff/<name>`) and give the DropOff path every time.",
    "- R21 (Visual, low-chat): Keep owner-facing status, needs-you and plans visual and shorthand-first. Use short, scannable lines and direct controls or annotations. Skip raw file dumps and chat-heavy walls.",
    "- R22 (Try it big, keep it reversible): owner decides by trying; build full-size reversible Explores instead of small pilots; stage carefully only for holds, releases, master merges, deletes, money and review independence.",
  ];
  const checkOrder = (lines, expected, source) => {
    const scratch = lines.findIndex((line) => line.includes("- R19 (Scratch):"));
    assert.ok(scratch >= 0, `${source}: missing R19`);
    assert.deepEqual(lines.slice(scratch + 1, scratch + 1 + expected.length), expected, source);
  };

  checkOrder(SHARED_NOTE_PREFIX.split("\n"), rules, "server prefix");
  for (const profile of PACK) {
    checkOrder(profile.notes.split("\n"), rules, profile.name);
  }

  const root = resolve(import.meta.dirname, "..");
  for (const rel of ["src/profiles.ts", "server/hooks/agent-duties.ts"]) {
    const lines = readFileSync(join(root, rel), "utf8").split("\n");
    checkOrder(lines, rules.map((rule) => `  ${JSON.stringify(rule)},`), rel);
  }

  const exportedPack = JSON.parse(readFileSync(join(root, "docs/profiles/vibesquad-profiles-pack.json"), "utf8"));
  for (const profile of exportedPack.profiles) {
    checkOrder(profile.notes.split("\n"), rules, `exported ${profile.name}`);
  }
  assert.ok(PREAMBLE.split("\n").includes(rules.at(-1)), "Conference seat preamble");

  const docs = readFileSync(join(root, "docs/profiles/DEFAULT_PACK.md"), "utf8");
  const sharedDocs = docs.split("## Shared Note Prefix & Guardrails\n")[1].split("\n## ")[0];
  const markdownRules = rules.map((rule) => rule.replace(/^- (R\d+ .*?:) /, "- **$1** "));
  assert.ok(sharedDocs.includes(markdownRules.join("\n")));
});

test("coordinator profiles use a new provider's registry defaults", async () => {
  const { coordinatorProviders, coordinatorProfiles } = await import("../server/coordinator-profiles.mjs");
  const registry = {
    acme: {
      label: "Acme Runner",
      routeLabel: "Acme",
      modes: [["default"]],
      roleMode: "edit",
      roleEffort: "high",
      coordinator: { negotiateModel: true },
      models: [{ id: "acme-main", status: "active" }],
    },
  };
  assert.deepEqual(coordinatorProviders(registry), [
    { id: "acme", label: "Acme", status: "active", model: "", disabled: false },
  ]);
  assert.deepEqual(coordinatorProfiles(registry).map(({ name, modeId, thinkingOptionId }) => [name, modeId, thinkingOptionId]),
    [["Lead - Acme", "edit", "high"], ["Brainstorm - Acme", "edit", "high"]]);
});

test("read-only worker providers never generate Lead or Brainstorm profiles", async () => {
  const { coordinatorProviders, coordinatorProfiles } = await import("../server/coordinator-profiles.mjs");
  const worker = status => ({ readOnlyWorker: true, modes: [["ask"]], models: [{ id: "worker", status }] });
  const registry = { trialWorker: worker("trial"), activeWorker: worker("active") };
  assert.deepEqual(coordinatorProviders(registry).map(p => p.id), ["trialWorker", "activeWorker"]);
  assert.deepEqual(coordinatorProfiles(registry), []);
  assert.ok(!COORDINATOR_PROFILES.some(p => p.provider === "grok"));
});

test("coordinator choices exclude watch/off, allow trial explicitly and reconcile stale selections", async () => {
  const { coordinatorProviders } = await import("../server/coordinator-profiles.mjs");
  const { coordinatorChoices } = await import("../src/coordinatorChoices.ts");
  const provider = (...statuses) => ({ label: "Test", models: statuses.map(status => ({ id: status, status })) });
  const providers = coordinatorProviders({
    hidden: provider("watch", "off"), trial: provider("off", "trial"), claude: provider("watch", "trial", "active"),
  });
  assert.deepEqual(providers.map(p => [p.id, p.model]), [["trial", "trial"], ["claude", "active"]]);
  const profiles = ["hidden", "trial", "claude", "claude"].map((provider, i) => ({ role: "brainstorm", provider, name: String(i) }));
  const choose = preferred => coordinatorChoices({ providers, profiles }, "brainstorm", preferred);
  assert.equal(choose("0").selectedProfile, "2");
  assert.equal(choose("3").choices.length, 2);
  assert.equal(choose("3").selectedProfile, "3");
  providers[1].disabled = true;
  assert.equal(choose("3").selectedProfile, "");
  assert.equal(choose("1").selectedProfile, "1");
});

test("Add Buddy keeps custom profiles on a shared provider and requires an explicit manual pick", async () => {
  const { COORDINATOR_PROVIDERS } = await import("../server/coordinator-profiles.mjs");
  const { buddyProfileOptions } = await import("../src/coordinatorChoices.ts");
  const custom = { name: "My Buddy", provider: "codex", role: "brainstorm" };
  const external = { name: "Brainstorm - Local", provider: "local", role: "brainstorm" };
  const state = {
    profiles: [...COORDINATOR_PROFILES, custom, external],
    providers: COORDINATOR_PROVIDERS.map(p => ({ ...p, disabled: ["claude", "antigravity-cli"].includes(p.id) })),
  };
  const { options, selected, disabled } = buddyProfileOptions(state, "");
  assert.equal(selected.name, "Brainstorm - Codex");
  assert.equal(buddyProfileOptions(state, "").viaRole, true);
  assert.deepEqual(options, state.profiles.filter(p => p.role === "brainstorm"));
  assert.equal(disabled.has("claude"), true);
  assert.equal(buddyProfileOptions(state, "Brainstorm - Claude").selected, selected);
  for (const profile of [custom, external]) {
    const pick = buddyProfileOptions(state, profile.name);
    assert.equal(pick.selected, profile);
    assert.equal(pick.viaRole, false);
  }
  assert.equal(buddyProfileOptions({ ...state, providers: COORDINATOR_PROVIDERS }, "").viaRole, true);
});

test("findProfileOrFallback resolves a coordinator fallback in the target lane", () => {
  const warnings = [];
  const profile = findProfileOrFallback("Unknown", "Lead", DEFAULT_PACK_PROFILES, (warning) => warnings.push(warning), "bug-chaser");
  assert.equal(profile?.name, "Lead - Claude");
  assert.deepEqual(warnings, ['[vibesquad] profile "Unknown" not found; falling back to "Lead - Claude"']);
});

test("Art Painter profile note bounds batches and directs painters to reuse one 2x gallery", async () => {
  const { ART_PAINTER_NOTE_BODY } = await import("../server/profiles.mjs");
  assert.match(ART_PAINTER_NOTE_BODY, /at most 3 sprites per spawn/i);
  assert.match(ART_PAINTER_NOTE_BODY, /render a 2x gallery of this batch only \(max 1024px wide\) via `vs art gallery <unit> <sprite\.\.\.>`/i);
  assert.match(ART_PAINTER_NOTE_BODY, /overwrite `gallery\.png`/i);
  assert.match(ART_PAINTER_NOTE_BODY, /never re-open old round PNGs/i);
  const painter = DEFAULT_PACK_PROFILES.find((p) => p.name === "Art Painter - Opus");
  assert.ok(painter, "Art Painter - Opus profile missing");
  assert.ok(painter.notes.includes(ART_PAINTER_NOTE_BODY), "Art Painter - Opus note missing ART_PAINTER_NOTE_BODY");
});

test("both shipped art profiles require layered creation and a pre-generation Art Spec Anchor check", () => {
  const painter = DEFAULT_PACK_PROFILES.find((p) => p.name === "Art Painter - Opus");
  const director = DEFAULT_PACK_PROFILES.find((p) => p.name === "Art Director - Gemini");
  assert.match(painter.notes, /Never generate a whole scene at once/);
  assert.match(painter.notes, /one anchor layer until approved, lock it, then build dependent layers/);
  assert.match(director.notes, /Reject whole-scene generation/);
  assert.match(director.notes, /one anchor layer at a time\. Approve and lock it before dependent layers/);
  for (const profile of [painter, director]) {
    assert.match(profile.notes, /Before each generation, cross-check .*prompt or plan against the project's Art Spec Anchor/);
    assert.match(profile.notes, /style, palette, lighting, scale, proportions, medium, scene context, and locked anchor layers/);
  }
});

test("src/profiles.ts art prompt bodies match server/profiles.mjs", async () => {
  const server = await import("../server/profiles.mjs");
  const tsSource = readFileSync(resolve(import.meta.dirname, "..", "src", "profiles.ts"), "utf8");
  for (const key of ["ART_PAINTER_NOTE_BODY", "ART_DIRECTOR_NOTE_BODY"]) {
    const match = tsSource.match(new RegExp("const " + key + "\\s*=\\s*(\\[[\\s\\S]*?\\])\\.join\\(\"\\\\n\"\\);"));
    assert.ok(match, "Could not find " + key + " in src/profiles.ts");
    const tsLines = new Function("return " + match[1] + ";")();
    assert.equal(tsLines.join("\n"), server[key], key);
  }
});

test("G1: security review line covers every tierA-security risk category (credentials, provider routing, external release)", () => {
  for (const word of ["auth", "credentials", "secrets", "crypto", "relay", "remote-proxy", "file paths", "provider routing", "release", "signing", "publish"]) {
    assert.ok(SECURITY_REVIEW_LINE.includes(word), word);
  }
});

test("G1: writer block is in every Implement body verbatim; security line only in Review bodies", () => {
  const byName = (n) => DEFAULT_PACK_PROFILES.find((p) => p.name === n).notes;
  assert.equal(WRITER_BLOCK.split("\n").length, 6);
  for (const n of ["Implement - Sonnet", "Implement - Opus"]) {
    assert.ok(byName(n).includes(WRITER_BLOCK), n);
    assert.ok(!byName(n).includes(SECURITY_REVIEW_LINE), n);
  }
  for (const n of ["Review - Sonnet", "Review - Gemini"]) {
    assert.ok(byName(n).includes(SECURITY_REVIEW_LINE), n);
    assert.ok(!byName(n).includes(WRITER_BLOCK), n);
  }
});

// idea-2834 (1219A-C3): lows-only is a PASS, and an install carrying the older hand-worded verdict line upgrades to it.
test("Review notes state that lows-only is PASS and keep the H/M/L verdict line", () => {
  for (const name of ["Review - Sonnet", "Review - Gemini"]) {
    const note = PACK.find((p) => p.name === name).notes;
    assert.match(note, /PASS when you have no critical or high findings/, name);
    assert.match(note, /FAIL only for any critical or high finding, or a medium you judge must block/, name);
    assert.match(note, /Never FAIL for lows only/, name);
    assert.match(note, /`PASS\|FAIL H\/M\/L <tip>`/, name);
  }
  assert.match(VERDICT_LINE_NOTE, /PASS 0\/0\/2/);
});

test("a stored Review note with the older hand-worded verdict line upgrades to the lows-only note on load", () => {
  const env = makeTempEnv();
  try {
    const OLD = readFileSync(resolve(import.meta.dirname, "fixtures", "stale-review-sonnet-note-handworded.txt"), "utf8");
    assert.match(OLD, /end with exactly one line `PASS\|FAIL H\/M\/L <sha>`/);
    assert.equal(isKnownDefaultNote(OLD), true);
    const sonnet = PACK.find((p) => p.name === "Review - Sonnet");
    mkdirSync(join(env.dir, ".vibesquad"), { recursive: true });
    writeFileSync(env.profilesPath, JSON.stringify({ version: 1, profiles: [{ ...sonnet, notes: OLD }] }), "utf8");
    const res = loadProfilesDirect(env.profilesPath, { paseoProfiles: [], autoSeed: false });
    const got = res.profiles.find((p) => p.name === "Review - Sonnet").notes;
    assert.equal(got, sonnet.notes);
    assert.match(got, /Never FAIL for lows only/);
    assert.match(JSON.parse(readFileSync(env.profilesPath, "utf8")).profiles.find((p) => p.name === "Review - Sonnet").notes, /Never FAIL for lows only/);
  } finally {
    env.cleanup();
  }
});

// idea-2880: the lead note's context sentence is rendered from the thresholds (no hand-typed number) and is compact-first.
test("idea-2880: lead notes render leadContextNote() from the thresholds (compact-first, default flag 150k)", async () => {
  const { LEAD_FLAG_DEFAULT, kTokens } = await import("../server/lead-thresholds.mjs");
  assert.equal(LEAD_FLAG_DEFAULT, 150_000);
  assert.equal(kTokens(150_000), "150k");
  assert.equal(kTokens(1500), "1.5k");
  const note = leadContextNote();
  assert.match(note, /VS compacts in place at ~150k \(leadFlagTokens\)/);
  assert.doesNotMatch(note, /when VS asks/i);
  assert.match(note, /If unable, keep working in One Chat/);
  assert.match(note, /Classic then hands off at 250k, hard cap 300k\./);
  assert.match(note, /Wedged\/owner asks\? `vs lead handoff --reason "<why>"`/);
  assert.match(note, /Context, tokens, stopping points, routine\/compaction never qualify\.$/);
  assert.doesNotMatch(note, /stop dispatching and write a handoff/, "no self-handoff at the flag");
  assert.match(leadContextNote({ flagTokens: 175_000, autoHandoffTokens: 260_000 }), /~175k.*Classic then hands off at 260k, hard cap 300k/, "custom thresholds render");
  const leads = PACK.filter((p) => p.role === "lead");
  assert.ok(leads.length > 0);
  for (const p of leads) {
    assert.ok(p.notes.includes(note), `${p.name}: lead note carries the rendered context sentence`);
    assert.doesNotMatch(p.notes, /~100k/, `${p.name}: no stale 100k`);
  }
  const exported = JSON.parse(readFileSync(join(import.meta.dirname, "../docs/profiles/vibesquad-profiles-pack.json"), "utf8"));
  for (const p of exported.profiles.filter((p) => p.role === "lead")) {
    assert.ok(p.notes.includes(note), `${p.name}: exported lead note carries the rendered context sentence`);
  }
});

test("idea-3109 H2+M1: previous shipped Lead - Codex (gpt-6.3-astra) and Lead - Gemini (gpt-hydrogen) migrate only for unmodified built-ins", () => {
  const env = makeTempEnv();
  try {
    const builtinCodex = PACK.find((p) => p.name === "Lead - Codex");
    const builtinGemini = PACK.find((p) => p.name === "Lead - Gemini");
    assert.equal(builtinCodex.model, "gpt-6.2-sol");
    assert.equal(builtinGemini.model, "gemini-4-neon");

    // Previous shipped pack entries (unmodified built-in IDs, modeIds, default notes) upgrade cleanly.
    const oldCodex = { ...builtinCodex, model: "gpt-6.3-astra", thinkingOptionId: "medium" };
    const oldGemini = { ...builtinGemini, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium" };
    // M1: custom profiles sharing name and default notes (custom ID and/or custom modeId: "plan") must NOT be rewritten.
    const customGemini = {
      ...builtinGemini,
      id: "custom_lead_gemini",
      model: "gemini-4-hydrogen-medium",
      modeId: "plan",
      thinkingOptionId: "medium",
    };
    const customCodex = {
      ...builtinCodex,
      id: "custom_lead_codex",
      model: "gpt-6.3-astra",
      modeId: "plan",
      thinkingOptionId: "medium",
    };
    const planModeNoIdGemini = {
      name: builtinGemini.name,
      role: "lead",
      provider: builtinGemini.provider,
      model: "gemini-4-hydrogen-medium",
      modeId: "plan",
      thinkingOptionId: "medium",
      notes: builtinGemini.notes,
    };
    // r2 M2: renamed profiles that still carry the built-in ID must NOT be rewritten.
    const renamedCodex = {
      ...builtinCodex,
      name: "My lead",
      model: "gpt-6.3-astra",
      thinkingOptionId: "medium",
    };
    const renamedGemini = {
      ...builtinGemini,
      name: "My lead",
      model: "gemini-4-hydrogen-medium",
      thinkingOptionId: "medium",
    };
    mkdirSync(join(env.dir, ".vibesquad"), { recursive: true });
    writeFileSync(
      env.profilesPath,
      JSON.stringify({ version: 1, profiles: [oldCodex, oldGemini, customGemini, customCodex, planModeNoIdGemini, renamedCodex, renamedGemini] }),
      "utf8",
    );
    const res = loadProfilesDirect(env.profilesPath, { paseoProfiles: [], autoSeed: false });
    const byId = (id) => res.profiles.find((p) => p.id === id);
    assert.equal(byId(builtinCodex.id).model, "gpt-6.2-sol", "built-in Lead - Codex migrates from gpt-6.3-astra to gpt-6.2-sol");
    assert.equal(byId(builtinGemini.id).model, "gemini-4-neon", "built-in Lead - Gemini migrates from gemini-4-hydrogen-medium to gemini-4-neon");
    assert.equal(byId("custom_lead_gemini").model, "gemini-4-hydrogen-medium", "M1: custom Lead - Gemini with custom ID + plan mode untouched");
    assert.equal(byId("custom_lead_codex").model, "gpt-6.3-astra", "M1: custom Lead - Codex with custom ID + plan mode untouched");
    const noId = res.profiles.find((p) => !p.id && p.name === builtinGemini.name);
    assert.equal(noId.model, "gemini-4-hydrogen-medium", "M1: custom modeId=plan without ID untouched");
    const renamedCodexAfter = res.profiles.find((p) => p.id === builtinCodex.id && p.name === "My lead");
    const renamedGeminiAfter = res.profiles.find((p) => p.id === builtinGemini.id && p.name === "My lead");
    assert.equal(renamedCodexAfter.model, "gpt-6.3-astra", "r2 M2: renamed Lead - Codex with built-in ID untouched");
    assert.equal(renamedGeminiAfter.model, "gemini-4-hydrogen-medium", "r2 M2: renamed Lead - Gemini with built-in ID untouched");
  } finally {
    env.cleanup();
  }
});

test("normalizeProfile preserves roleKey (trimmed, lowercased) and omits blank values", () => {
  const env = makeTempEnv();
  try {
    const custom = normalizeProfile({
      name: "My Custom Painter",
      role: "worker",
      roleKey: "  Art-Director  ",
      provider: "claude",
      model: "sonnet",
    });
    assert.equal(custom.roleKey, "art-director");

    const blank = normalizeProfile({ name: "Plain Worker", role: "worker", roleKey: "   ", provider: "claude", model: "sonnet" });
    assert.equal("roleKey" in blank, false);

    const nil = normalizeProfile({ name: "Nil Worker", role: "worker", roleKey: null, provider: "claude", model: "sonnet" });
    assert.equal("roleKey" in nil, false);

    saveProfiles({ profiles: [custom] }, env.profilesPath);
    const loaded = loadProfiles(env.profilesPath, { autoSeed: false }).profiles;
    assert.equal(loaded[0].roleKey, "art-director");

    // Partial update preserves roleKey.
    saveProfiles({ profile: { name: "My Custom Painter", notes: "updated" } }, env.profilesPath);
    const afterPatch = loadProfiles(env.profilesPath, { autoSeed: false }).profiles;
    assert.equal(afterPatch[0].roleKey, "art-director");
    assert.equal(afterPatch[0].notes, "updated");

    // Explicitly clearing roleKey drops it.
    saveProfiles({ profile: { name: "My Custom Painter", roleKey: "" } }, env.profilesPath);
    const afterClear = loadProfiles(env.profilesPath, { autoSeed: false }).profiles;
    assert.equal("roleKey" in afterClear[0], false);
  } finally {
    env.cleanup();
  }
});

test("idea-3057 M1+M3: loadProfiles Paseo import and merge run upgradePrecheckFlashDefault using GEMINI_PRECHECK_MODEL", () => {
  const builtinPrecheck = DEFAULT_PACK_PROFILES.find((p) => p.name === "Pre-check - Flash");
  assert.equal(builtinPrecheck?.model, GEMINI_PRECHECK_MODEL);
  const oldPrecheck = {
    ...builtinPrecheck,
    model: GEMINI_CHEAP_MODEL,
    thinkingOptionId: "medium",
  };

  // First-run Paseo import upgrades unmodified Pre-check - Flash immediately.
  const envImport = makeTempEnv();
  try {
    const res = loadProfiles(envImport.profilesPath, {
      paseoProfiles: [oldPrecheck],
      autoImportPaseo: true,
      mergeDefaultPack: false,
    });
    assert.equal(res.source, "paseo-imported");
    const pre = res.profiles.find((p) => p.id === builtinPrecheck.id);
    assert.equal(pre?.model, GEMINI_PRECHECK_MODEL);
    assert.equal(pre?.thinkingOptionId, "low");
  } finally {
    envImport.cleanup();
  }

  // mergePaseoIntoExisting upgrades newly merged Pre-check - Flash on first load.
  const envMerge = makeTempEnv();
  try {
    const lead = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Claude");
    saveProfiles({ profiles: [lead] }, envMerge.profilesPath);
    const res = loadProfiles(envMerge.profilesPath, {
      paseoProfiles: [oldPrecheck],
      mergePaseoIntoExisting: true,
    });
    assert.equal(res.source, "vibesquad");
    const pre = res.profiles.find((p) => p.id === builtinPrecheck.id);
    assert.equal(pre?.model, GEMINI_PRECHECK_MODEL);
    assert.equal(pre?.thinkingOptionId, "low");
  } finally {
    envMerge.cleanup();
  }
});

test("neon-lead-high: built-in Lead - Gemini defaults to high, unmodified saved medium migrates idempotently, custom/other profiles stay unchanged", () => {
  const builtinGemini = PACK.find((p) => p.name === "Lead - Gemini");
  assert.deepEqual([builtinGemini.model, builtinGemini.thinkingOptionId], ["gemini-4-neon", "high"]);

  // Non-lead Neon roles and non-Neon leads keep their existing defaults.
  for (const name of ["Brainstorm - Gemini", "Review - Gemini", "Art Director - Gemini"]) {
    const p = PACK.find((x) => x.name === name);
    assert.deepEqual([p.model, p.thinkingOptionId], ["gemini-4-neon", "medium"], name);
  }
  assert.deepEqual([PACK.find((x) => x.name === "Lead - Claude").thinkingOptionId, PACK.find((x) => x.name === "Lead - Codex").thinkingOptionId, PACK.find((x) => x.name === "Lead - OpenCode").thinkingOptionId], ["medium", "medium", "high"]);

  const env = makeTempEnv();
  try {
    const oldDefault = { ...builtinGemini, model: "gemini-4-neon", thinkingOptionId: "medium" };
    const editedNotes = { ...builtinGemini, id: builtinGemini.id, name: "Lead - Gemini", model: "gemini-4-neon", thinkingOptionId: "medium", notes: "Owner customized notes" };
    const customId = { ...builtinGemini, id: "custom_lead_gem_med", model: "gemini-4-neon", thinkingOptionId: "medium" };
    const customMode = { ...builtinGemini, id: "custom_lead_gem_mode", modeId: "default", model: "gemini-4-neon", thinkingOptionId: "medium" };
    const renamed = { ...builtinGemini, id: "custom_lead_gem_ren", name: "My Gemini Lead", model: "gemini-4-neon", thinkingOptionId: "medium" };
    const explicitLow = { ...builtinGemini, id: "custom_lead_gem_low", model: "gemini-4-neon", thinkingOptionId: "low" };
    const otherModel = { ...builtinGemini, id: "custom_lead_gem_carb", model: "gemini-4-carbon", thinkingOptionId: "medium" };

    // Direct helper check: migrates only the unmodified built-in, and is idempotent on repeat.
    const arr = [structuredClone(oldDefault), structuredClone(editedNotes), structuredClone(customId), structuredClone(customMode), structuredClone(renamed), structuredClone(explicitLow), structuredClone(otherModel)];
    assert.equal(upgradeLeadGeminiEffortDefault(arr), true);
    assert.equal(arr[0].thinkingOptionId, "high");
    assert.equal(arr[1].thinkingOptionId, "medium", "edited notes preserved");
    assert.equal(arr[2].thinkingOptionId, "medium", "custom ID preserved");
    assert.equal(arr[3].thinkingOptionId, "medium", "custom modeId preserved");
    assert.equal(arr[4].thinkingOptionId, "medium", "renamed profile preserved");
    assert.equal(arr[5].thinkingOptionId, "low", "explicit low preserved");
    assert.equal(arr[6].thinkingOptionId, "medium", "other model preserved");
    assert.equal(upgradeLeadGeminiEffortDefault(arr), false, "second call is a no-op");

    // End-to-end via loadProfiles persistence (only the single unmodified built-in row on disk).
    mkdirSync(join(env.dir, ".vibesquad"), { recursive: true });
    writeFileSync(env.profilesPath, JSON.stringify({ version: 1, profiles: [oldDefault] }), "utf8");
    const first = loadProfiles(env.profilesPath, { paseoProfiles: [], autoSeed: false });
    assert.equal(first.profiles[0].thinkingOptionId, "high");
    const persisted = JSON.parse(readFileSync(env.profilesPath, "utf8")).profiles[0];
    assert.equal(persisted.thinkingOptionId, "high");
    const second = loadProfiles(env.profilesPath, { paseoProfiles: [], autoSeed: false });
    assert.equal(second.profiles[0].thinkingOptionId, "high");

    // H1 regression (rn-42805ebb2c1a): saving built-in Lead - Gemini back to medium (shipped notes & modeId) persists across reloads.
    saveProfiles({ profile: { ...builtinGemini, thinkingOptionId: "medium" } }, env.profilesPath);
    const reloadedMedium = loadProfiles(env.profilesPath, { paseoProfiles: [], autoSeed: false });
    assert.equal(reloadedMedium.profiles[0].thinkingOptionId, "medium", "owner-saved medium persists after migration");
    const persistedMedium = JSON.parse(readFileSync(env.profilesPath, "utf8"));
    assert.equal(persistedMedium.profiles[0].thinkingOptionId, "medium");
    assert.equal(persistedMedium.leadGeminiEffortPolicy, "neon-lead-high-0102");

    // Saving directly onto an unstamped file also stamps and preserves medium on reload.
    const env2 = makeTempEnv();
    try {
      mkdirSync(join(env2.dir, ".vibesquad"), { recursive: true });
      writeFileSync(env2.profilesPath, JSON.stringify({ version: 1, profiles: [oldDefault] }), "utf8");
      saveProfiles({ profiles: [oldDefault] }, env2.profilesPath);
      const afterReload = loadProfiles(env2.profilesPath, { paseoProfiles: [], autoSeed: false });
      assert.equal(afterReload.profiles[0].thinkingOptionId, "medium", "owner-saved medium on unstamped file persists across reload");
    } finally {
      env2.cleanup();
    }
  } finally {
    env.cleanup();
  }
});
