import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { laneWorkingDir } from "../server/brief-path.mjs";
import { COORDINATOR_PROFILES, COORDINATOR_PROVIDERS } from "../server/coordinator-profiles.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { fetchHubCwd, overlordProfile, spinUpOverlord } from "../src/skyZonesLogic.ts";

// The registry shape of the owner's report: the hub lane id differs from the project id, and no agent exists.
const lanes = [
  { id: "load-bearing", name: "Load Bearing", hub: true, state: "pinned" },
  { id: "bug-runner-14", name: "Bug Runner", kind: "bug", hidden: true, standing: true, state: "pinned" },
];
const team = { id: "team-load-bearing", name: "Load Bearing", color: "#00f0ff", lanes, paths: ["Load-Bearing"] };
const hubTeam = { id: "vibesquad", name: "VibeSquad", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }], paths: ["VibeSquad"] };
const viewOf = t => ({ team: t, members: [], needsYou: 0, running: 0, unsorted: [],
  lanes: t.lanes.map(lane => ({ lane, lead: null, duplicateLeads: [], brainstorm: null, duplicateBrainstorms: [], topicBrainstorms: [], members: [] })) });
const profiles = { profiles: COORDINATOR_PROFILES, providers: COORDINATOR_PROVIDERS.map(p => ({ ...p, status: "active", disabled: false })) };

test("starting an Overlord in a project with no agents targets that project's team, hub lane and folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-start-overlord-"));
  try {
    for (const dir of ["VibeSquad", "Load-Bearing"]) mkdirSync(join(root, dir));
    const start = async paths => {
      const registry = [hubTeam, { ...team, paths }];
      const view = viewOf(registry[1]);
      let req;
      await spinUpOverlord(view, {
        spawn: async r => ((req = r), { id: "new" }),
        profile: overlordProfile(view, profiles),
        // The page asks the server; the same folder lookup answers here.
        resolveCwd: hub => fetchHubCwd(hub, async url => {
          const q = new URL(url, "http://x").searchParams;
          return { ok: true, json: async () => ({ cwd: laneWorkingDir(q.get("teamId"), q.get("lane"), join(root, "VibeSquad"), registry) }) };
        }),
      });
      return req;
    };
    const req = await start(team.paths);
    assert.equal(req.cwd, join(root, "Load-Bearing"));
    assert.deepEqual([req.labels.team, req.labels.lane, req.labels.role], ["team-load-bearing", "load-bearing", "lead"]);
    assert.match(req.prompt, /Overlord \(hub lead\) of the Load Bearing/);
    await assert.rejects(() => start([]), /No project folder found for Load Bearing/, "no folder: a refusal, never VibeSquad's folder");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const agentOf = (id, teamId, lane, role = "lead") => ({ id, title: "Overlord", status: "idle", provider: "claude", cwd: "/workspace/x", labels: { team: teamId, lane, role } });

for (const { width, height, skin, lead } of [
  { width: 1920, height: 1080, skin: "final-mock" }, { width: 1920, height: 1080, skin: "off", lead: true },
  { width: 1280, height: 800, skin: "final-mock", lead: true }, { width: 320, height: 720, skin: "off" },
]) test(`Load Bearing with ${lead ? "a lead but no Overlord" : "no agents"} at ${width} (${skin}): start, fail, try again, live`, { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const spawns = [];
    let release;
    const fresh = agentOf("rn-new", team.id, "load-bearing");
    const roster = [agentOf("rn-hub", "vibesquad", "hub"), ...(lead ? [agentOf("rn-lead", team.id, "art")] : [])];
    const teams = [hubTeam, { ...team, lanes: [...lanes, { id: "art", name: "Art", state: "pinned" }] }];
    const { page } = await openPage({
      contextOptions: { viewport: { width, height } },
      initScript: `localStorage.setItem("vs.skin", "${skin}"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class { constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(roster)} }) }); }, 0); } close() {} };`,
      routeHandlers: [
        ["**/api/teams", r => r.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad", team.id] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/brainstorm-summary?*", r => r.fulfill({ json: { ok: true, content: "", cwd: "/projects/Load-Bearing" } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/runner\/(?:agents|spawn)$/, async r => {
          if (r.request().method() !== "POST") return r.fallback();
          spawns.push(r.request().postDataJSON());
          if (spawns.length === 1) return r.fulfill({ status: 500, json: { error: "runner is busy" } });
          await new Promise(ok => { release = ok; });
          return r.fulfill({ json: { agent: fresh } });
        }],
      ],
      url: `${baseUrl}/?team=${team.id}`,
    });
    if (width === 320) {
      const empty = page.getByTestId("phone-empty");
      await page.getByTestId("phone-cockpit").waitFor();
      assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
      assert.equal(await page.locator("#shell-v2-phone-tab-home").getAttribute("aria-selected"), "true");
      await page.locator("#shell-v2-phone-tab-chat").click();
      assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
      await empty.getByText("Load Bearing has no Overlord running.").waitFor();
      await empty.getByRole("button", { name: "Start Overlord" }).click();
      await empty.getByRole("alert").getByText(/runner is busy/).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll");
      if (process.env.START_OVERLORD_SHOTS) await page.screenshot({ path: `${process.env.START_OVERLORD_SHOTS}/phone.png` });
      await empty.getByRole("button", { name: "Start Overlord" }).click();
      await empty.getByRole("button", { name: "Starting…" }).waitFor();
      while (!release) await page.waitForTimeout(20);
      release();
      await empty.waitFor({ state: "detached" });
    } else {
      const chat = page.locator("#shell-v2-overlord-chat");
      const own = chat.getByTestId("shell-v2-no-overlord");
      await own.getByText(/Load Bearing has no Overlord running/).waitFor();
      assert.equal(await chat.locator(".composer textarea").count(), 0, "no box that would reach another Overlord");
      const box = own.getByRole("textbox", { name: "First message for Load Bearing's Overlord" });
      await box.fill("build the bridge");
      // The second choice names whose chat it is, and leads back.
      await own.getByRole("button", { name: "Message VibeSquad's Overlord instead" }).click();
      assert.equal(await chat.getByTestId("shell-v2-right-chat-to").getAttribute("data-target-id"), "rn-hub");
      assert.equal(await chat.locator(".composer textarea").first().inputValue(), "", "the project's draft does not follow into the hub chat");
      await chat.getByRole("button", { name: "Back to Load Bearing" }).click();
      assert.equal(await box.inputValue(), "build the bridge");
      if (process.env.START_OVERLORD_SHOTS) await page.screenshot({ path: `${process.env.START_OVERLORD_SHOTS}/${width}-${skin}.png` });
      const startBtn = own.getByTestId("shell-v2-start-overlord");
      const [b, c] = [await startBtn.boundingBox(), await chat.boundingBox()];
      assert.ok(b.x >= c.x && b.x + b.width <= c.x + c.width && b.y + b.height <= height, "button inside the chat");
      await startBtn.click();
      await own.getByRole("alert").getByText(/Could not start the Overlord for Load Bearing: .*runner is busy/).waitFor();
      assert.equal(await box.inputValue(), "build the bridge");
      await startBtn.click();
      await own.getByText(/Starting an Overlord for/).waitFor();
      assert.equal(await startBtn.isDisabled(), true, "no second start while one runs");
      while (!release) await page.waitForTimeout(20);
      release();
      await chat.locator('[data-target-id="rn-new"]').waitFor({ state: "attached" });
      await page.waitForFunction(() => document.querySelector("#shell-v2-overlord-chat .composer textarea")?.value === "build the bridge");
    }
    assert.equal(spawns.length, 2);
    const text = JSON.stringify(spawns[1]);
    assert.match(text, /"team":"team-load-bearing"/);
    assert.match(text, /"lane":"load-bearing"/);
    assert.match(text, /"cwd":"\/projects\/Load-Bearing"/);
  });
});
