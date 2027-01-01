import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const source = readFileSync(new URL("../src/ShellV2PhoneTabs.tsx", import.meta.url), "utf8");
const { code } = transformSync("ShellV2PhoneTabs.tsx", source, { lang: "tsx", jsx: { runtime: "automatic" } });
const moduleCode = code.replace('import "./shellV2Cockpit.css";', "").replace(/from "([^"]+)"/g, (_, specifier) => {
  // Stub UI/browser-only dependencies not under test in this static tab-bar check.
  if (specifier === "./WorkingSignal") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const UnknownNote = ({ text }) => text; export const useLiveness = (fresh) => ({ known: Boolean(fresh), schedulerKnown: Boolean(fresh), link: 'up', note: '' });"))}`;
  if (specifier === "./BoringDecisionDesk") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const AskText = ({ text }) => text;"))}`;
  if (specifier === "./paseo") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const prepareMessage = () => async () => {};"))}`;
  if (specifier === "./homePortfolio") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const formatWaitingDuration = () => ''; export const homeTryLabel = (i) => i.label;"))}`;
  if (specifier === "./shellV2RailInitials") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const railInitials = (n) => n.slice(0, 2).toUpperCase();"))}`;
  if (specifier === "./skyZonesLogic") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const skyZonesFor = () => ({ overlord: { member: null } });"))}`;
  if (specifier === "./pixel") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const inkFor = () => '#000';"))}`;
  if (specifier === "./phoneBack") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const isPhoneBackPop = () => false;"))}`;
  if (specifier === "./shellV2TryMonitorLogic") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const buildKeepRef = (id) => `version:${id}`; export const keepTry = async () => {}; export const fetchTryOptions = async () => []; export const startTryOption = async () => {}; export const stopTryOption = async () => ({ stopped: true }); export const TRY_RELAY_UNAVAILABLE_MESSAGE = '';"))}`;
  if (specifier === "./TryFrameStage") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const TRY_FRAME_SANDBOX = 'allow-scripts allow-forms allow-pointer-lock'; export const useTryFrameHref = () => ({ href: null, pending: false, relay: false }); export const useTrySaveVault = () => ({ resetProjectSave: async () => {} }); export const TrySandboxedFrame = () => null;"))}`;
  if (specifier === "./decideCounts") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const isDecideCountDash = (c, u = 0) => c === null || (u > 0 && c === 0); export const formatDecideCount = (c, u = 0) => c === null ? '—' : u > 0 ? (c > 0 ? c + '+' : '—') : String(c); export const projectUnreadableCount = (globalUnreadable, unreadableByProject, projectId) => { const total = typeof globalUnreadable === 'number' && Number.isFinite(globalUnreadable) && globalUnreadable > 0 ? Math.floor(globalUnreadable) : 0; if (total === 0) return 0; if (!unreadableByProject || unreadableByProject.size === 0) return total; const key = projectId.trim().toLowerCase(); let attributedSum = 0; let own = 0; for (const [rawKey, rawVal] of unreadableByProject) { const norm = rawKey.trim().toLowerCase(); const count = typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal > 0 ? Math.floor(rawVal) : 0; if (!norm || count === 0) continue; attributedSum += count; if (norm === key) own += count; } if (attributedSum === 0) return total; return own + Math.max(0, total - attributedSum); }; export const isProjectDecideIncomplete = (inc, set, id) => inc && (!set || set.size === 0 || set.has(id.toLowerCase())); export const isAnyProjectDecideIncomplete = (inc, set, ids) => inc && (!set || set.size === 0 || ids.some((id) => set.has(id.toLowerCase())));"))}`;
  const path = specifier === "./returnDigest" ? new URL("../src/returnDigest.ts", import.meta.url).href : import.meta.resolve(specifier);
  return `from ${JSON.stringify(path)}`;
});
const { ShellV2PhoneTabs, countToTry, plainTryError } = await import(`data:text/javascript,${encodeURIComponent(moduleCode)}`);

test("phone tabs: Home, Chat, Timeline, Try, one Needs you entry with its count; no Decide, Direction, or Projects", () => {
  const props = { active: "Needs", onPick: () => {}, needsCount: 3 };
  const html = renderToStaticMarkup(ShellV2PhoneTabs(props));
  const tabs = [...html.matchAll(/id="shell-v2-phone-tab-(\w+)"[^>]+aria-selected="(true|false)"/g)];
  assert.deepEqual(tabs.map(([, id, selected]) => [id, selected]), [
    ["home", "false"],
    ["chat", "false"],
    ["timeline", "false"],
    ["try", "false"],
    ["needs", "true"],
  ]);
  assert.match(html, /Needs you<span class="shell-v2-decide-count"(?: aria-hidden="true")?>3<\/span>/);
  assert.doesNotMatch(html, /Decide|Direction|Projects/);
  assert.doesNotMatch(renderToStaticMarkup(ShellV2PhoneTabs({ ...props, needsCount: 0 })), /shell-v2-decide-count|Decide|Direction|Projects/);
  assert.match(renderToStaticMarkup(ShellV2PhoneTabs({ ...props, needsCount: 0, tryCount: 3 })), /Try<span class="shell-v2-decide-count">3<\/span>/);
  assert.match(renderToStaticMarkup(ShellV2PhoneTabs({ ...props, needsCount: 0, tryCount: "3+" })), /Try<span class="shell-v2-decide-count">3\+<\/span>/);
  assert.doesNotMatch(renderToStaticMarkup(ShellV2PhoneTabs({ ...props, needsCount: 0, tryCount: 0 })), /shell-v2-decide-count/);
  assert.doesNotMatch(renderToStaticMarkup(ShellV2PhoneTabs({ ...props, needsCount: 0, tryCount: null })), /shell-v2-decide-count/);
  assert.doesNotMatch(renderToStaticMarkup(ShellV2PhoneTabs({ ...props, needsCount: 0, tryCount: "" })), /shell-v2-decide-count/);
});

test("countToTry keeps the '+' suffix on partial digests and hides when partial count is 0", () => {
  const item = { kind: "preview", label: "HUD", href: "/__fixture/preview.html" };
  assert.equal(countToTry({ projects: [{ projectId: "alpha", playable: [item, { ...item, label: "Map", href: "/__fixture/map.html" }] }] }), 2);
  assert.equal(countToTry({ registryFault: { title: "Unavailable" }, projects: [{ projectId: "alpha", playable: [item] }] }), "1+");
  assert.equal(countToTry({ projects: [{ projectId: "alpha", playable: [item] }, { projectId: "beta" }] }), "1+");
  assert.equal(countToTry({ registryFault: { title: "Unavailable" }, projects: [{ projectId: "alpha", playable: [] }] }), null);
  assert.equal(countToTry(null), null);
});

test("phone tab navigation wraps and focuses the same tab it activates", () => {
  const actions = [];
  const { props } = ShellV2PhoneTabs({ active: "Home", onPick: tab => actions.push(tab), needsCount: 0 });
  const currentTarget = { querySelectorAll: () => Array.from({ length: 5 }, (_, index) => ({ focus: () => actions.push(index) })) };
  const preventDefault = () => actions.push("handled");
  props.onKeyDown({ key: "Tab", currentTarget, preventDefault });
  assert.deepEqual(actions, []);
  props.onKeyDown({ key: "ArrowLeft", currentTarget, preventDefault });
  assert.deepEqual(actions, ["handled", "Needs", 4]);
});

test("plainTryError keeps known plain messages and falls back on unknown server/runtime errors", () => {
  const fallback = "It could not be started. Try again.";
  assert.equal(plainTryError(new Error("Two builds are already being made. Try again when one is done."), fallback), "Two builds are already being made. Try again when one is done.");
  assert.equal(plainTryError(new Error("That work is no longer there."), fallback), "That work is no longer there.");
  assert.equal(plainTryError(new Error("Couldn't save that. Try again."), fallback), "Couldn't save that. Try again.");
  assert.equal(plainTryError(new Error("No Overlord chat is available for this project."), fallback), "No Overlord chat is available for this project.");

  // Unknown server errors, paths, stack traces, and non-Error causes must never leak raw text.
  for (const cause of [
    new Error("ENOENT: no such file or directory, open '/home/user/.vibesquad/secret.json'"),
    new Error("HTTP 500 Internal Server Error"),
    new Error("SyntaxError: Unexpected token '<' in JSON at position 0"),
    new Error("Failed to fetch"),
    new Error(""),
    "raw string error",
    null,
    undefined,
  ]) {
    assert.equal(plainTryError(cause, fallback), fallback);
  }
});
