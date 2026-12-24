import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { applyFolderOp, foldersOf } from "../server/teams-file.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("rail folders move by drag and keyboard, persist, and respect read-only access", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    let registry = {
      ...TEAMS_REGISTRY, revision: "1".repeat(40), folders: [{ name: "Games", asleep: false }, { name: "Spare", asleep: false }], // Spare sits below Games: with the Sleep tile gone, the short test rail's bottom "Top level" drop strip would otherwise cover Games
      teams: [...TEAMS_REGISTRY.teams, { id: "garden", name: "Garden", color: "#5eab87", lanes: [], paths: [] }],
    };
    const edits = [];
    let conflict = false;
    let gate = null;
    const routeTeams = async route => {
      if (route.request().method() === "GET") return route.fulfill({ json: registry });
      assert.equal(route.request().method(), "PATCH");
      const op = route.request().postDataJSON();
      assert.equal(op.revision, registry.revision);
      edits.push(op);
      await gate;
      if (conflict) return route.fulfill({ status: 409, json: { error: "teams.json changed" } });
      const update = applyFolderOp(op, registry.teams, foldersOf(registry));
      assert.equal(update.error, undefined);
      registry = { ...registry, ...update, revision: edits.length.toString(16).padStart(40, "0") };
      return route.fulfill({ json: registry });
    };
    const open = (localAccess, width = 1920, query = "&team=vibesquad&focus=1") => openPage({
      url: baseUrl + "/?demo=1&riff=1" + query,
      contextOptions: { viewport: { width, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [
        ["**/api/teams", routeTeams],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess } })],
      ],
    });
    const { page } = await open("owner");
    const rail = page.getByRole("navigation", { name: "Projects", exact: true });
    const garden = rail.getByRole("button", { name: /^Garden, / });
    const games = rail.getByRole("button", { name: /^Games folder/ });
    const sleep = rail.getByRole("button", { name: /^Sleep folder/ });
    const dialog = page.getByRole("dialog");
    await games.waitFor();
    assert.equal(await sleep.count(), 0, "cockpit rail: an empty Sleep folder shows no tile; sleeping lives in the + menu");
    await rail.locator(".shell-v2-rail-plus summary").click();
    await rail.getByRole("button", { name: /^Sleep .+…$/ }).waitFor();
    await rail.locator(".shell-v2-rail-plus summary").click();
    await rail.locator('[data-rail-project="garden"][draggable="true"]').waitFor();
    await garden.dragTo(games);
    await rail.getByRole("button", { name: "Games folder, 1 project", exact: true }).waitFor();
    assert.equal(edits.at(-1).folder, "Games");
    await games.click();
    assert.equal(await garden.count(), 0);
    await page.reload();
    await games.waitFor();
    assert.equal(await games.getAttribute("aria-expanded"), "false");
    await games.click();
    await garden.press("Shift+F10");
    await dialog.getByRole("combobox").selectOption("Sleep");
    conflict = true;
    await dialog.getByRole("button", { name: "Move", exact: true }).click();
    await dialog.getByRole("alert").getByText("teams.json changed").waitFor();
    assert.equal(registry.teams.at(-1).folder, "Games");
    conflict = false;

    // While one save runs, a submit that would change nothing (back to the folder it is in) must not close the box.
    let release;
    gate = new Promise(resolve => { release = resolve; });
    conflict = true;
    const before = edits.length;
    await dialog.locator("form").evaluate(form => {
      form.requestSubmit();
      form.elements.namedItem("folder").value = "Games";
      form.requestSubmit();
    });
    await page.waitForTimeout(100);
    assert.equal(await dialog.isVisible(), true, "Move box still open while saving");
    release();
    gate = null;
    await dialog.getByRole("alert").getByText("teams.json changed").waitFor();
    assert.equal(edits.length, before + 1);
    conflict = false;
    await dialog.getByRole("combobox").selectOption("Sleep");
    await dialog.getByRole("button", { name: "Move", exact: true }).click({ clickCount: 2 });
    await sleep.filter({ hasText: "Sleep · 1" }).waitFor();
    assert.equal(await sleep.getAttribute("aria-expanded"), "false");
    assert.match(await sleep.getAttribute("title"), /cannot wake automatically or start work/);
    assert.equal(edits.filter(op => op.folder === "Sleep").length, 3);
    assert.equal(await garden.count(), 0);
    await sleep.click();
    assert.match(await garden.getAttribute("aria-label"), /asleep$/);
    await garden.focus();
    await page.keyboard.press("Shift+F10"); // the cockpit rail has no ⋯ buttons; the context menu key opens Move to folder…
    await dialog.getByRole("combobox").selectOption("");
    await dialog.getByRole("button", { name: "Move", exact: true }).click();
    await sleep.waitFor({ state: "detached" });
    assert.equal(edits.at(-1).folder, null);
    assert.equal(await garden.getAttribute("data-state"), "idle");
    assert.equal(await rail.getByRole("button", { name: "Manage Sleep folder" }).count(), 0);

    await rail.locator(".shell-v2-rail-plus summary").click();
    await rail.getByRole("button", { name: "New folder", exact: true }).click();
    await dialog.getByRole("textbox").fill("Studio");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await rail.getByRole("button", { name: /^Studio folder/ }).waitFor();
    // Cockpit rail: folder rename/delete (the ⋯ Manage button) is not shown here, so those steps are no longer covered.

    const { page: reader } = await open("read-only");
    const readerRail = reader.getByRole("navigation", { name: "Projects", exact: true });
    await reader.locator('[data-rail-project="garden"][draggable="false"]').waitFor();
    const readGarden = readerRail.getByRole("button", { name: /^Garden, / });
    assert.equal(await readGarden.getAttribute("draggable"), "false");
    assert.equal(await readerRail.getByRole("button", { name: /New folder|Move Garden|Manage Studio/ }).count(), 0);
    assert.equal(await readerRail.getByRole("button", { name: /^Sleep folder/ }).count(), 0);
    const main = rail.getByRole("button", { name: /^VibeSquad, / });
    await garden.dragTo(main);
    await dialog.getByRole("textbox").fill("Pair");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await rail.getByRole("button", { name: "Pair folder, 2 projects", exact: true }).waitFor();
    assert.equal(edits.at(-1).op, "groupProjects");
    await rail.getByRole("button", { name: "Manage Pair folder" }).count().then(n => assert.equal(n, 0, "cockpit rail shows no Manage button"));

    // Home's plain rail has the Manage box: submitting the unchanged name while a delete is saving must not close it.
    const { page: home } = await open("owner", 1920, "");
    let browserBoxes = 0;
    home.on("dialog", box => { browserBoxes++; void box.dismiss(); });
    const manage = home.getByRole("dialog");
    await home.getByRole("button", { name: "Manage Pair folder", exact: true }).click();
    const beforeDelete = edits.length;
    await manage.getByRole("button", { name: "Delete folder", exact: true }).click();
    await manage.getByRole("heading", { name: "Delete the folder Pair?" }).waitFor();
    assert.match(await manage.getByTestId("folder-delete-note").textContent(), /^Only the folder is deleted\. Its 2 projects stay and move out of the folder: .*Garden.*\.$/);
    assert.equal(await home.evaluate(() => document.activeElement?.textContent), "Cancel", "the focus is never on the delete button");
    assert.equal(edits.length, beforeDelete, "asking deletes nothing");
    gate = new Promise(resolve => { release = resolve; });
    conflict = true;
    await manage.locator("form").evaluate(form => { form.requestSubmit(); form.requestSubmit(); });
    await home.waitForTimeout(100);
    assert.equal(await manage.isVisible(), true, "the box is still open while the delete is saving");
    release();
    gate = null;
    await manage.getByRole("alert").getByText("teams.json changed").waitFor();
    conflict = false;
    assert.deepEqual(edits.slice(beforeDelete).map(op => op.op), ["deleteFolder"]);
    await manage.getByRole("button", { name: "Cancel", exact: true }).click();
    await manage.waitFor({ state: "detached" });
    await home.getByRole("button", { name: "Manage Pair folder", exact: true }).click();
    await manage.getByRole("button", { name: "Rename", exact: true }).click();
    await manage.waitFor({ state: "detached" });
    assert.equal(edits.length, beforeDelete + 1, "an unchanged name still just closes the box");
    await home.getByRole("button", { name: "Manage Pair folder", exact: true }).click();
    await manage.getByRole("button", { name: "Delete folder", exact: true }).click();
    await manage.getByRole("heading", { name: "Delete the folder Pair?" }).waitFor();
    await manage.getByRole("button", { name: "Delete folder", exact: true }).click();
    await manage.waitFor({ state: "detached" });
    assert.equal(await home.getByRole("button", { name: "Manage Pair folder", exact: true }).count(), 0);
    assert.equal(browserBoxes, 0, "no browser confirm");

    const { page: small } = await open("owner", 320);
    await small.getByTestId("phone-cockpit").waitFor();
    assert.equal(await small.locator(".shell-v2-project-rail").isVisible(), false);
    assert.ok(await small.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });
});
