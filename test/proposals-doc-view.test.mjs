import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { diffSinceRead } from "../server/doc-reads.mjs";
import {
  filterProposalsForView, formatDiffHunks, getAuthBadgeInfo, parsePresentationDefaults, summarizeDocDiff,
} from "../src/proposalsViewLogic.ts";

const proposal = {
  id: "prop-1", title: "Lane overview", summary: "Show the lane documents together.", status: "open", revision: 4,
  authorizationState: "none", refs: ["decision:123"],
  comparisons: [{ id: "cmp-1", label: "Documents", today: "Brief", proposed: "Brief and proposals" }],
  assumptions: [
    { id: "a1", text: "The owner will use both tabs", status: "unverified" },
    { id: "a2", text: "The brief already exists", status: "verified" },
  ],
  dissents: [
    { id: "d1", position: "Use one tab", status: "open" },
    { id: "d2", position: "Remove the brief", status: "addressed" },
  ],
};
const empty = { ...proposal, id: "prop-2", comparisons: [], assumptions: [], dissents: [] };

test("all and compact preserve order and expose the appropriate level of detail", () => {
  const all = filterProposalsForView([proposal, empty], "all");
  assert.deepEqual(all.map((item) => item.details), [proposal, empty]);
  const compact = filterProposalsForView([proposal, empty], "compact");
  assert.deepEqual(compact.map((item) => item.id), [proposal.id, empty.id]);
  assert.deepEqual(compact[0].counts, { comparisons: 1, assumptions: 2, dissents: 2 });
  assert.equal(compact[0].title, proposal.title);
  assert.equal(compact[0].status, proposal.status);
  assert.equal(compact[0].auth.state, "none");
  assert.equal(compact[0].details, undefined);
  assert.deepEqual(compact[0].comparisons, []);
  assert.deepEqual(compact[0].assumptions, []);
  assert.deepEqual(compact[0].dissents, []);
});

test("Authorized view keeps only current, build-eligible promises and their details", () => {
  const authorized = { ...empty, authorizationState: "authorized", promise: {
    kind: "explore", curiosity: "Can the menu be smaller?", experiment: "Try two variants", spendingLimit: { maxUnits: 1 },
  } };
  const visible = filterProposalsForView([
    proposal,
    { ...proposal, authorizationState: "authorized" },
    { ...authorized, authorizationState: "stale" },
    { ...authorized, authorizationState: "revoked" },
    { ...authorized, id: "rejected", status: "rejected" },
    { ...authorized, id: "superseded", status: "superseded" },
    authorized,
  ], "authorized");
  assert.deepEqual(visible.map(({ details }) => details), [authorized]);
});

test("focused views project comparison, unverified assumption, and open dissent rows", () => {
  const proposals = [proposal, empty];
  for (const [mode, field, ids] of [
    ["today-vs-proposed", "comparisons", ["cmp-1"]],
    ["open-assumptions", "assumptions", ["a1"]],
    ["open-dissent", "dissents", ["d1"]],
  ]) {
    const visible = filterProposalsForView(proposals, mode);
    assert.deepEqual(visible.map(({ id }) => id), [proposal.id]);
    assert.deepEqual(visible[0][field].map(({ id }) => id), ids);
    for (const other of ["comparisons", "assumptions", "dissents"].filter((key) => key !== field)) {
      assert.deepEqual(visible[0][other], []);
    }
  }
  assert.equal(proposal.assumptions.length, 2);
  assert.equal(proposal.dissents.length, 2);
});

test("presentation defaults use the first matching lesson in API order", () => {
  const ignored = { category: "process", title: "Compact", rule: "Use compact" };
  const presentation = (rule) => ({ category: "presentation", title: "Proposal view", rule });
  assert.equal(parsePresentationDefaults([]), "compact");
  assert.equal(parsePresentationDefaults([ignored, presentation("Show the latest proposals")]), "compact");
  for (const [rule, mode] of [
    ["Use compact", "compact"],
    ["Use Today-vs-Proposed", "today-vs-proposed"],
    ["Start with comparisons", "today-vs-proposed"],
    ["Show open dissent", "open-dissent"],
    ["Highlight assumptions", "open-assumptions"],
    ["Show all proposals", "all"],
    ["Use the Authorized view", "authorized"],
  ]) {
    assert.equal(parsePresentationDefaults([ignored, presentation(rule), presentation("Use compact")]), mode);
  }
  assert.equal(parsePresentationDefaults([presentation("Use compact"), presentation("Show all proposals")]), "compact");
});

test("presentation defaults only accept affirmative, unambiguous All and Authorized preferences", () => {
  const presentation = (rule) => ({ category: "presentation", title: "Proposal view", rule });
  for (const rule of [
    "All hands should review the proposals",
    "Authorized builds require a promise",
    "Don't show all proposals",
    "Do not use the Authorized view",
    "Never show all proposals",
    "Avoid the Authorized view",
  ]) {
    assert.equal(parsePresentationDefaults([presentation(rule)]), "compact", rule);
  }
  assert.equal(parsePresentationDefaults([presentation("Show all proposals with comparisons")]), "today-vs-proposed");
  assert.equal(parsePresentationDefaults([presentation("Use the Authorized view and show open dissent")]), "open-dissent");
  for (const rule of ["Do not use compact; show all proposals", "Show all proposals. Do not use compact."]) {
    assert.equal(parsePresentationDefaults([presentation(rule)]), "all", rule);
  }
  assert.equal(parsePresentationDefaults([
    presentation("Do not use compact"), presentation("Show all proposals"),
  ]), "all");
});

for (const rule of ["Show all proposals, do not use compact", "Do not use compact, show all proposals"]) {
  test(`presentation defaults honor the affirmative preference in "${rule}"`, () => {
    const lesson = { category: "presentation", title: "Proposal view", rule };
    assert.equal(parsePresentationDefaults([lesson]), "all");
  });
}

test("presentation defaults skip comma-separated lists of negated preferences", () => {
  const presentation = (rule) => ({ category: "presentation", title: "Proposal view", rule });
  for (const rule of ["Avoid compact, comparisons and dissent", "Avoid compact, assumptions, and use of comparisons"]) {
    const negativeList = presentation(rule);
    assert.equal(parsePresentationDefaults([negativeList]), "compact", rule);
    assert.equal(parsePresentationDefaults([negativeList, presentation("Use the Authorized view")]), "authorized", rule);
  }
});

test("presentation defaults retain Authorized beside a negated list in either order", () => {
  for (const rule of [
    "Use the Authorized view, avoid compact, comparisons and dissent",
    "Avoid compact, comparisons and dissent, use the Authorized view",
  ]) {
    const lesson = { category: "presentation", title: "Proposal view", rule };
    assert.equal(parsePresentationDefaults([lesson]), "authorized", rule);
  }
});

test("diff summaries format server line hunks, first reads, and proposal changes", () => {
  const brief = diffSinceRead("brief", "same\nnew", { snapshot: "same\nold" });
  assert.deepEqual(formatDiffHunks(brief.diff), ["  same", "- old", "+ new"]);
  assert.deepEqual(summarizeDocDiff(brief), {
    summary: "+1 / −1 lines", entries: [], lines: ["  same", "- old", "+ new"], truncated: false,
  });
  assert.equal(summarizeDocDiff(diffSinceRead("brief", "one", null)).summary, "No read saved yet.");
  assert.equal(summarizeDocDiff({ ...brief, changed: false }).summary, "No changes since last read.");
  const previous = { proposals: [proposal, { ...empty, title: "Previous" }] };
  const current = { proposals: [
    { ...proposal, title: "Updated", revision: 5 }, { ...empty, id: "prop-3", title: "Next" },
  ] };
  const diff = diffSinceRead("proposals", current, { snapshot: JSON.stringify(previous) });
  assert.deepEqual(summarizeDocDiff(diff).entries, [
    "Added Next (rev 4)", "Removed Previous (rev 4)", "Updated Updated (rev 4 → 5, title)",
  ]);
  assert.equal(summarizeDocDiff({ ...diff, truncated: true }).truncated, true);
});

test("authorization badges reflect server state and both revision numbers", () => {
  assert.equal(getAuthBadgeInfo(proposal).label, "Draft / Not authorized");
  assert.deepEqual(getAuthBadgeInfo({ ...proposal, authorizationState: "authorized" }), {
    state: "authorized", label: "Authorized (rev 4)", tone: "ok",
  });
  const stale = { ...proposal, authorizationState: "stale", buildAuthorization: { revision: 3 } };
  assert.equal(getAuthBadgeInfo(stale).label, "Stale (auth rev 3 / current rev 4)");
  assert.equal(getAuthBadgeInfo({ ...stale, authorizationState: "revoked" }).label, "Revoked");
  assert.equal(getAuthBadgeInfo({ revision: 4, buildAuthorization: { revision: 4 } }).state, "authorized");
  assert.equal(getAuthBadgeInfo({ revision: 4, buildAuthorization: { revision: 3 } }).state, "stale");
});

const source = (name) => readFileSync(new URL(`../src/${name}.tsx`, import.meta.url), "utf8");
const brief = source("BriefEditor");
const view = source("ProposalsDocView");

test("proposal filters only set React state and never drive fetching or agent messages", () => {
  assert.match(view, /aria-pressed=\{currentMode === view\} onClick=\{\(\) => setMode\(view\)\}/);
  assert.equal([...view.matchAll(/setMode\(/g)].length, 2);
  assert.doesNotMatch(view, /\bsendMessage\b/);
  assert.match(view, /\}, \[lane, team, teamScope\]\);/);
  assert.match(view, /filterProposalsForView\(data\?\.proposals \?\? \[\], currentMode\)/);
  assert.match(view, /"lessons\?category=presentation"/);
  assert.match(view, /useState<ProposalViewMode>\(DEFAULT_PROPOSAL_VIEW_MODE\)/);
});

test("only the owner’s hub proposal view requests the project list", () => {
  assert.match(view, /const teamScope = owner && .*isHubLane\(hit.team, hit.lane\)/);
  assert.match(view, /const query = docQuery\(lane, teamScope \|\| team\);\s*if \(teamScope\) query.set\("scope", "team"\);\s*request<ProposalResponse>/);
  assert.match(view, /filterProposalsForView\(data\?\.proposals \?\? \[\], currentMode\)/);
});

test("brief saves preserve the write guard and notify only when the owner opts in", () => {
  const save = brief.slice(brief.indexOf("const save ="), brief.indexOf("const over ="));
  assert.match(brief, /\[notifyBrainstorm, setNotifyBrainstorm\] = useState\(false\)/);
  assert.match(save, /briefShrinkWarning\(original, text\)[\s\S]*fetch\("\/__vibesquad\/brainstorm-summary"/);
  assert.match(save, /if \(owner && notifyBrainstorm && live\) \{[^{}]*?try \{\s*await sendMessage\(/);
  assert.equal([...brief.matchAll(/\bsendMessage\(/g)].length, 1);
  assert.doesNotMatch(brief, /proposals\/authorize/);
  assert.match(brief, /checked=\{notifyBrainstorm\}[\s\S]*Notify Brainstorm/);
});

test("brief entry point retains existing test IDs and both documents share the read controls", () => {
  assert.deepEqual([...brief.matchAll(/data-testid="([^"]+)"/g)].map((match) => match[1]).sort(), [
    "brief-edit-tab", "brief-editor-text", "brief-mermaid-preview", "brief-preview", "brief-preview-tab", "brief-save",
  ]);
  assert.match(brief, /useState<"brief" \| "proposals">\(initialView \? "proposals" : "brief"\)/);
  assert.match(brief, /setTab\("brief"\)\}>Brief<\/button>/);
  assert.match(brief, /setTab\("proposals"\); \}\}>Proposals<\/button>/);
  assert.match(brief, /<ProposalsDocView lane=\{laneId\} team=\{squadId\} owner=\{owner\}/);
  assert.match(brief, /<SinceLastRead[^>]*doc="brief"/);
  assert.match(view, /<SinceLastRead[^>]*doc="proposals"/);
  assert.match(view, /query.set\("doc", doc\)[\s\S]*doc-diff\?/);
  assert.match(view, /post\("doc-diff\/mark-read", \{ lane, team, doc \}\)/);
  assert.match(view, />Since last read<\/button>/);
  assert.match(view, /"Mark read"/);
});

test("proposal editing and explicit owner authorization have separate write paths", () => {
  const save = view.slice(view.indexOf("const saveEdit ="), view.indexOf("const changeAuthorization ="));
  assert.match(save, /mutate\("proposals", \{\s*action: `upsert-\$\{edit.kind\}`, proposalId: edit.proposal\?\.id, patch:/);
  assert.doesNotMatch(save, /authorize|sendMessage|changeAuthorization/);
  assert.match(view, /post<MutationResponse>\(path, \{ lane: laneId \?\? data\?\.laneId \?\? lane, team: data\?\.teamId \?\? team, \.\.\.payload \}\)/);
  assert.match(view, /if \(!owner \|\| busy \|\| edit \|\| !buildEligible\(proposal\)\) return/);
  assert.match(view, /mutate\("proposals\/authorize", \{\s*proposalId: proposal.id, revision: proposal.revision, targetSha: proposal.targetSha,\s*\}, proposal.laneId\)/);
  assert.match(view, /mutate\("proposals\/revoke-authorization", \{ proposalId: proposal.id \}, proposal.laneId\)/);
  assert.match(view, /changeAuthorization\(details, false\)\}>Authorize build \(rev \{revision\}\)/);
  assert.match(view, /changeAuthorization\(details, true\)\}>Revoke<\/button>/);
});
