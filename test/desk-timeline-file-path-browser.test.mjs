import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { toTimeline } from "../server/backend/runner-backend.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const team = { id: "project", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "feature", name: "Feature" }] };
const agent = { id: "rn-worker", title: "Feature Worker", labels: { team: team.id, lane: "feature", role: "implement" }, status: "running", cwd: "/workspace/project", provider: "codex" };
const filePath = "src/components/project-workspace/timeline/tools/readable-history/fixtures/long-file-path-example.md";
const command = `printf '%s\\n' ${filePath}`;

test("Timeline file targets fit the row and retain their actions", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    for (const width of [412, 1440, 320, 1920]) await t.test(`${width}px`, async () => {
      const phone = width < 768;
      const now = Date.now();
      const details = { shell: { type: "shell", command }, read: { type: "read", filePath, content: "Fixture contents" } };
      const entries = toTimeline([
        { type: "input", seq: 0, ts: now - 70_000, owner: true, text: "Inspect the Timeline fixture" },
        { type: "tool", seq: 1, ts: now - 69_000, phase: "call", id: "shell", name: "Bash" },
        { type: "tool", seq: 2, ts: now - 68_000, phase: "result", id: "shell" },
        { type: "tool", seq: 3, ts: now - 60_000, phase: "call", id: "read", name: "Read" },
      ]).map((entry) => entry.item.callId
        ? { ...entry, item: { ...entry.item, detail: details[entry.item.callId] } }
        : entry);
      const { page } = await openPage({
        url: null,
        contextOptions: { viewport: { width, height: phone ? 844 : 1080 }, colorScheme: "dark" },
        initScript: `
          localStorage.setItem("vs.skin", "off");
          ${phone ? 'localStorage.setItem("vs.shell", "v2");' : ""}
          localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.firstRunDone", "1");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": "dark", "app.vibe": "boring"}));
          window.addEventListener("vs:open-right-dock", event => { window.fileOpen = event.detail; });
          window.EventSource = class {
            constructor() {
              setTimeout(() => {
                this.onopen();
                this.onmessage({ data: JSON.stringify({ kind: "roster", agents: [${JSON.stringify(agent)}] }) });
              }, 0);
            }
            close() {}
          };`,
        routeHandlers: [
          ["**/api/teams", (r) => r.fulfill({ json: { teams: [team], folders: [] } })],
          [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
          ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
          ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false } })],
          ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
          [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries, hasOlder: false } })],
        ],
      });
      try {
        if (phone) {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: 12, right: 12, bottom: 24 } });
        }
        await page.goto(`${baseUrl}/?team=${team.id}&agent=${agent.id}&focus=needs-you`);
        const link = page.getByRole("button", { name: filePath, exact: true });
        await link.waitFor({ timeout: 12_000 });
        const row = page.getByTestId("tl-tool-row").filter({ has: link });
        const clock = row.getByRole("timer");
        assert.match(await clock.innerText(), /^\d+m \d\ds$/);
        assert.equal(await link.getAttribute("data-vs-file"), filePath);
        assert.equal(await row.locator(".bt-target").getAttribute("title"), filePath);
        assert.deepEqual(await link.evaluate((el) => {
          const pathBox = el.getBoundingClientRect();
          const targetBox = el.parentElement.getBoundingClientRect();
          const timerBox = el.closest(".boring-toolrow").querySelector('[role="timer"]').getBoundingClientRect();
          return {
            contained: pathBox.width > 0 && pathBox.left >= targetBox.left && pathBox.right <= targetBox.right + 0.5,
            ellipsized: el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === "ellipsis",
            timerVisible: timerBox.right <= document.documentElement.clientWidth && timerBox.left >= 0,
          };
        }), { contained: true, ellipsized: phone, timerVisible: true });
        const shell = page.getByTestId("tl-tool-row").filter({ hasText: command });
        assert.equal(await shell.getByTestId("tl-file-link").count(), 0);
        assert.equal(await shell.locator(".bt-target").innerText(), command);

        if (process.env.VS_TEST_TIMELINE_SHOTS_DIR && [412, 1440].includes(width)) {
          await page.screenshot({ path: join(process.env.VS_TEST_TIMELINE_SHOTS_DIR, `timeline-${width}.png`) });
        }
        await link.click({ button: "right" });
        const menu = page.getByTestId("custom-context-menu");
        await menu.getByRole("menuitem", { name: "Download" }).waitFor({ timeout: 3000 });
        await page.keyboard.press("Escape");
        await row.locator(".tool-name").click();
        assert.equal(await row.getByTestId("tl-tool-detail").isVisible(), true);
        await row.locator(".tool-name").click();

        await page.keyboard.press("Tab");
        await link.focus();
        assert.equal(await link.evaluate((el) => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none"), true);
        await link.press("Enter");
        const keyboardOpen = await page.evaluate(() => window.fileOpen);
        assert.equal(keyboardOpen?.filePath, filePath);
        await link.click();
        const pointerOpen = await page.evaluate(() => window.fileOpen);
        assert.equal(pointerOpen?.filePath, filePath);
        assert.ok(pointerOpen.nonce > keyboardOpen.nonce);
        assert.equal(await row.getByTestId("tl-tool-detail").count(), 0);
      } finally {
        await page.close();
      }
    });
  });
});
