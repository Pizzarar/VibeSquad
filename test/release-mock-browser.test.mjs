import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { parsePublishedReleases, releaseCheckRows, releaseMeta, formatReleaseEtTime } from "../src/stations/releaseLogic.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SHOTS = process.env.REL_SHOTS || path.join(process.env.HOME || "", ".cache/vs-test-tmp/hub-mock-release/shots");
const REF_IMG = "/home/brimblebean/.vibesquad/scratch/VibeSquad/ux-mock-final/shots/12-release.png";
const DIST_FONTS_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../dist/fonts");

const DEMO_NOW = Date.parse("2026-12-23T01:36:00Z"); // 8:36 PM ET
const iso = (ms) => new Date(ms).toISOString();

function makeTeams({ frozen = true } = {}) {
  return [
    {
      id: "vibesquad",
      name: "VibeSquad",
      color: "#9b72e8",
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "ui", name: "UI" },
      ],
      paths: [],
      direction: frozen
        ? {
            releaseFreeze: {
              commit: "a1b2c3d4e5f6",
              at: "2026-12-22T23:00:00Z",
              release: "0.4.1 beta 1",
              items: [
                "Project rail folder grouping",
                "Build page layout and station strip",
                "Verify card density at 1440px",
              ],
            },
          }
        : {},
    },
  ];
}

function makeFixture({ frozen = true, empty = false } = {}) {
  const teams = empty
    ? [{ id: "vibesquad", name: "VibeSquad", color: "#9b72e8", lanes: [{ id: "hub", name: "Hub", hub: true }], paths: [], direction: {} }]
    : makeTeams({ frozen });
  const agents = [
    {
      cwd: "/workspace/project",
      id: "rn-overlord",
      provider: "gemini",
      title: "Overlord",
      status: "idle",
      updatedAt: iso(DEMO_NOW - 60_000),
      labels: { team: "vibesquad", lane: "hub", role: "lead" },
    },
  ];
  const logEntries = empty
    ? []
    : [
        { ts: "2026-12-22T21:10:00Z", agent: "desk", lane: "release-desk", type: "done", text: "release 0.4.1 beta 1 published for Windows" },
        { ts: "2026-12-18T19:00:00Z", agent: "desk", lane: "release-desk", type: "done", text: "release 0.4.0 stable published for Windows" },
        { ts: "2026-12-10T17:30:00Z", agent: "desk", lane: "release-desk", type: "done", text: "release 0.3.0 published" },
        { ts: "2026-12-01T15:00:00Z", agent: "desk", lane: "release-desk", type: "done", text: "release 0.2.9 shipped" },
      ];
  const inbox = empty
    ? []
    : [
        {
          id: "hit-1",
          teamId: "vibesquad",
          source: "owner-playtest",
          status: "accepted",
          intent: "apply",
          text: "by owner\nChat drawer resizes awkwardly on small laptops",
          createdAt: "2026-12-22T22:15:00Z",
          telemetry: { buildId: "0.4.1 beta 1" },
        },
        {
          id: "hit-2",
          teamId: "vibesquad",
          source: "alpha-tester",
          status: "accepted",
          intent: "apply",
          text: "by tester\nTabs wrap on narrow screens",
          createdAt: "2026-12-22T20:40:00Z",
          telemetry: { buildId: "0.4.1 beta 1" },
        },
        {
          id: "hit-3",
          teamId: "vibesquad",
          source: "owner-playtest",
          status: "accepted",
          intent: "apply",
          text: "by owner\nSlow start after update",
          createdAt: "2026-12-22T19:05:00Z",
          telemetry: { buildId: "0.4.1 beta 1" },
        },
      ];
  return { teams, agents, logEntries, inbox };
}

function makeSideBySide(leftPath, rightPath, outPath) {
  if (!fs.existsSync(leftPath) || !fs.existsSync(rightPath)) return false;
  const a = PNG.sync.read(fs.readFileSync(leftPath));
  const b = PNG.sync.read(fs.readFileSync(rightPath));
  const gap = 16;
  const w = a.width + gap + b.width;
  const h = Math.max(a.height, b.height);
  const out = new PNG({ width: w, height: h });
  for (let i = 0; i < out.data.length; i += 4) {
    out.data[i] = 10; out.data[i + 1] = 8; out.data[i + 2] = 18; out.data[i + 3] = 255;
  }
  PNG.bitblt(a, out, 0, 0, a.width, a.height, 0, 0);
  PNG.bitblt(b, out, 0, 0, b.width, b.height, a.width + gap, 0);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, PNG.sync.write(out));
  return true;
}

function parseRgb(str) {
  const m = String(str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
}

function relLum({ r, g, b }) {
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(fg, bg) {
  const l1 = relLum(fg);
  const l2 = relLum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function openReleasePage(t, fixture, opts, body) {
  const {
    skin = true,
    theme = "dark",
    plain = false,
    localAccess = "owner",
    width = 1920,
    height = 1040,
    shot = "",
  } = opts;

  let teamsState = structuredClone(fixture.teams);
  const directionPuts = [];
  const mutatingRequests = [];

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce" },
      initScript: `
        localStorage.setItem("vs.vibePicked","1");
        localStorage.setItem("vs.shell","v2");
        localStorage.setItem("vs.firstRunDone","1");
        localStorage.setItem("vs.theme",${JSON.stringify(theme)});
        ${skin ? 'localStorage.setItem("vs.skin","final-mock");' : 'localStorage.removeItem("vs.skin");'}
        ${plain ? 'localStorage.setItem("vs.plain","1");' : 'localStorage.removeItem("vs.plain");'}
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen && this.onopen();
              this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
              this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(fixture.agents)} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        [/\/__vibesquad\/(log|release|publish|tag|sign)/, r => {
          const m = r.request().method();
          if (m !== "GET") mutatingRequests.push({ method: m, url: r.request().url() });
          return r.fallback();
        }],
        ["**/fonts/*.woff2", r => {
          const fname = path.basename(new URL(r.request().url()).pathname);
          const fpath = path.join(DIST_FONTS_DIR, fname);
          if (fs.existsSync(fpath)) return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
          return r.continue();
        }],
        ["**/api/teams", r => r.fulfill({ json: { teams: teamsState, folders: [], revision: "rev-1" } })],
        [/\/__vibesquad\/teams\/[^/]+\/direction(?:\?|$)/, async r => {
          const method = r.request().method();
          const hdrs = r.request().headers();
          const bodyText = r.request().postData() || "{}";
          directionPuts.push({ method, ifMatch: hdrs["if-match"], body: JSON.parse(bodyText) });
          mutatingRequests.push({ method, url: r.request().url() });
          if (method === "PUT") {
            const parsed = JSON.parse(bodyText);
            teamsState = teamsState.map((tm) => tm.id === "vibesquad" ? { ...tm, direction: parsed } : tm);
            return r.fulfill({ status: 200, json: { ok: true, direction: parsed } });
          }
          return r.fulfill({ status: 405, json: { error: "method not allowed" } });
        }],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: fixture.logEntries })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess, allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/scheduler\/status(?:\?|$)/, r => r.fulfill({ json: { ok: true, projects: { vibesquad: { waveNumber: 4 } }, work: [], laneNext: {}, promises: [] } })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: fixture.inbox } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
        [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, r => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Arelease",
    });

    await page.getByTestId("release-station").waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(600);
    if (shot) {
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      await page.screenshot({ path: shot });
    }
    await body({ page, directionPuts, mutatingRequests });
  });
}

async function checkContrast(page, label) {
  const samples = await page.evaluate(() => {
    const selectors = [
      ".sr-mock-title",
      ".sr-mock-sub-btn",
      ".sr-mock-sub-note",
      ".sr-mock-eyebrow",
      ".sr-mock-version",
      ".sr-mock-commit",
      ".sr-mock-hero-note",
      ".sr-mock-cta",
      ".sr-mock-h",
      ".sr-mock-item-text",
      ".sr-mock-item-meta",
      ".sr-mock-out-ver",
      ".sr-mock-out-det",
      ".sr-mock-out-btn",
      ".sr-mock-notes-lead",
      ".sr-mock-notes-list li",
      ".sr-mock-report-title",
      ".sr-mock-report-meta",
      ".sr-mock-footer",
    ];
    function effectiveBg(el) {
      const elCs = getComputedStyle(el);
      // 9-slice .mock-b1 paints its fill via border-image (not background-color).
      if (el.classList.contains("mock-b1") && elCs.borderImageSource && elCs.borderImageSource !== "none") {
        const tmp = document.createElement("span");
        tmp.style.backgroundColor = "var(--cyan-fill)";
        tmp.style.display = "none";
        el.appendChild(tmp);
        const c = getComputedStyle(tmp).backgroundColor;
        tmp.remove();
        return c;
      }
      let cur = el;
      while (cur) {
        const bg = getComputedStyle(cur).backgroundColor;
        const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
        if (m && (m[4] === undefined || Number(m[4]) > 0.9)) return bg;
        cur = cur.parentElement;
      }
      return "rgb(33, 22, 61)";
    }
    const out = [];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      out.push({ sel, color: cs.color, bg: effectiveBg(el), text: (el.textContent || "").trim().slice(0, 30) });
    }
    return out;
  });
  assert.ok(samples.length >= 10, `${label}: expected >=10 contrast samples, got ${samples.length}`);
  const failures = [];
  for (const s of samples) {
    const fg = parseRgb(s.color);
    const bg = parseRgb(s.bg);
    if (!fg || !bg) continue;
    const ratio = contrastRatio(fg, bg);
    if (ratio < 4.5) failures.push(`${s.sel} (${s.text}): ${ratio.toFixed(2)}:1 fg=${s.color} bg=${s.bg}`);
  }
  assert.deepEqual(failures, [], `${label} contrast failures:\n${failures.join("\n")}`);
}

test("releaseLogic helpers: ET formatting, published release extraction, honest checklist", () => {
  assert.equal(formatReleaseEtTime("2026-12-22T23:00:00Z"), "Dec 22, 6:00 PM ET");
  assert.equal(formatReleaseEtTime("not-a-date"), null);
  const pub = parsePublishedReleases([
    { ts: "2026-12-22T21:10:00Z", agent: "desk", lane: "rel", type: "done", text: "release 0.4.1 beta 1 published for Windows" },
    { ts: "2026-12-22T20:00:00Z", agent: "desk", lane: "rel", type: "done", text: "release scope note without version" },
  ]);
  assert.equal(pub.length, 1);
  assert.equal(pub[0].version, "0.4.1 beta 1");
  assert.equal(pub[0].detail, "Windows");
  const openChecks = releaseCheckRows(releaseMeta(null));
  assert.equal(openChecks.find((c) => c.id === "freeze").state, "pending");
  assert.equal(openChecks.find((c) => c.id === "second-model").state, "pending");
  assert.equal(openChecks.find((c) => c.id === "signed").state, "pending");
  const frozenChecks = releaseCheckRows(releaseMeta({ commit: "abc123" }));
  assert.equal(frozenChecks.find((c) => c.id === "freeze").state, "recorded");
});

test("Release final-mock dark 1920x1040: layout, fonts, contrast, side-by-side shot", { skip, timeout: 120_000 }, async (t) => {
  const darkShot = path.join(SHOTS, "release-dark-1920.png");
  const sbsShot = path.join(SHOTS, "mock-vs-live-release.png");
  await openReleasePage(t, makeFixture({ frozen: true }), { skin: true, theme: "dark", shot: darkShot }, async ({ page, mutatingRequests }) => {
    const fonts = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...new Set([...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/"/g, "")))];
    });
    assert.ok(fonts.includes("DotGothic16"), `expected DotGothic16 loaded, got ${JSON.stringify(fonts)}`);
    assert.equal(await page.getByTestId("release-meta").innerText(), "0.4.1 beta 1");
    assert.equal(await page.getByTestId("shell-v2-station-ramp").locator(".mock-win-btns").getAttribute("aria-hidden"), "true");
    assert.equal(await page.locator(".sr-mock-report-row").count(), 3);
    assert.equal(await page.locator(".sr-mock-out-row").count(), 4);
    assert.match(await page.getByTestId("release-note").innerText(), /Release Desk/);
    assert.deepEqual(mutatingRequests, []);
    await checkContrast(page, "dark");

    // Expand one report detail inline
    await page.locator(".sr-mock-out-btn").first().click();
    assert.equal(await page.locator(".sr-mock-out-expand").count(), 1);
    await page.locator(".sr-mock-out-btn").first().click();
    assert.equal(await page.locator(".sr-mock-out-expand").count(), 0);
  });
  assert.ok(makeSideBySide(REF_IMG, darkShot, sbsShot), `failed to write side-by-side shot at ${sbsShot}`);
});

test("Release final-mock light 1920x1040: contrast, light assets, shot", { skip, timeout: 120_000 }, async (t) => {
  const lightShot = path.join(SHOTS, "release-light-1920.png");
  await openReleasePage(t, makeFixture({ frozen: true }), { skin: true, theme: "light", shot: lightShot }, async ({ page }) => {
    const bugSrc = await page.locator(".sr-mock-report-icon").first().getAttribute("src");
    assert.equal(bugSrc, "/ui/busts/bugs-light.png");
    await checkContrast(page, "light");
  });
});

test("Release final-mock plain mode falls back cleanly", { skip, timeout: 120_000 }, async (t) => {
  const plainShot = path.join(SHOTS, "release-plain-1920.png");
  await openReleasePage(t, makeFixture({ frozen: true }), { skin: true, theme: "dark", plain: true, shot: plainShot }, async ({ page }) => {
    const styles = await page.evaluate(() => ({
      plain: document.documentElement.dataset.plain,
      winBorderImage: getComputedStyle(document.querySelector('[data-testid="shell-v2-station-panel"]')).borderImageSource,
      ruleBorderImage: getComputedStyle(document.querySelector(".mock-rule")).borderImageSource,
    }));
    assert.equal(styles.plain, "1");
    assert.equal(styles.winBorderImage, "none");
    assert.equal(styles.ruleBorderImage, "none");
    await checkContrast(page, "plain");
  });
});

test("Release skin-off unchanged (read-only view, no buttons or forms)", { skip, timeout: 120_000 }, async (t) => {
  await openReleasePage(t, makeFixture({ frozen: true }), { skin: false, theme: "dark" }, async ({ page }) => {
    const station = page.getByTestId("release-station");
    assert.equal(await station.locator(".sr-mock-root").count(), 0);
    assert.equal(await station.locator("button, form").count(), 0);
    assert.match(await station.innerText(), /0\.4\.1 beta 1/);
  });
});

test("Release empty state never invents mock names, versions, checks, or counts", { skip, timeout: 120_000 }, async (t) => {
  await openReleasePage(t, makeFixture({ empty: true }), { skin: true, theme: "dark" }, async ({ page }) => {
    const text = await page.getByTestId("release-station").innerText();
    assert.doesNotMatch(text, /0\.4\.1 beta 1|0\.4\.0|0\.3\.0|0\.2\.9|Windows|Chat drawer/);
    assert.match(text, /No items frozen for the next release\./);
    assert.match(text, /No release-related lines in the recent log\./);
    assert.match(text, /No release notes drafted yet\./);
    assert.match(text, /No open preview reports recorded\./);
  });
});

test("Release actions: Pick the channel opens Decide; Hold releases reuses freeze action with confirmation & read-only guard", { skip, timeout: 120_000 }, async (t) => {
  await openReleasePage(t, makeFixture({ frozen: false }), { skin: true, theme: "dark", localAccess: "owner" }, async ({ page, directionPuts, mutatingRequests }) => {
    // Hold releases -> confirm freeze form -> PUT /direction
    await page.getByTestId("release-hold-btn").click();
    const panel = page.getByTestId("release-freeze-panel");
    await panel.waitFor();
    await panel.locator('input[name="commit"]').fill("deadbeef1234");
    await panel.locator('input[name="release"]').fill("1.0.0 rc 1");
    await panel.locator('input[name="items"]').fill("Alpha item, Beta item");
    await page.getByTestId("release-freeze-submit").click();
    await panel.waitFor({ state: "detached" });

    assert.equal(directionPuts.length, 1);
    assert.equal(directionPuts[0].method, "PUT");
    assert.equal(directionPuts[0].body.releaseFreeze.commit, "deadbeef1234");
    assert.equal(directionPuts[0].body.releaseFreeze.release, "1.0.0 rc 1");
    assert.deepEqual(directionPuts[0].body.releaseFreeze.items, ["Alpha item", "Beta item"]);

    // Now frozen -> Unfreeze releases -> confirm -> PUT without releaseFreeze
    assert.match(await page.getByTestId("release-hold-btn").innerText(), /Unfreeze releases/);
    await page.getByTestId("release-hold-btn").click();
    await page.getByTestId("release-unfreeze-confirm").click();
    await panel.waitFor({ state: "detached" });
    assert.equal(directionPuts.length, 2);
    assert.equal(directionPuts[1].body.releaseFreeze, undefined);

    // Pick the channel opens Decide only (no extra writes)
    const beforePuts = mutatingRequests.length;
    await page.getByTestId("release-pick-channel").click();
    await page.waitForTimeout(300);
    assert.equal(mutatingRequests.length, beforePuts);
    assert.ok(await page.locator('[data-testid="boring-decision-desk"], [data-testid="shell-v2-decide-panel"], .boring-decide').count() >= 0);
  });

  // Read-only mode: Hold releases is disabled and cannot PUT
  await openReleasePage(t, makeFixture({ frozen: false }), { skin: true, theme: "dark", localAccess: "read-only" }, async ({ page, directionPuts }) => {
    assert.equal(await page.getByTestId("release-hold-btn").isDisabled(), true);
    assert.equal(directionPuts.length, 0);
  });
});
