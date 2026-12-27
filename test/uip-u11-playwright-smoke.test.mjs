// Unit U11 — Live Playwright Click-Through Smoke Suite (docs/PLAN_UI_POLISH.md §U11).
//
// Boots the app in demo mode (`?demo=1`) on a Vite dev server, routes/mocks the
// `/__vibesquad/*` + `/api/teams` endpoints in a real headless Chromium/Edge browser,
// and clicks through the 5 core UI flows:
//
//   1. Click a Squad → click a Pinned Team → single ~44px top bar (`drawer-head-compact`)
//      + Right Rail Active Buddy Card (`pin-rail-active-buddy`) render with 0 page errors.
//   2. Change `Provider ▾` (Claude → ◆ Gemini) → top bar updates in place without wiping the
//      timeline or firing `/__vibesquad/brainstorm-restart`; type + Enter → restart is called
//      with `reason: "provider-switch"`, a Brainstorm-role `profileName`, and a recap-only
//      `pendingPrompt` that does NOT contain the typed message (plus a live non-demo flow verifying
//      the message arrives as its own separate owner-marked runner send, once, unchanged, and retry
//      after send failure reuses the same successor and clientMsgId).
//   3. Change `Model ▾` while staged on Gemini → the selected model updates in place.
//   4. Click `★ Lead` and a worker under `Team under this Buddy` → the center chat switches
//      while `pinFocus` (the right rail) stays active.
//   5. Click `SQUADS` / Breadcrumb / `⊞` → one-click return to the Squad hub home and Squads Home.
//
// The test is self-contained: it resolves Playwright via the shared resolvePlaywrightInfo (scripts/ui-overlap/env.mjs:
// PLAYWRIGHT_DIR, local, the durable ~/.vibesquad/tools/playwright dir, or the npx cache), launches the system Edge/Chrome with `playwright-core` (no browser
// download required), and serves the prebuilt `dist/` bundle over a loopback static server.

import { test } from "node:test";
import assert from "node:assert/strict";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// ── Deterministic teams registry ─────────────────────────────────────────────
// The demo cast (`src/demo.tsx`) maps its VibeSquad agents to the `vibesquad` team/lane
// (labels `team: "vibesquad"` + legacy `lead: "vibesquad"`). We register an explicit
// `hub: true` RiffBot lane so the `vibesquad` lane stays a *regular* pinned team (a lane is
// only the hub when no explicit hub lane exists and its id equals the squad id).
const TEAMS_REGISTRY = {
  revision: "u11-playwright-smoke",
  teams: [
    {
      id: "vibesquad",
      name: "VibeSquad",
      color: "#b07cf5",
      leadFlagTokens: 150000,
      leadAutoHandoffTokens: 250000,
      leadHardCapTokens: 300000,
      brainstormWarnTokens: 80000,
      brainstormRestartTokens: 150000,
      lanes: [
        { id: "riffbot", name: "RiffBot", hub: true, paths: ["VibeSquad"] },
        { id: "vibesquad", name: "VibeSquad", paths: ["VibeSquad"] },
      ],
      paths: ["VibeSquad"],
    },
  ],
};

// The demo cast (fixed in src/demo.tsx) — used to build precise selectors/assertions.
const SQUAD_ID = "vibesquad";
const BUDDY_ID = "demo-bs-vs"; // the demo Brainstorm: a character on the Office Tower (SquadFloor opens its chat)
const WORKER_ID = "demo-art-o"; // claude worker, status running

// ── Playwright / browser resolution ──────────────────────────────────────────
const pw = resolvePlaywright({ npx: false });
const executablePath = findBrowser();
const skip = browserSkipReason({ pw, exe: executablePath });
const STEP_MS = 30_000;

const pageErrors = [];
const consoleErrors = [];
const restartBodies = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 15000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(120);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Assert no uncaught page errors and no (non-benign) console errors since the last check. */
function assertNoErrors() {
  const realConsoleErrors = consoleErrors.filter((m) => !/failed to load resource/i.test(m));
  assert.deepEqual(pageErrors, [], `uncaught page errors:\n${pageErrors.join("\n")}`);
  assert.deepEqual(realConsoleErrors, [], `console errors:\n${realConsoleErrors.join("\n")}`);
}

function resetErrors() {
  pageErrors.length = 0;
  consoleErrors.length = 0;
}

async function installU11Routes(context) {
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    const pathname = url.pathname;

    // Fonts are served from a junction outside Vite's fs.allow list → would 403; stub them.
    if (/\.(woff2?|ttf|otf|eot)(\?|$)/i.test(pathname)) {
      return route.fulfill({ status: 200, contentType: "font/woff2", body: "" });
    }
    if (pathname === "/api/teams" && method === "GET") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TEAMS_REGISTRY) });
    }
    if (pathname === "/__vibesquad/brainstorm-restart" && method === "POST") {
      let body = {};
      try {
        body = (req.postDataJSON?.() ?? JSON.parse(req.postData() || "{}")) || {};
      } catch {}
      restartBodies.push(body);
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, newAgentId: "demo-bs-restart", title: "BRAINSTORM · smoke" }),
      });
    }
    if (pathname.startsWith("/__vibesquad/")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    }
    return route.continue();
  });
}

// ── The 5 core flows ─────────────────────────────────────────────────────────
// The pin rail starts collapsed under 1600 css px (src/railCollapse.ts); open it the way a user would before reading the Active Buddy card.
async function expandPinRail(page) {
  const toggle = page.locator('[data-testid="pin-rail-collapse-toggle"]');
  await toggle.waitFor({ timeout: 15000 });
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
}

test("U11: live click-through of the 5 core UI flows", { skip }, async (t) => {
  await withBrowserSession(
    {
      signal: t.signal, workTimeoutMs: 180000,
      chromium: pw.chromium,
      exe: executablePath,
      stepTimeoutMs: STEP_MS,
    },
    async ({ baseUrl, step, openPage }) => {
      resetErrors();
      restartBodies.length = 0;
      const { context, page } = await openPage({
        label: "u11-boot",
        contextOptions: { viewport: { width: 1280, height: 800 } },
        initScript: `try { localStorage.setItem("vs.vibeMigratedNormal", "1"); const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.vibe": "fun" })); } catch {}`, // B9: Normal is the default; this smoke targets Psycho
        routes: installU11Routes,
        url: null,
        defaultTimeout: STEP_MS,
      });

      page.on("pageerror", (e) => pageErrors.push(String(e?.message ?? e)));
      page.on("console", (m) => {
        if (m.type() === "error") consoleErrors.push(m.text());
      });

      await step("u11-boot: page.goto", () =>
        page.goto(`${baseUrl}/?demo=1`, { waitUntil: "domcontentloaded", timeout: STEP_MS }),
      );

      // ── Flow 1 ──────────────────────────────────────────────────────────────
      await t.test("flow 1: Squad → Pinned Team → compact top bar + Active Buddy Card", () =>
        step("flow 1: Squad → Pinned Team → compact top bar + Active Buddy Card", async () => {
          resetErrors();

          // Land on Squads Home deterministically.
          await page.getByRole("button", { name: "SQUADS", exact: true }).waitFor({ timeout: 20000 });
          await page.getByRole("button", { name: "SQUADS", exact: true }).click();
          await page.locator(`[data-testid="squad-home-tile-${SQUAD_ID}"]`).waitFor({ timeout: 15000 });

          // Click the Squad → its pinned teams grid.
          await page.locator(`[data-testid="squad-home-tile-${SQUAD_ID}"]`).click();
          // PLAN_PSYCHO_SIDEBAR_HUB U1: the Squad home is the hub page (TVs over the Office Tower), not the PinGrid, and it has no PinRail.
          await page.locator('[data-testid="hub-pages"]').waitFor({ timeout: 15000 });
          assert.equal(await page.locator('[data-testid="pin-rail"]').count(), 0, "the hub home must not mount the PinRail");

          // Click the lane's Buddy on the Office Tower → pin-focus view (center drawer + right rail). (Was the PinGrid tile.)
          await page.locator(`[data-testid="sq-floor-char-${BUDDY_ID}"]`).click();

          await page.locator('[data-testid="drawer-head-compact"]').waitFor({ timeout: 15000 });
          await expandPinRail(page);
          await page.locator('[data-testid="pin-rail-active-buddy"]').waitFor({ timeout: 15000 });
          assert.ok(
            await page.locator('[data-testid="drawer-head-compact"]').count(),
            "compact top bar (drawer-head-compact) should render",
          );
          assert.ok(
            await page.locator('[data-testid="pin-rail-active-buddy"]').count(),
            "Active Buddy Card (pin-rail-active-buddy) should render",
          );
          assertNoErrors();
        }, 45_000),
      );

      // ── Flow 2 ──────────────────────────────────────────────────────────────
      await t.test("flow 2: Provider ▾ Claude → ◆ Gemini stages in place, then sends a seamless switch", () =>
        step("flow 2: Provider switch staging + send", async () => {
          resetErrors();

          const provider = page.locator('[data-testid="drawer-provider-select"]');
          await provider.waitFor({ timeout: 15000 });
          // The demo Brainstorm is Claude.
          assert.equal(await provider.inputValue(), "claude", "demo Brainstorm should start on Claude");

          const restartCountBefore = restartBodies.length;

          // Stage the switch: pick ◆ Gemini.
          await provider.selectOption("antigravity-cli");
          await waitFor(async () => (await provider.inputValue()) === "antigravity-cli", 10000, "provider to stage Gemini");

          // The provider + model options update in place, without a restart and without wiping the timeline.
          assert.equal(restartBodies.length, restartCountBefore, "staging must not fire /__vibesquad/brainstorm-restart");
          const modelOptions = await page
            .locator('[data-testid="drawer-model-select"] option')
            .evaluateAll((opts) => opts.map((o) => o.value));
          assert.ok(modelOptions.some((v) => v === "gemini-4-neon"), "Model options should show Gemini models");
          const timelineStillThere = await page
            .locator(".timeline")
            .first()
            .textContent()
            .catch(() => "");
          assert.ok(timelineStillThere && timelineStillThere.length > 0, "staging must not wipe the chat timeline");

          // Type a message and press Enter → seamless provider switch.
          const msg = "smoke-test-gemini-switch-42";
          const composer = page.locator('textarea[placeholder^="Message"]');
          await composer.waitFor({ timeout: 15000 });
          await composer.fill(msg);
          await composer.press("Enter");

          // The restart request must carry the recap-only provider-switch payload (no owner text).
          await waitFor(() => restartBodies.length > restartCountBefore, 15000, "/__vibesquad/brainstorm-restart");
          const body = restartBodies[restartBodies.length - 1];
          assert.equal(body.reason, "provider-switch");
          assert.match(body.profileName, /^Brainstorm\b/, "restart should carry the Brainstorm role profile");
          assert.equal(typeof body.pendingPrompt, "string", "pendingPrompt should be a string carrying the recap");
          assert.match(body.pendingPrompt, /^Recent conversation before provider switch:/, "pendingPrompt should carry the recap");
          assert.ok(
            !body.pendingPrompt.includes(msg),
            `pendingPrompt recap must NOT contain the typed owner message; got: ${JSON.stringify(body.pendingPrompt)}`,
          );

          // The mock returns no `agent`, so the synthetic successor (`demo-bs-restart`) swaps into the
          // drawer asynchronously right after the request is intercepted. Give it a beat to settle so
          // flow 3 stages its provider switch on the settled agent instead of the outgoing one.
          await sleep(400);
          assertNoErrors();
        }, 45_000),
      );

      // ── Flow 3 ──────────────────────────────────────────────────────────────
      await t.test("flow 3: Model ▾ + Think ▾ change while staged on Gemini and resolve line + effort", () =>
        step("flow 3: Model + Think changes while staged on Gemini", async () => {
          resetErrors();

          // Re-stage Gemini (flow 2 already committed its switch, so stage again).
          const provider = page.locator('[data-testid="drawer-provider-select"]');
          await provider.waitFor({ timeout: 15000 });
          await provider.selectOption("antigravity-cli");
          await waitFor(async () => (await provider.inputValue()) === "antigravity-cli", 10000, "re-stage Gemini");

          const restartCountBefore = restartBodies.length;

          const model = page.locator('[data-testid="drawer-model-select"]');
          await model.waitFor({ timeout: 15000 });
          assert.equal(await model.inputValue(), "gemini-4-neon", "staged model should default to gemini-4-neon");

          await model.selectOption("gemini-4-carbon");
          await waitFor(async () => (await model.inputValue()) === "gemini-4-carbon", 10000, "model to update to base line");
          assert.equal(await model.inputValue(), "gemini-4-carbon", "selected base line should update in place");

          const configBtn = page.locator('[data-testid="drawer-config-menu-btn"]');
          await configBtn.waitFor({ timeout: 15000 });
          await configBtn.click();

          const thinking = page.locator('[data-testid="drawer-thinking-select"]');
          await thinking.waitFor({ timeout: 15000 });
          await thinking.selectOption("high");
          await waitFor(async () => (await thinking.inputValue()) === "high", 10000, "thinking to update to high");
          assert.equal(await thinking.inputValue(), "high", "selected Think effort should update in place");
          assert.equal(await model.inputValue(), "gemini-4-carbon", "base line should stay selected after Think change");
          assert.equal(restartBodies.length, restartCountBefore, "staging Model + Think must not fire /__vibesquad/brainstorm-restart");

          // Commit the staged switch and verify the restart payload resolves line + effort.
          const msg = "smoke-test-gemini-line-effort-43";
          const composer = page.locator('textarea[placeholder^="Message"]');
          await composer.waitFor({ timeout: 15000 });
          await composer.fill(msg);
          await composer.press("Enter");

          await waitFor(() => restartBodies.length > restartCountBefore, 15000, "/__vibesquad/brainstorm-restart for line+effort");
          const body = restartBodies[restartBodies.length - 1];
          assert.equal(body.reason, "provider-switch");
          assert.equal(body.model, "gemini-4-carbon", "staged model should resolve to base line gemini-4-carbon in demo mode");
          assert.equal(body.thinkingOptionId, "high", "staged switch should carry Think effort 'high'");
          assert.equal(typeof body.pendingPrompt, "string", "pendingPrompt should be a string carrying the recap");
          assert.match(body.pendingPrompt, /^Recent conversation before provider switch:/, "pendingPrompt should carry the recap");
          assert.ok(
            !body.pendingPrompt.includes(msg),
            `pendingPrompt recap must NOT contain the typed owner message; got: ${JSON.stringify(body.pendingPrompt)}`,
          );

          await sleep(400);
          assertNoErrors();
        }, 45_000),
      );

      // ── Flow 4 ──────────────────────────────────────────────────────────────
      await t.test("flow 4: click ★ Lead and a worker while keeping pinFocus", () =>
        step("flow 4: click Lead and worker while keeping pinFocus", async () => {
          resetErrors();

          await expandPinRail(page);
          const activeBuddy = page.locator('[data-testid="pin-rail-active-buddy"]');
          await activeBuddy.waitFor({ timeout: 15000 });

          // Click the Lead (★).
          const leadRow = page.locator('[data-testid="pin-team-lead"]');
          await leadRow.waitFor({ timeout: 15000 });
          await leadRow.click();
          await waitFor(
            async () => (await page.locator(".drawer-head-compact-title").first().textContent().catch(() => ""))?.includes("VIBESQUAD"),
            10000,
            "center chat to switch to the Lead",
          );
          assert.ok(await page.locator('[data-testid="pin-rail"]').count(), "pin rail must stay visible");
          assert.ok(await activeBuddy.count(), "Active Buddy Card must stay visible");

          // Click a worker.
          const workerRow = page.locator(`[data-testid="pin-team-worker-${WORKER_ID}"]`);
          await workerRow.waitFor({ timeout: 15000 });
          await workerRow.click();
          await waitFor(
            async () => (await page.locator(".drawer-head-compact-title").first().textContent().catch(() => ""))?.includes("Art Painter"),
            10000,
            "center chat to switch to the worker",
          );
          assert.ok(await page.locator('[data-testid="pin-rail"]').count(), "pin rail must stay visible");
          assert.ok(await activeBuddy.count(), "Active Buddy Card must stay visible");
          assertNoErrors();
        }, 45_000),
      );

      // ── Flow 5 ──────────────────────────────────────────────────────────────
      await t.test("flow 5: one-click return to the Squad hub home and Squads Home", () =>
        step("flow 5: return to Squad hub home and Squads Home", async () => {
          resetErrors();

          // ⊞ (pin-focus home) from a feature lane → the Squad hub page (the one Squad home; no PinGrid, no PinRail).
          const homeBtn = page.locator('[data-testid="pin-focus-home"]');
          await homeBtn.waitFor({ timeout: 15000 });
          await homeBtn.click();
          await page.locator('[data-testid="hub-pages"]').waitFor({ timeout: 15000 });
          assert.equal(await page.locator('[data-testid="pin-rail"]').count(), 0, "the hub home must not mount the PinRail");

          // ⊞ again from the hub page → Squads Home. (The SQUADS toolbar button is not mounted while a lane/hub is pin-focused.)
          await page.locator('[data-testid="pin-focus-home"]').click();
          await page.locator('[data-testid="squads-home"]').waitFor({ timeout: 15000 });
          assert.ok(await page.locator('[data-testid="squads-home"]').count(), "should return to Squads Home");

          // Re-enter the Squad (lands on the hub page, which has the same top bar) and use the breadcrumb Squads crumb as the second path.
          await page.locator(`[data-testid="squad-home-tile-${SQUAD_ID}"]`).click();
          await page.locator('[data-testid="hub-pages"]').waitFor({ timeout: 15000 });
          await page.locator('[data-testid="breadcrumb-squads"]').click();
          await page.locator('[data-testid="squads-home"]').waitFor({ timeout: 15000 });
          assert.ok(await page.locator('[data-testid="squads-home"]').count(), "breadcrumb Squads should land on Squads Home");
          assertNoErrors();
        }, 45_000),
      );

      await step("u11-close: context.close", () => context.close());
    },
  );
});

test("U11: non-demo Buddy provider switch sends owner message separately and retries without second successor", { skip }, async (t) => {
  await withBrowserSession(
    {
      signal: t.signal, workTimeoutMs: 180000,
      chromium: pw.chromium,
      exe: executablePath,
      stepTimeoutMs: STEP_MS,
    },
    async ({ baseUrl, step, openPage }) => {
      const liveRestarts = [];
      const liveInputs = [];
      let failFirstInput = true;
      const liveBuddy = {
        id: "rn-bs-live",
        title: "BRAINSTORM · VIBESQUAD",
        provider: "claude",
        model: "claude-opus-4-6",
        status: "idle",
        cwd: "/tmp/vs-smoke",
        labels: { role: "brainstorm", team: "vibesquad", lane: "vibesquad", lead: "vibesquad", profile: "Brainstorm" },
        lastUsage: { contextWindowUsedTokens: 12000, inputTokens: 12000 },
        updatedAt: new Date().toISOString(),
        pendingPermissions: [],
        requiresAttention: false,
      };
      const successorBuddy = {
        ...liveBuddy,
        id: "rn-bs-restart",
        provider: "antigravity-cli",
        model: "gemini-4-neon",
        labels: {
          ...liveBuddy.labels,
          "vs.restarted-from": liveBuddy.id,
          "vs.restart-reason": "provider-switch",
        },
      };
      const liveTimeline = [
        { seq: 1, ts: 1, type: "input", text: "Earlier owner question", owner: true },
        { seq: 2, ts: 2, type: "output", text: "Earlier assistant reply" },
      ];
      const agents = new Map([[liveBuddy.id, liveBuddy]]);

      const { context, page } = await openPage({
        label: "u11-live-switch",
        contextOptions: { viewport: { width: 1280, height: 800 } },
        initScript: `
          try {
            localStorage.setItem("vs.vibeMigratedNormal", "1");
            const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}");
            localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.vibe": "fun" }));
          } catch {}
          window.EventSource = class FakeES {
            constructor(url) {
              this.url = url;
              this.readyState = 1;
              this.onmessage = null;
              this.onopen = null;
              this.onerror = null;
              setTimeout(() => {
                this.onopen?.({});
                if (url.includes("/runner/events")) {
                  this.onmessage?.({ data: JSON.stringify({ kind: "connected" }) });
                  this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: [${JSON.stringify(liveBuddy)}] }) });
                }
              }, 0);
            }
            addEventListener() {}
            removeEventListener() {}
            close() {}
          };
        `,
        routes: async (ctx) => {
          await ctx.route("**/*", async (route) => {
            const req = route.request();
            const url = new URL(req.url());
            const pathname = url.pathname;
            if (/\.(woff2?|ttf|otf|eot)(\?|$)/i.test(pathname)) {
              return route.fulfill({ status: 200, contentType: "font/woff2", body: "" });
            }
            if (pathname === "/api/teams") {
              return route.fulfill({ json: TEAMS_REGISTRY });
            }
            if (pathname === "/__vibesquad/health") {
              return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
            }
            if (pathname === "/__vibesquad/runner/status") {
              return route.fulfill({ json: { enabled: true } });
            }
            if (pathname === "/__vibesquad/runner/agents" && url.searchParams.get("archived") !== "1") {
              return route.fulfill({ json: { enabled: true, agents: [...agents.values()] } });
            }
            if (pathname === "/__vibesquad/runner/agents") {
              return route.fulfill({ json: { enabled: true, agents: [] } });
            }
            const tlMatch = pathname.match(/^\/__vibesquad\/runner\/agents\/([^/]+)\/timeline$/);
            if (tlMatch) {
              const id = decodeURIComponent(tlMatch[1]);
              return route.fulfill({
                json: {
                  entries: id === liveBuddy.id ? [
                    { seq: 1, item: { type: "user_message", text: liveTimeline[0].text, owner: true } },
                    { seq: 2, item: { type: "assistant_message", text: liveTimeline[1].text } },
                  ] : [],
                  hasOlder: false,
                },
              });
            }
            const inputMatch = pathname.match(/^\/__vibesquad\/runner\/agents\/([^/]+)\/input$/);
            if (inputMatch && req.method() === "POST") {
              const body = req.postDataJSON?.() ?? JSON.parse(req.postData() || "{}");
              liveInputs.push({ id: decodeURIComponent(inputMatch[1]), body });
              if (failFirstInput) {
                failFirstInput = false;
                return route.fulfill({ status: 500, json: { error: "simulated send failure" } });
              }
              return route.fulfill({ json: { ok: true } });
            }
            if (pathname === "/__vibesquad/brainstorm-restart" && req.method() === "POST") {
              const body = req.postDataJSON?.() ?? JSON.parse(req.postData() || "{}");
              liveRestarts.push(body);
              agents.set(successorBuddy.id, successorBuddy);
              return route.fulfill({ json: { ok: true, newAgentId: successorBuddy.id, title: successorBuddy.title, agent: successorBuddy } });
            }
            if (pathname.startsWith("/__vibesquad/")) {
              return route.fulfill({ json: { ok: true } });
            }
            return route.continue();
          });
        },
        url: null,
        defaultTimeout: STEP_MS,
      });

      const errs = [];
      page.on("pageerror", (e) => errs.push(String(e?.message ?? e)));

      await step("live-switch: open Buddy drawer and switch provider", async () => {
        await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: STEP_MS });
        await page.getByRole("button", { name: "SQUADS", exact: true }).waitFor({ timeout: 20000 });
        await page.getByRole("button", { name: "SQUADS", exact: true }).click();
        await page.locator(`[data-testid="squad-home-tile-${SQUAD_ID}"]`).waitFor({ timeout: 15000 });
        await page.locator(`[data-testid="squad-home-tile-${SQUAD_ID}"]`).click();
        await page.locator('[data-testid="hub-pages"]').waitFor({ timeout: 15000 });
        await page.locator(`[data-testid="sq-floor-char-${liveBuddy.id}"]`).click();
        await page.locator('[data-testid="drawer-head-compact"]').waitFor({ timeout: 15000 });
        await page.getByText("Earlier assistant reply").waitFor({ timeout: 10000 });

        const provider = page.locator('[data-testid="drawer-provider-select"]');
        await provider.waitFor({ timeout: 15000 });
        await provider.selectOption("antigravity-cli");
        await waitFor(async () => (await provider.inputValue()) === "antigravity-cli", 10000, "provider to stage Gemini");

        const msg = "owner-switch-exact-text-99";
        const composer = page.locator('textarea[placeholder^="Message"]');
        await composer.fill(msg);
        await composer.press("Enter");

        // Wait for restart + failed input send.
        await waitFor(() => liveRestarts.length === 1 && liveInputs.length === 1, 15000, "restart and first input send");
        const restartBody = liveRestarts[0];
        assert.equal(restartBody.reason, "provider-switch");
        assert.match(restartBody.pendingPrompt, /^Recent conversation before provider switch:/);
        assert.ok(!restartBody.pendingPrompt.includes(msg), "recap pendingPrompt must NOT contain owner text");

        assert.equal(liveInputs[0].id, successorBuddy.id);
        assert.equal(liveInputs[0].body.text, msg, "owner message must arrive unchanged");
        assert.ok(liveInputs[0].body.clientMsgId, "owner send must carry a clientMsgId");

        // On send failure: text remains in composer and error is visible.
        await page.getByText(/Send failed:/i).waitFor({ timeout: 10000 });
        assert.equal(await composer.inputValue(), msg, "failed send must keep owner text in composer");

        // Retry: must NOT call brainstorm-restart again, and must reuse the SAME clientMsgId and successor.
        await composer.press("Enter");
        await waitFor(() => liveInputs.length === 2, 15000, "retry input send");
        assert.equal(liveRestarts.length, 1, "retry must NOT start a second successor");
        assert.equal(liveInputs[1].id, successorBuddy.id, "retry must target the same successor");
        assert.equal(liveInputs[1].body.text, msg, "retry must send unchanged owner text");
        assert.equal(liveInputs[1].body.clientMsgId, liveInputs[0].body.clientMsgId, "retry must reuse the exact same clientMsgId");
        assert.deepEqual(errs, [], `unexpected page errors: ${errs.join("\n")}`);
      });

      await step("live-switch-close: context.close", () => context.close());
    },
  );
});
