import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// One Decide (idea-3140): the cockpit has ONE Decide button in the header. No rail Needs you, header needs chip, Direction tab, or gate bar.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const ask = id => ({ id, squad: "vibesquad", lane: "desk", ask: `Ask ${id}`, kind: "yesno", decides: "Sets things.", lean: "Yes", alts: ["Yes", "No"], ts: Date.now() });
const COCKPIT = "/?demo=1&riff=1&calm=1&team=vibesquad";

async function visit(t, { items = [], width = 1440, height = 900, registry = TEAMS_REGISTRY, path = COCKPIT, extra = [] }, body) {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
        ...extra,
      ],
      url: baseUrl + path,
      contextOptions: { viewport: { width, height } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    await page.getByTestId("shell-v2-decide-open").waitFor();
    await page.waitForTimeout(800);
    await body(page);
  });
}

for (const width of [1440, 1280]) for (const [label, items] of [["0 asks", []], ["2 asks", [ask("a1"), ask("a2")]]]) {
  test(`cockpit ${width}, ${label}: One Decide button replaces rail Needs you and chip, no Direction/gate bar`, { skip }, async t => {
    await visit(t, { items, width, height: 800 }, async page => {
      assert.equal(await page.locator('[aria-label="Needs you"]').count(), 0, "no Needs you section in the rail");
      assert.equal(await page.getByTestId("shell-v2-needs-chip").count(), 0, "no header needs chip");
      assert.equal(await page.getByTestId("shell-v2-decide-open").count(), 1, "exactly one Decide button");
      if (items.length > 0) {
        await page.getByTestId("shell-v2-decide-open").locator(".shell-v2-decide-count").getByText(String(items.length), { exact: true }).waitFor();
      } else {
        assert.equal(await page.getByTestId("shell-v2-decide-open").locator(".shell-v2-decide-count").count(), 0, "0 asks hides the count badge");
        assert.equal(await page.getByTestId("shell-v2-decide-open").getAttribute("title"), "0 open across all projects");
      }
      assert.equal(await page.locator("#station-tab-direction").count(), 0, "no Direction tab");
      assert.equal(await page.getByRole("button", { name: /Direction queue/ }).count(), 0);
      assert.equal(await page.getByTestId("shell-v2-build-needs").count(), 0, "no build-gates bar");
      assert.equal(await page.locator(".shell-v2-build-gated-chip").count(), 0, "no gated → Needs you pill");
    });
  });
}

test("gated flow cards route to Decide: no inline answer control on them", { skip }, async t => {
  await visit(t, { items: [ask("a1"), ask("a2")] }, async page => {
    const gated = page.getByTestId("shell-v2-build-timeline").getByTestId("shell-v2-build-node-gated");
    for (const node of await gated.all()) assert.equal(await node.getByRole("button", { name: /^Answer/ }).count(), 0);
  });
});

for (const width of [1091, 1100, 1280]) {
  test(`Decide shows asks from other projects without horizontal overflow at ${width}`, { skip }, async t => {
    await visit(t, { items: [ask("a1"), ask("a2"), { ...ask("o1"), squad: "studio" }], width, height: 800 }, async page => {
      await page.getByTestId("shell-v2-decide-open").click();
      const view = page.getByTestId("boring-decisions-view");
      await view.waitFor();
      await view.getByTestId("one-decide-count").getByText("3 asks need you", { exact: true }).waitFor();
      for (const id of ["a1", "a2", "o1"]) {
        await view.getByTestId(`boring-decision-card-${id}`).waitFor();
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no horizontal overflow at ${width}`);
    });
  });
}

test("rail + menu stays inside the viewport with 17 projects at 1280x720", { skip }, async t => {
  const registry = { ...TEAMS_REGISTRY, teams: [...TEAMS_REGISTRY.teams, ...Array.from({ length: 16 }, (_, n) => ({ id: `proj${n}`, name: `Project ${n}`, color: "#7be06a", lanes: [], paths: [] }))] };
  await visit(t, { registry, width: 1280, height: 720 }, async page => {
    const rail = page.getByRole("navigation", { name: "Projects", exact: true });
    await rail.locator(".shell-v2-rail-plus summary").click();
    const menu = rail.locator(".shell-v2-rail-plus-menu");
    await menu.waitFor();
    const box = await menu.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 720, `menu spans ${box.y}..${box.y + box.height} of 720`);
    assert.ok(await menu.evaluate(el => el.scrollHeight >= el.clientHeight));
  });
});

test("status unavailable: warning-styled chip and no green Building card", { skip }, async t => {
  await visit(t, { items: [] }, async page => {
    const chip = page.getByTestId("shell-v2-build-presence");
    await chip.getByText("Status unknown").waitFor();
    assert.equal(await chip.getAttribute("data-warn"), "true");
    const [color, mint] = await chip.evaluate(el => [getComputedStyle(el).color, getComputedStyle(document.querySelector(".shell-v2-build-timeline")).getPropertyValue("--build-active").trim()]);
    assert.notEqual(color, "rgb(62, 230, 196)", `chip must not be the green ${mint}`);
    const flow = page.getByTestId("shell-v2-build-timeline");
    assert.equal(await flow.getByText("Building", { exact: true }).count(), 0, "no flow card claims Building");
    assert.equal(await flow.locator('li[data-state="active"]:not([data-stale])').count(), 0, "active cards are marked stale");
  });
});

test("0 asks: Decide opens cleanly with More so Done recently stays reachable", { skip }, async t => {
  await visit(t, { items: [] }, async page => {
    assert.equal(await page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" }).count(), 0);
    await page.getByTestId("shell-v2-decide-open").click();
    const view = page.getByTestId("boring-decisions-view");
    await view.waitFor();
    const more = view.locator("details").filter({ has: page.locator("summary", { hasText: /^More: Done recently/ }) });
    await more.locator("summary").click();
    await more.getByRole("region", { name: "Done recently" }).waitFor();
  });
});
