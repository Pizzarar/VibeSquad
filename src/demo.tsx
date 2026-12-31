// Fixed cast for ?demo (art review and screenshots without a live daemon) and the
// ?cast=1 cast sheet. Nothing here talks to Paseo.
import { SOFT_FLAG_REASON } from "../server/token-flag-text.mjs";
import { DEEPSEEK_CHEAP_MODEL, DEEPSEEK_TOP_MODEL, GEMINI_TOP_MODEL } from "../server/model-ids.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { ANTIGRAVITY_PROVIDER_ID, CODEX_LISTED_FALLBACK, MODEL_FAMILIES, modelIdByKey, PROVIDER_IDS, PROVIDERS } from "../server/provider-registry.mjs";
import type { PaseoAgent } from "./agentTypes";
import { AGENT_TYPE_NAME, type AgentType } from "./teams";
import { Avatar, providerSpec } from "./pixel";
import { isDemoFloorSupervision } from "./demoFlag";
import { demoFloorSupervisionAgents } from "./floorSupervisionDemo";

const VS = "/path/to/vibesquad";
const WT = "/path/to/.paseo/worktrees/2eokl1my/";
const EFI = "/path/to/main-project";

const MODELS = {
  opus: [PROVIDERS.claude.id, modelIdByKey("CLAUDE_OPUS_MODEL")],
  sonnet: [PROVIDERS.claude.id, modelIdByKey("CLAUDE_SONNET_MODEL")],
  neon: [ANTIGRAVITY_PROVIDER_ID, GEMINI_TOP_MODEL],
  dsp: [PROVIDERS.opencode.id, DEEPSEEK_TOP_MODEL],
  dsf: [PROVIDERS.opencode.id, DEEPSEEK_CHEAP_MODEL],
  gpt: [PROVIDERS.codex.id, CODEX_LISTED_FALLBACK[0]],
  cursor: ["cursor", "cursor-fast"],
  copilot: ["copilot", "gpt-5"],
  codewhale: ["codewhale", "deepseek-v4"],
  pi: ["pi", "pi-coder"],
  aider: ["aider", "sonnet"],
} satisfies Record<string, [string, string]>;

type Spec = {
  id: string;
  who: keyof typeof MODELS;
  title: string;
  status?: string;
  labels?: Record<string, string>;
  used?: number;
  cwd?: string;
  ago?: number;
  extra?: Record<string, unknown>;
};

function agent(s: Spec): PaseoAgent {
  const [provider, model] = MODELS[s.who];
  return {
    id: s.id,
    provider,
    model,
    title: s.title,
    status: s.status ?? "idle",
    cwd: s.cwd ?? VS,
    labels: s.labels ?? {},
    updatedAt: new Date(Date.now() - (s.ago ?? 3) * 60_000).toISOString(),
    lastUsage: s.used ? { contextWindowUsedTokens: s.used, contextWindowMaxTokens: 1_000_000 } : undefined,
    // Sample session options let the demo exercise both composer controls.
    thinkingOptions: ["low", "medium", "high"].map(id => ({ id, label: id })),
    pendingPermissions: [],
    requiresAttention: false,
    // R5-3: every fixture carries the server field (null = no tool in flight), like the runner; `extra` overrides it.
    openToolSince: null,
    openToolName: null,
    openToolTimeoutMs: null,
    ...s.extra,
  } as unknown as PaseoAgent;
}

const vs = (extra: Record<string, string> = {}) => ({ team: "vibesquad", lead: "vibesquad", ...extra });

export const DEMO_LEAD_ID = "demo-lead-vs";
export const DEMO_AGY_IDLE = "demo-agy-idle";
export const DEMO_AGY_ERR = "demo-agy-err";
export const DEMO_AGY_HUNG = "demo-art-g";

const CAST: Spec[] = [
  { id: DEMO_LEAD_ID, who: "neon", title: "★ VIBESQUAD ord1", status: "running", labels: vs({ role: "lead", "vs.parent": "demo-old-2", "paseo.parent-agent-id": "demo-old-2" }), used: 134_000, ago: 0 },
  { id: "demo-bs-vs", who: "opus", title: "Brainstorm · neon-noir cast", labels: vs({ role: "brainstorm" }), used: (typeof location === "undefined" ? 0 : Number(new URLSearchParams(location.search).get("bsUsed"))) || 62_000, ago: 12 },
  { id: "demo-old-1", who: "opus", title: "(old) ★ LEAD · VIBESQUAD v0", status: "closed", labels: vs({ role: "old-lead" }), used: 128_000, ago: 300 },
  { id: "demo-old-2", who: "neon", title: "(old) ★ LEAD · VIBESQUAD art round A", status: "closed", labels: vs({ role: "old-lead" }), used: 131_000, ago: 140 },
  { id: "demo-art-o", who: "opus", title: "Art Painter · neon-noir", status: "running", labels: vs({ role: "worker", task: "art", job: "neon-noir", profile: "Art Painter", "vs.parent": DEMO_LEAD_ID }), used: 88_000, cwd: WT + "vibesquad-neon-opus", ago: 0 },
  { id: "demo-art-g", who: "neon", title: "Art Director · neon-noir", status: "running", labels: vs({ role: "worker", job: "art", profile: "Art Director", "vs.parent": DEMO_LEAD_ID }), used: 41_000, cwd: WT + "vibesquad-neon-gemini", ago: 12, extra: { openToolSince: Date.now() - 7 * 60_000, openToolName: "run_command", openToolTimeoutMs: null } }, // R4-1: quiet 12m but the server reports a tool in flight (under the 60m ceiling): not stalled, before or after its timeline loads
  { id: "demo-impl-1", who: "dsf", title: "Implement - drawer crash", status: "running", labels: vs({ role: "worker", "vs.parent": DEMO_LEAD_ID }), used: 245_000, ago: 2 },
  { id: "demo-impl-2", who: "neon", title: "Implement - team actions", status: "running", labels: vs({ role: "worker", profile: "implement", "vs.route": "route:implement mid why=failover", "vs.parent": "demo-art-o" }), used: 37_000, ago: 4 },
  { id: "demo-mech", who: "gpt", title: "Mechanical - rename sweep", status: "running", labels: vs({ role: "worker", "vs.parent": "demo-impl-2" }), used: 21_000, ago: 14, extra: { openToolSince: null, openToolName: null, openToolTimeoutMs: null } }, // R4-1: quiet 14m, server says no tool: stalled in Needs you
  { id: "demo-rev", who: "sonnet", title: "Review · drawer", labels: vs({ role: "worker", "needs-you": "pick", "needs-you-reason": "pick option A or B", "vs.parent": DEMO_LEAD_ID }), used: 74_000, ago: 9 },
  {
    id: "demo-aud", who: "neon", title: "Audit - token scout", status: "running", labels: vs({ role: "worker" }), used: 186_000, ago: 5,
    extra: { openToolName: "Bash", pendingPermissions: [{ id: "p1", name: "Bash", title: "Bash: rg --stats", description: "Count tokens per handoff" }] },
  },
  { id: "demo-attached", who: "opus", title: "Implement - legacy hook", status: "running", labels: vs({ role: "worker", "vs.parent": "demo-old-2" }), used: 28_000, ago: 3 },
  { id: DEMO_AGY_IDLE, who: "neon", title: "Mechanical - doc sweep (Gemini)", labels: vs({ role: "worker" }), used: 58_000, ago: 3 },
  { id: DEMO_AGY_ERR, who: "neon", title: "Review · retry", status: "error", labels: vs({ role: "worker" }), used: 66_000, ago: 2, extra: { lastError: 'Post "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent": EOF' } },
  { id: "demo-spec", who: "opus", title: "Spec - step 6 server plugin", labels: vs({ role: "worker" }), used: 55_000, ago: 25 },
  { id: "demo-unk", who: "dsf", title: "helper", labels: vs(), used: 9_000, ago: 40 },
  { id: "demo-rev-2", who: "neon", title: "Review · art", status: "closed", labels: vs({ role: "worker", "vs.parent": DEMO_LEAD_ID }), used: 92_000, ago: 200 },
  // One worker per provider row so ?demo=1 shows all 8 dedicated icons plus the generic fallback.
  { id: "demo-prov-cursor", who: "cursor", title: "Implement - settings", status: "running", labels: vs({ role: "worker", "vs.parent": DEMO_LEAD_ID }), used: 30_000, ago: 3 },
  { id: "demo-prov-copilot", who: "copilot", title: "Review · diff", labels: vs({ role: "worker", "vs.parent": DEMO_LEAD_ID }), used: 26_000, ago: 5 },
  { id: "demo-prov-codewhale", who: "codewhale", title: "Audit - CodeWhale · logs", status: "running", labels: vs({ role: "worker", "vs.parent": DEMO_LEAD_ID }), used: 44_000, ago: 4 },
  { id: "demo-prov-pi", who: "pi", title: "Mechanical - Pi · rename", labels: vs({ role: "worker", "vs.parent": DEMO_LEAD_ID }), used: 12_000, ago: 6 },
  { id: "demo-prov-opencode", who: "dsp", title: "Implement - OpenCode · hooks", status: "running", labels: vs({ role: "worker", "vs.parent": DEMO_LEAD_ID }), used: 52_000, ago: 2 },
  { id: "demo-prov-aider", who: "aider", title: "Implement - Aider · generic", labels: vs({ role: "worker", "vs.parent": DEMO_LEAD_ID }), used: 18_000, ago: 7 },
  // Other teams, so the sidebar has several bosses.
  { id: "demo-lead-efi", who: "opus", title: "★ MAIN GAME ord75", status: "running", labels: { team: "efi", lane: "main-game", role: "lead", ord: "75", "needs-you": "merge", "needs-you-reason": `${SOFT_FLAG_REASON}, then approve the save-format merge` }, used: 97_000, cwd: EFI },
  { id: "demo-lead-efi-dup", who: "sonnet", title: "★ MAIN GAME ord74", labels: { team: "efi", lane: "main-game", role: "lead", ord: "74" }, used: 90_000, cwd: EFI, ago: 30 },
  { id: "demo-bs-efi-1", who: "opus", title: "Brainstorm · Main game · OpenRouter pipeline critique", labels: { team: "efi", lane: "main-game", role: "brainstorm", topic: "OpenRouter pipeline critique" }, cwd: EFI, ago: 20 },
  { id: "demo-bs-efi-2", who: "neon", title: "Brainstorm · Main game · site polish", labels: { team: "efi", lane: "main-game", role: "brainstorm", topic: "site polish" }, cwd: EFI, ago: 40 },
  { id: "demo-lead-ui", who: "dsf", title: "★ UI LAB ord3", labels: { team: "efi", lane: "ui-lab", role: "lead", ord: "3" }, used: 45_000, cwd: EFI },
  { id: "demo-lead-pl", who: "gpt", title: "★ LEAD · Plugins", labels: { team: "plugins", lead: "plugins", role: "lead" }, used: 30_000, extra: { requiresAttention: true, attentionReason: "finished" }, cwd: "/path/to/paseo-agent-board" },
  { id: "demo-lead-site", who: "sonnet", title: "★ LEAD · Site polish", labels: { team: "site", lead: "site-polish", role: "lead" }, used: 12_000, cwd: "/path/to/example-site" },
];

// More VibeSquad teams (lanes) so the floor pager has 3+ teams: 5 teams at 2 per floor = 3 floors (the last half empty) for the lift < > to page.
CAST.push(
  { id: "demo-lead-ui-bois", who: "sonnet", title: "★ UI BOIS ord9", labels: vs({ role: "lead", lane: "ui-bois", ord: "9" }), used: 52_000, ago: 2 },
  { id: "demo-impl-ui-bois", who: "opus", title: "Implement - overlap guard", status: "running", labels: vs({ role: "worker", lane: "ui-bois", "vs.parent": "demo-lead-ui-bois" }), used: 31_000, ago: 3 },
  { id: "demo-lead-art-dir", who: "neon", title: "★ ART DIRECTION ord4", labels: vs({ role: "lead", lane: "art-direction", ord: "4" }), used: 70_000, ago: 8 },
  { id: "demo-lead-runner", who: "gpt", title: "★ RUNNER PILOT ord2", labels: vs({ role: "lead", lane: "runner-pilot", ord: "2" }), used: 20_000, ago: 12 },
  { id: "demo-lead-wiki", who: "opus", title: "★ WIKI ord1", labels: vs({ role: "lead", lane: "wiki", ord: "1" }), used: 15_000, ago: 15 },
);

// ?riff=1: a live RiffBot + Overlord on the VibeSquad hub lane (lane label "riffbot"), so the Sky page can open Riff's chat,
// slam him into the Overlord and land the takeover. Also a needs-you Bug Runner so the Boring Desk's three tiles have states.
// Off by default: the plain demo's hub is idle ("Spin Up RiffBot").
if (typeof location !== "undefined" && new URLSearchParams(location.search).has("riff")) {
  const geminiModels = ["gemini-4-neon", "gemini-4-carbon", "gemini-helium", "gemini-4-hydrogen"].flatMap(base =>
    (base === "gemini-4-carbon" ? ["low", "medium", "high"] : ["low", "medium", "high", "xhigh"])
      .map(effort => `${base}-${effort}`));
  CAST.push(
    { id: "demo-hub-riff", who: "opus", title: "RiffBot · VibeSquad hub", status: "running", labels: vs({ role: "brainstorm", lane: "riffbot" }), used: 40_000, ago: 1 },
    { id: "demo-hub-overlord", who: "neon", title: "★ OVERLORD · VibeSquad hub", status: "running", labels: vs({ role: "lead", lane: "riffbot" }), used: 60_000, ago: 1,
      extra: { offered: { models: geminiModels } } },
    { id: "demo-bugs", who: "neon", title: "Bug Runner · triage", labels: vs({ role: "brainstorm", lane: "bug-chaser", "needs-you": "pick", "needs-you-reason": "Pick the batch to sweep" }), used: 12_000, ago: 2 },
  );
}

// ?shortrole=1: one Needs-you row with a short role name ("Overlord" 8 chars, "Lead 37": the sidebar row where a hover menu ellipsized the name), for the ui:overlap sidebar-needs-hover probe. Off by default.
if (typeof location !== "undefined" && new URLSearchParams(location.search).has("shortrole")) {
  CAST.push({ id: "demo-short-overlord", who: "neon", title: "Overlord", status: "running", labels: vs({ role: "worker", "needs-you": "pick", "needs-you-reason": "pick option A or B" }), used: 30_000, ago: 3 });
  CAST.push({ id: "demo-short-lead37", who: "opus", title: "Lead 37", status: "running", labels: vs({ role: "worker", "needs-you": "pick", "needs-you-reason": "pick option A or B" }), used: 30_000, ago: 4 }); // 50px of text: 1px short of the 49px it got at 1280 (live scout)
}

// ?crowd=1: a populated floor for art review (every desk of the UI Bois team seated + one overflow blip, plus partly filled neighbours),
// so desk placement, lead/Buddy seats and the lift can be checked on a real crowd. Off by default.
export const DEMO_CROWD_LANES: { lane: string; lead: string; workers: number; buddy?: boolean }[] = [
  { lane: "ui-bois", lead: "demo-lead-ui-bois", workers: 12, buddy: true },
  { lane: "art-direction", lead: "demo-lead-art-dir", workers: 6, buddy: true },
  { lane: "runner-pilot", lead: "demo-lead-runner", workers: 3 },
  { lane: "wiki", lead: "demo-lead-wiki", workers: 4, buddy: true },
];
const CROWD_KINDS: [Spec["who"], string][] = [["opus", "Implement"], ["neon", "Review"], ["gpt", "Mechanical"], ["sonnet", "Audit"], ["dsf", "Implement"], ["dsp", "Review"]];
export function demoCrowd(): Spec[] {
  const out: Spec[] = [];
  for (const c of DEMO_CROWD_LANES) {
    if (c.buddy) out.push({ id: `demo-crowd-${c.lane}-bs`, who: "opus", title: `Brainstorm · ${c.lane}`, status: "running", labels: vs({ role: "brainstorm", lane: c.lane }), ago: 2 });
    for (let i = 0; i < c.workers; i++) {
      const [who, kind] = CROWD_KINDS[i % CROWD_KINDS.length];
      const needs: Record<string, string> = i % 5 === 3 ? { "needs-you": "pick", "needs-you-reason": "pick option A or B" } : {};
      out.push({ id: `demo-crowd-${c.lane}-${i}`, who, title: `${kind} - ${c.lane} task ${i + 1}`, status: "running", labels: vs({ role: "worker", lane: c.lane, "vs.parent": c.lead, ...needs }), used: 20_000 + i * 3_000, ago: 40 - i });
    }
  }
  return out;
}
if (typeof location !== "undefined" && new URLSearchParams(location.search).has("crowd")) CAST.push(...demoCrowd());

const ARCHIVED: Spec[] = [
  { id: "demo-arc-1", who: "opus", title: "Implement - step 1 scaffold", status: "closed", labels: vs({ role: "worker" }), used: 90_000, ago: 3000, extra: { archivedAt: new Date(Date.now() - 2 * 86_400_000).toISOString() } },
  { id: "demo-arc-2", who: "neon", title: "Audit - token usage", status: "closed", labels: vs({ role: "worker" }), used: 120_000, ago: 4000, extra: { archivedAt: new Date(Date.now() - 5 * 3_600_000).toISOString() } },
  { id: "demo-arc-3", who: "gpt", title: "Mechanical - lint sweep", status: "closed", labels: { team: "efi", role: "worker" }, used: 15_000, ago: 5000, extra: { archivedAt: new Date(Date.now() - 9 * 86_400_000).toISOString() } },
];

export function demoArchived(): Map<string, PaseoAgent> {
  return new Map(ARCHIVED.map((s) => [s.id, agent(s)]));
}

const day = 86_400_000;
const ws = (id: string, name: string, kind: string, dir: string, o: Record<string, unknown> = {}) => ({
  id,
  name,
  workspaceKind: kind,
  workspaceDirectory: dir,
  projectRootPath: dir,
  projectDisplayName: "VibeSquad",
  status: "done",
  activityAt: new Date(Date.now() - 0.2 * day).toISOString(),
  ...o,
});
const git = (branch: string, o: Record<string, unknown> = {}) => ({ currentBranch: branch, isPaseoOwnedWorktree: true, isDirty: false, aheadBehind: { ahead: 0, behind: 0 }, ...o });

export function demoWorkspaces(): Map<string, unknown> {
  const list = [
    ws("w1", "main", "local_checkout", VS, { gitRuntime: git("main", { isPaseoOwnedWorktree: false }) }),
    ws("w2", "vibesquad-neon-opus", "worktree", WT + "vibesquad-neon-opus", { gitRuntime: git("art-neon-opus", { isDirty: true }) }),
    ws("w3", "vibesquad-neon-gemini", "worktree", WT + "vibesquad-neon-gemini", { gitRuntime: git("art-neon-gemini") }),
    ws("w4", "vibesquad-art-gemini", "worktree", WT + "vibesquad-art-gemini", { activityAt: new Date(Date.now() - 6 * day).toISOString(), gitRuntime: git("vibesquad-art-gemini") }),
    ws("w5", "vibesquad-art-duet-opus", "worktree", WT + "vibesquad-art-duet-opus", { activityAt: new Date(Date.now() - 9 * day).toISOString(), gitRuntime: git("art-duet-opus") }),
    ws("w6", "vibesquad-old-spike", "worktree", WT + "vibesquad-old-spike", { activityAt: new Date(Date.now() - 12 * day).toISOString(), gitRuntime: git("old-spike", { aheadBehind: { ahead: 3, behind: 0 } }) }),
    ws("w7", "efi-ui-lab", "worktree", WT + "efi-ui-lab", { activityAt: new Date(Date.now() - 4 * day).toISOString(), gitRuntime: git("ui-lab", { isDirty: true }), githubRuntime: { pullRequest: { url: "#", title: "UI lab", state: "OPEN", baseRefName: "main", headRefName: "ui-lab", isMerged: false } } }),
  ];
  return new Map(list.map((w) => [w.id, w]));
}

// ?calm=1: the cast without anyone asking for the owner (no needs-you label, permission, error or stall), so the 0-ask state can be tried and tested.
const CALM_DROP = new Set(["demo-rev", "demo-aud", DEMO_AGY_ERR, "demo-mech", "demo-bugs"]);

export function demoAgents(): Map<string, PaseoAgent> {
  // ?idle=1 (screenshot variant): no agent is running, so the Squad reads genuinely idle
  // (data-squad-state="idle", Working-now card shows the open agent's idle state). Closed/error stay.
  const idleCast = typeof location !== "undefined" && new URLSearchParams(location.search).has("idle");
  const calm = typeof location !== "undefined" && new URLSearchParams(location.search).has("calm");
  const list = CAST.filter((s) => !calm || !CALM_DROP.has(s.id)).map((s) => agent(idleCast && s.status === "running" ? { ...s, status: "idle" } : s));
  if (isDemoFloorSupervision()) list.push(...demoFloorSupervisionAgents());
  return new Map(list.map((a) => [a.id, a]));
}

const minsAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

// Antigravity hardening fixtures, keyed by demo agent id.
function agyTimeline(agentId: string): { item: unknown; timestamp: string }[] {
  if (agentId === DEMO_AGY_HUNG)
    return [
      { item: { type: "user_message", text: "Build the neon-noir portraits from the shared brief." }, timestamp: minsAgo(30) },
      { item: { type: "assistant_message", text: "I cannot read /path/to/Downloads/ref-sheet.png because it is outside the workspace. Please copy the file into the workspace." }, timestamp: minsAgo(20) },
      { item: { type: "tool_call", name: "SendMessage", status: "completed", detail: { type: "plain", label: "report to lead" } }, timestamp: minsAgo(12) },
      { item: { type: "tool_call", name: "run_command", status: "running", callId: "c1", detail: { type: "shell", command: 'node build.mjs --watch "palette"' } }, timestamp: minsAgo(7) },
    ];
  if (agentId === DEMO_AGY_IDLE)
    return [
      { item: { type: "user_message", text: "Sweep the docs for stale step numbers." }, timestamp: minsAgo(8) },
      { item: { type: "assistant_message", text: "Found 14 stale references. Now I'll run the rename script and check the diff." }, timestamp: minsAgo(4) },
    ];
  if (agentId === DEMO_AGY_ERR)
    return [{ item: { type: "user_message", text: "Review the drawer diff." }, timestamp: minsAgo(5) }];
  return [];
}

export function demoTimeline(agentId: string): { item: unknown; seqStart: number; timestamp?: string }[] {
  const agy = agyTimeline(agentId);
  if (agy.length) return agy.map((e, i) => ({ ...e, seqStart: i }));
  const items = [
    { type: "user_message", text: "Run the neon-noir Painter + Director loop. Painter renders a 2x gallery PNG of up to 3 sprites and overwrites it each round. Director critiques the current gallery against the brief." },
    { type: "assistant_message", text: "Dispatching Art Painter and Art Director. Painter draws and renders the gallery; Director judges the PNG and returns numbered fixes." },
    { type: "tool_call", name: "Grep", status: "completed", detail: { query: "palette" } },
    { type: "tool_call", name: "PowerShell", status: "completed", detail: { type: "shell", command: "node scripts/check-cast.mjs" } },
    { type: "tool_call", name: "Edit", status: "completed", durationMs: 420, detail: { filePath: "src/pixel.tsx", unifiedDiff: ["@@ -10,3 +10,5 @@", "-const a = 1;", "+const a = 2;", "+const b = 3;", " ctx"].join("\n") } },
    { type: "tool_call", name: "create_agent", status: "completed", detail: { type: "plain", label: "Art Painter · neon-noir" } },
    { type: "tool_call", name: "create_agent", status: "completed", detail: { type: "plain", label: "Art Director · neon-noir" } },
    { type: "tool_call", name: "PowerShell", status: "failed", durationMs: 3100, detail: { type: "shell", command: "npx tsc --noEmit", exitCode: 2, output: Array.from({ length: 20 }, (_, i) => "src/pixel.tsx(" + (i + 1) + ",1): error TS2304: Cannot find name x" + i).join("\n") } },
    { type: "tool_call", name: "Agent", status: "running", detail: { type: "sub_agent", subAgentType: "Explore", description: "check handoff budget numbers" } },
    { type: "todo", items: [{ text: "Duet builds", status: "in_progress" }, { text: "Cross-critique", status: "pending" }, { text: "Show user 2 options", status: "pending" }] },
    { type: "tool_call", name: "Bash", status: "running", detail: { type: "shell", command: "vs who lead" } },
    // Context-ref fixtures (PLAN_CONTEXT_REFS R1): msg:-1 resolves to the dispatch line above, msg:-20
    // is older than the loaded history, idea-729 is a parked card, idea-999 is unknown.
    { type: "assistant_message", text: "Rechecking `msg:-1` above." },
    { type: "assistant_message", text: "That's `idea-729`; `idea-999` is gone." },
    { type: "assistant_message", text: "`msg:-20` predates the loaded history." },
  ];
  // @desk A3 fixtures (`?demo&a3fixture`): fake prop ids only, never a real proposal.
  if (typeof location !== "undefined" && new URLSearchParams(location.search).has("a3fixture")) {
    const f = (lang: string, body: string) => "```" + lang + "\n" + body + "\n```";
    items.push(
      { type: "assistant_message", text: `Ready for you.\n\n${f("vs:promise", "proposal: prop-a3000001\nlane: studio-scheduler")}` },
      { type: "assistant_message", text: "Please approve prop-a3000002 when you can, and also prop-a3000004." },
      { type: "assistant_message", text: "Second mention of prop-a3000002. Don’t apply prop-a300000c." },
      { type: "assistant_message", text: `Next step.\n\n${f("vs:decision", "summary: prop-a3000003 is waiting on you.\ndo: Hold the merge\nalt: Apply prop-a3000003\nalt: Don't apply prop-a3000006 yet")}` },
      { type: "assistant_message", text: `Lane check.\n\n${f("vs:promise", "proposal: prop-a3000005\nlane: some-other-lane")}\n\n${f("vs:promise", "proposal: prop-a3000005")}` },
      // Rework 3: a second decision whose other option names a different proposal (no slot for it), and a question card.
      { type: "assistant_message", text: `Then this.\n\n${f("vs:decision", "summary: Second fixture choice.\ndo: Keep waiting\nalt: Apply prop-a3000007\nalt: Apply prop-a3000008 instead\nalt: Don\u2019t apply prop-a3000009 yet")}` },
      { type: "assistant_message", text: `One question.\n\n${f("vs:decision", "kind: answer\nsummary: Which fixture colour do you want?")}` },
      // Rework 4: a decision and a vs:promise fence for the SAME proposal in one message. The fence holds the card; the option must still reach it.
      { type: "assistant_message", text: `Repeated fence.\n\n${f("vs:promise", "proposal: prop-a3000001")}` },
      // Newest message, so it is also the pinned decision above the chat. prop-a300000b has no card anywhere.
      { type: "assistant_message", text: `Both at once.\n\n${f("vs:decision", "summary: Fence and decision fixture.\ndo: Keep the old plan\nalt: Apply prop-a300000a\nalt: Skip review and apply prop-a300000b\nalt: Don’t apply prop-a300000b")}\n\n${f("vs:promise", "proposal: prop-a300000a")}` },
    );
  }
  return agentId ? items.map((item, i) => ({ item, seqStart: i, timestamp: new Date(Date.now() - (items.length - i) * 7 * 60_000).toISOString() })) : [];
}

export function demoProviderUsage() {
  return [
    { provider: PROVIDERS.claude.id, account: "you@max", usedPct: 62, resetAt: new Date(Date.now() + 3 * 3_600_000).toISOString() },
    { provider: ANTIGRAVITY_PROVIDER_ID, account: "ultra", usedPct: 91 },
    { provider: PROVIDERS.codex.id, account: "plus", usedPct: 28 },
  ];
}

export type FeedEntry = { ts: string; agent: string; lane: string; type: string; text: string; refs?: string[] };

export function demoLog(): FeedEntry[] {
  const e = (m: number, agent: string, lane: string, type: string, text: string, refs: string[] = []): FeedEntry => ({ ts: minsAgo(m), agent, lane, type, text, refs });
  return [
    e(3, "you", "", "you", "Ship step 5B + 6U3 together, then pause for my review before any upstream filing."),
    e(6, "★ LEAD · VIBESQUAD ord1", "vibesquad", "metric", "first-dispatch context: 71k tokens (baseline 80k)"),
    e(14, "Pre-check", "vibesquad", "done", "PASS step4 team actions: build green, 3 files touched", ["docs/reports/step4.md"]),
    e(22, "★ LEAD · VIBESQUAD ord1", "vibesquad", "decision", "Successor spawns use the packet path, not a pasted summary.", ["docs/PLAN_STEP6_7_EFFICIENCY.md"]),
    e(41, "Implement", "vibesquad", "blocker", "Atlassian MCP needs auth; skipping Jira links."),
    e(55, "★ LEAD · VIBESQUAD ord1", "vibesquad", "needs-you", "Pick option A or B for the lead portrait pass."),
    e(90, "(old) VIBESQUAD ord0", "vibesquad", "handoff", "packet-vibesquad.md written; 3 workers still attached.", ["packet-vibesquad.md"]),
  ];
}

// ---- cast sheet ---------------------------------------------------------------

const TYPES = Object.keys(AGENT_TYPE_NAME) as AgentType[];
const SHEET_PROVIDERS = [
  ...PROVIDER_IDS,
  ...[MODELS.cursor, MODELS.copilot, MODELS.codewhale, MODELS.pi, MODELS.aider].map(([provider]) => provider),
];

export function SpriteSheet() {
  return (
    <main className="sheet">
      <h1>VibeSquad cast · neon-noir</h1>
      <div className="sheet-grid" style={{ gridTemplateColumns: `170px repeat(${SHEET_PROVIDERS.length}, 96px) 1fr` }}>
        <div />
        {SHEET_PROVIDERS.map((p) => {
          const spec = providerSpec(p);
          return (
            <div key={p} className="sheet-head" style={{ color: spec.color }}>
              {spec.symbol} {spec.name}
            </div>
          );
        })}
        <div className="sheet-head">same role + provider, different seeds</div>
        {TYPES.map((t) => (
          <Row key={t} t={t} />
        ))}
      </div>
    </main>
  );
}

function Row({ t }: { t: AgentType }) {
  return (
    <>
      <div className="sheet-name">{AGENT_TYPE_NAME[t]}</div>
      {SHEET_PROVIDERS.map((p) => (
        <div key={p}>
          <Avatar id={`sheet-${t}-${p}`} provider={p} agentType={t} size={84} />
        </div>
      ))}
      <div className="sheet-vars">
        {[1, 2, 3, 4, 5].map((i) => (
          <Avatar key={i} id={`var-${t}-${i}`} provider={PROVIDERS.claude.id} agentType={t} size={56} />
        ))}
      </div>
    </>
  );
}

// ---- ?five-leads=1: the project leads, one per provider at exact sidebar size ------------------------

const FIVE_LEADS: { id: string; provider: string; lane: string }[] = [
  { id: "demo-lead-efi", provider: PROVIDERS.claude.id, lane: MODEL_FAMILIES.claude.label },
  { id: "demo-lead-pl", provider: PROVIDERS.codex.id, lane: PROVIDERS.codex.label },
  { id: DEMO_LEAD_ID, provider: ANTIGRAVITY_PROVIDER_ID, lane: MODEL_FAMILIES.gemini.label },
  { id: "demo-lead-ui", provider: PROVIDERS.opencode.id, lane: PROVIDERS.opencode.label },
  { id: "demo-lead-cursor", provider: "cursor", lane: "Cursor" },
  { id: "demo-lead-copilot", provider: "copilot", lane: "Copilot" },
  { id: "demo-lead-codewhale", provider: "codewhale", lane: "CodeWhale" },
  { id: "demo-lead-pi", provider: "pi", lane: "Pi" },
  { id: "demo-lead-aider", provider: "aider", lane: "Aider" },
];

/** Top row: no labels, 28x28 like the sidebar. Second row: the same leads with lane names. */
export function FiveLeads() {
  return (
    <main className="sheet five-leads">
      <div className="five-row">
        {FIVE_LEADS.map((l, i) => (
          <Avatar key={l.id} id={l.id} provider={l.provider} agentType="lead" variant={i} size={32} />
        ))}
      </div>
      <div className="five-row labelled">
        {FIVE_LEADS.map((l, i) => (
          <div key={l.id} className="five-cell">
            <Avatar id={l.id} provider={l.provider} agentType="lead" variant={i} size={32} />
            <span>{l.lane}</span>
          </div>
        ))}
      </div>
      <div className="five-row labelled big">
        {FIVE_LEADS.map((l, i) => (
          <div key={l.id} className="five-cell">
            <Avatar id={l.id} provider={l.provider} agentType="lead" variant={i} size={112} />
            <span>{l.lane}</span>
          </div>
        ))}
      </div>
    </main>
  );
}

// ?lanes=N: N extra idle VibeSquad lead lanes (no event for hours) so the Decision Desk status strip can be checked at a real lane count
// (UX R37 M2: the quiet-lane fold and the 1920x1080 above-the-fold e2e). Off by default.
if (typeof location !== "undefined") {
  const n = Math.min(60, Math.max(0, Number(new URLSearchParams(location.search).get("lanes")) || 0));
  for (let i = 0; i < n; i++) CAST.push({ id: `demo-lead-lane-${i + 1}`, who: "sonnet", title: `★ LANE ${i + 1} ord${i + 1}`, labels: vs({ role: "lead", lane: `lane-${i + 1}`, ord: String(i + 1) }), used: 10_000, ago: 300 + i });
}
