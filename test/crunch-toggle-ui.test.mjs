import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

// C3 (PLAN_CRUNCH_MODE): one registry field (vibeMode), three surfaces through one component, so a click anywhere syncs the rest.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (f) => readFileSync(join(ROOT, "src", f), "utf8");

test("CrunchToggle writes only vibeMode on the matching Squad and reads it live from the registry", () => {
  const c = src("CrunchToggle.tsx");
  assert.match(c, /saveTeams\(\(cur\) => cur\.map\(\(t\) => \(t\.id === teamId \? \{ \.\.\.t, vibeMode: on \} : t\)\)\)/);
  assert.match(c, /rollback: resetTeamsToDisk/, "failed save rolls back");
  assert.match(c, /aria-busy/, "pill is busy while saving");
  assert.match(c, /disabled: busy/);
  assert.match(c, /useTeams\(\);[\s\S]*vibeMode === true/, "subscribes to the registry so the other surfaces re-render");
  assert.match(c, /setCrunchMode\(teamId, !on\)/, "click flips the current state");
  assert.match(c, /CRUNCH_LABEL = "Crunch all lanes"/, "Squad-level label is Crunch all lanes");
  assert.match(c, /overCount = crunchOverrideCount\(team\);\s*const over = crunchOverrideSuffix\(overCount\)/, "topbar shows lane override count");
  assert.match(c, /plain \? "Crunch mode" : CRUNCH_LABEL;[\s\S]*`\$\{name\} \$\{state\}\$\{plain \? "" : overPart\}`/, "chips show state + optional override count; the new look says Crunch mode");
  assert.match(c, /"aria-pressed": on/);
  assert.ok(!/opacity/.test(c), "dim by colour, never opacity");
});

test("all three surfaces use the Crunch all lanes label and the shared state", () => {
  const ade = src("BoringAde.tsx"), app = src("App.tsx"), modal = src("TeamSettingsModal.tsx");
  assert.ok(ade.includes('<CrunchToggle key={view.team.id} teamId={view.team.id} variant="boring" showSquad={mode === "decisions" || mode === "usage"} />'), "Normal topbar pill names Squad on Desk/Usage only");
  assert.ok(ade.indexOf("<CrunchToggle") > ade.indexOf('data-testid="boring-details-toggle"'), "last in the actions cluster, after Split/Details (does not shift)");
  assert.ok(ade.includes("<ProjectTabs projectId={view.team.id}"), "Code|Storybook tabs intact");
  assert.ok(app.includes('<CrunchToggle key={props.squadId} teamId={props.squadId} variant="psycho" />'), "Psycho chip, always rendered");
  assert.ok(!app.includes("vibe-mode-chip") && !/Vibe mode/.test(app), "old one-way chip is gone");
  assert.match(modal, /aria-label=\{plain \? "Crunch mode" : "Crunch all lanes"\}/);
  assert.match(modal, /checked=\{t\.vibeMode === true\}/, "same field");
  assert.match(modal, /Crunch all lanes: lanes act on their leans/);
  assert.ok(!/Vibe mode/.test(modal), "no stale 'Vibe mode' label");
});

test("N1: light-mode active Code|Storybook label uses --text; Crunch pill styled, no opacity", () => {
  const b = src("boring.css");
  assert.match(b, /\[data-theme="light"\] \.project-tabs \.boring-switch-pill\.on \{ color: var\(--text\); \}/);
  assert.match(b, /\.boring-crunch-pill\[aria-pressed="true"\]\.on \{[^}]*box-shadow: inset 0 0 0 1px var\(--accent\)/);
  assert.ok(!/boring-crunch-pill[^{]*\{[^}]*opacity: (?!1;)/.test(b), "colour not opacity (opacity: 1 only)");
});

test("phone drawer row, palette command and settings search find Crunch mode", () => {
  const ph = src("PhoneCockpit.tsx"), pal = src("CommandPalette.tsx"), prefs = src("prefs.ts"), css = src("styles.css");
  assert.ok(ph.includes('<CrunchToggle key={view.team.id} teamId={view.team.id} variant="phone" />'));
  assert.ok(ph.indexOf("<CrunchToggle") < ph.indexOf('data-testid="phone-usage-btn"'), "near Usage");
  assert.match(css, /\.phone-crunch-btn \{ min-height: 44px;/, "44px touch target");
  assert.match(src("crunchMode.ts"), /Turn Crunch \$\{s\.on \? "off" : "on"\} · \$\{s\.name\}/);
  assert.match(pal, /id\.startsWith\("crunch:"\)/);
  assert.match(prefs, /id: "crunch-mode"[^}]*keywords: \["crunch"/);
});

test("UX m3: sb-head pill type (weight 600) is Psycho-only so Normal keeps the topbar weight", () => {
  const css = src("storybook.css");
  assert.ok(!/\n\.sb-head \.project-tabs \.boring-switch-pill \{[^}]*font-weight/.test(css));
  assert.match(css, /html:not\(\[data-vibe="boring"\]\) \.sb-head \.project-tabs \.boring-switch-pill \{[^}]*font-weight: 600/);
});

test("r2: keyed toggles, current-Squad settings target, Normal sb-head 13px, failed colour wins hover, phone edge", () => {
  assert.ok(src("BoringAde.tsx").includes('<CrunchToggle key={view.team.id} teamId'));
  assert.ok(src("PhoneCockpit.tsx").includes('<CrunchToggle key={view.team.id} teamId'));
  assert.match(src("TeamSettingsModal.tsx"), /data-setting-id=\{t\.id === crunchTargetId \? "crunch-mode" : undefined\}/);
  assert.match(src("storybook.css"), /\n\.sb-head \.project-tabs \.boring-switch-pill \{[^}]*font-size: 13px/);
  assert.match(src("boring.css"), /boring-crunch-pill\[data-failed\]\[aria-pressed\]:hover:not\(:disabled\) \{ color: var\(--st-err/);
  const css = src("styles.css");
  assert.match(css, /\.phone-crunch-btn\[data-failed\] \{ color: var\(--st-err/);
  assert.match(css, /\.phone-crunch-btn\.on \{[^}]*box-shadow: inset 3px 0 0 var\(--cyan\)/);
});

test("r3: Psycho chip keyed, flip hook resets on Squad change, Storybook-aware current Squad, Normal phone colours", () => {
  assert.ok(src("App.tsx").includes('<CrunchToggle key={props.squadId} teamId={props.squadId} variant="psycho" />'));
  assert.match(src("CrunchToggle.tsx"), /setBusy\(false\); setFailed\(false\); \}, \[teamId\]/);
  assert.match(src("App.tsx"), /setCurrentSquadId\(resolveCurrentSquad\(view\?\.team\.id, blueprintTarget\?\.projectId\s*\?\?\s*sbTarget\?\.projectId, deviceRole\)\)/);
  const b = src("boring.css");
  assert.match(b, /html\[data-vibe="boring"\] \.btn\.phone-crunch-btn\.on \{[^}]*box-shadow: inset 3px 0 0 var\(--accent\)/);
  assert.match(b, /\.btn\.phone-crunch-btn\[data-failed\] \{ color: var\(--st-err/);
  assert.ok(!/phone-crunch-btn[^{]*\{[^}]*opacity: (?!1;)/.test(b));
});

test("idea-1339 m7: Desk/Usage Crunch pill names the Squad, Squad pages omit it, and long names truncate with full title", async () => {
  const reactUrl = import.meta.resolve("react");
  const longName = "Super Long Squad Name That Would Blow Out The Topbar Layout";
  let mockTeam = { id: "vs", name: "VibeSquad", vibeMode: false, lanes: [{ id: "bug", crunch: true }, { id: "ui" }] };
  globalThis.__ctUiMock = { getTeams: () => [mockTeam] };
  const hooksData = `data:text/javascript;base64,${Buffer.from(
    `export * from ${JSON.stringify(reactUrl)};
export const useState = (i) => [typeof i === "function" ? i() : i, () => {}];
export const useRef = (i) => ({ current: i });
export const useEffect = () => {};
export const useCallback = (fn) => fn;`,
  ).toString("base64")}`;
  const teamsData = `data:text/javascript;base64,${Buffer.from(
    `export const getTeams = () => globalThis.__ctUiMock.getTeams();
export const useTeams = () => globalThis.__ctUiMock.getTeams();
export const saveTeams = async () => ({ disk: true });
export const resetTeamsToDisk = () => {};`,
  ).toString("base64")}`;
  const cmUrl = new URL("../src/crunchMode.ts", import.meta.url).href;
  const ctCode = transformSync("CrunchToggle.tsx", src("CrunchToggle.tsx"), {
    lang: "tsx",
    jsx: { runtime: "classic" },
  })
    .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
    .replace(/from "react"/, `from ${JSON.stringify(hooksData)}`)
    .replace(/from "\.\/crunchMode"/, `from ${JSON.stringify(cmUrl)}`)
    .replace(/from "\.\/useSkin"/, `from ${JSON.stringify(`data:text/javascript,${encodeURIComponent("export const useSkin = () => globalThis.__ctUiMock.skin === true;")}`)}`)
    .replace(/from "\.\/teams"/, `from ${JSON.stringify(teamsData)}`);
  const { CrunchToggle } = await import(`data:text/javascript;base64,${Buffer.from(ctCode).toString("base64")}`);
  const textOf = (el) => renderToStaticMarkup(el).replace(/<[^>]+>/g, "");

  try {
    // Squad page (showSquad false/omitted): no "· <Squad>" in visible text, tooltip + aria still name the Squad.
    const squadEl = CrunchToggle({ teamId: "vs", variant: "boring", showSquad: false });
    assert.equal(textOf(squadEl), "Crunch all lanes off (1 lane overrides)");
    assert.ok(!textOf(squadEl).includes("· VibeSquad"));
    assert.match(squadEl.props.title, /· VibeSquad:/);
    assert.equal(squadEl.props["aria-label"], "Crunch all lanes off (1 lane overrides) · VibeSquad");

    // New look: plain name, and the areas with their own setting are named in the tooltip only.
    globalThis.__ctUiMock.skin = true;
    const plainEl = CrunchToggle({ teamId: "vs", variant: "boring" });
    assert.equal(textOf(plainEl), "Crunch mode off");
    assert.match(plainEl.props.title, /1 area has its own setting\. Click to turn on/);
    assert.equal(textOf(CrunchToggle({ teamId: "vs", variant: "phone" })).includes("Crunch mode"), false, "the phone keeps its words");
    globalThis.__ctUiMock.skin = false;

    // Desk/Usage page (showSquad true): appends "· <Squad>" and keeps override suffix.
    const deskEl = CrunchToggle({ teamId: "vs", variant: "boring", showSquad: true });
    assert.equal(textOf(deskEl), "Crunch all lanes off (1 lane overrides) · VibeSquad");
    assert.match(renderToStaticMarkup(deskEl), /class="boring-crunch-squad" data-testid="crunch-toggle-squad">VibeSquad<\/span>/);
    assert.match(deskEl.props.title, /· VibeSquad:/);
    assert.equal(deskEl.props["aria-label"], "Crunch all lanes off (1 lane overrides) · VibeSquad");

    // Long Squad name: rendered in the truncating .boring-crunch-squad span with full name preserved in title + aria-label.
    mockTeam = { id: "long", name: longName, vibeMode: true, lanes: [] };
    const longEl = CrunchToggle({ teamId: "long", variant: "boring", showSquad: true });
    assert.equal(textOf(longEl), `Crunch all lanes on · ${longName}`);
    assert.ok(longEl.props.title.includes(longName), "full Squad name in title");
    assert.equal(longEl.props["aria-label"], `Crunch all lanes on · ${longName}`);
  } finally {
    delete globalThis.__ctUiMock;
  }

  // CSS truncation rule sits before the B18a/c marker and dims by colour only (no opacity).
  const b = src("boring.css");
  const ruleIdx = b.indexOf(".boring-crunch-squad");
  assert.ok(ruleIdx > 0 && ruleIdx < b.indexOf("/* B18a/c visual (@bor) */"), "truncation rule stays outside B18/D4 marker sections");
  assert.match(b, /\.boring-crunch-squad \{[^}]*max-width:[^;]+;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/);
});
