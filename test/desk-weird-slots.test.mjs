// @desk weird slots: when a stamp may show, and where the @art K3 slots are mounted in Shell v2.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { STAMP_TEXT, STAMPS, stampFor } from "../src/shellV2Stamp.ts";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";

const review = (extra = {}) => ({ profile: "Review", outcome: "passed", family: "gpt", ...extra });
const reviewed = (attempts, writers = [{ family: "claude" }], extra = {}) =>
  ({ workId: "w1", state: "active", dispatch: { attempts }, writerProvenance: writers, ...extra });

test("stampFor: no fact means no stamp", () => {
  for (const item of [null, undefined, {}, { workId: "w1", state: "active" }, { workId: "w1", state: "blocked", dispatch: {} },
    { authorizationState: "stale" }, { workId: "w1", state: "active", dispatch: { attempts: "bad" }, writerProvenance: "bad" }])
    assert.equal(stampFor(item), null, JSON.stringify(item));
});

test("stampFor: HELD for held and parked, and it wins over the other two", () => {
  assert.equal(stampFor({ state: "held" }), "HELD");
  assert.equal(stampFor({ state: "parked" }), "HELD");
  assert.equal(stampFor(reviewed([review()], undefined, { state: "held" }), [{ workIds: ["w1"] }]), "HELD");
});

test("stampFor: CROSS-CHECKED needs a passed latest review from a family no writer used", () => {
  assert.equal(stampFor(reviewed([{ profile: "Implement", family: "claude" }, review()])), "CROSS-CHECKED");
  const no = {
    "same family": reviewed([review({ family: "Claude " })]),
    "one writer shares it": reviewed([review()], [{ family: "claude" }, { family: "gpt" }]),
    "writer unknown": reviewed([review()], [{ family: "claude" }, { family: null }]),
    "no writers": reviewed([review()], []),
    "reviewer unknown": reviewed([review({ family: null })]),
    "failed": reviewed([review({ outcome: "failed" })]),
    "work after the review": reviewed([review(), { profile: "Implement", family: "claude" }]),
  };
  for (const [name, item] of Object.entries(no)) assert.equal(stampFor(item), null, name);
});

test("stampFor: PROMISED only while the server ties the card to an authorized Promise", () => {
  assert.equal(stampFor({ workId: "promise:prop-1", state: "queued" }), "PROMISED");
  assert.equal(stampFor({ authorizationState: "authorized" }), "PROMISED");
  const started = { workId: "w1", state: "active", promiseRef: "proposal:prop-1", authRevision: 3 };
  assert.equal(stampFor(started, [{ proposalId: "prop-1", workIds: ["w1"] }]), "PROMISED");
  assert.equal(stampFor(started, []), null, "a revoked Promise leaves authRevision on the row, not a stamp");
  assert.equal(stampFor(started, [{ proposalId: "prop-1", workIds: ["w2"] }, { proposalId: "prop-2" }]), null);
  assert.equal(stampFor({}, [{ workIds: [""] }]), null);
});

test("parseSchedulerStatus keeps the fields stampFor reads", () => {
  const status = parseSchedulerStatus({ projects: {}, work: [{ project: "p", lane: "l", ...reviewed([review()]) }],
    promises: [{ project: "p", lane: "l", proposalId: "prop-1", workIds: ["w9"] }] });
  assert.equal(stampFor(status.work[0], status.promises), "CROSS-CHECKED");
  assert.equal(stampFor({ workId: "w9", state: "active" }, status.promises), "PROMISED");
});

test("every stamp has read-layer words", () => {
  for (const stamp of STAMPS) assert.ok(STAMP_TEXT[stamp].length > 3);
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
// Set VS_TEST_WEIRD_SLOTS_SCREENSHOTS to a folder to keep per-slot crops.
const shots = process.env.VS_TEST_WEIRD_SLOTS_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const scheduler = () => ({
  projects: { vibesquad: { project: "vibesquad", held: false } },
  work: [
    { workId: "w-promised", state: "active", nextAction: "Shell v2 frame", promiseRef: "proposal:prop-1", authRevision: 1 },
    { workId: "w-held", state: "held", nextAction: "Cast drawer" },
    { workId: "w-checked", state: "done", nextAction: "Station bar", dispatch: { attempts: [{ profile: "Implement", family: "claude" }, review()] }, writerProvenance: [{ family: "claude" }] },
    { workId: "w-plain", state: "queued", nextAction: "Phone tabs" },
  ].map(row => ({ project: "vibesquad", lane: "vibesquad", ...row })),
  promises: [{ project: "vibesquad", lane: "vibesquad", proposalId: "prop-1", workIds: ["w-promised"] }],
});

for (const theme of ["dark", "light"]) {
  test(`mounted slots show real state and their text is readable (${theme})`, { skip, timeout: 120_000 }, async t => {
    await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: `${baseUrl}/?demo=1&riff=1&team=vibesquad&focus=1`,
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.timeline.view.v2", "waves"); localStorage.setItem("vs.timeline.promiseView.v2", "waves"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
          ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, ...scheduler(), events: [], pending: {} } })],
          ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
          ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
        ],
        defaultTimeout: 10_000,
      });
      const slot = name => page.locator(`[data-weird-slot="${name}"]`);
      const crop = (locator, name) => shots && locator.screenshot({ path: join(shots, `${name}-1440-${theme}.png`), animations: "disabled" });
      const style = (locator, key) => locator.evaluate((node, k) => getComputedStyle(node)[k], key);
      const ratio = locator => locator.evaluate(node => {
        const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
        const over = color => { context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        const chain = []; for (let e = node; e; e = e.parentElement) chain.unshift(getComputedStyle(e).backgroundColor);
        context.fillStyle = "#fff"; context.fillRect(0, 0, 1, 1);
        let back; for (const color of chain) back = over(color);
        const lum = rgb => { const [r, g, b] = rgb.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
        const [hi, lo] = [lum(over(getComputedStyle(node).color)), lum(back)].sort((a, b) => b - a);
        return (hi + 0.05) / (lo + 0.05);
      });
      const readable = async (locator, what) => { const r = await ratio(locator); assert.ok(r >= 7, `${what}: ${r.toFixed(2)}:1`); };

      // Chrome: visible in Cockpit, and its flags follow the text signals next to it.
      await slot("chrome").waitFor();
      const header = page.getByTestId("shell-v2-frame");
      assert.notEqual(await style(slot("chrome"), "backgroundImage"), "none");
      assert.equal(await slot("chrome").getAttribute("data-active"), "true");
      const strip = await slot("chrome").boundingBox();
      for (const text of await header.locator("strong, button, summary").all()) {
        if (!await text.isVisible()) continue;
        assert.ok((await text.boundingBox()).y >= strip.y + strip.height, "no frame text or control sits on the chrome strip");
      }
      await crop(header, "chrome");
      if (shots) await page.screenshot({ path: join(shots, `shell-1440-${theme}.png`), animations: "disabled" });

      // Mascot: a lead station also counts the other live lanes.
      const stations = header.locator(".shell-v2-cockpit-stations > summary");
      if (await stations.isVisible()) await stations.click();
      await page.locator("#station-tab-storybook").click();
      const panel = page.getByTestId("shell-v2-station-panel");
      await panel.locator('[data-weird-slot="mascot"][data-role="art-spatial"]').waitFor();
      const more = page.getByTestId("shell-v2-mascot-more");
      assert.match(await more.innerText(), /^\+[1-9]\d*$/);
      assert.match(await more.getAttribute("aria-label"), /^\d+ more live lanes?$/);
      await readable(more, "+N");
      await crop(panel.locator(".shell-v2-station-header"), "mascot");

      // Stamps (idea-3140: the Promise track and its open card are gone): only in the Timeline inspector for the selected
      // card (Waves view), in flow, beside words that say the same thing.
      await page.locator("#station-tab-timeline").click();
      const inspector = page.getByRole("complementary", { name: "Timeline inspector" });
      await inspector.waitFor();
      const row = page.getByTestId("shell-v2-stamp-row");
      const pick = async (workId, title) => {
        await page.locator(`[data-timeline-card="work:${workId}"]`).first().click();
        await page.waitForFunction(t => document.querySelector('[aria-label="Timeline inspector"] .tl-inspector-head strong')?.textContent === t, title);
      };
      for (const [workId, title, stamp] of [["w-promised", "Shell v2 frame", "PROMISED"], ["w-held", "Cast drawer", "HELD"], ["w-checked", "Station bar", "CROSS-CHECKED"]]) {
        await pick(workId, title);
        const art = inspector.locator('[data-weird-slot="stamp"]');
        await art.waitFor();
        await page.waitForFunction(s => document.querySelector('[data-weird-slot="stamp"]')?.getAttribute("data-stamp") === s, stamp);
        assert.equal(await row.count(), 1, `${stamp}: one stamp row`);
        assert.equal(await art.getAttribute("data-stamp"), stamp);
        assert.match(await style(art, "backgroundImage"), new RegExp(`stamp-${stamp.toLowerCase()}-${theme}`));
        assert.equal(await style(art, "position"), "static");
        const said = row.locator(".shell-v2-stamp-text");
        assert.equal(await said.innerText(), STAMP_TEXT[stamp]);
        await readable(said, stamp);
        const [a, b, r] = [await art.boundingBox(), await said.boundingBox(), await inspector.boundingBox()];
        assert.deepEqual([a.width, a.height], [72, 20]);
        assert.ok(a.x >= b.x + b.width || a.y >= b.y + b.height, `${stamp} art never covers its words`);
        assert.ok(a.x >= r.x && a.y >= r.y && a.x + a.width <= r.x + r.width && a.y + a.height <= r.y + r.height, `${stamp} stays inside the inspector`);
        await crop(inspector, `stamp-${stamp.toLowerCase()}`);
      }
      await pick("w-plain", "Phone tabs");
      assert.equal(await slot("stamp").count(), 0, "a queued card with no Promise has no stamp");
      assert.equal(await row.count(), 0, "and no stamp row");
      for (const node of await page.locator("[data-weird-slot]").all()) {
        assert.equal(await node.getAttribute("aria-hidden"), "true");
        assert.equal(await style(node, "pointerEvents"), "none");
      }
    });
  });
}
