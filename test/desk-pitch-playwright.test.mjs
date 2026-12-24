import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const artifacts = join(homedir(), ".cache", "vs-test-tmp", "desk-pitch");
const pitch = "Build a garden planner.\n\nStart with a planting calendar.";

test("New Squad attaches and seeds a pitch in Normal mode, dark and light", { skip, timeout: 120_000 + BROWSER_SLOT_WAIT_MS }, async (t) => {
  mkdirSync(artifacts, { recursive: true });
  const fixture = mkdtempSync(join(artifacts, "fixture-"));
  const repo = join(fixture, "app");
  const registry = join(fixture, "teams.json");
  const env = { VIBESQUAD_HOME: fixture, VIBESQUAD_TEAMS_FILE: registry };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  mkdirSync(repo);
  writeFileSync(registry, JSON.stringify({ teams: [] }));
  const server = createServer(createVibesquadMiddleware(repo));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const teamsUrl = `http://127.0.0.1:${server.address().port}/api/teams`;

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage }) => {
    for (const theme of ["dark", "light"]) {
      const projectName = `garden-${theme}`;
      const project = join(fixture, projectName);
      mkdirSync(project);
      const { context, page } = await openPage({
        label: theme,
        contextOptions: { viewport: { width: 1920, height: 1080 } },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "${theme}" }));`,
        routes: async (context) => {
          await context.route("**/__vibesquad/**", (route) => route.fulfill({ json: {} }));
          await context.route("**/api/teams", async (route) => {
            const request = route.request();
            const response = await fetch(teamsUrl, {
              method: request.method(),
              headers: ownerHeaders({ "content-type": "application/json" }),
              body: request.postData() ?? undefined,
            });
            await route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
          });
        },
      });
      await page.locator(`html[data-vibe="boring"][data-theme="${theme}"]`).waitFor();
      await page.getByRole("button", { name: "New project", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "New project" });
      await modal.getByPlaceholder(/my-app/).fill(projectName);
      await modal.getByTestId("new-squad-start-buddy").uncheck();
      const input = modal.locator('input[type="file"]');
      const textarea = modal.getByRole("textbox", { name: "Pitch (what are we building?)" });

      const chooserPromise = page.waitForEvent("filechooser");
      await modal.getByRole("button", { name: "Attach .md/.txt" }).click();
      const chooser = await chooserPromise;
      await chooser.setFiles({ name: "pitch.md", mimeType: "text/markdown", buffer: Buffer.from(pitch) });
      await modal.getByText(`${pitch.length} / 8,000`, { exact: true }).waitFor();
      assert.equal(await textarea.inputValue(), pitch);
      await modal.getByRole("tab", { name: "From GitHub" }).click();
      assert.equal(await textarea.inputValue(), pitch);
      await modal.getByRole("tab", { name: "Local folder" }).click();

      await input.setInputFiles({ name: "image.png", mimeType: "image/png", buffer: Buffer.from([137, 80, 78, 71]) });
      await modal.getByRole("alert").getByText("Choose a .md or .txt file.").waitFor();
      await input.setInputFiles({ name: "binary.txt", mimeType: "text/plain", buffer: Buffer.from([0xff, 0xfe, 65, 0]) });
      await modal.getByRole("alert").getByText(/contains a NUL byte/).waitFor();
      await input.setInputFiles({ name: "large.md", mimeType: "text/markdown", buffer: Buffer.alloc(8_001, "x") });
      await modal.getByRole("alert").getByText(/exceeds 8,000 characters/).waitFor();
      assert.equal(await textarea.inputValue(), pitch);
      await input.setInputFiles({ name: "pitch.md", mimeType: "text/markdown", buffer: Buffer.from(pitch) });
      await modal.getByRole("alert").waitFor({ state: "hidden" });

      await modal.screenshot({ path: join(artifacts, `new-squad-${theme}.png`), animations: "disabled" });
      const saved = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/teams" && response.request().method() === "PUT");
      await modal.getByRole("button", { name: "Create", exact: true }).click();
      const response = await saved;
      assert.equal(response.status(), 200);
      await modal.waitFor({ state: "hidden" });
      const { teams } = await response.json();
      const team = teams.find((candidate) => candidate.id === `team-${projectName}`);
      const hub = team.lanes.find((lane) => lane.hub);
      assert.ok(readFileSync(join(project, "docs", "brainstorm", `${hub.id}.md`), "utf8").endsWith(`## Pitch\n${pitch}\n`));
      await context.close();
    }
  });
});
