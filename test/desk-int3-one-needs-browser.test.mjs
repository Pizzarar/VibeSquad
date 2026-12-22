import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// Owner rule: the cockpit has the right rail plus ONE header chip. No Decide button, Direction tab, gate bar or gated→Decide pill.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const ask = id => ({ id, squad: "vibesquad", lane: "desk", ask: `Ask ${id}`, kind: "yesno", decides: "Sets things.", lean: "Yes", alts: ["Yes", "No"], ts: Date.now() });
const COCKPIT = "/?demo=1&riff=1&calm=1&team=vibesquad";

async function visit(t, { items = [], width = 1440, height = 900, registry = TEAMS_REGISTRY, path = COCKPIT, extra = [] }, body) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
        ...extra,
      ],
      url: baseUrl + path,
      contextOptions: { viewport: { width, height } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    await page.getByTestId("shell-v2-needs-chip").first().waitFor();
    await page.waitForTimeout(800);
    await body(page);
  });
}

for (const width of [1440, 1280]) for (const [label, items] of [["0 asks", []], ["2 asks", [ask("a1"), ask("a2")]]]) {
  test(`cockpit ${width}, ${label}: exactly one Needs-you surface, no Decide/Direction/gate bar`, { skip, timeout: 90_000 }, async t => {
    await visit(t, { items, width, height: 800 }, async page => {
      assert.ok(await page.locator('[aria-label="Needs you"]').count() <= 1, "at most one Needs you section");
      assert.equal(await page.locator('[aria-label="Needs you"]').count(), items.length ? 1 : 0, "the rail section exists only with asks");
      assert.equal(await page.locator('section[aria-label="Needs you"]').locator("xpath=ancestor::*[@data-testid='shell-v2-station-panel']").count(), 0);
      assert.equal(await page.getByTestId("shell-v2-decide-open").count(), 0, "no Decide button");
      assert.equal(await page.getByRole("button", { name: /^Decide/ }).count(), 0);
      assert.equal(await page.locator("#station-tab-direction").count(), 0, "no Direction tab");
      assert.equal(await page.getByRole("button", { name: /Direction queue/ }).count(), 0);
      assert.equal(await page.getByTestId("shell-v2-build-needs").count(), 0, "no build-gates bar");
      assert.equal(await page.locator(".shell-v2-build-gated-chip").count(), 0, "no gated → Needs you pill");
      assert.equal(await page.getByTestId("shell-v2-needs-chip").count(), 1, "exactly one header chip");
    });
  });
}

test("gated flow cards are state only: no Decide/answer control on them", { skip, timeout: 90_000 }, async t => {
  await visit(t, { items: [ask("a1"), ask("a2")] }, async page => {
    const gated = page.getByTestId("shell-v2-build-timeline").getByTestId("shell-v2-build-node-gated");
    for (const node of await gated.all()) assert.equal(await node.getByRole("button", { name: /^Decide|Answer/ }).count(), 0);
  });
});

for (const width of [1091, 1100, 1280]) {
  test(`the "more in other lanes/projects → Decision Desk" line has no overflow at ${width}`, { skip, timeout: 90_000 }, async t => {
    await visit(t, { items: [ask("a1"), ask("a2"), { ...ask("o1"), squad: "studio" }], width, height: 800 }, async page => {
      const section = page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" });
      const link = section.getByTestId("needs-you-elsewhere").getByRole("link");
      await link.waitFor();
      const r = await link.evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth, right: el.getBoundingClientRect().right, left: el.getBoundingClientRect().left, box: el.closest("section").getBoundingClientRect() }));
      assert.ok(r.sw <= r.cw + 1, `text clipped ${JSON.stringify(r)}`);
      assert.ok(r.right <= r.box.right + 1 && r.left >= r.box.left - 1, `link pokes out of the rail ${JSON.stringify(r)}`);
    });
  });
}

test("rail + menu stays inside the viewport with 17 projects at 1280x720", { skip, timeout: 90_000 }, async t => {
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

test("status unavailable: warning-styled chip and no green Building card", { skip, timeout: 90_000 }, async t => {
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

test("0 asks: the chip opens the column with More, so Done recently stays reachable", { skip, timeout: 90_000 }, async t => {
  await visit(t, { items: [] }, async page => {
    const stack = page.getByTestId("shell-v2-right-stack");
    assert.equal(await stack.getByRole("region", { name: "Needs you" }).count(), 0, "collapsed at 0 asks");
    await page.getByTestId("shell-v2-needs-chip").click();
    await stack.getByTestId("needs-you-more").waitFor();
    assert.equal(await stack.getByRole("region", { name: "Needs you" }).count(), 1);
    assert.match(await stack.getByTestId("needs-you-more").innerText(), /Done recently/);
  });
});
