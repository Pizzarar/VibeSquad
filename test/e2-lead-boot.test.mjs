// E2 (@per, PLAN_PER_E2_E4_ARMS_1219): lead boot diet + vs.lead_boot arm. Designs thanks to Carbon (Gemini app pass).
import "./setup/hermetic.mjs"; // owner name etc. render from the home: same env as `npm test` (fixture hashes depend on it)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { BRAINSTORM_PACK, EVERYONE_LAYER, LEAD_FALLBACK_PACK, dedupeNotesAgainst, injectedPrefix, rolePack } from "../server/hooks/agent-duties.ts";
import { DEFAULT_PACK_PROFILES, JSON_WRITE_RULE, PRIOR_ART_CHECK_RULE, SPIN_UP_BUDDY_RULE, STAKES_RULE, deriveRole } from "../server/profiles.mjs";
import { MERGE_SUITE_GUIDANCE, OWNER_DECISION_GUIDANCE, PARALLEL_DISPATCH_GUIDANCE, REVIEW_REPAIR_GUIDANCE } from "../server/dispatch-guidance.mjs";
import { buildSuccessorPrompt, synthesizeHandoffPacket } from "../server/lead-handoff.mjs";
import { LEAD_BOOT_CLIP_CHARS, LEAD_BOOT_LABEL, clipSummary, decideLeadBoot } from "../server/exp-lead-boot.mjs";

process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;

const count = (text, needle) => text.split(needle).length - 1;
const leadRequest = (name) => {
  const p = DEFAULT_PACK_PROFILES.find((x) => x.name === name);
  const prefix = injectedPrefix("lead", "");
  return [prefix, dedupeNotesAgainst(String(p.notes).trim(), prefix)].join("\n\n");
};
// PROXY ONLY: ~4 chars/token (the repo's own estTok in agent-duties.ts). The repo has no per-family LLM tokenizer (the
// "tokenizer" hits in server/review-writer.mjs and runner/git-guard.mjs are shell tokenizers), so this asserts a char-count
// reduction, not real Claude/Gemini/Codex token counts.
const estTok = (s) => Math.ceil(s.length / 4);
/** estTok of the "Lead - Claude" request rendered at 3d45b5ba, before E2. */
const BEFORE_LEAD_EST_TOK = 4172;
// idea-4382 adds 285 characters for parallel dispatch and 344 for owner decisions after deduplication.
// idea-4719 adds the exact canonical --gate none wording across shared/lead rules (+155 estTok with skill headroom).
const LEAD_EST_TOK_LIMIT = BEFORE_LEAD_EST_TOK + 72 + 86 + 155;

test("each shared lead rule appears once in the full lead request; distinct obligations survive", () => {
  for (const name of ["Lead - Claude", "Lead - Gemini", "Lead - Codex"]) {
    const req = leadRequest(name);
    for (const rule of [STAKES_RULE, PRIOR_ART_CHECK_RULE, SPIN_UP_BUDDY_RULE, JSON_WRITE_RULE, PARALLEL_DISPATCH_GUIDANCE, REVIEW_REPAIR_GUIDANCE, OWNER_DECISION_GUIDANCE, MERGE_SUITE_GUIDANCE]) {
      assert.equal(count(req, rule), 1, `${name}: ${rule.slice(0, 40)}`);
    }
    // Distinct obligations (profiles.mjs LEAD_NOTE_BODY, not in the pack) still there.
    for (const frag of ["Never write source code.", "Never read sweeps, long logs or raw worker output yourself.", "Routing: spawn by role name",
      "Durable lane state & failover", "Log hard-gate asks", "At handoff, the new lead archives the old lead once takeover is confirmed."]) {
      assert.equal(count(req, frag), 1, `${name}: ${frag}`);
    }
    // Pack-only obligations too.
    for (const frag of ["To hand off, run `vs handoff --judgment-file", "Plans carry a parallel table"]) assert.ok(req.includes(frag), frag);
  }
});

test("shared rules are the same constants in the pack and the note body", () => {
  assert.ok(LEAD_FALLBACK_PACK.includes("- " + STAKES_RULE));
  assert.ok(LEAD_FALLBACK_PACK.includes("- " + JSON_WRITE_RULE));
});

test("lane leads and Overlords delegate the merge and full suite, then watch the worker", () => {
  for (const isHub of [false, true]) {
    const prompt = rolePack("lead", "", false, isHub);
    assert.match(prompt, /delegate merge and `npm test -- --queue` to a worker/);
    assert.match(prompt, /Arm `vs watch add <worker>` and end your turn/);
    assert.match(prompt, /Implement workers run only their own test files/);
    assert.doesNotMatch(prompt, /`npm test -- --queue` in FOREGROUND/);
  }
});

test("dedupeNotesAgainst ignores the list marker on both sides", () => {
  assert.equal(dedupeNotesAgainst("rule one\n* rule two\n- keep", "- rule one\n- rule two"), "- keep");
  assert.equal(dedupeNotesAgainst("keep", "- other"), "keep");
});

test("worker-role prompts match the pinned shared rules", () => {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/e2-worker-prompts.json", import.meta.url), "utf8"));
  const names = DEFAULT_PACK_PROFILES.filter((p) => deriveRole(p.name, p.role) === "worker").map((p) => p.name);
  assert.ok(names.some((n) => /^Implement/.test(n)) && names.some((n) => /Review/.test(n)));
  assert.deepEqual(names.sort(), Object.keys(fx.profiles).sort());
  for (const p of DEFAULT_PACK_PROFILES.filter((x) => deriveRole(x.name, x.role) === "worker")) {
    const role = "worker";
    const prefix = injectedPrefix(role, "");
    const sha = createHash("sha256").update(injectedPrefix(role, "") + "\n--\n" + dedupeNotesAgainst(String(p.notes ?? "").trim(), prefix)).digest("hex").slice(0, 16);
    assert.equal(sha, fx.profiles[p.name], p.name);
  }
});

test("the full lead request fits the pre-E2 proxy token budget plus the dispatch guidance allowance", () => {
  const req = leadRequest("Lead - Claude");
  const now = estTok(req);
  assert.ok(now < LEAD_EST_TOK_LIMIT, `${now} < ${LEAD_EST_TOK_LIMIT}`);
  // Even with a full-cap 248 B skill index (247 B max content + separators), stay within the adjusted limit.
  const indexPrefix = "VS recipes (in-turn: vs skill show <name>): r — ";
  const maxSkillIndex = indexPrefix + "x".repeat(247 - Buffer.byteLength(indexPrefix));
  assert.equal(Buffer.byteLength(maxSkillIndex), 247);
  const worstCase = estTok(req) + Math.ceil((248 - 100) / 4);
  assert.ok(estTok(req.replace(/VS recipes \(in-turn: vs skill show <name>\): [^\n]+/, maxSkillIndex)) <= LEAD_EST_TOK_LIMIT);
  assert.ok(worstCase <= LEAD_EST_TOK_LIMIT);
});

const BASE = { laneId: "x", laneName: "X", nextOrd: 2, oldLead: { id: "a1" }, oldTitle: "old", trigger: "manual", packetPath: "/p.md", packetContent: "pkt", summaryPath: "/home/s.md", latestPlan: "none" };

test("clipped arm: summary <= 6000 chars plus a path pointer; full arm and short summaries untouched", () => {
  const big = Array.from({ length: 800 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
  const clipped = clipSummary(big, "/home/s.md");
  const body = clipped.slice(0, clipped.indexOf("\n[... "));
  assert.ok(body.length <= LEAD_BOOT_CLIP_CHARS);
  assert.ok(clipped.endsWith("more chars not shown; read /home/s.md]"));
  assert.equal(clipSummary("short", "/p"), "short");

  const v = sr("OLD");
  const pick = (leadBoot) => buildSuccessorPrompt({ ...BASE, packetContent: v.content, summarySection: v.summarySection, summaryContent: big, leadBoot });
  const inner = (p) => p.slice(p.indexOf("BEGIN BRAINSTORM SUMMARY"), p.indexOf("--- END BRAINSTORM SUMMARY"));
  assert.ok(inner(pick("clipped")).length <= LEAD_BOOT_CLIP_CHARS + 300);
  assert.ok(inner(pick("clipped")).includes("read /home/s.md"));
  assert.ok(inner(pick("full")).length > big.length);
  assert.equal(pick(""), pick("full"));
});

test("arm is off by default, persists down the chain, and is explicit-only", () => {
  const lead = (id, lane, arm) => ({ id, labels: { role: "lead", lane, team: "t", ...(arm ? { [LEAD_BOOT_LABEL]: arm } : {}) } });
  assert.equal(decideLeadBoot({ oldLead: lead("a", "l"), agents: [], lane: "l", team: "t" }), "");
  assert.equal(decideLeadBoot({ mode: "off", oldLead: lead("a", "l", "clipped"), agents: [], lane: "l", team: "t" }), "");
  assert.equal(decideLeadBoot({ mode: "clipped", oldLead: lead("a", "l"), agents: [], lane: "l", team: "t" }), "clipped");
  // Persisted label wins, even over a forced different mode.
  assert.equal(decideLeadBoot({ mode: "full", oldLead: lead("a", "l", "clipped"), agents: [], lane: "l", team: "t" }), "clipped");
  // alternate: new chains alternate full, clipped; an existing chain keeps its arm.
  const agents = [lead("a", "l1", "full")];
  assert.equal(decideLeadBoot({ mode: "alternate", oldLead: lead("b", "l2"), agents, lane: "l2", team: "t" }), "clipped");
  assert.equal(decideLeadBoot({ mode: "alternate", oldLead: lead("c", "l1"), agents, lane: "l1", team: "t" }), "full");
  assert.equal(decideLeadBoot({ mode: "alternate", oldLead: lead("d", "l3"), agents: [], lane: "l3", team: "t" }), "full");
  // Fail open on a bad agent list.
  assert.equal(decideLeadBoot({ mode: "alternate", oldLead: lead("e", "l"), agents: { map: 1 }, lane: "l", team: "t" }), "");
});

test("Buddy pack keeps the plan table, Root cause/Workaround labels and the named workaround follow-up", () => {
  const b = BRAINSTORM_PACK;
  for (const frag of ["| Block | Touches | Clashes with |", "Root cause or Workaround", "a Workaround names the follow-up that replaces it", "A plan with an unnamed workaround is not ready to hand off", "Thanks to <Plugin/Project> by <Author>"]) {
    assert.ok(b.includes(frag), frag);
  }
});

test("clip cap holds after fence quoting (repeated headings) and uses the full path", () => {
  const fence = Array.from({ length: 400 }, (_, i) => `--- BEGIN section ${i} ---\nbody ${i}`).join("\n");
  const v = sr("OLD");
  const p = buildSuccessorPrompt({ ...BASE, packetContent: v.content, summarySection: v.summarySection, summaryContent: fence, leadBoot: "clipped", summaryFullPath: "/wt/proj/docs/brainstorm/x.md" });
  const inner = p.slice(p.indexOf("BEGIN BRAINSTORM SUMMARY"), p.indexOf("--- END BRAINSTORM SUMMARY"));
  const body = inner.slice(inner.indexOf("\n") + 1, inner.indexOf("\n[... "));
  assert.ok(body.length <= LEAD_BOOT_CLIP_CHARS, String(body.length));
  assert.ok(inner.includes("read /wt/proj/docs/brainstorm/x.md]"));
});

test("clip pointer reports the true omitted count; unknown mode drops an inherited arm", () => {
  const text = "a".repeat(2500) + "\n" + "b".repeat(9000);
  const c = clipSummary(text, "/p", 6000);
  const kept = c.slice(0, c.indexOf("\n[... "));
  assert.ok(c.includes(`${text.length - kept.length} more chars`));
  const inh = { labels: { [LEAD_BOOT_LABEL]: "clipped" } };
  assert.equal(decideLeadBoot({ mode: "bogus", oldLead: inh, agents: [], lane: "l" }), "");
  assert.equal(decideLeadBoot({ mode: "alternate", oldLead: inh, agents: [], lane: "l" }), "clipped");
});

const synth = (brief) => {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "e2-delim-"));
  mkdirSync(join(root, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(root, "docs", "brainstorm", "dlane.md"), brief);
  return synthesizeHandoffPacket({ lead: { id: "rn-x", title: "Lead" }, teamId: "t", teamName: "T", laneId: "dlane", laneName: "D", baseHome: mkdtempSync(join(process.env.TMPDIR || tmpdir(), "e2-home-")), rootDir: root });
};
const render = (packetContent, leadBoot, summaryContent = "NEW-BRIEF-HEAD\n" + "n".repeat(100), summarySection = null) =>
  buildSuccessorPrompt({ ...BASE, packetContent, summaryContent, leadBoot, summarySection });

const MARK = "<!-- vs:summary-begin id=aaaaaaaaaaaa -->\nX\n<!-- vs:summary-end id=aaaaaaaaaaaa -->";
const FOOT = "Usage 4-week trend: /x/y/runner/usage-weekly/latest.md";
const sr = (brief, usage = false) => {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "e2-sec-"));
  mkdirSync(join(root, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(root, "docs", "brainstorm", "dlane.md"), brief);
  const baseHome = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "e2-home-"));
  if (usage) { mkdirSync(join(baseHome, "runner", "usage-weekly"), { recursive: true }); writeFileSync(join(baseHome, "runner", "usage-weekly", "latest.md"), "u"); }
  return synthesizeHandoffPacket({ lead: { id: "rn-x", title: "Lead" }, teamId: "t", teamName: "T", laneId: "dlane", laneName: "D", baseHome, rootDir: root });
};
const packetBlock = (p) => p.slice(p.indexOf("--- BEGIN HANDOFF PACKET"), p.indexOf("--- END HANDOFF PACKET"));

test("synthesis: no markers or brief rewriting in packet text; metadata matches the exact bytes", () => {
  const brief = "A\n" + MARK + "\nvs:summary-begin \u0041 end";
  const r = sr(brief);
  assert.ok(r.content.includes(brief), "brief bytes verbatim (no U+200B)");
  assert.ok(!r.content.includes("\u200b"));
  assert.equal(r.content.slice(r.summarySection.start, r.summarySection.end), brief);
});

test("manual Judgment with a literal marker pair and the summary heading: both arms keep it verbatim", () => {
  const manual = ["# Handoff", "", "## Judgment", "quoting: ## Lane Brainstorm Summary (/s.md)", "", MARK, "AFTER-JUDGMENT-TEXT", ""].join("\n");
  for (const arm of ["", "full", "clipped"]) {
    const p = render(manual, arm);
    assert.equal(packetBlock(p), `--- BEGIN HANDOFF PACKET (${BASE.packetPath}) ---\n${manual.trim()}\n`, arm);
  }
  // metadata from some other packet text never applies
  const other = sr("OTHER-BRIEF").summarySection;
  assert.ok(render(manual, "clipped", undefined, other).includes("AFTER-JUDGMENT-TEXT"));
});

test("legacy footerless packet ending in a footer-like line, and backslash usage footer, stay whole in the clipped arm", () => {
  const legacyA = ["# Handoff", "", "## Lane Brainstorm Summary (/s.md)", "", "LEG-BODY", "", FOOT].join("\n");
  const legacyB = ["# Handoff", "", "## Lane Brainstorm Summary (/s.md)", "", "LEG-BODY\n\n## Decided\n- LEG-TAIL", "", "Usage 4-week trend: C:\\h\\runner\\usage-weekly\\latest.md", ""].join("\n");
  for (const legacy of [legacyA, legacyB]) {
    assert.equal(packetBlock(render(legacy, "clipped")), packetBlock(render(legacy, "full")));
    assert.equal(count(render(legacy, "clipped"), "LEG-BODY"), 1); // packet copy kept (summary block carries the new brief)
  }
});

test("marker-shaped brief: full arm packet block is byte-exact; clipped drops exactly that brief", () => {
  const brief = "HEAD\n" + MARK + "\nTAIL-MARK";
  const r = sr(brief);
  const full = render(r.content, "full", brief, r.summarySection);
  assert.ok(packetBlock(full).includes(brief));
  assert.equal(full, render(r.content, "full", brief, null), "metadata is irrelevant in the full arm");
  const clipped = render(r.content, "clipped", undefined, r.summarySection);
  assert.equal(count(clipped, "TAIL-MARK"), 0);
  assert.ok(clipped.includes("full text omitted here"));
});

test("brief edited after synthesis: stale metadata does not match, packet stays whole", () => {
  const r = sr("OLD-BODY");
  const edited = r.content.replace("OLD-BODY", "OLD-BODY edited");
  const p = render(edited, "clipped", undefined, r.summarySection);
  assert.equal(count(p, "OLD-BODY edited"), 1);
  assert.ok(!p.includes("full text omitted here"));
});

test("fresh synthesis with footer-like lines at start/middle/end drops exactly the old brief, keeps the generated footer", () => {
  const briefs = [FOOT + "\nOLD-BODY", "OLD-BODY\n" + FOOT + "\nOLD-TAIL", "OLD-BODY\n\n" + FOOT];
  for (const brief of briefs) for (const usage of [false, true]) {
    const r = sr(brief, usage);
    const p = render(r.content, "clipped", undefined, r.summarySection);
    assert.equal(count(p, "OLD-BODY"), 0);
    assert.equal(count(p, "OLD-TAIL"), 0);
    assert.equal(count(p, "NEW-BRIEF-HEAD"), 1);
    assert.ok(p.includes("## Auto State"));
    assert.equal(p.includes("Usage 4-week trend: " ) && p.includes("usage-weekly/latest.md"), usage);
  }
});

test("altered offsets / version / extra keys / wrong section hash on an otherwise valid record: whole packet preserved", () => {
  const r = sr("OLD-BODY line\nsecond");
  const s = r.summarySection;
  const bad = [
    { ...s, start: s.start - 3 }, { ...s, end: s.end - 2 }, { ...s, start: 0 }, { ...s, v: 2 }, { ...s, extra: 1 },
    { ...s, start: String(s.start) }, { ...s, end: s.end + 0.5 }, { ...s, sectionSha256: "0".repeat(64) }, { ...s, end: r.content.length + 5 },
    { v: s.v, sha256: s.sha256, start: s.start, end: s.end },
  ];
  const full = render(r.content, "full", "x".repeat(5000));
  for (const b of bad) {
    assert.equal(render(r.content, "clipped", "x".repeat(5000), b), full, JSON.stringify(b));
    assert.equal(count(render(r.content, "clipped", undefined, b), "OLD-BODY line"), 1);
  }
  assert.ok(render(r.content, "clipped", undefined, s).includes("full text omitted here"));
});

test("no validated boundary (missing, stale, invalid): clipped prompt equals the full arm with a brief over the clip cap", () => {
  const long = "HEAD\n" + "y".repeat(20000) + "\nLONG-BRIEF-TAIL";
  const r = sr("OLD-BODY");
  const stale = r.content.replace("OLD-BODY", "OLD-BODY edited");
  const manual = "# Handoff\n\n## Judgment\nonly this\n";
  for (const [pkt, sec] of [[manual, null], [r.content, null], [r.content, {}], [stale, r.summarySection], [r.content, { ...r.summarySection, end: r.summarySection.end - 1 }]]) {
    const c = render(pkt, "clipped", long, sec);
    assert.equal(c, render(pkt, "full", long, sec));
    assert.equal(count(c, "LONG-BRIEF-TAIL"), 1);
  }
});

test("binding: offset-only edit to a duplicate heading/body inside a worker title is rejected (full packet and brief)", () => {
  const brief = "DUP-BODY line\nsecond";
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "e2-bind-"));
  mkdirSync(join(root, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(root, "docs", "brainstorm", "dlane.md"), brief);
  const o = { lead: { id: "rn-x", title: "Lead" }, teamId: "t", teamName: "T", laneId: "dlane", laneName: "D", rootDir: root };
  const first = synthesizeHandoffPacket({ ...o, baseHome: mkdtempSync(join(process.env.TMPDIR || tmpdir(), "e2-home-")) });
  const heading = first.content.match(/## Lane Brainstorm Summary \([^\n]*\)/)[0];
  const r = synthesizeHandoffPacket({ ...o, baseHome: mkdtempSync(join(process.env.TMPDIR || tmpdir(), "e2-home-")),
    openWorkers: [{ id: "w1", title: `${heading}\n\n${brief}`, status: "running" }] });
  const s = r.summarySection;
  const dupStart = r.content.indexOf(brief);
  assert.ok(dupStart > 0 && dupStart < s.start, "duplicate occurs earlier in the packet");
  const moved = { ...s, start: dupStart, end: dupStart + brief.length };
  const full = render(r.content, "full", "x".repeat(5000));
  assert.equal(render(r.content, "clipped", "x".repeat(5000), moved), full);
  assert.ok(!render(r.content, "clipped", undefined, moved).includes("full text omitted here"));
  assert.ok(render(r.content, "clipped", undefined, s).includes("full text omitted here"));
  // Recomputing nothing else but swapping the nonce also fails.
  assert.equal(render(r.content, "clipped", "x".repeat(5000), { ...s, rev: "other" }), full);
});

test("malformed sidecar field values (object with null conversion, array, null, nested) never throw: full render", () => {
  const r = sr("OLD-BODY line\nsecond");
  const s = r.summarySection;
  const evil = () => Object.assign(Object.create(null), { x: 1 });
  const vals = [evil(), [evil()], [[evil()]], null, { a: { b: evil() } }, [], {}, [null]];
  const full = render(r.content, "full", "x".repeat(5000));
  for (const k of ["start", "end", "sha256", "sectionSha256", "rev", "bind"]) {
    for (const v of vals) {
      const b = { ...s, [k]: v };
      let out;
      assert.doesNotThrow(() => { out = render(r.content, "clipped", "x".repeat(5000), b); }, `${k}`);
      assert.equal(out, full, k);
    }
  }
});
