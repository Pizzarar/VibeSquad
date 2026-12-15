import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  BRAINSTORM_PACK,
  EVERYONE_LAYER,
  LEAD_FALLBACK_PACK,
} from "../server/hooks/agent-duties.ts";
import {
  BRAINSTORM_NOTE_BODY,
  DEFAULT_PROFILES,
  LEAD_NOTE_BODY,
  PRIOR_ART_CHECK_RULE,
} from "../server/profiles.mjs";
import {
  buildLatestJson,
  defaultReleaseNotes,
  loadCreditLines,
  parseCreditLines,
  malformedCreditLines,
  publicCreditLine,
  publishRelease,
} from "../server/release.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const ATTRIBUTION_TEMPLATE = "Implemented <feature> — Thanks to <Plugin/Project> by <Author>";

const REQUIRED_AUTHORS = [
  "dutchakdev",
  "gil-pingping",
  "bendavid",
  "nkwib",
  "zedobaia",
  "zhjiang22",
  "Chechulin Serhii",
  "anh-chu",
  "babo-jeonguk",
  "Kapybara",
  "getpaseo",
  "sm1ee",
  "Hicham Boushaba",
  "neunzig-zehn",
  "xzthemeofsss",
  "Kingsley",
];

test("1) CREDITS.md exists at repo root and includes at least 19 credit bullets, all 11 community accolades, and 16 authors", () => {
  const creditsPath = join(REPO_ROOT, "CREDITS.md");
  assert.equal(existsSync(creditsPath), true, "Expected CREDITS.md at repo root");
  const credits = readFileSync(creditsPath, "utf8");
  assert.match(credits, /^# VibeSquad — Community Accolades & Credits/m);
  assert.equal(credits.includes(ATTRIBUTION_TEMPLATE), true);

  for (const author of REQUIRED_AUTHORS) {
    assert.equal(credits.includes(author), true, `CREDITS.md missing author ${author}`);
  }

  const bullets = credits
    .split(/\r?\n/)
    .filter((l) => l.startsWith("- Implemented ") || l.startsWith("- Built on the Paseo Daemon"));
  // Floor check: 11 v0.2.0 accolades + later credits (VS agent runner adapters, VS MCP aliases, ACP adapters,
  // native schedules, terminals, hand-pixelled office art pipeline, Aseprite pixel pipeline, QR pairing scan, and
  // more) — the exact total grows with every new credit, so assert "at least 19" rather than an exact count. The
  // "Inspired by the vibe of" lines are vibe-only and not counted.
  assert.ok(
    bullets.length >= 19,
    `Expected at least 19 "- Implemented "/"- Built on the Paseo Daemon" bullets in CREDITS.md, found ${bullets.length}`,
  );

  const implementedBullets = credits
    .split(/\r?\n/)
    .filter((l) => l.startsWith("- Implemented "));
  for (const line of implementedBullets) {
    assert.match(
      line,
      /^- Implemented .+ — Thanks to .+ by .+/,
      `Malformed "- Implemented " bullet in CREDITS.md: ${line}`,
    );
  }
});

test("2) server/profiles.mjs and server/hooks/agent-duties.ts require attribution format in plans, commits, CREDITS.md, and release notes", () => {
  for (const [label, text] of [
    ["PRIOR_ART_CHECK_RULE", PRIOR_ART_CHECK_RULE],
    ["BRAINSTORM_NOTE_BODY", BRAINSTORM_NOTE_BODY],
    ["LEAD_NOTE_BODY", LEAD_NOTE_BODY],
    ["EVERYONE_LAYER", EVERYONE_LAYER],
    ["BRAINSTORM_PACK", BRAINSTORM_PACK],
    ["LEAD_FALLBACK_PACK", LEAD_FALLBACK_PACK],
  ]) {
    assert.equal(
      text.includes(ATTRIBUTION_TEMPLATE),
      true,
      `${label} must include "${ATTRIBUTION_TEMPLATE}"`,
    );
    assert.equal(
      text.includes("CREDITS.md"),
      true,
      `${label} must reference CREDITS.md`,
    );
  }

  for (const role of ["lead", "brainstorm"]) {
    const roleProfiles = DEFAULT_PROFILES.filter((p) => p.role === role);
    assert.ok(roleProfiles.length > 0, `Expected default ${role} profiles`);
    for (const prof of roleProfiles) {
      assert.equal(
        prof.notes.includes(ATTRIBUTION_TEMPLATE),
        true,
        `Profile ${prof.name} notes missing attribution format`,
      );
    }
  }
});

test("3) public/THIRD-PARTY-LICENSES.txt includes the Community Accolades section from CREDITS.md", () => {
  const licensesPath = join(REPO_ROOT, "public", "THIRD-PARTY-LICENSES.txt");
  assert.equal(existsSync(licensesPath), true, "Expected public/THIRD-PARTY-LICENSES.txt");
  const licenses = readFileSync(licensesPath, "utf8");
  assert.equal(
    licenses.includes("Community Accolades & Plugin Credits (CREDITS.md)"),
    true,
    "THIRD-PARTY-LICENSES.txt missing Community Accolades header",
  );
  for (const author of REQUIRED_AUTHORS) {
    assert.equal(
      licenses.includes(author),
      true,
      `THIRD-PARTY-LICENSES.txt missing accolade author ${author}`,
    );
  }
});

test("4) buildLatestJson includes the formatted community accolades in release notes by default", () => {
  const accolades = loadCreditLines(REPO_ROOT);
  assert.ok(accolades.length >= 11);
  const manifest = buildLatestJson({ version: "0.2.0", channel: "stable", signature: "SIG" });
  assert.match(manifest.notes, /^VibeSquad v0\.2\.0 \(stable\)/);
  assert.equal(manifest.notes, defaultReleaseNotes("0.2.0", "stable"));
  for (const accolade of accolades) {
    assert.equal(
      manifest.notes.includes(accolade),
      true,
      `Release notes missing accolade: ${accolade}`,
    );
  }
  for (const author of REQUIRED_AUTHORS) {
    assert.equal(
      manifest.notes.includes(author),
      true,
      `Release notes missing author: ${author}`,
    );
  }
});

test("4b) release notes credits derive from CREDITS.md: codex-acp + a v0.3 line present, throw on empty/missing", () => {
  const notes = defaultReleaseNotes("0.4.1", "stable", REPO_ROOT);
  assert.match(notes, /^VibeSquad v0\.4\.1 \(stable\)\n\n### Community Accolades & Credits\n- /);
  assert.ok(notes.includes("- Implemented Codex ACP adapter (probe, pricing, plan-limit placeholder) — Thanks to codex-acp by Zed Industries"));
  assert.ok(notes.includes("- Implemented outbound E2EE relay hardening — Thanks to @noble/curves by Paul Miller (paulmillr)"));
  assert.equal(/[*`]/.test(notes), false);
  assert.equal(notes, defaultReleaseNotes("0.4.1", "stable", REPO_ROOT));
  assert.deepEqual(parseCreditLines("# x\n- **dep** by `a` (MIT)\n"), []);
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "credits-"));
  try {
    assert.throws(() => loadCreditLines(dir), /CREDITS\.md not found/);
    writeFileSync(join(dir, "CREDITS.md"), "# Credits\n\nnothing here\n");
    assert.throws(() => defaultReleaseNotes("1.0.0", "stable", dir), /no 'Implemented/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4c) public notes carry no internal tags; CREDITS.md keeps them", () => {
  const notes = defaultReleaseNotes("0.4.1", "stable", REPO_ROOT);
  assert.equal(/idea-\d+/i.test(notes), false);
  assert.equal(/credit retained/i.test(notes), false);
  assert.equal(/public\/fonts/.test(notes), false);
  assert.ok(notes.includes("Thanks to Plus Jakarta Sans by Tokotype (SIL OFL 1.1) and IBM Plex Mono by IBM (SIL OFL 1.1)"));
  assert.ok(notes.includes("- Implemented Codex ACP adapter (probe, pricing, plan-limit placeholder) — Thanks to codex-acp by Zed Industries"));
  assert.equal(publicCreditLine("Implemented X (idea-1, idea-22) — Thanks to **A** by b"), "Implemented X — Thanks to **A** by b");
  assert.equal(publicCreditLine("Implemented X — Thanks to A by b (credit retained)"), "Implemented X — Thanks to A by b");
});

test("4d) malformed credit lines fail closed with the line number", () => {
  const md = "# c\n`\"Implemented <f> — Thanks to <P> by <A>\"`\n- Implemented ok — Thanks to A by b\n- Implemented x - Thanks to A by b\n* Implemented y — Thanks to A by b\n- **Implemented z** — Thanks to A by b\n";
  assert.deepEqual(malformedCreditLines(md).map((b) => b.line), [4, 5, 6]);
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "credits-"));
  try {
    writeFileSync(join(dir, "CREDITS.md"), md);
    assert.throws(() => loadCreditLines(dir), /line 4, line 5, line 6/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4e) publishRelease reads CREDITS from cwd and throws before any gh/git side effect", () => {
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "credits-"));
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, ...args]); return ""; };
  try {
    writeFileSync(join(dir, "CREDITS.md"), "# c\n- Implemented q - Thanks to A by b\n");
    assert.throws(
      () => publishRelease({ channel: "stable", targetVersion: "9.9.9", cwd: dir, exec, signature: "S" }),
      /line 2/,
    );
    assert.equal(calls.length, 0);
    writeFileSync(join(dir, "CREDITS.md"), "# c\n- Implemented q — Thanks to Rootproj by b\n");
    try { publishRelease({ channel: "beta", targetVersion: "9.9.9", cwd: dir, exec, signature: "S" }); } catch {}
    const create = calls.find((c) => c[0] === "gh" && c.includes("--notes"));
    assert.ok(create, "gh create/edit reached");
    assert.ok(create[create.indexOf("--notes") + 1].includes("Rootproj"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
