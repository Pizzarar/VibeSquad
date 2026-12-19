// One Chat W2-6 "Revert project controller…" in the real app: it asks first (count + effect), the keyboard drives it,
// the write carries the revision guard, and at the narrowest desk (601px; phones get the cockpit) the confirm and the result stay inside the viewport.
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

async function session(t, viewport, server, body) {
  mkdirSync(screenshots, { recursive: true });
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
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
          return route.fulfill({ json: server.get() });
        }],
        ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, projects: { vibesquad: { project: "vibesquad", held: false } }, work: [], events: [], pending: {} } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport, colorScheme: "light" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")`,
      defaultTimeout: 8_000,
    });
    await page.getByTestId("boring-station-bar").waitFor();
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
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

const inViewport = async (locator, width) => {
  const box = await locator.boundingBox();
  assert.ok(box, "visible");
  assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5, `inside 0..${width}: ${JSON.stringify(box)}`);
  const clipped = await locator.evaluate(node => node.scrollWidth > node.clientWidth + 1);
  assert.equal(clipped, false, "content not clipped");
};

test("revert asks first with count and effect; Escape cancels with nothing sent; keyboard confirm sends the guarded write", { timeout: 90_000, skip }, async t => {
  await session(t, { width: 1440, height: 900 }, committing(), async ({ page, patches, focused, id }) => {
    const trigger = id("shell-v2-revert-classic");
    assert.equal(await trigger.innerText(), "Revert project controller… · 1 One Chat lane");
    assert.notEqual(await trigger.innerText(), await id("shell-v2-back-classic").innerText());
    // Tap: a confirm, not a write.
    await trigger.click();
    const confirm = page.getByRole("alertdialog", { name: "Revert VibeSquad to the classic controller" });
    await confirm.waitFor();
    assert.match(await confirm.innerText(), /1 One Chat lane goes back to classic: the project default becomes classic and every lane override is cleared/);
    assert.equal(await focused(), "shell-v2-revert-no");
    assert.equal(await trigger.getAttribute("aria-expanded"), "true");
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

test("at 601px (the narrowest desk; phones get the cockpit) the confirm and a failure note fit the viewport, unclipped; a 409 says so and keeps focus on the trigger", { timeout: 90_000, skip }, async t => {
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

test("with no usable registry revision the revert refreshes, then refuses without sending an unguarded write", { timeout: 90_000, skip }, async t => {
  const reg = registry("ui-overlap-guard"); // not a 40-hex revision
  const server = { get: () => reg, patch: () => ({ json: { ok: true, reverted: ["vibesquad"], cleared: ["vibesquad"], revision: REV_B } }) };
  await session(t, { width: 1440, height: 900 }, server, async ({ page, patches, id }) => {
    await id("shell-v2-revert-classic").click();
    await id("shell-v2-revert-yes").click();
    await page.getByRole("alert").filter({ hasText: "nothing was changed" }).waitFor();
    assert.deepEqual(patches, []);
  });
});
