// @bor B14b: Project Overview Living Signature restyle (docs/PLAN_BORING_MODE_B14.md Block 2).
// Renders <BoringApp>'s project overview and asserts the B13 Living
// Signature language: Art14 canon mini-busts with theme-aware src and state classes, the correct status text for
// Desk / Bugs (idle, running, needs-you) / lane rows, the calm segmented tabs, and WCAG >= 4.5:1 text contrast.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { transformSync } from "rolldown/utils";

const root = resolve(import.meta.dirname, "..");
const read = (...p) => readFileSync(resolve(root, ...p), "utf8");
const css = read("src", "boring.css");

// ---- Render harness (mirrors test/boring-mode.test.mjs): stub BoringAde's siblings, transpile, import <BoringApp>.
const dir = mkdtempSync(join(tmpdir(), "vs-bor-b14b-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const reactUrl = import.meta.resolve("react");
const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);

stub("DeskControllerFlip.mjs", "export const DeskControllerFlip = () => null;");
stub("BoringDirectionMenu.mjs", "export const BoringDirectionMenu = () => null; export const directionHoldLabel = () => 'Held';");
writeFileSync(join(dir, "teams.mjs"), `export const isHubLane = (team, lane) => lane.hub === true || (!team.lanes.some((l) => l.hub === true) && lane.id === team.id);
export const UNASSIGNED = { id: "_unassigned" };
export const countsAsNeedsYou = (member) =>
  Boolean(member.attention) && member.attention.tone !== "finished" && member.kind !== "old-lead"
  && !member.agent.archivedAt && member.agent.status !== "closed";
export const isHiddenLane = (_team, lane) => lane.hidden === true;
export const hasServerTeamsSnapshot = () => true;
export const isExampleTeams = () => false;
export const useTeams = () => 0;
export const saveTeamDirection = () => { throw new Error("Unexpected direction write"); };`);
writeFileSync(join(dir, "boringLocation.mjs"), transformSync("boringLocation.ts", readFileSync(resolve(import.meta.dirname, "..", "src", "boringLocation.ts"), "utf8"), { lang: "ts" }).code.replace("./teams.ts", "./teams.mjs"));
writeFileSync(join(dir, "condenseReason.mjs"), transformSync("condenseReason.ts", readFileSync(resolve(import.meta.dirname, "..", "src", "condenseReason.ts"), "utf8"), { lang: "ts" }).code);
writeFileSync(join(dir, "utilityIconsLogic.mjs"), transformSync("utilityIconsLogic.ts", read("src", "utilityIconsLogic.ts"), { lang: "ts" }).code);
writeFileSync(join(dir, "utilityIcons.mjs"), `import React from ${JSON.stringify(reactUrl)};\n` + transformSync("utilityIcons.tsx", read("src", "utilityIcons.tsx"), { lang: "tsx", jsx: { runtime: "classic" } }).code.replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`));

const ade = read("src", "BoringAde.tsx");
const hs = (globalThis.__hs = { slots: [], i: 0 });
globalThis.__calls = [];
globalThis.__defaultWindow = { addEventListener() {}, removeEventListener() {} }; globalThis.window = globalThis.__defaultWindow;
globalThis.__agents = new Map();
const rec = (name) => `(...a) => { globalThis.__calls.push(["${name}", ...a]); }`;
writeFileSync(
  join(dir, "react-hooks.mjs"),
  `export * from ${JSON.stringify(reactUrl)};
export const useRef = (init) => { const h = globalThis.__hs; const k = h.i++; if (!h.slots[k]) h.slots[k] = { current: init }; return h.slots[k]; };
export const useMemo = (fn) => fn();
export const useSyncExternalStore = (_subscribe, get) => get();
export const useEffect = (fn, deps) => { const h = globalThis.__hs; const k = h.i++; const prev = h.slots[k]; const same = prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, j) => Object.is(d, prev.deps[j])); if (same) return; if (prev && typeof prev.cleanup === "function") prev.cleanup(); const cleanup = fn(); h.slots[k] = { deps, cleanup }; }; export const useLayoutEffect = useEffect; export const useState = (init) => { const h = globalThis.__hs; const k = h.i++; if (!(k in h.slots)) h.slots[k] = typeof init === "function" ? init() : init; return [h.slots[k], (v) => { h.slots[k] = typeof v === "function" ? v(h.slots[k]) : v; }]; };`,
);
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...a) => { const t = realSetInterval(...a); t?.unref?.(); return t; };
stub("decisionFilter.mjs", "export const applyAllPreset = () => ({});");
stub("useNowTick.mjs", "export const useNowTick = () => Date.now();");
stub("boringBusts.mjs", `export const bustUrl = (r, theme) => "/ui/busts/" + r + (theme === "light" ? "-light" : "") + ".png";`);
stub("demo.mjs", "export const demoLog = () => [];");
stub("demoFlag.mjs", "export const DEMO = false;");
stub("attentionItemsBoring.mjs", `export const isCountedAttention = item => item.kind !== "finished"; export const attentionItems = members => members.filter(isInNeedsYou).map(member => ({ id: member.agent.id, kind: "label" })); export const countedItems = items => items.filter(isCountedAttention); export const stalledCount = (members) => members.filter((m) => m.stalled).length; export const isInNeedsYou = (m) => Boolean(m.stalled) || Boolean(m.attention && m.attention.tone !== "finished"); export const glyphStatusOf = (a) => a.glyph ?? a.status;`);
stub("IdeaInbox.mjs", `export function IdeaInbox() { return null; } export const refreshInboxCards = () => { globalThis.__refreshInbox?.(); return Promise.resolve([]); }; export const useInboxCards = () => globalThis.__inboxCards ?? []; export const useFocusedInboxCard = () => globalThis.__focusedInboxCard ?? null;`);
for (const n of ["AgentDrawer", "BoringContextPanel", "UsageDashboard", "TeamFeed"]) stub(`${n}.mjs`, `export function ${n}() { return null; }` + (n === "TeamFeed" ? " export const fetchLog = () => Promise.resolve([]);" : ""));
stub("BoringReturnView.mjs", `export function BoringReturnView() { return null; }`);
stub("BoringHome.mjs", `export function BoringHome() { return null; }`);
stub("homePortfolio.mjs", `export const isHomeLandingEnabled = () => false;`);
stub("userName.mjs", `export const useDeviceRole = () => "owner"; export const useUserName = () => "Owner"; export const useLocalReadOnly = () => false;`);
stub("BoringDecisionDesk.mjs", `export function BoringDecisionDesk() { return null; } export const DECISION_DESK_DEFAULT_LANDING = false; export const useDecisionRefresh = () => {}; export const useDecisionKnown = () => true; export const useDecisionScope = (views) => ({ visibleItems: [], portfolioItems: [], visibleIds: new Set(views.map(v => v.team.id.toLowerCase())) }); export const useDecisionRefreshError = () => false; export const useOpenDecisions = () => []; export function DecisionDeskWorkspace() { return null; }`);
stub("Timeline.mjs", `export function TimelineErrorBoundary(p) { return p.children; }`);
stub("CommandPalette.mjs", `export const openOverlay = ${rec("openOverlay")}; export const teamCtxItems = (v) => ["team", v.team.id]; export const laneCtxItems = (v, p, o) => Object.assign(["lane", v.team.id, p.lane.id, Boolean(o && o.onRemove), o && o.displayName], { onRemove: o && o.onRemove }); export const openContextMenu = (e, items) => { globalThis.__calls.push(["openContextMenu", items]); }; export const parseUrlState = (search) => { const p = new URLSearchParams(search); return { team: p.get("team") || null, agent: p.get("agent") || null }; };`);
stub("boringFolders.mjs", `export const folderSlug = (n) => n.toLowerCase(); export const isViewAsleep = () => false; export const filterAwakeViews = (v) => v; export const partitionViews = (views) => ({ activeViews: views, folderGroups: [] }); export const patchTeamsFolder = async () => ({ ok: true }); export const setLastFolder = () => {}; export const getLastFolder = () => undefined; export const migrateLastFolder = () => {};`);
stub("PinRemove.mjs", `export function RemoveTeamDialog() { return null; }`);
stub("StorybookView.mjs", `export const useStorybookPresent = () => false;`);
stub("MainMarker.mjs", `export function MainMarker() { return null; }`);
stub("ProjectTabs.mjs", `export function ProjectTabs() { return null; }`);
stub("CrunchToggle.mjs", `export function CrunchToggle() { return null; } export const useCrunchMode = () => false;`);
writeFileSync(join(dir, "ctxMenuLogic.mjs"), transformSync("ctxMenuLogic.ts", readFileSync(resolve(import.meta.dirname, "..", "src", "ctxMenuLogic.ts"), "utf8"), { lang: "ts" }).code);
writeFileSync(join(dir, "projectOrder.mjs"), transformSync("projectOrder.ts", readFileSync(resolve(import.meta.dirname, "..", "src", "projectOrder.ts"), "utf8"), { lang: "ts" }).code);
writeFileSync(join(dir, "crunchMode.mjs"), transformSync("crunchMode.ts", readFileSync(resolve(import.meta.dirname, "..", "src", "crunchMode.ts"), "utf8"), { lang: "ts" }).code);
stub("projectOrderActions.mjs", `export const projectOrder = { drop: async () => true, move: async () => true, setMain: async () => true }; export const knownFolderNames = (f) => new Set(f.map((x) => x.name));`);
stub("panes.mjs", `export const featureTabId = (k) => "feature:" + k; export const resolveTabKind = () => null; export const openAgent = ${rec("openAgent")}; export const openAgentInTab = ${rec("openAgentInTab")}; export const toggleSplit = (...a) => { globalThis.__calls.push(["toggleSplit", ...a]); if (globalThis.__panes) globalThis.__panes = { ...globalThis.__panes, split: !globalThis.__panes.split }; }; export const collapseSplit = (...a) => { globalThis.__calls.push(["collapseSplit", ...a]); const p = globalThis.__panes; if (p) { const r = a[0] === "active" && p.activePane === "right"; const keep = (r ? p.rightActiveId : p.leftActiveId) ?? (r ? p.leftActiveId : p.rightActiveId); globalThis.__panes = { ...p, split: false, activePane: "left", leftActiveId: keep, rightActiveId: null }; } }; export const getPanes = () => globalThis.__panes ?? { activePane: "left", leftActiveId: null, rightActiveId: null, split: false }; export const setActivePane = ${rec("setActivePane")}; export const clearRightPane = ${rec("clearRightPane")}; export const closeTab = ${rec("closeTab")}; export const usePanes = () => globalThis.__panes ?? { activePane: "left", leftActiveId: null, rightActiveId: null, split: false };`);
stub("paseo.mjs", `export const sendMessage = ${rec("sendMessage")}; export const usePaseo = () => ({ agents: globalThis.__agents, rosterLoaded: globalThis.__rosterLoaded });`);
stub("pinActions.mjs", `export const createQuickBugsPin = (id) => { globalThis.__calls.push(["createQuickBugsPin", id]); return Promise.resolve({ lane: { id: "bug" } }); }; export const dismissedVersion = () => 0; export const subscribeDismissed = () => () => {};`);
stub("pinFocusBoring.mjs", `export const openPinMember = ${rec("openPinMember")}; export const spinUpPin = (...a) => globalThis.__spinUpPin(...a); export const setBoringShownAgent = () => {}; export const setBoringScreenKeys = () => {}; export const setBoringLandedGen = () => {};`);
stub("pinFocusLogic.mjs", `export const boringDeepLinkPending = (a) => !a.rosterLoaded && !!a.activeAgentId; export const boringUrlAgent = (a) => (!a.rosterLoaded || a.landingPending ? a.activeAgentId : a.shownAgentId);`);
stub(
  "pins.mjs",
  `export const isHubPin = (p) => Boolean(p.lane.hub); export const pinsForSquad = (v) => ({ pinned: v.pins, done: [] });
export const isLive = (m) => Boolean(m) && !m.agent.archivedAt && m.agent.status !== "closed"; export const liveBuddyId = (p) => (isLive(p.brainstorm) ? p.brainstorm.agent.id : null);
export const quickBugsChipState = (v) => v.bugs ?? { pin: null, leadRunning: false, needsYou: 0 }; export const perfectionPin = () => null;`,
);
stub(
  "prefs.mjs",
  `export const setPref = ${rec("setPref")};
export const formatTimestamp = (iso, _f, now) => (iso ? Math.round((now - Date.parse(iso)) / 60000) + "m" : "");`,
);
stub("FirstRunModal.mjs", `export const VIBE_PICKED_KEY = "vs.vibePicked"; export const VibePickerCards = () => null; export const FirstLaunchVibePicker = () => null; export const shouldShowFirstLaunchVibePicker = () => false;`);
stub("usageHelpers.mjs", `export const OPEN_USAGE_EVENT = "vs:open-usage"; export const takeColdUsageFocus = () => false;`);
stub("railCheckin.mjs", `export const runCheckin = (pin, deps) => { globalThis.__calls.push(["runCheckin", pin.lane.id, typeof deps.open, typeof deps.send]); return Promise.resolve("send"); };`);
stub("skyZonesBoring.mjs", "export const skyZonesFor = (v) => v.zones;");
stub("BoringInbox.mjs", `export const BoringInbox = function BoringInbox() { return null; }; export const needsYouRows = () => globalThis.__needsYouRows ?? []; export const needsYouReason = (i) => i.reason ?? "";`);
// B17: the real picker (pure builders + presentational component), transformed like BoringAde itself.
writeFileSync(join(dir, "BoringPanePicker.mjs"), `import React from ${JSON.stringify(reactUrl)};\n` + transformSync("BoringPanePicker.tsx", readFileSync(resolve(import.meta.dirname, "..", "src", "BoringPanePicker.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code.replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`));
stub("ui.mjs", `export const StatusDot = function StatusDot() { return null; }; export const cleanTitle = (t) => { let s = String(t ?? "untitled").trim(); const l = s.toLowerCase(); if (l.startsWith("★ lead · ")) s = s.slice(9).trim(); else if (l.startsWith("brainstorm · ")) s = s.slice(13).trim(); return s; };`);
stub(
  "useBotFace.mjs",
  "export const useBotFace = () => null; export const useDpr = () => 1; export const useFacesModel = () => null; export const useImageOk = () => false; export const usePrefersReducedMotion = () => false; export const useSkyCloudsModel = () => null; export const useTheme = () => globalThis.__theme ?? 'dark';",
);
stub("BoringStationBar.mjs", "export function BoringStationBar() { return null; }");
stub("BoringLeaveSheet.mjs", `export function BoringLeaveSheet() { return null; }`);
stub("BoringShellV2.mjs", `export function BoringShellV2() { return null; } export function CardResumeControl() { return null; } export const useShellMode = () => ["classic", () => {}]; export const usePlainAttribute = () => {}; export const useSchedulerStatus = () => ({ status: null, error: false, refresh() {} });`); // Shell v2 (U3): Classic here
stub("ShellV2StationStrip.mjs", `export const openShellStation = () => {}; export const useBackedOutTab = () => null;`);
stub("prefillOverlordChat.mjs", `export const focusOneChat = () => {}; export const oneChatFocusPending = () => false;`);
stub("overviewHistory.mjs", `export const beginOverviewBack = () => false; export const cancelOverviewReopen = () => {}; export const clearOverviewHistoryFlag = () => {}; export const deferOverviewReopen = () => {}; export const overviewBackInFlight = () => false;`);
stub("ShellV2StationFrame.mjs", `export const MockWindowFrame = ({ children }) => children; export const StationSubbar = ({ children }) => children;`);
stub("LaneStageBadges.mjs", `export const useLaneStages = () => null;`);
writeFileSync(join(dir, "shellV2AttentionCounts.mjs"), transformSync("shellV2AttentionCounts.ts", readFileSync(resolve(import.meta.dirname, "..", "src", "shellV2AttentionCounts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, 'from "./react-hooks.mjs"'));
stub("skin.mjs", `export const writeSkin = () => {};`);
stub("useSkin.mjs", `export const useSkin = () => false; export const useSkinAttribute = () => {};`); // the old look, which these tests cover
stub("shellV2Logic.mjs", `
export const cockpitTrack = () => ({ slots: [] });
export const SHELL_SELECT_CARD_EVENT = "vs:shell-select-card";
export const slotStateLabel = () => undefined;
export const trackMode = () => ({ showSlots: false, hasScheduledWork: false });
export const exploringLanes = () => [];
export const parseExploringLaneKey = () => null;
export const resolveSelectedWork = () => null;
export const spendSummary = () => null; export const hasRecordedSpend = () => false; export const spendPillText = () => ({ usd: "", tokens: "", label: "" });`);
stub("ShellV2PromiseTrack.mjs", `export const explorationStages = {}; export const liveLaneState = () => "Idle";`); // BoringAde reads the track's shared state rule
stub("ShellV2BuildTimelineStrip.mjs", `export const blockedWorkNeeds = () => []; export const heldWorkNeeds = () => [];`); // BoringAde reads blocked/held work for Decide
stub("WorkingSignal.mjs", `export const reportStationSchedulerFresh = () => {}; export const useRunnerLink = () => "up";`); // BoringAde reports scheduler freshness to the shared liveness gate
stub("decideLink.mjs", `export const OPEN_DECIDE_EVENT = "vs:open-decide"; export const SHOW_DECIDE_EVENT = "vs:show-decide"; export const requestDecideHeadingFocus = () => {}; export const consumeDecideHeadingFocus = () => false; export const consumePendingDecideOpen = () => false; export const openDecideAt = () => {}; export const clearDecideTarget = () => {}; export const useRememberedChatAsks = () => new Map(); export const getDecideTarget = () => ({ askId: null, seq: 0, chatAsk: null, focusHeadingSeq: 0 }); export const useDecideTarget = () => ({ askId: null, seq: 0, chatAsk: null, focusHeadingSeq: 0 });`);
stub("chatAskStore.mjs", `export const buildLocalChatOffersByProject = () => new Map(); export const useOpenChatAsks = () => []; export const useChatAsksAuthoritative = () => false; export const useChatAsksOk = () => false; export const useChatAsksUnreadable = () => 0; export const setServerChatAsks = () => {}; export const resetServerChatAsksForTest = () => {};`);
stub("closedMirrors.mjs", `export const useClosedMirrorRefs = () => new Map(); export const useTeamLogs = () => new Map(); export const isClosedMirrorRef = () => false; export const offerSourceRefAmbiguity = () => ({ shared: new Set(), duplicateSummary: new Set() });`);
stub("decideCounts.mjs", `export const computeDecideCounts = () => ({ total: 0, unreadableCount: 0, byProject: new Map(), asleepCount: 0, asleepOldestTs: null, awakeDecisions: [], asleepDecisions: [] }); export const isDecideCountDash = (c, u = 0) => c === null || (u > 0 && c === 0); export const formatDecideCount = (c, u = 0) => c === null ? "—" : u > 0 ? (c > 0 ? c + "+" : "—") : String(c); export const isProjectDecideIncomplete = (inc, set, id) => inc && (!set || set.size === 0 || set.has(id.toLowerCase())); export const isAnyProjectDecideIncomplete = (inc, set, ids) => inc && (!set || set.size === 0 || ids.some((id) => set.has(id.toLowerCase()))); export const unreadableChatsCopy = (n) => n + " chat" + (n === 1 ? "" : "s") + " could not be read, so there may be more.";`);
stub("proposalCounts.mjs", `export const useProposalCounts = () => ({}); export const setProposalCounts = () => {}; export const useProposalStatus = () => 'ready'; export const setProposalStatus = () => {}; export const useProposalIncomplete = () => null; export const setProposalIncomplete = () => {}; export const recordProposalComplete = () => {}; export const getProposalLastCompleteAt = () => null; export const useProposalLastCompleteAt = () => null; export const mergeProposalIncompleteForTeams = () => {}; export const useProposalLoadingActive = () => false; export const useProposalUnreadyKey = () => ''; export const buildIncompleteProjectSet = () => new Set();`);
stub("BoringProposalsWaiting.mjs", `export const usePendingProposalsPoll = () => {};`);
stub("ContextChip.mjs", "export function ContextChip() { return null; }");
stub("ThinkingSpacePill.mjs", "export function ThinkingSpacePill() { return null; }");
stub("ApplyToPromiseSheet.mjs", "export function applyFromConversation() {}");
const adeCode = transformSync("BoringAde.tsx", ade, { lang: "tsx", jsx: { runtime: "classic" } })
  .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
  .replace(/from "react"/, `from "./react-hooks.mjs"`)
  .replace(/from "\.\/skyZonesLogic"/, `from "./skyZonesBoring"`)
  .replace(/from "\.\/pinFocus"/, `from "./pinFocusBoring"`)
  .replace(/from "\.\/attentionItems"/, `from "./attentionItemsBoring"`)
  .replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`);
writeFileSync(join(dir, "BoringAde.mjs"), adeCode);
const { BoringApp } = await import(pathToFileURL(join(dir, "BoringAde.mjs")).href);

const NOW = Date.parse("2026-11-11T12:00:00Z");
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const mem = (id, status = "idle", updatedAt = ago(5), attention = null) => ({ agent: { id, status, updatedAt }, attention });
const lanePin = (id, over = {}) => ({ lane: { id, name: `Lane ${id}`, code: id === "ade" ? "ade" : undefined }, brainstorm: mem(`${id}-bs`), lead: null, workers: [], needsYou: 0, running: 0, ...over });
const zone = (member) => ({ agentId: member?.agent.id ?? null, member, agent: member?.agent });
const squad = (over = {}) => ({
  team: { id: "vs", name: "VibeSquad" },
  members: [
    { ...mem("ov", "running", ago(120), { tone: "ask" }), laneId: "hub" },
    { ...mem("ade-ld", "running", ago(1), { tone: "permission" }), laneId: "ade" },
    { ...mem("bug-bs", "idle", ago(5), { tone: "ask" }), laneId: "bug" },
  ],
  pins: [lanePin("ade", { lead: mem("ade-ld", "running", ago(1)), needsYou: 2 }), lanePin("per"), lanePin("hub", { lane: { id: "hub", name: "RiffBot", hub: true } })],
  zones: { hub: { lane: { id: "hub" } }, riffbot: zone(mem("rb")), overlord: zone(mem("ov", "running", ago(120), { tone: "ask" })) },
  bugs: { pin: lanePin("bug", { brainstorm: mem("bug-bs") }), leadRunning: true, needsYou: 1 },
  needsYou: 0,
  running: 0,
  ...over,
});

const reset = () => {
  hs.slots = [];
  globalThis.__calls = [];
  globalThis.__agents = new Map();
  globalThis.__rosterLoaded = undefined;
  globalThis.__theme = "dark";
};
const walk = (n, f, out = []) => {
  if (!n || typeof n !== "object") return out;
  if (Array.isArray(n)) return n.forEach((c) => walk(c, f, out)), out;
  if (f(n)) out.push(n);
  walk(n.props?.children, f, out);
  return out;
};
const byId = (t, id) => walk(t, (n) => n.props?.["data-testid"] === id)[0] ?? null;
const props = (view, extra = {}) => ({
  views: [view],
  view,
  onSelectSquad() {},
  onOpenPin: (p) => void globalThis.__calls.push(["onOpenPin", p.lane.id]),
  onSpinUpPin: (p) => void globalThis.__calls.push(["onSpinUpPin", p.lane.id]),
  onSpinUpOverlord: (v) => void globalThis.__calls.push(["onSpinUpOverlord", v.team.id]),
  onAddBuddy: () => void globalThis.__calls.push(["onAddBuddy"]),
  onNewSquad() {},
  onSettings: () => void globalThis.__calls.push(["onSettings"]),
  onSuccessor() {},
  ...extra,
});
const render = (p) => ((hs.i = 0), BoringApp(p));

test("H3: Desk cards use theme-specific busts and put state on the card ring", () => {
  for (const theme of ["dark", "light"]) {
    reset();
    globalThis.__theme = theme;
    const t = render(props(squad()));
    const desk = byId(t, "boring-project-trinity");
    for (const [role, state] of [["overlord", "attn"], ["riffbot", "idle"], ["bugs", "attn"]]) {
      const card = byId(desk, `boring-project-core-${role}`);
      assert.match(card.props.className, new RegExp(`boring-mate ${state}`));
      const avatar = walk(card, n => n.type === "img")[0];
      assert.equal(avatar.props.src, `/ui/busts/${role}${theme === "light" ? "-light" : ""}.png`);
    }
    assert.equal(walk(desk, n => n.props?.["data-testid"]?.startsWith("boring-trinity-inert")).length, 1);
    assert.ok(byId(desk, "boring-trinity-inert"));
  }
});

test("H3: lanes are ordered by urgency and keep identity, role and attention controls", () => {
  reset();
  const t = render(props(squad()));
  for (const id of ["boring-overview-tabs", "boring-overview-new-lane-btn", "boring-project-trinity"]) assert.ok(byId(t, id), id);
  const strip = byId(t, "boring-lane-strip");
  const rows = walk(strip, n => /^boring-lane-row-/.test(n.props?.["data-testid"] ?? ""));
  assert.deepEqual(rows.map(n => n.props["data-testid"]), ["boring-lane-row-ade", "boring-lane-row-per"]);
  const ade = rows[0];
  assert.match(ade.props.className, /attn/);
  assert.match(JSON.stringify(ade.props.children), /Needs you/);
  for (const role of ["lead", "brainstorm"]) assert.ok(byId(ade, `boring-project-${role}-ade`));
});

test("B14b: CSS section is scoped, placed before D4 polish, and has no !important or top-level @keyframes", () => {
  const head = css.indexOf("/* ---- B14b Overview");
  const d4 = css.indexOf("/* --- D4 polish");
  assert.ok(head >= 0, "B14b section header present");
  assert.ok(head < d4, "B14b section sits before the D4 polish marker (never appended at EOF)");
  const section = css.slice(head, d4);
  assert.doesNotMatch(section, /!important/, "no !important in the B14b section");
  assert.doesNotMatch(section, /@keyframes/, "no top-level @keyframes in the B14b section");
  // every rule in the section is scoped under html[data-vibe="boring"] (or inside an @media wrapper whose inner rules are).
  const noComments = section.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const sel of noComments.split("}").map((b) => b.replace(/@(?:media|container)[^{]*\{/g, "").split("{")[0]).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean)) {
    assert.ok(sel.startsWith('html[data-vibe="boring"]'), `unscoped selector in B14b: ${sel}`);
  }
});

// ── WCAG 2.x contrast: relative luminance + ratio over the token pairs the Overview actually paints. ──
function lum(hex) {
  const c = hex.replace(/^#/, "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(fg, bg) {
  const a = lum(fg), b = lum(bg);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}
function blockTokens(anchor) {
  const a = css.indexOf(anchor);
  assert.ok(a >= 0, `token anchor not found: ${anchor}`);
  const open = css.lastIndexOf("{", a);
  const close = css.indexOf("}", a);
  const out = {};
  for (const m of css.slice(open + 1, close).matchAll(/--([\w-]+):\s*([^;]+);/g)) out[`--${m[1]}`] = m[2].trim();
  return out;
}
const dark = blockTokens("--surface-0: #121218;");
const light = blockTokens("--surface-0: #f7f6f3;");

test("B14b: WCAG >= 4.5:1 text contrast in dark and light themes (measured)", () => {
  const pairs = [
    ["text-1 on surface-1 (lane name, active tab)", "--text-1", "--surface-1"],
    ["text-2 on surface-1 (cell / status / tab / New lane)", "--text-2", "--surface-1"],
    ["text-3 on surface-1 (lane code, last event)", "--text-3", "--surface-1"],
    ["text-3 on surface-2 (table header labels)", "--text-3", "--surface-2"],
    ["on-accent on st-attn (Needs-you badge)", "--on-accent", "--st-attn"],
  ];
  const report = [];
  for (const [name, tokens] of [["dark", dark], ["light", light]]) {
    for (const [label, fgKey, bgKey] of pairs) {
      const r = ratio(tokens[fgKey], tokens[bgKey]);
      report.push(`${name} ${label}: ${r.toFixed(2)}:1`);
      assert.ok(r >= 4.5, `${name} ${label} ${tokens[fgKey]} on ${tokens[bgKey]} = ${r.toFixed(2)}:1 < 4.5:1`);
    }
  }
  // Surface the measured ratios in the test output for the report.
  process.stdout.write(`B14b contrast ratios:\n  ${report.join("\n  ")}\n`);
});
