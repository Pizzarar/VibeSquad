// One Chat W2-6 "Revert One Chat" in the real app: it asks first (count + effect), the keyboard drives it,
// the write carries the revision guard, and at every desk width from the narrowest (601px; phones get the cockpit) to 1440px
// the confirm and the result stay inside the app (.boring-app is overflow:hidden, so anything past its edge is cut off).
// Screenshots: $VS_TEST_SHELL_V2_SCREENSHOTS.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const screenshots = process.env.VS_TEST_SHELL_V2_SCREENSHOTS || join(homedir(), ".cache", "vs-test-tmp", "desk-shell-v2");
const pw = resolvePlaywright({ npx: false });
const skip = browserSkipReason({ pw, exe: findBrowser() });
const REV_A = "a".repeat(40);
const REV_B = "b".repeat(40);

/** VibeSquad with its `vibesquad` lane pinned to One Chat (1 One Chat lane), at `revision`. */
const registry = revision => {
  const reg = structuredClone(TEAMS_REGISTRY);
  reg.revision = revision;
  reg.teams[0].lanes = reg.teams[0].lanes.map(l => (l.id === "vibesquad" ? { ...l, controller: "one-chat" } : l));
  return reg;
};

async function session(t, viewport, server, body, workTimeoutMs = 90_000) {
  mkdirSync(screenshots, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs, chromium: pw.chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
    const patches = [];
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => {
          const request = route.request();
          if (request.method() === "PATCH") {
            const op = request.postDataJSON();
            patches.push(op);
            return route.fulfill(server.patch(op));
          }
          const reg = server.get();
          return route.fulfill(reg?.fulfill ?? { json: reg });
        }],
        ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, projects: { vibesquad: { project: "vibesquad", held: false } }, work: [], events: [], pending: {} } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport, colorScheme: "light" },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")`,
      defaultTimeout: 8_000,
    });
    await page.getByTestId("boring-station-bar").waitFor();
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.getByText("Navigate", { exact: true }).click();
    await page.getByTestId("shell-v2-revert-classic").waitFor();
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
    await body({ page, patches, focused, id: name => page.getByTestId(name) });
  });
}

/** A server that commits the revert: the next GET is the reverted registry at REV_B. */
const committing = () => {
  let reg = registry(REV_A);
  return {
    get: () => reg,
    patch: op => {
      if (op.revision !== reg.revision) return { status: 409, json: { error: "teams.json changed", ...reg } };
      reg = structuredClone(reg);
      reg.revision = REV_B;
      reg.teams[0].controller = "classic";
      reg.teams[0].lanes = reg.teams[0].lanes.map(({ controller: _c, ...l }) => l);
      return { json: { ok: true, teamId: "vibesquad", reverted: ["vibesquad"], cleared: ["vibesquad"], revision: REV_B } };
    },
  };
};

/** The callout lies fully inside the .boring-app box (which clips its overflow) and its own content is not clipped. */
const inApp = async (page, locator, label) => {
  const box = await locator.boundingBox();
  assert.ok(box, `${label}: visible`);
  const app = await page.locator(".boring-app").first().boundingBox();
  assert.ok(app, "app box");
  const inside = box.x >= app.x - 0.5 && box.x + box.width <= app.x + app.width + 0.5 && box.y >= app.y - 0.5 && box.y + box.height <= app.y + app.height + 0.5;
  assert.ok(inside, `${label} inside .boring-app ${JSON.stringify(app)}: ${JSON.stringify(box)}`);
  const clipped = await locator.evaluate(node => node.scrollWidth > node.clientWidth + 1);
  assert.equal(clipped, false, `${label}: content not clipped`);
};

const inViewport = async (locator, width) => {
  const box = await locator.boundingBox();
  assert.ok(box, "visible");
  assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5, `inside 0..${width}: ${JSON.stringify(box)}`);
  const clipped = await locator.evaluate(node => node.scrollWidth > node.clientWidth + 1);
  assert.equal(clipped, false, "content not clipped");
};

test("revert asks first with count and effect; Escape cancels with nothing sent; keyboard confirm sends the guarded write", { skip }, async t => {
  await session(t, { width: 1440, height: 900 }, committing(), async ({ page, patches, focused, id }) => {
    const trigger = id("shell-v2-revert-classic");
    assert.equal(await trigger.innerText(), "Revert One Chat (1)");
    await inApp(page, trigger, "revert trigger");
    assert.notEqual(await trigger.innerText(), await id("shell-v2-back-classic").innerText());
    // Tap: a confirm, not a write.
    await trigger.click();
    const confirm = page.getByRole("alertdialog", { name: "Revert VibeSquad to the classic controller" });
    await confirm.waitFor();
    assert.match(await confirm.innerText(), /1 One Chat lane goes back to classic: the project default becomes classic and every lane override is cleared/);
    assert.equal(await focused(), "shell-v2-revert-no");
    assert.equal(await trigger.getAttribute("aria-expanded"), "true");
    // A modal: described by its effect sentence, and Tab / Shift+Tab stay inside it.
    assert.equal(await confirm.getAttribute("aria-modal"), "true");
    const describedBy = await confirm.getAttribute("aria-describedby");
    assert.ok(describedBy);
    assert.equal(await page.evaluate(id => document.getElementById(id)?.getAttribute("data-testid"), describedBy), "shell-v2-revert-effect");
    await page.keyboard.press("Tab");
    assert.equal(await focused(), "shell-v2-revert-yes");
    await page.keyboard.press("Tab");
    assert.equal(await focused(), "shell-v2-revert-no");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focused(), "shell-v2-revert-yes");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focused(), "shell-v2-revert-no");
    await page.keyboard.press("Escape");
    await confirm.waitFor({ state: "detached" });
    assert.equal(await focused(), "shell-v2-revert-classic");
    assert.deepEqual(patches, []);
    // Keyboard: Enter opens, Shift+Tab to the confirm button, Enter reverts.
    await page.keyboard.press("Enter");
    await confirm.waitFor();
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focused(), "shell-v2-revert-yes");
    await page.keyboard.press("Enter");
    const note = id("shell-v2-revert-note");
    await note.waitFor();
    assert.match(await note.innerText(), /1 lane back to classic; 1 lane override cleared/);
    assert.deepEqual(patches, [{ op: "revertAllControllers", teamId: "vibesquad", revision: REV_A }]);
    // Nothing left to revert: the trigger is disabled and focus lands on the result's Dismiss, not BODY.
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-revert-classic"]')?.getAttribute("data-count") === "0");
    assert.equal(await trigger.isDisabled(), true);
    assert.equal(await id("shell-v2-revert").getAttribute("aria-busy"), null);
    assert.equal(await focused(), "shell-v2-revert-dismiss");
    await page.screenshot({ path: join(screenshots, "revert-1440x900.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await note.waitFor({ state: "detached" });
  });
});

test("at 601px (the narrowest desk; phones get the cockpit) the confirm and a failure note fit the viewport, unclipped; a 409 says so and keeps focus on the trigger", { skip }, async t => {
  const reg = registry(REV_A);
  const server = { get: () => reg, patch: () => ({ status: 409, json: { error: "teams.json changed", ...reg } }) };
  await session(t, { width: 601, height: 844 }, server, async ({ page, patches, focused, id }) => {
    const trigger = id("shell-v2-revert-classic");
    await inViewport(trigger, 601);
    await trigger.click();
    const confirm = id("shell-v2-revert-confirm");
    await confirm.waitFor();
    await inViewport(confirm, 601);
    await page.screenshot({ path: join(screenshots, "revert-confirm-601x844.png"), animations: "disabled" });
    await id("shell-v2-revert-yes").click();
    const note = id("shell-v2-revert-note");
    await note.waitFor();
    assert.match(await note.innerText(), /Revert failed: Project settings changed/);
    await inViewport(note, 601);
    assert.equal(patches.length, 1);
    assert.equal(patches[0].revision, REV_A);
    assert.equal(await focused(), "shell-v2-revert-classic");
    await page.screenshot({ path: join(screenshots, "revert-error-601x844.png"), animations: "disabled" });
  });
});

test("with no usable registry revision the revert refreshes, then refuses without sending an unguarded write", { skip }, async t => {
  const reg = registry("ui-overlap-guard"); // not a 40-hex revision
  const server = { get: () => reg, patch: () => ({ json: { ok: true, reverted: ["vibesquad"], cleared: ["vibesquad"], revision: REV_B } }) };
  await session(t, { width: 1440, height: 900 }, server, async ({ page, patches, id }) => {
    await id("shell-v2-revert-classic").click();
    await id("shell-v2-revert-yes").click();
    await page.getByRole("alert").filter({ hasText: "nothing was changed" }).waitFor();
    assert.deepEqual(patches, []);
  });
});

test("at every desk width (601-1440px) the confirm and the long failure note lie fully inside the app, unclipped", { skip }, async t => {
  const reg = registry(REV_A);
  const server = { get: () => reg, patch: () => ({ status: 409, json: { error: "teams.json changed", ...reg } }) };
  await session(t, { width: 601, height: 844 }, server, async ({ page, patches, id }) => {
    for (const width of [601, 840, 900, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      const trigger = id("shell-v2-revert-classic");
      await trigger.click(); // also clears the previous width's note
      const confirm = id("shell-v2-revert-confirm");
      await confirm.waitFor();
      await inApp(page, confirm, `confirm@${width}`);
      await page.screenshot({ path: join(screenshots, `revert-confirm-${width}x844.png`), animations: "disabled" });
      await id("shell-v2-revert-yes").click();
      const note = id("shell-v2-revert-note");
      await note.waitFor();
      assert.match(await note.innerText(), /Revert failed: Project settings changed/);
      await inApp(page, note, `note@${width}`);
      await page.screenshot({ path: join(screenshots, `revert-error-${width}x844.png`), animations: "disabled" });
    }
    assert.equal(patches.length, 6);
    assert.ok(patches.every(p => p.revision === REV_A));
  }, 120_000);
});

test("a 409 whose follow-up registry read fails keeps the 'changed, check the latest' note and sends nothing more", { skip }, async t => {
  const reg = registry(REV_A);
  let failReads = false;
  const server = {
    get: () => (failReads ? { fulfill: { status: 500, json: { error: "boom" } } } : reg),
    patch: () => { failReads = true; return { status: 409, json: { error: "teams.json changed", ...reg } }; },
  };
  await session(t, { width: 1440, height: 900 }, server, async ({ page, patches, focused, id }) => {
    await id("shell-v2-revert-classic").click();
    await id("shell-v2-revert-yes").click();
    const note = id("shell-v2-revert-note");
    await note.waitFor();
    assert.match(await note.innerText(), /Project settings changed\. Check the latest and try again\./);
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-revert"]')?.getAttribute("aria-busy") === null);
    assert.equal(await focused(), "shell-v2-revert-classic");
    assert.equal(patches.length, 1);
    assert.equal(patches[0].revision, REV_A);
    assert.match(await note.innerText(), /Check the latest/);
  });
});
