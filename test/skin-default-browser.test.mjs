// The new look is the default (src/skin.ts): what a real browser shows on a fresh start, after "Use the old look", in a second tab,
// in Psycho mode, while the page loads, and on phones, which keep the old look.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

// Records every data-skin value from the moment <body> exists, and whether the old top bar was ever in the page.
const WATCH = `(() => {
  const seen = window.__look = { skins: [], oldBar: false };
  const note = () => {
    if (!document.body) return;
    const skin = document.documentElement.dataset.skin ?? null;
    if (seen.skins.at(-1) !== skin || !seen.skins.length) seen.skins.push(skin);
    if (document.querySelector('[data-testid="boring-station-bar"]')) seen.oldBar = true;
  };
  new MutationObserver(note).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-skin"] });
})();`;
const SEEDED = `if (!localStorage.getItem("test.seeded")) { localStorage.setItem("test.seeded", "1"); localStorage.setItem("vs.vibePicked", "1"); SEED }`;
const init = (seed = "") => SEEDED.replace("SEED", seed) + WATCH;

const session = (t, fn) => withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, ({ openPage, baseUrl }) =>
  fn((seed, width = 1440) => openPage({ url: baseUrl + "/?demo=1&riff=1", initScript: init(seed), defaultTimeout: 10_000,
    contextOptions: { viewport: { width, height: 900 }, colorScheme: "dark" } }), baseUrl));

const skinOf = (page) => page.evaluate(() => document.documentElement.dataset.skin ?? null);
const savedOf = (page) => page.evaluate(() => [localStorage.getItem("vs.skin"), localStorage.getItem("vs.shell")]);
const look = (page) => page.evaluate(() => window.__look);

async function assertNewLook(page) {
  await page.locator(".shell-v2-mock-topbar").waitFor();
  assert.equal(await page.getByTestId("boring-station-bar").count(), 0);
  assert.equal(await skinOf(page), "final-mock");
}
async function assertOldLook(page) {
  await page.getByTestId("boring-station-bar").waitFor();
  assert.equal(await page.locator(".shell-v2-mock-topbar").count(), 0);
  assert.equal(await skinOf(page), null);
}
async function useOldLook(page) {
  await page.getByTestId("shell-v2-mock-more-trigger").click();
  await page.getByTestId("shell-v2-mock-old-look").click();
}

test("a fresh browser gets the new look, with no flash of the old one", { skip }, async (t) => {
  await session(t, async (open) => {
    const { page } = await open();
    await assertNewLook(page);
    assert.deepEqual(await savedOf(page), [null, null], "nothing is saved until the owner chooses");
    await page.waitForTimeout(500);
    assert.deepEqual(await look(page), { skins: ["final-mock"], oldBar: false });
  });
});

for (const shell of [null, "classic", "v2"]) {
  test(`"Use the old look" returns to the saved shell (${shell ?? "none saved"}), survives a reload, and Settings turns the new look back on`, { skip }, async (t) => {
    await session(t, async (open) => {
      const { page } = await open(shell ? `localStorage.setItem("vs.shell", "${shell}");` : "");
      await assertNewLook(page);
      await useOldLook(page);
      const assertSavedShell = async () => {
        await assertOldLook(page);
        if (shell === "v2") await page.getByTestId("shell-v2-frame").waitFor();
        else assert.equal(await page.getByTestId("shell-v2-frame").count(), 0, "Classic has no Shell v2 frame");
        assert.deepEqual(await savedOf(page), ["off", shell]);
      };
      await assertSavedShell();
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "MAIN", "focus goes to the page, not to nothing");

      await page.reload();
      await assertSavedShell();
      assert.deepEqual((await look(page)).skins, [null], "the reload never shows the new look");

      await page.getByRole("button", { name: "Settings" }).last().click();
      await page.getByTestId("settings-final-mock-skin-off").and(page.locator('[aria-pressed="true"]')).waitFor();
      await page.getByTestId("settings-final-mock-skin-on").click();
      await assertNewLook(page);
      assert.deepEqual(await savedOf(page), ["final-mock", shell]);
    });
  });
}

test("another open tab follows the switch both ways", { skip }, async (t) => {
  await session(t, async (open, baseUrl) => {
    const { context, page } = await open();
    const other = await context.newPage();
    await other.goto(baseUrl + "/?demo=1&riff=1");
    await assertNewLook(page);
    await assertNewLook(other);
    await useOldLook(page);
    await assertOldLook(page);
    await assertOldLook(other);
    await other.getByRole("button", { name: "Settings" }).last().click();
    await other.getByTestId("settings-final-mock-skin-on").click();
    await assertNewLook(other);
    await assertNewLook(page);
  });
});

test("Psycho mode never gets the new look, and leaving it brings the new look back", { skip }, async (t) => {
  await session(t, async (open) => {
    const { page } = await open(`localStorage.setItem("vs.vibeMigratedNormal", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "fun" }));`);
    await page.locator("html[data-vibe='fun'] #root > *").first().waitFor();
    await page.waitForTimeout(500);
    assert.deepEqual((await look(page)).skins, [null]);
    assert.equal(await page.locator(".shell-v2-mock-topbar").count(), 0);
    await page.getByRole("button", { name: /Settings/ }).last().click();
    await page.getByTestId("settings-nav-about").click();
    await page.getByTestId("settings-legacy-psycho-off").click();
    await assertNewLook(page);
  });
});

test("a phone with nothing saved keeps the old look from the first paint", { skip }, async (t) => {
  await session(t, async (open) => {
    const { page } = await open("", 390);
    await page.getByTestId("phone-cockpit").waitFor();
    await page.waitForTimeout(500);
    assert.deepEqual((await look(page)).skins, [null]);
    assert.deepEqual(await savedOf(page), [null, null]);
  });
});

test("a phone where the new look was chosen still gets it", { skip }, async (t) => {
  await session(t, async (open) => {
    const { page } = await open(`localStorage.setItem("vs.skin", "final-mock");`, 390);
    await page.getByTestId("phone-cockpit").waitFor();
    await page.waitForTimeout(500);
    assert.deepEqual((await look(page)).skins, ["final-mock"]);
  });
});

test("resizing across the phone width swaps the look with the layout, both ways", { skip }, async (t) => {
  await session(t, async (open) => {
    const { page } = await open();
    await assertNewLook(page);
    for (let i = 0; i < 2; i++) {
      await page.setViewportSize({ width: 600, height: 900 });
      await page.getByTestId("phone-cockpit").waitFor();
      assert.equal(await skinOf(page), null);
      await page.setViewportSize({ width: 601, height: 900 });
      await page.getByTestId("phone-cockpit").waitFor({ state: "detached" });
      await page.locator(".shell-v2-mock-topbar").waitFor({ state: "attached" });
      assert.equal(await skinOf(page), "final-mock");
    }
    assert.deepEqual(await savedOf(page), [null, null], "resizing saves nothing");
    assert.equal((await look(page)).oldBar, false, "the old desktop bar never shows on the way");
  });
});
