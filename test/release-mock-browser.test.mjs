import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { resolveManagedScratchRoot } from "../server/scratch-paths.mjs";
import {
  compareVersionsDesc, displayVersion, findChannelAsk, formatReleaseEtTime, nextReleaseRecord, parsePublishedReleases, parseReleaseRecord,
  finishedSince, recordVersion, releaseCheckRows, releaseMeta, releaseRequestDraft, releasesOut, reportsSince,
} from "../src/stations/releaseLogic.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SHOTS = process.env.REL_SHOTS || path.join(process.env.HOME || "", ".cache/vs-test-tmp/hub-mock2-release/shots");
const REF_IMG = path.join(resolveManagedScratchRoot(), "VibeSquad", "ux-mock-final", "shots", "12-release.png");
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
              release: "0.5.0 beta 1",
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

const RECORDS = {
  "vibesquad-0.4.1-beta.1.md": `# Release record

| Field | Value |
| --- | --- |
| Channel | beta (prerelease) |
| Release URL | https://github.com/x/y/releases/tag/beta |

## Changes since v0.4.0
**Idle terminals (@bug)**
- Idle terminals stay open.

## Artifacts (SHA-256)
| VibeSquad-setup.exe | \`c6e5\` |

## Publish
- Published: 2026-12-22T21:10:00Z from a clean worktree.
`,
  "vibesquad-0.5.0-beta.1.md": `# VibeSquad 0.5.0-beta.1 release record

| Field | Value |
| --- | --- |
| Channel | _pending_ |
| Release URL | _pending_ |

## Changelog

### Your projects, in folders
Group projects in the left rail and put the **quiet** ones to sleep.

### Every tool in one strip
- The build page has a single row along the top.

## Audit
| Tests | _pending_ | |
`,
};

const CHANNEL_ASK = {
  id: "ny-channel-1", source: "log", squad: "vibesquad", squadName: "VibeSquad", lane: "release-desk",
  ask: "Which channel should release 0.5.0 go to?", decides: "who gets the next version", lean: "beta", alts: ["stable"],
  kind: "answer", structured: true, ts: DEMO_NOW - 600_000,
};
const OTHER_ASK = { ...CHANNEL_ASK, id: "ny-other-1", ask: "Keep the darker rail?", decides: "rail colour", lean: "yes", alts: ["no"], ts: DEMO_NOW - 60_000 };

const TOKEN_TEXT = "read-only: this loopback request has no VibeSquad local token. Open VibeSquad from its launcher, or send the x-vibesquad-token header from ~/.vibesquad/local-token.";
const refuse = (r) => r.fulfill({ status: 403, json: { error: TOKEN_TEXT, readOnly: true } });
/** Internal lines that mention a release or a version without one going out (shapes from the live log, 12-24). */
const NOISE = [
  "Pushed update 3 be7c08f01 to origin master; vs.verdictOverride used, release lane idle",
  "PASS 0/1/2 aeb2d44e reviewed release page fixes",
  "worktree-autosweep kept repo=VibeSquad unit=release/vibesquad-0.4.1-beta.1 merge=1ab098bd published",
  "@rel stable 0.4.1 adds gates: idea-2439 (5 RUSTSEC in shipped Rust deps) upgraded or proven N/A",
  "@rel 0.4.0 publish BLOCKED: gh token invalid. Nothing published. Asked Buddy",
  "PASS: V2 passed on Godot 4.7.2 and 4.8-dev7 against live server; release ok",
  "@rel drat 0.1.0 published",
].map((text, i) => ({ ts: `2026-12-23T00:0${i}:00Z`, agent: "desk", lane: "release-desk", type: "done", text }));

function makeFixture({ frozen = true, empty = false, records = empty ? {} : RECORDS, decisions = empty ? [] : [OTHER_ASK, CHANNEL_ASK], promises = [] } = {}) {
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
          createdAt: "2026-12-22T21:40:00Z",
          telemetry: { buildId: "0.4.1 beta 1" },
        },
        {
          id: "hit-3",
          teamId: "vibesquad",
          source: "owner-playtest",
          status: "accepted",
          intent: "apply",
          text: "by owner\nSlow start after update",
          createdAt: "2026-12-22T21:15:00Z",
          telemetry: { buildId: "0.4.1 beta 1" },
        },
        {
          id: "hit-old",
          teamId: "vibesquad",
          source: "owner-playtest",
          status: "accepted",
          intent: "apply",
          text: "by owner\nReported before this version went out",
          createdAt: "2026-12-20T19:05:00Z",
          telemetry: { buildId: "0.4.0" },
        },
      ];
  return { teams, agents, logEntries, inbox, records, decisions, promises };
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
    // The release branch's newest commit; "error" fails the read, "slow" never answers, a function is asked each time.
    tip = "error",
    summary = null,
    holdPut = null,
  } = opts;

  let teamsState = structuredClone(fixture.teams);
  const directionPuts = [];
  const mutatingRequests = [];
  const gitReads = [];

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce" },
      initScript: `
        localStorage.setItem("vs.vibePicked","1");
        localStorage.setItem("vs.shell","v2");
        localStorage.setItem("vs.firstRunDone","1");
        localStorage.setItem("vs.theme",${JSON.stringify(theme)});
        ${skin ? 'localStorage.setItem("vs.skin","final-mock");' : 'localStorage.setItem("vs.skin", "off");'}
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
        [/\/__vibesquad\/brainstorm-summary\?/, r => r.fulfill({ json: { cwd: summary ? summary(new URL(r.request().url()).searchParams) : "/workspace/project" } })],
        [/\/__vibesquad\/git\//, async r => {
          const url = new URL(r.request().url());
          const action = url.pathname.split("/").pop();
          gitReads.push(action);
          if (action !== "release-tip") return r.fulfill({ status: 500, json: { error: "down" } });
          const answer = typeof tip === "function" ? await tip(url.searchParams.get("cwd")) : tip;
          if (answer === "slow") return;
          if (answer === "error") return r.fulfill({ status: 500, json: { error: "down" } });
          return r.fulfill({ json: { baseRef: answer ? "origin/master" : null, commit: answer } }).catch(() => {});
        }],
        ["**/api/teams", r => r.fulfill({ json: { teams: teamsState, folders: [], revision: "rev-1" } })],
        [/\/__vibesquad\/teams\/[^/]+\/direction(?:\?|$)/, async r => {
          const method = r.request().method();
          const hdrs = r.request().headers();
          const bodyText = r.request().postData() || "{}";
          directionPuts.push({ method, ifMatch: hdrs["if-match"], body: JSON.parse(bodyText) });
          mutatingRequests.push({ method, url: r.request().url() });
          if (method === "PUT") {
            await holdPut?.();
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
        [/\/__vibesquad\/scheduler\/status(?:\?|$)/, r => localAccess === "read-only" ? refuse(r) : r.fulfill({ json: { ok: true, projects: { vibesquad: { waveNumber: 4 } }, work: [], laneNext: {}, promises: fixture.promises } })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: fixture.inbox } })],
        ["**/__vibesquad/decisions", r => fixture.decisions === "error"
          ? r.fulfill({ status: 500, json: { error: "down" } })
          : r.fulfill({ json: { items: fixture.decisions } })],
        [/\/__vibesquad\/files\?/, r => localAccess === "read-only" ? refuse(r) : r.fulfill({ json: { ok: true, cwd: "/workspace/project", files: [], truncated: false } })],
        [/\/__vibesquad\/fs\/list\?/, r => {
          if (fixture.records === "error") return r.fulfill({ status: 500, json: { ok: false, error: "disk" } });
          const names = Object.keys(fixture.records);
          return names.length
            ? r.fulfill({ json: { ok: true, entries: ["TEMPLATE.md", ...names].map((name) => ({ name, path: `docs/releases/${name}`, kind: "file" })) } })
            : r.fulfill({ status: 404, json: { ok: false, error: "not found" } });
        }],
        [/\/__vibesquad\/fs\/read\?/, r => {
          const name = path.basename(new URL(r.request().url()).searchParams.get("path") ?? "");
          return fixture.records[name] ? r.fulfill({ contentType: "text/markdown", body: fixture.records[name] }) : r.fulfill({ status: 404, json: { ok: false, error: "not found" } });
        }],
        [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, r => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Arelease",
    });

    await page.getByTestId("release-station").waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(600);
    await page.waitForFunction(() => !document.querySelector('[data-testid="release-station"]')?.textContent?.includes("Checking"));
    if (shot) {
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      await page.screenshot({ path: shot });
    }
    await body({ page, directionPuts, mutatingRequests, gitReads });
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
      ".sr-mock-notes-line",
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

test("releaseLogic: records decide what is out, what is next, and which question is about the channel", () => {
  assert.equal(displayVersion("v0.4.1-beta.1"), "0.4.1 beta 1");
  assert.deepEqual(["0.4.0", "0.4.1 beta 1", "0.4.1", "0.10.0", "0.4.1 beta 2"].sort(compareVersionsDesc), ["0.10.0", "0.4.1", "0.4.1 beta 2", "0.4.1 beta 1", "0.4.0"]);
  assert.equal(recordVersion("vibesquad-0.4.1-beta.1.md", ["vibesquad"]), "0.4.1 beta 1");
  for (const name of ["TEMPLATE.md", "vibesquad-0.2.8-prep.md", "drat-0.1.0.md", "vibesquad-0.4.1.json"]) assert.equal(recordVersion(name, ["vibesquad"]), null);

  const shipped = parseReleaseRecord("0.4.1 beta 1", "a.md", RECORDS["vibesquad-0.4.1-beta.1.md"]);
  const draft = parseReleaseRecord("0.5.0 beta 1", "b.md", RECORDS["vibesquad-0.5.0-beta.1.md"]);
  assert.equal(shipped.published, true);
  assert.equal(shipped.publishedAt, "2026-12-22T21:10:00Z");
  assert.deepEqual(shipped.notes, [{ title: "Idle terminals", lines: ["Idle terminals stay open."] }]);
  assert.equal(draft.published, false);
  assert.equal(draft.channel, null);
  assert.deepEqual(draft.notes[0], { title: "Your projects, in folders", lines: ["Group projects in the left rail and put the quiet ones to sleep."] });
  assert.deepEqual(parseReleaseRecord("1.0.0", "c.md", "").notes, []);

  const out = releasesOut([draft, shipped], [], "0.5.0-beta.1");
  assert.deepEqual(out.map((r) => [r.version, r.detail]), [["0.4.1 beta 1", "beta, Windows"]]);
  assert.equal(nextReleaseRecord([draft, shipped], out, "0.5.0 beta 1"), draft);
  assert.equal(nextReleaseRecord([draft, shipped], out, null), draft);
  assert.equal(nextReleaseRecord([shipped], out, null), null);
  // A next version whose page address was filled in early is still not out.
  assert.deepEqual(releasesOut([{ ...draft, published: true }], [], "0.5.0 beta 1"), []);
  // Talk about a future publish is not a publish.
  assert.deepEqual(parsePublishedReleases([{ ts: "t", text: "release 0.5.0 will be published after review" }, { ts: "t", text: "release 0.5.0 not published" }]), []);

  assert.deepEqual(parsePublishedReleases(NOISE, ["vibesquad"]), []);
  assert.deepEqual(parsePublishedReleases([
    "@rel 0.4.0 PUBLISHED from forge: tag v0.4.0=fa4fa8cf", "VibeSquad 0.4.0 stable published", "release complete: v0.4.0 published (fa4fa8cf)",
    "Published VibeSquad v0.4.0", "0.4.0 went out",
  ].map((text) => ({ ts: "t", text })), ["vibesquad"]).map((r) => r.version), Array(5).fill("0.4.0"));

  assert.equal(findChannelAsk([OTHER_ASK, CHANNEL_ASK], "VibeSquad").id, "ny-channel-1");
  assert.equal(findChannelAsk([OTHER_ASK], "vibesquad"), null);
  assert.equal(findChannelAsk([{ ...CHANNEL_ASK, squad: "drat" }], "vibesquad"), null);
  assert.equal(findChannelAsk([{ ...CHANNEL_ASK, ask: "Which Slack channel?", decides: "alerts" }], "vibesquad"), null);

  const hits = [{ createdAt: "2026-12-23T00:00:00Z" }, { createdAt: "2026-12-01T00:00:00Z" }];
  assert.equal(reportsSince(hits, "2026-12-22T21:10:00Z").length, 1);
  assert.equal(reportsSince(hits, "").length, 2);

  const channelRow = (ask) => releaseCheckRows(releaseMeta(null), ask).find((c) => c.id === "channel");
  assert.deepEqual([channelRow("open").state, channelRow("open").note], ["owner", "your call"]);
  assert.deepEqual([channelRow("none").state, channelRow("none").note], ["pending", "not asked yet"]);
  assert.equal(channelRow("unknown").note, "not known");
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
    assert.match(await page.getByTestId("release-next-frozen").innerText(), /Next: 0\.5\.0 beta 1/);
    assert.match(await page.getByTestId("release-notes").innerText(), /Your projects, in folders\s+Group projects in the left rail and put the quiet ones to sleep\./);
    assert.doesNotMatch(await page.getByTestId("release-station").innerText(), /Reported before this version went out/);
    const layout = await page.evaluate(() => {
      const box = (sel) => document.querySelector(sel).getBoundingClientRect();
      const heads = [...document.querySelectorAll(".sr-mock-h")].map((h) => ({ text: h.textContent, x: h.getBoundingClientRect().x, y: h.getBoundingClientRect().y }));
      return {
        version: getComputedStyle(document.querySelector(".sr-mock-version")).fontSize,
        item: getComputedStyle(document.querySelector(".sr-mock-item")).fontSize,
        icon: box(".sr-mock-report-icon").width,
        ratio: box(".sr-mock-col").width / box(".sr-mock-col:nth-child(2)").width,
        dith: getComputedStyle(document.querySelector(".sr-mock-hero")).backgroundImage,
        notesY: heads.find((h) => h.text === "What people will read").y,
        reportsY: heads.find((h) => h.text === "Reports since 0.4.1 beta 1").y,
      };
    });
    assert.equal(layout.version, "48px");
    assert.equal(layout.item, "15px");
    assert.equal(layout.icon, 48);
    assert.ok(Math.abs(layout.ratio - 1.5) < 0.02, `columns should be 3:2, got ${layout.ratio}`);
    assert.match(layout.dith, /dith-dark\.png/);
    assert.equal(layout.notesY, layout.reportsY);

    // Expand one report detail inline
    await page.locator(".sr-mock-out-btn").first().click();
    assert.equal(await page.locator(".sr-mock-out-expand").count(), 1);
    await page.locator(".sr-mock-out-btn").first().click();
    assert.equal(await page.locator(".sr-mock-out-expand").count(), 0);
    await page.getByRole("button", { name: "Last report", exact: true }).click();
    assert.match(await page.locator(".sr-mock-out-expand").innerText(), /Went out Dec 22, 4:10 PM ET\.[\s\S]*docs\/releases\/vibesquad-0\.4\.1-beta\.1\.md/);
  });
  if (fs.existsSync(REF_IMG)) {
    assert.ok(makeSideBySide(REF_IMG, darkShot, sbsShot), `failed to write side-by-side shot at ${sbsShot}`);
  }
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
    assert.match(text, /Nothing has gone out yet\./);
    assert.match(text, /No release notes drafted yet\./);
    assert.match(text, /No open preview reports recorded\./);
    assert.match(text, /No version on record/);
    assert.match(text, /Nothing about a release is waiting on you\./);
    assert.equal(await page.getByTestId("release-pick-channel").count(), 0);
  });
});

test("Release failed reads say so and claim nothing", { skip, timeout: 120_000 }, async (t) => {
  await openReleasePage(t, makeFixture({ records: "error", decisions: "error" }), { skin: true, theme: "dark" }, async ({ page }) => {
    const text = await page.getByTestId("release-station").innerText();
    assert.match(text, /Could not read the release notes:/);
    // Versions the log names stay, but the page says the list may have gaps.
    assert.match(text, /0\.4\.1 beta 1/);
    assert.match(text, /Some versions may be missing here\./);
    assert.match(text, /Couldn't check your open questions\./);
    assert.doesNotMatch(text, /waiting on you|No release notes drafted yet/);
    assert.equal(await page.getByTestId("release-pick-channel").count(), 0);
  });
});

test("Release: internal log lines are never shown as versions that went out", { skip, timeout: 120_000 }, async (t) => {
  await openReleasePage(t, { ...makeFixture({ empty: true }), logEntries: NOISE }, {}, async ({ page }) => {
    const text = await page.getByTestId("release-station").innerText();
    assert.doesNotMatch(text, /be7c08f01|verdictOverride|aeb2d44e|autosweep|RUSTSEC|BLOCKED|Godot|drat|0\.4\.|4\.7\.2/i);
    assert.match(text, /Nothing has gone out yet\./);
    assert.match(text, /No version on record/);
  });
  await openReleasePage(t, { ...makeFixture({ empty: true, records: "error" }), logEntries: NOISE }, {}, async ({ page }) => {
    const text = await page.getByTestId("release-station").innerText();
    assert.match(text, /Could not read which versions are out/);
    assert.doesNotMatch(text, /Nothing has gone out yet|No version on record|be7c08f01/);
  });
});

test("Release for a view-only visitor: owner-only parts say so, never token instructions", { skip, timeout: 120_000 }, async (t) => {
  await openReleasePage(t, { ...makeFixture({ empty: true }), logEntries: NOISE }, { localAccess: "read-only", shot: path.join(SHOTS, "release-view-only.png") }, async ({ page }) => {
    const text = await page.getByTestId("release-station").innerText();
    assert.equal(text.match(/Only the owner can see this\./g)?.length, 3, text); // finished work, already out, release notes
    assert.match(text, /Not shown/);
    assert.doesNotMatch(text, /token|loopback|403|Could not read|Nothing has gone out yet|No version on record|be7c08f01/i);
  });
});

// A 320px window shows the phone cockpit, which has no Release page, so the narrow case is a 320px wide station panel.
test("Release in a 320px wide panel stacks without sideways overflow", { skip, timeout: 120_000 }, async (t) => {
  await openReleasePage(t, makeFixture(), { skin: true, theme: "dark", }, async ({ page }) => {
    await page.getByTestId("release-station").evaluate((el) => { el.style.flex = "none"; el.style.width = "320px"; el.style.height = "900px"; });
    await page.getByTestId("release-station").screenshot({ path: path.join(SHOTS, "release-320.png") });
    const wide = await page.evaluate(() => {
      const root = document.querySelector('[data-testid="release-station"]');
      const body = root.querySelector(".sr-mock-body") ?? root;
      const heads = [...root.querySelectorAll(".sr-mock-h")].map((h) => h.getBoundingClientRect());
      return { width: root.clientWidth, over: body.scrollWidth - body.clientWidth, stacked: heads.every((h, i) => i === 0 || h.top > heads[i - 1].top) };
    });
    assert.deepEqual(wide, { width: 320, over: 0, stacked: true });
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

    // Now held -> Stop holding -> confirm -> PUT without releaseFreeze
    assert.match(await page.getByTestId("release-hold-btn").innerText(), /Stop holding/);
    await page.getByTestId("release-hold-btn").click();
    await page.getByTestId("release-unfreeze-confirm").click();
    await panel.waitFor({ state: "detached" });
    assert.equal(directionPuts.length, 2);
    assert.equal(directionPuts[1].body.releaseFreeze, undefined);

    // Pick the channel opens Decide only (no extra writes)
    const beforePuts = mutatingRequests.length;
    await page.getByTestId("release-pick-channel").click();
    const card = page.locator('[id$="ny-channel-1"]').first();
    await card.waitFor({ state: "visible", timeout: 10_000 });
    assert.match(await card.innerText(), /Which channel should release 0\.5\.0 go to\?/);
    assert.equal(mutatingRequests.length, beforePuts);
  });

  // The newest commit is filled in, with no commit field to type in.
  const sha = "a1b2c3d4".repeat(5);
  const tip = { sha, authorDate: "2026-12-24T15:30:00Z" };
  await openReleasePage(t, makeFixture({ frozen: false }), { tip }, async ({ page, directionPuts, gitReads }) => {
    await page.getByTestId("release-hold-btn").click();
    const panel = page.getByTestId("release-freeze-panel");
    await panel.getByText(/^Up to the newest saved work, .*Dec 24.*10:30.*AM ET$/).waitFor();
    assert.equal(await panel.locator('input[name="commit"]').count(), 0);
    await panel.screenshot({ path: path.join(SHOTS, "release-hold.png") });
    await page.getByTestId("release-freeze-submit").click();
    await panel.waitFor({ state: "detached" });
    assert.equal(directionPuts.length, 1);
    assert.equal(directionPuts[0].body.releaseFreeze.commit, sha);
    assert.deepEqual(gitReads, ["release-tip"], "one small read, not the folder's own history");
    assert.doesNotMatch(await page.getByTestId("release-station").innerText(), /a1b2c3d4/);
  });

  // A project whose release branch is unclear asks by hand too.
  await openReleasePage(t, makeFixture({ frozen: false }), { tip: null }, async ({ page }) => {
    await page.getByTestId("release-hold-btn").click();
    await page.locator('input[name="commit"]').waitFor();
  });

  // Read-only mode: Hold releases is disabled and cannot PUT
  await openReleasePage(t, makeFixture({ frozen: false }), { skin: true, theme: "dark", localAccess: "read-only" }, async ({ page, directionPuts }) => {
    assert.equal(await page.getByTestId("release-hold-btn").isDisabled(), true);
    assert.equal(directionPuts.length, 0);
  });

  // View-only: asking for a release is off too, and says why
  await openReleasePage(t, makeFixture({ frozen: false, decisions: [] }), { skin: true, theme: "dark", localAccess: "read-only" }, async ({ page, mutatingRequests }) => {
    const ask = page.getByTestId("release-request-btn");
    assert.equal(await ask.isDisabled(), true);
    assert.equal(await ask.getAttribute("title"), "Only the owner can ask for a release.");
    assert.equal(await page.getByTestId("release-request-panel").count(), 0);
    assert.deepEqual(mutatingRequests, []);
  });
});

test("release records: every VibeSquad version on the public page has a dated record", () => {
  const dir = new URL("../docs/releases/", import.meta.url);
  const out = releasesOut(fs.readdirSync(dir).flatMap((name) => {
    const version = recordVersion(name, ["vibesquad"]);
    return version ? [parseReleaseRecord(version, name, fs.readFileSync(new URL(name, dir), "utf8"))] : [];
  }), []);
  for (const v of ["0.1.0", "0.1.1", "0.2.0", "0.2.1", "0.2.2", "0.2.3", "0.2.4", "0.2.5", "0.2.6", "0.2.7", "0.2.8", "0.2.9", "0.3.0", "0.4.0", "0.4.1 beta 1"]) {
    const row = out.find((r) => r.version === v);
    assert.ok(row?.etLabel && row.pageUrl, `${v}: ${JSON.stringify(row?.ts)}`);
  }
});

test("releaseLogic: checks come from the record, finished work is dated, the request only drafts words", () => {
  const hash = "a".repeat(64);
  const md = `| Channel | beta |\n\n## Audit\n| Check | Result | Notes |\n| --- | --- | --- |\n| Tests | PASS 812/812 | |\n| Typecheck | _pending_ | |\n| Secrets scan | FAIL 2 | |\n\n## Artifacts (SHA-256)\n| App-setup.exe | ${hash} |\n\n## Signature verification\n`;
  const next = parseReleaseRecord("0.5.0", "n.md", md + "_pending_\n");
  assert.deepEqual(next.audit, [{ label: "Tests", result: "PASS 812/812" }, { label: "Typecheck", result: null }, { label: "Secrets scan", result: "FAIL 2" }]);
  assert.equal(next.signed, null);
  assert.equal(parseReleaseRecord("0.5.0", "n.md", "").signed, null);
  const rows = releaseCheckRows(releaseMeta({ commit: "abc" }), "none", next);
  assert.deepEqual(rows.map((r) => [r.label, r.state]), [["You pick a channel", "recorded"], ["Release scope frozen", "recorded"], ["Every change checked by a second model", "pending"], ["Tests", "recorded"], ["Typecheck", "pending"], ["Secrets scan", "pending"], ["Installer built and signed", "pending"]]);
  assert.equal(releaseCheckRows(releaseMeta(null), "open", next)[0].state, "owner");

  const items = [{ key: "a", name: "Old", landedAt: 10 }, { key: "b", name: "New", landedAt: 3000 }, { key: "c", name: "new", landedAt: 2000 }, { key: "d", name: "", landedAt: 4000 }];
  assert.deepEqual(finishedSince(items, new Date(1000).toISOString()).map((i) => i.key), ["b"]);
  assert.deepEqual(finishedSince(items, "").map((i) => i.key), ["b", "a"]);

  const draft = releaseRequestDraft("VibeSquad", "beta", releaseMeta(null), rows);
  assert.match(draft, /^Please hand this to the Release Desk: release VibeSquad on the beta channel\./);
  assert.match(draft, /not frozen yet/);
  assert.match(draft, /Still open: every change checked by a second model; typecheck; secrets scan; installer built and signed\./);
});

test("releaseLogic: the installer only counts as signed on a clear pass", () => {
  const artifacts = `## Artifacts (SHA-256)\n| App-setup.exe | ${"a".repeat(64)} |\n\n`;
  const record = (text, head = artifacts) => parseReleaseRecord("0.5.0", "n.md", `${head}## Signature verification${text}`);
  const row = (text, head) => { const { state, note } = releaseCheckRows(releaseMeta(null), "none", record(text, head)).find((r) => r.id === "signed"); return [state, note]; };
  for (const text of ["", "\n", "\n\n## Packaged review\nPASS\n", "\n_pending_\n", "\n{{signature}}\n"]) assert.deepEqual(row(text), ["pending", "Release Desk does this"], JSON.stringify(text));
  for (const text of ["FAILED: invalid signature", "Installer signature does not verify against the pubkey.", "minisign: `{\"ok\":false}`", "Signature not valid", "| setup.exe | FAIL |",
    "minisign: { ok: false, reason: \"malformed key or signature\" }", "minisign: { ok: false, reason: \"unparseable (bad base64)\" }", "Verified: false", "Signature valid: false", "minisign ok: false", "ERROR: verification aborted"]) assert.deepEqual(row(`\n${text}\n`), ["pending", "signature check failed"], text);
  for (const text of [
    "Signature file `App-setup.exe.sig` present and embedded in latest.json (not cryptographically re-verified by this script).\nWindows: updater-signed (minisign) only, no Authenticode (owner waiver)",
    "Signature could not be verified", "Signature to be verified", "minisign ok; second check FAILED", "APK signature verified", "Verified? ask the desk", "see audit",
    "minisign ok\nERROR: verification aborted", "minisign ok\nAPK signature FAILED", "minisign ok\nTimed out", "Verified: no", "minisign ok = 0", "- [ ] signature verified", "Signature verified against the wrong key",
    "signature valid after review", "minisign ok (stale)", "Check installer signature is valid", "<!-- minisign ok -->", "signature ok\nexit code 1", "PASS 1/3",
  ]) assert.deepEqual(row(`\n${text}\n`), ["pending", "not known"], text);
  for (const text of [
    "minisign ok", "PASS", "PASS: 0 failures", "Installer signature verified cryptographically against the updater pubkey (minisign Ed25519, `scripts/release-audit.mjs` B7). Not checked: Authenticode (not set up until D5).",
    "`App-setup.exe.sig` (base64 minisign)\nVerified cryptographically against the pubkey in `src-tauri/tauri.conf.json` (audit B7).",
    "minisign: { ok: true }", "minisign: `{\"ok\":true}`", "Signature valid: true", "| File | Result |\n| --- | --- |\n| VibeSquad_0.5.0_x64-setup.exe | PASS |", "minisign Ed25519 verified against pubkey: App-setup.exe",
    "PASS: latest.json signature(s) equal .sig; urls https on updater repo; minisign Ed25519 verified against pubkey: App-setup.exe", // the audit's own B7 words
    `App-setup.exe.sig (base64 minisign, Ed25519; equals the windows-x86_64 signature in latest.json):\n\`\`\`\n${"dW50cnVz".repeat(9)}==\n\`\`\`\nVerified cryptographically against the pubkey in src-tauri/tauri.conf.json (audit B7).`,
  ]) assert.deepEqual(row(`\n${text}\n`), ["recorded", "recorded"], text);
  assert.deepEqual(row("\nminisign ok\n", ""), ["pending", "not known"], "no installer checksum on record");
});

test("Release 1440x900 with nothing frozen: finished work, asking for a release only drafts in the chat, Escape closes panels", { skip, timeout: 120_000 }, async (t) => {
  const promises = Array.from({ length: 8 }, (_, i) => ({ project: "vibesquad", lane: "ui", proposalId: `p-${i}`, title: `Finished feature number ${i + 1}`, landing: "landed", landedAt: iso(DEMO_NOW - i * 60_000), state: "landed" }));
  promises.push({ ...promises[0], proposalId: "p-behind", title: "Verdict gate rung fix" });
  promises.push({ ...promises[0], proposalId: "p-old", title: "Shipped last time", landedAt: "2026-12-20T00:00:00Z" });
  const shot = path.join(SHOTS, "release-open-1440.png");
  await openReleasePage(t, makeFixture({ frozen: false, decisions: [], promises }), { width: 1440, height: 900, shot }, async ({ page, mutatingRequests }) => {
    const list = page.getByTestId("release-finished");
    await list.waitFor();
    assert.equal(await list.locator("li").count(), 6);
    await page.getByTestId("release-finished-toggle").click();
    assert.equal(await list.locator("li").count(), 8);
    assert.doesNotMatch(await page.getByTestId("release-station").innerText(), /Shipped last time|Verdict gate/);
    assert.equal(await page.getByTestId("release-finished-behind").innerText(), "Plus 1 behind-the-scenes change.");
    assert.match(await page.getByTestId("release-open-count").innerText(), /^5 still open$/);
    await checkContrast(page, "open 1440");

    // Escape closes the open panel first, never the page, and focus returns to its button.
    await page.getByTestId("release-hold-btn").click();
    await page.getByTestId("release-freeze-panel").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("release-freeze-panel").waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "release-hold-btn");

    let sent = 0;
    page.on("request", (r) => { if (r.method() !== "GET" && /prompt|send|log|release/.test(r.url())) sent++; });
    await page.getByTestId("release-request-btn").click();
    await page.getByLabel("Everyone (stable)").check();
    await page.screenshot({ path: path.join(SHOTS, "release-request-1440.png") });
    await page.getByTestId("release-request-draft").click();
    const box = page.locator("#shell-v2-overlord-chat .composer textarea");
    await page.waitForFunction(() => /Release Desk/.test(document.querySelector("#shell-v2-overlord-chat .composer textarea")?.value ?? ""));
    assert.match(await box.inputValue(), /release VibeSquad on the stable channel/);
    assert.equal(sent, 0, "asking for a release must never send by itself");
    assert.deepEqual(mutatingRequests, []);
    assert.equal(await page.getByTestId("release-request-panel").count(), 0);

    await page.locator(".sr-mock-out-btn").filter({ hasText: "Report" }).first().click();
    const report = page.locator(".sr-mock-out-expand");
    assert.match(await report.innerText(), /Idle terminals: 1 change/);
    assert.equal(await report.getByRole("link", { name: "Open the release page" }).getAttribute("href"), "https://github.com/x/y/releases/tag/beta");
  });
});

const tipOf = (c) => ({ sha: c.repeat(40), authorDate: "2026-12-24T15:30:00Z" });

test("Hold releases: reopening reads again and a stale answer can never be saved", { skip, timeout: 120_000 }, async (t) => {
  const waiting = [];
  const tip = () => new Promise((answer) => waiting.push(answer));
  const asked = async (n) => { for (let i = 0; waiting.length < n && i < 100; i++) await new Promise((r) => setTimeout(r, 50)); assert.equal(waiting.length, n); };
  await openReleasePage(t, makeFixture({ frozen: false }), { tip }, async ({ page, directionPuts }) => {
    const hold = page.getByTestId("release-hold-btn");
    const submit = page.getByTestId("release-freeze-submit");
    await hold.click();
    await asked(1);
    waiting[0](tipOf("a"));
    await page.getByText(/^Up to the newest saved work/).waitFor();
    await hold.click();
    // New work lands; in the very frame the box reopens it must already be reading again.
    const first = await page.evaluate(() => new Promise((done) => {
      const seen = new MutationObserver(() => {
        const button = document.querySelector('[data-testid="release-freeze-submit"]');
        if (button) { seen.disconnect(); done({ disabled: button.disabled, note: document.querySelector('[data-testid="release-newest-work"]').textContent }); }
      });
      seen.observe(document.body, { childList: true, subtree: true });
      document.querySelector('[data-testid="release-hold-btn"]').click();
    }));
    assert.deepEqual(first, { disabled: true, note: "Finding the newest saved work…" });
    await asked(2);
    // Close and open once more: the second opening's late answer is dropped.
    await hold.click();
    await hold.click();
    await asked(3);
    waiting[1](tipOf("b"));
    await page.waitForTimeout(200);
    assert.equal(await submit.isDisabled(), true);
    waiting[2](tipOf("c"));
    await page.getByText(/^Up to the newest saved work/).waitFor();
    await submit.click();
    await page.getByTestId("release-freeze-panel").waitFor({ state: "detached" });
    assert.deepEqual(directionPuts.map((p) => p.body.releaseFreeze.commit), ["c".repeat(40)]);
  });
});

test("Hold releases: a read that never answers turns into asking by hand after 10 seconds", { skip, timeout: 120_000 }, async (t) => {
  await openReleasePage(t, makeFixture({ frozen: false }), { tip: "slow" }, async ({ page, directionPuts }) => {
    const started = Date.now();
    await page.getByTestId("release-hold-btn").click();
    assert.equal(await page.getByTestId("release-freeze-submit").isDisabled(), true);
    await page.locator('input[name="commit"]').waitFor({ timeout: 15_000 });
    assert.ok(Date.now() - started >= 9_000);
    await page.getByTestId("release-freeze-submit").click();
    await page.waitForTimeout(200);
    assert.equal(directionPuts.length, 0, "an empty box saves nothing");
  });
});

test("Hold releases: a double submit saves once, and Escape does not close the box while it saves", { skip, timeout: 120_000 }, async (t) => {
  let release;
  const held = new Promise((r) => { release = r; });
  await openReleasePage(t, makeFixture({ frozen: false }), { tip: tipOf("a"), holdPut: () => held }, async ({ page, directionPuts }) => {
    await page.getByTestId("release-hold-btn").click();
    await page.getByText(/^Up to the newest saved work/).waitFor();
    const panel = page.getByTestId("release-freeze-panel");
    await panel.locator("form").evaluate((form) => {
      form.requestSubmit(); form.requestSubmit();
      form.querySelector("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await panel.getByRole("button", { name: "Saving…" }).waitFor();
    release();
    await panel.waitFor({ state: "detached" });
    assert.equal(directionPuts.length, 1);
  });
});

test("Hold releases: switching project closes the box, and the next project reads its own folder", { skip, timeout: 120_000 }, async (t) => {
  const fixture = makeFixture({ frozen: false });
  fixture.teams = [...fixture.teams, { id: "other", name: "Other", paths: ["other"], lanes: [] }];
  const folders = [];
  await openReleasePage(t, fixture, {
    summary: (q) => `/workspace/${q.get("teamId")}`,
    tip: (cwd) => { folders.push(cwd); return cwd.endsWith("/other") ? "slow" : tipOf("a"); },
  }, async ({ page, directionPuts }) => {
    const hold = page.getByTestId("release-hold-btn");
    await hold.click();
    await page.getByText(/^Up to the newest saved work/).waitFor();
    await page.locator('[data-rail-project]').filter({ hasText: /Other|^O/ }).first().click();
    await page.getByTestId("release-freeze-panel").waitFor({ state: "detached" });
    if (!(await hold.count())) await page.locator('[data-station="release"], [data-station-id="release"]').first().click();
    await hold.click();
    assert.equal(await page.getByTestId("release-newest-work").innerText(), "Finding the newest saved work…");
    assert.equal(await page.getByTestId("release-freeze-submit").isDisabled(), true);
    await page.waitForTimeout(200);
    assert.deepEqual(folders, ["/workspace/vibesquad", "/workspace/other"]);
    assert.equal(directionPuts.length, 0);
  });
});
