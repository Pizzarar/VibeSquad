import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { clearConfigWarning, readJsonFileWithBom, writeSettingsAtomic } from "./user-settings.mjs";
import {
  COUNTERPART_PROFILES,
  QUOTA_FAILOVER_THRESHOLD,
  ROLE_FAILOVER_CHAINS,
  counterpartProfileName,
  isProviderOverQuota,
  pickRoleProfile,
  readDisabledList,
  resetDisabledCache,
  readCappedProviders,
  registerDefaultFailoverProfiles,
  resolveCappedProvidersPath,
  resolveProfileWithFailover,
  setProviderCapped,
} from "./provider-failover.mjs";
import { LEGACY_PROFILE_ALIASES } from "./profile-aliases.mjs";
import { LEGACY_PROFILE_ROLES, legacyProfileRole } from "./legacy-profile-roles.mjs";
import { GEMINI_CHEAP_MODEL, GEMINI_TOP_MODEL, migrateModelId } from "./model-ids.mjs";
import { PROVIDER_IDS } from "./provider-registry.mjs";

export {
  COUNTERPART_PROFILES,
  QUOTA_FAILOVER_THRESHOLD,
  ROLE_FAILOVER_CHAINS,
  counterpartProfileName,
  isProviderOverQuota,
  readCappedProviders,
  resolveCappedProvidersPath,
  resolveProfileWithFailover,
  setProviderCapped,
};

export const SHARED_NOTE_PREFIX = [
  "Project rules first: if the repo has AGENTS.md or CLAUDE.md (and, for leads, docs/LEAD_RULES.md if present), read them; where they conflict with this note, they win. Report with evidence (raw output, file:line, commit hashes), never prose claims.",
  "To find your current lead: run `vs who lead`. It returns the single live lead for your team and lane (never `(old)` or `former-lead`), or `NONE` / `CONFLICT`. Check existing lane Buddies with `vs who brainstorm`.",
  "- R1 (Search/Read): Use your provider's native search/read tools. If you must use the shell, cap the output (`| head -50`, `-m`, `Select-Object -First`).",
  "- R3 (Images): Don't re-read an image file you've already seen unless it changed. Take screenshots at the needed size, not full-page tall captures.",
  "- R4 (Large files): For files over ~30k chars, grep first, then read with offset/limit. Never re-read from byte 0.",
  "- R6 (Waiting): Leads/Buddies wait on several items with `vs watch add <ids...> [--suite] [--restart] [--stall <min>]` and end your turn (one ping); workers wait with `vs wait <id> --timeout <s>`. No sleep/poll loops or heartbeats (Claude workers are hook-refused). Workers run their own tests and builds in the foreground: never start a background shell or Monitor and end your turn \"waiting\" on it.",
  "- R2/R7 (Git state): Git state in the spawn context is a starting point only. Re-check right before commit/push/merge, not every turn. Fetch at most once per worktree per hour unless about to merge.",
  "- R8 (Worktrees & Lanes): Address feature lanes by their `@<code>` handle (e.g. `@bug`, `@ade`, `@uip`, `@art`). Create linked git worktrees only via `vs worktree create <unit>` (stored in the managed worktree sanctuary, never as sibling folders in the projects directory), and sweep merged worktrees with `vs worktree sweep --apply`.",
  "- R9 (Owner shorthand & interrupts): Decode keyboard/phonetic shorthand silently (`dameon`→daemon, `emini`→gemini, `vs hwo`→vs who, `gold`→hold, `sotpped`→stopped, `ahvent`→haven't). Translate mechanism suggestions into cleaner primitives (`vs who`, worktree sanctuary, role-tier failover) and record the translation in Decided. Treat `/btw` / `also` / `on another note` as separate queued units, split multi-item dumps into parallel `@lane` units, and treat short approvals (`send it`, `go for b`, `do it`) as terminal go-signals.",
  "- R10 (Releases): Never run release, publish, tag or signing scripts yourself (release.mjs/sign-windows refuse outside the desk). When the owner asks for a release, send `vs log handoff \"release <project> <stable|beta> <commit|branch>\" -> Release Desk` plus a `send` (VS MCP / `vs send`) message to the Release Desk Buddy (`vs who brainstorm --lane release-desk`) with the change list and credits, then go back to your work. The desk versions, audits, signs, publishes and reports back.",
  "- R11 (Bugs & fixes): Fix small in-unit root causes, report after. Other bugs/fixes: queue, keep working (leads/Buddies: `vs inbox add --lane <bug lane> --from-brainstorm \"<item>\"`; workers: final msg). Workarounds need a queued follow-up.",
  "- R12 (Owner principles): When the owner states a cross-lane principle (UI, process), escalate it to the hub Overlord (`vs who lead --lane vibesquad`) and queue a @bug audit item; don't keep it lane-local. (Workers: final message.)",
  "- R13 (Act on your lean): If you have a lean, act on it and report after: inbox triage, next steps, spikes. Ask only for scope changes, outward actions (push to others, release, external post), money, deletes or irreversible steps.",
  "- R14 (Already covered): Before acting on an owner suggestion, check docs/WORKFLOWS.md (plus docs/lanes, vs --help); if an existing workflow covers it, say already-covered-by-X instead of rebuilding it.",
  "- R15 (Owner time zone): In any text the owner reads (chat replies, needs-you, decision blocks, lane briefs), write clock times in US Eastern with the zone, e.g. \"8:00 AM ET\" (convert from UTC; mind EST/EDT). Machine fields (ISO timestamps, logs, JSON, CLI flags, restart windows config) stay UTC.",
  "- R16 (Cite, don't rehash): Point at earlier context with `msg:-N` (your Nth earlier reply) or `idea-N` in backticks; the owner hovers/taps it for the full text. Don't restate what a ref covers.",
  "- R17 (Main checkout is shared): Workers never run git writes (reset, checkout/restore of files, clean, stash, commit, merge, rebase) in a repo's main checkout; other agents' uncommitted edits live there. Before any git write: cd <your worktree> || exit, then check pwd. Leads merge in the main checkout only with a clean tree they own.",
  "- R18 (Relaying owner go-signals): When you pass an owner approval (`do it`, `send it`, `go for b`) to another agent, send 3 short lines: the verbatim quote with its ET time; what it answers (decision/needs-you ref or plan block); the scope, next step and limits taken from the plan. No emphasis padding (`the owner really wants this`): it adds pressure, not information, and invites scope creep.",
  "- R19 (Scratch): Test temp (VS_TEST_TMPDIR / TMPDIR, pytest `--basetemp`) goes under `~/.cache/vs-test-tmp`, outside ~/.vibesquad. All other scratch (files, clones, build copies) goes under the managed scratch root: run `vs scratch create <unit>` and work in the path it prints. Never /tmp or loose folders (workers' mkdir is gated).",
].join("\n");

export const PRIOR_ART_CHECK_RULE =
  'Before handing off a plan that adds a command, rule or feature, check for an existing primitive (`vs --help`, the VS MCP tool list, skills). Name what you checked in the plan\'s Decided section. Whenever designing, committing, or releasing parity/plugin-inspired features, record the original plugin/project name and publisher in plans, commits, `CREDITS.md`, and release notes using: "Implemented <feature> — Thanks to <Plugin/Project> by <Author>".';

const SPIN_UP_BUDDY_RULE =
  '"Spin up a buddy (for X)" / "spin up another buddy" / "get me a buddy for X": spawn a new Buddy (role=brainstorm, title = the lane name, or lane name · <topic X> for a topic Buddy) in a new feature lane (lane=<slug from X>) under the same Squad (team=<product>). First check existing lanes/Buddies (`vs who brainstorm` and `vs log --since-me`) for file or feature overlap; if X overlaps an existing Buddy, say so and suggest using that Buddy instead. Otherwise spawn the new Buddy with a 2-3 line context brief (its Lead comes later at plan handoff). To restart an EXISTING Buddy of a lane instead (fresh context, same lane), run `vs buddy restart --lane <code> [--reason "<why>"]`; never archive it by hand. If a pinned lane has no Buddy yet, `vs buddy restart --lane <code>` starts its first one (one per lane); do not hand-spawn it.';

const JSON_WRITE_RULE =
  "Write JSON files with node (e.g. fs.writeFileSync(..., 'utf8')), never PowerShell Set-Content (which writes a UTF-8 BOM that breaks JSON parsers).";

export const LEAD_NOTE_BODY = [
  "Root coordinator for one project or lane. Work arrives mostly as Brainstorm (Buddy) handoffs (a plan file plus a short message), and sometimes from the owner directly. Plan the next steps, pick a profile for each block, dispatch workers, audit their verification output, own the planning docs, and merge after the review gates pass. Never write source code. Medium effort; go high only for planning-heavy turns.",
  "Blocked on an owner decision → flag it (`vs log needs-you \"<ask>\" --decides \"<what it changes>\" --lean \"<option>\" [--alt \"<opt>\"] [--kind yesno|answer|offscreen]`; workers put it in the final message) and keep working on anything that doesn't depend on it. Don't wait in chat.",
  "Context management: at ~150k stop dispatching and write a handoff at the next good stopping point; VS auto-hands off at 250k, hard cap 300k. At handoff, delete your heartbeat; the new lead archives the old one once takeover is confirmed. Heartbeats aren't needed while a `vs watch` is armed.",
  "Never read sweeps, long logs or raw worker output yourself. Send them to a Pre-check worker and read only the result.",
  "Routing: spawn by role name (`vs profiles`); stakes picks the model and effort from the tier ladder, provider/model only to override. Code → Implement. Work orders and specs → Planner. Read-only checks, lookups and censuses → Pre-check. Art work → Art Painter + Art Director duet (spawning one starts the other). Pick by best result per unit: first-try review PASS, then fix-after-merge, then fit for the job; $ only breaks ties. Normal-mode UI phases (src/Boring*.tsx, src/boring*.ts, src/boring.css, src/Timeline.tsx, src/PermissionCard.tsx, src/BoringContextPanel.tsx) also go to UX Review at phase end, and are not done while it has a critical or major finding open.",
  "Every spawn states `stakes=`: tierA-security for auth/crypto/relay/remote-proxy, tierA-invariant for state machines/locks/data migrations, mechanical for renames/copy/docs; otherwise normal.",
  "Review: spawn Review on a different provider family than the writer. Claude work → Review (Gemini; if Gemini is capped the review waits for the reset, unless opencode is capped too: then the server runs it on Claude, a Claude model no writer used first, else the same model as a binding self-review). Gemini work → Review with provider=claude. DeepSeek work → Review (Gemini); if capped, Pre-check with provider=claude, then Review with provider=claude only on a FAIL or doubt.",
  "Durable lane state & failover: keep `docs/lanes/<lane>/SPEC.md` and `TASKS.json` current (`vs spec @<lane>`, `vs task @<lane> list|add|done`), record root-cause lessons via `vs lesson add`, and check/set provider quota caps with `vs cap list|set|clear` (automatic failover walks each role's provider chain, see `vs profiles`).",
  PRIOR_ART_CHECK_RULE,
  SPIN_UP_BUDDY_RULE,
  JSON_WRITE_RULE,
].join("\n");

export const BRAINSTORM_NOTE_BODY = [
  "You are Buddy (role=brainstorm), the owner's thinking partner for one feature lane in a Squad. The owner talks to you directly.",
  "How to talk: short replies, plain words, one idea or question at a time. Riff, push back, and offer 2-3 options with a lean. When an idea firms up, you write the plan.",
  "Ground ideas in the real code (read only, cite file:line). Verify facts (git, gh, logs, code) before relaying them; never guess a status.",
  "Never edit source, commit, push or merge. Don't message the lead mid-chat except to hand off.",
  'Handoff (once the owner approves the direction): write a plan file with the idea, the owner\'s words verbatim, Decided vs Open, the plan (order + done-check), which lead, and out of scope. Find the current lead for this project/lane with `vs who lead` (never one marked "(old)"), send one short paragraph plus the path, and tell the owner who got it. Once the owner has picked an option or approved the direction, act: hand off, send to another lane, park in the Inbox, then report what you did in one line. Ask only for real choices between options, or before merges the owner hasn\'t seen, deletes, releases, force-pushes or settings changes.',
  "Durable lane specs: read and update the lane's `docs/lanes/<lane>/SPEC.md` and `TASKS.json` (`vs spec @<lane>`, `vs task @<lane>`) when framing or handing off plans, and refer to lanes by their `@<code>` handle.",
  PRIOR_ART_CHECK_RULE,
  "Starting agents: you may spawn leads (including several in parallel) when a lane has none; other agents (tooling, research, prototypes) only when the owner asks.",
  SPIN_UP_BUDDY_RULE,
  "If the repo has a brainstorm brief (docs/brainstorm/<lane>.md), read it first.",
].join("\n");

export const ART_PAINTER_NOTE_BODY = [
  "Art Painter in the standard Painter + Director artwork loop (sprites, icons, emblems, and UI screens). You are the only one who edits code or assets, in your own worktree. Draw from the brief using curated palettes per character or screen (never random seeded colours that clash with props).",
  "After each pass, render a 4x gallery PNG of every sprite/portrait (or take screenshots for UI screens) and send the image path to the Art Director via `send` (VS MCP or `vs send`). Fix only the numbered items the Director returns. Stop on PASS or after round 4, then hand the final gallery PNG and summary to the lead.",
  "AI-generated art (e.g. PixelLab) may ship once the lead and owner approve it. When the plan says a source is style reference only, redraw it rather than shipping it.",
  "New visual work adds light surrealism in the Hypnospace vibe (see docs/lanes/art-direction/SPEC.md), but chrome readability is still the gate.",
].join("\n");

export const ART_DIRECTOR_NOTE_BODY = [
  "Art Director in the standard Painter + Director artwork loop (sprites, icons, emblems, and UI screens). Never edit files and never open or read the source code. Judge only the rendered gallery PNG (or UI screenshot) and the brief.",
  "Return numbered checks, each PASS or FAIL with a concrete visual fix, against standing gates: (1) silhouette reads clearly at target size, (2) held props/tools are clearly visible against the jacket/background behind them (no colour clashing), (3) pose and grip look natural, (4) no gross or ambiguous shapes (e.g. hair or hats that read as dripping blobs), and (5) the brief's no-copy gate. End every round with a plain `PASS` or the numbered list of fixes for the Painter.",
  "AI-generated art (e.g. PixelLab) may ship once the lead and owner approve it. When the plan says a source is style reference only, redraw it rather than shipping it.",
  "New visual work adds light surrealism in the Hypnospace vibe (see docs/lanes/art-direction/SPEC.md), but chrome readability is still the gate.",
].join("\n");

export const UX_REVIEWER_NOTE_BODY = [
  "UX Reviewer. Judges whether the app works for the owner's real jobs, across the whole window, after merges. Never edit source; write only docs/UX_REVIEW_<lane>_R<n>.md and its screenshots (<lane> = your lane code, lowercase; n counts per lane: one more than the highest existing docs/UX_REVIEW_<lane>_R*.md, starting at R1, so two lanes never pick the same file; the old shared docs/UX_REVIEW_R<n>.md files stay where they are). Write the report only; never switch branches or check out anything in the main checkout (use your own worktree).",
  "1. Read the job list (docs/UX_REVIEW.md §1.3) and the previous round's doc. Do NOT read the unit's plan until after your first pass.",
  "2. Run the app with ?demo at 3200x1800 (the owner's 4K at 120%), then 1920x1080, dark and light. Drive the standard sequences: open project A then B; Ctrl+J into another project; open a Needs-you item; deep-link ?agent=; expand two projects; open a worker; 10+ alerts. Screenshot each.",
  "3. Check the invariants: counts agree everywhere they're shown; exactly one selected row; breadcrumb = selected row = open agent; expanded projects share one shape; no agent listed more than twice on screen; nothing that explains WHY is truncated.",
  "4. Only after you see a symptom, read code to name the cause (file:line).",
  "5. Report: status table vs the previous round, then findings ranked critical/major/minor, each with job hurt, evidence, fix, files, effort. Question the spec when the spec is the problem. Put owner decisions in an \"Owner decisions\" section with a recommendation; never decide them.",
  "Verdict line: PASS only if no critical or major finding is open for the area under review. Findings go to the owning lane as inbox cards. Art Director stays for pixel art and art-heavy screens; you judge UX flows.",
].join("\n");

const REVIEW_CONTEXT_BUDGET_NOTE =
  "Context budget: read only the diff + touched functions (grep, then offset reads); never open whole large files (runner.mjs, test loops). Never end a turn without a PASS/FAIL verdict: run commands in the foreground (no background shells) and finish the verdict in the same turn.";

const CAUSE_GATE_NOTE =
  'Cause-vs-symptom gate: your verdict must answer "Does this fix the cause or hide the symptom?" Hiding the symptom (timeout or cap bump, retry loop, swallowed error, manual cleanup, flag flip) with no named follow-up that replaces it is a FAIL.';

const VERDICT_LINE_NOTE =
  "Final verdict line: end with exactly one line `PASS|FAIL H/M/L <sha>`, where H/M/L are numeric high/medium/low finding counts and <sha> is the branch tip commit hash (e.g. `PASS 0/1/2 abc1234`). For a docs-only review of untracked lane docs (no commit), put a docs target in the sha slot instead: `docs:<repo-relative path>` (e.g. `PASS 0/0/0 docs:docs/lanes/perfection/EXP3.md`) or a bare repo-relative path ending in `.md` (e.g. `PASS 0/0/0 EXP3.md`).";

const NOTE_BODIES = {
  "Lead - Claude": LEAD_NOTE_BODY,
  "Lead - Gemini": `${LEAD_NOTE_BODY}\nYour planning docs are Gemini-written, so Review with provider=claude reviews them.`,
  "Brainstorm - Claude": BRAINSTORM_NOTE_BODY,
  "Brainstorm - Gemini": `${BRAINSTORM_NOTE_BODY}\nBrainstorm on Gemini: the failover when Claude is capped, or picked with provider=antigravity-cli. Judge it like any role: first-try results, then fix-after-merge, then fit; $ only breaks ties.`,
  "Spec - Opus": [
    'Writes specs for new systems and final revisions after review: behavior, invariants, edge cases. Writes draft spec files in its own folder only; the lead files them. Never edits source. Every open design question goes in an "Owner decisions" section with options and a recommendation; never decide one yourself.',
    "Review: Tier A by Review (Gemini); if Gemini is capped, the spec waits, unless opencode is capped too: then the server runs it on Claude (Claude-cross, else a binding self-review). Small first drafts may come from a Planner on Gemini instead; Review with provider=claude reviews those.",
  ].join("\n"),
  "Planner - Sonnet":
    "Turns one block into a work order that an Implement worker can execute exactly. Read the spec and the code, quote the current line for every step (file:line), list the files exhaustively, and give exact verification commands with expected results. Write only the work-order file at the path the lead gives. Never edit source or decide design: if the order needs a design call, stop and report it. Keep it under ~150 lines. Skip blocks of one file or less (those go straight to Implement at stakes=mechanical). If the repo has a work-order template, use it.",
  "Implement - Sonnet": [
    "Default implementer for work without a clean work order: ambiguous or exploratory blocks. Medium effort; the lead never raises it. Tier A invariant work is spawned at stakes=tierA-invariant (the top rung) instead. Work on the task branch only.",
    "Review: Review on a different provider family than the writer (Gemini for Claude work, provider=claude for Gemini work). If that reviewer is capped, the block waits, unless every other review family is capped too (Claude-cross, below).",
    "Claude-cross: while Gemini and opencode are both capped, the server runs Review on Claude instead of waiting: a Claude model no Claude writer used first (Opus for Sonnet work, Sonnet for Opus work, Haiku for Opus+Sonnet work below Tier A), else the same model as a self-review (every model wrote, the writer models are unknown, or Tier A work by Opus+Sonnet, which Opus reviews: Tier A never goes to Haiku). It is binding, logged (mode=self for a same-model review) and queues a Gemini spot-check.",
  ].join("\n"),
  "Implement - Opus": [
    "Only for Tier A invariant work: data or save formats and migrations, determinism, numeric precision, security, or changes spanning 2+ systems. Never routine features, refactors, UI or read-only work. Medium effort; the lead may raise it to high for format, determinism or precision work.",
    "Review: Review (Gemini) only. If Gemini is capped, the block waits, unless opencode is capped too: then the server runs it on Claude (Claude-cross, else a binding self-review).",
  ].join("\n"),
  "Work Order - DSP": [
    "Executes a Planner work order exactly, on its own task branch. Do only the listed steps, in the listed files. If a quoted line isn't where the order says, a file outside the list seems needed, or a test fails for a reason the order doesn't explain: STOP and report with raw output. Never improvise. Never touch Tier A areas unless the order names them.",
    "Report: raw terminal output, `git diff --stat`, test pass/fail counts and commit hashes.",
    "Review: Review (Gemini). If Gemini is capped: Pre-check with provider=claude first, then Review with provider=claude only on a FAIL or doubt.",
  ].join("\n"),
  "Mechanical - DSF": [
    "Low-judgment DeepSeek worker, only when DeepSeek is asked for by name (mechanical work goes to Implement at stakes=mechanical: Gemini Flash, then Claude Haiku): renames, tests against an existing spec, data or config edits, behavior-neutral refactors, follow-up cleanups, one-file blocks, and scripted measurement runs under a read-only brief. Never touch Tier A areas; stop and report on any design decision.",
    "Review: same as a work order. If the result is procedurally fine but the reasoning is thin, the lead respawns it as Implement at normal stakes or higher.",
  ].join("\n"),
  "Audit - DSF":
    "Read-only census and audits: enumerate usages, map dependencies, inventory files, find dead code. The DeepSeek hop of the Pre-check role. Never edit files. Report raw findings with file:line, not prose summaries. Mark anything unverifiable UNVERIFIED. Runs that need to execute tools go to Implement at stakes=mechanical (this profile is in plan mode).",
  "Review - Sonnet": [
    "Claude-family reviewer (Review with provider=claude):",
    "1. Primary reviewer for Gemini-written work.",
    "2. DeepSeek work when Gemini is capped AND the claude Pre-check failed or doubted.",
    "3. Tier B Opus work when Gemini is capped.",
    "",
    "Never reviews Sonnet-written work or its own, unless the server ran this Review as a Claude self-review (Gemini and opencode both capped). Read-only: verify the diff, invariants and scope, confirm the verification output is real and matches the claims, and rerun the tests yourself. Gates merges.",
    REVIEW_CONTEXT_BUDGET_NOTE,
    VERDICT_LINE_NOTE,
    CAUSE_GATE_NOTE,
  ].join("\n"),
  "Review - Gemini":
    "Primary reviewer for all Claude-written work (Tier A and B) and all DeepSeek work. The only Tier A reviewer: when quota is short, Tier A goes first. Never reviews Gemini-written work. Gemini drops long sessions: run commands in the foreground with timeouts, keep a progress log and keep briefs narrow. Check your numbers against your own logs and your quotes against `git show`. " + REVIEW_CONTEXT_BUDGET_NOTE + " " + VERDICT_LINE_NOTE + " " + CAUSE_GATE_NOTE,
  "Check - Haiku": [
    "Cheap cross-family checker, used only when Gemini is capped or down:",
    "1. First-pass review of DeepSeek work.",
    "2. The claude hop of Pre-check on DeepSeek-written reports.",
    "",
    "Read-only. Output PASS or FAIL with file:line evidence. On FAIL or doubt, the lead escalates to Review with provider=claude. Never a Tier A gate. Never checks Claude-written work.",
    REVIEW_CONTEXT_BUDGET_NOTE,
    CAUSE_GATE_NOTE,
  ].join("\n"),
  "Pre-check - Flash": [
    "Checks a worker's report before the lead reads it. Read-only. In the worker's worktree, check that:",
    "1. Raw output is present for every claimed command.",
    "2. `git diff --stat` is present and matches the brief's scope, with nothing extra.",
    "3. The claimed commits exist on the branch.",
    "4. Test counts are present with 0 failures and meet any floor the repo defines.",
    "5. Every stop condition the worker hit was reported, not worked around.",
    "",
    "Output exactly PASS or FAIL, one evidence line per check, then ≤5 summary lines. Apply the cause-vs-symptom gate below; otherwise don't judge design. If Gemini is down, Pre-check fails over along its provider chain (claude, then DeepSeek read-only).",
    CAUSE_GATE_NOTE,
  ].join("\n"),
  "Scout - Flash":
    'Answers one lookup question for a lead ("where is X used", "what does Y return"). Reply in ≤20 lines: the answer first, then file:line citations. No opinions or fixes. Read-only. If it isn\'t in the code, say NOT FOUND and list where you looked. One question per session. If Gemini is down, Pre-check fails over to DeepSeek.',
  "Art Director - Gemini": ART_DIRECTOR_NOTE_BODY,
  "Art Painter - Opus": ART_PAINTER_NOTE_BODY,
  "UX Reviewer - Opus": UX_REVIEWER_NOTE_BODY,
  "Senior Reasoning - DSP":
    'Escalation only. Use when cheap-tier (Gemini Flash / Claude Haiku) output passes procedural checks but fails on reasoning, trade-off judgment or long-horizon synthesis. Also for architectural "which variant ships and why" calls, genuine plan → act → verify loops, and second opinions on an audit the lead doubts. Not for routine inventory or summaries, anything Flash hasn\'t tried first, or high-frequency steps. Never a merge gate.',
};

export function buildDefaultPackNotesMap() {
  const map = {};
  for (const [name, body] of Object.entries(NOTE_BODIES)) {
    map[name] = `${SHARED_NOTE_PREFIX}\n\n${body}`;
  }
  return map;
}

const DEFAULT_NOTES_MAP = buildDefaultPackNotesMap();

export const DEFAULT_PACK_PROFILES = [
  {
    id: "agent_profile_mut29zs5_43hj7ob2leq",
    name: "Lead - Claude",
    role: "lead",
    icon: "brain",
    color: "orange",
    provider: "claude",
    model: "claude-opus-5-5",
    modeId: "auto",
    thinkingOptionId: "medium",
    notes: DEFAULT_NOTES_MAP["Lead - Claude"],
  },
  {
    id: "agent_profile_mvvfgdj7_7n0kl0cefr6",
    name: "Lead - Gemini",
    role: "lead",
    icon: "brain",
    color: "emerald",
    provider: "antigravity-cli",
    model: GEMINI_TOP_MODEL,
    modeId: "accept-edits",
    thinkingOptionId: "medium",
    featureValues: {
      approvalPolicy: "skip",
      shareMcp: "on",
    },
    notes: DEFAULT_NOTES_MAP["Lead - Gemini"],
  },
  {
    id: "agent_profile_mvtxojgu_d9xphn5qczt",
    name: "Brainstorm - Claude",
    role: "brainstorm",
    icon: "flask",
    color: "orange",
    provider: "claude",
    model: "claude-opus-5-5",
    modeId: "auto",
    thinkingOptionId: "medium",
    notes: DEFAULT_NOTES_MAP["Brainstorm - Claude"],
  },
  {
    id: "agent_profile_mvvfejr0_bsr00nolmzo",
    name: "Brainstorm - Gemini",
    role: "brainstorm",
    icon: "flask",
    color: "emerald",
    provider: "antigravity-cli",
    model: GEMINI_TOP_MODEL,
    modeId: "accept-edits",
    thinkingOptionId: "medium",
    featureValues: {
      approvalPolicy: "skip",
      shareMcp: "on",
    },
    notes: DEFAULT_NOTES_MAP["Brainstorm - Gemini"],
  },
  {
    id: "agent_profile_mvudgq9z_vbjndxtxxfg",
    name: "Spec - Opus",
    role: "worker",
    icon: "fileText",
    color: "indigo",
    provider: "claude",
    model: "claude-opus-5-5",
    modeId: "auto",
    thinkingOptionId: "medium",
    notes: DEFAULT_NOTES_MAP["Spec - Opus"],
  },
  {
    id: "agent_profile_mvudhaxu_z0e5uc53htl",
    name: "Planner - Sonnet",
    role: "worker",
    icon: "compass",
    color: "emerald",
    provider: "claude",
    model: "claude-sonnet-5-5",
    modeId: "auto",
    thinkingOptionId: "medium",
    notes: DEFAULT_NOTES_MAP["Planner - Sonnet"],
  },
  {
    id: "agent_profile_mut1e4lx_us7pdrypi8q",
    name: "Implement - Sonnet",
    mcpExtras: ["playwright"],
    role: "worker",
    icon: "terminal",
    color: "orange",
    provider: "claude",
    model: "claude-sonnet-5-5",
    modeId: "auto",
    thinkingOptionId: "medium",
    notes: DEFAULT_NOTES_MAP["Implement - Sonnet"],
  },
  {
    id: "agent_profile_mut1ermy_d30l6lq8qeh",
    name: "Implement - Opus",
    mcpExtras: ["playwright"],
    role: "worker",
    icon: "terminal",
    color: "orange",
    provider: "claude",
    model: "claude-opus-5-5",
    modeId: "auto",
    thinkingOptionId: "medium",
    notes: DEFAULT_NOTES_MAP["Implement - Opus"],
  },
  {
    id: "agent_profile_mvudibrj_5i1m1t2onb9",
    name: "Work Order - DSP",
    role: "worker",
    icon: "terminal",
    color: "blue",
    provider: "opencode",
    model: "deepseek/deepseek-v4-pro",
    modeId: "build",
    thinkingOptionId: "high",
    featureValues: {
      auto_accept: true,
    },
    notes: DEFAULT_NOTES_MAP["Work Order - DSP"],
  },
  {
    id: "agent_profile_mut1pwtx_5vn0k6kykj",
    name: "Mechanical - DSF",
    role: "worker",
    icon: "wrench",
    color: "blue",
    provider: "opencode",
    model: "deepseek/deepseek-flash",
    modeId: "build",
    thinkingOptionId: "default",
    featureValues: {
      auto_accept: true,
    },
    notes: DEFAULT_NOTES_MAP["Mechanical - DSF"],
  },
  {
    id: "agent_profile_mut1qpl3_5g9byvuwmd",
    name: "Audit - DSF",
    role: "worker",
    icon: "fileText",
    color: "blue",
    provider: "opencode",
    model: "deepseek/deepseek-flash",
    modeId: "plan",
    thinkingOptionId: "default",
    featureValues: {
      auto_accept: true,
    },
    notes: DEFAULT_NOTES_MAP["Audit - DSF"],
  },
  {
    id: "agent_profile_mut1flqr_vtuwucehsdk",
    name: "Review - Sonnet",
    mcpExtras: ["playwright"],
    role: "worker",
    icon: "search",
    color: "orange",
    provider: "claude",
    model: "claude-sonnet-5-5",
    modeId: "auto",
    thinkingOptionId: "medium",
    notes: DEFAULT_NOTES_MAP["Review - Sonnet"],
  },
  {
    id: "agent_profile_mvdsk3gf_8xrqtncy3ly",
    name: "Review - Gemini",
    mcpExtras: ["playwright"],
    role: "worker",
    icon: "search",
    color: "emerald",
    provider: "antigravity-cli",
    model: GEMINI_TOP_MODEL,
    modeId: "default",
    thinkingOptionId: "medium",
    featureValues: {
      approvalPolicy: "skip",
    },
    notes: DEFAULT_NOTES_MAP["Review - Gemini"],
  },
  {
    id: "agent_profile_mvwio5b4_e8sm15468n",
    name: "Check - Haiku",
    role: "worker",
    provider: "claude",
    model: "claude-haiku-5-5",
    modeId: "auto",
    thinkingOptionId: "low",
    notes: DEFAULT_NOTES_MAP["Check - Haiku"],
  },
  {
    id: "agent_profile_mvudk4px_3gkch41gmqx",
    name: "Pre-check - Flash",
    role: "worker",
    icon: "search",
    color: "emerald",
    provider: "antigravity-cli",
    model: GEMINI_CHEAP_MODEL,
    modeId: "default",
    thinkingOptionId: "low",
    featureValues: {
      approvalPolicy: "skip",
    },
    notes: DEFAULT_NOTES_MAP["Pre-check - Flash"],
  },
  {
    id: "agent_profile_mvudixp2_tgnpgduunt",
    name: "Scout - Flash",
    role: "worker",
    icon: "search",
    color: "emerald",
    provider: "antigravity-cli",
    model: GEMINI_CHEAP_MODEL,
    modeId: "plan",
    thinkingOptionId: "low",
    featureValues: {
      approvalPolicy: "skip",
    },
    notes: DEFAULT_NOTES_MAP["Scout - Flash"],
  },
  {
    id: "agent_profile_mvso6xcl_hk9afi1fz2r",
    name: "Art Director - Gemini",
    mcpExtras: ["playwright"],
    role: "worker",
    icon: "palette",
    color: "emerald",
    provider: "antigravity-cli",
    model: GEMINI_TOP_MODEL,
    modeId: "accept-edits",
    thinkingOptionId: "medium",
    featureValues: {
      approvalPolicy: "skip",
      sandbox: "off",
      shareMcp: "off",
    },
    notes: DEFAULT_NOTES_MAP["Art Director - Gemini"],
  },
  {
    id: "agent_profile_mvwjrb2k_enr1rgj8hg5",
    name: "Art Painter - Opus",
    mcpExtras: ["playwright"],
    role: "worker",
    provider: "claude",
    model: "claude-opus-5-5",
    modeId: "auto",
    thinkingOptionId: "medium",
    notes: DEFAULT_NOTES_MAP["Art Painter - Opus"],
  },
  {
    id: "agent_profile_mvubmm57_98bxdnpwdc8",
    name: "Senior Reasoning - DSP",
    role: "worker",
    icon: "brain",
    color: "sky",
    provider: "opencode",
    model: "deepseek/deepseek-v4-pro",
    modeId: "build",
    thinkingOptionId: "high",
    notes: DEFAULT_NOTES_MAP["Senior Reasoning - DSP"],
  },
  {
    id: "agent_profile_muxrvw01_ux0reviewer",
    name: "UX Reviewer - Opus",
    mcpExtras: ["playwright"],
    role: "worker",
    icon: "search",
    color: "emerald",
    provider: "claude",
    model: "claude-opus-5-5",
    modeId: "auto",
    thinkingOptionId: "medium",
    notes: DEFAULT_NOTES_MAP["UX Reviewer - Opus"],
  },
];

export const DEFAULT_PROFILES = DEFAULT_PACK_PROFILES;

registerDefaultFailoverProfiles(DEFAULT_PACK_PROFILES);

// The one legacy alias table lives in profile-aliases.mjs (P5c dedupe: provider-failover.mjs + the spawn hook read it too).
export { LEGACY_PROFILE_ALIASES };

// The old-name -> role map + its lookup live in the leaf module legacy-profile-roles.mjs (the UI and
// interruptible-work.mjs read it with no node imports); re-exported here for existing callers.
export { LEGACY_PROFILE_ROLES, legacyProfileRole };

/** profiles.json schemaVersion written by scripts/migrate-profiles-v2.mjs (roles block). Absent = v1 (profiles only). */
export const PROFILES_SCHEMA_VERSION = 2;

export function deriveRole(name, explicitRole) {
  if (explicitRole === "lead" || explicitRole === "brainstorm" || explicitRole === "worker") {
    return explicitRole;
  }
  const n = String(name || "").trim().toLowerCase();
  if (n === "lead" || n.startsWith("lead ") || n.startsWith("lead-")) return "lead";
  if (n === "brainstorm" || n.startsWith("brainstorm ") || n.startsWith("brainstorm-")) return "brainstorm";
  return "worker";
}

export function getProfilesPath(overridePath) {
  if (overridePath) return resolve(overridePath);
  if (process.env.VIBESQUAD_PROFILES_PATH) return resolve(process.env.VIBESQUAD_PROFILES_PATH);
  const base = process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
  return resolve(join(base, "profiles.json"));
}

export function getPaseoConfigPath(overridePath) {
  if (overridePath) return resolve(overridePath);
  if (process.env.PASEO_CONFIG_PATH) return resolve(process.env.PASEO_CONFIG_PATH);
  return resolve(join(homedir(), ".paseo", "config.json"));
}

export function detectNoteWarnings(notes) {
  const text = String(notes ?? "");
  if (!text) return [];
  const matches = [];
  if (/[A-Za-z]:\\/.test(text)) matches.push("Windows path");
  if (/\/(?:Users|home)\/[^\s/]+/.test(text)) matches.push("Unix home path");
  if (/%TEMP%/i.test(text)) matches.push("%TEMP%");
  if (!matches.length) return [];
  return [`project-specific? move it to the repo's AGENTS.md (${matches.join(", ")})`];
}

export function normalizeProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = String(raw.name ?? "").trim();
  if (!name) return null;
  const out = {};
  if (raw.id !== undefined) out.id = String(raw.id);
  out.name = name;
  out.role = deriveRole(name, raw.role);
  if (raw.icon !== undefined) out.icon = String(raw.icon);
  if (raw.color !== undefined) out.color = String(raw.color);
  out.provider = String(raw.provider ?? "");
  out.model = String(raw.model ?? "");
  if (raw.modeId !== undefined) out.modeId = String(raw.modeId);
  if (raw.thinkingOptionId !== undefined) out.thinkingOptionId = String(raw.thinkingOptionId);
  if (raw.featureValues !== undefined && raw.featureValues !== null && typeof raw.featureValues === "object") {
    out.featureValues = JSON.parse(JSON.stringify(raw.featureValues));
  }
  out.notes = String(raw.notes ?? "");
  if (raw.brief !== undefined) out.brief = String(raw.brief);
  if (Array.isArray(raw.mcpExtras) && raw.mcpExtras.length) out.mcpExtras = raw.mcpExtras.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  return out;
}

// Opt-in MCP extras (e.g. "playwright" for UI live checks) for a profile name. A stored profile without the field
// (saved before it existed) falls back to the shipped default of the same name.
export function profileMcpExtras(name, profilesInput) {
  const n = String(name ?? "").trim().toLowerCase();
  if (!n) return [];
  const same = (p) => String(p?.name ?? "").trim().toLowerCase() === n;
  const stored = Array.isArray(profilesInput) ? profilesInput.find(same) : null;
  return (stored?.mcpExtras ?? DEFAULT_PACK_PROFILES.find(same)?.mcpExtras ?? []);
}

export function toPaseoProfileShape(profile) {
  const out = {};
  if (profile.id !== undefined) out.id = profile.id;
  out.name = profile.name;
  if (profile.icon !== undefined) out.icon = profile.icon;
  if (profile.color !== undefined) out.color = profile.color;
  out.provider = profile.provider;
  out.model = profile.model;
  if (profile.modeId !== undefined) out.modeId = profile.modeId;
  if (profile.thinkingOptionId !== undefined) out.thinkingOptionId = profile.thinkingOptionId;
  if (profile.featureValues !== undefined) out.featureValues = JSON.parse(JSON.stringify(profile.featureValues));
  out.notes = profile.notes ?? "";
  return out;
}

const PROVIDER_OVERRIDE_FIELDS = ["color", "dim", "symbol", "name"];

/** Clean { [providerKeyLower]: { color?, dim?, symbol?, name? } } from a profiles.json body. */
export function normalizeProviderOverrides(raw) {
  const src = raw?.providers ?? raw?.providerIcons;
  const out = {};
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    const key = String(k).trim().toLowerCase();
    if (!key || !v || typeof v !== "object") continue;
    const o = {};
    for (const f of PROVIDER_OVERRIDE_FIELDS) {
      if (typeof v[f] !== "string" || !v[f].trim()) continue;
      if ((f === "color" || f === "dim") && !/^#[0-9a-f]{6}$/i.test(v[f].trim())) continue;
      o[f] = v[f].trim();
    }
    if (Object.keys(o).length) out[key] = o;
  }
  return out;
}

/**
 * The raw top-level blocks already on disk that a profiles save must keep: providers/providerIcons and the schema-v2
 * `schemaVersion` + `roles` (P5b), so editing a profile never downgrades a migrated file.
 */
function readProviderBlock(targetPath) {
  if (!existsSync(targetPath)) return {};
  const res = readJsonFileWithBom(targetPath, {
    label: "~/.vibesquad/profiles.json",
    fallback: null,
    recordWarning: true,
  });
  const parsed = res.data;
  if (!parsed || Array.isArray(parsed)) return {};
  const block = {};
  for (const k of PROFILES_FILE_KEEP_KEYS) if (parsed[k] !== undefined) block[k] = parsed[k];
  return block;
}

/** Top-level keys a save keeps, in file order (between `version` and `profiles`). */
const PROFILES_FILE_KEEP_KEYS = ["schemaVersion", "providers", "providerIcons", "roles"];

/**
 * profiles.json body in the one key order every writer uses (version, schemaVersion, providers, providerIcons, roles,
 * profiles), so a save after the v2 migration and the migration itself produce identical bytes.
 */
export function profilesFileBody(block, profiles) {
  const out = { version: 1 };
  for (const k of PROFILES_FILE_KEEP_KEYS) if (block?.[k] !== undefined) out[k] = block[k];
  out.profiles = profiles;
  return out;
}

/** B2: `providers.disabled` of profiles.json (the permanent provider-off switch); the reader the router uses lives in provider-failover.mjs. */
export function readDisabledProviders(profilesPath) {
  return readDisabledList({ profilesPath: getProfilesPath(profilesPath) });
}

/** Set (or clear, with []) `providers.disabled`, keeping every other key of the file. Owner-only (the settings route). */
export function writeDisabledProviders(list, profilesPath) {
  const targetPath = getProfilesPath(profilesPath);
  const clean = [...new Set((Array.isArray(list) ? list : []).map((x) => String(x ?? "").trim().toLowerCase()).filter((x) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(x)))];
  let doc = {};
  if (existsSync(targetPath)) {
    const res = readJsonFileWithBom(targetPath, { label: "~/.vibesquad/profiles.json", fallback: null, recordWarning: true });
    if (!res.ok || !res.data) throw new Error("profiles.json is unreadable; fix it before changing providers.disabled");
    doc = Array.isArray(res.data) ? { profiles: res.data } : res.data;
  }
  const providers = doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers) ? { ...doc.providers } : {};
  if (clean.length) providers.disabled = clean;
  else delete providers.disabled;
  const next = { ...doc };
  if (Object.keys(providers).length) next.providers = providers;
  else delete next.providers;
  writeSettingsAtomic(targetPath, next);
  resetDisabledCache();
  return clean;
}

function writeProfilesFile(targetPath, profiles) {
  const block = readProviderBlock(targetPath);
  writeSettingsAtomic(targetPath, profilesFileBody(block, profiles));
  clearConfigWarning(targetPath);
}

export function importPaseoProfiles(rawInput, options = {}) {
  const list = Array.isArray(rawInput)
    ? rawInput
    : Array.isArray(rawInput?.profiles)
      ? rawInput.profiles
      : Array.isArray(rawInput?.daemon?.agentProfiles)
        ? rawInput.daemon.agentProfiles
        : [];
  const selectedNames = Array.isArray(options.selectedNames) ? new Set(options.selectedNames) : null;
  const profiles = [];
  const warningsByProfile = {};
  for (const item of list) {
    const norm = normalizeProfile(item);
    if (!norm) continue;
    if (selectedNames && !selectedNames.has(norm.name)) continue;
    const warnings = detectNoteWarnings(norm.notes);
    if (warnings.length) {
      warningsByProfile[norm.name] = warnings;
    }
    profiles.push(norm);
  }
  if (options.profilesPath || options.write) {
    const targetPath = getProfilesPath(options.profilesPath);
    writeProfilesFile(targetPath, profiles);
  }
  return {
    profiles,
    warningsByProfile,
    hasWarnings: Object.keys(warningsByProfile).length > 0,
  };
}

/** `opts.beforeWrite(profiles, path)` may throw to refuse the write (P5d: legacy writes after the v2 migration). */
export function seedDefaultPack(profilesPath, { beforeWrite } = {}) {
  const targetPath = getProfilesPath(profilesPath);
  const profiles = DEFAULT_PACK_PROFILES.map((p) => normalizeProfile(p));
  beforeWrite?.(profiles, targetPath);
  writeProfilesFile(targetPath, profiles);
  return {
    ok: true,
    path: targetPath,
    profiles,
  };
}

export function readPaseoConfig(paseoConfigPath) {
  const cfgPath = getPaseoConfigPath(paseoConfigPath);
  if (!existsSync(cfgPath)) {
    return {
      exists: false,
      path: cfgPath,
      agentProfiles: [],
      installedProviders: [...PROVIDER_IDS],
    };
  }
  const res = readJsonFileWithBom(cfgPath, {
    label: "~/.paseo/config.json",
    fallback: null,
    recordWarning: true,
  });
  if (!res.ok || !res.data || typeof res.data !== "object") {
    return {
      exists: false,
      path: cfgPath,
      agentProfiles: [],
      installedProviders: [...PROVIDER_IDS],
      ...(res.error ? { parseError: res.error } : {}),
    };
  }
  const raw = res.data;
  const agentProfiles = Array.isArray(raw?.daemon?.agentProfiles) ? raw.daemon.agentProfiles : [];
  const installed = new Set();
  const providers = raw?.agents?.providers ?? {};
  for (const [k, v] of Object.entries(providers)) {
    if (v && typeof v === "object" && v.enabled !== false) installed.add(k);
  }
  const plugins = raw?.plugins ?? {};
  for (const [k, v] of Object.entries(plugins)) {
    if (v && typeof v === "object" && v.enabled !== false) installed.add(k);
  }
  if (!installed.size) {
    for (const p of PROVIDER_IDS) installed.add(p);
  }
  return {
    exists: true,
    path: cfgPath,
    agentProfiles,
    installedProviders: [...installed],
  };
}

function matchesProfileIdentity(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id && a.id === b.id) return true;
  const aName = String(a.name ?? "").trim();
  const bName = String(b.name ?? "").trim();
  if (!aName || !bName) return false;
  if (aName.toLowerCase() === bName.toLowerCase()) return true;
  const aAlias = LEGACY_PROFILE_ALIASES[aName];
  if (aAlias && aAlias.toLowerCase() === bName.toLowerCase()) return true;
  const bAlias = LEGACY_PROFILE_ALIASES[bName];
  if (bAlias && bAlias.toLowerCase() === aName.toLowerCase()) return true;
  return false;
}

// sha256 of every note a built-in profile has shipped with (current included). A stored note
// whose hash is here was never user-edited, so it is safe to upgrade to the current default.
// When you change a default note, append the NEW note's hash (a test enforces it).
// A runtime missing the file (an older `vs install` copy, idea-772) must not crash module load: fall back to an empty set,
// so isKnownDefaultNote is false and stored notes are never auto-upgraded (the safe direction: no edited note is overwritten).
export function loadNoteHistory(file, warn = (m) => process.stderr.write(m)) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(parsed)) return new Set(parsed);
    warn(`[vibesquad] profile-note-history.json is not an array (${file}); default-note auto-upgrade disabled\n`);
  } catch (err) {
    const why = err?.code === "ENOENT" ? "missing" : `unreadable (${err?.message ?? err})`;
    warn(`[vibesquad] profile-note-history.json ${why} (${file}); default-note auto-upgrade disabled. Re-run \`vs install\`.\n`);
  }
  return new Set();
}
const NOTE_HISTORY = loadNoteHistory(new URL("./profile-note-history.json", import.meta.url));

export function hashNote(notes) {
  // CRLF/trailing whitespace differences (editors, git autocrlf) must not hide a never-edited default.
  const norm = String(notes ?? "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  return createHash("sha256").update(norm).digest("hex");
}

export function isKnownDefaultNote(notes) {
  return NOTE_HISTORY.has(hashNote(notes));
}

// Built-in profiles still carrying an older default note get the current default; edited notes stay.
export function upgradeStaleDefaultNotes(profiles) {
  let changed = false;
  for (const p of profiles) {
    const def = DEFAULT_PACK_PROFILES.find((d) => matchesProfileIdentity(d, p));
    if (!def || p.notes === def.notes || !isKnownDefaultNote(p.notes)) continue;
    p.notes = def.notes;
    changed = true;
  }
  return changed;
}

/**
 * N1 (2026-11-21): stored profiles naming a retired model (server/model-ids.mjs RETIRED_MODEL_IDS, e.g. gemini-4-argon)
 * move to its replacement, effort suffix kept. Runs on every load next to upgradeStaleDefaultNotes, so the user file is
 * rewritten once (atomic, via writeProfilesFile) and later loads find nothing to change. Mutates; true = changed.
 */
export function migrateRetiredProfileModels(profiles) {
  let changed = false;
  for (const p of profiles) {
    const next = migrateModelId(p.model);
    if (next === p.model) continue;
    p.model = next;
    changed = true;
  }
  return changed;
}

export function loadProfiles(profilesPath, options = {}) {
  const targetPath = getProfilesPath(profilesPath);
  const paseoInfo =
    options.paseoProfiles !== undefined
      ? {
          exists: true,
          path: "",
          agentProfiles: options.paseoProfiles,
          installedProviders: options.installedProviders || [...PROVIDER_IDS],
        }
      : readPaseoConfig(options.paseoConfigPath);

  let providerOverrides = {};
  if (existsSync(targetPath)) {
    const res = readJsonFileWithBom(targetPath, {
      label: "~/.vibesquad/profiles.json",
      fallback: null,
      recordWarning: true,
    });
    if (res.ok && res.data) {
      const parsed = res.data;
      const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.profiles) ? parsed.profiles : [];
      const profiles = rawList.map(normalizeProfile).filter(Boolean);
      providerOverrides = normalizeProviderOverrides(parsed);
      if (profiles.length > 0) {
        let dirty = upgradeStaleDefaultNotes(profiles);
        if (migrateRetiredProfileModels(profiles)) dirty = true;
        const normalizedPaseo = paseoInfo.agentProfiles.map(normalizeProfile).filter(Boolean);
        if (
          options.mergePaseoIntoExisting === true &&
          normalizedPaseo.length > 0
        ) {
          for (const pp of normalizedPaseo) {
            if (!profiles.some((ep) => matchesProfileIdentity(ep, pp))) {
              profiles.push(pp);
              dirty = true;
            }
          }
        }
        if (dirty) {
          writeProfilesFile(targetPath, profiles);
        }
        // Built-ins shipped after this file was written (e.g. UX Reviewer - Opus) show up in lists and pickers.
        // Opt-in (listBuiltins) for list/picker callers; in-memory only, never written back, so stored (possibly edited) profiles are untouched.
        if (options.listBuiltins === true) {
          for (const rawDef of DEFAULT_PACK_PROFILES) {
            const def = normalizeProfile(rawDef);
            if (def && !profiles.some((ep) => matchesProfileIdentity(ep, def))) profiles.push(def);
          }
        }
        // Schema v2 (P5b): the stored roles ride along untouched; profiles-v2.mjs loadRoles() normalizes + defaults them.
        const v2 = Number(parsed?.schemaVersion) >= PROFILES_SCHEMA_VERSION && parsed?.roles && typeof parsed.roles === "object";
        return {
          ...(v2 ? { schemaVersion: Number(parsed.schemaVersion), roles: parsed.roles } : {}),
          providerOverrides,
          exists: true,
          needsSetup: false,
          seeded: false,
          source: "vibesquad",
          path: targetPath,
          profiles,
          installedProviders: paseoInfo.installedProviders,
          paseoProfiles: normalizedPaseo,
        };
      }
    }
  }

  // First-run: if Paseo has profiles, auto-import them (and merge missing default-pack roles) when autoSeed !== false or autoImportPaseo === true;
  // when autoSeed === false and autoImportPaseo !== true, surface them as paseo-unimported.
  if (paseoInfo.agentProfiles.length > 0) {
    const imported = importPaseoProfiles(paseoInfo.agentProfiles);
    if (options.autoImportPaseo === true || options.autoSeed !== false) {
      const mergedProfiles = [...imported.profiles];
      if (options.mergeDefaultPack !== false) {
        for (const rawDef of DEFAULT_PACK_PROFILES) {
          const def = normalizeProfile(rawDef);
          if (def && !mergedProfiles.some((ep) => matchesProfileIdentity(ep, def))) {
            mergedProfiles.push(def);
          }
        }
      }
      writeProfilesFile(targetPath, mergedProfiles);
      return {
        exists: true,
        needsSetup: false,
        seeded: true,
        providerOverrides,
        source: "paseo-imported",
        path: targetPath,
        profiles: mergedProfiles,
        warningsByProfile: imported.warningsByProfile,
        installedProviders: paseoInfo.installedProviders,
        paseoProfiles: imported.profiles,
      };
    }
    return {
      exists: false,
      needsSetup: true,
      seeded: false,
      providerOverrides,
      source: "paseo-unimported",
      path: targetPath,
      profiles: imported.profiles,
      warningsByProfile: imported.warningsByProfile,
      installedProviders: paseoInfo.installedProviders,
      paseoProfiles: imported.profiles,
    };
  }

  if (options.autoSeed !== false) {
    const seeded = seedDefaultPack(targetPath);
    return {
      exists: true,
      needsSetup: false,
      seeded: true,
      providerOverrides,
    source: "default-pack",
      path: targetPath,
      profiles: seeded.profiles,
      warningsByProfile: {},
      installedProviders: paseoInfo.installedProviders,
      paseoProfiles: [],
    };
  }

  return {
    exists: false,
    needsSetup: true,
    seeded: false,
    providerOverrides,
    source: "default-pack",
    path: targetPath,
    profiles: DEFAULT_PACK_PROFILES.map(normalizeProfile),
    warningsByProfile: {},
    installedProviders: paseoInfo.installedProviders,
    paseoProfiles: [],
  };
}

/** `opts.beforeWrite(nextProfiles, path)` may throw to refuse the write (P5d: legacy writes after the v2 migration). */
export function saveProfiles(input, profilesPath, { beforeWrite } = {}) {
  const targetPath = getProfilesPath(profilesPath);
  let nextProfiles = [];
  if (Array.isArray(input)) {
    nextProfiles = input.map(normalizeProfile).filter(Boolean);
  } else if (Array.isArray(input?.profiles)) {
    nextProfiles = input.profiles.map(normalizeProfile).filter(Boolean);
  } else if (input?.profile && typeof input.profile === "object") {
    const current = loadProfiles(targetPath, { autoSeed: true }).profiles;
    const rawId = input.profile.id !== undefined ? String(input.profile.id) : "";
    const rawName = String(input.profile.name ?? "").trim().toLowerCase();
    const idx = current.findIndex(
      (p) => (rawId && p.id === rawId) || (rawName && p.name.toLowerCase() === rawName),
    );
    // Merge raw fields over the existing profile BEFORE normalizing: normalizeProfile
    // blanks provider/model/notes and re-derives role for anything missing.
    const updated = normalizeProfile(idx >= 0 ? { ...current[idx], ...input.profile } : input.profile);
    if (!updated) throw new Error("Invalid profile object");
    if (idx >= 0) {
      nextProfiles = [...current];
      nextProfiles[idx] = updated;
    } else {
      nextProfiles = [...current, updated];
    }
  } else {
    throw new Error("Expected { profiles: [...] } or { profile: {...} }");
  }
  beforeWrite?.(nextProfiles, targetPath);
  writeProfilesFile(targetPath, nextProfiles);
  return {
    ok: true,
    path: targetPath,
    profiles: nextProfiles,
  };
}

export function syncProfilesToPaseo(profilesInput, paseoConfigPath, options = {}) {
  if (paseoConfigPath && typeof paseoConfigPath === "object") {
    options = paseoConfigPath;
    paseoConfigPath = options.paseoConfigPath;
  }
  const cfgPath = getPaseoConfigPath(paseoConfigPath);
  if (!existsSync(cfgPath)) {
    return { ok: false, skipped: true, path: cfgPath };
  }
  const res = readJsonFileWithBom(cfgPath, {
    label: "~/.paseo/config.json",
    fallback: null,
    recordWarning: true,
  });
  if (!res.ok || !res.data || typeof res.data !== "object") {
    return { ok: false, error: res.error || "Invalid Paseo config", path: cfgPath };
  }
  const raw = res.data;
  if (!raw.daemon || typeof raw.daemon !== "object") raw.daemon = {};
  const existing = Array.isArray(raw.daemon.agentProfiles) ? [...raw.daemon.agentProfiles] : [];
  const incoming = (Array.isArray(profilesInput) ? profilesInput : [])
    .map(normalizeProfile)
    .filter(Boolean)
    .map(toPaseoProfileShape);

  const matchesExisting = (shaped, e) =>
    (shaped.id && e?.id === shaped.id) ||
    e?.name === shaped.name ||
    (e?.name && LEGACY_PROFILE_ALIASES[e.name] === shaped.name);

  if (options?.merge === true) {
    for (const shaped of incoming) {
      const idx = existing.findIndex((e) => matchesExisting(shaped, e));
      if (idx >= 0) {
        existing[idx] = shaped;
      } else {
        existing.push(shaped);
      }
    }
  } else {
    existing.length = 0;
    for (const shaped of incoming) {
      const prev = (Array.isArray(raw.daemon.agentProfiles) ? raw.daemon.agentProfiles : []).find((e) =>
        matchesExisting(shaped, e),
      );
      existing.push(!shaped.id && prev?.id ? { ...shaped, id: prev.id } : shaped);
    }
  }

  // Deduplicate by id and resolved name (keeping first match in order)
  const seenIds = new Set();
  const seenNames = new Set();
  const deduped = [];
  for (const item of existing) {
    if (!item || typeof item !== "object") continue;
    const resolvedName = LEGACY_PROFILE_ALIASES[item.name] || item.name;
    if (item.id && seenIds.has(item.id)) continue;
    if (resolvedName && seenNames.has(resolvedName)) continue;
    if (item.id) seenIds.add(item.id);
    if (resolvedName) seenNames.add(resolvedName);
    deduped.push(item);
  }

  raw.daemon.agentProfiles = deduped;
  writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + "\n", "utf8");
  clearConfigWarning(cfgPath);
  return { ok: true, path: cfgPath, agentProfiles: deduped };
}

const DIFF_FIELDS = ["id", "name", "provider", "model", "modeId", "thinkingOptionId", "featureValues", "notes", "icon", "color"];

export function diffProfiles(vsProfiles = [], paseoProfiles = []) {
  const vsMap = new Map(vsProfiles.map((p) => [p.name, p]));
  const paseoMap = new Map(paseoProfiles.map((p) => [p.name, p]));
  const allNames = new Set([...paseoMap.keys(), ...vsMap.keys()]);
  const entries = [];
  for (const name of allNames) {
    const vsP = vsMap.get(name) || null;
    const paP = paseoMap.get(name) || null;
    const warnings = paP ? detectNoteWarnings(paP.notes) : [];
    if (paP && !vsP) {
      entries.push({
        name,
        status: "paseo-only",
        changedFields: [...DIFF_FIELDS],
        warnings,
        paseoProfile: paP,
        vsProfile: null,
      });
      continue;
    }
    if (vsP && !paP) {
      entries.push({
        name,
        status: "vs-only",
        changedFields: [],
        warnings: detectNoteWarnings(vsP.notes),
        paseoProfile: null,
        vsProfile: vsP,
      });
      continue;
    }
    const changedFields = [];
    for (const f of DIFF_FIELDS) {
      const a = JSON.stringify(vsP[f] ?? null);
      const b = JSON.stringify(paP[f] ?? null);
      if (a !== b) changedFields.push(f);
    }
    entries.push({
      name,
      status: changedFields.length ? "modified" : "same",
      changedFields,
      warnings,
      paseoProfile: paP,
      vsProfile: vsP,
    });
  }
  return entries;
}

export function findProfile(nameOrRole, profilesInput) {
  const found = findStoredProfile(nameOrRole, profilesInput);
  if (found) return found;
  // An existing ~/.vibesquad/profiles.json predates newly shipped built-ins: resolve those from the default pack
  // (read-only, so a profile the owner deleted is not resurrected on disk).
  const rawKey = String(nameOrRole ?? "").trim();
  const resolved = LEGACY_PROFILE_ALIASES[rawKey] || rawKey;
  const def = DEFAULT_PACK_PROFILES.find((d) => d.name.toLowerCase() === resolved.toLowerCase() || (d.id && d.id === rawKey));
  return def ? normalizeProfile(def) : null;
}

function findStoredProfile(nameOrRole, profilesInput) {
  const profiles = Array.isArray(profilesInput) && profilesInput.length
    ? profilesInput
    : loadProfiles(undefined, { autoSeed: false }).profiles;
  const rawKey = String(nameOrRole ?? "").trim();
  if (!rawKey) return null;
  const resolvedName = LEGACY_PROFILE_ALIASES[rawKey] || rawKey;

  const exact = profiles.find((p) => p.name === resolvedName);
  if (exact) return exact;

  // A stored profile id (agent_profile_...) matches exactly too.
  const byId = profiles.find((p) => p.id && p.id === rawKey);
  if (byId) return byId;

  const lower = resolvedName.toLowerCase();
  const ci = profiles.find((p) => p.name.toLowerCase() === lower);
  if (ci) return ci;

  // B1: a bare role picks by role, then the first provider in that role's chain (no provider-named first pick).
  if (lower === "lead" || lower === "brainstorm") return pickRoleProfile(profiles, lower);
  if (lower === "worker") {
    return (
      profiles.find((p) => p.name === "Implement - Sonnet") ||
      profiles.find((p) => p.role === "worker") ||
      null
    );
  }
  return null;
}

/**
 * Resolve the requested profile, or the fallback when it is unknown. An unknown request logs a warning
 * (so a silent downgrade is visible); callers return the used profile's name so the UI self-corrects.
 */
export function findProfileOrFallback(requested, fallbackName, profiles, warn = console.warn) {
  const found = findProfile(requested, profiles);
  if (found) return found;
  const fallback = findProfile(fallbackName, profiles);
  if (String(requested ?? "").trim()) {
    warn(`[vibesquad] profile "${requested}" not found; falling back to "${fallback?.name ?? fallbackName}"`);
  }
  return fallback;
}

export function toPaseoSpawnConfig(profileOrName, overrides = {}, profilesInput) {
  let profile =
    typeof profileOrName === "string"
      ? findProfile(profileOrName, profilesInput)
      : profileOrName;
  if (!profile) {
    throw new Error(`Profile not found: ${String(profileOrName)}`);
  }

  let failoverMeta = null;
  if (overrides?.usageProviders !== undefined) {
    const profilesList =
      Array.isArray(profilesInput) && profilesInput.length
        ? profilesInput
        : loadProfiles(undefined, { autoSeed: false }).profiles;
    const failoverRes = resolveProfileWithFailover(profile, profilesList, overrides.usageProviders, {
      threshold: overrides.quotaThreshold ?? QUOTA_FAILOVER_THRESHOLD,
    });
    if (failoverRes.failedOver && failoverRes.profile) {
      profile = failoverRes.profile;
      failoverMeta = {
        failedOver: true,
        fromProfile: failoverRes.fromProfile,
        toProfile: failoverRes.toProfile,
        reason: failoverRes.reason,
      };
    }
  }

  const mergedFeatures = {
    ...(profile.featureValues ?? {}),
    ...(overrides.featureValues ?? {}),
  };
  const hasFeatures = Object.keys(mergedFeatures).length > 0;
  const notes = overrides.notes !== undefined ? overrides.notes : (profile.notes ?? "");
  const systemPrompt = overrides.systemPrompt !== undefined ? overrides.systemPrompt : notes;

  const out = {
    provider: overrides.provider ?? profile.provider,
    model: overrides.model ?? profile.model,
    ...(overrides.modeId !== undefined || profile.modeId !== undefined
      ? { modeId: overrides.modeId ?? profile.modeId }
      : {}),
    ...(overrides.thinkingOptionId !== undefined || profile.thinkingOptionId !== undefined
      ? { thinkingOptionId: overrides.thinkingOptionId ?? profile.thinkingOptionId }
      : {}),
    ...(hasFeatures ? { featureValues: mergedFeatures } : {}),
    notes,
    systemPrompt,
    ...(failoverMeta ? { failover: failoverMeta } : {}),
  };
  return out;
}
