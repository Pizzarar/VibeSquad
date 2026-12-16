import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchBlueprintRewire, resolveBlueprintTargets } from "../src/blueprintDispatch.ts";
import { formatRewirePrompt } from "../src/blueprintRewire.ts";

const agent = (role, details = {}) => ({
  id: `rn-${role}`, title: role, status: "idle", labels: { team: "studio", role }, ...details,
});
const lead = agent("lead");
const buddy = agent("brainstorm");
const worker = agent("worker");
const context = { projectId: "studio" };

test("Blueprint prioritizes the live project Lead, Buddy, then another live member", () => {
  assert.deepEqual(resolveBlueprintTargets([worker, buddy, lead], context), {
    defaultTarget: lead, eligible: [lead, buddy, worker],
  });
  assert.equal(resolveBlueprintTargets([worker, buddy], context).defaultTarget, buddy);
  assert.equal(resolveBlueprintTargets([worker], context).defaultTarget, worker);
  const resolved = { ...lead, labels: {}, teamId: "studio" };
  assert.deepEqual(resolveBlueprintTargets([resolved], context).eligible, [resolved]);
});

test("Blueprint lane Lead and Buddy outrank other project lanes", () => {
  const onLane = (member, lane) => ({ ...member, id: `${member.id}-${lane}`, labels: { ...member.labels, lane } });
  const blueprintLead = onLane(lead, "blueprint");
  const blueprintBuddy = onLane(buddy, "blueprint");
  const hubLead = onLane(lead, "vibesquad");
  const otherLead = onLane(lead, "other");
  assert.deepEqual(resolveBlueprintTargets([otherLead, hubLead, blueprintBuddy, blueprintLead], context).eligible,
    [blueprintLead, blueprintBuddy, hubLead, otherLead]);
});

test("Blueprint excludes archived, closed, retired, and foreign agents", () => {
  const agents = [
    ...["exited", "closed", "error", "archived"].map((status) => ({ ...lead, status })),
    { ...lead, title: "Lead (OLD)" }, { ...lead, title: "Former-lead" },
    agent("former-lead"), agent("former-brainstorm"),
    { ...buddy, archivedAt: "2026-01-01" }, { ...worker, teamId: "elsewhere" },
  ];
  assert.deepEqual(resolveBlueprintTargets(agents, context), { eligible: [], defaultTarget: undefined });
});

test("Blueprint posts to the chosen agent's runner input and surfaces runner errors", async (t) => {
  const intent = {
    action: "remove-dead", projectName: "Studio", projectRoot: "/project",
    source: { kind: "screen", file: "src/Old.tsx", line: 5, id: "old", label: "Old" },
  };
  const targets = resolveBlueprintTargets([lead, buddy], context);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  await dispatchBlueprintRewire(buddy.id, targets, intent);
  assert.deepEqual(fetch.mock.calls[0].arguments, ["/__vibesquad/runner/agents/rn-brainstorm/input", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: formatRewirePrompt(intent) }),
  }]);
  await assert.rejects(dispatchBlueprintRewire("rn-foreign", targets, intent), /live project agent/);
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementation(async () => Response.json({ error: "Runner rejected input" }, { status: 409 }));
  await assert.rejects(dispatchBlueprintRewire(buddy.id, targets, intent), /Runner rejected input/);
});
