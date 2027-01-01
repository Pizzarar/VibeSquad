import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";

// prefs.ts reads localStorage lazily; give it an in-memory one before it loads.
const mem = new Map();
const fakeStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => void mem.set(k, String(v)),
  removeItem: (k) => void mem.delete(k),
};
Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true, writable: true });

const P = await import("../src/prefs.ts");
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");

const fresh = (seed = {}) => {
  mem.clear();
  for (const [k, v] of Object.entries(seed)) mem.set(k, v);
  P._resetPrefsCache();
};

test("defaults: every pref has a default that passes its own validation", () => {
  fresh();
  for (const d of P.PREF_DEFS) {
    assert.ok(d.key in P.PREF_DEFAULTS, `${d.key} has a default`);
    assert.equal(P.coercePref(d.key, P.PREF_DEFAULTS[d.key]), P.PREF_DEFAULTS[d.key], `${d.key} default is valid`);
    assert.equal(P.getPref(d.key), P.PREF_DEFAULTS[d.key]);
  }
  // The neon-noir identity and today's behaviour stay the default.
  assert.equal(P.getPref("app.accent"), "cyan");
  assert.equal(P.getPref("chat.sendKey"), "enter");
  assert.equal(P.getPref("app.restoreLastView"), true);
  assert.equal(P.getPref("chat.timestampFormat"), "relative");
  assert.equal(P.getPref("notify.finished"), true, "push already sent finished; default keeps it");
  assert.equal(P.getPref("notify.usageAlert"), true, "usage-alert pushes default on");
});

test("set persists to vs.prefs.v1 and survives a reload", () => {
  fresh();
  assert.equal(P.setPref("app.density", "compact"), true);
  assert.equal(P.setPref("chat.fontSize", 17), true);
  assert.deepEqual(JSON.parse(mem.get(P.PREFS_KEY)), { "app.density": "compact", "chat.fontSize": 17 });
  P._resetPrefsCache(); // simulate reload
  assert.equal(P.getPref("app.density"), "compact");
  assert.equal(P.getPref("chat.fontSize"), 17);
});

test("invalid values are refused", () => {
  fresh();
  assert.equal(P.setPref("app.density", "huge"), false);
  assert.equal(P.setPref("chat.fontSize", 99), false);
  assert.equal(P.setPref("app.confirmClose", "yes"), false);
  assert.equal(P.getPref("app.density"), "comfortable");
  // A corrupt blob falls back to defaults key by key.
  fresh({ [P.PREFS_KEY]: JSON.stringify({ "app.density": "nope", "chat.fontSize": 16, bogus: 1 }) });
  assert.equal(P.getPref("app.density"), "comfortable");
  assert.equal(P.getPref("chat.fontSize"), 16);
  fresh({ [P.PREFS_KEY]: "{not json" });
  assert.equal(P.getPref("chat.fontSize"), 14);
});

test("migration: legacy vs.right-dock.* and vs.push.enabled fold into vs.prefs.v1", () => {
  fresh({ "vs.right-dock.open": "true", "vs.right-dock.tab": "Files", "vs.right-dock.width": "480", "vs.push.enabled": "1" });
  assert.equal(P.getPref("layout.rightDockOpen"), true);
  assert.equal(P.getPref("layout.rightDockTab"), "Files");
  assert.equal(P.getPref("layout.rightDockWidth"), 480);
  assert.equal(P.getPref("notify.push"), true);
  const blob = JSON.parse(mem.get(P.PREFS_KEY));
  assert.equal(blob["layout.rightDockTab"], "Files");
  assert.equal(blob["notify.push"], true);
  // Old keys stay readable and untouched.
  assert.equal(mem.get("vs.right-dock.tab"), "Files");
  assert.equal(mem.get("vs.push.enabled"), "1");
});

test("migration: the legacy key stays the source of truth and writes mirror back", () => {
  fresh({ "vs.right-dock.width": "400" });
  assert.equal(P.getPref("layout.rightDockWidth"), 400);
  mem.set("vs.right-dock.width", "520"); // RightDock still writes the old key directly
  assert.equal(P.getPref("layout.rightDockWidth"), 520);
  P.setPref("layout.rightDockOpen", true);
  assert.equal(mem.get("vs.right-dock.open"), "true");
  // Garbage in an old key is ignored (falls back to the migrated copy), not crashed on.
  mem.set("vs.right-dock.width", "abc");
  assert.equal(P.getPref("layout.rightDockWidth"), 400);
});

test("reset: one pref and a whole section; push is never reset", () => {
  fresh({ "vs.push.enabled": "1" });
  P.setPref("chat.fontSize", 18);
  P.setPref("chat.sendKey", "ctrl-enter");
  P.setPref("app.density", "compact");
  P.resetPref("chat.fontSize");
  assert.equal(P.getPref("chat.fontSize"), 14);
  assert.equal(P.isDefault("chat.fontSize"), true);
  P.setPref("notify.sound", true);
  const reset = P.resetSection("notifications");
  assert.ok(!reset.includes("notify.push"));
  assert.equal(P.getPref("notify.sound"), false);
  assert.equal(P.getPref("notify.push"), true);
  P.resetSection("chat");
  assert.equal(P.getPref("chat.sendKey"), "enter");
  assert.equal(P.getPref("app.density"), "compact", "other sections untouched");
});

test("export → import round-trips", () => {
  fresh();
  P.setPref("app.accent", "magenta");
  P.setPref("newAgent.folder", "C:/proj/app");
  const file = P.exportPrefs();
  fresh();
  const r = P.importPrefs(file);
  assert.equal(r.ok, true);
  assert.equal(P.getPref("app.accent"), "magenta");
  assert.equal(P.getPref("newAgent.folder"), "C:/proj/app");
});

test("import validation: wrong shapes are rejected whole, bad keys are skipped", () => {
  fresh();
  for (const bad of ["nope", "[]", "{}", JSON.stringify({ kind: "other", version: 1, prefs: {} }), JSON.stringify({ kind: P.PREFS_EXPORT_KIND, version: 2, prefs: {} }), JSON.stringify({ kind: P.PREFS_EXPORT_KIND, version: 1, prefs: [] })]) {
    const r = P.importPrefs(bad);
    assert.equal(r.ok, false, bad);
  }
  const r = P.importPrefs(JSON.stringify({ kind: P.PREFS_EXPORT_KIND, version: 1, prefs: { "chat.fontSize": 16, "chat.sendKey": "shift", "notify.push": true, "x.y": 1 } }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.applied, ["chat.fontSize"]);
  assert.deepEqual(r.skipped.sort(), ["chat.sendKey", "notify.push", "x.y"]);
  assert.equal(P.getPref("chat.fontSize"), 16);
  assert.equal(P.getPref("notify.push"), false, "import never flips the push subscription");
});

test("palette: every visible setting has a 'Settings: <name>' entry", () => {
  const items = P.settingsPaletteItems();
  const labels = items.map((i) => i.label);
  for (const d of P.visiblePrefDefs()) assert.ok(labels.includes(`Settings: ${d.label}`), d.label);
  for (const x of P.EXTRA_SETTINGS) assert.ok(labels.includes(`Settings: ${x.plainLabel ?? x.label}`), x.label);
  assert.ok(items.every((i) => i.id.startsWith("setting:") && i.label.startsWith("Settings: ")));
  assert.equal(new Set(items.map((i) => i.id)).size, items.length, "ids unique");
  assert.ok(!labels.some((l) => /Right dock/.test(l)), "hidden layout prefs are not settings");
  const cp = src("CommandPalette.tsx");
  assert.match(cp, /settingsPaletteItems\(\)/);
  assert.match(cp, /id\.startsWith\("setting:"\)/);
});

test("new look: plain setting names, and the old names still find them; the old look keeps its names", () => {
  const renamed = P.EXTRA_SETTINGS.filter((x) => x.plainLabel);
  assert.ok(renamed.length >= 5);
  fresh({ "vs.skin": "final-mock" });
  for (const x of renamed) {
    assert.equal(P.searchSettings(x.label).find((h) => h.id === x.id)?.label, x.plainLabel, `old name finds ${x.id}`);
    assert.ok(P.searchSettings(x.plainLabel).some((h) => h.id === x.id));
    const item = P.settingsPaletteItems().find((i) => i.id === `setting:${x.id}`);
    assert.equal(item.label, `Settings: ${x.plainLabel}`);
    assert.ok(item.keywords.includes(x.label), "Ctrl+K gets the old name too");
  }
  fresh({ "vs.skin": "off" });
  for (const x of renamed) assert.equal(P.searchSettings(x.label).find((h) => h.id === x.id)?.label, x.label);
  assert.equal(P.searchSettings("Chat size limits").length, 0);
  fresh();
});

test("search finds settings by label across sections, including rehoused ones", () => {
  assert.deepEqual(P.searchSettings("send key").map((h) => h.id), ["chat.sendKey"]);
  assert.ok(P.searchSettings("profile").some((h) => h.section === "profiles"));
  assert.ok(P.searchSettings("profile").some((h) => h.id === "newAgent.profile"));
  assert.ok(P.searchSettings("update channel").some((h) => h.section === "about"));
  assert.ok(P.searchSettings("SCALE").some((h) => h.id === "ui-scale"));
  // B5: the per-project Studio toggle is findable by name and by the EFI view it replaces.
  for (const q of ["storybook studio", "studio", "efi"]) assert.ok(P.searchSettings(q).some((h) => h.id === "storybook-studio" && h.section === "projects"), q);
  assert.deepEqual(P.searchSettings("   "), []);
  assert.deepEqual(P.searchSettings("zzzz"), []);
});

test("composer send key", () => {
  const k = (o = {}) => ({ key: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...o });
  assert.equal(P.composerKeyAction(k(), "enter"), "send");
  assert.equal(P.composerKeyAction(k({ shiftKey: true }), "enter"), "newline");
  assert.equal(P.composerKeyAction(k({ ctrlKey: true }), "enter"), "interrupt");
  assert.equal(P.composerKeyAction(k(), "ctrl-enter"), "newline");
  assert.equal(P.composerKeyAction(k({ ctrlKey: true }), "ctrl-enter"), "send");
  assert.equal(P.composerKeyAction(k({ metaKey: true }), "ctrl-enter"), "send");
  assert.equal(P.composerKeyAction(k({ ctrlKey: true, shiftKey: true }), "ctrl-enter"), "interrupt");
  assert.equal(P.composerKeyAction(k({ key: "a" }), "ctrl-enter"), null);
});

test("alert gating and tool-call collapse", () => {
  const prefs = { "notify.permission": true, "notify.needsYou": false, "notify.finished": true, "notify.errored": false };
  assert.equal(P.alertEnabled("permission", prefs), true);
  assert.equal(P.alertEnabled("needs-you", prefs), false);
  assert.equal(P.alertEnabled("finished", prefs), true);
  assert.equal(P.alertEnabled("error", prefs), false);
  assert.equal(P.toolStartsExpanded(false, true), false);
  assert.equal(P.toolStartsExpanded(true, true), true, "failed stays expanded");
  assert.equal(P.toolStartsExpanded(false, false), true);
});

test("timestamp format + getters for block 2", () => {
  // R15: absolute stamps are US Eastern ("8:00 AM ET"); 2026-11-02 is EST (UTC-5).
  const now = Date.UTC(2026, 10, 2, 20, 0, 0);
  const iso = new Date(Date.UTC(2026, 10, 2, 19, 55, 0)).toISOString();
  assert.equal(P.formatTimestamp(iso, "relative", now), "5m ago");
  assert.equal(P.formatTimestamp(iso, "absolute", now), "2:55 PM ET");
  assert.equal(P.formatTimestamp(iso, "both", now), "2:55 PM ET · 5m ago");
  assert.match(P.formatTimestamp(new Date(Date.UTC(2026, 9, 30, 13, 5)).toISOString(), "absolute", now), /^2026-10-30 9:05 AM ET$/);
  assert.equal(P.formatTimestamp("nope", "both", now), "");
  fresh();
  P.setPref("chat.timestampFormat", "both");
  assert.equal(P.getTimestampFormat(), "both");
  P.setPref("app.restoreLastView", false);
  assert.equal(P.getRestoreLastView(), false);
});

test("confirm-on-close guard lives on the drafts beforeunload hook", async () => {
  const D = await import("../src/drafts.ts");
  const ev = () => ({ prevented: false, preventDefault() { this.prevented = true; } });
  D.setCloseGuard(null);
  let e = ev();
  assert.equal(D.onBeforeUnload(e), false);
  assert.equal(e.prevented, false);
  D.setCloseGuard(() => true);
  e = ev();
  assert.equal(D.onBeforeUnload(e), true);
  assert.equal(e.prevented, true);
  assert.equal(e.returnValue, "");
  D.setCloseGuard(null);
  assert.match(src("App.tsx"), /setCloseGuard\(\(\) => !DEMO && getPref\("app\.confirmClose"\) && membersRef\.current\.some\(\(m\) => m\.agent\.status === "running"\)\)/);
});

test("B9: Legacy: Psycho mode toggle lives in About, backed by app.vibe; no Layout vibe row under App", () => {
  const home = src("SettingsHome.tsx");
  assert.match(home, /data-testid="settings-legacy-psycho-toggle"/);
  assert.match(home, /data-testid="settings-legacy-psycho-off"[^>]*onClick=\{\(\) => setVibe\("boring"\)\}/);
  assert.match(home, /data-testid="settings-legacy-psycho-on"[^>]*onClick=\{\(\) => setVibe\("fun"\)\}/);
  assert.match(home, /aria-pressed=\{vibe === "fun"\}/);
  assert.match(home, /Normal is the default\. Turn off here anytime to return\./);
  assert.ok(!/legacy-psycho-toggle" type="checkbox"/.test(home));
  const app = src("App.tsx");
  assert.match(app, /consumeVibeMigratedToast\(\)\) showPinToast\("Normal is now the default\. Psycho lives in Settings › About › Legacy: Psycho mode\."\)/);
  assert.match(app, /\(focus \|\| pinFocused\) && \(\s*<button[^>]*data-testid="psycho-focus-normal-btn"[\s\S]*?setPref\("app\.vibe", "boring"\)/);
  assert.match(home, /Legacy: Psycho mode/);
  assert.match(home, /\{n\.id === "about" && <About/);
  assert.ok(!P.visiblePrefDefs().some((d) => d.key === "app.vibe" || d.label === "Layout vibe"));
});

test("Settings home: one entry point, all sections, rehoused Projects/Remote/Runner/Specialists, note, push moved", () => {
  const home = src("SettingsHome.tsx");
  for (const label of ["App", "Chat", "Notifications", "New Agent defaults", "Projects", "Remote Control", "Models & Providers", "Specialists", "About"]) assert.ok(home.includes(`label: "${label}"`), label);
  assert.match(home, /Agents keep running when you close this window — they live in the VibeSquad runner./);
  assert.match(home, /projects: \["teams"\], runner: \["runner"\], profiles: \["profiles"\], remote: \["remote"\]/);
  assert.match(home, /<TeamSettingsModal embedded parts=\{\["account"\]\}/);
  assert.match(home, /Who does what, and which model does it\./);
  assert.match(home, /<PushNotificationControls \/>/);
  const app = src("App.tsx");
  assert.match(app, /modal === "settings" && \(\s*<SettingsHome/);
  assert.doesNotMatch(app, /<PushNotificationControls \/>/, "push toggle lives in Settings › Notifications now");
  assert.match(app, /⚙ SETTINGS/);
  // The standalone modal still renders every part when no parts are passed.
  const modal = src("TeamSettingsModal.tsx");
  assert.match(modal, /const show = \(p: TeamSettingsPart\) => !parts \|\| parts\.includes\(p\);/);
  assert.doesNotMatch(modal, /Cast reference/);
});

test("Projects settings helpers: old team link, save round trip preserving hidden fields, add project, deep-link reveal, undo index shift", async () => {
  const PS = await import("../src/projectsSettings.ts");

  // Old saved "team" section link goes to Projects.
  assert.equal(P.normalizeHomeSection("team"), "projects");
  assert.equal(P.normalizeHomeSection("projects"), "projects");
  assert.equal(P.normalizeHomeSection("remote"), "remote");
  assert.equal(P.normalizeHomeSection("bogus"), "app");

  // Moved setting sections.
  assert.equal(P.EXTRA_SETTINGS.find((s) => s.id === "user-name")?.section, "app");
  assert.equal(P.EXTRA_SETTINGS.find((s) => s.id === "lan")?.section, "remote");
  for (const id of ["teams", "path-matchers", "crunch-mode", "storybook-studio", "token-thresholds"]) {
    assert.equal(P.EXTRA_SETTINGS.find((s) => s.id === id)?.section, "projects", id);
  }

  // Byte-for-byte equal save for unchanged project, including absent token fields, non-slugged id, hidden fields, and lanes.
  const baseTeam = {
    id: "Legacy_ID",
    name: "My App",
    color: "#112233",
    paths: ["my-app"],
    lanes: [{ id: "main", name: "Main", aliases: ["core"], state: "pinned", extraLaneField: "keep-me" }],
    controller: "one-chat",
    direction: { priority: "high", polishStopped: true },
    quickLanes: { bugs: "bug-box" },
    folder: "Active",
    main: true,
    unknownExtra: { nested: [1, 2, 3] },
  };
  const baseRaw = JSON.stringify(baseTeam);
  const unchangedClone = JSON.parse(baseRaw);
  const savedUnchanged = PS.prepareTeamsForSave([unchangedClone], [baseTeam]);
  assert.equal(savedUnchanged[0], baseTeam);
  assert.equal(JSON.stringify(savedUnchanged[0]), baseRaw);
  assert.equal("brainstormWarnTokens" in savedUnchanged[0], false);

  // Editing name preserves id, hidden fields, lanes, aliases, and absent token fields.
  const edited = { ...JSON.parse(baseRaw), name: "Renamed App" };
  const savedEdited = PS.prepareTeamsForSave([edited], [baseTeam]);
  assert.equal(savedEdited[0].id, "Legacy_ID");
  assert.equal(savedEdited[0].name, "Renamed App");
  assert.deepEqual(savedEdited[0].lanes, baseTeam.lanes);
  assert.equal(savedEdited[0].controller, "one-chat");
  assert.deepEqual(savedEdited[0].direction, baseTeam.direction);
  assert.deepEqual(savedEdited[0].quickLanes, baseTeam.quickLanes);
  assert.equal(savedEdited[0].folder, "Active");
  assert.equal(savedEdited[0].main, true);
  assert.deepEqual(savedEdited[0].unknownExtra, baseTeam.unknownExtra);
  assert.equal("brainstormWarnTokens" in savedEdited[0], false);

  // Add project derives unique slug id from name and keeps only name + folder.
  const added1 = PS.createProjectDef("Cool Game!", "cool-game-", [{ id: "other" }]);
  assert.deepEqual(added1, { id: "cool-game", name: "Cool Game!", color: "#00f0ff", lanes: [], paths: ["cool-game-"] });
  const added2 = PS.createProjectDef("Cool Game!", "   ", [added1]);
  assert.deepEqual(added2, { id: "cool-game-2", name: "Cool Game!", color: "#00f0ff", lanes: [], paths: [] });

  // Deep links reveal the right row and open Advanced only for token-thresholds.
  const list = [{ id: "first" }, { id: "second" }];
  assert.equal(PS.revealProjectSettingTarget("teams", list, "second"), null);
  assert.deepEqual(PS.revealProjectSettingTarget("path-matchers", list, "second"), { index: 0, openAdvanced: false });
  assert.deepEqual(PS.revealProjectSettingTarget("token-thresholds", list, "second"), { index: 0, openAdvanced: true });
  assert.deepEqual(PS.revealProjectSettingTarget("crunch-mode", list, "second"), { index: 1, openAdvanced: false });
  assert.deepEqual(PS.revealProjectSettingTarget("storybook-studio", list, "second"), { index: 1, openAdvanced: false });
  assert.equal(PS.revealProjectSettingTarget("lan", list, "second"), null);

  // Remove/Undo index shifting.
  assert.deepEqual([...PS.shiftIndexSetOnRemove(new Set([0, 1, 3]), 1)], [0, 2]);
  assert.deepEqual([...PS.shiftIndexSetOnInsert(new Set([0, 2]), 1)], [0, 3]);
});

test("nit 1: every jumpable setting has a data-setting-id anchor in the component that renders it", () => {
  const rendered = ["SettingsHome.tsx", "TeamSettingsModal.tsx", "RunnerSettingsSection.tsx", "ModelModesSection.tsx", "RoleEditors.tsx"].map(src).join("\n");
  const anchors = new Set();
  for (const m of rendered.matchAll(/data-setting-id=(?:"([^"]+)"|\{([^}]*)\})/g)) {
    if (m[1]) anchors.add(m[1]);
    else for (const s of m[2].matchAll(/"([a-z][a-z.-]*)"/g)) anchors.add(s[1]);
  }
  for (const s of P.EXTRA_SETTINGS) assert.ok(anchors.has(s.id), `anchor for ${s.id}`);
  // Prefs rows carry their key; the old section-level wrapper id (which shadowed "profiles") is gone.
  assert.match(src("SettingsHome.tsx"), /data-setting-id=\{k\}/);
  assert.doesNotMatch(src("SettingsHome.tsx"), /data-setting-id=\{n\.id\}/);
});

test("nit 1: flashSettingTarget scrolls to, opens and flashes the real element", async () => {
  const mk = (attrs) => {
    const el = { attrs: { ...attrs }, clicks: 0, scrolled: null };
    el.getAttribute = (n) => (n in el.attrs ? el.attrs[n] : null);
    el.setAttribute = (n, v) => void (el.attrs[n] = v);
    el.removeAttribute = (n) => void delete el.attrs[n];
    el.click = () => el.clicks++;
    el.scrollIntoView = (o) => (el.scrolled = o);
    return el;
  };
  const row = mk({ "data-setting-id": "lan" });
  const tab = mk({ "data-setting-id": "paseo-providers", role: "tab", "aria-selected": "false" });
  const seen = [];
  const root = { querySelector: (sel) => (seen.push(sel), sel.includes('"lan"') ? row : sel.includes('"paseo-providers"') ? tab : null) };
  assert.equal(P.flashSettingTarget(root, "lan", 5), true);
  assert.equal(seen[0], '[data-setting-id="lan"]');
  assert.deepEqual(row.scrolled, { block: "center" });
  assert.equal(row.getAttribute("data-flash"), "");
  assert.equal(row.clicks, 0, "plain rows are not clicked");
  assert.equal(P.flashSettingTarget(root, "paseo-providers", 5), true);
  assert.equal(tab.clicks, 1, "a Paseo tab target is selected");
  tab.attrs["aria-selected"] = "true";
  P.flashSettingTarget(root, "paseo-providers", 5);
  assert.equal(tab.clicks, 1, "an already-selected tab is not toggled");
  assert.equal(P.flashSettingTarget(root, "nope"), false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(row.getAttribute("data-flash"), null, "flash clears");
});

test("nit 2: New Agent re-applies the default profile once profiles load, unless the user picked one", () => {
  const before = (n) => (n === "Implement - Sonnet" ? n : undefined); // built-in pack only
  const after = (n) => (["Implement - Sonnet", "My Custom"].includes(n) ? n : undefined);
  assert.equal(P.defaultNewAgentProfile("", after), "Implement - Sonnet");
  assert.equal(P.defaultNewAgentProfile("My Custom", before), "Implement - Sonnet", "custom default not loaded yet");
  assert.equal(P.reapplyDefaultProfile("Implement - Sonnet", "My Custom", after, false), "My Custom");
  assert.equal(P.reapplyDefaultProfile("Implement - Sonnet", "My Custom", after, true), null, "user's pick wins");
  assert.equal(P.reapplyDefaultProfile("My Custom", "My Custom", after, false), null, "already showing");
  assert.equal(P.reapplyDefaultProfile("Implement - Sonnet", "", after, false), null, "no pref: leave it");
  assert.equal(P.reapplyDefaultProfile("Implement - Sonnet", "Gone", after, false), null, "missing profile: leave it");
  const ta = src("TeamActions.tsx");
  assert.match(ta, /reapplyDefaultProfile\(profileName, getPref\("newAgent\.profile"\), resolveProfile, userPickedProfile\.current\)/);
  assert.match(ta, /\}, \[profiles\]\);/);
  assert.match(ta, /const pickProfile = \(name: string\) => \{\s*userPickedProfile\.current = true;/);
});

test("nit 3: no unused .settings-hit rule", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /\.settings-hit\b/);
});

test("push filter (server): per-event toggles persist in settings.json and gate the watcher; missing = send", async () => {
  const { mkdtempSync, rmSync, readFileSync: rf } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const US = await import("../server/user-settings.mjs");
  const { pushKindEnabled } = await import("../server/push.mjs");
  const home = mkdtempSync(join(tmpdir(), "vs-push-events-"));
  try {
    assert.equal(US.loadUserSettings(home).pushEvents, undefined, "no file: no filter");
    US.saveUserSettings({ userName: "x", pushEvents: { permission: true, needsYou: false, finished: "nope", bogus: false } }, home);
    assert.deepEqual(JSON.parse(rf(join(home, "settings.json"), "utf8")).pushEvents, { permission: true, needsYou: false }, "only explicit booleans for known keys");
    // Other patches keep it.
    US.saveUserSettings({ lanEnabled: true }, home);
    const ev = US.loadUserSettings(home).pushEvents;
    assert.deepEqual(ev, { permission: true, needsYou: false });
    assert.equal(pushKindEnabled("permission", ev), true);
    assert.equal(pushKindEnabled("needs-you", ev), false);
    assert.equal(pushKindEnabled("needs-" + "au" + "b", ev), false, "legacy needs label maps to needsYou");
    assert.equal(pushKindEnabled("finished", ev), true, "unset = send");
    assert.equal(pushKindEnabled("error", { errored: false }), false);
    assert.equal(pushKindEnabled("error", undefined), true);
    assert.equal(pushKindEnabled("usage-alert", undefined), true, "usage-alert defaults on");
    assert.equal(pushKindEnabled("usage-alert", { usageAlert: false }), false, "usage-alert honors usageAlert=false");
    assert.equal(pushKindEnabled("usage-alert", { usageAlert: true }), true);
    US.saveUserSettings({ pushEvents: { ...ev, usageAlert: false } }, home);
    assert.deepEqual(US.loadUserSettings(home).pushEvents, { permission: true, needsYou: false, usageAlert: false });
    assert.equal(pushKindEnabled("something-new", { permission: false }), true, "unknown kind = send");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  const push = readFileSync(new URL("../server/push.mjs", import.meta.url), "utf8");
  assert.match(push, /if \(pushKindEnabled\(note\.kind\)\) broadcastWebPush\(note\)/);
  assert.doesNotMatch(push, /export async function sendTestPush[\s\S]{0,400}pushKindEnabled/, "test push is never filtered");
  assert.match(readFileSync(new URL("../server/vibesquad-api.mjs", import.meta.url), "utf8"), /if \(body && "pushEvents" in body\) patch\.pushEvents = body\.pushEvents;/);
});

test("push filter (client): toggles sync through /__vibesquad/settings; copy no longer says push ignores them", () => {
  assert.deepEqual(P.pushEventsFromPrefs({ "notify.permission": true, "notify.needsYou": false, "notify.finished": true, "notify.errored": false, "notify.usageAlert": true }), { permission: true, needsYou: false, finished: true, errored: false, usageAlert: true });
  assert.deepEqual(P.pushEventsFromPrefs({ "notify.permission": true, "notify.needsYou": false, "notify.finished": true, "notify.errored": false, "notify.usageAlert": false }), { permission: true, needsYou: false, finished: true, errored: false, usageAlert: false });
  const n = src("notifications.tsx");
  assert.match(n, /\(opts\?\.fetchFn \?\? fetch\)\("\/__vibesquad\/settings", \{ method: "POST"[^)]*JSON\.stringify\(\{ pushEvents \}\)/);
  assert.match(n, /subscribePrefs\(syncPushEvents\)/);
  const home = src("SettingsHome.tsx");
  assert.doesNotMatch(home, /Push alerts are sent by the server for every event/);
  assert.match(home, /in push notifications/);
});

test("Remote Control section in Settings: saveRemoteAccess persists remote.enabled and UI exposes Remote Control & Link Device", async () => {
  const { mkdtempSync, rmSync, readFileSync: rf } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const US = await import("../server/user-settings.mjs");
  const home = mkdtempSync(join(tmpdir(), "vs-remote-access-"));
  try {
    assert.equal(US.loadUserSettings(home).remote, undefined);
    const enabledCfg = US.saveRemoteAccess(true, home);
    assert.equal(enabledCfg.remote.enabled, true);
    assert.equal(JSON.parse(rf(join(home, "settings.json"), "utf8")).remote.enabled, true);
    const disabledCfg = US.saveRemoteAccess(false, home);
    assert.equal(disabledCfg.remote.enabled, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  const homeSrc = src("SettingsHome.tsx");
  assert.ok(homeSrc.includes('label: "Remote Control"'));
  assert.match(homeSrc, /remote: \["remote"\]/);
  const modalSrc = src("TeamSettingsModal.tsx");
  assert.match(modalSrc, /data-testid="remote-control-section"/);
  assert.match(modalSrc, /data-testid="settings-remote-enabled-toggle"/);
  assert.match(modalSrc, /data-testid="settings-open-pair-device-btn"/);
  assert.match(modalSrc, /<PairDeviceModal/);
});

test("Settings search finds the start-at-login toggle, which surfaces failures", () => {
  assert.ok(P.searchSettings("login").some((h) => h.id === "start-at-login"));
  assert.ok(P.searchSettings("start at login").some((h) => h.id === "start-at-login"));
  const modalSrc = src("TeamSettingsModal.tsx");
  assert.match(modalSrc, /data-testid="start-at-login-error"/);
  assert.match(modalSrc, /d\.ok === false/);
});

test("P2: Settings has no Paseo tab or Paseo import UI; Models & Providers moved out first", () => {
  const home = src("SettingsHome.tsx");
  assert.doesNotMatch(home, /id: "paseo"|label: "Paseo"/);
  assert.match(home, /id: "runner", label: "Models & Providers"/);
  const team = src("TeamSettingsModal.tsx");
  assert.doesNotMatch(team, /PaseoSettingsSection|Re-import \/ Sync from Paseo|importFromPaseo|PASEO ONLY/);
  assert.match(team, /<RunnerSettingsSection \/>/);
  assert.ok(!existsSync(new URL("../src/PaseoSettingsSection.tsx", import.meta.url)));
  assert.doesNotMatch(src("DrawerHeader.tsx"), /Open in Paseo|buildAgentDeepLink/);
  assert.doesNotMatch(src("App.tsx"), /Connecting to Paseo|works with Paseo \(pinned/);
});

test("P2: the Setup Checklist has no Paseo item", () => {
  const fr = src("FirstRunModal.tsx");
  assert.doesNotMatch(fr, /Paseo|paseo/);
  assert.match(fr, /checklist-row-|<Row id="claude"/);
});

test("resetting a section leaves its hidden settings as they are", () => {
  fresh();
  const hidden = { "app.vibe": "fun", "layout.rightDockOpen": P.PREF_DEFAULTS["layout.rightDockOpen"] !== true, "layout.rightDockTab": "files", "keys.bindings": JSON.stringify({ search: ["Ctrl+Alt+S"] }) };
  for (const [k, v] of Object.entries(hidden)) {
    assert.equal(P.setPref(k, v), true, k);
    assert.notEqual(P.getPref(k), P.PREF_DEFAULTS[k], `${k} differs from its default`);
  }
  P.setPref("app.density", "compact");
  for (const section of ["app", "layout", "keys"]) {
    const reset = P.resetSection(section);
    assert.deepEqual(reset.filter((k) => P.prefDef(k).hidden), []);
  }
  assert.equal(P.getPref("app.density"), "comfortable");
  for (const [k, v] of Object.entries(hidden)) assert.equal(P.getPref(k), v, k);
});
