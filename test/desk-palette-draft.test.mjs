import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// idea-3577: in the cockpit guard branch (fold ON, .shell-v2-cockpit-grid present, no .shell-v2-right-stack on screen),
// CommandPalette must stage the draft under the resolved One Chat agent (same as draftInOneChat / boundRouting.chat),
// include draftContextPrefix so the subject is preserved, and name that chat in its feedback message.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const mkAgent = (id, title, team, lane, role) => ({
  id,
  title,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  labels: { team, lane, role },
});

const TEAM_GARDEN = { id: "garden", name: "Garden", paths: ["garden"], lanes: [{ id: "garden", name: "Garden desk", hub: true }, { id: "beds", name: "Beds" }] };
const TEAM_HUB = { id: "vibesquad", name: "VibeSquad", paths: ["vibesquad"], lanes: [{ id: "vibesquad", name: "Hub", hub: true }] };
const TEAM_ORPHAN = { id: "orphan", name: "Orphan", paths: ["orphan"], lanes: [{ id: "orphan", name: "Orphan desk", hub: true }, { id: "work", name: "Work" }] };

async function runCockpitGuard(t, { teams, agents, initialTeam, bindQuery, bindOption, ask, existingDraft, expectOpenTeam, allowUnassigned = false, pickOther }, check) {
  assert.ok(!skip, skip);
  const sends = [];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const draftSeed = existingDraft
      ? Object.entries(existingDraft).map(([k, v]) => `localStorage.setItem(${JSON.stringify(`vs.draft:${k}:draft`)}, ${JSON.stringify(v)});`).join("\n")
      : "";
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1024, height: 800 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.firstRunDone", "1");
        if (!sessionStorage.getItem("__seeded")) {
          sessionStorage.setItem("__seeded", "1");
          ${draftSeed}
        }
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen();
              this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
            }, 0);
          }
          close() {}
        };`,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, (route) => route.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: teams.map((x) => x.id) } })],
        ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (route) => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", (route) => route.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/scheduler/status", (route) => route.fulfill({ json: { work: [], projects: {} } })],
        ["**/__vibesquad/proposals/find?*", (route) => route.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (route) => route.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/runner\/agents\/[^/]+\/input/, (route) => { sends.push(route.request().url()); return route.fulfill({ json: { ok: true } }); }],
      ],
      url: `${baseUrl}/?team=${encodeURIComponent(initialTeam)}&focus=1`,
    });

    await page.getByTestId("shell-v2-right-stack").waitFor();
    // Simulate fold-on cockpit with no One Chat on screen so CommandPalette takes the cockpit guard branch.
    await page.locator("#shell-v2-overlord-chat").evaluate((el) => { el.id = "gone"; }).catch(() => {});
    await page.evaluate(() => document.querySelectorAll(".shell-v2-right-stack").forEach((el) => el.classList.replace("shell-v2-right-stack", "gone-stack")));
    assert.equal(await page.locator(".shell-v2-cockpit-grid").count(), 1, "cockpit grid is present");
    assert.equal(await page.locator(".shell-v2-right-stack").count(), 0, "no One Chat stack on screen");

    await page.keyboard.press("Control+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const input = palette.getByTestId("command-palette-input");
    await input.fill(bindQuery);
    const row = palette.getByRole("button", { name: bindOption });
    await row.waitFor();
    if (!allowUnassigned) {
      assert.ok(!(await row.innerText()).includes("Unassigned"), `test fixture must assign ${bindQuery} to a real team, got: ${await row.innerText()}`);
    }
    await input.press("Tab");
    await palette.locator(".boring-palette-chip").waitFor();
    await input.fill(ask);
    await input.press("Enter");
    await palette.getByText(/Nothing was sent\./).waitFor();
    // Wait past the 300ms drafts.ts debounce so localStorage reflects the persisted draft.
    await page.waitForTimeout(500);

    const feedback = (await palette.getByRole("status").innerText()).trim();
    const inputValue = await input.inputValue();
    const urlTeam = await page.evaluate(() => new URLSearchParams(location.search).get("team"));
    const drafts = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith("vs.draft:"))));
    assert.deepEqual(sends, [], "cockpit guard never sends");

    let openedChat = null;
    // The palette named this recipient, so its chat is already open in place of the project's start screen.
    if (pickOther) await page.locator(`.gone-stack [data-target-id="${pickOther.id}"]`).waitFor({ state: "attached" });
    if (expectOpenTeam) {
      await page.goto(`${baseUrl}/?team=${encodeURIComponent(expectOpenTeam)}&focus=1`);
      // A fresh visit starts at the project's own start screen again; the draft waits in the chat it was meant for.
      if (pickOther) await page.getByRole("button", { name: pickOther.button }).click();
      const targetEl = page.locator("#shell-v2-overlord-chat [data-target-id]");
      await targetEl.waitFor({ state: "attached" });
      const targetId = await targetEl.getAttribute("data-target-id");
      const box = page.locator("#shell-v2-overlord-chat .composer textarea").first();
      await box.waitFor();
      openedChat = { targetId, value: await box.inputValue() };
    }

    await check({ feedback, inputValue, urlTeam, drafts, openedChat });
  });
}

test("bound worker stages under its project's One Chat with subject prefix, and opening One Chat shows it", (t) =>
  runCockpitGuard(t, {
    teams: [TEAM_GARDEN],
    agents: [
      mkAgent("rn-garden-ovl", "Garden Overlord", "garden", "garden", "lead"),
      mkAgent("rn-garden-worker", "Garden Worker", "garden", "beds", "worker"),
    ],
    initialTeam: "garden",
    bindQuery: "Garden Worker",
    bindOption: /^agent Garden Worker/,
    ask: "check the greenhouse",
    expectOpenTeam: "garden",
  }, ({ feedback, inputValue, drafts, openedChat }) => {
    assert.deepEqual(openedChat, { targetId: "rn-garden-ovl", value: "[agent: Garden Worker] check the greenhouse" });
    assert.equal(drafts["vs.draft:rn-garden-ovl:draft"], "[agent: Garden Worker] check the greenhouse");
    assert.equal(drafts["vs.draft:rn-garden-worker:draft"], undefined, "must not hide draft under the worker's key");
    assert.equal(feedback, "Added to the Overlord chat draft. Nothing was sent.");
    assert.equal(inputValue, "");
  })
);

test("same agent (project Overlord) stages once under its own One Chat key with subject prefix", (t) =>
  runCockpitGuard(t, {
    teams: [TEAM_GARDEN],
    agents: [
      mkAgent("rn-garden-ovl", "Garden Overlord", "garden", "garden", "lead"),
      mkAgent("rn-garden-worker", "Garden Worker", "garden", "beds", "worker"),
    ],
    initialTeam: "garden",
    bindQuery: "Garden Overlord",
    bindOption: /^agent Garden Overlord/,
    ask: "morning check",
  }, ({ feedback, inputValue, drafts }) => {
    assert.deepEqual(drafts, { "vs.draft:rn-garden-ovl:draft": "[agent: Garden Overlord] morning check" });
    assert.equal(feedback, "Added to the Overlord chat draft. Nothing was sent.");
    assert.equal(inputValue, "");
  })
);

test("existing draft in the resolved One Chat is preserved", (t) =>
  runCockpitGuard(t, {
    teams: [TEAM_GARDEN],
    agents: [
      mkAgent("rn-garden-ovl", "Garden Overlord", "garden", "garden", "lead"),
      mkAgent("rn-garden-worker", "Garden Worker", "garden", "beds", "worker"),
    ],
    initialTeam: "garden",
    bindQuery: "Garden Worker",
    bindOption: /^agent Garden Worker/,
    ask: "follow up",
    existingDraft: { "rn-garden-ovl": "Earlier note" },
    expectOpenTeam: "garden",
  }, ({ feedback, inputValue, drafts, openedChat }) => {
    assert.deepEqual(openedChat, { targetId: "rn-garden-ovl", value: "Earlier note\n[agent: Garden Worker] follow up" });
    assert.equal(drafts["vs.draft:rn-garden-ovl:draft"], "Earlier note\n[agent: Garden Worker] follow up");
    assert.equal(drafts["vs.draft:rn-garden-worker:draft"], undefined);
    assert.equal(feedback, "Added to the Overlord chat draft. Nothing was sent.");
    assert.equal(inputValue, "");
  })
);

test("project without an Overlord falls back to hub Overlord draft and names it", (t) =>
  runCockpitGuard(t, {
    teams: [TEAM_HUB, TEAM_ORPHAN],
    agents: [
      mkAgent("rn-hub-ovl", "Hub Overlord", "vibesquad", "vibesquad", "lead"),
      mkAgent("rn-orphan-worker", "Orphan Worker", "orphan", "work", "worker"),
    ],
    initialTeam: "orphan",
    bindQuery: "Orphan Worker",
    bindOption: /^agent Orphan Worker/,
    ask: "need a lead",
    expectOpenTeam: "orphan",
    pickOther: { id: "rn-hub-ovl", button: "Message VibeSquad's Overlord instead" },
  }, ({ feedback, inputValue, drafts, openedChat }) => {
    assert.deepEqual(openedChat, { targetId: "rn-hub-ovl", value: "[agent: Orphan Worker] need a lead" });
    assert.equal(drafts["vs.draft:rn-hub-ovl:draft"], "[agent: Orphan Worker] need a lead");
    assert.equal(drafts["vs.draft:rn-orphan-worker:draft"], undefined);
    assert.equal(feedback, "Added to the hub Overlord chat draft. Nothing was sent.");
    assert.equal(inputValue, "");
  })
);

test("no resolvable chat keeps the ask in the box and stages nothing", (t) =>
  runCockpitGuard(t, {
    teams: [TEAM_GARDEN],
    agents: [
      mkAgent("rn-garden-worker", "Garden Worker", "garden", "beds", "worker"),
    ],
    initialTeam: "garden",
    bindQuery: "Garden Worker",
    bindOption: /^agent Garden Worker/,
    ask: "nobody home",
  }, ({ feedback, inputValue, drafts }) => {
    assert.equal(feedback, "No Garden Worker chat to draft in here. Nothing was sent.");
    assert.equal(inputValue, "nobody home");
    assert.deepEqual(drafts, {});
  })
);

test("idea-3582: cross-project bound worker switches URL to that project's chat", (t) =>
  runCockpitGuard(t, {
    teams: [TEAM_HUB, TEAM_GARDEN],
    agents: [
      mkAgent("rn-hub-ovl", "Hub Overlord", "vibesquad", "vibesquad", "lead"),
      mkAgent("rn-garden-ovl", "Garden Overlord", "garden", "garden", "lead"),
      mkAgent("rn-garden-worker", "Garden Worker", "garden", "beds", "worker"),
    ],
    initialTeam: "vibesquad",
    bindQuery: "Garden Worker",
    bindOption: /^agent Garden Worker/,
    ask: "check garden from hub",
  }, ({ feedback, inputValue, urlTeam, drafts }) => {
    assert.equal(drafts["vs.draft:rn-garden-ovl:draft"], "[agent: Garden Worker] check garden from hub");
    assert.equal(drafts["vs.draft:rn-hub-ovl:draft"], undefined);
    assert.equal(urlTeam, "garden", "switches to the project whose One Chat received the draft");
    assert.equal(feedback, "Added to the Overlord chat draft. Nothing was sent.");
    assert.equal(inputValue, "");
  })
);

test("idea-3582: bound worker in _unassigned drafts to hub Overlord and switches to hub project", (t) =>
  runCockpitGuard(t, {
    teams: [TEAM_HUB, TEAM_GARDEN],
    agents: [
      mkAgent("rn-hub-ovl", "Hub Overlord", "vibesquad", "vibesquad", "lead"),
      mkAgent("rn-garden-ovl", "Garden Overlord", "garden", "garden", "lead"),
      { id: "rn-loose-worker", title: "Loose Worker", status: "idle", provider: "codex", cwd: "/workspace/loose", labels: { team: "_unassigned", role: "worker" } },
    ],
    initialTeam: "garden",
    bindQuery: "Loose Worker",
    bindOption: /^agent Loose Worker/,
    ask: "where should this go",
    allowUnassigned: true,
    expectOpenTeam: "vibesquad",
  }, ({ feedback, inputValue, urlTeam, drafts, openedChat }) => {
    assert.deepEqual(openedChat, { targetId: "rn-hub-ovl", value: "[agent: Loose Worker] where should this go" });
    assert.equal(drafts["vs.draft:rn-hub-ovl:draft"], "[agent: Loose Worker] where should this go");
    assert.equal(drafts["vs.draft:rn-garden-ovl:draft"], undefined);
    assert.equal(urlTeam, "vibesquad", "must switch to hub Overlord's project, never _unassigned");
    assert.equal(feedback, "Added to the hub Overlord chat draft. Nothing was sent.");
    assert.equal(inputValue, "");
  })
);
