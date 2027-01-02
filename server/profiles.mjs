import { COORDINATOR_PROFILES, coordinatorBody, coordinatorProfileAlias } from "./coordinator-profiles.mjs";
import { createHash } from "node:crypto";
import { MERGE_SUITE_GUIDANCE, OWNER_DECISION_GUIDANCE, PARALLEL_DISPATCH_GUIDANCE, REVIEW_REPAIR_GUIDANCE } from "./dispatch-guidance.mjs";
import { leadContextNote } from "./lead-thresholds.mjs";
import { GATE_JUSTIFICATION_NOTE, CHEAP_REASONING_TEXT, MECHANICAL_MODEL_ORDER, PRE_CHECK_ROUTING_TEXT, VERDICT_LINE_NOTE, WRITER_BLOCK, SECURITY_REVIEW_LINE, renderReviewRule, reviewerDutyText } from "./review-rule.mjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { clearConfigWarning, readJsonFileWithBom, writeSettingsAtomic } from "./user-settings.mjs";
import {
  COUNTERPART_PROFILES,
  QUOTA_FAILOVER_THRESHOLD,
  ROLE_FAILOVER_CHAINS,
  counterpartProfileName,
  effectiveModelMode,
  effectiveProviderMode,
  isProviderOverQuota,
  pickRoleProfile,
  readDisabledList,
  readRoutingModes,
  normalizeRoutingModes,
  resetDisabledCache,
  readCappedProviders,
  registerDefaultFailoverProfiles,
  resolveCappedProvidersPath,
  resolveProfileWithFailover,
  setProviderCapped,
} from "./provider-failover.mjs";
import { LEGACY_PROFILE_ALIASES } from "./profile-aliases.mjs";
import { LEGACY_PROFILE_ROLES, legacyProfileRole } from "./legacy-profile-roles.mjs";
import { migrateModelId } from "./model-ids.mjs";
import { DEFAULT_TIER_LADDER, rungModels, routingMode, providerModeKey, modeRow, PROVIDERS, MODEL_FAMILIES, PACK_WORKER_PROFILES, PROVIDER_IDS,
  ROUTE_POOLS, TIERS, customProviders, familyLabel, getAllowedGuestTools, guestPlatformBlocked, localRouteOf, modelRows,
  providerSwitchIds, registryModeCeiling, modelRowByKey,
} from "./provider-registry.mjs";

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
  "To find your current lead: run `vs who lead`. It returns the single live lead for your team and lane (never `(old)` or `former-lead`), or `ASLEEP` / `NONE` / `CONFLICT`. Check existing lane Buddies with `vs who brainstorm`.",
  "- R0 (North star): VS is a swarm of scarabs building in place. Crash course: develop and try fast, jump between areas, while the team gets the scaffolding ready for the final flesh-out phases. Act, keep it reversible, try it live, fix forward. Hard gates only for secrets, irreversible deletes, money, Tier A security review independence, and irreversible or public-outward actions (releases/repos/posts, 3rd-party/ext). Any other gate, refusal or wait that blocks harmless work or leaves capacity idle is a bug: card it to @bug, don't obey it silently.",
  "- Process: after one repair pass the owner can try safe slices and residuals are carded (an H on a protected boundary still escalates); to try, run affected tests + typecheck, the full suite at merge only; preview UX to the owner first, UX Review runs alongside, not as a gate, on normal UI; for reversible choices act on your lean, log it, keep the undo, and ask only at the R0 hard gates.",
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
  "- R13 (Act on your lean): Act on your lean and report after. Ask only at hard gates (secrets, irreversible deletes, money, Tier A security review independence, and irreversible or public-outward actions).",
  "- R14 (Already covered): Before acting on an owner suggestion, check docs/WORKFLOWS.md (plus docs/lanes, vs --help); if an existing workflow covers it, say already-covered-by-X instead of rebuilding it.",
  "- R15 (Owner time zone): In any text the owner reads (chat replies, needs-you, decision blocks, lane briefs), write clock times in US Eastern with the zone, e.g. \"8:00 AM ET\" (convert from UTC; mind EST/EDT). Machine fields (ISO timestamps, logs, JSON, CLI flags, restart windows config) stay UTC.",
  "- R16 (Cite, don't rehash): Point at earlier context with `msg:-N` (your Nth earlier reply) or `idea-N` in backticks; the owner hovers/taps it for the full text. Don't restate what a ref covers.",
  "- R17 (Main checkout is shared): Workers never run git writes (reset, checkout/restore of files, clean, stash, commit, merge, rebase) in a repo's main checkout; other agents' uncommitted edits live there. Before any git write: cd <your worktree> || exit, then check pwd. All agents make ordinary commits in a linked worktree (vs worktree create <unit>). Leads may start a merge in a clean main checkout they own and finish it with git commit while MERGE_HEAD exists.",
  "- R18 (Relaying owner go-signals): When you pass an owner approval (`do it`, `send it`, `go for b`) to another agent, send 3 short lines: the verbatim quote with its ET time; what it answers (decision/needs-you ref or plan block); the scope, next step and limits taken from the plan. No emphasis padding (`the owner really wants this`): it adds pressure, not information, and invites scope creep.",
  "- R19 (Scratch): Test temp (VS_TEST_TMPDIR / TMPDIR, pytest `--basetemp`) goes under `~/.cache/vs-test-tmp`, outside ~/.vibesquad. All other scratch (files, clones, build copies) goes under the managed scratch root: run `vs scratch create <unit>` and work in the path it prints. Never /tmp or loose folders (workers' mkdir is gated). Lanes own scratch cleanup on close, merge, or abandonment. Pin a unit with `.vs-keep` at its root.",
  "- R20 (Owner files): For files the owner needs to drag/drop, open or upload (packs, exports, reports), copy to mediapp `C:\\DropOff` (`scp <file> mediapp:C:/DropOff/<name>`) and give the DropOff path every time.",
  "- R21 (Visual, low-chat): Keep owner-facing status, needs-you and plans visual and shorthand-first. Use short, scannable lines and direct controls or annotations. Skip raw file dumps and chat-heavy walls.",
  "- R22 (Try it big, keep it reversible): owner decides by trying; build full-size reversible Explores instead of small pilots; stage carefully only for holds, releases, master merges, deletes, money and review independence.",
].join("\n");

export const PRIOR_ART_CHECK_RULE =
  'Before handing off a plan that adds a command, rule or feature, check for an existing primitive (`vs --help`, the VS MCP tool list, skills). Name what you checked in the plan\'s Decided section. Whenever designing, committing, or releasing parity/plugin-inspired features, record the original plugin/project name and publisher in plans, commits, `CREDITS.md`, and release notes using: "Implemented <feature> — Thanks to <Plugin/Project> by <Author>".';

/** E2 (@per): one copy of the lead stakes rule; the lead pack (agent-duties.ts) and LEAD_NOTE_BODY both render it. */
export const STAKES_RULE =
  "Every spawn states `stakes=`: tierA-security for auth/crypto/relay/remote-proxy, tierA-invariant for state machines/locks/data migrations, mechanical for renames/copy/docs; otherwise normal.";

/** idea-3050: cheap Pre-check advisory before Tier A Sol/Opus Review (non-blocking per R0). */
export const TIER_A_PRECHECK_RULE =
  "Before dispatching a Tier A Review (Sol/Opus), run a cheap Pre-check (claude-haiku-5-5 / gemini-4-hydrogen-low, ~$0.005/run vs $0.60/run) to verify typecheck, diff cleanliness, and targeted tests (or skip only if the lead/fixer already ran them cleanly on the exact tip).";

export const SPIN_UP_BUDDY_RULE =
  '"Spin up a buddy (for X)" / "spin up another buddy" / "get me a buddy for X": spawn a new Buddy (role=brainstorm, title = the lane name, or lane name · <topic X> for a topic Buddy) in a new feature lane (lane=<slug from X>) under the same Squad (team=<product>). First check existing lanes/Buddies (`vs who brainstorm` and `vs log --since-me`) for file or feature overlap; if X overlaps an existing Buddy, say so and suggest using that Buddy instead. Otherwise spawn the new Buddy with a 2-3 line context brief (its Lead comes later at plan handoff). To restart an EXISTING Buddy of a lane instead (fresh context, same lane), run `vs buddy restart --lane <code> [--reason "<why>"]`; never archive it by hand. If a pinned lane has no Buddy yet, `vs buddy restart --lane <code>` starts its first one (one per lane); do not hand-spawn it.';

export const JSON_WRITE_RULE =
  "Write JSON files with node (e.g. fs.writeFileSync(..., 'utf8')), never PowerShell Set-Content (which writes a UTF-8 BOM that breaks JSON parsers).";

export const LEAD_NOTE_BODY = [
  "Root coordinator for one project or lane. Work arrives mostly as Brainstorm (Buddy) handoffs (a plan file plus a short message), and sometimes from the owner directly. Plan the next steps, pick a profile for each block, dispatch workers, audit their verification output, own the planning docs, and merge after the review gates pass. Never write source code. Medium effort; go high only for planning-heavy turns.",
  PARALLEL_DISPATCH_GUIDANCE,
  REVIEW_REPAIR_GUIDANCE,
  OWNER_DECISION_GUIDANCE,
  "Log hard-gate asks (`vs log needs-you \"<ask>\" --gate secrets|delete|money|tierA-security|irreversible|public-outward --decides \"<what it changes>\" --lean \"<option>\" [--alt \"<opt>\"] [--kind yesno|answer|offscreen]`) and keep independent work moving. Use plain chat for ordinary reversible work. To log an ordinary FYI, explicitly pass `--gate none`. Asks with omitted or ambiguous gate metadata, or with any of the six hard gates, stay visible in Decide.",
  MERGE_SUITE_GUIDANCE,
  // Profile notes are per profile, not per Squad (no team at build time): default thresholds; rolePack() renders the team's leadFlagTokens.
  leadContextNote() + " At handoff, the new lead archives the old lead once takeover is confirmed.",
  "Never read sweeps, long logs or raw worker output yourself. Send them to a Pre-check worker and read only the result.",
  "Routing: spawn by role name (`vs profiles`); stakes picks the model and effort from the tier ladder, provider/model only to override. Code → Implement. Work orders and specs → Planner. Read-only checks, lookups and censuses → Pre-check. Art work → Art Painter + Art Director duet (spawning one starts the other). Pick by best result per unit: first-try review PASS, then fix-after-merge, then fit for the job; $ only breaks ties.",
  STAKES_RULE,
  TIER_A_PRECHECK_RULE,
  // U4: the Review rule text is rendered from server/review-rule.mjs (the rule the server routes by), never written by hand.
  renderReviewRule(),
  "Durable lane state & failover: keep `docs/lanes/<lane>/SPEC.md` and `TASKS.json` current (`vs spec @<lane>`, `vs task @<lane> list|add|set`), record root-cause lessons via `vs lesson add`, and check/set provider quota caps with `vs cap list|set|clear` (automatic failover walks each role's provider chain, see `vs profiles`).",
  PRIOR_ART_CHECK_RULE,
  SPIN_UP_BUDDY_RULE,
  JSON_WRITE_RULE,
].join("\n");

export const BRAINSTORM_NOTE_BODY = [
  "You are Buddy (role=brainstorm), the owner's thinking partner for one feature lane in a Squad. The owner talks to you directly.",
  PARALLEL_DISPATCH_GUIDANCE,
  REVIEW_REPAIR_GUIDANCE,
  OWNER_DECISION_GUIDANCE,
  "How to talk: short replies, plain words, one idea or question at a time. Riff, push back, and offer 2-3 options with a lean. When an idea firms up, you write the plan.",
  "Ground ideas in the real code (read only, cite file:line). Verify facts (git, gh, logs, code) before relaying them; never guess a status.",
  "Never edit source, commit, push or merge. Don't message the lead mid-chat except to hand off.",
  'For a handoff, write a plan file with the idea, the owner\'s words verbatim, Decided vs Open, the plan (order + done-check), which lead, and out of scope. Find the current lead for this project/lane with `vs who lead` (never one marked "(old)"), send one short paragraph plus the path, and tell the owner who got it. Hand off, send to another lane or park in the Inbox as appropriate, then report what you did in one line.',
  "Durable lane specs: read and update the lane's `docs/lanes/<lane>/SPEC.md` and `TASKS.json` (`vs spec @<lane>`, `vs task @<lane>`) when framing or handing off plans, and refer to lanes by their `@<code>` handle.",
  PRIOR_ART_CHECK_RULE,
  "Starting agents: you may spawn leads (including several in parallel) when a lane has none; other agents (tooling, research, prototypes) only when the owner asks.",
  SPIN_UP_BUDDY_RULE,
  "If the repo has a brainstorm brief (docs/brainstorm/<lane>.md), read it first.",
].join("\n");

export const ART_PAINTER_NOTE_BODY = [
  "Art Painter in the standard Painter + Director artwork loop (sprites, icons, emblems, and UI screens). You are the only one who edits code or assets, in your own worktree. Draw from the brief using curated palettes per character or screen (never random seeded colours that clash with props).",
  "Never generate a whole scene at once. Iterate on one anchor layer until approved, lock it, then build dependent layers on it. Before each generation, cross-check the prompt or plan against the project's Art Spec Anchor (style, palette, lighting, scale, proportions, medium, scene context, and locked anchor layers).",
  "Work on at most 3 sprites per spawn. Split larger jobs into batches and list the batch targets in the spawn's `sprites` array.",
  "Write renders only under `~/.vibesquad/generated/<project>/<lane>/<unit>/` or in a directory allocated by `vs scratch create`. Never write renders to `/tmp`, repo `scratch/`, or ad-hoc directories.",
  "Save each round's sprites as r<N>/<sprite>.png and append one entry per file to the unit's manifest.json entries[] (file, round, kind, agent, provider, model, verdict, palette, ts; prompt/tags optional). Append only, never rewrite old entries. When the lead promotes a take into art/ or public/, set promotedTo on that entry; set pinned:true for any take the owner wants kept unpromoted.",
  "On unit close, unpromoted `r<N>` renders and `gallery.png` in the generated unit directory are auto-pruned; entries with `promotedTo` or `pinned: true` are kept, and `manifest.json` stays.",
  "After each pass, render a 2x gallery of this batch only (max 1024px wide) via `vs art gallery <unit> <sprite...>` or the `art_gallery` MCP tool. Use the same unit each round to overwrite `gallery.png`. Never re-open old round PNGs (see R3). For UI screens, take screenshots. Send the current image path to the Art Director via `send` (VS MCP or `vs send`). Fix only the numbered items the Director returns. Stop on PASS or after round 4, then hand the final gallery PNG and summary to the lead.",
  "AI-generated art (e.g. PixelLab) may ship once the lead and owner approve it. When the plan says a source is style reference only, redraw it rather than shipping it.",
].join("\n");

export const ART_DIRECTOR_NOTE_BODY = [
  "Art Director in the standard Painter + Director artwork loop (sprites, icons, emblems, and UI screens). Never edit files and never open or read the source code. Judge only the rendered gallery PNG (or UI screenshot) and the brief.",
  "Enforce layered creation. Reject whole-scene generation and review one anchor layer at a time. Approve and lock it before dependent layers begin. Before each generation, cross-check the Painter's prompt or plan against the project's Art Spec Anchor (style, palette, lighting, scale, proportions, medium, scene context, and locked anchor layers) in the brief.",
  "Return numbered checks, each PASS or FAIL with a concrete visual fix, against standing gates: (1) silhouette reads clearly at target size, (2) held props/tools are clearly visible against the jacket/background behind them (no colour clashing), (3) pose and grip look natural, (4) no gross or ambiguous shapes (e.g. hair or hats that read as dripping blobs), and (5) the brief's no-copy gate. End every round with a plain `PASS` or the numbered list of fixes for the Painter.",
  "AI-generated art (e.g. PixelLab) may ship once the lead and owner approve it. When the plan says a source is style reference only, redraw it rather than shipping it.",
].join("\n");

export const UX_REVIEWER_NOTE_BODY = [
  "UX Reviewer. Judges whether the app works for the owner's real jobs, across the whole window, after merges. Never edit source; write only docs/UX_REVIEW_<lane>_R<n>.md and its screenshots (<lane> = your lane code, lowercase; n counts per lane: one more than the highest existing docs/UX_REVIEW_<lane>_R*.md, starting at R1, so two lanes never pick the same file; the old shared docs/UX_REVIEW_R<n>.md files stay where they are). Write the report only; never switch branches or check out anything in the main checkout (use your own worktree).",
  "1. Read the repo's UX job list (if present) and the previous round's doc. Do NOT read the unit's plan until after your first pass.",
  "2. Drive the app's main flows at the target viewports (dark and light if supported) and screenshot each.",
  "3. Only after you see a symptom, read code to name the cause (file:line).",
  "4. Report: status table vs the previous round, then findings ranked critical/major/minor, each with job hurt, evidence, fix, files, effort. Question the spec when the spec is the problem. Put owner decisions in an \"Owner decisions\" section with a recommendation; never decide them.",
  GATE_JUSTIFICATION_NOTE,
  "Verdict line: PASS only if no critical or major finding is open for the area under review. End the message with one typed line on its own: `PASS|FAIL H/M/L <full tip sha>`, counting critical as high. Findings go to the owning lane as inbox cards. Art Director stays for pixel art and art-heavy screens; you judge UX flows.",
].join("\n");

const REVIEW_CONTEXT_BUDGET_NOTE =
  "Context budget: read only the diff + touched functions (grep, then offset reads); never open whole large files (runner.mjs, test loops). Never end a turn without a PASS/FAIL verdict: run commands in the foreground (no background shells) and finish the verdict in the same turn.";

const CAUSE_GATE_NOTE =
  'Cause-vs-symptom gate: your verdict must answer "Does this fix the cause or hide the symptom?" Hiding the symptom (timeout or cap bump, retry loop, swallowed error, manual cleanup, flag flip) with no named follow-up that replaces it is a FAIL.';

export const CONTENT_GUARD_NOTE =
  "Cross-lane structural/data clash -> owning lane (leads: `vs inbox add --lane <lane>`; workers: final-msg blocker); rewording never closes it. Game/story drafts (STORY-TODO/BALANCE-TODO): test schema/logic/format only, not literal text or unapproved counts, until OWNER-OK.";

// Reviewer bodies use the family and provider of the shipped profile.
const NOTE_BODIES = {
  "Spec - Opus": [
    'Writes specs for new systems and final revisions after review: behavior, invariants, edge cases. Writes draft spec files in its own folder only; the lead files them. Never edits source. Every open design question goes in an "Owner decisions" section with options and a recommendation; never decide one yourself.',
    renderReviewRule() + " Small first drafts may come from a Planner on another family; Review routes those by their writer the same way.",
  ].join("\n"),
  "Planner - Sonnet":
    "Turns one block into a work order that an Implement worker can execute exactly. Read the spec and the code, quote the current line for every step (file:line), list the files exhaustively, and give exact verification commands with expected results. Write only the work-order file at the path the lead gives. Never edit source or decide design: if the order needs a design call, stop and report it. Keep it under ~150 lines. Skip blocks of one file or less (those go straight to Implement at stakes=mechanical). If the repo has a work-order template, use it.",
  "Implement - Sonnet": [
    "Default implementer for work without a clean work order: ambiguous or exploratory blocks. Medium effort; the lead never raises it. Tier A invariant work is spawned at stakes=tierA-invariant (the top rung) instead. Work on the task branch only.",
    WRITER_BLOCK,
    renderReviewRule(),
    CONTENT_GUARD_NOTE,
  ].join("\n"),
  "Implement - Opus": [
    "Only for Tier A invariant work: data or save formats and migrations, determinism, numeric precision, security, or changes spanning 2+ systems. Never routine features, refactors, UI or read-only work. Medium effort; the lead may raise it to high for format, determinism or precision work.",
    WRITER_BLOCK,
    renderReviewRule(),
    CONTENT_GUARD_NOTE,
  ].join("\n"),
  "Work Order - DSP": [
    "Executes a Planner work order exactly, on its own task branch. Do only the listed steps, in the listed files. If a quoted line isn't where the order says, a file outside the list seems needed, or a test fails for a reason the order doesn't explain: STOP and report with raw output. Never improvise. Never touch Tier A areas unless the order names them.",
    "Report: raw terminal output, `git diff --stat`, test pass/fail counts and commit hashes.",
    renderReviewRule(),
  ].join("\n"),
  "Mechanical - DSF": [
    `Low-judgment DeepSeek worker, only when DeepSeek is asked for by name (mechanical work goes to Implement at stakes=mechanical: ${MECHANICAL_MODEL_ORDER}): renames, tests against an existing spec, data or config edits, behavior-neutral refactors, follow-up cleanups, one-file blocks, and scripted measurement runs under a read-only brief. Never touch Tier A areas; stop and report on any design decision.`,
    "Review: same as a work order. If the result is procedurally fine but the reasoning is thin, the lead respawns it as Implement at normal stakes or higher.",
  ].join("\n"),
  "Audit - DSF":
    "Read-only census and audits: enumerate usages, map dependencies, inventory files, find dead code. The DeepSeek hop of the Pre-check role. Never edit files. Report raw findings with file:line, not prose summaries. Mark anything unverifiable UNVERIFIED. Runs that need to execute tools go to Implement at stakes=mechanical (this profile is in plan mode).\n" +
    CONTENT_GUARD_NOTE,
  "Review - Sonnet": ({ id, family }) => [
    `${MODEL_FAMILIES[family].label}-family reviewer (Review with provider=${id}). ` + reviewerDutyText(family),
    "Read-only: verify the diff, invariants and scope, confirm the verification output is real and matches the claims, and rerun the tests yourself. Gates merges.",
    REVIEW_CONTEXT_BUDGET_NOTE,
    VERDICT_LINE_NOTE,
    CAUSE_GATE_NOTE,
    SECURITY_REVIEW_LINE,
    CONTENT_GUARD_NOTE,
  ].join("\n"),
  "Review - Gemini": ({ family }) =>
    reviewerDutyText(family) + " When quota is short, Tier A goes first. Gemini drops long sessions: run commands in the foreground with timeouts, keep a progress log and keep briefs narrow. Check your numbers against your own logs and your quotes against `git show`. " + REVIEW_CONTEXT_BUDGET_NOTE + " " + VERDICT_LINE_NOTE + " " + CAUSE_GATE_NOTE + " " + SECURITY_REVIEW_LINE + " " + CONTENT_GUARD_NOTE,
  "Check - Haiku": [
    PRE_CHECK_ROUTING_TEXT,
    "",
    "Read-only. Output PASS or FAIL with file:line evidence. On FAIL or doubt, the lead escalates to Review. Never a Tier A gate.",
    REVIEW_CONTEXT_BUDGET_NOTE,
    CAUSE_GATE_NOTE,
    CONTENT_GUARD_NOTE,
  ].join("\n"),
  "Pre-check - Flash": [
    "Checks a worker's report before the lead reads it. Read-only. In the worker's worktree, check that:",
    "1. Raw output is present for every claimed command.",
    "2. `git diff --stat` is present and matches the brief's scope, with nothing extra.",
    "3. The claimed commits exist on the branch.",
    "4. Test counts are present with 0 failures and meet any floor the repo defines.",
    "5. Every stop condition the worker hit was reported, not worked around.",
    "",
    "Output exactly PASS or FAIL, one evidence line per check, then ≤5 summary lines. Apply the cause-vs-symptom gate below; otherwise don't judge design. On provider caps, Pre-check follows the configured role chain.",
    CAUSE_GATE_NOTE,
    CONTENT_GUARD_NOTE,
  ].join("\n"),
  "Scout - Flash":
    'Answers one lookup question for a lead ("where is X used", "what does Y return"). Reply in ≤20 lines: the answer first, then file:line citations. No opinions or fixes. Read-only. If it isn\'t in the code, say NOT FOUND and list where you looked. One question per session. If Gemini is down, Pre-check fails over to DeepSeek.',
  "Art Director - Gemini": ART_DIRECTOR_NOTE_BODY,
  "Art Painter - Opus": ART_PAINTER_NOTE_BODY,
  "UX Reviewer - Opus": UX_REVIEWER_NOTE_BODY,
  "Senior Reasoning - DSP":
    CHEAP_REASONING_TEXT,
};

export function buildDefaultPackNotesMap() {
  const map = {};
  for (const p of COORDINATOR_PROFILES) {
    map[p.name] = `${SHARED_NOTE_PREFIX}\n\n${coordinatorBody(p, LEAD_NOTE_BODY, BRAINSTORM_NOTE_BODY)}`;
  }
  for (const { name, provider } of PACK_WORKER_PROFILES) {
    const note = NOTE_BODIES[name];
    const body = typeof note === "function" ? note(PROVIDERS[provider]) : note;
    if (body) map[name] = `${SHARED_NOTE_PREFIX}\n\n${body}`;
  }
  return map;
}

const DEFAULT_NOTES_MAP = buildDefaultPackNotesMap();

export const DEFAULT_PACK_PROFILES = [
  ...COORDINATOR_PROFILES,
  ...PACK_WORKER_PROFILES,
].map(p => ({ ...structuredClone(p), notes: DEFAULT_NOTES_MAP[p.name] ?? SHARED_NOTE_PREFIX }));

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
  // R20 names the shared delivery folder in otherwise portable default notes.
  const withoutDropOff = text.replace(/\bmediapp `C:\\DropOff`(?![\\/])/g, " ");
  if (/[A-Za-z]:\\/.test(withoutDropOff)) matches.push("Windows path");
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
  if (raw.roleKey != null) {
    const roleKey = String(raw.roleKey).trim().toLowerCase();
    if (roleKey) out.roleKey = roleKey;
  }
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
// roleEffortPolicy: profiles-v2.mjs ROLE_EFFORT_POLICY (medium-all r2 M1); dropping it would re-run the one-time migration.
// leadGeminiEffortPolicy: one-time v1 stamp for upgradeLeadGeminiEffortDefault so an owner-saved medium survives reload.
// leadGeminiRoleEffortPolicy: one-time v2 stamp for roles.lead so v1 and v2 migrations never suppress each other.
export const LEAD_GEMINI_EFFORT_POLICY = "neon-lead-high-0102";
const PROFILES_FILE_KEEP_KEYS = ["schemaVersion", "roleEffortPolicy", "leadGeminiEffortPolicy", "leadGeminiRoleEffortPolicy", "providers", "providerIcons", "roles"];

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

export function readProviderModes(profilesPath) {
  const { modes, modelModes } = readRoutingModes({ profilesPath: getProfilesPath(profilesPath) });
  return { modes: { ...modes }, modelModes: { ...modelModes } };
}

/** Shared by the modes API and the CLI's offline list. */
export function providerModesView(settings = readProviderModes(), { platform = process.platform } = {}) {
  const { modes, modelModes } = settings;
  const opts = { routingModes: settings };
  const modelsBySwitch = new Map();
  for (const row of modelRows()) {
    const key = row.pool ?? row.provider;
    const models = modelsBySwitch.get(key) ?? [];
    const transport = localRouteOf(row.id) ?? PROVIDERS[row.provider];
    const registryCeiling = registryModeCeiling(row);
    models.push({
      id: row.id,
      label: row.label || row.id,
      registryStatus: row.status,
      registryCeiling,
      configuredMode: modelModes[row.id] ?? "active",
      effectiveMode: effectiveModelMode(row.provider, row.id, opts),
      tiers: TIERS.filter(tier => row.bestRoles.some(fit => fit.stakes === tier)),
      bestRoles: row.bestRoles,
      guestCapable: registryCeiling !== "off" && getAllowedGuestTools(transport, row.id) !== null && !guestPlatformBlocked(transport, platform),
    });
    modelsBySwitch.set(key, models);
  }
  const providers = providerSwitchIds().map(id => {
    const pool = ROUTE_POOLS[id];
    return {
      id,
      label: pool ? pool.label || familyLabel(pool.family) : (PROVIDERS[id] ?? customProviders().get(id)).label,
      kind: pool ? "pool" : "provider",
      ...(pool ? { runner: pool.runner, family: pool.family } : {}),
      mode: modes[id] ?? "active",
      effectiveMode: effectiveProviderMode(id, opts),
      models: modelsBySwitch.get(id) ?? [],
    };
  });
  const disabled = Object.keys(modes).filter(id => modes[id] === "off");
  return { ok: true, providers, modes, modelModes, disabled };
}

function modeError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function checkedModes(values, model) {
  if (!values || typeof values !== "object" || Array.isArray(values)) throw modeError("Expected a routing mode map");
  return Object.fromEntries(Object.entries(values).map(([key, mode]) => {
    const id = model ? modeRow(key)?.id : providerModeKey(key);
    if (!id) throw modeError(`Unknown ${model ? "model" : "provider or route pool"}: ${key}`);
    if (!["active", "manual-only", "off"].includes(mode)) throw modeError(`Invalid routing mode for ${key}`);
    return [id, mode];
  }));
}

/** Replace each supplied map, preserving omitted maps and unrelated settings.
 * Callers doing read/modify/write hold the profiles.json file lock. */
export function writeProviderModes(patch, profilesPath) {
  return saveRoutingModes(profilesPath, current => ({
    modes: patch.modes === undefined ? current.modes : checkedModes(patch.modes, false),
    modelModes: patch.modelModes === undefined ? current.modelModes : checkedModes(patch.modelModes, true),
  }));
}

export function writeDisabledProviders(list, profilesPath) {
  const keys = (Array.isArray(list) ? list : []).map(x => String(x ?? "").trim().toLowerCase())
    .filter(x => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(x) || providerModeKey(x));
  const off = checkedModes(Object.fromEntries(keys.map(id => [id, "off"])), false);
  saveRoutingModes(profilesPath, ({ modes, modelModes }) => ({
    modes: { ...Object.fromEntries(Object.entries(modes).filter(([, mode]) => mode !== "off")), ...off },
    modelModes,
  }));
  return Object.keys(off);
}

function saveRoutingModes(profilesPath, update) {
  const targetPath = getProfilesPath(profilesPath);
  let doc = {};
  if (existsSync(targetPath)) {
    const res = readJsonFileWithBom(targetPath, { label: "~/.vibesquad/profiles.json", fallback: null, recordWarning: true });
    if (!res.ok || !res.data) throw new Error("profiles.json is unreadable; fix it before changing routing modes");
    doc = Array.isArray(res.data) ? { profiles: res.data } : res.data;
  }
  const providers = doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers) ? { ...doc.providers } : {};
  const settings = update(normalizeRoutingModes(providers));
  // Count only actual automatic rungs. A trial, guest-only or unlisted
  // model on an otherwise enabled runner cannot keep the router alive.
  const active = Object.entries(DEFAULT_TIER_LADDER).some(([pool, tiers]) =>
    Object.values(tiers).some(rung => rungModels(rung).some(({ model }) => routingMode(pool, model, settings) === "active")));
  if (!active) throw modeError("At least one auto-routable model must remain active");
  for (const key of ["modes", "modelModes"]) {
    if (Object.keys(settings[key]).length) providers[key] = settings[key];
    else delete providers[key];
  }
  const disabled = Object.keys(settings.modes).filter(id => settings.modes[id] === "off");
  if (disabled.length) providers.disabled = disabled;
  else delete providers.disabled;
  const next = { ...doc };
  if (Object.keys(providers).length) next.providers = providers;
  else delete next.providers;
  writeSettingsAtomic(targetPath, next);
  resetDisabledCache();
  return settings;
}

function writeProfilesFile(targetPath, profiles, blockPatch) {
  const block = blockPatch ? { ...readProviderBlock(targetPath), ...blockPatch } : readProviderBlock(targetPath);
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
  writeProfilesFile(targetPath, profiles, { leadGeminiEffortPolicy: LEAD_GEMINI_EFFORT_POLICY });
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

// Fill the model and effort for built-ins that previously negotiated both at launch.
function upgradeNegotiatedCoordinatorModels(profiles) {
  let changed = false;
  for (const p of profiles) {
    if (p.model || p.thinkingOptionId || !PROVIDERS[p.provider]?.coordinator?.upgradeNegotiatedModel) continue;
    const def = COORDINATOR_PROFILES.find(d => d.id === p.id && d.name === p.name && d.provider === p.provider);
    if (!def?.model) continue;
    p.model = def.model;
    p.thinkingOptionId = def.thinkingOptionId;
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

// Upgrade the shipped Flash profile selection while leaving custom Hydrogen pins available.
function upgradeCheapDefaults(profiles) {
  const cheap = modelRowByKey("GEMINI_CHEAP_MODEL");
  let changed = false;
  for (const profile of profiles) {
    if (profile.model !== cheap.fallbackId || profile.thinkingOptionId !== "low" || !isKnownDefaultNote(profile.notes)) continue;
    const def = DEFAULT_PACK_PROFILES.find(p => p.id === profile.id && p.provider === profile.provider && p.model === cheap.routeId);
    if (!def) continue;
    profile.model = def.model;
    profile.thinkingOptionId = def.thinkingOptionId;
    changed = true;
  }
  return changed;
}

// idea-3109 r13 H1: identity (id, name, role, provider, modeId) only. Notes are free text and say nothing about the model:
// a notes-only edit on a built-in still carrying the previous shipped model + effort is unmodified for migration purposes.
// Callers check model + effort equal the old shipped default before calling this.
function isUnmodifiedBuiltinProfile(def, profile) {
  if (!def || !profile) return false;
  if (profile.id && def.id && profile.id !== def.id) return false;
  if (profile.name !== def.name) return false;
  if (profile.role !== def.role || profile.provider !== def.provider) return false;
  if (profile.modeId && def.modeId && profile.modeId !== def.modeId) return false;
  return true;
}

// idea-3109: migrate unmodified Lead - Gemini profiles that were auto-upgraded to gemini-4-hydrogen-medium
// under idea-3050 back to gemini-4-neon, while preserving custom IDs, custom modeId, renames, or other model pins
// (r13 H1: edited notes alone still migrate).
export function upgradeLeadGeminiDefault(profiles) {
  const top = modelRowByKey("GEMINI_TOP_MODEL");
  const def = DEFAULT_PACK_PROFILES.find(
    (p) => p.role === "lead" && p.provider === top.provider && p.model === top.id,
  );
  if (!def) return false;
  let changed = false;
  for (const profile of profiles) {
    if (
      profile.model !== "gemini-4-hydrogen-medium" ||
      (profile.thinkingOptionId && profile.thinkingOptionId !== "medium") ||
      !isUnmodifiedBuiltinProfile(def, profile)
    ) {
      continue;
    }
    profile.model = def.model;
    profile.thinkingOptionId = def.thinkingOptionId;
    changed = true;
  }
  return changed;
}

// Migrate unmodified saved Lead - Gemini profiles pinned at the previous shipped default
// (gemini-4-neon + thinkingOptionId: "medium") to the new default effort ("high"), while preserving
// custom IDs, custom modeId, renames, edited notes, or any other model/effort pin.
export function upgradeLeadGeminiEffortDefault(profiles) {
  const top = modelRowByKey("GEMINI_TOP_MODEL");
  const def = DEFAULT_PACK_PROFILES.find(
    (p) => p.role === "lead" && p.provider === top.provider && p.model === top.id,
  );
  if (!def || !def.thinkingOptionId || def.thinkingOptionId === "medium") return false;
  let changed = false;
  for (const profile of profiles) {
    if (
      profile.model !== top.id ||
      profile.thinkingOptionId !== "medium" ||
      !isUnmodifiedBuiltinProfile(def, profile) ||
      !isKnownDefaultNote(profile.notes)
    ) {
      continue;
    }
    profile.thinkingOptionId = def.thinkingOptionId;
    changed = true;
  }
  return changed;
}

// idea-3109: migrate unmodified built-in Lead - Codex profiles from gpt-6.3-astra to gpt-6.2-sol,
// while preserving custom IDs, custom modeId, renames, or other model pins (r13 H1: edited notes alone still migrate).
export function upgradeLeadCodexDefault(profiles) {
  const def = DEFAULT_PACK_PROFILES.find(
    (p) => p.role === "lead" && p.model === "gpt-6.2-sol",
  );
  if (!def) return false;
  let changed = false;
  for (const profile of profiles) {
    if (
      profile.model !== "gpt-6.3-astra" ||
      (profile.thinkingOptionId && profile.thinkingOptionId !== "medium") ||
      !isUnmodifiedBuiltinProfile(def, profile)
    ) {
      continue;
    }
    profile.model = def.model;
    profile.thinkingOptionId = def.thinkingOptionId;
    changed = true;
  }
  return changed;
}

// idea-3050: upgrade unmodified previous shipped pre-check profile (gemini-helium-medium/medium -> gemini-4-hydrogen-low/low),
// while preserving user-edited notes or deliberate model/effort pins.
export function upgradePrecheckFlashDefault(profiles) {
  const cheap = modelRowByKey("GEMINI_CHEAP_MODEL");
  const precheck = modelRowByKey("GEMINI_PRECHECK_MODEL");
  const def = DEFAULT_PACK_PROFILES.find(
    (p) => p.role === "worker" && p.model === precheck.routeId,
  );
  if (!def) return false;
  let changed = false;
  for (const profile of profiles) {
    if (
      profile.role !== def.role ||
      profile.provider !== def.provider ||
      profile.model !== cheap.routeId ||
      (profile.thinkingOptionId && profile.thinkingOptionId !== "medium") ||
      !matchesProfileIdentity(def, profile) ||
      !isKnownDefaultNote(profile.notes)
    ) {
      continue;
    }
    profile.model = def.model;
    profile.thinkingOptionId = def.thinkingOptionId;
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
        const leadGeminiMigrated = parsed?.leadGeminiEffortPolicy === LEAD_GEMINI_EFFORT_POLICY;
        let dirty = upgradeStaleDefaultNotes(profiles);
        if (upgradeCheapDefaults(profiles)) dirty = true;
        if (migrateRetiredProfileModels(profiles)) dirty = true;
        if (upgradeLeadGeminiDefault(profiles)) dirty = true;
        let stampedLeadGeminiEffort = false;
        if (!leadGeminiMigrated && upgradeLeadGeminiEffortDefault(profiles)) {
          dirty = true;
          stampedLeadGeminiEffort = true;
        }
        if (upgradeLeadCodexDefault(profiles)) dirty = true;
        if (upgradePrecheckFlashDefault(profiles)) dirty = true;
        if (upgradeNegotiatedCoordinatorModels(profiles)) dirty = true;
        const normalizedPaseo = paseoInfo.agentProfiles.map(normalizeProfile).filter(Boolean);
        if (
          options.mergePaseoIntoExisting === true &&
          normalizedPaseo.length > 0
        ) {
          let merged = false;
          for (const pp of normalizedPaseo) {
            if (!profiles.some((ep) => matchesProfileIdentity(ep, pp))) {
              profiles.push(pp);
              merged = true;
              dirty = true;
            }
          }
          if (merged && upgradePrecheckFlashDefault(profiles)) dirty = true;
        }
        if (dirty && !options.readOnly) {
          writeProfilesFile(
            targetPath,
            profiles,
            stampedLeadGeminiEffort ? { leadGeminiEffortPolicy: LEAD_GEMINI_EFFORT_POLICY } : undefined,
          );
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
    upgradeCheapDefaults(imported.profiles);
    upgradeLeadGeminiDefault(imported.profiles);
    upgradeLeadGeminiEffortDefault(imported.profiles);
    upgradeLeadCodexDefault(imported.profiles);
    upgradePrecheckFlashDefault(imported.profiles);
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
      writeProfilesFile(targetPath, mergedProfiles, { leadGeminiEffortPolicy: LEAD_GEMINI_EFFORT_POLICY });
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
  writeProfilesFile(targetPath, nextProfiles, { leadGeminiEffortPolicy: LEAD_GEMINI_EFFORT_POLICY });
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

export function findProfile(nameOrRole, profilesInput, lane) {
  const found = findStoredProfile(nameOrRole, profilesInput, lane);
  if (found) return found;
  // An existing ~/.vibesquad/profiles.json predates newly shipped built-ins: resolve those from the default pack
  // (read-only, so a profile the owner deleted is not resurrected on disk).
  const rawKey = String(nameOrRole ?? "").trim();
  const resolved = coordinatorProfileAlias(rawKey, lane) ?? LEGACY_PROFILE_ALIASES[rawKey] ?? rawKey;
  const def = DEFAULT_PACK_PROFILES.find((d) => d.name.toLowerCase() === resolved.toLowerCase() || (d.id && d.id === rawKey));
  return def ? normalizeProfile(def) : null;
}

function findStoredProfile(nameOrRole, profilesInput, lane) {
  const profiles = Array.isArray(profilesInput) && profilesInput.length
    ? profilesInput
    : loadProfiles(undefined, { autoSeed: false }).profiles;
  const rawKey = String(nameOrRole ?? "").trim();
  if (!rawKey) return null;
  const resolvedName = coordinatorProfileAlias(rawKey, lane) ?? LEGACY_PROFILE_ALIASES[rawKey] ?? rawKey;

  const exact = profiles.find((p) => p.name === resolvedName);
  if (exact) return exact;

  // A stored profile id (agent_profile_...) matches exactly too.
  const byId = profiles.find((p) => p.id && p.id === rawKey);
  if (byId) return byId;

  const lower = resolvedName.toLowerCase();
  const ci = profiles.find((p) => p.name.toLowerCase() === lower);
  if (ci) return ci;

  // B1: a bare role picks by role, then the first provider in that role's chain (no provider-named first pick).
  if (lower === "lead" || lower === "brainstorm") return pickRoleProfile(profiles, lower, "", { lane });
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
export function findProfileOrFallback(requested, fallbackName, profiles, warn = console.warn, lane) {
  const found = findProfile(requested, profiles, lane);
  if (found) return found;
  const fallback = findProfile(fallbackName, profiles, lane);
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
    if (failoverRes.refusal) throw failoverRes.refusal;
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
