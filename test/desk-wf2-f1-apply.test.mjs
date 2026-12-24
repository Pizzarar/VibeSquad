import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = mkdtempSync(join(tmpdir(), "vs-apply-"));
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [
  { id: "alpha", name: "Alpha", paths: [], lanes: [{ id: "ui" }] },
] }));
const {
  applyToProposal, assertAuthorizedPromise, authorizeProposalBuild, proposalBuildAuthState,
  readLaneProposals, revokeProposalBuild, upsertProposal,
} = await import("../server/proposals.mjs");
const owner = { kind: "owner", id: "owner" };
const source = { sourceRef: "message:rn-111/2026-12-15T14:00:00Z", text: "Test a smaller menu" };
const input = { ...source, kind: "explore", title: "Menu" };

test("capture stores intent and source without supplying terms or granting authority", () => {
  const { proposal } = applyToProposal("alpha", "new", { ...input, status: "accepted", buildAuthorization: {} }, owner, root);
  assert.equal(proposal.status, "draft");
  assert.equal(proposal.title, input.title);
  assert.equal(proposal.kind, "explore");
  assert.equal(proposal.promise, undefined);
  assert.equal(proposalBuildAuthState(proposal), "none");
  assert.equal(assertAuthorizedPromise("alpha", "new", proposal.id, root).authorized, false);
  const next = { sourceRef: "message:rn-222/123", text: "Try touch input too" };
  applyToProposal("alpha", "new", { ...input, ...next, proposalId: proposal.id }, owner, root);
  assert.deepEqual(readLaneProposals("alpha", "new", root).proposals[0].sourceRefs, [source, next]);
});

for (const state of ["none", "authorized", "stale", "revoked"]) {
  test(`append to legacy proposal preserves ${state} authorization and terms`, () => {
    const target = ["alpha", state];
    const patch = { id: "menu", title: "Original", summary: "Untouched", promise: {
      kind: "deliver", direction: "Ship", accountableLead: "lead", acceptanceScene: "Open menu",
      completionCondition: "Loads quickly", spendingLimit: { maxMinutes: 5 },
    } };
    upsertProposal(...target, patch, owner, root);
    const grant = { proposalId: patch.id, revision: 1 };
    if (state !== "none") authorizeProposalBuild(...target, grant, owner, root);
    if (state === "stale") upsertProposal(...target, patch, owner, root);
    if (state === "revoked") revokeProposalBuild(...target, grant, owner, root);
    const before = readLaneProposals(...target, root).proposals[0];
    const { proposal } = applyToProposal(...target, { ...input, proposalId: patch.id }, owner, root);
    assert.equal(proposalBuildAuthState(proposal), state);
    assert.deepEqual(proposal, { ...before, updatedAt: proposal.updatedAt, sourceRefs: [source] });
    assert.equal(assertAuthorizedPromise(...target, patch.id, root).authorized, state === "authorized");
  });
}

test("owner-only apply route validates its target and source before writing", async t => {
  const { getLocalToken } = await import("../server/auth.mjs");
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const api = createVibesquadMiddleware(root, {
    verifyAgent: async () => ({ id: "lead", role: "lead", team: "alpha", lane: "ui" }),
  });
  const server = http.createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function post(status, patch, headers = { "x-vibesquad-token": getLocalToken() }) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/__vibesquad/proposals/apply`, {
      method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ ...input, teamId: "alpha", laneId: "ui", ...patch }),
    });
    const body = await res.json();
    assert.equal(res.status, status, JSON.stringify(body));
    return body;
  }
  await post(403, { actor: owner }, { "x-vs-agent-id": "lead", "x-vs-agent-token": "verified" });
  await post(403, {}, {});
  for (const patch of [
    { teamId: "../alpha" }, { teamId: "" }, { laneId: null }, { lane: "redirect" }, { laneId: "a/b" },
    { proposalId: "" }, { proposalId: null }, { sourceRef: "bad" }, { sourceRef: "message:\nabc" },
    { kind: "execute" }, { title: 1 }, { text: "  " }, { text: "a".repeat(4001) },
  ]) await post(400, patch);
  await post(404, { proposalId: "missing" });
  assert.deepEqual(readLaneProposals("alpha", "ui", root).proposals, []);
  const result = await post(200, { title: undefined, kind: "deliver" });
  assert.deepEqual(result, { ok: true, proposalId: result.proposalId, stage: "captured" });
  assert.deepEqual(await post(200, { proposalId: result.proposalId }), result);
  const [record] = readLaneProposals("alpha", "ui", root).proposals;
  assert.equal(record.title, source.text);
  assert.equal(record.kind, "deliver");
  assert.deepEqual(record.sourceRefs, [source, source]);
});

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
test("owner sheet offers new and existing promises with a source preview and no authorize action", () => {
  assert.match(read("src/App.tsx"), /deviceRole === "owner" && !localReadOnly && <ApplyToPromiseSheet/);
  const sheet = read("src/ApplyToPromiseSheet.tsx");
  assert.match(sheet, /export function openApplyToPromise/);
  assert.match(sheet, /<blockquote[^>]+aria-label="Source excerpt"[^>]*>\{plain \? plainExcerptText\(excerpt\.text\) : excerpt\.text\}<\/blockquote>/);
  assert.match(sheet, /choices.map/);
  assert.match(sheet, /"Explore" : "Deliver"/);
  assert.match(sheet, /request\("\/apply"/);
  assert.doesNotMatch(sheet, /\/authorize/);
});

test("assistant action uses lead or hub Buddy context, including the original speaker after handoff", () => {
  const timeline = read("src/Timeline.tsx");
  assert.match(timeline, /pin.lead\?\.agent.id === agentId .*isHubPin\(pin\) && pin.brainstorm\?\.agent.id === agentId/);
  assert.match(timeline, /case "assistant_message":[^]*?openApplyToPromise\([^]*?formatObjectRef\("message", .+sourceAgentId .+agentId.+timestamp.+[^]*?>Apply to Promise</);
  assert.match(read("src/applyToPromise.css"), /:hover, .tl-selected.+:focus-within/);
});

test("playtest uses grouped native toggles in the dock and the feedback composer", () => {
  const toggle = read("godot/addons/vs_playtest/intent_toggle.gd");
  assert.match(toggle, /button.toggle_mode = true/);
  assert.match(toggle, /active.button_pressed = true/);
  assert.match(toggle, /✓ Note/);
  assert.match(toggle, /✓ Apply/);
  for (const file of ["dock", "overlay"]) assert.match(read(`godot/addons/vs_playtest/${file}.gd`), /_intent_toggle.display/);
});
