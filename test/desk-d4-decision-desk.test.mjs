// @desk D4 (docs/PLAN_DESK_DECISION_DESK.md): unit tests for BoringDecisionDesk helpers,
// URL state (?view=decisions), BoringAde default landing + sidebar entry + popstate wiring,
// and WCAG contrast of Decision Desk tokens.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import React from "react";
import { transformSync } from "rolldown/utils";

const ROOT = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "vs-desk-d4-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const reactUrl = import.meta.resolve("react");
const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);

const hs = (globalThis.__hs = { slots: [], i: 0 });
globalThis.__calls = [];
globalThis.window = { setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, removeEventListener() {}, setInterval: () => 0, clearInterval() {} };
globalThis.location = { search: "" };
globalThis.__agents = new Map();
globalThis.__rosterLoaded = true;

writeFileSync(
  join(dir, "react-hooks.mjs"),
  `export * from ${JSON.stringify(reactUrl)};
export const useRef = (init) => { const h = globalThis.__hs; const k = h.i++; if (!h.slots[k]) h.slots[k] = { current: init }; return h.slots[k]; };
export const useMemo = (fn) => fn();
export const useCallback = (fn) => fn;
export const useSyncExternalStore = (_sub, get) => get();
export const useEffect = (fn, deps) => { const h = globalThis.__hs; const k = h.i++; const prev = h.slots[k]; const same = prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, j) => Object.is(d, prev.deps[j])); if (same) return; if (prev && typeof prev.cleanup === "function") prev.cleanup(); const cleanup = fn(); h.slots[k] = { deps, cleanup }; }; export const useLayoutEffect = useEffect;
export const useState = (init) => { const h = globalThis.__hs; const k = h.i++; if (!(k in h.slots)) h.slots[k] = typeof init === "function" ? init() : init; return [h.slots[k], (v) => { h.slots[k] = typeof v === "function" ? v(h.slots[k]) : v; }]; };`,
);

// Extract real parseUrlState + serializeUrlState from CommandPalette.tsx
const palSrc = readFileSync(join(ROOT, "src", "CommandPalette.tsx"), "utf8");
const parseStart = palSrc.indexOf("export type UrlSlot");
const serEnd = palSrc.indexOf("export type PaletteItem");
writeFileSync(join(dir, "urlState.mjs"), transformSync("urlState.ts", palSrc.slice(parseStart, serEnd), { lang: "ts" }).code);
const { parseUrlState, serializeUrlState } = await import(pathToFileURL(join(dir, "urlState.mjs")).href);

// Compile real urlSync.ts
writeFileSync(join(dir, "urlSync.mjs"), transformSync("urlSync.ts", readFileSync(join(ROOT, "src", "urlSync.ts"), "utf8"), { lang: "ts" }).code);
const { urlSyncScreen, urlSyncDecision, deskLandingAtLoad, deskLandingGate } = await import(pathToFileURL(join(dir, "urlSync.mjs")).href);

// Stubs for BoringDecisionDesk.tsx
writeFileSync(join(dir, "shellV2AttentionCounts.mjs"), transformSync("shellV2AttentionCounts.ts", readFileSync(join(ROOT, "src", "shellV2AttentionCounts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, 'from "./react-hooks.mjs"'));
stub("ContextChip.mjs", "export const ContextChip = () => null;");
stub("chatContext.mjs", "export const openContextAnswer = () => {};");
stub("contextChipLogic.mjs", "export const messageSource = () => null; export const messageSourceRef = () => undefined; export const decodeChatTransfer = () => null; export const encodeChatTransfer = (text) => text;");
stub("demoFlag.mjs", "export const DEMO = false;");
stub("demo.mjs", "export const demoLog = () => [];");
writeFileSync(join(dir, "etTime.mjs"), transformSync("etTime.ts", readFileSync(join(ROOT, "src", "etTime.ts"), "utf8"), { lang: "ts" }).code);
stub("attentionItems.mjs", `export const formatAge = (ts, now = Date.now()) => Number.isFinite(ts) ? Math.max(0, Math.round((now - ts) / 60000)) + "m" : ""; export const isCountedAttention = item => item.kind !== "finished"; export const attentionItems = () => []; export const countedItems = items => items.filter(isCountedAttention); export const stalledCount = () => 0; export const isInNeedsYou = () => false; export const glyphStatusOf = (a) => a.status; export const matchesChatDecision = (item, offer) => item.id === offer.id || item.decisionId === offer.id || Boolean(item.sourceIds?.includes(offer.id)) || Boolean(offer.sourceRef && item.sourceRef === offer.sourceRef); export const withoutChatDecisionMirrors = items => items;`);
stub("DeskControllerFlip.mjs", "export const DeskControllerFlip = () => null;");
stub("skin.mjs", `export const writeSkin = () => {};`);
stub("useSkin.mjs", `export const useSkin = () => globalThis.__mockSkin === true; export const useSkinAttribute = () => {};`); // the old look, which these tests cover
stub("BoringDirectionMenu.mjs", "export const BoringDirectionMenu = () => null; export const directionHoldLabel = () => 'Held';");
stub("BoringProposalsWaiting.mjs", "export const BoringProposalsWaiting = () => null; export const usePendingProposalsPoll = () => {};");
stub("PhoneActionConfirmation.mjs", "export const PhoneActionConfirmation = () => null; export const useGrantKeyGuard = () => ({});");
stub("proposalCounts.mjs", "export const useProposalCounts = () => ({}); export const setProposalCounts = () => {}; export const useProposalStatus = () => 'ready'; export const setProposalStatus = () => {}; export const useProposalIncomplete = () => null; export const setProposalIncomplete = () => {}; export const recordProposalComplete = () => {}; export const getProposalLastCompleteAt = () => null; export const useProposalLastCompleteAt = () => null; export const mergeProposalIncompleteForTeams = () => {}; export const useProposalLoadingActive = () => false; export const useProposalUnreadyKey = () => ''; export const buildIncompleteProjectSet = () => new Set();");
stub("chatAskStore.mjs", "export const buildLocalChatOffersByProject = () => new Map(); export const useOpenChatAsks = () => []; export const useChatAsksAuthoritative = () => false; export const useChatAsksOk = () => false; export const useChatAsksUnreadable = () => 0; export const setServerChatAsks = () => {}; export const resetServerChatAsksForTest = () => {};");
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
writeFileSync(join(dir, "boringLocation.mjs"), transformSync("boringLocation.ts", readFileSync(join(ROOT, "src", "boringLocation.ts"), "utf8"), { lang: "ts" }).code.replace("./teams.ts", "./teams.mjs"));
writeFileSync(join(dir, "utilityIconsLogic.mjs"), transformSync("utilityIconsLogic.ts", readFileSync(join(ROOT, "src", "utilityIconsLogic.ts"), "utf8"), { lang: "ts" }).code);
writeFileSync(join(dir, "utilityIcons.mjs"), `import React from ${JSON.stringify(reactUrl)};\n` + transformSync("utilityIcons.tsx", readFileSync(join(ROOT, "src", "utilityIcons.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code.replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`));
stub("pins.mjs", `export const isHubPin = (p) => Boolean(p.lane.hub); export const pinsForSquad = (v) => ({ pinned: v.pins ?? [], done: [] }); export const isLive = (m) => Boolean(m) && !m.agent.archivedAt && m.agent.status !== "closed"; export const liveBuddyId = (p) => (isLive(p.brainstorm) ? p.brainstorm.agent.id : null); export const quickBugsChipState = (v) => v.bugs ?? { pin: null, leadRunning: false, needsYou: 0 }; export const perfectionPin = () => null;`);
stub("skyZonesLogic.mjs", "export const skyZonesFor = (v) => v.zones;");
stub("ui.mjs", `export const StatusDot = () => null; export const cleanTitle = (t) => String(t ?? "").replace(/^★\\s*lead\\s*·\\s*/i, "").trim();`);
stub("boringFolders.mjs", `export const folderSlug = (n) => n.toLowerCase(); export const isViewAsleep = () => false; export const filterAwakeViews = (v) => v; export const partitionViews = (views) => ({ activeViews: views, folderGroups: [] }); export const patchTeamsFolder = async () => ({ ok: true }); export const setLastFolder = () => {}; export const getLastFolder = () => undefined; export const migrateLastFolder = () => {};`);
writeFileSync(join(dir, "decisionFilter.mjs"), transformSync("decisionFilter.ts", readFileSync(join(ROOT, "src", "decisionFilter.ts"), "utf8"), { lang: "ts" }).code.replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`));

writeFileSync(join(dir, "shellV2RightStackLogic.mjs"), transformSync("shellV2RightStackLogic.ts", readFileSync(join(ROOT, "src", "shellV2RightStackLogic.ts"), "utf8"), { lang: "ts" }).code);
writeFileSync(join(dir, "shellV2CockpitNeeds.mjs"), transformSync("shellV2CockpitNeeds.ts", readFileSync(join(ROOT, "src", "shellV2CockpitNeeds.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`).replace(/from "\.\/(\w+)\.ts"/g, (_m, n) => `from "./${n}.mjs"`));
writeFileSync(join(dir, "decisionLogic.mjs"), transformSync("decisionLogic.ts", readFileSync(join(ROOT, "src", "decisionLogic.ts"), "utf8"), { lang: "ts" }).code.replace("./contextChipLogic.ts", "./contextChipLogic.mjs"));
writeFileSync(join(dir, "CardPayloadLine.mjs"), `import React from ${JSON.stringify(reactUrl)};\n` + transformSync("CardPayloadLine.tsx", readFileSync(join(ROOT, "src", "CardPayloadLine.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code.replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`));
writeFileSync(join(dir, "inboxCardType.mjs"), transformSync("inboxCardType.ts", readFileSync(join(ROOT, "src", "inboxCardType.ts"), "utf8"), { lang: "ts" }).code);
writeFileSync(join(dir, "proposalApplyLogic.mjs"), transformSync("proposalApplyLogic.ts", readFileSync(join(ROOT, "src", "proposalApplyLogic.ts"), "utf8"), { lang: "ts" }).code);
writeFileSync(join(dir, "proposalsWaiting.mjs"), transformSync("proposalsWaiting.ts", readFileSync(join(ROOT, "src", "proposalsWaiting.ts"), "utf8"), { lang: "ts" }).code);
stub("decideLink.mjs", `export const OPEN_DECIDE_EVENT = "vs:open-decide"; export const SHOW_DECIDE_EVENT = "vs:show-decide"; export const openDecideAt = () => {}; export const consumePendingDecideOpen = () => false; export const requestDecideHeadingFocus = () => {}; export const clearDecideTarget = () => {}; export const consumeDecideHeadingFocus = () => false; export const forgetRememberedChatAsk = () => {}; export const useRememberedChatAsks = () => new Map(); export const getDecideTarget = () => ({ askId: null, seq: 0, chatAsk: null, focusHeadingSeq: 0 }); export const useDecideTarget = () => ({ askId: null, seq: 0, chatAsk: null, focusHeadingSeq: 0 });`);
writeFileSync(join(dir, "decideCounts.mjs"), transformSync("decideCounts.ts", readFileSync(join(ROOT, "src", "decideCounts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "\.\/(\w+)\.ts"/g, (_m, n) => `from "./${n}.mjs"`).replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`));
stub("BoringInbox.mjs", `export const BoringInbox = () => null; export const InboxChatDecisions = () => null; export const chatAskMembersForView = () => []; export const needsYouReason = () => ""; export const needsYouRows = () => []; export const openNeedsYouRow = () => {}; export const RECENT_DONE_VISIBLE = 8; export const recentDone = () => []; export const isDecisionAnswerLog = () => false; export const formatDecisionAnswerText = (s) => String(s ?? "");`);
stub("DecisionCard.mjs", ``);
stub("pinActions.mjs", `export const createQuickBugsPin = async () => null; export const dismissDecision = () => {}; export const dismissedVersion = () => 0; export const isDecisionDismissed = () => false; export const setAmbiguousChatAskBases = () => {}; export const subscribeDismissed = () => () => {};`);
stub("paseo.mjs", `export const clearNeedsYou = async () => {}; export const forgetAskSend = () => {}; export const getAskSendIds = () => []; export const getAskSendState = () => null; export const getPaseoState = () => ({ agents: new Map() }); export const sendMessage = async () => {}; export const sendAskMessage = async () => {}; export const retryAskSend = async () => {}; export const useAskSendState = () => null; export const usePaseo = () => ({ agents: new Map(), rosterLoaded: true });`);
stub("token-flag-text.mjs", `export const ownerNeedsYouOf = () => false;`);
stub("userName.mjs", `export const getDeviceRole = () => "owner"; export const getLocalReadOnly = () => false; export const useDeviceRole = () => "owner"; export const useLocalReadOnly = () => getLocalReadOnly(); export const useUserName = () => "Owner";`);
const ddSrc = readFileSync(join(ROOT, "src", "BoringDecisionDesk.tsx"), "utf8");
const ddCode = transformSync("BoringDecisionDesk.tsx", ddSrc + "\nexport { NewWaiver, ReviewWaivers, grantStatus, waiverScope };", { lang: "tsx", jsx: { runtime: "classic" } })
  .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
  .replace(/from "react"/, `from "./react-hooks.mjs"`)
  .replace(/import\("\.\/\w+\.css"\)/g, "Promise.resolve()")
  .replace(/from "\.\.\/server\/token-flag-text\.mjs"/, `from "./token-flag-text.mjs"`)
  .replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`);
// Shared answer state (R9) lives in its own module; the desk imports it.
writeFileSync(join(dir, "drafts.mjs"), transformSync("drafts.ts", readFileSync(join(ROOT, "src", "drafts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, 'from "./react-hooks.mjs"'));
writeFileSync(join(dir, "decisionDrafts.mjs"), transformSync("decisionDrafts.ts", readFileSync(join(ROOT, "src", "decisionDrafts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, 'from "./react-hooks.mjs"').replace(/from "\.\/drafts(?:\.ts)?"/, 'from "./drafts.mjs"'));
writeFileSync(join(dir, "closedMirrors.mjs"), transformSync("closedMirrors.ts", readFileSync(join(ROOT, "src", "closedMirrors.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, 'from "./react-hooks.mjs"'));
writeFileSync(join(dir, "BoringDecisionDesk.mjs"), ddCode);

const {
  isRecentStop, plainStopReason, plainBlockedWork, blockedWorkFullText,
  undoStatusParts,
  decisionEmptyState: f, unknownCopy, hiddenCopy,
  BoringDecisionDesk,
  DecisionDeskWorkspace,
  NewWaiver, ReviewWaivers, PhoneOwnerActions, grantStatus, waiverScope,
  useDecisionScope,
  refreshDecisions,
  resetDecisionStoreForTest,
  setDecisionsTimeoutForTest,
  useDecisionRefreshError,
  useDecisionLoaded,
  useOpenDecisions,
  getDecisionDrafts,
  updateDecisionDrafts,
  lockDecisionAsks,
  unlockDecisionAsks,
  dispatchAnswerBatch,
  notSentText,
  getAnswerNotices,
  DECISION_DESK_DEFAULT_LANDING,
  DECISION_UNDO_MS,
  classifyDecisionRow,
  groupFeedBySquad,
  buildAnswerBatch,
  sendAnswersInChunks,
  runExclusive,
  partialFailureText,
  sendingStatusText,
  ANSWER_CHUNK_SIZE,
  lastLaneLogEvent,
  buildStatusStrip,
  demoDecisionItems,
  DECISION_LEANS_OPT_IN,
  QUIET_LANE_MS,
  splitQuietLanes,
  isQuietLane,
  decisionSummary,
  decisionMatchesLane,
  orderStripLikeFeed,
} = await import(pathToFileURL(join(dir, "BoringDecisionDesk.mjs")).href);

// Also compile BoringAde.tsx with REAL BoringDecisionDesk.mjs (DECISION_DESK_DEFAULT_LANDING = true)
const rec = (name) => `(...a) => { globalThis.__calls.push(["${name}", ...a]); }`;
stub("BoringReturnView.mjs", `export function BoringReturnView() { return null; }`);
stub("BoringHome.mjs", `export function BoringHome() { return null; }`);
stub("homePortfolio.mjs", `export const isHomeLandingEnabled = () => false;`);
stub("useNowTick.mjs", "export const useNowTick = () => Date.now();");
stub("boringBusts.mjs", `export const bustUrl = (r) => "/ui/busts/" + r + ".png";`);
stub("IdeaInbox.mjs", `export function IdeaInbox() { return null; } export const refreshInboxCards = () => Promise.resolve([]); export const useInboxCards = () => []; export const useFocusedInboxCard = () => null;`);
for (const n of ["AgentDrawer", "BoringContextPanel", "UsageDashboard", "TeamFeed"]) stub(`${n}.mjs`, `export function ${n}() { return null; }`);
stub("BoringInbox.mjs", `export const BoringInbox = function BoringInbox() { return null; }; export const needsYouRows = () => globalThis.__needsYouRows ?? []; export const needsYouReason = (i) => i.reason ?? "";`);
// B17: the real picker (pure builders + presentational component), transformed like BoringAde itself.
writeFileSync(join(dir, "BoringPanePicker.mjs"), `import React from ${JSON.stringify(reactUrl)};\n` + transformSync("BoringPanePicker.tsx", readFileSync(resolve(import.meta.dirname, "..", "src", "BoringPanePicker.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code.replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`));
stub("Timeline.mjs", `export function TimelineErrorBoundary(p) { return p.children; }`);
stub("CommandPalette.mjs", `export { parseUrlState, serializeUrlState } from "./urlState.mjs"; export const openOverlay = ${rec("openOverlay")}; export const teamCtxItems = () => []; export const laneCtxItems = () => []; export const openContextMenu = () => {};`);
stub("boringFolders.mjs", `export const folderSlug = (n) => n.toLowerCase(); export const isViewAsleep = () => false; export const filterAwakeViews = (v) => v; export const partitionViews = (views) => ({ activeViews: views, folderGroups: [] }); export const patchTeamsFolder = async () => ({ ok: true }); export const setLastFolder = () => {}; export const getLastFolder = () => undefined; export const migrateLastFolder = () => {};`);
stub("PinRemove.mjs", `export function RemoveTeamDialog() { return null; }`);
stub("MainMarker.mjs", `export function MainMarker() { return null; }`);
stub("ProjectTabs.mjs", `export function ProjectTabs() { return null; }`);
stub("StorybookView.mjs", `export const useStorybookPresent = () => false;`);
stub("CrunchToggle.mjs", `export function CrunchToggle() { return null; }`);
stub("projectOrderActions.mjs", `export const projectOrder = { drop: async () => true, move: async () => true, setMain: async () => true }; export const knownFolderNames = () => new Set();`);
stub("ctxMenuLogic.mjs", `export const captureFocusReturn = () => null; export const restoreFocusReturn = () => false;`);
stub("projectOrder.mjs", `export const mainView = () => null;`);
stub("crunchMode.mjs", `export const effectiveCrunch = () => false; export const laneCrunchDiffers = () => false;`);
stub("panes.mjs", `export const featureTabId = (k) => "feature:" + k; export const resolveTabKind = () => null; export const openAgent = ${rec("openAgent")}; export const openAgentInTab = ${rec("openAgentInTab")}; export const toggleSplit = () => {}; export const collapseSplit = () => {}; export const getPanes = () => ({ activePane: "left", leftActiveId: null, rightActiveId: null, split: false }); export const setActivePane = () => {}; export const clearRightPane = () => {}; export const closeTab = () => {}; export const usePanes = () => ({ activePane: "left", leftActiveId: null, rightActiveId: null, split: false });`);
stub("paseo.mjs", `export const sendMessage = () => {}; export const usePaseo = () => ({ agents: globalThis.__agents, rosterLoaded: globalThis.__rosterLoaded });`);
stub("pinActions.mjs", `export const createQuickBugsPin = async () => ({ lane: { id: "bug" } });`);
stub("pinFocus.mjs", `export const openPinMember = () => {}; export const spinUpPin = async () => null; export const setBoringShownAgent = () => {}; export const setBoringScreenKeys = () => {}; export const setBoringScreenView = ${rec("setBoringScreenView")}; export const setBoringLandedGen = () => {};`);
stub("pinFocusLogic.mjs", `export const boringDeepLinkPending = () => false; export const boringUrlAgent = (a) => a.shownAgentId;`);
stub("prefs.mjs", `export const setPref = () => {}; export const formatTimestamp = () => "";`);
stub("FirstRunModal.mjs", `export const VIBE_PICKED_KEY = "vs.vibePicked"; export const VibePickerCards = () => null; export const FirstLaunchVibePicker = () => null; export const shouldShowFirstLaunchVibePicker = () => false;`);
stub("usageHelpers.mjs", `export const OPEN_USAGE_EVENT = "vs:open-usage"; export const takeColdUsageFocus = () => false;`);
stub("useBotFace.mjs", `export const useTheme = () => "dark";`);
stub("railCheckin.mjs", `export const runCheckin = async () => "send";`);

const adeSrc = readFileSync(join(ROOT, "src", "BoringAde.tsx"), "utf8");
const stationSource = readFileSync(resolve(import.meta.dirname, "..", "src", "BoringStationBar.tsx"), "utf8");
writeFileSync(join(dir, "BoringStationBar.mjs"), `import React from ${JSON.stringify(reactUrl)};\n`
  + transformSync("BoringStationBar.tsx", stationSource, { lang: "tsx", jsx: { runtime: "classic" } })
    .code.replace(/from "react"/, 'from "./react-hooks.mjs"').replace('from "./shellV2Logic"', 'from "./shellV2Logic.mjs"').replace('from "./utilityIcons"', 'from "./utilityIcons.mjs"').replace('from "./decideCounts"', 'from "./decideCounts.mjs"'));
stub("BoringLeaveSheet.mjs", `export function BoringLeaveSheet() { return null; }`);
stub("BoringShellV2.mjs", `export function BoringShellV2() { return null; } export function CardResumeControl() { return null; } export const useShellMode = () => ["classic", () => {}]; export const usePlainAttribute = () => {}; export const useSchedulerStatus = () => ({ status: null, error: false, refresh() {} });`); // Shell v2 (U3): Classic here
stub("ShellV2StationStrip.mjs", `export const openShellStation = () => {}; export const useBackedOutTab = () => null;`);
stub("prefillOverlordChat.mjs", `export const focusOneChat = () => {}; export const oneChatFocusPending = () => false;`);
stub("overviewHistory.mjs", `export const beginOverviewBack = () => false; export const cancelOverviewReopen = () => {}; export const clearOverviewHistoryFlag = () => {}; export const deferOverviewReopen = () => {}; export const overviewBackInFlight = () => false;`);
stub("ShellV2StationFrame.mjs", `export const MockWindowFrame = ({ children }) => children; export const StationSubbar = ({ children }) => children;`);
stub("LaneStageBadges.mjs", `export const useLaneStages = () => null;`);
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
stub("ContextChip.mjs", "export function ContextChip() { return null; }");
stub("ThinkingSpacePill.mjs", "export function ThinkingSpacePill() { return null; }");
stub("ApplyToPromiseSheet.mjs", "export function applyFromConversation() {}");
const adeCode = transformSync("BoringAde.tsx", adeSrc, { lang: "tsx", jsx: { runtime: "classic" } })
  .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
  .replace(/from "react"/, `from "./react-hooks.mjs"`)
  .replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`);
writeFileSync(join(dir, "BoringAde.mjs"), adeCode);
const { BoringApp, boringLandingFromUrl, boringBreadcrumb, boringActiveSelection } = await import(pathToFileURL(join(dir, "BoringAde.mjs")).href);

const walk = (n, f, out = []) => {
  if (!n || typeof n !== "object") return out;
  if (Array.isArray(n)) return n.forEach((c) => walk(c, f, out)), out;
  if (f(n)) out.push(n);
  walk(n.type?.name === "BoringStationBar" ? n.type(n.props) : n.props?.children, f, out);
  return out;
};
const byId = (t, id) => walk(t, (n) => n.props?.["data-testid"] === id)[0] ?? null;

const squad = (id = "vs", name = "VibeSquad") => ({
  team: { id, name, lanes: [{ id: "desk", name: "Desk", code: "desk" }] },
  members: [],
  pins: [{ lane: { id: "desk", name: "Desk", code: "desk" }, brainstorm: { agent: { id: `${id}-bs`, status: "idle", updatedAt: "2026-11-25T10:00:00Z" } }, lead: { agent: { id: `${id}-ld`, status: "running", updatedAt: "2026-11-25T11:55:00Z" } }, workers: [], needsYou: 0, running: 1 }],
  zones: { hub: { lane: { id: "hub" } }, riffbot: { agentId: `${id}-rb`, member: { agent: { id: `${id}-rb`, status: "idle" } } }, overlord: { agentId: `${id}-ov`, member: { agent: { id: `${id}-ov`, status: "running" } } } },
  bugs: { pin: null, leadRunning: false, needsYou: 0 },
  needsYou: 0,
  running: 1,
});

test("D4 constants: placement lean defaults true and undo window is 5s", () => {
  assert.equal(DECISION_DESK_DEFAULT_LANDING, true);
  assert.equal(DECISION_UNDO_MS, 5000);
});

test("D4 classifyDecisionRow: yesno, answer, offscreen, plus lean fallback when kind is empty", () => {
  assert.equal(classifyDecisionRow({ kind: "yesno", lean: "Go" }), "yesno");
  assert.equal(classifyDecisionRow({ kind: "answer", lean: "" }), "answer");
  assert.equal(classifyDecisionRow({ kind: "offscreen", lean: "" }), "offscreen");
  assert.equal(classifyDecisionRow({ kind: "", lean: "Use A" }), "yesno");
  assert.equal(classifyDecisionRow({ kind: "", lean: "" }), "answer");
});

test("D4 groupFeedBySquad: groups by Squad and sorts oldest first", () => {
  const items = [
    { id: "ny-2", squad: "efi", squadName: "Main Game Project", lane: "q", ask: "newer efi", ts: 300 },
    { id: "ny-1", squad: "vs", squadName: "VibeSquad", lane: "desk", ask: "oldest vs", ts: 100 },
    { id: "ny-3", squad: "vs", squadName: "VibeSquad", lane: "ade", ask: "second vs", ts: 200 },
  ];
  const groups = groupFeedBySquad(items);
  assert.deepEqual(groups.map((g) => g.squad), ["vs", "efi"]);
  assert.deepEqual(groups[0].items.map((i) => i.id), ["ny-1", "ny-3"]);
  assert.deepEqual(groups[1].items.map((i) => i.id), ["ny-2"]);
});

test("D4 buildAnswerBatch: builds lean, alt:n, not, reply (trimmed, non-empty) and dismiss payloads in feed order", () => {
  const items = [
    { id: "a", ts: 1 },
    { id: "b", ts: 2 },
    { id: "c", ts: 3 },
    { id: "d", ts: 4 },
  ];
  const batch = buildAnswerBatch(items, {
    a: { choice: "not" },
    b: { choice: "alt:1" },
    c: { choice: "reply", text: "  45000ms  " },
    d: { choice: "reply", text: "   " },
  });
  assert.deepEqual(batch, [
    { id: "a", choice: "not" },
    { id: "b", choice: "alt:1" },
    { id: "c", choice: "reply", text: "45000ms" },
  ]);
});

const mkBatch = (n) => Array.from({ length: n }, (_, i) => ({ id: `ny-${String(i).padStart(20, "0")}`, choice: "lean" }));
const okDispatch = (calls) => async (chunk) => {
  calls.push(chunk.map((c) => c.id));
  return { ok: true, results: chunk.map((c) => ({ id: c.id, choice: c.choice, status: "delivered" })) };
};

test("1206E E3: client chunk size equals the server DECISIONS_MAX_BATCH", async () => {
  const { DECISIONS_MAX_BATCH } = await import("../server/decisions.mjs");
  assert.equal(ANSWER_CHUNK_SIZE, DECISIONS_MAX_BATCH);
});

test("1206E E3: runExclusive blocks a second concurrent send and releases after, even on throw", async () => {
  const flag = { current: false };
  let runs = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const first = runExclusive(flag, async () => { runs++; await gate; return "a"; });
  const second = await runExclusive(flag, async () => { runs++; return "b"; });
  assert.equal(second, undefined);
  assert.equal(runs, 1);
  release();
  assert.equal(await first, "a");
  assert.equal(flag.current, false);
  await assert.rejects(runExclusive(flag, async () => { throw new Error("x"); }));
  assert.equal(flag.current, false);
  assert.equal(await runExclusive(flag, async () => "c"), "c");
});

test("1206E E3: partial-failure banner counts delivered and keeps per-answer failures in still staged", () => {
  assert.equal(partialFailureText(20, 42, 17, 5, "boom"), "Sent 20 of 42; 22 still staged (5 failed): boom");
  assert.equal(partialFailureText(25, 42, 17, 0, "boom"), "Sent 25 of 42; 17 still staged: boom");
});

test("1206E E3: sending status text matches the button progress", () => {
  assert.equal(sendingStatusText({ sent: 25, total: 42 }), "Sending 25 of 42 answers…");
  assert.equal(sendingStatusText({ sent: 0, total: 42 }), "Sending 0 of 42 answers…");
  assert.equal(sendingStatusText(null), "Sending answers…");
  assert.equal(sendingStatusText({ sent: 3, total: 10 }), "Sending answers…");
});

test("idea-3751: multi-answer undoStatusParts names chosen answers, clips long labels, and keeps full list in title", () => {
  const items = new Map([
    ["ny-1", { id: "ny-1", kind: "yesno", ask: "First?", lean: "Yes", alts: ["No"] }],
    ["ny-2", { id: "ny-2", kind: "pick", ask: "Second?", lean: "Option A", alts: ["Option B"] }],
    ["ny-3", { id: "ny-3", kind: "answer", ask: "Third?", lean: "", alts: [] }],
  ]);
  const three = undoStatusParts({
    batch: [
      { id: "ny-1", choice: "lean" },
      { id: "ny-2", choice: "alt:0" },
      { id: "ny-3", choice: "reply", text: "Hold until Friday" },
    ],
    note: "",
    remainingSec: 5,
  }, items);
  assert.equal(three.head, "Sending 3 answers in 5s…");
  assert.equal(three.answer, "Yes, Option B, …");
  assert.deepEqual(three.answerItems, ["Yes", "Option B", "…"]);
  assert.equal(three.sub, "Yes, Option B, …");
  assert.equal(three.lead + three.answer + three.join + three.ask + three.tail, "Sending 3 answers in 5s… · Yes, Option B, …");
  assert.equal(three.title, "Sending 3 answers in 5s… · Yes, Option B, Hold until Friday");

  const long = undoStatusParts({
    batch: [
      { id: "ny-3", choice: "reply", text: "Keep the compact top bar with a subtle pulse" },
      { id: "ny-1", choice: "alt:0" },
    ],
    note: "note",
    remainingSec: 4,
  }, items);
  assert.equal(long.head, "Sending 2 answers + note in 4s…");
  assert.equal(long.answer, "Keep the compact top…, No");
  assert.deepEqual(long.answerItems, ["Keep the compact top…", "No"]);
  assert.ok(long.answer.includes("…"));
  assert.equal(long.title, "Sending 2 answers + note in 4s… · Keep the compact top bar with a subtle pulse, No");
});

test("1206E E3: 42 answers go out as 2 requests (25 + 17) in feed order and all land", async () => {
  const calls = [];
  const batch = mkBatch(42);
  const r = await sendAnswersInChunks(batch, okDispatch(calls));
  assert.equal(r.requests, 2);
  assert.deepEqual(calls.map((c) => c.length), [25, 17]);
  assert.deepEqual(calls.flat(), batch.map((b) => b.id));
  assert.equal(r.results.length, 42);
  assert.equal(r.unsent.length, 0);
  assert.equal(r.error, undefined);
});

test("1206E E3: exactly 25 answers is one request", async () => {
  const calls = [];
  const r = await sendAnswersInChunks(mkBatch(25), okDispatch(calls));
  assert.equal(r.requests, 1);
  assert.equal(r.results.length, 25);
});

test("1206E E3: a failure on chunk 2 keeps the first 25 landed and the 17 unsent staged, with the error", async () => {
  const calls = [];
  const ok = okDispatch(calls);
  let n = 0;
  const batch = mkBatch(42);
  const r = await sendAnswersInChunks(batch, async (chunk) => (++n === 2 ? (calls.push("x"), { ok: false, results: [], error: "boom" }) : ok(chunk)));
  assert.equal(r.results.length, 25);
  assert.deepEqual(r.unsent.map((u) => u.id), batch.slice(25).map((b) => b.id));
  assert.equal(r.error, "boom");
  assert.equal(r.requests, 2);
});

test("1206E E3: a thrown fetch error stops the send and leaves the chunk unsent", async () => {
  const r = await sendAnswersInChunks(mkBatch(30), async () => { throw new Error("offline"); });
  assert.equal(r.unsent.length, 30);
  assert.equal(r.error, "offline");
  assert.equal(r.requests, 1);
});

test("D4 lastLaneLogEvent & buildStatusStrip: matches newest done/decision per lane across Squads", () => {
  const now = Date.parse("2026-11-25T12:00:00Z");
  const logs = {
    vs: [
      { ts: "2026-11-25T11:00:00Z", lane: "@desk", type: "done", text: "old done" },
      { ts: "2026-11-25T11:50:00Z", lane: "desk", type: "decision", text: "shipped D4" },
      { ts: "2026-11-25T11:55:00Z", lane: "desk", type: "blocker", text: "ignored non-done" },
    ],
  };
  assert.equal(lastLaneLogEvent(logs.vs, "desk", "@desk")?.text, "shipped D4");
  const groups = buildStatusStrip([squad("vs", "VibeSquad")], logs, now);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].lanes.length, 2); // Desk + @desk
  const deskLane = groups[0].lanes.find((l) => l.laneId === "desk");
  assert.equal(deskLane?.leadState, "running");
  assert.equal(deskLane?.lastEvent, "shipped D4");
  assert.equal(deskLane?.lastEventType, "decision");
});

test("D4 demoDecisionItems: 14 items across 3 Squads with all 3 row types and optional D3/C2 fields", () => {
  const items = demoDecisionItems(Date.parse("2026-11-25T12:00:00Z"));
  assert.equal(items.length, 14);
  assert.equal(new Set(items.map((i) => i.squad)).size, 3);
  assert.ok(items.some((i) => classifyDecisionRow(i) === "yesno"));
  assert.ok(items.some((i) => classifyDecisionRow(i) === "answer"));
  assert.ok(items.some((i) => classifyDecisionRow(i) === "offscreen"));
  assert.ok(items.some((i) => i.inferred === true));
  assert.ok(items.some((i) => Array.isArray(i.sourceIds) && i.sourceIds.length > 1));
});

test("D4 URL state: ?view=decisions parses and serializes cleanly", () => {
  assert.deepEqual(parseUrlState("?view=decisions"), { team: null, agent: null, slot: null, tab: null, view: "decisions" });
  assert.equal(serializeUrlState({ team: "vs", agent: null, view: "decisions" }, "?demo="), "?demo=&view=decisions");
  assert.equal(serializeUrlState({ team: "vs", agent: null }, "?demo=&view=decisions"), "?demo=&team=vs");
  assert.deepEqual(parseUrlState("?team=vs&agent=a&view=decisions"), { team: "vs", agent: "a", slot: null, tab: null });
});

test("D4 BoringAde wiring: Home is the default and Decision Desk opens from the station or URL", () => {
  hs.slots = [];
  globalThis.__calls = [];
  globalThis.location = { search: "" };
  const v = squad();
  const baseProps = { views: [v], view: v, onSelectSquad: () => {}, onOpenPin: () => {}, onSpinUpPin: () => {}, onSpinUpOverlord: () => {}, onAddBuddy: () => {}, onNewSquad: () => {}, onSettings: () => {}, onSuccessor: () => {} };
  hs.i = 0;
  const t = BoringApp(baseProps);
  const decisionView = (tree) => {
    const workspace = walk(tree, (node) => node.type === DecisionDeskWorkspace)[0];
    assert.ok(workspace, "BoringApp mounts the Decision Desk workspace");
    return byId(DecisionDeskWorkspace(workspace.props), "boring-decisions-view");
  };
  assert.equal(decisionView(t), null, "bare URL leaves Decision Desk closed");
  const decide = byId(t, "boring-decisions-nav");
  assert.ok(decide, "station Decide count is present");
  decide.props.onClick();
  hs.i = 0;
  assert.ok(decisionView(BoringApp(baseProps)));
  globalThis.location = { search: "?view=decisions" };
  hs.slots = [];
  hs.i = 0;
  BoringApp(baseProps);
  hs.i = 0;
  assert.ok(decisionView(BoringApp(baseProps)));
  assert.equal(byId(t, "boring-project-view"), null);
  assert.deepEqual(boringLandingFromUrl([v], "?view=decisions"), { mode: "decisions", teamId: null });
  assert.deepEqual(boringBreadcrumb({ project: "VibeSquad", mode: "decisions", laneLabel: null, agentLabel: null }), [{ key: "project", label: "Decision Desk" }]);
  assert.equal(boringActiveSelection({ mode: "decisions", views: [v], teamId: "vs", agentId: null, laneId: null, role: "brainstorm", workerId: null }).rowKey, null);
});

test("D4 r2 (UX R37): lean opt-in constant, quiet-lane fold + sort, decision-aware lane match, and counts that add up", () => {
  assert.equal(DECISION_LEANS_OPT_IN, true, "option (b): leans are explicit opt-in");
  const now = Date.parse("2026-11-25T12:00:00Z");
  const L = (laneId, over = {}) => ({ key: laneId, squadId: "vs", laneId, label: laneId, code: "", leadState: "idle", lastEvent: "", lastEventType: "", age: "", openAgentId: null, lastTs: now - QUIET_LANE_MS - 1, openDecisions: 0, ...over });
  const lanes = [L("_desk", { lastTs: 0 }), L("old"), L("waiting", { openDecisions: 2 }), L("fresh", { lastTs: now - 60_000 }), L("err", { leadState: "error" }), L("blank", { lastTs: 0, leadState: "none" })];
  assert.equal(isQuietLane(lanes[2], now), false, "open decisions are never quiet");
  const { shown, quiet } = splitQuietLanes(lanes, now);
  assert.deepEqual(quiet.map((l) => l.laneId), ["old", "blank"]);
  assert.deepEqual(shown.map((l) => l.laneId), ["_desk", "waiting", "err", "fresh"], "Desk first, then lanes needing the owner, then the rest");
  assert.equal(decisionMatchesLane({ squad: "VS", lane: "@waiting" }, "vs", "waiting", "@waiting"), true);
  assert.equal(decisionMatchesLane({ squad: "efi", lane: "waiting" }, "vs", "waiting", ""), false);
  assert.equal(decisionMatchesLane({ squad: "vs", lane: "" }, "vs", "_desk", ""), true);
  assert.equal(decisionSummary([{ kind: "yesno" }, { kind: "answer" }, { kind: "offscreen" }]), "3 open · 2 here · 1 off-screen");
  assert.equal(decisionSummary([]), "All clear across Squads");
});

test("D4 r3 (Review-Gemini MEDIUM): the Desk landing hold clears once the Desk lands, so a Back before any input is still canonicalized", () => {
  // Load hold: bare and ?view=decisions both hold (R38 m1: no ?team= flash on a fresh ?view=decisions load); ?team= / ?agent= never do.
  assert.equal(deskLandingAtLoad(parseUrlState("?demo="), true), true);
  assert.equal(deskLandingAtLoad(parseUrlState("?demo=&view=decisions"), true), true, "R38 m1: a fresh ?view=decisions load holds too");
  assert.equal(deskLandingAtLoad(parseUrlState("?team=vs"), true), false);
  assert.equal(deskLandingAtLoad(parseUrlState("?agent=a"), true), false);
  assert.equal(deskLandingAtLoad(parseUrlState(""), false), false);
  // Script App's two URL-sync effects + onPop over: bare load -> Desk mounts -> Back to a non-canonical ?team= entry before any input.
  const app = { pending: deskLandingAtLoad(parseUrlState("?demo="), true), popActive: true, search: "?demo=", writes: [] };
  const run = (decisionView, next) => {
    const g = deskLandingGate({ pending: app.pending, decisionView, popActive: app.popActive, boring: true });
    app.pending = g.pending;
    if (g.hold) return "held";
    const d = urlSyncDecision({ next, current: app.search, popActive: app.popActive, storybookReplace: () => false });
    if (d.write) { app.writes.push([d.replace ? "replace" : "push", next]); app.search = next; }
    return d;
  };
  assert.equal(run(false, "?demo=&team=vs"), "held", "first frame: the first project's ?team= is not written before the Desk");
  run(true, "?demo=&view=decisions"); // Effect 2: the Desk mounted
  assert.equal(app.pending, false, "the landing is done: the hold is cleared");
  assert.deepEqual(app.writes, [["replace", "?demo=&view=decisions"]], "the load's own entry is replaced, never pushed");
  // Back to a pasted ?team=vs&tab=bogus entry before any pointerdown/keydown: onPop clears (already clear) and the heal still replaces.
  app.search = "?demo=&team=vs&tab=bogus";
  app.pending = false; // onPop
  run(false, "?demo=&team=vs");
  assert.deepEqual(app.writes.at(-1), ["replace", "?demo=&team=vs"], "popped ?team= entry canonicalized with replaceState");
  // Even if a pop lands while the hold is still pending (Desk not mounted yet), onPop's clear lets the pop's write through.
  assert.deepEqual(deskLandingGate({ pending: false, decisionView: false, popActive: true, boring: true }), { hold: false, pending: false });
  assert.deepEqual(deskLandingGate({ pending: true, decisionView: false, popActive: true, boring: true }), { hold: true, pending: true });
  assert.deepEqual(deskLandingGate({ pending: true, decisionView: false, popActive: false, boring: true }), { hold: false, pending: false }, "first input ends it");
  assert.deepEqual(deskLandingGate({ pending: true, decisionView: false, popActive: true, boring: false }), { hold: false, pending: true }, "Psycho never holds");
  // App wiring: both effects and onPop go through the gate; no u.view exclusion left.
  const appSrc = readFileSync(join(ROOT, "src", "App.tsx"), "utf8");
  assert.match(appSrc, /const deskLandingPending = useRef\(deskLandingAtLoad\(parseUrlState\(location\.search\), DECISION_DESK_DEFAULT_LANDING\)\);/);
  assert.doesNotMatch(appSrc, /u\.view !== "decisions"/);
  assert.match(appSrc, /armPop\(\); \/\/ a second pop retargets[^\n]*\n\s*deskLandingPending\.current = false;/, "onPop clears the hold");
  assert.equal(appSrc.match(/deskLandingPending\.current = hold[12]\.pending;/g)?.length, 2, "both URL-sync effects store the gate's verdict");
  assert.ok(appSrc.indexOf("const deskLandingPending") < appSrc.indexOf("const onPop = "), "declared before onPop uses it");
});

test("D4 r3: Bugs lane open decisions count @bug asks once (lane id \"bug-chaser\" and \"bug\")", () => {
  const now = Date.parse("2026-11-25T12:00:00Z");
  for (const laneId of ["bug-chaser", "bug"]) {
    const v = squad();
    v.bugs = { pin: { lane: { id: laneId, name: "Bugs" }, lead: null, brainstorm: null, workers: [] }, leadRunning: false, needsYou: 0 };
    const items = [
      { id: "a", squad: "vs", lane: "@bug", kind: "yesno", lean: "x", ts: 1 },
      { id: "b", squad: "vs", lane: "bug", kind: "answer", lean: "", ts: 2 },
      { id: "c", squad: "vs", lane: laneId, kind: "answer", lean: "", ts: 3 },
    ];
    const [g] = buildStatusStrip([v], {}, now, items);
    const bugsLine = g.lanes.find((l) => l.label === "Bugs");
    assert.equal(bugsLine.openDecisions, 3, `${laneId}: 3 asks, each counted once`);
  }
});

test("D4 r3 (UX R38 m3): the status strip lists Squads in the feed's order; Squads without feed items keep their order after", () => {
  const groups = [{ squadId: "vs" }, { squadId: "site" }, { squadId: "efi" }, { squadId: "quiet" }];
  const feed = groupFeedBySquad([
    { id: "1", squad: "EFI", squadName: "E", ts: 10 },
    { id: "2", squad: "site", squadName: "S", ts: 20 },
    { id: "3", squad: "vs", squadName: "V", ts: 30 },
  ]);
  assert.deepEqual(orderStripLikeFeed(groups, feed).map((g) => g.squadId), ["efi", "site", "vs", "quiet"]);
  assert.deepEqual(orderStripLikeFeed(groups, []).map((g) => g.squadId), ["vs", "site", "efi", "quiet"], "empty feed keeps the views order");
  const dd = readFileSync(join(ROOT, "src", "BoringDecisionDesk.tsx"), "utf8");
  assert.match(dd, /\{stripGroups\.map\(\(g\) =>/, "the strip renders the feed-ordered groups");
});

test("D4 r3: no dead .boring-decision-dot.st-waiting rule (waiting lanes render st-needs-you)", () => {
  const css = readFileSync(join(ROOT, "src", "boring.css"), "utf8");
  assert.doesNotMatch(css, /\.boring-decision-dot\.st-waiting/);
  assert.match(css, /\.boring-decision-dot\.st-needs-you \{ background: var\(--st-attn\); \}/);
});

test("D4 P2 (UX R38 m2 + m4, idea-1070): wide rail grows past 580px; stacked layout puts feed before scroll-capped strip", () => {
  const dd = readFileSync(join(ROOT, "src", "BoringDecisionDesk.tsx"), "utf8");
  const deskJsx = dd.slice(dd.indexOf('data-testid="boring-decision-desk"'));
  const nonMockStart = deskJsx.indexOf('{!useMockLayout && !isOneDecide && attention}');
  assert.ok(nonMockStart > 0, "skin-off decision desk branch exists");
  const jsx = deskJsx.slice(nonMockStart);
  const feedIdx = jsx.indexOf('data-testid="boring-decision-feed"');
  const offscreenIdx = jsx.indexOf('data-testid="boring-decision-offscreen"');
  const stripIdx = jsx.indexOf('{liveStatusSection}');
  assert.ok(feedIdx > 0 && offscreenIdx > 0 && stripIdx > 0 && feedIdx < offscreenIdx && offscreenIdx < stripIdx, "P2b m1: DOM/tab order is feed -> off-screen -> strip");
  assert.equal(DECISION_LEANS_OPT_IN, true, "leans stay opt-in");

  const css = readFileSync(join(ROOT, "src", "boring.css"), "utf8");
  const d4Start = css.indexOf("/* @desk D4 r2");
  const tail = css.slice(d4Start);
  assert.doesNotMatch(tail, /@(media|container)\b/, "no @media/@container at-rules in boring.css D4/P2/P2b block");
  assert.match(css, /\.boring-decision-desk\s*\{[^}]*width:\s*100%/, "desk stretches inside column flex wrap");
  assert.doesNotMatch(tail, /minmax\(500px,\s*580px\)/, "m2: 580px rail cap removed");
  assert.match(tail, /\.boring-decision-desk\.is-wide\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*clamp\(/, "m2: wide rail uses responsive clamp()");
  assert.match(tail, /\.boring-decision-desk:not\(\.is-wide\)\s+\.boring-decision-strip\s*\{[^}]*max-height:\s*min\(320px,\s*35vh\);[^}]*overflow-y:\s*auto;/, "m4: stacked strip has capped scroll height");
  assert.match(tail, /\.boring-decision-desk:not\(\.is-wide\)\s+\.boring-decision-strip-squad-btn\s*\{[^}]*position:\s*sticky;/, "P2b m2: sticky Squad heads in stacked strip");
  assert.match(tail, /\.boring-decision-desk:not\(\.is-wide\)\s+\.boring-decision-strip\.has-scroll-more\s+\.boring-decision-strip-fade\s*\{[^}]*position:\s*sticky;/, "P2b m2: bottom fade scroll cue when stacked strip overflows");
  assert.match(tail, /\.is-wide\s+\.boring-decision-strip-groups\s*\{[^}]*grid-template-columns:\s*max-content\s+max-content\s+max-content\s+max-content\s+minmax\(0,\s*1fr\)\s+auto;/, "P2b r2 m1: rail lines share one column set");
  assert.match(tail, /\.is-wide\s+\.boring-decision-strip-line\s*\{[^}]*grid-template-columns:\s*subgrid;/, "P2b r2 m1: rail lines subgrid from the shared columns");
});

test("F4 shows one oldest answer per project and six deferred answers with ages", async (t) => {
  const now = Date.parse("2026-12-15T18:00:00Z");
  const ask = (squad, index, kind, minutes) => ({
    id: `${squad}-${index}`,
    squad,
    lane: "desk",
    kind,
    ask: `Owner, choose ${index} for ${squad}`,
    ts: now - minutes * 60_000,
  });
  const views = ["one", "two", "three"].map((id) => squad(id, id));
  const questions = views.flatMap(({ team }) => [
    ask(team.id, "new", "", 10),
    ask(team.id, "old", "answer", 30),
    { ...ask(team.id, "middle", "", 20), lean: "  " },
  ]);
  const permission = ask("one", "permission", "permission", 40);
  const chore = { ...ask("one", "chore", "", 35), lean: "Run the build" };
  t.mock.method(globalThis, "fetch", async (url) => ({
    ok: true,
    json: async () => url === "/__vibesquad/decisions" ? { items: [...questions, permission, chore] } : [],
  }));
  t.after(() => {
    for (const slot of hs.slots) slot?.cleanup?.();
    hs.slots = [];
    resetDecisionStoreForTest();
  });
  hs.i = 0;
  hs.slots = [];
  await refreshDecisions();
  const renderFeed = () => {
    hs.i = 0;
    return byId(BoringDecisionDesk({ views, now, scope: useDecisionScope(views, [], null) }), "boring-decision-feed");
  };
  const feed = renderFeed();
  const deferred = byId(feed, "boring-decision-deferred");
  const clickSummary = (fold) => fold.props.children[0].props.onClick({ preventDefault() {} });
  const title = walk(deferred, (n) => n.props?.id === "boring-decision-deferred-title")[0];
  const note = walk(deferred, (n) => n.props?.id === "boring-decision-deferred-note")[0];
  const meta = walk(feed, (n) => n.props?.className === "boring-decision-section-meta")[0];
  assert.equal(deferred.type, "details");
  assert.equal(deferred.props.open, false);
  assert.equal(title.props.children.join(""), "Deferred · 6");
  assert.equal(note.props.children.trim(), "Held back: one creative question per project, 3 projects at a time. They move up as you answer.");
  assert.equal(meta.props.children.join(""), "Oldest first · 5 shown · 6 deferred");
  assert.equal(deferred.props.children[1].props.className, "boring-decision-deferred-cards");
  for (const { team } of views) {
    const prominent = byId(feed, `boring-decision-squad-${team.id}`);
    assert.ok(byId(prominent, `boring-decision-card-${team.id}-old`));
    for (const [index, age] of [["new", "10m"], ["middle", "20m"]]) {
      const id = `${team.id}-${index}`;
      assert.equal(byId(prominent, `boring-decision-card-${id}`), null);
      const card = byId(deferred, `boring-decision-card-${id}`);
      assert.equal(walk(card, (n) => n.props?.className === "boring-decision-age")[0].props.children, age);
      assert.ok(byId(card, `boring-decision-input-${id}`));
    }
  }
  for (const item of [permission, chore]) {
    assert.ok(byId(feed, `boring-decision-card-${item.id}`));
    assert.equal(byId(deferred, `boring-decision-card-${item.id}`), null);
  }

  const foldFrom = () => byId(renderFeed(), "boring-decision-deferred");
  clickSummary(deferred);
  const openFold = foldFrom();
  assert.equal(openFold.props.open, true);
  const inputFrom = (fold) => byId(fold, "boring-decision-input-one-new");
  inputFrom(openFold).props.onChange({ target: { value: "Use blue" } });
  clickSummary(foldFrom());
  assert.equal(foldFrom().props.open, true);
  inputFrom(foldFrom()).props.onChange({ target: { value: "" } });
  clickSummary(foldFrom());
  assert.equal(foldFrom().props.open, false);

  const anchor = "boring-decision-card-one-new";
  assert.equal(byId(deferred, anchor).props.id, anchor);
  const detailElement = { open: false };
  const cardElement = {
    closest: () => detailElement,
    scrollIntoView: t.mock.fn(() => assert.equal(detailElement.open, true)),
    focus: t.mock.fn(),
  };
  const originalDocument = globalThis.document;
  const originalLocation = window.location;
  globalThis.document = { getElementById: (id) => id === anchor ? cardElement : null };
  window.location = { hash: `#${anchor}` };
  try {
    foldFrom();
    assert.equal(foldFrom().props.open, true);
    assert.equal(cardElement.scrollIntoView.mock.callCount(), 1);
    assert.equal(cardElement.focus.mock.callCount(), 1);
  } finally {
    globalThis.document = originalDocument;
    window.location = originalLocation;
  }
});

test("F4 caps legacy answers across four projects and keeps permissions and chores prominent", async () => {
  const { splitCreativeQuestions } = await import("../src/decisionLogic.ts");
  const items = [
    { squad: "four", kind: "", ts: 5 },
    { squad: "one", kind: "answer", ts: 1 },
    { squad: "two", ts: 2 },
    { squad: "three", kind: "", lean: "   ", ts: 3 },
    { squad: "ONE", kind: "", ts: 4 },
  ];
  const uncapped = [
    { squad: "one", kind: "permission", ts: 6 },
    { squad: "one", kind: "chore", ts: 7 },
    { squad: "one", kind: "", lean: "Run the build", ts: 8 },
    { squad: "one", kind: "offscreen", ts: 9 },
  ];
  assert.deepEqual(splitCreativeQuestions([...items, ...uncapped]), {
    prominent: [items[1], items[2], items[3], ...uncapped],
    deferred: [items[4], items[0]],
  });
  assert.deepEqual(splitCreativeQuestions(items.filter((item) => item.squad !== "two")).prominent, [
    items[1], items[3], items[0],
  ]);
});

test("Decision card IDs remain compatible with persisted pin card IDs", async () => {
  const { decisionCardId } = await import("../src/decisionLogic.ts");
  const { cardId } = await import("../server/pin-ideas.mjs");
  const decision = {
    summary: "Ask Owner",
    decides: "Sets the  palette",
    action: "Use BLUE",
    alternatives: ["Try red", "Try green"],
    riffLane: "art",
  };
  const text = [decision.summary, decision.decides, decision.action, ...decision.alternatives].join("\n");
  assert.equal(decisionCardId("rn-author", decision), cardId("decision", "rn-author", "art", text));
  assert.equal(decisionCardId("rn-successor", decision), decisionCardId("rn-author", decision));
});

// The desk's effects run inline under these stubs; its async log load must not land in the next component's hook slots.
// Run its cleanups (the effects' "unmount") before rendering a card on its own.
function unmountDesk() {
  for (const slot of hs.slots) if (slot && typeof slot.cleanup === "function") slot.cleanup();
  hs.slots = [];
}

test("sweep card lists the targets and requires explicit confirmation of each preview", async (t) => {
  const now = Date.now();
  const item = {
    id: "ny-sweep", kind: "action", ask: "Scratch budget exceeded", squad: "alpha", lane: "desk", ts: now,
    decides: "Clears merged worktrees and scratch in Alpha",
    action: { verb: "sweep-apply", args: { project: "Alpha" } },
  };
  const targets = Array.from({ length: 7 }, (_, i) => ({
    path: `/managed/Alpha/unit-${i}`, kind: "worktree", bytes: 1024, owner: "Test owner",
  }));
  const preview = {
    cardId: item.id, verb: "sweep-apply", project: "Alpha", previewHash: "first", targets,
    liveRoster: { status: "checked", excluded: 0 },
  };
  const fresh = { ...preview, previewHash: "second", targets: targets.slice(1), liveRoster: { status: "checked", excluded: 1 } };
  const approvals = [];
  let previewResponse = { preview };
  let previewOK = true;
  const results = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/__vibesquad/decisions") return { ok: true, json: async () => ({ items: [item] }) };
    if (url.startsWith("/__vibesquad/owner-actions/preview")) return { ok: previewOK, json: async () => previewResponse };
    if (url === "/__vibesquad/owner-actions/run") {
      approvals.push(JSON.parse(options.body));
      return approvals.length === 1
        ? { ok: false, json: async () => ({ code: "OWNER_ACTION_STALE", preview: fresh }) }
        : { ok: true, json: async () => ({ retryReason: "sweep-lock-busy", result: { outcomes: [] } }) };
    }
    return { ok: true, json: async () => [] };
  });
  t.after(() => {
    for (const slot of hs.slots) slot?.cleanup?.();
    hs.slots = [];
    resetDecisionStoreForTest();
  });
  hs.i = 0;
  hs.slots = [];
  const views = [squad("alpha", "Alpha")];
  await refreshDecisions();
  const desk = BoringDecisionDesk({ views, now, scope: useDecisionScope(views, [], null) });
  const card = byId(desk, `boring-decision-card-${item.id}`);
  assert.equal(card.props["data-row-type"], "action");
  assert.equal(byId(card, `boring-decision-input-${item.id}`), null);
  const action = React.Children.toArray(card.props.children).find((node) => node.props?.onSweep);
  assert.ok(action);

  unmountDesk();
  const render = () => {
    hs.i = 0;
    return action.type({ ...action.props, onSweep: (result) => results.push(result) });
  };
  const button = (name) => walk(render(), (node) => node.type === "button" && node.props.children === name)[0];
  const listed = () => walk(render(), (node) => node.type === "ul")[0].props.children.map((row) => row.key);
  const markup = () => JSON.stringify(render());

  assert.equal(button("Approve"), undefined);
  assert.match(markup(), /Clears merged worktrees and scratch in Alpha/);
  assert.match(markup(), /Review before anything is deleted/);
  await button("Review sweep").props.onClick();
  assert.deepEqual(listed(), targets.map((row) => row.path));
  button("Approve").props.onClick();
  assert.equal(approvals.length, 0);
  assert.equal(walk(render(), (node) => node.type === "details")[0].props.open, undefined);
  assert.equal(walk(render(), (node) => node.type === "ul")[0].props.tabIndex, 0);
  assert.ok(markup().indexOf("Permanently delete") < markup().indexOf("Directories to delete"));
  button("Cancel").props.onClick();
  assert.ok(button("Approve"));
  button("Approve").props.onClick();
  await button("Confirm deletion").props.onClick();
  assert.equal(approvals[0].previewHash, "first");
  assert.deepEqual(listed(), fresh.targets.map((row) => row.path));
  assert.match(markup(), /Previous count: 7\. New count: 6\./);
  assert.equal(button("Confirm deletion"), undefined);
  button("Approve").props.onClick();
  await button("Confirm deletion").props.onClick();
  assert.deepEqual(approvals[1], { cardId: item.id, verb: "sweep-apply", previewHash: "second" });
  assert.equal(results[0].retryReason, "sweep-lock-busy");
  assert.ok(button("Review sweep"));
  previewResponse = { preview: { ...fresh, targets: [] } };
  await button("Review sweep").props.onClick();
  assert.match(markup(), /No eligible directories\. Pin with \.vs-keep or merge\./);
  previewOK = false;
  previewResponse = { code: "OWNER_ACTION_OUTCOME_UNKNOWN", error: "raw backend detail" };
  await button("Check again").props.onClick();
  assert.match(markup(), /Ask the lead to check the squad log before dismissing/);
  assert.doesNotMatch(markup(), /raw backend detail/);
  assert.ok(button("Dismiss"));
});

test("waiver card explains the bound grant and requires confirmation after a stale response", async (t) => {
  const target = { team: "alpha", lane: "desk", branch: "desk/oa4", reason: "Independent families capped" };
  const item = {
    id: "ny-waiver", kind: "action", ask: "Review waiver", squad: target.team, lane: target.lane, ts: Date.now(),
    action: { verb: "review-waiver", args: target },
  };
  const preview = {
    cardId: item.id, verb: "review-waiver", previewHash: "vacant", targets: [target],
    reviewerGate: "Tier A reviewer independence", expiresAfterMs: 7 * 86_400_000, existingGrants: [],
  };
  const reserved = { ...target, id: "fixture-grant", expires: Date.parse("2026-12-25T13:00:00Z"), status: "reserved" };
  const approvals = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/__vibesquad/decisions") return { ok: true, json: async () => ({ items: [item] }) };
    if (url.startsWith("/__vibesquad/owner-actions/preview")) return { ok: true, json: async () => ({ preview }) };
    if (url === "/__vibesquad/owner-actions/run") {
      approvals.push(JSON.parse(options.body));
      return { ok: false, json: async () => ({
        code: "OWNER_ACTION_STALE", preview: { ...preview, previewHash: "occupied", existingGrants: [reserved] },
      }) };
    }
    return { ok: true, json: async () => [] };
  });
  t.after(() => {
    for (const slot of hs.slots) slot?.cleanup?.();
    hs.slots = [];
    resetDecisionStoreForTest();
  });
  hs.i = 0;
  hs.slots = [];
  await refreshDecisions();
  const views = [squad("alpha", "Alpha")];
  const desk = BoringDecisionDesk({ views, now: item.ts, scope: useDecisionScope(views, [], null) });
  const card = byId(desk, `boring-decision-card-${item.id}`);
  const action = React.Children.toArray(card.props.children).find((node) => node.props?.onWaiver);
  assert.ok(action);
  unmountDesk();
  const render = () => {
    hs.i = 0;
    return action.type(action.props);
  };
  const button = (name) => walk(render(), (node) => node.type === "button" && node.props.children === name)[0];
  const waiverDetails = () => {
    const details = React.Children.toArray(render().props.children).find((node) => node.props?.preview?.verb === "review-waiver");
    return JSON.stringify(details.type(details.props));
  };

  assert.equal(button("Approve"), undefined);
  await button("Review waiver").props.onClick();
  for (const text of [views[0].team.name, target.lane, target.branch, target.reason, "Skip cross-family review for Tier A", "1 use · expires 7 days after approval"]) {
    assert.ok(waiverDetails().includes(text), text);
  }
  button("Approve").props.onClick();
  assert.deepEqual(approvals, []);
  button("Cancel").props.onClick();
  assert.equal(button("Confirm waiver"), undefined);
  button("Approve").props.onClick();
  await button("Confirm waiver").props.onClick();
  assert.deepEqual(approvals, [{ cardId: item.id, verb: "review-waiver", previewHash: "vacant" }]);
  assert.match(waiverDetails(), /in use.*0 \/ 1 uses left.*8:00 AM ET/);
  assert.match(JSON.stringify(render()), /The waiver preview changed/);
  assert.equal(button("Approve"), undefined);
  assert.equal(button("Confirm waiver"), undefined);
});

test("catch-up card presents the reviewed refs and WIP and keeps a paused action retryable", async (t) => {
  const now = Date.now();
  const item = {
    id: "ny-catchup", kind: "action", ask: "Catch up shared main", squad: "alpha", lane: "desk", ts: now,
    action: { verb: "catch-up-shared-main", args: { repoPath: "/projects/Alpha" } },
  };
  const target = {
    path: "/projects/Alpha", tip: "a".repeat(40), targetSha: "b".repeat(40), recoveryRef: "recovery/fixture",
    wip: [{ status: " M", path: "draft.txt" }],
  };
  const preview = { cardId: item.id, verb: item.action.verb, targets: [target], previewHash: "first", blocked: null };
  const fresh = { ...preview, previewHash: "second", targets: [{ ...target, tip: "c".repeat(40) }] };
  const approvals = [];
  let previewResponse = preview;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/__vibesquad/decisions") return { ok: true, json: async () => ({ items: [item] }) };
    if (url.startsWith("/__vibesquad/owner-actions/preview")) return { ok: true, json: async () => ({ preview: previewResponse }) };
    if (url === "/__vibesquad/owner-actions/run") {
      approvals.push(JSON.parse(options.body));
      return approvals.length === 1
        ? { ok: false, json: async () => ({ code: "OWNER_ACTION_STALE", preview: fresh }) }
        : { ok: true, json: async () => ({ retryReason: "catch-up-paused", result: { message: "Resolve the conflict before retrying." } }) };
    }
    return { ok: true, json: async () => [] };
  });
  t.after(() => {
    for (const slot of hs.slots) slot?.cleanup?.();
    hs.slots = [];
    resetDecisionStoreForTest();
  });
  hs.i = 0;
  hs.slots = [];
  const views = [squad("alpha", "Alpha")];
  await refreshDecisions();
  const desk = BoringDecisionDesk({ views, now, scope: useDecisionScope(views, [], null) });
  const card = byId(desk, `boring-decision-card-${item.id}`);
  const action = React.Children.toArray(card.props.children).find((node) => node.props?.onCatchUp);
  assert.ok(action);
  unmountDesk();
  function render() {
    hs.i = 0;
    return action.type({ ...action.props, onCatchUp: () => assert.fail("A paused catch-up must stay on its card") });
  }
  const button = (name) => walk(render(), (node) => node.type === "button" && node.props.children === name)[0];
  const markup = () => JSON.stringify(render());

  await button("Review catch-up").props.onClick();
  for (const field of [target.path, target.tip, target.targetSha, target.recoveryRef, "draft.txt"]) assert.ok(markup().includes(field));
  button("Approve").props.onClick();
  assert.ok(markup().indexOf("Cancel") < markup().indexOf("Confirm catch-up"), "Cancel must precede Confirm catch-up");
  assert.ok(markup().indexOf("Confirm catch-up") < markup().indexOf("Work in progress"));
  assert.equal(approvals.length, 0);
  button("Cancel").props.onClick();
  assert.ok(button("Approve"));
  button("Approve").props.onClick();
  await button("Confirm catch-up").props.onClick();
  assert.ok(markup().includes(fresh.targets[0].tip));
  assert.match(markup(), /Review the updated preview before approving/);
  assert.equal(button("Confirm catch-up"), undefined);
  button("Approve").props.onClick();
  await button("Confirm catch-up").props.onClick();
  assert.deepEqual(approvals.map(({ previewHash }) => previewHash), ["first", "second"]);
  assert.match(markup(), /Resolve the conflict before retrying/);
  previewResponse = { ...fresh, blocked: "The main checkout has staged changes." };
  await button("Review catch-up").props.onClick();
  assert.match(markup(), /main checkout has staged changes/);
  assert.ok(button("Check again"));
  assert.equal(button("Approve"), undefined);
});

test("owner reviews the exact waiver before POST and can edit scope without leaking fields", async (t) => {
  hs.slots = [];
  t.after(() => { hs.slots = []; });
  const requests = [];
  const grants = [];
  let receipt;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push([url, options.method, JSON.parse(options.body)]);
    if (requests.length === 1) return { ok: false, status: 409, json: async () => ({ error: "Already granted" }) };
    return { ok: true, json: async () => ({ id: "grant", expires: 12345 }) };
  });
  const views = [{ team: { id: "alpha", name: "Alpha", lanes: [{ id: "desk" }] } }];
  const render = () => {
    hs.i = 0;
    return NewWaiver({ views, grants, onGranted: value => { receipt = value; }, disabled: false });
  };
  const button = name => walk(render(), n => n.type === "button" && n.props.children === name)[0].props;
  const field = name => walk(render(), n => n.type === "label" && n.props.children[0] === name)[0].props.children[1].props;
  const change = (name, value) => field(name).onChange({ target: { value } });
  const preview = () => {
    const node = walk(render(), n => !!n.props?.preview)[0];
    return JSON.stringify(node.type(node.props));
  };
  button("New waiver").onClick();
  change("Team", "alpha");
  change("Lane", "desk");
  change("Branch name", "discard");
  change("Reason (required)", "discard");
  change("Expiry", "168");
  change("Use cap", "9");
  change("Scope", "promise");
  change("Promise reference", "proposal:discard");
  button("Review waiver").onClick();
  button("Cancel").onClick();
  button("New waiver").onClick();
  for (const name of ["Team", "Lane", "Branch name", "Reason (required)"]) assert.equal(field(name).value, "");
  assert.equal(field("Scope").value, "branch");
  assert.equal(field("Use cap").value, 1);
  change("Scope", "promise");
  assert.equal(field("Promise reference").value, "");
  assert.equal(field("Use cap").value, 3);
  change("Scope", "branch");
  change("Team", "alpha");
  change("Lane", "desk");
  change("Branch name", "feature/a");
  assert.equal(field("Expiry").value, 24);
  assert.equal(field("Use cap").value, 1);
  assert.equal(field("Use cap").children.length, 10);
  change("Reason (required)", "  ");
  assert.equal(button("Review waiver").disabled, true);
  change("Reason (required)", "  Families capped  ");
  button("Review waiver").onClick();
  assert.match(preview(), /Alpha/);
  assert.match(preview(), /Branch · feature\/a.*1 use · expires 1 day/);
  button("Edit").onClick();
  change("Scope", "lane");
  assert.equal(field("Use cap").value, 3);
  change("Expiry", "1");
  button("Review waiver").onClick();
  assert.match(preview(), /Lane · only branches whose writers are all in this team and lane.*3 uses · expires 1 hour/);
  grants.push({ team: "alpha", lane: "desk", scope: "lane" });
  assert.equal(button("Confirm waiver").disabled, true);
  button("Edit").onClick();
  change("Scope", "promise");
  assert.equal(button("Review waiver").disabled, true);
  change("Promise reference", "proposal:oak");
  assert.equal(field("Use cap").value, 3);
  change("Use cap", "10");
  change("Scope", "branch");
  assert.equal(field("Use cap").value, 10);
  change("Scope", "promise");
  assert.equal(field("Use cap").value, 10);
  button("Review waiver").onClick();
  assert.match(preview(), /Promise · proposal:oak · desk branches only · all writers must be in this team and lane with this promise reference.*10 uses · expires 1 hour/);
  assert.deepEqual(requests, []);
  await button("Confirm waiver").onClick();
  assert.deepEqual(requests, [["/__vibesquad/runner/review-waiver", "POST", {
    team: "alpha", lane: "desk", reason: "Families capped", scope: "promise",
    promiseRef: "proposal:oak", maxUses: 10, expiresInMs: 3600000,
  }]]);
  assert.equal(receipt, undefined);
  assert.match(JSON.stringify(render()), /Already granted/);
  await button("Confirm waiver").onClick();
  assert.equal(receipt.id, "grant");
});

test("a promise waiver can be limited to listed branches (idea-2829)", async (t) => {
  hs.slots = [];
  t.after(() => { hs.slots = []; });
  const posts = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    posts.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ id: "grant", expires: 12345 }) };
  });
  const views = [{ team: { id: "alpha", name: "Alpha", lanes: [{ id: "desk" }] } }];
  const grants = [];
  const render = () => { hs.i = 0; return NewWaiver({ views, grants, onGranted() {}, disabled: false }); };
  const button = name => walk(render(), n => n.type === "button" && n.props.children === name)[0].props;
  const fields = name => walk(render(), n => n.type === "label" && n.props.children[0] === name);
  const change = (name, value) => fields(name)[0].props.children[1].props.onChange({ target: { value } });
  const listed = "Only these branches (optional)";
  button("New waiver").onClick();
  assert.equal(fields(listed).length, 0, "only a promise takes a branch list");
  change("Team", "alpha");
  change("Lane", "desk");
  change("Scope", "promise");
  change("Promise reference", "proposal:oak");
  change("Reason (required)", "Families capped");
  change(listed, " a, b\tb,,feature/c a ");
  button("Review waiver").onClick();
  const preview = walk(render(), n => !!n.props?.preview)[0];
  assert.match(JSON.stringify(preview.type(preview.props)), /Promise · proposal:oak · only branches a, b, feature\/c/);

  // The server keys a promise waiver on its promiseRef alone, so any grant on it, open or listed, in any order, blocks Confirm.
  const active = { team: "alpha", lane: "desk", scope: "promise", promiseRef: "proposal:oak" };
  grants.push({ ...active, promiseRef: "proposal:other" });
  assert.equal(button("Confirm waiver").disabled, false, "a different promise has its own slot");
  grants.push({ ...active, branches: ["a", "b"] });
  assert.equal(button("Confirm waiver").disabled, true, "a shorter listed grant occupies the slot");
  grants.length = 0;
  await button("Confirm waiver").onClick();
  assert.deepEqual(posts[0].branches, ["a", "b", "feature/c"]);

  button("Edit").onClick();
  change(listed, " , ");
  button("Review waiver").onClick();
  await button("Confirm waiver").onClick();
  assert.equal("branches" in posts[1], false, "a blank list stays an open promise grant");
  button("Edit").onClick();
  change(listed, "a");
  change("Scope", "lane");
  button("Review waiver").onClick();
  await button("Confirm waiver").onClick();
  assert.equal("branches" in posts[2], false, "another scope never sends the hidden list");
  button("Cancel").onClick();
  button("New waiver").onClick();
  change("Scope", "promise");
  assert.equal(fields(listed)[0].props.children[1].props.value, "");
});

test("Confirm stays disabled while the server slot is occupied (open to listed, listed to open, duplicate branch)", () => {
  hs.slots = [];
  const views = [{ team: { id: "alpha", name: "Alpha", lanes: [{ id: "desk" }] } }];
  const grants = [];
  const render = () => { hs.i = 0; return NewWaiver({ views, grants, onGranted() {}, disabled: false }); };
  const button = name => walk(render(), n => n.type === "button" && n.props.children === name)[0].props;
  const change = (name, value) => walk(render(), n => n.type === "label" && n.props.children[0] === name)[0].props.children[1].props.onChange({ target: { value } });
  const start = (scope, extra) => {
    button("New waiver").onClick();
    change("Team", "alpha"); change("Lane", "desk"); change("Scope", scope);
    change("Reason (required)", "capped");
    for (const [k, v] of Object.entries(extra)) change(k, v);
    button("Review waiver").onClick();
  };
  const base = { team: "alpha", lane: "desk" };
  // 1. duplicate branch waiver
  start("branch", { "Branch name": "feat/x" });
  assert.equal(button("Confirm waiver").disabled, false);
  grants.push({ ...base, scope: "branch", branch: "feat/x", status: "pending" });
  assert.equal(button("Confirm waiver").disabled, true);
  button("Cancel").onClick();
  // 2. open grant, new listed promise waiver
  grants.length = 0;
  grants.push({ ...base, scope: "promise", promiseRef: "proposal:oak" });
  start("promise", { "Promise reference": "proposal:oak", "Only these branches (optional)": "a, b" });
  assert.equal(button("Confirm waiver").disabled, true);
  button("Cancel").onClick();
  // 3. listed grant, new open promise waiver
  grants.length = 0;
  grants.push({ ...base, scope: "promise", promiseRef: "proposal:oak", branches: ["a"], status: "reserved", usesLeft: 0 });
  start("promise", { "Promise reference": "proposal:oak" });
  assert.equal(button("Confirm waiver").disabled, true);
});

test("listed promises keep their branches and remaining uses with Eastern expiry", () => {
  const grant = { scope: "promise", promiseRef: "proposal:oak", branches: ["a", "b"], usesLeft: 2, maxUses: 3,
    status: "pending", expires: Date.parse("2026-12-25T13:00:00Z") };
  assert.equal(waiverScope(grant), "Promise · proposal:oak · only branches a, b");
  assert.match(grantStatus(grant, grant.expires - 6 * 86400000), /partly used · 2 \/ 3 uses left · Expires .*8:00 AM ET · in 6d/);
  assert.match(grantStatus({ ...grant, usesLeft: 3 }), /^unused/);
});

for (const phone of [false, true]) {
  test(`${phone ? "Phone" : "Desktop"} Decide opens active waivers, shows earliest expiry and confirms revoke`, async t => {
    hs.slots = [];
    t.after(() => { hs.slots = []; });
    const views = [{ team: { id: "alpha", name: "Alpha Squad", lanes: [{ id: "desk", name: "Desk UI" }] } }];
    const now = Date.now();
    const grants = [
      { team: "alpha", lane: "desk", id: "wide", scope: "lane", expires: now + 6 * 86400000 },
      { team: "alpha", lane: "desk", id: "one", branch: "task", expires: now + 2 * 86400000 },
    ];
    const deleted = [];
    let available;
    const onWaiverAvailability = value => { available = value; };
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (url !== "/__vibesquad/runner/review-waiver") return { ok: true, json: async () => ({ items: [] }) };
      if (options?.method === "DELETE") deleted.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ grants }) };
    });
    const props = phone
      ? walk(PhoneOwnerActions({ views, onWaiverAvailability }), n => n.type === ReviewWaivers)[0].props
      : { views, result: null, onWaiversChanged() {} };
    hs.slots = [];
    const render = () => { hs.i = 0; return ReviewWaivers(props); };
    const find = type => walk(render(), n => n.type === type);
    const button = label => find("button").find(n => n.props.children === label).props;
    assert.equal(find(NewWaiver).length, phone ? 0 : 1);
    if (!phone) assert.equal(find(NewWaiver)[0].props.disabled, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(find("details")[0].props.open, true);
    await new Promise(resolve => setImmediate(resolve)); // settle the phone decision refresh before clicking
    assert.match(find("summary")[0].props.children.join(""), /Standing waivers · 2 active · Next expiry .* ET · in 2d/);
    assert.match(JSON.stringify(find("li")[0]), /LANE.*Alpha Squad.*Desk UI.*writers are all/);
    if (phone) assert.equal(available, true);
    else assert.equal(find(NewWaiver)[0].props.disabled, false);
    button("Revoke").onClick({ currentTarget: {} });
    assert.equal(button("Revoke").hidden, true);
    assert.deepEqual(deleted, []);
    await button("Confirm revoke").onClick();
    assert.deepEqual(deleted, [{ id: "wide" }]);
    assert.equal(find("li").length, 1);
    assert.match(find("summary")[0].props.children.join(""), /1 active/);
  });
}

test("waiver list failure keeps the editor disabled and exposes retry", async t => {
  hs.slots = [];
  t.after(() => { hs.slots = []; });
  t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  const render = () => { hs.i = 0; return ReviewWaivers({ views: [], result: null, hasPending: true }); };
  render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(walk(render(), n => n.type === NewWaiver)[0].props.disabled, true);
  assert.equal(walk(render(), n => n.type === "details")[0].props.open, true);
  assert.match(JSON.stringify(render()), /Could not load review waivers.*Refresh waivers/);
});

test("pending cards take priority until expiry is within an hour, opening and decision refresh reload waivers", async t => {
  hs.slots = [];
  t.after(() => { hs.slots = []; resetDecisionStoreForTest(); });
  let reads = 0;
  const grant = { id: "w", team: "a", lane: "l", branch: "b", expires: Date.now() + 7200000 };
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url === "/__vibesquad/decisions") return { ok: true, json: async () => ({ items: [] }) };
    if (opts?.method === "DELETE") return { ok: false };
    reads++;
    return { ok: true, json: async () => ({ grants: [{ ...grant }] }) };
  });
  const render = () => { hs.i = 0; return ReviewWaivers({ views: [], hasPending: true, result: null }); };
  const details = () => walk(render(), n => n.type === "details")[0].props;
  const settle = async () => { render(); await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  assert.equal(details().open, false);
  assert.match(walk(render(), n => n.type === "summary")[0].props.children.join(""), /1 active · Next expiry/);
  grant.expires = Date.now() + 3600000;
  await refreshDecisions();
  await settle();
  assert.equal(reads, 2);
  assert.equal(details().open, true);
  details().onToggle({ currentTarget: { open: false } });
  assert.equal(details().open, false);
  details().onToggle({ currentTarget: { open: true } });
  await settle();
  assert.equal(reads, 3);
  const button = label => walk(render(), n => n.type === "button" && n.props.children === label)[0].props;
  button("Revoke").onClick({ currentTarget: {} });
  await button("Confirm revoke").onClick();
  assert.match(JSON.stringify(render()), /Could not verify revocation/);
  assert.equal(walk(render(), n => n.type === "li").length, 1);
  assert.equal(button("Revoke").disabled, false);
});

test("a decisions poll reloads waivers without locking Revoke, and a stale list cannot bring a revoked row back (idea-2830)", async t => {
  hs.slots = [];
  resetDecisionStoreForTest();
  t.after(() => { hs.slots = []; resetDecisionStoreForTest(); });
  const grant = { id: "w", team: "a", lane: "l", branch: "b", expires: Date.now() + 7200000 };
  const reads = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url === "/__vibesquad/decisions") return { ok: true, json: async () => ({ items: [] }) };
    if (opts?.method === "DELETE") return { ok: true };
    return new Promise(resolve => reads.push(() => resolve({ ok: true, json: async () => ({ grants: [grant] }) })));
  });
  const availability = [];
  const render = () => {
    hs.i = 0;
    return ReviewWaivers({ views: [], hasPending: false, revokeOnly: true, result: null, onWaiversChanged() {}, onAvailability: value => availability.push(value) });
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const button = label => walk(render(), n => n.type === "button" && n.props.children === label)[0]?.props;
  render();
  reads.shift()();
  await settle();
  assert.equal(button("Revoke").disabled, false);

  await refreshDecisions();
  render();
  assert.equal(reads.length, 1, "the poll reloads the list");
  assert.equal(button("Revoke").disabled, false);
  assert.doesNotMatch(JSON.stringify(render()), /Loading review waivers/);
  button("Revoke").onClick({ currentTarget: {} });
  assert.equal(button("Confirm revoke").disabled, false);
  await button("Confirm revoke").onClick();
  reads.shift()(); // read before the revoke, answered after it
  await settle();
  assert.equal(walk(render(), n => n.type === "li").length, 0);
  assert.match(JSON.stringify(render()), /Waiver revoked\./, "the last revoke stays confirmed on the phone");
  assert.equal(walk(render(), n => n.type === "details")[0].props.open, true);
  assert.equal(availability.at(-1), true, "the phone keeps its Decide tab while the receipt shows");
  button("Close").onClick();
  assert.equal(render(), null);
  assert.equal(availability.at(-1), false);
});

// idea-3424 R8: one rule for "All clear" (decisionEmptyState); every surface reads it.
const base = { loaded: true, error: false, visible: 0, hidden: 0, lastKnown: null };
const table = [
  ["no load yet, no error", { loaded: false }, { kind: "checking" }],
  ["no load yet, hidden count is not trusted", { loaded: false, hidden: 3 }, { kind: "checking" }],
  ["error before any load", { loaded: true, error: true }, { kind: "unknown", lastKnown: null }],
  ["error with an unfinished load", { loaded: false, error: true }, { kind: "unknown", lastKnown: null }],
  ["error after a good load keeps last known", { error: true, lastKnown: 2 }, { kind: "unknown", lastKnown: 2 }],
  ["unknown beats hidden", { error: true, hidden: 2, lastKnown: 2 }, { kind: "unknown", lastKnown: 2 }],
  ["unknown beats items", { error: true, visible: 1, lastKnown: 1 }, { kind: "unknown", lastKnown: 1 }],
  ["hidden by the filter", { hidden: 2 }, { kind: "hidden", hidden: 2 }],
  ["items beat hidden", { visible: 1, hidden: 2 }, { kind: "items" }],
  ["items", { visible: 3 }, { kind: "items" }],
  ["loaded, nothing visible, nothing hidden", {}, { kind: "clear" }],
];
for (const [name, input, want] of table) test(`decisionEmptyState: ${name}`, () => assert.deepEqual(f({ ...base, ...input }), want));

test("only clear can be all clear; copy has one unknown wording", () => {
  const states = table.map(([, input]) => f({ ...base, ...input }).kind);
  assert.deepEqual([...new Set(states)].sort(), ["checking", "clear", "hidden", "items", "unknown"]);
  assert.equal(unknownCopy(null), "Status unknown. Can't reach decisions.");
  assert.equal(unknownCopy(2), "Status unknown. Can't reach decisions (last known: 2).");
  assert.equal(hiddenCopy(2), "2 hidden by the filter");
});

test("R9 item 4: a stalled body times out to unknown, and Retry runs a fresh request", async (t) => {
  resetDecisionStoreForTest();
  t.after(() => resetDecisionStoreForTest());
  setDecisionsTimeoutForTest(50);
  let calls = 0;
  let aborted = false;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls++;
    if (calls === 1) {
      init?.signal?.addEventListener("abort", () => { aborted = true; });
      return { ok: true, status: 200, json: () => new Promise(() => {}) }; // headers arrive, the body never does
    }
    return { ok: true, status: 200, json: async () => ({ items: [{ id: "ny-1", squad: "vs", lane: "hub", ask: "Ship?", ts: 1 }] }) };
  });
  await refreshDecisions();
  assert.equal(useDecisionLoaded(), true);
  assert.equal(useDecisionRefreshError(), true, "stalled body reads as unknown");
  assert.equal(aborted, true, "the stalled request is aborted");
  await refreshDecisions(); // Retry
  assert.equal(calls, 2, "Retry starts a new request, not the stuck one");
  assert.equal(useDecisionRefreshError(), false);
  assert.deepEqual(useOpenDecisions().map((i) => i.id), ["ny-1"]);
});

test("R9 item 5: a 200 without an items array reads as unknown, not empty", async (t) => {
  resetDecisionStoreForTest();
  t.after(() => resetDecisionStoreForTest());
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
  await refreshDecisions();
  assert.equal(useDecisionRefreshError(), true);
});

test("R9 item 1: shared drafts: a locked ask can't be claimed twice or edited; a failed send keeps the draft; a closed ask drops it", async (t) => {
  resetDecisionStoreForTest();
  t.after(() => resetDecisionStoreForTest());
  updateDecisionDrafts((cur) => ({ ...cur, a: { choice: "reply", text: "typed" } }));
  assert.equal(lockDecisionAsks(["a"]), true);
  assert.equal(lockDecisionAsks(["a"]), false, "a second surface can't send the same ask");
  updateDecisionDrafts((cur) => { const c = { ...cur }; delete c.a; return c; });
  assert.deepEqual(getDecisionDrafts().drafts.a, { choice: "reply", text: "typed" }, "drafts in a send are frozen");
  unlockDecisionAsks(["a"]);
  t.mock.method(globalThis, "fetch", async () => ({ ok: false, status: 500, json: async () => ({ error: "boom" }) }));
  await dispatchAnswerBatch([{ id: "a", choice: "reply", text: "typed" }]);
  assert.deepEqual(getDecisionDrafts().drafts.a, { choice: "reply", text: "typed" }, "failed send keeps the draft");
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, status: 200, json: async () => ({ ok: true, results: [{ id: "a", choice: "reply", status: "rejected", already: true, error: "already answered" }] }) }));
  await dispatchAnswerBatch([{ id: "a", choice: "reply", text: "typed" }]);
  assert.equal(getDecisionDrafts().drafts.a, undefined, "a closed ask takes its draft with it");
  assert.equal(notSentText("Ship?", "typed", "already answered"), "Not sent, already answered: Ship? · typed");
});

// R9 item 4: Send started, then its surface unmounts inside the undo window. The answer must go out exactly once
// (the owner pressed Send and the Undo bar is gone), not be dropped; a delivered row gets no error.
for (const outcome of ["delivered", "already", "failed"]) {
  test(`R9 item 4: a surface that unmounts in its undo window sends once (${outcome})`, async (t) => {
    const now = Date.now();
    const item = { id: "q-unmount", kind: "answer", ask: "Name the tab?", squad: "alpha", lane: "desk", ts: now };
    const posts = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (url === "/__vibesquad/decisions") return { ok: true, json: async () => ({ items: posts.length && outcome !== "failed" ? [] : [item] }) };
      if (url === "/__vibesquad/decisions/answer") {
        posts.push(JSON.parse(options.body));
        const r = outcome === "delivered" ? { id: item.id, choice: "reply", status: "delivered" }
          : outcome === "already" ? { id: item.id, choice: "reply", status: "rejected", already: true, error: "already answered" }
          : { id: item.id, choice: "reply", status: "failed", error: "lane closed" };
        return { ok: true, json: async () => ({ ok: outcome !== "failed", results: [r] }) };
      }
      return { ok: true, json: async () => [] };
    });
    t.after(() => { unmountDesk(); resetDecisionStoreForTest(); });
    resetDecisionStoreForTest();
    hs.i = 0;
    hs.slots = [];
    const views = [squad("alpha", "Alpha")];
    await refreshDecisions();
    updateDecisionDrafts((cur) => ({ ...cur, [item.id]: { choice: "reply", text: "Overview" } }));
    const render = () => { hs.i = 0; return BoringDecisionDesk({ views, now, scope: useDecisionScope(views, [], null) }); };
    byId(render(), "boring-decision-send-btn").props.onClick();
    assert.ok(getDecisionDrafts().locked.has(item.id), "the undo window holds the ask");
    assert.equal(posts.length, 0, "nothing goes out inside the undo window");
    unmountDesk();
    for (let i = 0; i < 20 && getDecisionDrafts().locked.has(item.id); i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(posts.length, 1, "sent exactly once after the unmount");
    assert.equal(getDecisionDrafts().locked.has(item.id), false, "the lock ends with the send");
    const notices = getAnswerNotices();
    if (outcome === "delivered") {
      assert.equal(getDecisionDrafts().drafts[item.id], undefined);
      // UX M3: the bar that would say "Sent" is gone, so the shared notices confirm it (only after the server did).
      assert.deepEqual(notices.map((n) => [n.tone, n.text]), [["ok", 'Sent 1 answer: Name the tab? · reply "Overview"']]);
    } else if (outcome === "already") {
      assert.equal(getDecisionDrafts().drafts[item.id], undefined, "the ask closed");
      assert.match(notices[0]?.text ?? "", /^Not sent, already answered: Name the tab\? · reply "Overview"/);
    } else {
      assert.deepEqual(getDecisionDrafts().drafts[item.id], { choice: "reply", text: "Overview" }, "a failed send stays a draft");
      assert.match(notices[0]?.text ?? "", /Not sent \(lane closed\), kept as a draft: Name the tab\?/);
    }
  });
}

test("R9: a delivered answer gets no row error next to a not-sent one (else-binding regression)", async (t) => {
  const now = Date.now();
  const a = { id: "q-a", kind: "answer", ask: "A?", squad: "alpha", lane: "desk", ts: now };
  const b = { id: "q-b", kind: "answer", ask: "B?", squad: "alpha", lane: "desk", ts: now + 1 };
  let open = [a, b];
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "/__vibesquad/decisions") return { ok: true, json: async () => ({ items: open }) };
    if (url === "/__vibesquad/decisions/answer") {
      open = [];
      return { ok: true, json: async () => ({ ok: true, results: [{ id: a.id, choice: "reply", status: "delivered" }, { id: b.id, choice: "reply", status: "rejected", already: true }] }) };
    }
    return { ok: true, json: async () => [] };
  });
  t.after(() => { unmountDesk(); resetDecisionStoreForTest(); });
  resetDecisionStoreForTest();
  hs.i = 0;
  hs.slots = [];
  const views = [squad("alpha", "Alpha")];
  await refreshDecisions();
  updateDecisionDrafts((cur) => ({ ...cur, [a.id]: { choice: "reply", text: "one" }, [b.id]: { choice: "reply", text: "two" } }));
  const render = () => { hs.i = 0; return BoringDecisionDesk({ views, now, scope: useDecisionScope(views, [], null) }); };
  byId(render(), "boring-decision-send-btn").props.onClick();
  const pending = byId(render(), "boring-decision-send-now-btn");
  pending.props.onClick();
  for (let i = 0; i < 20 && getDecisionDrafts().locked.size; i++) await new Promise((r) => setTimeout(r, 5));
  const bannerNode = byId(render(), "boring-decision-banner");
  const banner = JSON.stringify(bannerNode);
  // Minor 1: one line per message, each with its tone (the glyph comes from the line's class).
  const lines = walk(bannerNode, (n) => /boring-decision-banner-line /.test(n.props?.className ?? "")).map((n) => [n.props.className.split(" ")[1], n.props.children]);
  assert.deepEqual(lines, [["is-ok", "Sent 1 answer."], ["is-err", 'Not sent, already answered: B? · reply "two"']]);
  assert.doesNotMatch(banner, /failed/);
});


// ---- desk169 (idea-3424 part 1): H1 drafts outlive the feed, send safety, focus, notices ---------------------------
const M = await import(pathToFileURL(join(dir, "BoringDecisionDesk.mjs")).href);

/** A desk instance with its own hook slots (so two surfaces can be mounted at once under the stub hooks). */
function mount(props) {
  const own = { slots: [], i: 0 };
  const render = (extra = {}) => {
    const saved = globalThis.__hs;
    globalThis.__hs = own;
    own.i = 0;
    try { return M.BoringDecisionDesk({ ...props, ...extra }); } finally { globalThis.__hs = saved; }
  };
  const unmount = () => { for (const s of own.slots) if (s && typeof s.cleanup === "function") s.cleanup(); own.slots = []; };
  return { render, unmount };
}
const settle = async (until, n = 40) => { for (let i = 0; i < n && !until(); i++) await new Promise((r) => setTimeout(r, 5)); };

/** Feed + answer stubs; never touches a live server. */
function stubFeed(t, state) {
  state.posts = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/__vibesquad/decisions") return { ok: true, status: 200, json: async () => ({ items: state.open }) };
    if (url === "/__vibesquad/decisions/answer") {
      const body = JSON.parse(options.body);
      state.posts.push(body);
      if (state.hold) await state.hold;
      if (state.fail) return { ok: false, status: 500, json: async () => ({ error: "Answer service unavailable (500)" }) };
      if (state.reply) return { ok: true, status: 200, json: async () => state.reply(body) };
      const results = body.answers.map((a) => state.already?.has(a.id)
        ? { id: a.id, choice: a.choice, status: "rejected", already: true, error: "already answered" }
        : { id: a.id, choice: a.choice, status: "delivered" });
      state.open = state.open.filter((i) => !results.some((r) => r.id === i.id));
      return { ok: true, status: 200, json: async () => ({ ok: true, results }) };
    }
    return { ok: true, json: async () => [] };
  });
}
const ask = (id, text, extra = {}) => ({ id, kind: "answer", ask: text, squad: "alpha", lane: "desk", ts: Date.now(), ...extra });
const goneNotices = () => M.getAnswerNotices().filter((n) => n.id.startsWith("gone:"));

test("H1: a typed draft whose ask leaves the feed is kept and shown in a notice that never says already answered", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("h1", "Name the tab?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, h1: { choice: "reply", text: "Overview" } }));
  st.open = [];
  await M.refreshDecisions();
  assert.deepEqual(M.getDecisionDrafts().drafts.h1, { choice: "reply", text: "Overview" }, "typed text is not dropped");
  assert.deepEqual(goneNotices().map((n) => n.text), ['No longer open, your draft is saved and comes back if the ask reopens: Name the tab? · reply "Overview"']);
  assert.doesNotMatch(goneNotices()[0].text, /already answered/, "the feed only says the ask is gone, not answered");
  await M.refreshDecisions();
  assert.equal(goneNotices().length, 1, "the next poll does not stack a second notice");
  M.dismissAnswerNotice(goneNotices()[0].key);
  await M.refreshDecisions();
  assert.equal(goneNotices().length, 0, "closed stays closed");
});

test("H1: the ask comes back: its draft is still there and the gone notice goes away", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const item = ask("h1b", "Ship it?");
  const st = { open: [item] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, h1b: { choice: "reply", text: "Tonight" } }));
  st.open = [];
  await M.refreshDecisions();
  assert.equal(goneNotices().length, 1);
  st.open = [item];
  await M.refreshDecisions();
  assert.deepEqual(M.getDecisionDrafts().drafts.h1b, { choice: "reply", text: "Tonight" });
  assert.equal(goneNotices().length, 0);
});

test("H1: a pick with no text is dropped, and a notice says so; an untouched auto lean drops quietly", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("p1", "Pick one?", { alts: ["Red", "Blue"] }), ask("p2", "Lean?", { kind: "yesno", lean: "Go" })] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, p1: { choice: "alt:1" } }));
  M.updateDecisionDrafts((cur) => ({ ...cur, p2: { choice: "lean" } }), { auto: true });
  assert.equal(M.isAutoDraft("p2"), true);
  st.open = [];
  await M.refreshDecisions();
  assert.equal(M.getDecisionDrafts().drafts.p1, undefined);
  assert.equal(M.getDecisionDrafts().drafts.p2, undefined);
  assert.deepEqual(goneNotices().map((n) => n.text), ['No longer open, your pick was dropped: Pick one? · "Blue"']);
});

test("H1: answered elsewhere says already answered (send result), and the owner's own delivered answer raises no notice", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("own", "Mine?"), ask("else", "Theirs?")], already: new Set(["else"]) };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, own: { choice: "reply", text: "yes" }, else: { choice: "reply", text: "no" } }));
  const d = mount({ views: [squad("alpha", "Alpha")], now: Date.now(), scope: M.useDecisionScope([squad("alpha", "Alpha")], [], null), undoMs: 10_000 });
  t.after(() => d.unmount());
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  byId(d.render(), "boring-decision-send-now-btn").props.onClick();
  await settle(() => M.getDecisionDrafts().locked.size === 0 && st.posts.length > 0);
  await M.refreshDecisions(); // the feed no longer lists either ask
  assert.equal(st.posts.length, 1);
  assert.equal(goneNotices().length, 0, "no 'no longer open' notice for the owner's own send");
  assert.match(JSON.stringify(byId(d.render(), "boring-decision-banner")), /Not sent, already answered: Theirs\? · reply \\"no\\"/);
});

test("whole-request failure keeps the draft and says so on the mounted bar (m3)", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("w1", "Ship?")], fail: true };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, w1: { choice: "reply", text: "now" } }));
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  t.after(() => d.unmount());
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  byId(d.render(), "boring-decision-send-now-btn").props.onClick();
  await settle(() => M.getDecisionDrafts().locked.size === 0 && st.posts.length > 0);
  assert.equal(st.posts.length, 1);
  assert.deepEqual(M.getDecisionDrafts().drafts.w1, { choice: "reply", text: "now" }, "the draft survives a 500");
  const tree = d.render();
  assert.match(JSON.stringify(byId(tree, "boring-decision-banner")), /Not sent \(Answer service unavailable \(500\)\), kept as a draft: Ship\? · reply \\"now\\"/);
  assert.equal(byId(tree, "boring-decision-send-btn").props.disabled, false, "it can be sent again");
  // m2: the bar message has a Close.
  byId(tree, "boring-decision-banner-close").props.onClick({ currentTarget: {} });
  assert.equal(byId(d.render(), "boring-decision-banner"), null);
});

test("M3: close during the undo window with a whole-request failure: not-sent notice, draft kept", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("c1", "Close me?")], fail: true };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, c1: { choice: "reply", text: "kept" } }));
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  d.unmount();
  await settle(() => M.getDecisionDrafts().locked.size === 0 && st.posts.length > 0);
  assert.equal(st.posts.length, 1);
  assert.deepEqual(M.getDecisionDrafts().drafts.c1, { choice: "reply", text: "kept" });
  assert.deepEqual(M.getAnswerNotices().map((n) => [n.tone, n.text]), [["warn", 'Not sent (Answer service unavailable (500)), kept as a draft: Close me? · reply "kept"']]);
});

test("owning surface changes mid-send: exactly one POST; the other surface's row reads Sending (m1)", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("o1", "Who owns?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, o1: { choice: "reply", text: "column" } }));
  const views = [squad("alpha", "Alpha")];
  const scope = M.useDecisionScope(views, [], null);
  const queue = mount({ views, now: Date.now(), scope, undoMs: 30 });
  t.after(() => queue.unmount());
  byId(queue.render(), "boring-decision-send-btn").props.onClick();
  // The column (rank 0) mounts during the undo window and now owns the ask.
  const column = mount({ views, now: Date.now(), scope, undoMs: 30, cardsOnly: true });
  t.after(() => column.unmount());
  column.render(); // registers; the next render sees the column as owner
  const colTree = column.render();
  assert.equal(M.getAnswerOwners().get("o1")?.kind, "column");
  assert.ok(byId(colTree, "boring-decision-card-o1") || walk(colTree, (n) => n.props?.["data-testid"]?.endsWith?.("-o1")).length, "the column shows the ask");
  assert.equal(byId(colTree, "boring-decision-send-btn"), null, "the column offers no Send while its only ask is locked by the queue");
  assert.equal(byId(colTree, "boring-decision-send-now-btn"), null, "the column offers no Send now for the queue's undo window");
  assert.equal(byId(colTree, "boring-decision-input-o1")?.props.disabled, true, "the column disables the locked ask's input");
  assert.equal(M.lockDecisionAsks(["o1"]), false, "a second surface cannot claim a lock on the ask");
  const qTree = queue.render();
  const jump = walk(qTree, (n) => n.type?.name === "AnswerJumpRow" && n.props.item.id === "o1")[0];
  assert.ok(jump, "the queue shows a jump row to the column's card");
  assert.match(JSON.stringify(byId(jump.type(jump.props), "boring-decision-compact-staged-o1")), /Sending · Undo is in the bar/);
  await settle(() => st.posts.length > 0 && M.getDecisionDrafts().locked.size === 0);
  await new Promise((r) => setTimeout(r, 60));
  column.render(); queue.render();
  assert.equal(st.posts.length, 1, "one POST for one answer");
});

test("review item 7: a second surface with a live Send button cannot send an ask locked by the queue", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("lk1", "Locked ask?"), ask("lk2", "Free ask?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, lk1: { choice: "reply", text: "from queue" } }));
  const views = [squad("alpha", "Alpha")];
  const scope = M.useDecisionScope(views, [], null);
  const queue = mount({ views, now: Date.now(), scope, undoMs: 10_000 });
  t.after(() => queue.unmount());
  const qSend = byId(queue.render(), "boring-decision-send-btn");
  assert.ok(qSend, "queue Send button exists");
  qSend.props.onClick();
  assert.equal(M.getDecisionDrafts().locked.has("lk1"), true);

  // Now stage a second unlocked ask and mount the column (rank 0) so its Send button is live and clickable.
  M.updateDecisionDrafts((cur) => ({ ...cur, lk2: { choice: "reply", text: "from column" } }));
  const column = mount({ views, now: Date.now(), scope, undoMs: 10_000, cardsOnly: true });
  t.after(() => column.unmount());
  column.render();
  const colTree = column.render();
  assert.equal(M.getAnswerOwners().get("lk1")?.kind, "column");
  const colSend = byId(colTree, "boring-decision-send-btn");
  assert.ok(colSend, "column Send button must actually render");
  assert.equal(colSend.props.children, "Send 1 answer", "column Send only counts the unlocked ask");
  colSend.props.onClick();
  const colSendNow = byId(column.render(), "boring-decision-send-now-btn");
  assert.ok(colSendNow, "column Send now button must actually render");
  colSendNow.props.onClick();
  await settle(() => st.posts.length >= 1, 20);
  // Queue's send goes out too.
  byId(queue.render(), "boring-decision-send-now-btn").props.onClick();
  await settle(() => st.posts.length >= 2 && M.getDecisionDrafts().locked.size === 0, 40);
  const sentForLk1 = st.posts.flatMap((p) => p.answers).filter((a) => a.id === "lk1");
  const sentForLk2 = st.posts.flatMap((p) => p.answers).filter((a) => a.id === "lk2");
  assert.equal(sentForLk1.length, 1, "locked ask lk1 must be sent exactly once");
  assert.equal(sentForLk1[0].text, "from queue");
  assert.equal(sentForLk2.length, 1, "free ask lk2 sent by column");
  assert.equal(sentForLk2[0].text, "from column");
});

test("Undo then Send again: exactly one POST", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("u1", "Again?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, u1: { choice: "reply", text: "once" } }));
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 20 });
  t.after(() => d.unmount());
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  byId(d.render(), "boring-decision-undo-btn").props.onClick();
  assert.equal(M.getDecisionDrafts().locked.size, 0, "Undo frees the ask");
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  await settle(() => st.posts.length > 0 && M.getDecisionDrafts().locked.size === 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(st.posts.length, 1);
  assert.equal(byId(d.render(), "boring-decision-send-btn")?.props.children, "Send", "m4: no 'Send 0 answers'");
});

test("review item 1: stale poll started before dispatchAnswerBatch cannot put an answered ask back; fresh read follows (and failure reads unknown)", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const a1 = ask("sp1", "Answered ask?");
  const a2 = ask("sp2", "Still open ask?");
  let getCount = 0;
  let releaseStale;
  const staleGate = new Promise((r) => { releaseStale = r; });
  let freshFail = false;
  let serverItems = [a1, a2];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/__vibesquad/decisions") {
      getCount++;
      const n = getCount;
      if (n === 2) {
        // Stale poll: ignores abort signal and resolves late with the old snapshot.
        await staleGate;
        return { ok: true, status: 200, json: async () => ({ items: [a1, a2] }) };
      }
      if (freshFail) return { ok: false, status: 500, json: async () => ({ error: "Feed down" }) };
      return { ok: true, status: 200, json: async () => ({ items: serverItems }) };
    }
    if (url === "/__vibesquad/decisions/answer") {
      const body = JSON.parse(options.body);
      const ids = new Set(body.answers.map((a) => a.id));
      serverItems = serverItems.filter((i) => !ids.has(i.id));
      return { ok: true, status: 200, json: async () => ({ ok: true, results: body.answers.map((a) => ({ id: a.id, choice: a.choice, status: "delivered" })) }) };
    }
    return { ok: true, json: async () => [] };
  });
  await M.refreshDecisions(); // GET #1: loads [a1, a2]
  assert.deepEqual(M.useOpenDecisions().map((i) => i.id), ["sp1", "sp2"]);

  const stalePoll = M.refreshDecisions(); // GET #2: hangs in flight
  await settle(() => getCount === 2, 10);
  // Any caller of dispatchAnswerBatch sends a1.
  await M.dispatchAnswerBatch([{ id: "sp1", choice: "reply", text: "done" }]);
  assert.deepEqual(M.useOpenDecisions().map((i) => i.id), ["sp2"], "sp1 removed immediately on send");
  // Wait for the fresh read that must follow the send.
  await settle(() => getCount >= 3, 20);
  assert.ok(getCount >= 3, `expected a fresh GET after dispatchAnswerBatch, got ${getCount}`);
  // Now the stale poll resolves late with [a1, a2].
  releaseStale();
  await stalePoll;
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(M.useOpenDecisions().map((i) => i.id), ["sp2"], "stale poll must not put sp1 back, and sp2 stays open");
  assert.equal(M.useDecisionRefreshError(), false);

  // If the fresh read after a send fails, existing "unknown" behaviour stays.
  freshFail = true;
  await M.dispatchAnswerBatch([{ id: "sp2", choice: "reply", text: "done2" }]);
  await settle(() => M.useDecisionRefreshError() === true, 20);
  assert.equal(M.useDecisionRefreshError(), true, "failed fresh read after send leaves status unknown");
});

test("review item 2: rejected 'unknown or closed decision id' gone from refreshed list raises one readable notice right away, keeps draft, never says kept open below", async (t) => {
  for (const unmountMidSend of [false, true]) {
    M.resetDecisionStoreForTest();
    const item = ask("cl1", "Pick a color?", { kind: "yesno", alts: ["Red", "Blue"] });
    const st = { open: [item], lockedDuringPost: false, doubleLockRefused: false };
    const release = holdPost(st);
    st.reply = (body) => {
      st.lockedDuringPost = M.getDecisionDrafts().locked.has("cl1");
      st.doubleLockRefused = !M.lockDecisionAsks(["cl1"]);
      st.open = []; // closed elsewhere
      return { ok: false, results: body.answers.map((a) => ({ id: a.id, choice: a.choice, status: "rejected", error: "unknown or closed decision id" })) };
    };
    stubFeed(t, st);
    await M.refreshDecisions();
    M.updateDecisionDrafts((cur) => ({ ...cur, cl1: { choice: "alt:1" } }));
    const views = [squad("alpha", "Alpha")];
    const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: unmountMidSend ? 10_000 : 10_000 });
    t.after(() => d.unmount());
    byId(d.render(), "boring-decision-send-btn").props.onClick();
    if (unmountMidSend) d.unmount();
    else byId(d.render(), "boring-decision-send-now-btn").props.onClick();
    await settle(() => st.posts.length > 0, 20);
    assert.equal(M.getDecisionDrafts().locked.has("cl1"), true, "ask stays locked during POST");
    assert.equal(M.lockDecisionAsks(["cl1"]), false, "cannot claim lock twice during POST");
    release();
    await settle(() => M.getDecisionDrafts().locked.size === 0, 40);
    assert.equal(st.lockedDuringPost, true, "lock held until POST finished");
    assert.equal(st.doubleLockRefused, true, "nobody else can lock during POST");
    // Straight away (before any subsequent poll):
    const notices = M.getAnswerNotices();
    assert.equal(notices.length, 1, `expected exactly one notice (unmount=${unmountMidSend}), got ${JSON.stringify(notices)}`);
    assert.equal(notices[0].id, "gone:cl1");
    assert.match(notices[0].text, /No longer open, your draft is saved/);
    assert.match(notices[0].text, /Pick a color\?/);
    assert.match(notices[0].text, /· "Blue"$/);
    assert.doesNotMatch(notices[0].text, /option 2/);
    assert.doesNotMatch(notices[0].text, /\balt:1\b/);
    assert.doesNotMatch(notices[0].text, /\bcl1\b/);
    assert.deepEqual(M.getDecisionDrafts().drafts.cl1, { choice: "alt:1" }, "draft is kept");
    if (!unmountMidSend) {
      const bannerJson = JSON.stringify(byId(d.render(), "boring-decision-banner"));
      assert.doesNotMatch(bannerJson, /kept open below/i, "banner must not say kept open below for a gone card");
      assert.match(bannerJson, /no longer open/i);
    }
    // Subsequent poll must not replace it with a raw-id / raw-choice notice or add a second one.
    await M.refreshDecisions();
    assert.equal(M.getAnswerNotices().length, 1);
    assert.equal(M.getAnswerNotices()[0].text, notices[0].text);
    d.unmount();
  }
  M.resetDecisionStoreForTest();
});

test("review item 3: delivering or dismissing an ask clears its Not sent / not confirmed warning, keeping other asks and multi-ask Send stopped notices", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("wA", "A?"), ask("wB", "B?"), ask("wC", "C?"), ask("wD", "D?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  // Seed warnings directly (and via a real stopped batch for ["wA", "wD"] by mocking setBanner throw on unmount).
  M.pushAnswerNotice("wA", 'Not sent (500), kept as a draft: A? · reply "a"');
  M.pushAnswerNotice("wB", 'Not confirmed (no reply from the server, it may have gone out), kept as a draft: B? · reply "b"');
  M.pushAnswerNotice("wC", 'Not sent (500), kept as a draft: C? · reply "c"');
  M.pushAnswerNotice("sent:prev", 'Sent 1 answer: Prev? · reply "ok"', "ok");
  M.pushAnswerNotice("stopped:wA", "Send stopped (boom). Answers not confirmed are kept as drafts.", "warn", ["wA", "wD"]);

  // An `already` result must not clear a warning.
  st.reply = () => ({ ok: true, results: [{ id: "wA", choice: "reply", status: "rejected", already: true, error: "already answered" }] });
  await M.dispatchAnswerBatch([{ id: "wA", choice: "reply", text: "a" }]);
  assert.ok(M.getAnswerNotices().some((n) => n.id === "wA"), "already does not clear a Not sent warning");

  // Delivering wA clears wA's own warning, keeps wB, wC, ok notice, and the Send stopped notice (wD still unresolved).
  st.reply = () => ({ ok: true, results: [{ id: "wA", choice: "reply", status: "delivered" }] });
  await M.dispatchAnswerBatch([{ id: "wA", choice: "reply", text: "a" }]);
  assert.deepEqual(
    M.getAnswerNotices().map((n) => n.id).sort(),
    ["sent:prev", "stopped:wA", "wB", "wC"],
  );

  // Dismissing wB clears wB's not confirmed warning.
  st.reply = () => ({ ok: true, results: [{ id: "wB", choice: "dismiss", status: "dismissed" }] });
  await M.dispatchAnswerBatch([{ id: "wB", choice: "dismiss" }]);
  assert.deepEqual(
    M.getAnswerNotices().map((n) => n.id).sort(),
    ["sent:prev", "stopped:wA", "wC"],
  );

  // Delivering wD finishes the stopped:wA notice's asks, so it clears too; wC and ok notice stay.
  st.reply = () => ({ ok: true, results: [{ id: "wD", choice: "reply", status: "delivered" }] });
  await M.dispatchAnswerBatch([{ id: "wD", choice: "reply", text: "d" }]);
  assert.deepEqual(
    M.getAnswerNotices().map((n) => n.id).sort(),
    ["sent:prev", "wC"],
  );
});

test("review item 4: Note to all persists in memory across Decide unmount/remount, kept on undo/failure, cleared on delivery (without clobbering a newer note)", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("nt1", "Note ask?")], fail: false };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, nt1: { choice: "reply", text: "yes" } }));
  const views = [squad("alpha", "Alpha")];
  const scope = M.useDecisionScope(views, [], null);

  // Leave Decide and come back without sending.
  const d1 = mount({ views, now: Date.now(), scope, undoMs: 10_000 });
  byId(d1.render(), "boring-decision-note-input").props.onChange({ target: { value: "keep me" } });
  d1.unmount();
  const d2 = mount({ views, now: Date.now(), scope, undoMs: 10_000 });
  t.after(() => d2.unmount());
  assert.equal(byId(d2.render(), "boring-decision-note-input").props.value, "keep me", "note survives leave/return");

  // Undo keeps the note.
  byId(d2.render(), "boring-decision-send-btn").props.onClick();
  byId(d2.render(), "boring-decision-undo-btn").props.onClick();
  assert.equal(byId(d2.render(), "boring-decision-note-input").props.value, "keep me", "undo keeps note");

  // Failed send keeps the note.
  st.fail = true;
  byId(d2.render(), "boring-decision-send-btn").props.onClick();
  byId(d2.render(), "boring-decision-send-now-btn").props.onClick();
  await settle(() => M.getDecisionDrafts().locked.size === 0 && st.posts.length === 1);
  assert.equal(byId(d2.render(), "boring-decision-note-input").props.value, "keep me", "failed send keeps note");

  // Delivered send clears the note (even when unmounted during undo window).
  st.fail = false;
  byId(d2.render(), "boring-decision-send-btn").props.onClick();
  d2.unmount();
  await settle(() => M.getDecisionDrafts().locked.size === 0 && st.posts.length === 2);
  assert.equal(st.posts[1].note, "keep me");
  const d3 = mount({ views, now: Date.now(), scope, undoMs: 10_000 });
  t.after(() => d3.unmount());
  assert.equal(byId(d3.render(), "boring-decision-note-input")?.props.value ?? "", "", "delivered send clears note");
  assert.equal(M.getDecisionNote(), "");

  // Typing a newer note while a send is in flight must not be wiped when the older send delivers.
  st.open = [ask("nt2", "Second note ask?")];
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, nt2: { choice: "reply", text: "ok" } }));
  const d4 = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  t.after(() => d4.unmount());
  byId(d4.render(), "boring-decision-note-input").props.onChange({ target: { value: "first" } });
  const release = holdPost(st);
  byId(d4.render(), "boring-decision-send-btn").props.onClick();
  byId(d4.render(), "boring-decision-send-now-btn").props.onClick();
  await settle(() => st.posts.length === 3, 10);
  M.setDecisionNote("second");
  release();
  await settle(() => M.getDecisionDrafts().locked.size === 0);
  assert.equal(M.getDecisionNote(), "second", "older delivered send must not wipe a newer note");
});

test("review item 6: closing a gone notice drops its draft only if the ask is still gone", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const item1 = ask("gd1", "Gone forever?");
  const item2 = ask("gd2", "Comes back?");
  const st = { open: [item1, item2] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({
    ...cur,
    gd1: { choice: "reply", text: "drop me on close" },
    gd2: { choice: "reply", text: "keep me if reopened" },
  }));
  st.open = [];
  await M.refreshDecisions();
  const n1 = M.getAnswerNotices().find((n) => n.id === "gone:gd1");
  const n2 = M.getAnswerNotices().find((n) => n.id === "gone:gd2");
  assert.ok(n1 && n2);
  assert.deepEqual(M.getDecisionDrafts().drafts.gd1, { choice: "reply", text: "drop me on close" });

  // Closing gd1's gone notice while gd1 is still gone drops the draft.
  M.dismissAnswerNotice(n1.key);
  assert.equal(M.getDecisionDrafts().drafts.gd1, undefined, "closing gone notice drops draft when ask is still gone");

  // If gd2 comes back, closing (or stale close of) its gone notice must keep the draft.
  st.open = [item2];
  await M.refreshDecisions();
  M.dismissAnswerNotice(n2.key);
  assert.deepEqual(M.getDecisionDrafts().drafts.gd2, { choice: "reply", text: "keep me if reopened" }, "reopened ask keeps its draft");

  // Closing a gone notice created by markDraftGone (rejected unknown/closed) also drops its draft while still gone.
  M.updateDecisionDrafts((cur) => ({ ...cur, gd3: { choice: "alt:1" } }));
  M.markDraftGone("gd3", "Closed elsewhere?", 'option 2 "Blue"');
  const n3 = M.getAnswerNotices().find((n) => n.id === "gone:gd3");
  assert.ok(n3);
  M.dismissAnswerNotice(n3.key);
  assert.equal(M.getDecisionDrafts().drafts.gd3, undefined, "closing markDraftGone notice drops draft when still gone");
});

test("L1: a throw after the locks are claimed still releases them and ends sending", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("l1", "Throw?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, l1: { choice: "reply", text: "x" } }));
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  t.after(() => d.unmount());
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  const RealMap = globalThis.Map;
  globalThis.Map = class extends RealMap { constructor(x) { if (globalThis.__throwMap) { globalThis.__throwMap = false; throw new Error("boom"); } super(x); } };
  const sendNow = byId(d.render(), "boring-decision-send-now-btn").props.onClick;
  globalThis.__throwMap = true;
  let rejected = null;
  try {
    const p = sendNow();
    await Promise.resolve(p).catch((e) => { rejected = e; });
  } finally { globalThis.Map = RealMap; globalThis.__throwMap = false; }
  await settle(() => M.getDecisionDrafts().locked.size === 0);
  assert.equal(rejected, null, "the send does not reject unhandled");
  assert.equal(M.getDecisionDrafts().locked.size, 0, "locks released");
  assert.equal(st.posts.length, 0);
  assert.deepEqual(M.getDecisionDrafts().drafts.l1, { choice: "reply", text: "x" });
  const tree = d.render();
  assert.match(JSON.stringify(byId(tree, "boring-decision-banner")), /Send stopped \(boom\)/);
  assert.equal(byId(tree, "boring-decision-send-btn").props.disabled, false, "not stuck in sending");
});

test("L2: an edit to an ask in a send is refused (draft kept as it was), and its input is disabled", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("l2", "Locked?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, l2: { choice: "reply", text: "a" } }));
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  t.after(() => d.unmount());
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  M.updateDecisionDrafts((cur) => ({ ...cur, l2: { choice: "reply", text: "ab" } }));
  assert.deepEqual(M.getDecisionDrafts().drafts.l2, { choice: "reply", text: "a" }, "the locked ask keeps the draft being sent");
  assert.equal(byId(d.render(), "boring-decision-input-l2").props.disabled, true);
  M.updateDecisionDrafts((cur) => ({ ...cur, other: { choice: "dismiss" } }));
  assert.deepEqual(M.getDecisionDrafts().drafts.other, { choice: "dismiss" }, "unrelated edits go through");
});

// ---- desk183 (idea-3424 round 2): review findings M2, L1-L4 and the unreported-answer copy ------------------------
/** A held POST: the answer request waits until release() (so a send can be "in flight" while the test acts). */
function holdPost(st) { let release; st.hold = new Promise((r) => { release = r; }); return () => { st.hold = null; release(); }; }
const textOf = (n) => (n == null ? "" : typeof n === "string" || typeof n === "number" ? String(n) : Array.isArray(n) ? n.map(textOf).join("") : textOf(n.props?.children));

test("M2: a stale Undo after Send now (POST in flight) keeps the lock; the column's Send can't send it again: 1 POST", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("s1", "Stale undo?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, s1: { choice: "reply", text: "once" } }));
  const views = [squad("alpha", "Alpha")];
  const scope = M.useDecisionScope(views, [], null);
  const queue = mount({ views, now: Date.now(), scope, undoMs: 10_000 });
  t.after(() => queue.unmount());
  byId(queue.render(), "boring-decision-send-btn").props.onClick();
  const pendingTree = queue.render();
  const staleUndo = byId(pendingTree, "boring-decision-undo-btn").props.onClick;
  const release = holdPost(st);
  byId(pendingTree, "boring-decision-send-now-btn").props.onClick();
  await settle(() => st.posts.length > 0 || st.hold === null, 5);
  staleUndo(); // the bar had not re-rendered: this Undo is from the undo window that already ended
  assert.ok(M.getDecisionDrafts().locked.has("s1"), "the ask in flight stays locked");
  const column = mount({ views, now: Date.now(), scope, undoMs: 0, cardsOnly: true });
  t.after(() => column.unmount());
  column.render();
  const colSend = byId(column.render(), "boring-decision-send-btn");
  if (colSend) colSend.props.onClick();
  const colNow = byId(column.render(), "boring-decision-send-now-btn");
  if (colNow) colNow.props.onClick();
  release();
  await settle(() => st.posts.length > 0 && M.getDecisionDrafts().locked.size === 0);
  await new Promise((r) => setTimeout(r, 40));
  column.render(); queue.render();
  assert.equal(st.posts.length, 1, "one POST for one answer");
});

test("M2: a stale Send now after Undo sends nothing; one after a finished send sends nothing more", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("n1", "Stale now?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, n1: { choice: "reply", text: "x" } }));
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  t.after(() => d.unmount());
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  const tree1 = d.render();
  const staleNow1 = byId(tree1, "boring-decision-send-now-btn").props.onClick;
  byId(tree1, "boring-decision-undo-btn").props.onClick();
  await staleNow1();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(st.posts.length, 0, "after Undo, a stale Send now sends nothing");
  assert.deepEqual(M.getDecisionDrafts().drafts.n1, { choice: "reply", text: "x" }, "the draft is back as a plain draft");
  // Send again and let it finish; then the old bar's Send now fires late.
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  const staleNow2 = byId(d.render(), "boring-decision-send-now-btn").props.onClick;
  await staleNow2();
  await settle(() => st.posts.length > 0 && M.getDecisionDrafts().locked.size === 0);
  assert.equal(st.posts.length, 1);
  await staleNow2();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(st.posts.length, 1, "a stale Send now after the send finished sends nothing more");
});

test("second lock: an ask whose lock was let go in the undo window is claimed again by Send now; no other surface can send it in flight", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("t1", "Let go?"), ask("t2", "Mine?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, t1: { choice: "reply", text: "a" }, t2: { choice: "reply", text: "b" } }));
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  t.after(() => d.unmount());
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  const sendNow = byId(d.render(), "boring-decision-send-now-btn").props.onClick;
  M.unlockDecisionAsks(["t1"]); // some path released this bar's lock early
  const release = holdPost(st);
  const p = sendNow();
  await settle(() => st.posts.length > 0, 10);
  assert.equal(M.lockDecisionAsks(["t1"]), false, "in flight, t1 is locked again: the rail or phone can't send it too");
  release();
  await p;
  await settle(() => M.getDecisionDrafts().locked.size === 0);
  assert.equal(st.posts.length, 1);
  assert.deepEqual(st.posts[0].answers.map((a) => a.id).sort(), ["t1", "t2"]);
});

for (const mounted of [true, false]) {
  test(`second lock refused (another surface holds a let-go ask, ${mounted ? "bar mounted" : "bar gone"}): nothing sent, drafts kept, the owner is told why`, async (t) => {
    M.resetDecisionStoreForTest();
    t.after(() => { M.unlockDecisionAsks(["u1"]); M.resetDecisionStoreForTest(); });
    const st = { open: [ask("u1", "Taken?"), ask("u2", "Mine?")] };
    stubFeed(t, st);
    await M.refreshDecisions();
    M.updateDecisionDrafts((cur) => ({ ...cur, u1: { choice: "reply", text: "a" }, u2: { choice: "reply", text: "b" } }));
    const views = [squad("alpha", "Alpha")];
    const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
    t.after(() => d.unmount());
    byId(d.render(), "boring-decision-send-btn").props.onClick();
    const sendNow = byId(d.render(), "boring-decision-send-now-btn").props.onClick;
    M.unlockDecisionAsks(["u1"]); // this bar's lock was let go early
    assert.equal(M.lockDecisionAsks(["u1"]), true, "another surface takes the ask");
    if (mounted) await sendNow(); else d.unmount(); // unmount sends the queued batch at once
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(st.posts.length, 0, "nothing goes out");
    assert.deepEqual(M.getDecisionDrafts().drafts, { u1: { choice: "reply", text: "a" }, u2: { choice: "reply", text: "b" } }, "both drafts kept");
    assert.deepEqual([...M.getDecisionDrafts().locked], ["u1"], "only this bar's own lock (u2) is released; the other surface keeps u1");
    if (mounted) assert.equal(textOf(byId(d.render(), "boring-decision-banner")), M.NOT_SENT_ELSEWHERE_TEXT);
    else assert.deepEqual(M.getAnswerNotices().map((n) => [n.tone, n.text]), [["warn", M.NOT_SENT_ELSEWHERE_TEXT]], "the dock says why");
  });
}

test("Go with all picks: a refused lock says so and stages nothing; a free one stages, locks and sends", async (t) => {
  M.resetDecisionStoreForTest();
  globalThis.__mockSkin = true;
  t.after(() => { delete globalThis.__mockSkin; M.unlockDecisionAsks(["g1"]); M.resetDecisionStoreForTest(); });
  const pick = { kind: "yesno", lean: "Yes, ship it" };
  const st = { open: [ask("g1", "Ship one?", pick), ask("g2", "Ship two?", pick)] };
  stubFeed(t, st);
  await M.refreshDecisions();
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  t.after(() => d.unmount());
  d.render();
  M.updateDecisionDrafts(() => ({}));
  const goAll = byId(d.render(), "decide-mock-go-all-picks").props.onClick;
  assert.equal(M.lockDecisionAsks(["g1"]), true, "another surface takes one ask before the click lands");
  goAll();
  assert.equal(textOf(byId(d.render(), "boring-decision-banner")), M.NOT_SENT_ELSEWHERE_TEXT);
  assert.deepEqual(M.getDecisionDrafts().drafts, {}, "no pick is left staged");
  assert.deepEqual([...M.getDecisionDrafts().locked], ["g1"]);

  M.unlockDecisionAsks(["g1"]);
  byId(d.render(), "decide-mock-go-all-picks").props.onClick();
  assert.deepEqual(Object.keys(M.getDecisionDrafts().drafts).sort(), ["g1", "g2"], "the picks are drafts, so Undo or a failure keeps them");
  assert.deepEqual([...M.getDecisionDrafts().locked].sort(), ["g1", "g2"]);
  byId(d.render(), "boring-decision-send-now-btn").props.onClick();
  await settle(() => M.getDecisionDrafts().locked.size === 0);
  assert.deepEqual(st.posts.map((p) => p.answers.map((a) => a.id).sort()), [["g1", "g2"]]);
});

test("a notice counts as new until a list has shown it, however late that first render is", (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  M.pushAnswerNotice("gone:z1", "No longer open: Z?");
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000; // a slow machine: the first render comes a minute later
  try { assert.deepEqual(M.takeUnshownNotices(M.getAnswerNotices()).map((n) => n.id), ["gone:z1"]); } finally { Date.now = realNow; }
  assert.deepEqual(M.takeUnshownNotices(M.getAnswerNotices()), [], "a later list (the dock taking over) does not treat it as new");
  M.pushAnswerNotice("gone:z2", "No longer open: Z2?");
  assert.deepEqual(M.takeUnshownNotices(M.getAnswerNotices()).map((n) => n.id), ["gone:z2"]);
});

test("L1: while the queue's send holds an ask, the column's copy has its input disabled and refuses typing", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("x1", "Cross?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, x1: { choice: "reply", text: "queued" } }));
  const views = [squad("alpha", "Alpha")];
  const scope = M.useDecisionScope(views, [], null);
  const queue = mount({ views, now: Date.now(), scope, undoMs: 10_000 });
  t.after(() => queue.unmount());
  byId(queue.render(), "boring-decision-send-btn").props.onClick();
  const column = mount({ views, now: Date.now(), scope, undoMs: 10_000, cardsOnly: true });
  t.after(() => column.unmount());
  column.render();
  const input = byId(column.render(), "boring-decision-input-x1");
  assert.ok(input, "the column shows the ask with its input");
  assert.equal(input.props.disabled, true, "disabled while another surface's send holds it");
  input.props.onChange({ target: { value: "typed over" } });
  assert.deepEqual(M.getDecisionDrafts().drafts.x1, { choice: "reply", text: "queued" });
});

test("L2: with one ask locked by another surface's send, the batch sends only the free asks", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => { M.unlockDecisionAsks(["busy"]); M.resetDecisionStoreForTest(); });
  const st = { open: [ask("busy", "Elsewhere?"), ask("free", "Free?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, busy: { choice: "reply", text: "b" }, free: { choice: "reply", text: "f" } }));
  assert.equal(M.lockDecisionAsks(["busy"]), true, "another surface's send holds this ask");
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  t.after(() => d.unmount());
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  const now = byId(d.render(), "boring-decision-send-now-btn");
  assert.ok(now, "the free ask goes into the undo window");
  now.props.onClick();
  await settle(() => st.posts.length > 0 && !M.getDecisionDrafts().locked.has("free"));
  assert.deepEqual(st.posts.map((b) => b.answers.map((a) => a.id)), [["free"]]);
  assert.deepEqual(M.getDecisionDrafts().drafts.busy, { choice: "reply", text: "b" }, "the held ask's draft is untouched");
});

test("L3: remount during the undo window (send went out on unmount): the card says Being sent, not 'Undo is in the other bar'", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("r1", "Remount?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, r1: { choice: "reply", text: "k" } }));
  const views = [squad("alpha", "Alpha")];
  const scope = M.useDecisionScope(views, [], null);
  const first = mount({ views, now: Date.now(), scope, undoMs: 10_000 });
  byId(first.render(), "boring-decision-send-btn").props.onClick();
  const inUndo = mount({ views, now: Date.now(), scope, undoMs: 10_000, cardsOnly: true });
  t.after(() => inUndo.unmount());
  inUndo.render();
  assert.match(textOf(byId(inUndo.render(), "boring-decision-locked-r1")), /Undo is in the other Send bar/, "while the window is open, the other bar has Undo");
  inUndo.unmount();
  const release = holdPost(st);
  first.unmount(); // leaving Decide in the countdown sends at once
  const again = mount({ views, now: Date.now(), scope, undoMs: 10_000, cardsOnly: true });
  t.after(() => again.unmount());
  again.render();
  assert.equal(textOf(byId(again.render(), "boring-decision-locked-r1")), "Being sent…");
  release();
  await settle(() => st.posts.length > 0 && M.getDecisionDrafts().locked.size === 0);
  assert.equal(st.posts.length, 1);
});

test("L4: a 200 with ok:false and no results keeps the draft and never reads Sent", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("z1", "Zero?")], reply: () => ({ ok: false, results: [] }) };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, z1: { choice: "reply", text: "keep me" } }));
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  t.after(() => d.unmount());
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  byId(d.render(), "boring-decision-send-now-btn").props.onClick();
  await settle(() => st.posts.length > 0 && M.getDecisionDrafts().locked.size === 0);
  const bannerNode = byId(d.render(), "boring-decision-banner");
  assert.deepEqual(M.getDecisionDrafts().drafts.z1, { choice: "reply", text: "keep me" });
  assert.match(bannerNode.props.className, /\berr\b/);
  assert.doesNotMatch(textOf(bannerNode), /^Sent|Sent 0/);
  assert.match(textOf(bannerNode), /kept as a draft: Zero\? · reply "keep me"/);
});

test("L4: an answer the server's reply leaves out is not counted as sent nor called unsent; its draft stays", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = {
    open: [ask("p1", "Reported?"), ask("p2", "Left out?")],
    reply: (body) => ({ ok: true, results: body.answers.filter((a) => a.id === "p1").map((a) => ({ id: a.id, choice: a.choice, status: "delivered" })) }),
  };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, p1: { choice: "reply", text: "one" }, p2: { choice: "reply", text: "two" } }));
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  t.after(() => d.unmount());
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  byId(d.render(), "boring-decision-send-now-btn").props.onClick();
  await settle(() => st.posts.length > 0 && M.getDecisionDrafts().locked.size === 0);
  const tree = d.render();
  assert.deepEqual(M.getDecisionDrafts().drafts.p2, { choice: "reply", text: "two" }, "the left-out answer is still a draft");
  assert.equal(M.getDecisionDrafts().drafts.p1, undefined, "the delivered one is cleared");
  const banner = textOf(byId(tree, "boring-decision-banner"));
  assert.match(banner, /Sent 1 answer\./);
  assert.match(banner, /1 not confirmed: no reply from the server, it may have gone out/);
  assert.doesNotMatch(banner, /Not sent|failed|Sent 2/);
  const rowErr = walk(tree, (n) => n.props?.className === "boring-decision-row-err").map(textOf);
  assert.deepEqual(rowErr, [M.UNCONFIRMED_ROW_TEXT]);
  assert.doesNotMatch(M.UNCONFIRMED_ROW_TEXT, /not sent/i);
});

test("L4: unmounted mid-send, a left-out answer gets a 'not confirmed' notice, never 'Not sent'", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = { open: [ask("q1", "Gone bar?")], reply: () => ({ ok: true, results: [] }) };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, q1: { choice: "reply", text: "maybe" } }));
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  byId(d.render(), "boring-decision-send-btn").props.onClick();
  d.unmount();
  await settle(() => st.posts.length > 0 && M.getDecisionDrafts().locked.size === 0);
  assert.deepEqual(M.getDecisionDrafts().drafts.q1, { choice: "reply", text: "maybe" });
  assert.deepEqual(M.getAnswerNotices().map((n) => [n.tone, n.text]),
    [["warn", 'Not confirmed (no reply from the server, it may have gone out), kept as a draft: Gone bar? · reply "maybe"']]);
});

// UX M2: focus goes to Undo on Send, back to the bar when the window ends or Undo is pressed, never stolen.
function fakeDom() {
  const body = { id: "body" };
  const doc = { body, activeElement: body };
  const el = (id, disabled = false) => ({ id, disabled, focus() { doc.activeElement = this; } });
  const parts = { undo: el("undo"), send: el("send"), status: el("status") };
  const bar = {
    contains: (x) => Object.values(parts).includes(x),
    querySelector: (sel) => sel.includes("undo-btn") ? parts.undo : sel.includes("send-btn") ? (parts.send.disabled ? null : parts.send) : sel.includes("bar-status") ? parts.status : null,
  };
  return { doc, bar, parts };
}
async function focusCase(t, { moveAway = false, undo = false } = {}) {
  M.resetDecisionStoreForTest();
  t.after(() => { M.resetDecisionStoreForTest(); delete globalThis.document; });
  const st = { open: [ask("f1", "Focus?")] };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({ ...cur, f1: { choice: "reply", text: "k" } }));
  const { doc, bar, parts } = fakeDom();
  globalThis.document = doc;
  const views = [squad("alpha", "Alpha")];
  const d = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 20 });
  t.after(() => d.unmount());
  const first = d.render();
  byId(first, "boring-decision-bar").ref.current = bar;
  doc.activeElement = parts.send; // keyboard on Send
  byId(first, "boring-decision-send-btn").props.onClick();
  doc.activeElement = moveAway ? { id: "elsewhere" } : doc.body; // the pressed button left the DOM (or the owner moved on)
  d.render();
  return { d, doc, parts, st };
}
test("M2: Send focuses Undo; when the window ends focus returns to the bar status", async (t) => {
  const { d, doc, parts, st } = await focusCase(t);
  assert.equal(doc.activeElement, parts.undo);
  await settle(() => st.posts.length > 0 && M.getDecisionDrafts().locked.size === 0);
  d.render();
  assert.equal(doc.activeElement, parts.status);
});
test("M2: Undo returns focus to Send", async (t) => {
  const { d, doc, parts } = await focusCase(t);
  byId(d.render(), "boring-decision-undo-btn").props.onClick();
  doc.activeElement = doc.body;
  d.render();
  assert.equal(doc.activeElement, parts.send);
});
test("M2: focus is not stolen when the owner moved elsewhere", async (t) => {
  const { d, doc, st } = await focusCase(t, { moveAway: true });
  assert.equal(doc.activeElement.id, "elsewhere");
  await settle(() => st.posts.length > 0 && M.getDecisionDrafts().locked.size === 0);
  d.render();
  assert.equal(doc.activeElement.id, "elsewhere");
});

test("m4: an empty batch reads Send; hidden or note labels keep their counts", () => {
  assert.equal(M.formatSendButtonLabel(0), "Send");
  assert.equal(M.formatSendButtonLabel(1), "Send 1 answer");
  assert.equal(M.formatSendButtonLabel(0, "", " · +1 in other projects (VibeSquad)"), "Send 0 answers · +1 in other projects (VibeSquad)");
});

test("m2: gone notices with a saved draft show Discard draft in both list and dock; others keep Close", async (t) => {
  M.resetDecisionStoreForTest();
  t.after(() => M.resetDecisionStoreForTest());
  const st = {
    open: [
      ask("sd1", "Keep typed?", { alts: ["Red", "Blue"] }),
      ask("sd2", "Drop plain?", { alts: ["Red", "Blue"] }),
    ],
  };
  stubFeed(t, st);
  await M.refreshDecisions();
  M.updateDecisionDrafts((cur) => ({
    ...cur,
    sd1: { choice: "reply", text: "keep me" },
    sd2: { choice: "alt:1" },
  }));
  st.open = [];
  await M.refreshDecisions();
  // Also add a markDraftGone notice and a text-spoofed gone notice with no savedDraft flag.
  M.updateDecisionDrafts((cur) => ({ ...cur, sd3: { choice: "alt:1" } }));
  M.markDraftGone("sd3", "Rejected closed?", '"Blue"');
  M.pushAnswerNotice("gone:spoof", M.goneDraftText("Spoof?", '"Blue"', true));
  M.pushAnswerNotice("sent:ok", "Sent 1 answer: Ok? · reply \"yes\"", "ok");

  const byNoticeId = (id) => M.getAnswerNotices().find((n) => n.id === id);
  assert.equal(byNoticeId("gone:sd1")?.savedDraft, true, "pruneDecisionDrafts marks typed draft");
  assert.equal(byNoticeId("gone:sd2")?.savedDraft, undefined, "pruneDecisionDrafts leaves dropped pick unmarked");
  assert.equal(byNoticeId("gone:sd3")?.savedDraft, true, "markDraftGone marks saved draft");
  assert.equal(byNoticeId("gone:spoof")?.savedDraft, undefined, "manual push without flag stays unmarked");
  assert.equal(byNoticeId("sent:ok")?.savedDraft, undefined, "sent notice stays unmarked");

  const checkButtons = (tree, where) => {
    for (const [id, want] of [
      ["gone:sd1", "Discard draft"],
      ["gone:sd2", "Close"],
      ["gone:sd3", "Discard draft"],
      ["gone:spoof", "Close"],
      ["sent:ok", "Close"],
    ]) {
      const li = byId(tree, `answer-notice-${id}`);
      assert.ok(li, `${where}: renders ${id}`);
      const btn = walk(li, (n) => n.type === "button")[0];
      assert.ok(btn, `${where}: button on ${id}`);
      assert.equal(textOf(btn), want, `${where}: visible label for ${id}`);
      assert.ok(String(btn.props["aria-label"] ?? "").startsWith(`${want}: `), `${where}: aria-label for ${id} got ${btn.props["aria-label"]}`);
    }
  };

  // In-page AnswerNoticeList (via mounted BoringDecisionDesk; expand child function components in shallow tree)
  const expand = (node) => {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === "function") return expand(node.type(node.props ?? {}));
    if (node.props?.children) return { ...node, props: { ...node.props, children: expand(node.props.children) } };
    return node;
  };
  const views = [squad("alpha", "Alpha")];
  const desk = mount({ views, now: Date.now(), scope: M.useDecisionScope(views, [], null), undoMs: 10_000 });
  const deskTree = desk.render();
  const listEl = walk(deskTree, (n) => n.type === M.AnswerNoticeList)[0];
  assert.ok(listEl, "BoringDecisionDesk renders AnswerNoticeList");
  hs.slots = []; hs.i = 0;
  checkButtons(expand(listEl), "AnswerNoticeList");
  desk.unmount();

  // AnswerNoticeDock (no surface mounted)
  hs.slots = []; hs.i = 0;
  const dockTree = expand(M.AnswerNoticeDock());
  checkButtons(dockTree, "AnswerNoticeDock");
});

test("m1: revealFreshNotice reveals from passive bar status but never steals focus from a text field", (t) => {
  const prevDoc = globalThis.document;
  t.after(() => { globalThis.document = prevDoc; });
  const makeTarget = () => {
    const calls = { scroll: 0, focus: 0 };
    return {
      calls,
      scrollIntoView() { calls.scroll++; },
      focus() { calls.focus++; },
    };
  };
  const body = { nodeName: "BODY", getAttribute: () => null };
  const barStatus = { nodeName: "DIV", getAttribute: (k) => (k === "data-testid" ? "boring-decision-bar-status" : null) };
  const textInput = { nodeName: "INPUT", getAttribute: (k) => (k === "data-testid" ? "boring-decision-input-other" : null) };

  globalThis.document = { body, activeElement: barStatus };
  const fromBar = makeTarget();
  assert.equal(M.revealFreshNotice(fromBar), true, "reveals when focus sits on passive bar status");
  assert.equal(fromBar.calls.scroll, 1);
  assert.equal(fromBar.calls.focus, 1);

  globalThis.document = { body, activeElement: textInput };
  const fromInput = makeTarget();
  assert.equal(M.revealFreshNotice(fromInput), false, "does not steal focus from a text field");
  assert.equal(fromInput.calls.scroll, 0);
  assert.equal(fromInput.calls.focus, 0);
});

test("m3: formatGoneChoiceSummary omits option number, keeps note and fallbacks, leaves Sent summaries unchanged", () => {
  const item = { ask: "Pick a color?", lean: "Blue", alts: ["Red", "Blue"] };
  assert.equal(M.formatGoneChoiceSummary(item, { choice: "alt:1" }), '"Blue"');
  assert.equal(M.formatGoneChoiceSummary(item, { choice: "alt:1", text: "match header" }), '"Blue" + reply "match header"');
  assert.equal(M.formatGoneChoiceSummary(item, { choice: "lean" }), '"Blue"');
  assert.equal(M.formatGoneChoiceSummary(item, { choice: "lean", text: "ship it" }), '"Blue" + reply "ship it"');
  assert.equal(M.formatGoneChoiceSummary({ ask: "Go?", lean: "Ship" }, { choice: "lean" }), '"Ship"');
  assert.equal(M.formatGoneChoiceSummary({ ask: "Blank?", alts: ["Red", "   "] }, { choice: "alt:1" }), "option 2");
  assert.equal(M.formatGoneChoiceSummary({ ask: "Missing?", alts: ["Red"] }, { choice: "alt:1" }), "option 2");
  assert.equal(M.formatGoneChoiceSummary({ ask: "No lean?" }, { choice: "lean" }), "lean");
  assert.equal(M.formatGoneChoiceSummary(item, { choice: "reply", text: "Overview" }), 'reply "Overview"');
  assert.equal(M.formatGoneChoiceSummary(item, { choice: "not" }), "none of these");
  assert.equal(M.formatGoneChoiceSummary(item, { choice: "dismiss" }), "dismissed");
  // Sent summary wording stays untouched.
  assert.equal(M.formatSentChoiceSummary(item, { choice: "alt:1" }, Infinity), 'option 2 "Blue"');
  assert.equal(M.formatSentChoiceSummary(item, { choice: "lean" }, Infinity), 'lean, option 2 "Blue"');
});

test("a stopped agent shows a plain reason, and one that crashed over a day ago is not waiting", () => {
  assert.equal(plainStopReason("API Error: 529 overloaded_error (request req_011CQ)"), "The AI service was too busy");
  assert.equal(plainStopReason("error: EOF, Post cloudcode-pa.googleapis.com"), "It lost the connection to the AI service");
  assert.equal(plainStopReason("TypeError: x is not a function"), "It stopped with an error");
  assert.equal(plainStopReason(undefined), "It stopped with an error");
  const now = Date.parse("2026-12-24T12:00:00Z");
  assert.equal(isRecentStop(now - 3_600_000, now), true);
  assert.equal(isRecentStop(now - 2 * 86_400_000, now), false);
  assert.equal(isRecentStop(0, now), true, "an unknown time is not hidden");
});

test("blocked work reads in plain words: no file path, record id or internal reason, and every row keeps a name", () => {
  const row = (title, blockReason, reason = "Promise blocked — owner action required") => plainBlockedWork({ id: "blocked:wrk_1a2b", title, blockReason, reason });
  assert.deepEqual(row("docs/PLAN_FEATURE_WAVES_1222.md"), { title: "Feature waves", why: "Stuck, and no reason was recorded. Open it to ask what it needs." });
  assert.equal(row("Feature-based Timeline per Desk mock: src/ShellV2Timeline.tsx, src/shellV2Logic.ts, src/shellV2Timeline.css. Waits for the owner ok.").title, "Feature-based Timeline per Desk mock");
  assert.equal(row("Panel export").title, "Panel export");
  assert.equal(row("Upgrade Node.js and/or the runner").title, "Upgrade Node.js and/or the runner");
  assert.equal(row("Finish `src/export/` for proposal:p-stuck").title, "Finish");
  assert.equal(row("Fix src/BoringHome.tsx").title, "Fix: Boring home");
  assert.equal(row("wrk_1a2b").title, "Work with no name", "the record id is not a name");
  assert.equal(row("proposal:prop-09954ade").title, "Work with no name");
  assert.equal(row("").title, "Work with no name");
  assert.equal(row("Panel export", "The shared branch moved outside this run").why, "Stuck: The shared branch moved outside this run. Open it to ask what it needs.");
  assert.equal(row("Panel export", undefined, "Release only after the owner chooses a channel").why, "Stuck: Release only after the owner chooses a channel. Open it to ask what it needs.");
  assert.equal(row("Panel export", undefined, "proposal:p-stuck").why, "Stuck, and no reason was recorded. Open it to ask what it needs.");
  assert.equal(row("Panel export", "docs/PLAN.md").why, "Stuck, and no reason was recorded. Open it to ask what it needs.");
});

test("blocked work: words the plain row leaves out stay available, ids and stock text do not", () => {
  const full = (title, blockReason, reason = "Promise blocked — owner action required", blockDetail) => blockedWorkFullText({ id: "blocked:wrk_1a2b", title, blockReason, reason, blockDetail });
  assert.deepEqual(full("Panel export"), []);
  assert.deepEqual(full("Panel export", undefined, "proposal:p-stuck"), []);
  assert.deepEqual(full(""), []);
  assert.deepEqual(full("Smaller cards: src/Cards.tsx, src/cards.css"), [], "only paths left the title");
  assert.deepEqual(full("Panel export", "The shared branch moved outside this run."), [], "already shown whole");
  const two = "The build failed on step two. Then the retry ran out of disk.";
  assert.deepEqual(full("Panel export", two), [two]);
  assert.deepEqual(full("Panel export", "Waiting on the build", "Release only after the owner chooses a channel"), ["Release only after the owner chooses a channel"]);
  assert.deepEqual(full("Panel export", "There are unsaved changes in its folder.", undefined, "DIRTY_CHECKOUT · src/a.ts is changed"), ["DIRTY_CHECKOUT · src/a.ts is changed"]);
  const long = `Rework ${"every panel ".repeat(20)}now`;
  assert.deepEqual(full(long), [long]);
});
