import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "rolldown/utils";
import { renderToStaticMarkup } from "react-dom/server";

const moduleUrl = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
function componentUrl(name, imports = {}) {
  const path = new URL(`../src/${name}.tsx`, import.meta.url);
  const { code } = transformSync(name + ".tsx", readFileSync(path, "utf8"), { lang: "tsx", jsx: { runtime: "automatic" } });
  return moduleUrl(code
    .replace(/^import "\.\/[^"]+\.css";$/gm, "")
    .replace(/from "([^"]+)"/g, (_, specifier) => `from ${JSON.stringify(imports[specifier] ?? import.meta.resolve(specifier))}`));
}

const stages = {
  empty: { hub: { stage: "exploring", hasAuthorizedPromise: false }, stale: { stage: "exploring", hasAuthorizedPromise: false } },
  building: { hub: { stage: "exploring", hasAuthorizedPromise: false }, feature: { stage: "authorized", hasAuthorizedPromise: true } },
  hubBuilding: { hub: { stage: "authorized", hasAuthorizedPromise: true } },
  oldServer: { hub: { stage: "authorized" } },
};
const { ChatPromiseStatus } = await import(componentUrl("ChatPromiseStatus", {
  "./LaneStageBadges": moduleUrl(`export const useLaneStages = (active) => active ? ${JSON.stringify(stages)} : null;`),
  "./laneStage": new URL("../src/laneStage.ts", import.meta.url).href,
  "./pinActions": moduleUrl("export const openBriefEditor = (target) => target;"),
  "./ThinkingSpacePill": componentUrl("ThinkingSpacePill"),
}));
const status = (props) => ChatPromiseStatus({
  active: true, teamId: "empty", laneId: "hub", projectName: "Studio", laneName: "Desk", ...props,
});
const openPill = (element) => element.props.children[0].props.onOpenPromises();

test("an authorized capture without terms shows the project empty state and opens All proposals", () => {
  const element = status({});
  const html = renderToStaticMarkup(element);
  assert.match(html, /Thinking space · nothing builds until you authorize a promise/);
  assert.match(html, /title="View this lane’s promises"/);
  assert.match(html, /<button[^>]+>No authorized work in Studio · View Desk proposals<\/button>/);
  assert.deepEqual(openPill(element), { squadId: "empty", laneId: "hub", laneName: "Desk", initialView: "all" });
});

test("project status spans lanes, while the pill chooses the view for its own lane", () => {
  const otherLane = status({ teamId: "building" });
  assert.doesNotMatch(renderToStaticMarkup(otherLane), /No authorized work/);
  assert.equal(openPill(otherLane).initialView, "all");
  assert.equal(openPill(status({ teamId: "hubBuilding" })).initialView, "authorized");
  for (const props of [{ teamId: "unknown" }, { teamId: "oldServer" }, { active: false }]) {
    assert.doesNotMatch(renderToStaticMarkup(status(props)), /No authorized work/);
  }
});

test("hub chat keeps promise controls in the header and opens captured proposals in both themes", { timeout: 60_000 }, async (t) => {
  const { findBrowser, resolvePlaywright, serveDist, withBrowserSession } = await import("../scripts/ui-overlap/env.mjs");
  const { chromium } = resolvePlaywright({ npx: false });
  const lane = { stage: "exploring", hasAuthorizedPromise: false };
  const routes = async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/__vibesquad/health") return route.fulfill({ json: { localAccess: "full" } });
    if (pathname === "/__vibesquad/proposals/stages") {
      return route.fulfill({ json: { stages: { efi: { efi: lane }, vibesquad: { riffbot: lane } } } });
    }
    if (pathname === "/__vibesquad/proposals") {
      const proposal = { id: "capture", title: "Captured menu idea", status: "draft", revision: 1,
        authorizationState: "none", refs: [], comparisons: [], assumptions: [], dissents: [] };
      return route.fulfill({ json: { ok: true, proposals: [proposal], stage: "exploring" } });
    }
    if (pathname === "/__vibesquad/brainstorm-summary") return route.fulfill({ json: { ok: true, content: "" } });
    return route.fulfill({ status: 404, json: {} });
  };
  await withBrowserSession({ signal: t.signal, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const [theme, agent] of [["dark", "demo-hub-riff"], ["light", "demo-hub-overlord"]]) {
      const { page, context } = await openPage({
        label: theme, url: `${baseUrl}/?demo&riff=1&agent=${agent}`, routes: null,
        routeHandlers: [[/\/__vibesquad\//, routes]],
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.vibePicked","1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 8_000,
      });
      try {
        const header = page.getByTestId("boring-agent-header");
        const pill = header.getByRole("button", { name: /Thinking space · nothing builds until you authorize a promise/ });
        await pill.waitFor();
        assert.equal(await pill.evaluate((node) => getComputedStyle(node).borderRadius), "999px");
        await header.getByRole("button", { name: /No authorized work in/ }).waitFor();
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await pill.click();
        const dialog = page.getByRole("dialog", { name: /^Proposals · / });
        await dialog.waitFor().catch(async (error) => {
          throw new Error(JSON.stringify({ errors, dialogs: await page.locator("[role=dialog]").allTextContents() }), { cause: error });
        });
        assert.match(await dialog.getAttribute("aria-label"), /^Proposals · (Desk|Escape From Idle)$/i);
        await dialog.getByRole("heading", { name: "Captured menu idea" }).waitFor();
        await dialog.getByText(/No promise is authorized for build yet/).waitFor();
        await dialog.getByText("Ask this lane’s Brainstorm to fill in the promise terms.").waitFor();
        const authorize = dialog.getByRole("button", { name: "Authorize build (rev 1)" });
        assert.equal(await authorize.isDisabled(), true);
        assert.equal(await authorize.evaluate((node) => getComputedStyle(node).cursor), "not-allowed");
        const all = dialog.getByRole("button", { name: "All", exact: true });
        const authorized = dialog.getByRole("button", { name: "Authorized", exact: true });
        assert.equal(await all.getAttribute("aria-pressed"), "true");
        const background = (button) => button.evaluate((node) => getComputedStyle(node).backgroundColor);
        assert.notEqual(await background(all), await background(authorized));
        await authorized.click();
        await dialog.getByRole("button", { name: "Show all proposals" }).click();
        await dialog.getByRole("heading", { name: "Captured menu idea" }).waitFor();
        await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
        assert.equal(await pill.evaluate((node) => document.activeElement === node), true);

        await page.getByTestId("boring-split-toggle").click();
        await page.getByTestId("boring-split-empty").waitFor();
        for (const width of [1920, 1280, 1000]) {
          await page.setViewportSize({ width, height: 1080 });
          const layout = await header.evaluate((node) => {
            const name = node.querySelector(".boring-agent-name").getBoundingClientRect();
            const status = node.querySelector(".chat-promise-status").getBoundingClientRect();
            return { nameWidth: name.width, nameBottom: name.bottom, statusTop: status.top,
              height: node.clientHeight, overflow: node.scrollWidth - node.clientWidth };
          });
          assert.ok(layout.nameWidth >= 40 && layout.statusTop >= layout.nameBottom &&
            layout.height < 150 && layout.overflow <= 1, `Split at ${width}px: ${JSON.stringify(layout)}`);
        }
        await page.setViewportSize({ width: 1920, height: 1080 });
        await page.goto(`${baseUrl}/?demo&riff=1&agent=demo-impl-1`, { waitUntil: "domcontentloaded" });
        await page.locator('[data-testid="boring-agent-header"][data-agent-id="demo-impl-1"]').waitFor();
        assert.equal(await page.locator(".chat-promise-status").count(), 0);
      } finally {
        await context.close();
      }
    }
  });
});
