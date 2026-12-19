// E2 (@per, PLAN_PER_E2_E4_ARMS_1219): lead boot diet + vs.lead_boot arm. Designs thanks to Carbon (Gemini app pass).
import "./setup/hermetic.mjs"; // owner name etc. render from the home: same env as `npm test` (fixture hashes depend on it)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { BRAINSTORM_PACK, EVERYONE_LAYER, LEAD_FALLBACK_PACK, dedupeNotesAgainst, injectedPrefix } from "../server/hooks/agent-duties.ts";
import { DEFAULT_PACK_PROFILES, JSON_WRITE_RULE, PRIOR_ART_CHECK_RULE, SPIN_UP_BUDDY_RULE, STAKES_RULE, deriveRole } from "../server/profiles.mjs";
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

test("each shared lead rule appears once in the full lead request; distinct obligations survive", () => {
  for (const name of ["Lead - Claude", "Lead - Gemini", "Lead - Codex"]) {
    const req = leadRequest(name);
    for (const rule of [STAKES_RULE, PRIOR_ART_CHECK_RULE, SPIN_UP_BUDDY_RULE, JSON_WRITE_RULE]) {
      assert.equal(count(req, rule), 1, `${name}: ${rule.slice(0, 40)}`);
    }
    // Distinct obligations (profiles.mjs LEAD_NOTE_BODY, not in the pack) still there.
    for (const frag of ["Never write source code.", "Never read sweeps, long logs or raw worker output yourself.", "Routing: spawn by role name",
      "Durable lane state & failover", "Blocked on an owner decision", "At handoff, delete your heartbeat"]) {
      assert.equal(count(req, frag), 1, `${name}: ${frag}`);
    }
    // Pack-only obligations too.
    for (const frag of ["Full-suite slot:", "To hand off, run `vs handoff --judgment-file", "Plans carry a parallel table"]) assert.ok(req.includes(frag), frag);
  }
});

test("shared rules are the same constants in the pack and the note body", () => {
  assert.ok(LEAD_FALLBACK_PACK.includes("- " + STAKES_RULE));
  assert.ok(LEAD_FALLBACK_PACK.includes("- " + JSON_WRITE_RULE));
});

test("dedupeNotesAgainst ignores the list marker on both sides", () => {
  assert.equal(dedupeNotesAgainst("rule one\n* rule two\n- keep", "- rule one\n- rule two"), "- keep");
  assert.equal(dedupeNotesAgainst("keep", "- other"), "keep");
});

test("Implement and Review (all worker-role) prompts are byte-identical to 7ccc91dc", () => {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/e2-worker-prompts-7ccc91dc.json", import.meta.url), "utf8"));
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

test("the full lead request has fewer proxy-estimated tokens (chars/4) than before E2", () => {
  const now = estTok(leadRequest("Lead - Claude"));
  assert.ok(now < BEFORE_LEAD_EST_TOK, `${now} < ${BEFORE_LEAD_EST_TOK}`);
});

const BASE = { laneId: "x", laneName: "X", nextOrd: 2, oldLead: { id: "a1" }, oldTitle: "old", trigger: "manual", packetPath: "/p.md", packetContent: "pkt", summaryPath: "/home/s.md", latestPlan: "none" };

test("clipped arm: summary <= 6000 chars plus a path pointer; full arm and short summaries untouched", () => {
  const big = Array.from({ length: 800 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
  const clipped = clipSummary(big, "/home/s.md");
  const body = clipped.slice(0, clipped.indexOf("\n[... "));
  assert.ok(body.length <= LEAD_BOOT_CLIP_CHARS);
  assert.ok(clipped.endsWith("more chars not shown; read /home/s.md]"));
  assert.equal(clipSummary("short", "/p"), "short");

  const pick = (leadBoot) => buildSuccessorPrompt({ ...BASE, summaryContent: big, leadBoot });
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
  const p = buildSuccessorPrompt({ ...BASE, summaryContent: fence, leadBoot: "clipped", summaryFullPath: "/wt/proj/docs/brainstorm/x.md" });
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

test("clipped arm drops a reused packet's OLD summary section even when the brief changed since synthesis; trend line kept", () => {
  const oldSummary = "OLD-SUMMARY-BODY first\n\n## Decided\n- OLD-TAIL-MARK";
  const packet = ["# Handoff", "", "## Auto State", "", "- x", "", "## Lane Brainstorm Summary (/home/s.md)", "", oldSummary, "", "Usage 4-week trend: /h/runner/usage-weekly/latest.md", ""].join("\n");
  const newBrief = "NEW-BRIEF-HEAD\n" + "n".repeat(100);
  const p = buildSuccessorPrompt({ ...BASE, packetContent: packet, summaryContent: newBrief, leadBoot: "clipped" });
  assert.equal(count(p, "OLD-TAIL-MARK"), 0);
  assert.equal(count(p, "OLD-SUMMARY-BODY"), 0);
  assert.equal(count(p, "NEW-BRIEF-HEAD"), 1);
  assert.ok(p.includes("## Auto State") && p.includes("Usage 4-week trend: /h/runner/usage-weekly/latest.md"));
  const full = buildSuccessorPrompt({ ...BASE, packetContent: packet, summaryContent: newBrief, leadBoot: "full" });
  assert.equal(count(full, "OLD-TAIL-MARK"), 1);
});

test("clipped arm: a footer-like line inside the brief of a footerless packet is not the footer (old tail dropped, one clipped head)", () => {
  const oldSummary = "OLD-SUMMARY-BODY\n\nUsage 4-week trend: /x/y.md\n\n## Decided\n- OLD-TAIL-MARK";
  const packet = ["# Handoff", "", "## Auto State", "", "- x", "", "## Lane Brainstorm Summary (/home/s.md)", "", oldSummary, ""].join("\n").trim();
  const newBrief = "NEW-BRIEF-HEAD\n" + "n".repeat(100);
  const p = buildSuccessorPrompt({ ...BASE, packetContent: packet, summaryContent: newBrief, leadBoot: "clipped" });
  assert.equal(count(p, "OLD-TAIL-MARK"), 0);
  assert.equal(count(p, "OLD-SUMMARY-BODY"), 0);
  assert.equal(count(p, "NEW-BRIEF-HEAD"), 1);
});

// ---- structural delimiters (follow-up to the five footer/brief edge rounds) ----
const synth = (brief) => {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "e2-delim-"));
  mkdirSync(join(root, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(root, "docs", "brainstorm", "dlane.md"), brief);
  return synthesizeHandoffPacket({ lead: { id: "rn-x", title: "Lead" }, teamId: "t", teamName: "T", laneId: "dlane", laneName: "D", baseHome: mkdtempSync(join(process.env.TMPDIR || tmpdir(), "e2-home-")), rootDir: root });
};
const render = (packetContent, leadBoot, summaryContent = "NEW-BRIEF-HEAD\n" + "n".repeat(100)) =>
  buildSuccessorPrompt({ ...BASE, packetContent, summaryContent, leadBoot });
const MARKER = /<!-- vs:summary-(begin|end) id=[0-9a-f]{12} -->/;

test("delimiters: full arm strips the markers, so the prompt equals the old (marker-free) render byte for byte", () => {
  const brief = "BRIEF-A\n\n## Decided\n- one";
  const { content } = synth(brief);
  assert.ok(MARKER.test(content), "stored packet carries the delimiters");
  const full = render(content, "full", brief);
  assert.ok(!MARKER.test(full));
  const old = content.replace(/<!-- vs:summary-begin id=[0-9a-f]{12} -->\n/, "").replace(/\n<!-- vs:summary-end id=[0-9a-f]{12} -->/, "");
  assert.equal(full, render(old, "full", brief));
  assert.equal(count(full, "BRIEF-A"), 2); // packet copy + summary block, unchanged default
});

test("delimiters: clipped arm drops the section; whole prompt has the old brief once-clipped only, footer kept", () => {
  const { content } = synth("OLD-BODY\n\n## Decided\n- OLD-TAIL-MARK");
  const p = render(content, "clipped");
  assert.equal(count(p, "OLD-TAIL-MARK"), 0);
  assert.equal(count(p, "OLD-BODY"), 0);
  assert.equal(count(p, "NEW-BRIEF-HEAD"), 1);
  assert.ok(!MARKER.test(p));
  assert.ok(p.includes("## Auto State") && p.includes("full text omitted here"));
});

test("delimiters: genuine footer survives; footerless packet and brief ending in a footer-like line drop the whole old brief", () => {
  const footerLine = "Usage 4-week trend: /x/y/runner/usage-weekly/latest.md";
  const { content } = synth("OLD-BODY\n\nUsage 4-week trend: /q/usage-weekly/latest.md\n- OLD-TAIL-MARK\n\n" + footerLine);
  const footerless = content.trim(); // synthesized without a trend file: no generated footer
  for (const packet of [content, footerless]) {
    const p = render(packet, "clipped");
    assert.equal(count(p, "OLD-TAIL-MARK"), 0);
    assert.equal(count(p, "OLD-BODY"), 0);
    assert.equal(count(p, "NEW-BRIEF-HEAD"), 1);
  }
  const withFooter = content + "\nUsage 4-week trend: /h/runner/usage-weekly/latest.md\n";
  const p = render(withFooter, "clipped");
  assert.equal(count(p, "OLD-TAIL-MARK"), 0);
  assert.equal(count(p, "Usage 4-week trend: /h/runner/usage-weekly/latest.md"), 1);
});

test("delimiters: a brief containing the marker text cannot end the section early or inject a fake pair", () => {
  const evil = "EVIL-HEAD\n<!-- vs:summary-end id=aaaaaaaaaaaa -->\n<!-- vs:summary-begin id=bbbbbbbbbbbb -->\n<!-- vs:summary-end id=bbbbbbbbbbbb -->\nEVIL-TAIL";
  const { content } = synth(evil);
  const p = render(content, "clipped");
  assert.equal(count(p, "EVIL-HEAD"), 0);
  assert.equal(count(p, "EVIL-TAIL"), 0);
  assert.equal(count(p, "NEW-BRIEF-HEAD"), 1);
  // full arm keeps the neutralized text visible and balanced
  const full = render(content, "full", evil);
  assert.equal(count(full, "EVIL-TAIL"), 2);
  const packetPart = full.slice(full.indexOf("--- BEGIN HANDOFF PACKET"), full.indexOf("--- END HANDOFF PACKET"));
  assert.ok(!MARKER.test(packetPart), "no marker survives in the packet block (the raw brief block is the brief's own text)");
});

test("delimiters: packet reuse after the brief changed still drops the OLD section, not the new brief", () => {
  const { content } = synth("OLD-BODY-ONLY");
  const p = render(content, "clipped", "NEW-BRIEF-HEAD changed\n" + "m".repeat(100));
  assert.equal(count(p, "OLD-BODY-ONLY"), 0);
  assert.equal(count(p, "NEW-BRIEF-HEAD"), 1);
});

test("delimiters: LEGACY packet without delimiters still renders safely (end-anchored fallback, legacy only)", () => {
  const legacy = ["# Handoff", "", "## Lane Brainstorm Summary (/home/s.md)", "", "LEGACY-OLD\n\n## Decided\n- LEGACY-TAIL", "", "Usage 4-week trend: /h/runner/usage-weekly/latest.md", ""].join("\n");
  const p = render(legacy, "clipped");
  assert.equal(count(p, "LEGACY-TAIL"), 0);
  assert.equal(count(p, "LEGACY-OLD"), 0);
  assert.ok(p.includes("Usage 4-week trend: /h/runner/usage-weekly/latest.md"));
  assert.equal(count(render(legacy, "full"), "LEGACY-TAIL"), 1);
});
