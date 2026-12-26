import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

function makeFixture(now) {
  const m = (min) => now - min * 60_000;
  const iso = (ms) => new Date(ms).toISOString();
  return {
    teams: {
      folders: [],
      teams: [
        {
          id: "proj-a",
          name: "Alpha App",
          color: "#9b72e8",
          paths: [],
          lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "combat", name: "Combat" }],
        },
      ],
    },
    decisions: [
      {
        id: "ny-draft-1",
        squad: "proj-a",
        squadName: "Alpha App",
        lane: "combat",
        ask: "Which parry buffer should playtest use?",
        decides: "Sets the timing window for the next build.",
        lean: "Enable 120ms buffer",
        alts: ["Enable 120ms buffer", "Keep 80ms strict window"],
        kind: "yesno",
        ts: m(12),
      },
      {
        id: "ny-other-2",
        squad: "proj-a",
        squadName: "Alpha App",
        lane: "combat",
        ask: "Turn on debug overlay?",
        decides: "Shows frame timing on screen.",
        lean: "Off by default",
        alts: ["Off by default", "On by default"],
        kind: "yesno",
        ts: m(5),
      },
    ],
    agents: [
      {
        id: "ag-overlord",
        title: "Overlord",
        status: "idle",
        cwd: "/workspace/alpha",
        updatedAt: iso(m(1)),
        labels: { team: "proj-a", lane: "hub", role: "lead" },
      },
    ],
  };
}

async function openMockDecide(t, { width = 1440, height = 900, failAnswer = false } = {}, body) {
  const fx = makeFixture(Date.now());
  const postedAnswers = [];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: fx.teams })],
        ["**/api/auth/status", (route) => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, localAccess: "owner" } })],
        ["**/__vibesquad/agents*", (route) => route.fulfill({ json: { agents: fx.agents } })],
        ["**/__vibesquad/owner/status*", (route) => route.fulfill({ json: { ok: true } })],
        ["**/__vibesquad/bugs/hits*", (route) => route.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        ["**/__vibesquad/runner/review-waiver", (route) => route.fulfill({ json: { grants: [] } })],
        ["**/__vibesquad/leave*", (route) => route.fulfill({ json: { projects: [{ id: "proj-a", keepBuilding: false }] } })],
        ["**/__vibesquad/decisions", (route) => route.fulfill({ json: { items: fx.decisions } })],
        ["**/__vibesquad/decisions/answer", async (route) => {
          const payload = route.request().postDataJSON();
          postedAnswers.push(payload);
          if (failAnswer) {
            await route.fulfill({
              json: {
                ok: true,
                results: (payload?.answers ?? []).map((a) => ({
                  id: a.id,
                  choice: a.choice,
                  status: "failed",
                  error: "runner unreachable",
                })),
              },
            });
            return;
          }
          await route.fulfill({
            json: {
              ok: true,
              results: (payload?.answers ?? []).map((a) => ({
                id: a.id,
                choice: a.choice,
                status: a.choice === "dismiss" ? "dismissed" : "delivered",
                summary: a.choice,
                target: "ag-overlord",
                via: "asker",
              })),
            },
          });
        }],
        ["**/__vibesquad/proposals/find*", (route) => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/scheduler/status*", (route) => route.fulfill({ json: { ok: true, projects: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, (route) => route.fulfill({ json: [] })],
      ],
      url: baseUrl + "/?riff=1&calm=1&team=proj-a",
      contextOptions: { viewport: { width, height }, colorScheme: "dark" },
      initScript: `
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.prefs", JSON.stringify({ "app.theme": "dark" }));
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen && this.onopen();
              this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
              this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(fx.agents)} }) });
            }, 0);
          }
          close() {}
        };
      `,
    });
    if (width <= 480) {
      await page.locator("#shell-v2-phone-tab-needs").click();
    } else {
      await page.getByTestId("shell-v2-frame").waitFor();
      await page.getByTestId("shell-v2-decide-open").click();
    }
    await page.getByTestId("decide-mock-win").waitFor();
    await body({ page, postedAnswers, openAgain: async () => {
      await page.reload();
      if (width <= 480) {
        await page.locator("#shell-v2-phone-tab-needs").click();
      } else {
        await page.getByTestId("shell-v2-frame").waitFor();
        await page.getByTestId("shell-v2-decide-open").click();
      }
      await page.getByTestId("decide-mock-win").waitFor();
    } });
  });
}

test("Decide mock: queue row tag says 'Not sent yet' before and after reload following a failed send", { skip, timeout: 120_000 }, async (t) => {
  await openMockDecide(t, { width: 1440, height: 900, failAnswer: true }, async ({ page, postedAnswers, openAgain }) => {
    await page.getByTestId("boring-decision-alt-ny-draft-1-1").click();
    await page.getByTestId("boring-decision-send-now-btn").click();
    const err = page.getByTestId("boring-decision-card-ny-draft-1").getByRole("alert");
    await err.waitFor();
    assert.equal(postedAnswers.length, 1);

    const tagBefore = (await page.getByTestId("decide-mock-q-ny-draft-1").locator(".bdd-mock-q-staged").innerText()).trim();
    assert.equal(tagBefore, "Not sent yet");
    assert.doesNotMatch(tagBefore, /^Draft$/i);

    await openAgain();
    const tagAfter = (await page.getByTestId("decide-mock-q-ny-draft-1").locator(".bdd-mock-q-staged").innerText()).trim();
    assert.equal(tagAfter, "Not sent yet");
    assert.doesNotMatch(tagAfter, /^Draft$/i);
  });
});
