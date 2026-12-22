import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { applyFolderOp, foldersOf } from "../server/teams-file.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("rail folders move by drag and keyboard, persist, and respect read-only access", { timeout: 90_000, skip }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    let registry = {
      ...TEAMS_REGISTRY, revision: "1".repeat(40), folders: [{ name: "Games", asleep: false }],
      teams: [...TEAMS_REGISTRY.teams, { id: "garden", name: "Garden", color: "#5eab87", lanes: [], paths: [] }],
    };
    const edits = [];
    let conflict = false;
    const routeTeams = async route => {
      if (route.request().method() === "GET") return route.fulfill({ json: registry });
      assert.equal(route.request().method(), "PATCH");
      const op = route.request().postDataJSON();
      assert.equal(op.revision, registry.revision);
      edits.push(op);
      if (conflict) return route.fulfill({ status: 409, json: { error: "teams.json changed" } });
      const update = applyFolderOp(op, registry.teams, foldersOf(registry));
      assert.equal(update.error, undefined);
      registry = { ...registry, ...update, revision: edits.length.toString(16).padStart(40, "0") };
      return route.fulfill({ json: registry });
    };
    const open = (localAccess, width = 1920) => openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width, height: 1080 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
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
    assert.equal(await sleep.getAttribute("aria-expanded"), "false");
    assert.match(await sleep.getAttribute("title"), /cannot wake automatically or start work/);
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
    await dialog.getByRole("button", { name: "Move", exact: true }).click({ clickCount: 2 });
    await sleep.filter({ hasText: "Sleep · 1" }).waitFor();
    assert.equal(edits.filter(op => op.folder === "Sleep").length, 2);
    assert.equal(await garden.count(), 0);
    await sleep.click();
    assert.match(await garden.getAttribute("aria-label"), /asleep$/);
    await rail.getByRole("button", { name: "Move Garden to folder…" }).focus();
    await page.keyboard.press("Enter");
    await dialog.getByRole("combobox").selectOption("");
    await dialog.getByRole("button", { name: "Move", exact: true }).click();
    await sleep.filter({ hasText: "Sleep · 0" }).waitFor();
    assert.equal(edits.at(-1).folder, null);
    assert.equal(await garden.getAttribute("data-state"), "idle");
    assert.equal(await rail.getByRole("button", { name: "Manage Sleep folder" }).count(), 0);

    await rail.locator(".shell-v2-rail-plus summary").click();
    await rail.getByRole("button", { name: "New folder", exact: true }).click();
    await dialog.getByRole("textbox").fill("Studio");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    const manage = rail.getByRole("button", { name: "Manage Studio folder" });
    await manage.focus();
    await page.keyboard.press("Enter");
    const editCount = edits.length;
    await dialog.getByRole("button", { name: "Rename", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(edits.length, editCount);

    const studio = rail.getByRole("button", { name: /^Studio folder/ });
    await studio.click();
    await manage.click();
    await dialog.getByRole("textbox").fill("Lab");
    await dialog.getByRole("button", { name: "Rename", exact: true }).click();
    const lab = rail.getByRole("button", { name: /^Lab folder/ });
    await lab.waitFor();
    assert.equal(await lab.getAttribute("aria-expanded"), "false");
    const collapsePreferences = await page.evaluate(() => JSON.parse(localStorage.getItem("vs.rail.collapsedFolders")));
    assert.equal(Object.hasOwn(collapsePreferences, "Studio"), false);
    assert.equal(collapsePreferences.Lab, true);

    const { page: reader } = await open("read-only");
    const readerRail = reader.getByRole("navigation", { name: "Projects", exact: true });
    await reader.locator('[data-rail-project="garden"][draggable="false"]').waitFor();
    const readGarden = readerRail.getByRole("button", { name: /^Garden, / });
    assert.equal(await readGarden.getAttribute("draggable"), "false");
    assert.equal(await readerRail.getByRole("button", { name: /New folder|Move Garden|Manage Lab/ }).count(), 0);
    await readerRail.getByRole("button", { name: /^Sleep folder/ }).click();
    const main = rail.getByRole("button", { name: /^VibeSquad, / });
    await garden.dragTo(main);
    await dialog.getByRole("textbox").fill("Pair");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await rail.getByRole("button", { name: "Pair folder, 2 projects", exact: true }).waitFor();
    assert.equal(edits.at(-1).op, "groupProjects");
    const pair = rail.getByRole("button", { name: "Manage Pair folder" });
    await pair.focus();
    await page.keyboard.press("Enter");
    page.once("dialog", confirm => confirm.accept());
    await dialog.getByRole("button", { name: "Delete folder", exact: true }).click();
    await pair.waitFor({ state: "detached" });
    assert.equal(registry.teams.some(team => team.folder === "Pair"), false);

    const { page: small } = await open("owner", 320);
    await small.getByTestId("phone-cockpit").waitFor();
    assert.equal(await small.locator(".shell-v2-project-rail").isVisible(), false);
    assert.ok(await small.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });
});
