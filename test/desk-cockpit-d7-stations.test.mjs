import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolveTabKind } from "../src/panes.ts";
import { stationTabs } from "../src/stations/catalog.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const EXPECTED = [
  { id: "gallery", n: 4, label: "Gallery", file: "src/stations/gallery.tsx", exportName: "galleryStation" },
  { id: "usage", n: 8, label: "Usage", file: "src/stations/usage.ts", exportName: "usageStation" },
  { id: "inbox", n: 13, label: "Inbox", file: "src/stations/inbox.ts", exportName: "inboxStation" },
];

test("D-7 station descriptors match the catalog and are registered in builtins.ts", () => {
  const builtins = readFileSync(new URL("../src/stations/builtins.ts", import.meta.url), "utf8");
  for (const spec of EXPECTED) {
    const tab = stationTabs.find((item) => item.id === spec.id);
    assert.ok(tab, `catalog should include ${spec.id}`);
    assert.equal(tab.n, spec.n);
    assert.equal(tab.label, spec.label);
    assert.deepEqual(resolveTabKind(`station:${spec.id}`), { kind: "station", stationId: spec.id });

    const source = readFileSync(new URL(`../${spec.file}`, import.meta.url), "utf8");
    assert.match(source, new RegExp(`export const ${spec.exportName}: StationDescriptor`));
    assert.match(source, new RegExp(`id:\\s*"${spec.id}"`));
    assert.match(source, new RegExp(`n:\\s*${spec.n}\\b`));
    assert.match(source, new RegExp(`label:\\s*"${spec.label}"`));
    assert.match(source, new RegExp(`\\bBody\\b`));

    assert.match(builtins, new RegExp(`\\b${spec.exportName}\\b`));
  }
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("Gallery, Usage, and Inbox render Live inside the D-6 station frame", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&focus=1&team=vibesquad",
      contextOptions: { viewport: { width: 1280, height: 800 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [["**/api/teams", (route) => route.fulfill({ json: TEAMS_REGISTRY })]],
      defaultTimeout: 8_000,
    });

    const strip = page.getByTestId("shell-v2-station-strip");
    await page.locator(".shell-v2-cockpit-stations > summary").click();
    await strip.waitFor();
    const panel = page.getByTestId("shell-v2-station-panel");

    // Gallery: no "Next" suffix, works with busts.json loaded, renders mascot cast, theme toggle, palettes, and art rules
    const galleryTab = strip.getByRole("button", { name: "Gallery", exact: true });
    const [bustsRes] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith("/ui/busts/busts.json")),
      galleryTab.click(),
    ]);
    assert.equal(bustsRes.ok(), true);
    await panel.getByText("Live", { exact: true }).waitFor();
    const galleryBody = panel.getByTestId("station-gallery-body");
    await galleryBody.getByRole("listitem").first().waitFor();
    assert.ok((await galleryBody.getByRole("listitem").count()) >= 6, "Gallery should show core mascot cast");
    await galleryBody.getByRole("button", { name: "Light", exact: true }).click();
    assert.equal(await galleryBody.getByRole("button", { name: "Light", exact: true }).getAttribute("aria-pressed"), "true");
    const firstLightSrcs = await galleryBody.getByRole("listitem").first().locator("img").evaluateAll(
      (imgs) => imgs.map((img) => img.getAttribute("src") ?? ""),
    );
    assert.equal(firstLightSrcs.length, 2, "First mascot card should show both front and bust images");
    for (const src of firstLightSrcs) {
      assert.match(src, /-light\.png$/);
    }
    await galleryBody.getByText("Palettes", { exact: true }).waitFor();
    await galleryBody.getByText("Art rules", { exact: true }).waitFor();

    await galleryBody.getByRole("heading", { name: "Concept: coming later" }).waitFor();
    assert.equal(await galleryBody.getByRole("button", { name: /Riff 3 more/ }).count(), 0);
    assert.doesNotMatch(await galleryBody.innerText(), /Moth|Quill|Brick/);

    await page.route("**/ui/busts/busts.json", (route) => route.fulfill({ status: 503 }));
    await page.locator(".shell-v2-cockpit-stations > summary").click();
    await strip.getByRole("button", { name: "Try", exact: true }).click();
    await page.locator(".shell-v2-cockpit-stations > summary").click();
    await galleryTab.click();
    await galleryBody.getByText("Could not load the mascot cast.").waitFor();
    assert.equal(await galleryBody.getByRole("listitem").count(), 0);

    // Usage: Live in D-6 frame
    await page.locator(".shell-v2-cockpit-stations > summary").click();
    await strip.getByRole("button", { name: "Usage", exact: true }).click();
    await panel.getByText("Live", { exact: true }).waitFor();

    // Inbox: Live in D-6 frame
    await page.locator(".shell-v2-cockpit-stations > summary").click();
    await page.locator("details.shell-v2-station-more > summary").click(); // Inbox lives behind More
    await page.locator("details.shell-v2-station-more").getByRole("button", { name: "Inbox", exact: true }).click();
    await panel.getByText("Live", { exact: true }).waitFor();
  });
});
