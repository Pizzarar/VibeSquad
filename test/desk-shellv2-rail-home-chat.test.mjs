import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("with no project selected the rail lists projects, offers New project, and the hub Overlord chat is live", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&view=home",
      contextOptions: { viewport: { width: 1600, height: 900 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
    });
    const rail = page.getByRole("navigation", { name: "Projects", exact: true });
    await rail.waitFor();
    assert.ok(await rail.locator("[data-rail-project]").count() > 0, "projects listed in the rail");
    assert.equal(await rail.getByRole("button", { name: "New project", exact: true }).count(), 1);
    await rail.getByRole("button", { name: "New project", exact: true }).click();
    await page.getByTestId("new-squad-name").waitFor();
    await page.keyboard.press("Escape");
    const chat = page.locator("#shell-v2-overlord-chat");
    await chat.locator("textarea").first().waitFor({ timeout: 15_000 });
    assert.equal(await chat.getByText("Choose a project to chat").count(), 0);
    // The chat is the hub Overlord's, not just any composer.
    await chat.getByRole("heading", { name: "Overlord" }).waitFor();
    assert.match(await chat.locator("textarea").first().getAttribute("placeholder") ?? "", /Overlord/);
    assert.equal(await chat.getByText("No Overlord is running").count(), 0);
    assert.match(await chat.locator("header").first().innerText(), /directing \d+ lanes?/);
    // The rail's Decide opens in-app and keeps the session query (a full reload would drop ?demo and the chat).
    await page.evaluate(() => { window.__noReload = true; });
    await rail.getByRole("link", { name: /^Decide/ }).click();
    await page.getByText("Decision Desk").first().waitFor({ timeout: 15_000 });
    assert.equal(await page.evaluate(() => window.__noReload === true), true, "no full page reload");
    assert.match(page.url(), /demo=1/);
  });
});

for (const [width, height] of [[1280, 720], [1600, 900]]) {
  for (const view of ["home", "decisions"]) {
    test(`a composer is visible without opening anything at ${width}x${height} on ${view}`, { skip }, async t => {
      await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
        const { page } = await openPage({
          url: baseUrl + `/?demo=1&riff=1&view=${view}`,
          contextOptions: { viewport: { width, height } },
          initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
          routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
        });
        const area = page.locator("#shell-v2-overlord-chat textarea").first();
        await area.waitFor({ timeout: 15_000 });
        // waitFor only says the textarea is visible; the rail/grid can still be sizing it while demo data lands. Wait for the laid-out
        // size (a DOM condition), then assert on the settled box so a slow first paint isn't read as a collapsed composer.
        await area.evaluate(el => new Promise((resolve, reject) => {
          const deadline = Date.now() + 10_000;
          const check = () => {
            const r = el.getBoundingClientRect();
            if (r.width > 150 && r.height > 20) return resolve();
            if (Date.now() > deadline) return resolve();
            requestAnimationFrame(check);
          };
          check();
        }));
        const box = await area.boundingBox();
        assert.ok(box && box.width > 150 && box.height > 20, `composer usable: ${JSON.stringify(box)}`);
        assert.ok(box.y + box.height <= height && box.x + box.width <= width, "composer inside the viewport");
      });
    });
  }
}

test("the Lead lane composer is not collapsed at 1600x900", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=demo-lead-vs",
      contextOptions: { viewport: { width: 1600, height: 900 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
    });
    const area = page.locator(".shell-v2-center footer.composer textarea").first();
    await area.waitFor({ timeout: 15_000 });
    const box = await area.boundingBox();
    assert.ok(box && box.width > 200 && box.height > 30, `lane composer usable: ${JSON.stringify(box)}`);
  });
});

for (const [width, height] of [[1280, 720], [1600, 900]]) {
  test(`every demo project shape keeps a visible composer at ${width}x${height}`, { skip }, async t => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: baseUrl + "/?demo=1&riff=1&crowd=1&team=vibesquad",
        contextOptions: { viewport: { width, height } },
        initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, route => {
          const path = new URL(route.request().url()).pathname;
          if (path === "/__vibesquad/health") return route.fulfill({ json: { ok: true, localAccess: "owner" } });
          if (path === "/__vibesquad/decisions") return route.fulfill({ json: { ok: true, items: [], agentsOk: true } });
          if (path === "/__vibesquad/proposals") return route.fulfill({ json: { ok: true, proposals: [] } });
          return route.fulfill({ status: 404, json: {} });
        }]],
      });
      const rail = page.getByRole("navigation", { name: "Projects", exact: true });
      await rail.waitFor();
      await page.waitForFunction(() => document.querySelectorAll("nav[aria-label='Projects'] [data-rail-project]").length >= 2, null, { timeout: 15_000 }).catch(() => {});
      const count = await rail.locator("[data-rail-project]").count();
      assert.ok(count >= 2, `demo fixtures have several project shapes (saw ${count}: ${await rail.innerText()})`);
      for (let index = 0; index < count; index++) {
        await rail.locator("[data-rail-project]").nth(index).click();
        await page.waitForTimeout(600);
        const name = (await rail.locator("[data-rail-project]").nth(index).innerText()).trim();
        const composers = await page.locator("footer.composer textarea, #shell-v2-overlord-chat textarea").evaluateAll(nodes => nodes.filter(node => {
          const box = node.getBoundingClientRect();
          return !node.disabled && box.width > 100 && box.height > 15 && box.top >= 0 && box.bottom <= innerHeight && box.right <= innerWidth;
        }).length);
        assert.ok(composers > 0, `project "${name}" has a visible composer at ${width}x${height}`);
      }
    });
  });
}

test("rendered Decide surfaces agree: rail badge equals the Decide queue, Direction is a project subset", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&view=decisions",
      contextOptions: { viewport: { width: 1600, height: 900 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routes: null,
      routeHandlers: [
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      ],
    });
    const rail = page.getByRole("navigation", { name: "Projects", exact: true });
    await rail.waitFor();
    const badge = async () => Number((await rail.getByRole("link", { name: /^Decide/ }).locator(".shell-v2-rail-badge").textContent())?.trim() ?? NaN);
    const decideCount = page.getByTestId("one-decide-count");
    await decideCount.waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => {
      const txt = document.querySelector('[data-testid="one-decide-count"]')?.textContent?.trim() ?? "";
      return /^[1-9]\d* asks? needs? you$/.test(txt);
    }, null, { timeout: 15_000 });
    const countText = (await decideCount.textContent())?.trim() ?? "";
    const countMatch = countText.match(/^(\d+) asks? needs? you$/);
    assert.ok(countMatch, `Decide count text matches expected format (got ${JSON.stringify(countText)})`);
    const total = Number(countMatch[1]);
    assert.ok(total > 0, "demo has open decisions");
    assert.equal(await badge(), total, "rail Decide badge equals the Decide total");
    // Open the project cockpit: Direction (this project's subset) never exceeds the portfolio total.
    await rail.locator("[data-rail-project]").first().click();
    await page.getByTestId("shell-v2-right-stack").waitFor({ timeout: 15_000 });
    // One Decide: the project cockpit rail keeps the Decide link with the portfolio total; per-project badges stay within it.
    assert.equal(await rail.getByRole("link", { name: /^Decide/ }).count(), 1, "cockpit rail shows the Decide link");
    assert.equal(await badge(), total, "cockpit rail Decide badge equals the Decide total");
    const badges = await rail.locator("[data-rail-project] .shell-v2-rail-badge").allTextContents();
    assert.ok(badges.reduce((sum, text) => sum + Number(text), 0) <= total, "project badges are within the Decide queue count");
    // Cockpit rail: round initials badges, one Settings in the whole page, the gear is the last rail control.
    const initialsText = await rail.locator('[data-testid="rail-initials"]').allTextContents();
    assert.ok(initialsText.length > 0 && initialsText.every(text => /^\p{L}{1,2}$|^\p{N}/u.test(text.trim())), `badges render initials: ${initialsText}`);
    assert.equal(await page.getByRole("button", { name: "Settings", exact: true }).count(), 1, "exactly one Settings in the cockpit DOM");
    const gear = rail.getByRole("button", { name: "Settings", exact: true });
    assert.equal(await gear.evaluate(el => {
      const controls = [...el.closest("nav").querySelectorAll("button, summary, a[href]")].filter(c => c.offsetParent !== null);
      return controls.at(-1) === el;
    }), true, "the gear is the last control in the rail");
    const direction = page.locator(".shell-v2-decide-count");
    if (await direction.count()) {
      const subset = parseInt(await direction.first().innerText(), 10);
      assert.ok(subset > 0 && subset <= total, `Direction ${subset} is a subset of Decide ${total}`);
    }
    const counts = page.locator(".shell-v2-right-count");
    const scoped = await counts.count() ? Number((await counts.first().textContent())?.trim()) : 0;
    assert.ok(scoped <= total, `project Decisions ${scoped} is within Decide ${total}`);
  });
});
