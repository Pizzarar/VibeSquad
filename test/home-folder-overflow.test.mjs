import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const css = readFileSync(new URL("../src/boringHome.css", import.meta.url), "utf8");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();

test("Home's empty folder message only takes up space while expanded", { skip: browserSkipReason({ pw, exe }) }, async (t) => {
  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, ensure: false, serve: false },
    async ({ openPage }) => {
      const { page } = await openPage({ label: "home-empty-folder", routes: false, url: null });
      for (const viewport of [{ width: 1920, height: 1080 }, { width: 320, height: 844 }]) {
        await page.setViewportSize(viewport);
        await page.setContent(`<!doctype html><style>
          body { font: 14px/20px sans-serif; }
          ${css}
        </style><main class="home-portfolio"><section class="home-projects">
          <section class="home-folder" aria-label="Sleep">
            <details><summary>Sleep <span class="home-badge">0</span><span class="home-badge">Asleep</span></summary>
              <p class="home-message">No projects</p>
            </details>
          </section>
        </section></main>`);
        const measure = () => page.locator(".home-message").evaluate((message) => {
          const folder = message.parentElement.getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(message);
          const box = text.getBoundingClientRect();
          return {
            width: box.width,
            overflow: Math.max(0, folder.left - box.left, box.right - folder.right,
              folder.top - box.top, box.bottom - folder.bottom),
          };
        });

        const closed = await measure();
        assert.equal(closed.width, 0, `${viewport.width}px: collapsed message still has a text box (${closed.overflow}px outside folder)`);
        await page.locator("summary").click();
        const open = await measure();
        assert.ok(open.width > 0, `${viewport.width}px: expanded message should be visible`);
        assert.equal(open.overflow, 0, `${viewport.width}px: expanded message must fit inside folder`);
        await page.locator("summary").click();
        assert.equal((await measure()).width, 0, `${viewport.width}px: closing the folder must remove the text box`);
      }
    },
  );
});
