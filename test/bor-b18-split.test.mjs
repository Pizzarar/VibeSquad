// B18e (@bor, idea-1085 = @bug 1075 UX m1/m2):
// - m1: "Back to split" button over full-screen dormant card restores parked split without collapsing it.
// - m2: Shift+click on dormant Bugs/Desk project card while split opens B17's right-pane card (clearing right tab if needed) without collapsing split.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { resolvePlaywright, findBrowser, browserSkipReason, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { budget } from "./helpers/load-budget.mjs";

const root = resolve(import.meta.dirname, "..");
const read = (...p) => readFileSync(join(root, ...p), "utf8");
const WAIT = budget(8000);

test("B18e static: Back to split pill, clearRightPane, Shift+click dormant Desk/Bugs", () => {
  const ade = read("src", "BoringAde.tsx");
  const panes = read("src", "panes.ts");
  assert.match(panes, /export function clearRightPane\(\)/);
  assert.match(ade, /dormantSlot && panes\.split/);
  assert.ok(ade.includes("Back to split"), "Back to split label present");
  assert.match(ade, /openRightSlotCard/);
  assert.match(ade, /clearRightPane\(\)/);
});

const chromium = resolvePlaywright({ npx: false })?.chromium ?? null;
const exe = findBrowser();
const skip = browserSkipReason({ pw: chromium, exe });
const STEP_MS = Math.max(30_000, WAIT);

const init = (theme) => `try{localStorage.setItem("vs.vibeMigratedNormal","1");localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");const p=JSON.parse(localStorage.getItem("vs.prefs.v1")||"{}");localStorage.setItem("vs.prefs.v1",JSON.stringify({...p,"app.vibe":"boring","app.theme":"${theme}"}));}catch{}`;

async function openSplitApp({ openPage, step }, baseUrl, w, h, theme, label = "b18e-split") {
  const { context: ctx, page } = await openPage({
    label,
    contextOptions: { viewport: { width: w, height: h }, colorScheme: theme },
    initScript: init(theme),
    url: `${baseUrl}/?demo=1&team=vibesquad&agent=demo-aud`,
    defaultTimeout: WAIT,
  });
  await step(`${label}: open demo-aud chat`, async () => {
    await page.locator('[data-testid="boring-chat-column"]').waitFor();
    await page.waitForFunction(() => {
      const hdr = document.querySelector('[data-testid="boring-agent-header"]');
      const splitBtn = document.querySelector('[data-testid="boring-split-toggle"]');
      return !!hdr?.getAttribute("data-agent-id") && !!splitBtn;
    }, null, { timeout: WAIT });
  });
  return { ctx, page };
}

async function openCore(page, role, modifiers = []) {
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page.getByRole("group", { name: "Projects", exact: true }).getByRole("button", { name: "VibeSquad", exact: true }).click();
  await page.getByTestId(`boring-project-core-${role}`).click({ modifiers });
}

async function pickRightAgentByFilter(page, query) {
  const f = page.locator('[data-testid="boring-pp-filter"]');
  await f.waitFor();
  await f.fill(query);
  await page.waitForFunction(
    (q) => {
      const inp = document.querySelector('[data-testid="boring-pp-filter"]');
      if (!inp || inp.value !== q) return false;
      const body = document.querySelector(".boring-pp-body");
      return !!body && body.textContent.toLowerCase().includes(q.toLowerCase());
    },
    query,
    { timeout: WAIT },
  );
  await f.press("Enter");
  const rightHdr = page.locator('[data-testid="boring-pane-right"] [data-testid="boring-agent-header"]');
  await rightHdr.waitFor();
  return rightHdr;
}

async function waitRightCardLane(page, expectedLane) {
  await page.locator('[data-testid="boring-pp-empty"] [data-testid="boring-empty-card"]').waitFor();
  await page.waitForFunction(
    (lane) => document.querySelector('[data-testid="boring-pp-empty"] [data-testid="boring-empty-lane"]')?.textContent?.trim() === lane,
    expectedLane,
    { timeout: WAIT },
  );
}

test("browser B18e m1 + m2: Back to split restores parked split; Shift+click dormant Bugs/Desk opens right-pane card", { skip }, async (t) => {
  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 240000, chromium, exe, stepTimeoutMs: STEP_MS },
    async ({ baseUrl, step, openPage }) => {
      // 1) m1: both panes open -> plain click dormant Bugs -> "Back to split" -> click restores both panes intact
      {
        const { ctx, page } = await openSplitApp({ openPage, step }, baseUrl, 1280, 720, "dark", "b18e-m1-both-panes");
        await step("m1 (both panes): Back to split restores left and right agents", async () => {
          const leftBefore = await page.locator('[data-testid="boring-agent-header"]').first().getAttribute("data-agent-id");
          await page.locator('[data-testid="boring-split-toggle"]').click();
          await page.locator('[data-testid="boring-split-empty"]').waitFor();
          // Open a live agent in the right pane via the picker filter
          const rightHdr = await pickRightAgentByFilter(page, "ui bois");
          const rightBefore = await rightHdr.getAttribute("data-agent-id");
          assert.ok(leftBefore && rightBefore && leftBefore !== rightBefore, `both panes open: ${leftBefore} vs ${rightBefore}`);

          // Plain click dormant Bugs -> full-screen dormant card with "Back to split"
          await openCore(page, "bugs");
          await page.locator('[data-testid="boring-empty-card"]').waitFor();
          await page.locator('[data-testid="boring-chat-split"]').waitFor({ state: "detached" });
          assert.equal(await page.locator('[data-testid="boring-chat-split"]').count(), 0, "m1: full-screen dormant card replaces split view");
          const btn = page.locator('[data-testid="boring-split-toggle"]');
          assert.equal((await btn.innerText()).trim(), "Back to split", "m1: button reads Back to split");
          assert.equal(await btn.getAttribute("aria-pressed"), "false", "m1: Back to split is not aria-pressed=true");

          // Click Back to split -> restores BOTH panes intact
          await btn.click();
          await page.locator('[data-testid="boring-chat-split"]').waitFor();
          await page.locator('[data-testid="boring-pane-left"] [data-testid="boring-agent-header"]').waitFor();
          await page.locator('[data-testid="boring-pane-right"] [data-testid="boring-agent-header"]').waitFor();
          assert.equal(await page.locator('[data-testid="boring-pane-left"] [data-testid="boring-agent-header"]').getAttribute("data-agent-id"), leftBefore, "m1: left pane restored");
          assert.equal(await page.locator('[data-testid="boring-pane-right"] [data-testid="boring-agent-header"]').getAttribute("data-agent-id"), rightBefore, "m1: right pane restored");
          assert.equal((await btn.innerText()).trim(), "Unsplit", "m1: toggle returns to Unsplit");
          assert.equal(await btn.getAttribute("aria-pressed"), "true", "m1: toggle aria-pressed=true again");
        });
        await step("b18e-m1-both-panes: context.close", () => ctx.close());
      }

      // 2) m1: left active + right picker -> plain click dormant Overlord -> Back to split restores left + picker
      {
        const { ctx, page } = await openSplitApp({ openPage, step }, baseUrl, 1280, 720, "dark", "b18e-m1-picker");
        await step("m1 (picker): Back to split restores left pane and right picker", async () => {
          const leftBefore = await page.locator('[data-testid="boring-agent-header"]').first().getAttribute("data-agent-id");
          await page.locator('[data-testid="boring-split-toggle"]').click();
          await page.locator('[data-testid="boring-split-empty"]').waitFor();
          await page.locator('[data-testid="boring-pane-left"]').click({ position: { x: 20, y: 20 } });
          await page.waitForFunction(
            () => document.querySelector('[data-testid="boring-pane-left"]')?.classList.contains("boring-pane-active"),
            null,
            { timeout: WAIT },
          );
          await openCore(page, "overlord");
          await page.locator('[data-testid="boring-empty-card"]').waitFor();
          const btn = page.locator('[data-testid="boring-split-toggle"]');
          assert.equal((await btn.innerText()).trim(), "Back to split");
          await btn.click();
          await page.locator('[data-testid="boring-chat-split"]').waitFor();
          await page.locator('[data-testid="boring-pane-left"] [data-testid="boring-agent-header"]').waitFor();
          await page.locator('[data-testid="boring-split-empty"]').waitFor();
          assert.equal(await page.locator('[data-testid="boring-pane-left"] [data-testid="boring-agent-header"]').getAttribute("data-agent-id"), leftBefore, "m1 picker: left pane intact");
          assert.equal(await page.locator('[data-testid="boring-split-empty"]').count(), 1, "m1 picker: right picker intact");
        });
        await step("b18e-m1-picker: context.close", () => ctx.close());
      }

      // 3) m2: Shift+click dormant Bugs/Overlord while split (both with right picker AND with live right agent)
      {
        const { ctx, page } = await openSplitApp({ openPage, step }, baseUrl, 1280, 720, "dark", "b18e-m2-shift-click");
        await step("m2: Shift+click dormant Bugs/Overlord opens right-pane card without collapsing split", async () => {
          const leftBefore = await page.locator('[data-testid="boring-agent-header"]').first().getAttribute("data-agent-id");
          await page.locator('[data-testid="boring-split-toggle"]').click();
          await page.locator('[data-testid="boring-split-empty"]').waitFor();

          // 3a) Right pane on picker -> Shift+click dormant Bugs -> B17 right card opens, left pane untouched, no ?slot=
          await openCore(page, "bugs", ["Shift"]);
          await waitRightCardLane(page, "Bugs");
          assert.equal(await page.locator('[data-testid="boring-chat-split"]').count(), 1, "m2 (picker): split stays open");
          assert.equal(await page.locator('[data-testid="boring-pane-left"] [data-testid="boring-agent-header"]').getAttribute("data-agent-id"), leftBefore, "m2 (picker): left pane untouched");
          assert.equal((await page.locator('[data-testid="boring-pp-empty"] [data-testid="boring-empty-lane"]').innerText()).trim(), "Bugs");
          assert.ok(!page.url().includes("slot=bugs"), `m2 (picker): URL has no ?slot=bugs (${page.url()})`);

          // 3b) Open a live agent in the right pane, then Shift+click dormant Overlord -> clears right tab without collapsing split, opens Overlord right card
          await page.locator('[data-testid="boring-pp-back"]').click();
          await pickRightAgentByFilter(page, "ui bois");
          await openCore(page, "overlord", ["Shift"]);
          await waitRightCardLane(page, "Overlord");
          assert.equal(await page.locator('[data-testid="boring-chat-split"]').count(), 1, "m2 (live right): split stays open");
          assert.equal(await page.locator('[data-testid="boring-pane-left"] [data-testid="boring-agent-header"]').getAttribute("data-agent-id"), leftBefore, "m2 (live right): left pane untouched");
          assert.equal((await page.locator('[data-testid="boring-pp-empty"] [data-testid="boring-empty-lane"]').innerText()).trim(), "Overlord");
          assert.ok(!page.url().includes("slot=overlord"), `m2 (live right): URL has no ?slot=overlord (${page.url()})`);

          // 3c) Shift+click dormant Bugs while Overlord right card is open -> swaps right card to Bugs
          await openCore(page, "bugs", ["Shift"]);
          await waitRightCardLane(page, "Bugs");
          assert.equal(await page.locator('[data-testid="boring-chat-split"]').count(), 1, "m2 (swap card): split stays open");
          assert.equal((await page.locator('[data-testid="boring-pp-empty"] [data-testid="boring-empty-lane"]').innerText()).trim(), "Bugs");
        });
        await step("b18e-m2-shift-click: context.close", () => ctx.close());
      }
    },
  );
});
