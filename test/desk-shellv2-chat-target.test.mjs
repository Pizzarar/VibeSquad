import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { resolveRightChatTarget, rightChatFor } from "../src/skyZonesLogic.ts";

const member = (id, laneId, kind = "lead", status = "idle") => ({ kind, laneId, agent: { id, status, labels: { role: kind, lane: laneId } }, state: status });
/** A project view: `overlord` = live hub-lane lead, `leads` = live lane leads by lane id. */
function project(id, { overlord = false, leads = [] } = {}) {
  const hub = { id, name: `${id} desk`, hub: true };
  const lanes = [hub, ...leads.map(l => ({ id: l, name: `${l} lane` }))];
  const members = [...(overlord ? [member(`ovl-${id}`, id)] : []), ...leads.map(l => member(`lead-${id}-${l}`, l))];
  const team = { id, name: id, color: "#fff", lanes };
  return {
    team, members, needsYou: 0, running: 0, unsorted: [],
    lanes: lanes.map(lane => ({ lane, lead: members.find(m => m.laneId === lane.id) ?? null, duplicateLeads: [], brainstorm: null, duplicateBrainstorms: [], topicBrainstorms: [], members: members.filter(m => m.laneId === lane.id) })),
  };
}

test("chat recipient label names exactly the agent that is posted to, in every availability case", () => {
  const cases = [
    ["hub up, no project", [project("vibesquad", { overlord: true })], null, "hub-overlord", "ovl-vibesquad", /^hub Overlord$/],
    ["hub up, project has Overlord", [project("vibesquad", { overlord: true }), project("site", { overlord: true })], "site", "project-overlord", "ovl-site", /^Overlord$/],
    ["hub up, project has none", [project("vibesquad", { overlord: true }), project("site", { leads: ["feat"] })], "site", "hub-overlord", "ovl-vibesquad", /^hub Overlord$/],
    ["hub down + project Overlord", [project("vibesquad"), project("site", { overlord: true })], "site", "project-overlord", "ovl-site", /^Overlord$/],
    ["hub down, lane lead of the selected project", [project("vibesquad", { leads: ["a"] }), project("site", { leads: ["feat"] })], "site", "lane-lead", "lead-site-feat", /feat lane Lead · site/],
    ["hub down, no project selected: any live lead", [project("vibesquad"), project("site", { leads: ["feat"] })], null, "any-lead", "lead-site-feat", /feat lane Lead · site/],
  ];
  for (const [name, views, projectId, kind, id, label] of cases) {
    const target = resolveRightChatTarget(views, projectId);
    assert.equal(target.kind, kind, name);
    assert.equal(target.agent?.id, id, `${name}: POST target`);
    assert.match(target.label, label, `${name}: recipient label`);
    if (kind === "lane-lead" || kind === "any-lead") assert.match(target.note, /hub Overlord isn't running/, `${name}: explicit reason`);
  }
  const none = resolveRightChatTarget([project("vibesquad"), project("site")], "site");
  assert.equal(none.kind, "none");
  assert.equal(none.agent, null);
  assert.match(none.note, /hub Overlord isn't running/);
  assert.equal(resolveRightChatTarget([], null).kind, "none");
  const closed = project("site", { leads: ["feat"] });
  closed.lanes[1].lead.agent.status = "closed";
  assert.equal(resolveRightChatTarget([closed], "site").kind, "none", "a closed lead is not a live recipient");
});

test("a project without its own Overlord gets the start screen, never another chat unless it was chosen", () => {
  const hub = project("vibesquad", { overlord: true });
  for (const [name, site] of [["no agents", project("site")], ["a live lead, no Overlord", project("site", { leads: ["feat"] })]]) {
    const chat = rightChatFor([hub, site], "SITE", null);
    assert.equal(chat.target.agent, null, `${name}: nobody to post to`);
    assert.equal(chat.start, site, `${name}: starts this project, not the hub`);
    assert.equal(chat.other.agent.id, "ovl-vibesquad", name);
    const picked = rightChatFor([hub, site], "site", "ovl-vibesquad");
    assert.equal(picked.target.agent.id, "ovl-vibesquad", name);
    assert.equal(picked.start, site, `${name}: the way back stays`);
    assert.equal(rightChatFor([hub, site], "site", "ovl-gone").target.agent, null, `${name}: an old pick never moves to another agent`);
  }
  const down = rightChatFor([project("vibesquad"), project("site", { leads: ["feat"] })], "site", null);
  assert.equal(down.target.agent, null);
  assert.equal(down.other.agent.id, "lead-site-feat");
  assert.equal(rightChatFor([project("vibesquad"), project("site")], "site", null).other, undefined, "nobody else to message");
  // Once live, the project's own Overlord wins over an earlier pick.
  const live = rightChatFor([hub, project("site", { overlord: true })], "site", "ovl-vibesquad");
  assert.deepEqual([live.target.agent.id, live.start], ["ovl-site", undefined]);
});

test("the hub, All projects and an unknown project keep their chat", () => {
  const views = [project("vibesquad", { overlord: true }), project("site")];
  for (const id of ["vibesquad", null, "gone"]) {
    assert.deepEqual(rightChatFor(views, id, null), { target: resolveRightChatTarget(views, id), start: undefined }, String(id));
  }
  const down = [project("vibesquad", { leads: ["a"] })];
  assert.equal(rightChatFor(down, "vibesquad", null).target.agent.id, "lead-vibesquad-a");
});

test("the right stack posts only to the resolved target and offers a start action when nobody is live", () => {
  const src = readFileSync(new URL("../src/ShellV2RightStack.tsx", import.meta.url), "utf8");
  assert.match(src, /const overlord = target\.agent \?\? undefined;/);
  assert.match(src, /<AgentDrawer key=\{handoffMountKey\(overlord\)\} agent=\{overlord\}/);
  assert.match(src, /data-target-id=\{overlord\.id\}/);
  assert.match(src, /Start Overlord/);
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

for (const [width, height] of [[840, 720], [1280, 720], [1600, 900]]) {
  for (const view of ["home", "decisions"]) {
    test(`hub down: ${view} at ${width}x${height} offers a composer with an explicit recipient line`, { skip }, async t => {
      await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
        const { page } = await openPage({
          url: baseUrl + `/?demo=1&view=${view}`,
          contextOptions: { viewport: { width, height } },
          initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
          routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
        });
        const chat = page.locator("#shell-v2-overlord-chat");
        const area = chat.locator("textarea").first();
        await area.waitFor({ timeout: 15_000 });
        const to = chat.getByTestId("shell-v2-right-chat-to");
        await to.waitFor({ state: "visible" });
        assert.match(await to.innerText(), /^To: .+ — hub Overlord isn't running$/);
        assert.ok(await to.getAttribute("data-target-id"), "recipient carries the POST target id");
        assert.match(await area.getAttribute("placeholder") ?? "", /^Steer .*Lead/, "composer names the same recipient");
        const box = await area.boundingBox();
        assert.ok(box && box.y + box.height <= height, `composer in view: ${JSON.stringify(box)}`);
      });
    });
  }
}

test("at 840x720 the project cockpit keeps its composer in view on arrival", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad",
      contextOptions: { viewport: { width: 840, height: 720 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
    });
    const area = page.locator("#shell-v2-overlord-chat textarea").first();
    await area.waitFor({ timeout: 15_000 });
    const box = await area.boundingBox();
    assert.ok(box && box.y + box.height <= 720, `composer in view: ${JSON.stringify(box)}`);
  });
});
