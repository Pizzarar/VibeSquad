import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { escGoesHome, reconcilePinFocus } from "../src/pinFocusLogic.ts";

const shown = (agentId) => ({ agentId, gone: false, held: null });

test("focus stays while the pin's Brainstorm is the active tab", () => {
  assert.deepEqual(reconcilePinFocus(shown("a"), "a", "a"), { kind: "keep" });
});

test("restart in the drawer (openAgentInTab successor) follows the new Brainstorm", () => {
  // The successor already replaced the tab: follow without reopening.
  assert.deepEqual(reconcilePinFocus(shown("a"), "b", "b"), { kind: "follow", agentId: "b", open: false });
  // A successor that appeared elsewhere (another tab, the lead): follow and open it.
  assert.deepEqual(reconcilePinFocus(shown("a"), "b", "a"), { kind: "follow", agentId: "b", open: true });
});

test("retired / archived / auto-retired Brainstorm keeps the pin focused as gone", () => {
  assert.deepEqual(reconcilePinFocus(shown("a"), null, "a"), { kind: "gone" });
  // Already gone: no churn.
  assert.deepEqual(reconcilePinFocus({ agentId: null, gone: true, held: "a" }, null, "a"), { kind: "keep" });
});

test("while gone or starting, opening another agent exits instead of hiding it", () => {
  assert.deepEqual(reconcilePinFocus({ agentId: null, gone: true, held: "a" }, null, "lead-1"), { kind: "exit" });
  assert.deepEqual(reconcilePinFocus({ agentId: null, gone: false, held: null }, null, "lead-1"), { kind: "exit" });
});

test("a gone pin picks up a fresh Brainstorm when one appears", () => {
  assert.deepEqual(reconcilePinFocus({ agentId: null, gone: true, held: "a" }, "c", "a"), { kind: "follow", agentId: "c", open: true });
});

test("a quick start in flight is left alone", () => {
  assert.deepEqual(reconcilePinFocus({ agentId: null, gone: false, held: "a" }, null, "a"), { kind: "keep" });
});

test("opening an unrelated agent over the focused drawer exits", () => {
  assert.deepEqual(reconcilePinFocus(shown("a"), "a", "lead-1"), { kind: "exit" });
});

test("Esc goes home only with an empty composer, outside modals, permission cards and other fields", () => {
  const base = { inModal: false, inPerm: false, target: "none", draft: "" };
  assert.equal(escGoesHome(base), true);
  assert.equal(escGoesHome({ ...base, target: "composer" }), true);
  assert.equal(escGoesHome({ ...base, draft: "half a thought" }), false);
  assert.equal(escGoesHome({ ...base, target: "composer", draft: "  hi " }), false);
  assert.equal(escGoesHome({ ...base, draft: "   " }), true);
  assert.equal(escGoesHome({ ...base, inPerm: true }), false);
  assert.equal(escGoesHome({ ...base, target: "field" }), false);
  assert.equal(escGoesHome({ ...base, inModal: true }), false);
});

test("focusPin hands a Buddy-less or closed pin to spinUpPin; spinUpPin calls openPin", () => {
  const pf = fs.readFileSync(new URL("../src/pinFocus.ts", import.meta.url), "utf8");
  const focusPinMatch = pf.match(/export async function focusPin\b[\s\S]*?\n\}/);
  assert.ok(focusPinMatch, "focusPin exists");
  assert.ok(focusPinMatch[0].includes("liveBuddyId(pin)"), "dormant pin = no live Buddy");
  assert.doesNotMatch(focusPinMatch[0], /return spinUpPin\(pin\)/, "click never auto-spawns");
  assert.match(focusPinMatch[0], /gone: true/, "dormant pin shows the Spin Up picker");

  const spinUpMatch = pf.match(/export async function spinUpPin\b[\s\S]*?\n\}/);
  assert.ok(spinUpMatch, "spinUpPin exists");
  assert.match(spinUpMatch[0], /\bawait openPin\(pin\)/, "spinUpPin calls openPin when user clicks Spin Up");
});

test("closed Buddy is dormant everywhere a pin is opened: reconcile, restore, grid click", () => {
  const pf = fs.readFileSync(new URL("../src/pinFocus.ts", import.meta.url), "utf8");
  assert.ok(pf.includes("reconcilePinFocus(f, liveId ?? (pin ? dormantBuddyId(pin) : null)"), "reconcile follows a closed Buddy as dormant, never as live");
  assert.ok(pf.includes("pinBrainstorm: pin ? liveBuddyId(pin) : undefined"), "tryRestore ignores a closed Buddy");
  const grid = fs.readFileSync(new URL("../src/PinGrid.tsx", import.meta.url), "utf8");
  const m = grid.slice(grid.indexOf("export function openPinOr"), grid.indexOf("// ── Context meter"));
  assert.ok(m.includes("const live = liveBuddyId(pin);"), "openPinOr asks for the live Buddy only");
  assert.ok(m.includes("if (live) onOpenAgent(live);"), "grid opens only a live Buddy");
  assert.ok(!m.includes("pin.brainstorm.agent.id"), "a closed Buddy never bypasses the picker");
});

test("closed agents are never woken by usePreview, hidden panes, Composer, SubagentList, or auto-150k restart", () => {
  const pg = fs.readFileSync(new URL("../src/PinGrid.tsx", import.meta.url), "utf8");
  assert.match(pg, /if \(agent\?\.status === "closed"\)/, "usePreview skips refetch/subscribe when agent is closed");
  assert.match(pg, /usePreview\(bs && bs\.agent\.status !== "closed" \? bs\.agent\.id : null\)/, "PinTile does not pass closed agentId to usePreview");

  const pr = fs.readFileSync(new URL("../src/PinRail.tsx", import.meta.url), "utf8");
  assert.match(pr, /usePreview\(lead && lead\.agent\.status !== "closed" \? lead\.agent\.id : null\)/, "RailTile does not pass a closed lead id to usePreview");
  assert.doesNotMatch(pr, /const clickable = !focused;/, "RailTile is only for the other Buddies now (no inert focused tile)");
  assert.match(pr, /Spin Up RiffBot/, "PinFocusHeader shows Spin Up RiffBot button");
  assert.match(pr, /Spin Up Brainstorm/, "PinFocusHeader shows Spin Up Brainstorm button");

  const ap = fs.readFileSync(new URL("../src/AgentPanes.tsx", import.meta.url), "utf8");
  assert.match(ap, /if \(!everShown\)/, "DrawerSlot defers mounting AgentDrawer until the tab is actually shown");

  const comp = fs.readFileSync(new URL("../src/Composer.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(comp, /listCommands/, "Composer no longer lists commands over the daemon (static list)");

  const sub = fs.readFileSync(new URL("../src/SubagentList.tsx", import.meta.url), "utf8");
  assert.match(sub, /if \(parentStatus === "closed"\) return;/, "SubagentList skips its effect when parent is closed");
  assert.doesNotMatch(sub, /listSubagents/, "SubagentList makes no daemon call (rows come from scraped tool calls)");

  const ad = fs.readFileSync(new URL("../src/AgentDrawer.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(ad, /auto-150k/, "AgentDrawer does not auto-restart Brainstorm at 150k tokens");

  const app = fs.readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  // F2 nests the RiffBot chat + queue + tower in .hub-body, so AgentPanes is built into `panesNode`
  // and mounted in both branches (hubFocused and not); it still only exists when withPanes || pinFocused.
  assert.match(app, /const panesNode = \(withPanes \|\| pinFocused\) \? \(/, "App only mounts AgentPanes when withPanes or pinFocused");
  assert.match(app, /onStart=\{onSpinUpPin\}/, "PinFocusHeader onStart is wired to onSpinUpPin");
});

test("PinRail: active Buddy card on top, other Buddies below, no inert 'Open in the middle' tile", () => {
  const pr = fs.readFileSync(new URL("../src/PinRail.tsx", import.meta.url), "utf8");
  const dh = fs.readFileSync(new URL("../src/DrawerHeader.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(pr, /Open in the middle/);
  const card = pr.indexOf('className={`pin-rail-active-buddy');
  const label = pr.indexOf("Other Teams");
  const list = pr.indexOf("others.map(");
  assert.ok(card > 0 && card < label && label < list, "active card, then 'Other Buddies' label, then the remaining pins");
  assert.match(pr, /pinned\.filter\(\(p\) => p\.lane\.id !== focus\.laneId\)/, "the focused pin is excluded from the tile list");
  assert.match(pr, /ref=\{slotRef\("card"\)\}/, "the card hosts the inspector slot");
  assert.match(pr, /ref=\{slotRef\("bar"\)\}/, "the single bar hosts the compact controls slot");
  assert.match(dh, /createPortal\(/, "DrawerHeader portals the compact bar + inspector in pin-focus");
  assert.match(dh, /const compact = !!pinFocus(?:\?\.agentId)? && shownHere && inLane && railCardVisible/, "only the shown lane drawer (Buddy, Lead, worker, topic) goes compact");
  assert.match(dh, /const leftActiveId = usePanes\(\)\.leftActiveId;\s*\n\s*const shownHere = chatOnly && skyOpenAgentId \? skyOpenAgentId === agent\.id : leftActiveId === agent\.id;/, "a single owner of the slots: the active sky panel (when chatOnly) or left active tab");
});

test("pin-focus hides the RiffBot HubBar while a chat drawer is open", () => {
  const app = fs.readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /belowBar=\{drawerOpen \? undefined : <HubBar/);
  const css = fs.readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.pin-rail \.signal\.running,[\s\S]*?\.pane-tab \.signal\.running \{\s*animation: none;/);
});

test("opening the pin's Lead / worker / topic Buddy keeps the focus", () => {
  const lane = new Set(["a", "lead-1", "w-1", "t-1"]);
  for (const id of ["lead-1", "w-1", "t-1"]) assert.deepEqual(reconcilePinFocus(shown("a"), "a", id, lane), { kind: "keep" });
  // An agent outside the lane still exits.
  assert.deepEqual(reconcilePinFocus(shown("a"), "a", "other", lane), { kind: "exit" });
  // Without lane ids the old behaviour holds.
  assert.deepEqual(reconcilePinFocus(shown("a"), "a", "lead-1"), { kind: "exit" });
});

test("a gone / starting pin stays focused while a lane member is open", () => {
  const lane = new Set(["lead-1"]);
  assert.deepEqual(reconcilePinFocus({ agentId: null, gone: true, held: "a" }, null, "lead-1", lane), { kind: "keep" });
});

test("a restarted Brainstorm is followed without pulling the user off the Lead", () => {
  const lane = new Set(["a", "b", "lead-1"]);
  assert.deepEqual(reconcilePinFocus(shown("a"), "b", "lead-1", lane), { kind: "follow", agentId: "b", open: false });
});

const srcOf = (f) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");

test("U5: sidebar lanes are flat single rows (no caret, no lane children, no LeadBlock / alert dump)", () => {
  const pg = srcOf("PinGrid.tsx");
  const app = srcOf("App.tsx");
  const css = srcOf("styles.css");
  assert.doesNotMatch(pg, /pin-row-caret|sidebar-pin-children|sidebar-pin-caret/);
  assert.doesNotMatch(css, /\.pin-row-caret|\.sidebar-pin-children/);
  assert.doesNotMatch(app, /LeadBlock|sideAlerts|RUNS WORK|side-alerts/);
  assert.match(app, /expanded && v\.team\.id !== UNASSIGNED\.id && <SidebarPins/);
});

test("U5: PinTeamRows hides non-running workers behind a collapsed Completed toggle", () => {
  const pg = srcOf("PinGrid.tsx");
  assert.match(pg, /useState\(false\)/);
  // rn-34151678335c L1: the helper moved to pins.ts and reads the pin roster (countsAsNeedsYou(w, peers)).
  assert.match(pg, /pin\.workers\.filter\(\(w\) => isActivePinWorker\(w, peers\)\)/);
  assert.match(pg, /pin\.workers\.filter\(\(w\) => !isActivePinWorker\(w, peers\)\)/);
  const pins = srcOf("pins.ts");
  const fn = pins.slice(pins.indexOf("export const isActivePinWorker"), pins.indexOf("export const briefPathFor"));
  for (const re of [/status === "running"/, /status === "initializing"/, /status === "error"/, /countsAsNeedsYou\(w, peers\)/, /attention\.tone !== "finished"/]) assert.match(fn, re);
  assert.match(pg, /-completed-toggle/);
  assert.match(pg, /Completed \(\{completed\.length\}\)/);
});

test("U5: TeamPage collapses finished pills and the Idle section", () => {
  const app = srcOf("App.tsx");
  assert.match(app, /m\.attention\.tone !== "finished" && m\.kind !== "old-lead"\)\.sort\(alertOrder\)/);
  assert.match(app, /data-testid="team-completed-toggle"/);
  assert.match(app, /Completed \(\{doneAlerts\.length\}\)/);
  assert.match(app, /title="Idle"[\s\S]{0,260}?collapsed\s+archive/);
});

test("U5: Lead click in PinTeamTree opens the Lead in pin focus instead of FULL view", () => {
  const pr = srcOf("PinRail.tsx");
  const pg = srcOf("PinGrid.tsx");
  assert.match(pg, /openPinMember\(pin, m\.agent\.id\)/);
  const treeFn = pg.slice(pg.indexOf("export function PinTeamRows"), pg.indexOf("// ── Sidebar"));
  assert.doesNotMatch(treeFn, /setFullView/);
  assert.deepEqual(pr.match(/setFullView/g), ["setFullView", "setFullView"], "PinRail only uses setFullView for PinMenu onShowPlumbing");
  assert.match(pr, /onShowPlumbing=\{\(\) => \{\s*exitPinFocus\(\);\s*setFullView\(true\);\s*\}\}/);
});

test("a closed/lost Buddy with history opens read-only under the Spin Up picker; a Buddy-less pin keeps the bare picker", async () => {
  const { dormantBuddyId, liveBuddyId } = await import("../src/pins.ts");
  const pin = (agent) => ({ brainstorm: agent ? { agent } : null });
  const lost = { id: "rn-c41d9353a536", status: "closed", archivedAt: null };
  assert.equal(dormantBuddyId(pin(lost)), "rn-c41d9353a536");
  assert.equal(liveBuddyId(pin(lost)), null, "still not live: no auto-resume, no composer focus");
  assert.equal(dormantBuddyId(pin({ ...lost, status: "idle" })), null, "a live Buddy is not dormant");
  assert.equal(dormantBuddyId(pin({ ...lost, archivedAt: "2026-11-06T00:00:00Z" })), null, "archived is gone, not history");
  assert.equal(dormantBuddyId(pin(null)), null, "truly dormant pin (no agent id) keeps today's picker");

  const pf = fs.readFileSync(new URL("../src/pinFocus.ts", import.meta.url), "utf8");
  const fp = pf.match(/export async function focusPin\b[\s\S]*?\n\}/)[0];
  assert.match(fp, /const dormant = live \? null : dormantBuddyId\(pin\)/);
  assert.match(fp, /agentId: dormant, gone: true/, "focus the closed Buddy with the picker still up");
  assert.match(fp, /show\(dormant\)/, "its history opens in the middle");
  assert.doesNotMatch(fp.slice(fp.indexOf("if (dormant)"), fp.indexOf("if (!live)")), /spinUpPin|openPin\(|focusComposerSoon/, "never auto-spawns or resumes");
  const rail = fs.readFileSync(new URL("../src/PinRail.tsx", import.meta.url), "utf8");
  assert.match(rail, /const history = !!focus\.agentId && focus\.gone;/, "picker renders above the history");
  assert.match(rail, /\{history && panel\}/);
});

test("Psycho U1: Esc from a feature lane or hub agent chat lands on the hub page; Esc from the hub page goes up", () => {
  const pf = fs.readFileSync(new URL("../src/pinFocus.ts", import.meta.url), "utf8");
  const body = pf.slice(pf.indexOf("export function exitPinFocus()"));
  assert.match(body, /const hub = hubPinForSquad\(view\);\s*if \(hub && !\(hub\.lane\.id === f\.laneId && !hubChatOpen\(f, hub, view\)\)\) \{\s*void focusPin\(hub\)/);
  assert.ok(body.indexOf("focusPin(hub)") < body.indexOf("levelUp("), "hub redirect runs before the level-up fallback");
  // Esc / ⊞ on the hub page itself goes straight to Squads Home (not to the "squad page", which App would re-focus as the hub).
  assert.match(body, /if \(hub\) \{\s*set\(\{ focus: null, home: true, squadsHome: true/);
  assert.ok(body.indexOf("squadsHome: true") < body.indexOf("levelUp("), "hub-page exit runs before the level-up fallback");
  assert.match(pf, /hubOpenAgent\(f\.agentId, getPanes\(\)\.leftActiveId, laneMemberIdsOf\(hub\), hubZoneIds\(hub\)\)/);
});

test("Desk Psycho U2: the cross-squad Needs-you spine mounts above SQUADS with Psycho routing", () => {
  const app = srcOf("App.tsx");
  const css = srcOf("styles.css");
  // one source: BoringInbox + needsYouCount/attentionItems at the shared tick; no forked list
  assert.match(app, /import \{ BoringInbox, type NeedsYouRow \} from "\.\/BoringInbox"/);
  assert.match(app, /<BoringInbox views=\{views\} onOpen=\{props\.onNeedsYouRow\} now=\{now\} sidebarMenu \/>/);
  const nav = app.slice(app.indexOf("<nav className={`sidebar"), app.indexOf("sidebar-scroll"));
  assert.ok(nav.indexOf("<BoringInbox") > 0 && nav.indexOf("<BoringInbox") < nav.indexOf("SQUADS"), "Needs you sits above SQUADS");
  assert.match(app, /!props\.sidebarCollapsed && \(\s*<div className="sidebar-needs-spine"/);
  // Esc contract: the hidden hover menu must not carry role=menu in Psycho (SKY_ESC_POPOVER_SELECTOR would swallow Esc during a takeover); Normal keeps it
  const inbox = srcOf("BoringInbox.tsx");
  assert.match(inbox, /sidebarMenu = false/);
  assert.ok(inbox.includes(`role={sidebarMenu ? "group" : "menu"}`));
  assert.ok(inbox.includes(`role={sidebarMenu ? undefined : "menuitem"}`));
  // Psycho routing: openPinMember through the lane pin, else onAgent; Ctrl+J opens One Decide (cd0d8d5cc)
  const route = app.slice(app.indexOf("const routeNeedsYou"), app.indexOf("const leftPinLayout"));
  assert.match(route, /openPinMember\(pin, agentId\)/);
  assert.match(route, /return onAgent\(v\.team\.id, agentId\)/);
  assert.match(route, /vibe === "boring"\) return/); // Normal keeps BoringApp's own routing
  const topNeeds = app.slice(app.indexOf("function openTopNeedsYou()"), app.indexOf("const LICENSES_FALLBACK"));
  assert.match(app, /import \{ openDecideAt \} from "\.\/decideLink"/);
  assert.match(topNeeds, /openDecideAt\(\)/);
  // collapsed Squad badge: needsYouCount, worst state colour, hidden when expanded
  assert.match(app, /const needs = needsYouCount\(v\.members, now\)/);
  assert.match(app, /some\(\(i\) => i\.kind === "error"\) \? "err" : "attn"/);
  assert.match(app, /\{!expanded && needs > 0 && \(\s*<AttentionBadge[^>]*count=\{needs\}[^>]*team-needs \$\{needsTone\}/);
  assert.match(app, /expanded && v\.team\.id !== UNASSIGNED\.id && <SidebarPins/);
  // chrome: styles.css only, Psycho-scoped, dim text by colour (never opacity), no boring.css leakage
  assert.match(css, /\.sidebar \.boring-needs-you \{[^}]*var\(--panel\)[^}]*var\(--line\)[^}]*var\(--bevel\)[^}]*var\(--text\)/);
  const u2Start = css.indexOf("Desk Psycho U2");
  const u2End = css.indexOf("/* ── idea-255 3.1: PermissionCard", u2Start);
  assert.ok(u2Start >= 0, "Desk Psycho U2 section missing");
  assert.ok(u2End > u2Start, "Desk Psycho U2 end marker missing");
  const u2 = css.slice(u2Start, u2End);
  assert.match(u2, /\.sidebar \.boring-needs-where \{[^}]*color: var\(--muted\)/);
  assert.doesNotMatch(u2, /opacity/);
  assert.doesNotMatch(srcOf("boring.css"), /\.sidebar \.boring-needs/);
  assert.match(u2, /team-needs\.attn \{[^}]*var\(--amber\)[^}]*var\(--on-amber\)/);
  assert.match(u2, /team-needs\.err \{[^}]*var\(--pink-fill\)/);
});

test("Desk Psycho U2: the sidebar where-label drops the 'Desk · ' prefix and carries the full location as a title; Normal keeps Desk", () => {
  const inbox = srcOf("BoringInbox.tsx");
  assert.ok(inbox.includes('title={`${r.lane} · ${r.project}`}'));
  assert.ok(inbox.includes('{sidebarMenu && r.lane === "Desk" ? null : r.lane}'));
  assert.ok(inbox.includes("<span className=\"boring-needs-proj\">{r.project}</span>"));
  assert.match(srcOf("styles.css"), /\.sidebar \.boring-needs-where-inline \{[^}]*min-width: 0[^}]*overflow: hidden[^}]*text-overflow: ellipsis[^}]*white-space: nowrap[^}]*color: var\(--muted\)/);
  // U3: the ' · ' separator is CSS ::before only when .boring-needs-lane is non-empty (no stray leading '·' when Desk drops the lane).
  assert.match(srcOf("boring.css"), /\.boring-needs-lane:not\(:empty\)\s*\+\s*\.boring-needs-proj::before\s*\{\s*content:\s*"\\00a0·\\00a0";\s*\}/);
  assert.match(srcOf("styles.css"), /\.sidebar \.boring-needs-lane:not\(:empty\)\s*\+\s*\.boring-needs-proj::before\s*\{\s*content:\s*"\\00a0·\\00a0";\s*\}/);
});


test("Normal opens Decide attention through the shared split-aware agent opener", () => {
  const source = srcOf("BoringAde.tsx");
  // One Decide replaces the inline BoringInbox attention prop with BoringDecisionDesk's onOpenNeedsRow + doneSlot wiring.
  assert.match(source, /<BoringDecisionDesk[\s\S]*?doneSlot=\{<BoringInbox[^>]*onOpen=\{openNeedsYou\}[^>]*showEveryRow doneOnly \/>\}/);
  assert.match(source, /<BoringDecisionDesk[\s\S]*?onOpenNeedsRow=\{openNeedsYou\}[\s\S]*?onOpenAgent=\{openAgentIn\}/);
  assert.match(source, /const openNeedsYou = \(row: NeedsYouRow\) => openAgentIn\(row.view, row.item.id\)/);
  assert.match(srcOf("BoringDecisionDesk.tsx"), /onOpenNeedsRow \? openNeedsYouRow\(row, onOpenNeedsRow\) : onOpenAgent\?\.\(row\.view, row\.item\.agent\.id\)/);
});
