import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession, withStepTimeout } from "../scripts/ui-overlap/env.mjs";
import { resolveManagedScratchRoot } from "../server/scratch-paths.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SHOTS_DIR = process.env.DECIDE_SHOTS || path.join(process.env.HOME || "", ".cache/vs-test-tmp/hub-mock-decide/shots");
const MOCK_REF = path.join(resolveManagedScratchRoot(), "VibeSquad", "ux-mock-final", "shots", "01-decide.png");

// Real 16x10 PNG preview image generated purely for the mocked attachment fixture (test data only, never shipped in app).
function makePreviewDataUrl() {
  const png = new PNG({ width: 160, height: 96 });
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const idx = (png.width * y + x) << 2;
      const band = Math.floor((y / png.height) * 5);
      const colors = [
        [20, 12, 38],
        [51, 37, 92],
        [155, 114, 232],
        [255, 104, 168],
        [79, 214, 207],
      ];
      let [r, g, b] = colors[band];
      if (x > 26 && x < 74 && y > 30 && y < 78) {
        r = 247; g = 240; b = 255;
        if (x > 34 && x < 66 && y > 40 && y < 56) { r = 20; g = 12; b = 38; }
      }
      if (x > 96 && x < 134 && y > 34 && y < 76) {
        r = 121; g = 223; b = 168;
        if ((x + y) % 8 < 2) { r = 255; g = 196; b = 108; }
      }
      png.data[idx] = r;
      png.data[idx + 1] = g;
      png.data[idx + 2] = b;
      png.data[idx + 3] = 255;
    }
  }
  return `data:image/png;base64,${PNG.sync.write(png).toString("base64")}`;
}

function makeFixture(now) {
  const m = (min) => now - min * 60_000;
  const iso = (ms) => new Date(ms).toISOString();
  const previewUrl = makePreviewDataUrl();

  const teams = {
    folders: [],
    teams: [
      { id: "proj-a", name: "Alpha App", color: "#9b72e8", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "combat", name: "Combat" }, { id: "ui", name: "Interface" }, { id: "rel", name: "Release" }] },
      { id: "proj-b", name: "Beta Tools", color: "#4fd6cf", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "panel", name: "Panel" }] },
    ],
  };

  const decisions = [
    {
      id: "ny-att-1",
      squad: "proj-a",
      squadName: "Alpha App",
      lane: "combat",
      ask: "Enable the 120ms parry buffer in playtest builds?",
      decides: "Updates the combat build used for the next test session.",
      lean: "Enable 120ms buffer",
      alts: ["Enable 120ms buffer", "Keep 80ms strict window"],
      kind: "yesno",
      ts: m(45),
      payload: {
        workId: "w-combat-loop",
        rationale: "Next session tests the more forgiving timing.",
        ifWait: "Tests continue on the existing strict window.",
        attachment: { url: previewUrl, caption: "Captured build preview", label: "Open" },
      },
    },
    {
      id: "ny-plain-2",
      squad: "proj-a",
      squadName: "Alpha App",
      lane: "ui",
      ask: "Which border style should the toolbar use?",
      decides: "Sets the default toolbar chrome.",
      lean: "B",
      alts: ["A: Soft outline", "B: Crisp pixel bevel"],
      kind: "yesno",
      ts: m(28),
    },
    {
      id: "ny-bare-3",
      squad: "proj-b",
      squadName: "Beta Tools",
      lane: "panel",
      ask: "Unresolved bare-letter lean check?",
      decides: "Should be excluded from Go with all picks.",
      lean: "Z",
      alts: ["First option", "Second option"],
      kind: "yesno",
      ts: m(18),
    },
    {
      id: "ny-override-4",
      squad: "proj-a",
      squadName: "Alpha App",
      lane: "rel",
      ask: "Override review round cap for hotfix?",
      decides: "Needs explicit review override confirmation.",
      lean: "Approve override",
      alts: ["Approve override", "Wait for next round"],
      kind: "yesno",
      ts: m(12),
    },
    {
      id: "ny-action-5",
      squad: "proj-a",
      squadName: "Alpha App",
      lane: "ui",
      ask: "Sweep stale worktrees now?",
      decides: "Runs an owner action with preview confirmation.",
      kind: "action",
      action: { verb: "sweep-apply", args: { targets: [] } },
      ts: m(10),
    },
    {
      id: "ny-offscreen-6",
      squad: "proj-b",
      squadName: "Beta Tools",
      lane: "panel",
      ask: "Verify audio mix on headphones",
      decides: "Manual listening check before shipping.",
      kind: "offscreen",
      ts: m(6),
    },
  ];

  const agents = [
    {
      id: "ag-overlord",
      title: "Overlord",
      status: "idle",
      cwd: "/workspace/alpha",
      updatedAt: iso(m(1)),
      labels: { team: "proj-a", lane: "hub", role: "lead" },
    },
    {
      id: "ag-perm",
      title: "Audit: token scout",
      status: "running",
      cwd: "/workspace/alpha",
      updatedAt: iso(m(5)),
      pendingPermissions: [
        {
          id: "perm-1",
          name: "Bash",
          title: "Bash",
          input: { command: "rg --stats" },
          timestamp: iso(m(5)),
        },
      ],
      labels: { team: "proj-a", lane: "ui", role: "worker" },
    },
    {
      id: "ag-err",
      title: "Review: retry",
      status: "error",
      lastError: "error: EOF, Post cloudcode-pa.googleapis.com",
      attentionTimestamp: iso(m(2)),
      cwd: "/workspace/beta",
      updatedAt: iso(m(2)),
      labels: { team: "proj-b", lane: "panel", role: "worker" },
    },
  ];

  const schedulerStatus = {
    updatedAt: iso(now),
    projects: {
      "proj-a": { name: "Alpha App", wave: 3, state: "building" },
      "proj-b": { name: "Beta Tools", wave: 1, state: "idle" },
    },
    work: [
      {
        workId: "w-combat-loop",
        project: "proj-a",
        lane: "combat",
        state: "held",
        nextAction: "Combat Loop",
        createdAt: iso(m(120)),
        updatedAt: iso(m(10)),
        dispatch: { attempts: [{ ts: iso(m(90)) }] },
      },
    ],
    promises: [],
    retired: [],
  };

  const proposals = {
    ok: true,
    items: [
      {
        teamId: "proj-a",
        laneId: "ui",
        authorizationState: "none",
        proposal: {
          id: "prop-1",
          title: "Compact Timeline Cards",
          summary: "Smaller feature cards on Timeline.",
          status: "open",
          revision: 1,
          promise: {
            kind: "explore",
            curiosity: "Smaller feature cards on Timeline.",
            spendingLimit: { maxUsd: 4 },
          },
        },
      },
    ],
  };

  const logsProjA = [
    {
      ts: iso(m(5)),
      type: "done",
      agent: "desk",
      lane: "rel",
      text: "release 0.4.1 beta 1 published for Windows",
    },
    {
      ts: iso(m(8)),
      type: "done",
      agent: "desk",
      lane: "rel",
      text: "release 0.4.0 stable published for Windows",
    },
    {
      ts: iso(m(12)),
      type: "you",
      agent: "owner",
      lane: "ui",
      refs: ["decision:old-1"],
      text: 'Decision Desk: Leave it off re "Turn on automatic cleanup for stale worktrees and temporary scratch folders after every merged release cycle?"',
    },
    {
      ts: iso(m(34)),
      type: "you",
      agent: "owner",
      lane: "ui",
      refs: ["decision:old-2"],
      text: 'Decision Desk: Yes, show a count re "Remove the questions block above chat?"',
    },
  ];

  return { teams, decisions, agents, schedulerStatus, proposals, logsProjA };
}

function makeSideBySide(leftPath, rightPath, outPath) {
  const left = PNG.sync.read(fs.readFileSync(leftPath));
  const right = PNG.sync.read(fs.readFileSync(rightPath));
  const h = Math.max(left.height, right.height);
  const gap = 16;
  const out = new PNG({ width: left.width + gap + right.width, height: h });
  for (let i = 0; i < out.data.length; i += 4) {
    out.data[i] = 10; out.data[i + 1] = 6; out.data[i + 2] = 18; out.data[i + 3] = 255;
  }
  PNG.bitblt(left, out, 0, 0, left.width, left.height, 0, 0);
  PNG.bitblt(right, out, 0, 0, right.width, right.height, left.width + gap, 0);
  fs.writeFileSync(outPath, PNG.sync.write(out));
}

async function measureContrast(page, selectors) {
  return page.evaluate((sels) => {
    const parseColor = (str) => {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(str || "");
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const composite = (fg, bg) => {
      const a = fg.a;
      return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
    };
    const effectiveBg = (el) => {
      let cur = el;
      const layers = [];
      while (cur && cur.nodeType === 1) {
        const c = parseColor(getComputedStyle(cur).backgroundColor);
        if (c && c.a > 0) layers.push(c);
        if (c && c.a >= 0.999) break;
        cur = cur.parentElement;
      }
      let bg = { r: 20, g: 12, b: 38, a: 1 };
      for (let i = layers.length - 1; i >= 0; i--) bg = composite(layers[i], bg);
      return bg;
    };
    const lum = ({ r, g, b }) => {
      const ch = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
    };
    const ratio = (c1, c2) => {
      const l1 = lum(c1), l2 = lum(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    const results = [];
    for (const sel of sels) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const fg = parseColor(getComputedStyle(el).color);
      const bg = effectiveBg(el);
      if (!fg) continue;
      const realFg = fg.a < 1 ? composite(fg, bg) : fg;
      results.push({ sel, ratio: Number(ratio(realFg, bg).toFixed(2)), fg: getComputedStyle(el).color, bg: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})` });
    }
    return results;
  }, selectors);
}

/** Every visible piece of text under root with its real contrast, lowest first. */
async function textContrast(page, root) {
  return page.evaluate((rootSel) => {
    const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
    const rgba = (c) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
    const lum = (c) => c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const rows = [];
    for (const el of document.querySelector(rootSel).querySelectorAll("*")) {
      const typed = el.matches("input, textarea");
      const text = typed ? el.value || el.placeholder : [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join("").trim();
      if (!text || !el.checkVisibility() || el.getBoundingClientRect().width <= 1) continue;
      const chain = [];
      let dimmed = 1;
      let image = false;
      for (let up = el; up; up = up.parentElement) {
        const style = getComputedStyle(up);
        dimmed *= Number(style.opacity);
        const bg = rgba(style.backgroundColor);
        if (chain.at(-1)?.[3] !== 1) {
          image ||= style.backgroundImage !== "none";
          chain.push(bg);
        }
      }
      const bg = chain.reduceRight((under, layer) => over(layer, under), [255, 255, 255]);
      const fg = over(rgba(getComputedStyle(el, typed && !el.value ? "::placeholder" : null).color), bg);
      const [a, b] = [lum(fg), lum(bg)];
      rows.push({ what: `${el.tagName}.${el.className}: ${text.slice(0, 40)}`, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), dimmed, image, colours: `${fg.map(Math.round)} on ${bg.map(Math.round)}` });
    }
    return rows.sort((x, y) => x.ratio - y.ratio);
  }, root);
}

// Share one Chromium browser, dist check, static server, and browser slot across all tests in this file (idea-4688).
// Each openDecideSession call still creates and closes its own isolated BrowserContext (localStorage, routes, viewport, colorScheme).
let sharedSession = null;
let sharedSessionPromise = null;
let releaseSharedSession = null;
let sharedSessionDone = null;
let sharedSessionAbort = null;

async function closeSharedDecideSession() {
  const release = releaseSharedSession;
  const done = sharedSessionDone;
  sharedSession = null;
  sharedSessionPromise = null;
  releaseSharedSession = null;
  sharedSessionDone = null;
  sharedSessionAbort = null;
  release?.();
  await done?.catch(() => {});
}

async function getSharedDecideSession() {
  if (sharedSession && !sharedSession.browser?.isConnected?.()) {
    await closeSharedDecideSession();
  }
  if (!sharedSessionPromise) {
    sharedSessionAbort = new AbortController();
    sharedSessionPromise = new Promise((resolve, reject) => {
      let settled = false;
      const done = withBrowserSession(
        { signal: sharedSessionAbort.signal, workTimeoutMs: 0, chromium: pw.chromium, exe, serve: serveDist },
        async (session) => {
          sharedSession = session;
          settled = true;
          resolve(session);
          await new Promise((r) => { releaseSharedSession = r; });
        },
      );
      sharedSessionDone = done;
      done.catch((err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
  }
  return sharedSessionPromise;
}

test.after(closeSharedDecideSession);

async function openDecideSession(t, { theme = "dark", skin = true, plain = false, width = 1920, height = 1040, logsOverride = null, mutate = null, decisionsFail = false, phone = false }, body) {
  const now = Date.now();
  const fx = makeFixture(now);
  if (logsOverride) fx.logsProjA = logsOverride(now);
  mutate?.(fx, now);
  const postedAnswers = [];
  const postedPermissions = [];
  const ownerCalls = [];

  const runWith = async ({ openPage, baseUrl }) => {
    const { context, page } = await openPage({
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: fx.teams })],
        ["**/api/auth/status", (route) => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (route) => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/bugs/hits*", (route) => route.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        ["**/__vibesquad/owner-actions/**", (route) => {
          const req = route.request();
          const kind = /preview/.test(req.url()) ? "preview" : "run";
          ownerCalls.push({ kind, body: req.postDataJSON() });
          return route.fulfill(fx.ownerAction?.(kind) ?? { status: 500, json: { ok: false, error: "down" } });
        }],
        ["**/__vibesquad/runner/review-waiver", (route) => {
          const req = route.request();
          if (req.method() !== "GET") ownerCalls.push({ kind: req.method(), body: req.postDataJSON() });
          if (req.method() === "DELETE") {
            if (fx.takeBackFails) return route.fulfill({ status: 500, json: { ok: false } });
            fx.grants = fx.grants.filter((g) => g.id !== req.postDataJSON().id);
            return route.fulfill({ json: { ok: true } });
          }
          return fx.grantsFail ? route.fulfill({ status: 500, json: { ok: false } }) : route.fulfill({ json: { grants: fx.grants ?? [] } });
        }],
        ["**/__vibesquad/leave*", (route) => route.fulfill({ json: { projects: [{ id: "proj-a", keepBuilding: false }] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (route) => {
          const id = /\/agents\/([^/]+)\/timeline/.exec(route.request().url())?.[1] ?? "";
          return route.fulfill({ json: { entries: fx.timelines?.[id] ?? [], hasOlder: false } });
        }],
        ["**/__vibesquad/decisions", (route) => (decisionsFail
          ? route.fulfill({ status: 500, json: { ok: false, error: "down" } })
          : route.fulfill({ json: { items: fx.decisions } }))],
        ["**/__vibesquad/decisions/answer", async (route) => {
          const payload = route.request().postDataJSON();
          postedAnswers.push(payload);
          const results = fx.answerWith?.(payload?.answers ?? []) ?? (payload?.answers ?? []).map((a) => ({ id: a.id, choice: a.choice, status: a.choice === "dismiss" ? "dismissed" : "delivered", summary: a.choice, ...(a.choice === "dismiss" ? {} : { target: "ag-overlord", via: "asker" }) }));
          if (fx.closeAnswered) fx.decisions = fx.decisions.filter((d) => !results.some((x) => x.id === d.id && x.status !== "failed"));
          await route.fulfill({ json: { ok: true, results } });
        }],
        ["**/__vibesquad/proposals/find*", (route) => {
          const u = new URL(route.request().url());
          const tid = u.searchParams.get("teamId");
          const pid = u.searchParams.get("proposalId");
          if (pid) {
            const match = fx.proposals.items.find((it) => it.teamId === tid && it.proposal.id === pid);
            if (!match) return route.fulfill({ status: 404, json: { ok: false, error: "not found" } });
            return route.fulfill({ json: { ok: true, ...match } });
          }
          const items = tid === "proj-a" ? fx.proposals.items : [];
          return route.fulfill({ json: { ok: true, items } });
        }],
        ["**/__vibesquad/scheduler/status*", (route) => route.fulfill({ json: fx.schedulerStatus })],
        [/\/__vibesquad\/log(?:\?|$)/, (route) => {
          const u = new URL(route.request().url());
          const tid = u.searchParams.get("team") || u.searchParams.get("teamId");
          return route.fulfill({ json: tid === "proj-a" ? fx.logsProjA : [] });
        }],
        ["**/api/agents/*/permissions/*", async (route) => {
          postedPermissions.push({ url: route.request().url(), body: route.request().postDataJSON() });
          await route.fulfill({ json: { ok: true } });
        }],
      ],
      url: baseUrl + "/?riff=1&calm=1&team=proj-a",
      contextOptions: { viewport: { width, height }, colorScheme: theme },
      initScript: `
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
        localStorage.setItem("vs.prefs", JSON.stringify({ "app.theme": ${JSON.stringify(theme)} }));
        ${skin ? 'localStorage.setItem("vs.skin", "final-mock");' : 'localStorage.setItem("vs.skin", "off");'}
        ${plain ? 'localStorage.setItem("vs.plain", "1");' : 'localStorage.removeItem("vs.plain");'}
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen && this.onopen();
              this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
              this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(fx.agents)} }) });
            }, 0);
          }
          close() {}
        };
      `,
    });
    try {
      if (phone) {
        await page.locator("#shell-v2-phone-tab-needs").click();
      } else {
        await page.getByTestId("shell-v2-frame").waitFor();
        await page.getByTestId("shell-v2-decide-open").click();
      }
      await page.getByTestId("boring-decision-desk").waitFor();
      await body({ page, postedAnswers, postedPermissions, ownerCalls, fx });
    } finally {
      await context.close().catch(() => {});
    }
  };

  const session = await getSharedDecideSession();
  // Start per-test deadline only after the shared browser session and slot are ready (idea-4522 / idea-4688).
  await withStepTimeout(t.name, () => runWith(session), 120_000, { signal: t.signal });
}

test("Decide final-mock: layout, lean box, See it, The feature, Go with all N picks, contrast, and shots", { skip }, async (t) => {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });

  await openDecideSession(t, { theme: "dark", skin: true, width: 1920, height: 1040 }, async ({ page, postedAnswers, postedPermissions }) => {
    await page.getByTestId("decide-mock-win").waitFor();
    await page.getByTestId("decide-mock-see-it").waitFor();
    await page.getByTestId("decide-mock-feature").waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark", "dark theme must actually be active");

    // 1. Two-column mock layout: queue left, focus right
    const queueBox = await page.getByTestId("decide-mock-queue").boundingBox();
    const focusBox = await page.getByTestId("decide-mock-focus").boundingBox();
    assert.ok(queueBox && focusBox, "queue and focus panels must have layout boxes");
    assert.ok(queueBox.x + queueBox.width <= focusBox.x + 2, "queue sits left of focus card");

    // 2. Lean box shown with mascot and "Go with this"
    assert.equal(await page.getByTestId("decide-mock-lean-box-ny-att-1").count(), 1);
    assert.match(await page.getByTestId("decide-mock-lean-box-ny-att-1").innerText(), /I'd pick this/);
    assert.match(await page.getByTestId("decide-mock-lean-box-ny-att-1").innerText(), /Go with this/);

    // 3. See it shows ONLY for decision with real attachment
    assert.equal(await page.getByTestId("decide-mock-see-it").count(), 1, "See it visible for real attachment");
    await page.getByTestId("decide-mock-q-ny-plain-2").click();
    await page.waitForTimeout(100);
    assert.equal(await page.getByTestId("decide-mock-see-it").count(), 0, "See it hidden when no attachment");
    await page.getByTestId("decide-mock-q-ny-override-4").click();
    await page.waitForTimeout(100);
    assert.equal(await page.getByTestId("decide-mock-see-it").count(), 0, "See it hidden when no attachment");
    assert.equal(await page.getByTestId("decide-mock-feature").count(), 0, "The feature hidden when no scheduler match");

    // Back to primary attached card for screenshot
    await page.getByTestId("decide-mock-q-ny-att-1").click();
    await page.waitForTimeout(200);

    // 3b. All three sections populated from real shapes (Agents waiting, Proposals, Already answered)
    const agentsGroup = page.getByTestId("decide-mock-agents-waiting");
    await agentsGroup.waitFor();
    const agentsText = await agentsGroup.innerText();
    assert.match(agentsText, /Audit: token scout/);
    assert.match(agentsText, /Bash: rg --stats/);
    assert.match(agentsText, /1 agent stopped with an error/);
    assert.doesNotMatch(agentsText, /Review: retry/, "stopped agents start collapsed by default (idea-3716)");
    const stoppedFold = agentsGroup.getByTestId("decide-stopped-agents");
    const stoppedSummary = stoppedFold.locator(":scope > summary");
    assert.equal(await stoppedFold.getAttribute("open"), null, "stopped-agents fold starts collapsed");
    await stoppedSummary.click();
    await stoppedFold.getByText(/Review: retry/).waitFor({ state: "visible" });
    assert.match(await agentsGroup.innerText(), /Review: retry/);
    await stoppedSummary.click();
    assert.equal(await stoppedFold.getAttribute("open"), null, "stopped-agents fold collapses again");
    assert.equal(await page.getByTestId("decide-mock-allow-ag-perm").count(), 0, "no Allow outside demo mode: it could only fail");
    assert.equal(await page.getByTestId("decide-mock-deny-ag-perm").count(), 0, "no Deny outside demo mode");

    const proposalsGroup = page.getByTestId("decide-mock-proposals-group");
    await proposalsGroup.waitFor();
    assert.match(await proposalsGroup.innerText(), /Proposals\s*1/);

    const answeredSection = page.getByTestId("decide-mock-answered");
    await answeredSection.waitFor();
    await answeredSection.getByTestId("boring-recent-done-item").first().waitFor();
    const answeredText = await answeredSection.innerText();
    assert.match(answeredText, /Turn on automatic cleanup/);
    assert.match(answeredText, /Remove the questions block above chat\?/);
    assert.doesNotMatch(answeredText, /release 0\.4\.1 beta 1 published for Windows/, "finished release must not appear under Already answered");
    assert.doesNotMatch(answeredText, /release 0\.4\.0 stable published for Windows/, "finished release must not appear under Already answered");

    // Helper verifying single-line geometry for answered rows at wide viewports.
    const checkSingleLineRows = async (label) => {
      const info = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('[data-testid="decide-mock-answered"] [data-testid="boring-recent-done-item"]')];
        return rows.map((row) => {
          const q = row.querySelector(".bdd-mock-answered-q");
          const a = row.querySelector(".bdd-mock-answered-a");
          const t = row.querySelector(".bdd-mock-answered-t");
          const rq = q?.getBoundingClientRect();
          const ra = a?.getBoundingClientRect();
          const rt = t?.getBoundingClientRect();
          return {
            rowH: Math.round(row.getBoundingClientRect().height),
            qTitle: q?.getAttribute("title") || "",
            qOverflow: q ? getComputedStyle(q).textOverflow : "",
            qWhiteSpace: q ? getComputedStyle(q).whiteSpace : "",
            aTag: a?.tagName || "",
            aWeight: a ? Number(getComputedStyle(a).fontWeight) : 0,
            sameLineQA: rq && ra ? Math.abs((rq.top + rq.height / 2) - (ra.top + ra.height / 2)) <= 6 : false,
            sameLineAT: ra && rt ? Math.abs((ra.top + ra.height / 2) - (rt.top + rt.height / 2)) <= 6 : false,
            ordered: rq && ra && rt ? rq.right <= ra.left + 2 && ra.right <= rt.left + 2 : false,
            rowRight: row.getBoundingClientRect().right,
            tRight: rt?.right ?? 0,
          };
        });
      });
      assert.equal(info.length, 2, `${label}: expected 2 answered rows`);
      for (const r of info) {
        assert.ok(r.rowH <= 32, `${label}: row height ${r.rowH}px should stay single-line`);
        assert.equal(r.qOverflow, "ellipsis", `${label}: question uses ellipsis`);
        assert.equal(r.qWhiteSpace, "nowrap", `${label}: question stays nowrap`);
        assert.equal(r.aTag, "STRONG", `${label}: answer rendered bold`);
        assert.ok(r.aWeight >= 700, `${label}: answer font-weight ${r.aWeight} >= 700`);
        assert.ok(r.sameLineQA && r.sameLineAT, `${label}: q, a, t vertically aligned on one line`);
        assert.ok(r.ordered, `${label}: q left, a middle, t right`);
        assert.ok(r.tRight <= r.rowRight + 2, `${label}: time stays inside row`);
      }
      assert.equal(
        info[0].qTitle,
        "Turn on automatic cleanup for stale worktrees and temporary scratch folders after every merged release cycle?",
        `${label}: full question preserved in title`,
      );
    };

    // Single-line check at 1920x1040
    await checkSingleLineRows("1920x1040");

    // Finished work remains reachable inside More fold
    const moreFold = page.getByTestId("decide-more-fold");
    const moreSummary = moreFold.locator(":scope > summary");
    assert.match(await moreSummary.innerText(), /Finished work/);
    await moreSummary.click();
    const finishedSection = page.getByTestId("decide-mock-finished");
    await finishedSection.waitFor();
    const finishedText = await finishedSection.innerText();
    assert.match(finishedText, /Finished work/);
    assert.match(finishedText, /release 0\.4\.1 beta 1 published for Windows/);
    assert.match(finishedText, /release 0\.4\.0 stable published for Windows/);
    await moreSummary.click();

    // Already answered follows the question directly (no giant bottom-push gap)
    const cardBox = await page.getByTestId("boring-decision-card-ny-att-1").boundingBox();
    const answeredBox = await answeredSection.boundingBox();
    assert.ok(cardBox && answeredBox, "focus card and answered section must have layout boxes");
    const verticalGap = answeredBox.y - (cardBox.y + cardBox.height);
    assert.ok(verticalGap >= 0 && verticalGap < 64, `expected compact gap above Already answered, got ${verticalGap}px`);

    // 4. "Go with all N picks" covers ONLY eligible lean questions (ny-att-1, ny-plain-2, ny-override-4; NOT bare-letter ny-bare-3, NOT action ny-action-5, NOT offscreen ny-offscreen-6, NOT permissions)
    const goAllBtn = page.getByTestId("decide-mock-go-all-picks");
    assert.equal((await goAllBtn.innerText()).trim(), "Go with all 3 picks");

    // 5. Capture dark screenshot + side-by-side vs mock
    const darkShot = path.join(SHOTS_DIR, "decide-dark-1920x1040.png");
    await page.screenshot({ path: darkShot, fullPage: false });
    if (fs.existsSync(MOCK_REF)) {
      makeSideBySide(MOCK_REF, darkShot, path.join(SHOTS_DIR, "decide-side-by-side-dark.png"));
    }

    // 5b. Check single-line at 1280x800 and clean wrap at narrow/phone breakpoint (620x844, inside @media max-width: 640px; <=600px switches to PhoneCockpit)
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(150);
    await checkSingleLineRows("1280x800");
    await page.setViewportSize({ width: 620, height: 844 });
    await page.waitForTimeout(150);
    const phoneWrap = await page.evaluate(() => {
      const row = document.querySelector('[data-testid="decide-mock-answered"] [data-testid="boring-recent-done-item"]');
      if (!row) return null;
      const q = row.querySelector(".bdd-mock-answered-q");
      return {
        flexWrap: getComputedStyle(row).flexWrap,
        qWhiteSpace: q ? getComputedStyle(q).whiteSpace : "",
        overflows: row.scrollWidth > row.clientWidth + 2,
      };
    });
    assert.ok(phoneWrap, "narrow/phone answered row present");
    assert.equal(phoneWrap.flexWrap, "wrap", "narrow/phone width allows wrapping");
    assert.equal(phoneWrap.qWhiteSpace, "normal", "narrow/phone width wraps long question");
    assert.equal(phoneWrap.overflows, false, "narrow/phone row has no horizontal overflow");
    await page.setViewportSize({ width: 1920, height: 1040 });
    await page.waitForTimeout(150);

    // 6. Dark theme WCAG >= 4.5:1 contrast check
    const darkContrast = await measureContrast(page, [
      ".shell-v2-station-ramp-title",
      ".bdd-mock-toolbar-note",
      ".bdd-mock-q-title",
      ".bdd-mock-q-sub",
      ".bdd-mock-focus-title",
      ".bdd-mock-decides",
      ".bdd-mock-lean-kicker",
      ".bdd-mock-lean-title",
      ".bdd-mock-stage-label",
      ".bdd-mock-section-title",
    ]);
    for (const c of darkContrast) {
      assert.ok(c.ratio >= 4.5, `Dark contrast ${c.sel} = ${c.ratio}:1 (${c.fg} on ${c.bg})`);
    }

    // 7. Click "Go with all 3 picks" -> reuses batch Undo bar and dispatches ONLY ny-att-1, ny-override-4, and ny-plain-2
    await goAllBtn.click();
    await page.getByTestId("boring-decision-undo-btn").waitFor();
    await page.getByTestId("boring-decision-send-now-btn").click();
    await page.waitForTimeout(300);
    assert.equal(postedAnswers.length, 1, "one batch request dispatched");
    const sentIds = postedAnswers[0].answers.map((a) => a.id).sort();
    assert.deepEqual(sentIds, ["ny-att-1", "ny-override-4", "ny-plain-2"], "only eligible lean questions sent");

    // 8. Outside demo mode nothing can answer a permission prompt from here, so its card offers Open chat only.
    await page.getByTestId("decide-waiting-in-chat-ag-perm").locator(".bdd-mock-row-main").click();
    const permCard = page.getByTestId("decide-mock-agent-focus-ag-perm");
    await permCard.waitFor();
    assert.deepEqual((await permCard.getByRole("button").allInnerTexts()).map((x) => x.trim()), ["Open chat"]);

    // 9. Proposals row opens Proposals waiting card
    await page.getByTestId("decide-mock-proposals-btn").click();
    const propWaiting = page.getByTestId("boring-proposals-waiting");
    await propWaiting.waitFor();
    assert.match(await propWaiting.innerText(), /Compact Timeline Cards/);

    // 10. "The feature" link opens the Feature page via openAgent(featureTabId(key))
    await page.getByTestId("decide-mock-q-ny-att-1").click();
    await page.getByTestId("decide-mock-feature-link").click();
    const featureDetail = page.getByTestId("feature-detail");
    await featureDetail.waitFor({ timeout: 10_000 });
    assert.equal(await featureDetail.getAttribute("data-feature-key"), "work:w-combat-loop");
  });
});

// Per-test deadlines run inside openDecideSession after the shared browser session is ready (idea-4522 / idea-4688).
test("Decide final-mock: light theme contrast & screenshot, plain fallback, skin-off unchanged", { skip }, async (t) => {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });

  // Light theme
  await openDecideSession(t, { theme: "light", skin: true, width: 1920, height: 1040 }, async ({ page }) => {
    await page.getByTestId("decide-mock-win").waitFor();
    await page.getByTestId("decide-mock-lean-box-ny-att-1").waitFor();
    await page.getByTestId("decide-mock-feature").waitFor();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light", "light theme must actually be active");

    const lightShot = path.join(SHOTS_DIR, "decide-light-1920x1040.png");
    await page.screenshot({ path: lightShot, fullPage: false });

    const lightContrast = await measureContrast(page, [
      ".shell-v2-station-ramp-title",
      ".bdd-mock-toolbar-note",
      ".bdd-mock-q-title",
      ".bdd-mock-q-sub",
      ".bdd-mock-focus-title",
      ".bdd-mock-decides",
      ".bdd-mock-lean-kicker",
      ".bdd-mock-lean-title",
      ".bdd-mock-stage-label",
      ".bdd-mock-section-title",
    ]);
    for (const c of lightContrast) {
      assert.ok(c.ratio >= 4.5, `Light contrast ${c.sel} = ${c.ratio}:1 (${c.fg} on ${c.bg})`);
    }
  });

  // Plain fallback
  await openDecideSession(t, { theme: "dark", skin: true, plain: true, width: 1920, height: 1040 }, async ({ page }) => {
    await page.getByTestId("decide-mock-win").waitFor();
    await page.waitForFunction(() => (
      document.documentElement.dataset.plain === "1"
      && !!document.querySelector(".bdd-mock-frame")
      && !!document.querySelector(".mock-rule")
      && !!document.querySelector(".shell-v2-station-ramp-title")
    ));
    const plainCheck = await page.evaluate(() => {
      const win = document.querySelector(".bdd-mock-frame");
      const rule = document.querySelector(".mock-rule");
      const title = document.querySelector(".shell-v2-station-ramp-title");
      return {
        dataPlain: document.documentElement.dataset.plain,
        winBorderImage: win ? getComputedStyle(win).borderImageSource : "",
        ruleHeight: rule ? getComputedStyle(rule).height : "",
        titleShadow: title ? getComputedStyle(title).textShadow : "",
      };
    });
    assert.equal(plainCheck.dataPlain, "1");
    assert.equal(plainCheck.winBorderImage, "none");
    assert.equal(plainCheck.ruleHeight, "1px");
    assert.equal(plainCheck.titleShadow, "none");
    await page.screenshot({ path: path.join(SHOTS_DIR, "decide-plain-1920x1040.png"), fullPage: false });
  });

  // Skin OFF: classic Decide DOM unchanged
  await openDecideSession(t, { theme: "dark", skin: false, width: 1440, height: 900 }, async ({ page }) => {
    assert.equal(await page.getByTestId("decide-mock-win").count(), 0, "mock window absent when skin is off");
    assert.equal(await page.getByTestId("boring-decision-feed").count(), 1, "classic decision feed renders when skin is off");
  });
});

test("Decide final-mock: empty Already answered shows plain line while Finished work stays in More", { skip }, async (t) => {
  await openDecideSession(
    t,
    {
      theme: "dark",
      skin: true,
      width: 1920,
      height: 1040,
      logsOverride: (now) => [
        {
          ts: new Date(now - 5 * 60_000).toISOString(),
          type: "done",
          agent: "desk",
          lane: "rel",
          text: "release 0.4.1 beta 1 published for Windows",
        },
      ],
    },
    async ({ page }) => {
      await page.getByTestId("decide-mock-win").waitFor();
      const answeredSection = page.getByTestId("decide-mock-answered");
      await answeredSection.waitFor();
      const emptyLine = answeredSection.getByTestId("decide-mock-answered-empty");
      await emptyLine.waitFor();
      assert.equal((await emptyLine.innerText()).trim(), "No recent answers.");
      assert.equal(await answeredSection.getByTestId("boring-recent-done-item").count(), 0, "no empty list or release rows under Already answered");

      const moreFold = page.getByTestId("decide-more-fold");
      const moreSummary = moreFold.locator(":scope > summary");
      assert.match(await moreSummary.innerText(), /Finished work/);
      await moreSummary.click();
      const finishedSection = page.getByTestId("decide-mock-finished");
      await finishedSection.waitFor();
      assert.match(await finishedSection.innerText(), /release 0\.4\.1 beta 1 published for Windows/);
    },
  );
});

const plainAsk = (id, squad, lane, askText, ts, extra = {}) => ({
  id, squad, squadName: squad === "proj-b" ? "Beta Tools" : "Alpha App", lane, ask: askText, decides: `Decides ${id}.`,
  lean: "Yes", alts: ["Yes", "No"], kind: "yesno", ts, ...extra,
});

/** A long queue in every group, plus blocked work. */
function crowd(fx, now) {
  for (let i = 0; i < 14; i++) {
    fx.decisions.push(plainAsk(`ny-more-${i}`, i % 2 ? "proj-b" : "proj-a", i % 2 ? "panel" : "ui", `Crowded question number ${i}?`, now - (60 + i) * 60_000));
  }
  fx.schedulerStatus.work.push({
    workId: "w-stuck", project: "proj-b", lane: "panel", wave: 1, state: "blocked", nextAction: "Panel export", promiseRef: "proposal:p-stuck",
  });
}

const filterOptions = (page) => page.getByTestId("decide-mock-project-filter").locator("option").allInnerTexts();

test("Decide final-mock: filter counts match the title, name asleep projects, and say unknown when the list cannot load", { skip }, async (t) => {
  const withSleeper = (fx, now) => {
    fx.teams.folders = [{ name: "Sleep", asleep: true }];
    fx.teams.teams.push({ id: "proj-c", name: "Gamma Kit", color: "#556677", folder: "Sleep", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true }] });
    fx.decisions.push(
      { ...plainAsk("ny-sleep-1", "proj-c", "hub", "Sleeping question one?", now - 60_000), squadName: "Gamma Kit" },
      { ...plainAsk("ny-sleep-2", "proj-c", "hub", "Sleeping question two?", now - 120_000), squadName: "Gamma Kit" },
    );
  };
  await openDecideSession(t, { mutate: withSleeper }, async ({ page }) => {
    await page.getByTestId("decide-mock-q-ny-att-1").waitFor();
    await page.getByTestId("decide-mock-proposals-group").waitFor();
    // Alpha: 4 questions + 1 proposal. Beta: 2 questions. Gamma is asleep, so the title and All projects leave its 2 out.
    assert.deepEqual((await filterOptions(page)).map((o) => o.trim()), [
      "All projects (7)", "Alpha App (5)", "Beta Tools (2)", "Gamma Kit (2, asleep)",
    ]);
    assert.match(await page.locator(".shell-v2-station-ramp-title").first().innerText(), /Decide: 7 waiting/);
  });

  await openDecideSession(t, { mutate: withSleeper, decisionsFail: true }, async ({ page }) => {
    await page.getByTestId("decide-mock-project-filter").waitFor();
    await page.waitForFunction(() => {
      const opt = document.querySelector('[data-testid="decide-mock-project-filter"] option')?.textContent?.trim() ?? "";
      const title = document.querySelector(".shell-v2-station-ramp-title")?.textContent ?? "";
      return opt.includes("—") && /unknown/i.test(title);
    });
    const options = (await filterOptions(page)).map((o) => o.trim());
    assert.equal(options[0], "All projects (—)");
    for (const o of options) assert.match(o, /\(—(?:, asleep)?\)$/, `no number may be claimed while the list is unknown: ${o}`);
    assert.match(await page.locator(".shell-v2-station-ramp-title").first().innerText(), /unknown/);
  });
});

test("Decide final-mock: every group is reachable at 1920x1040 and no question is listed twice", { skip }, async (t) => {
  await openDecideSession(t, {
    mutate: (fx, now) => {
      crowd(fx, now);
      // Real projects never share a lane id; a shared one puts this lead's chat in both projects (teams.ts crossTeamInLane).
      fx.teams.teams[1].lanes[0].id = "hub-b";
      // The lead's chat repeats a question that is already logged, linked by the message it came from as the server does.
      const said = new Date(now - 30_000).toISOString();
      fx.decisions.push(plainAsk("ny-mirror", "proj-a", "hub", "Keep the mirrored question once?", now - 30_000, { askerId: "ag-overlord", sourceRef: `message:ag-overlord/${said}` }));
      fx.timelines = {
        "ag-overlord": [{
          timestamp: said, seqStart: 1,
          item: { type: "assistant_message", text: "Need a call.\n\n```vs:decision\nsummary: Keep the mirrored question once?\ndecides: Decides ny-mirror.\ndo: Yes\nalt: No\n```\n\n```vs:decision\nsummary: Only asked in chat?\ndecides: Chat only.\ndo: Yes\nalt: No\n```\n" },
        }],
      };
    },
  }, async ({ page, fx }) => {
    await page.getByTestId("decide-mock-q-ny-more-0").waitFor();
    await page.getByTestId("decide-blocked-work").waitFor();
    await page.getByTestId("decide-mock-queue").getByText("Only asked in chat?").waitFor();
    await page.waitForTimeout(300);

    const groups = ["decide-mock-questions", "decide-mock-agents-waiting", "decide-mock-proposals-group", "decide-held-work", "decide-blocked-work"];
    for (const id of [...groups].reverse().concat(groups)) {
      const jump = page.getByTestId(`${id}-jump`);
      await jump.click();
      const seen = await page.evaluate((testId) => {
        const queue = document.querySelector('[data-testid="decide-mock-queue"]').getBoundingClientRect();
        const jumps = document.querySelector('[data-testid="decide-mock-jumps"]').getBoundingClientRect();
        const heading = document.querySelector(`[data-testid="${testId}"] h2`);
        const h = heading.getBoundingClientRect();
        return { focused: document.activeElement === heading, below: h.top >= jumps.bottom - 1, inside: h.bottom <= queue.bottom + 1, pinned: jumps.top >= queue.top - 1 && jumps.bottom <= queue.bottom };
      }, id);
      assert.deepEqual(seen, { focused: true, below: true, inside: true, pinned: true }, `${id} must be in view after its jump`);
    }

    const checkOnce = async (label) => {
      const titles = await page.locator('[data-testid="decide-mock-queue"] .bdd-mock-q-title').allInnerTexts();
      const clean = titles.map((x) => x.replace(/^✓/, "").trim());
      for (const d of fx.decisions) assert.equal(clean.filter((x) => x === d.ask).length, 1, `${label}: "${d.ask}" must be listed exactly once`);
      // Proves the chat was read, so the mirrored question was merged rather than never loaded.
      assert.equal(clean.filter((x) => x === "Only asked in chat?").length, 1, `${label}: the chat-only question is listed once`);
      const ids = await page.locator('[data-testid="decide-mock-queue"] [data-testid^="decide-mock-q-"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
      assert.equal(new Set(ids).size, ids.length, `${label}: row ids must be unique`);
    };
    await checkOnce("oldest first");
    await page.getByTestId("decide-mock-sort").selectOption("newest");
    await checkOnce("newest first");
  });
});

test("Decide final-mock: blocked rows name the project once, in plain words, and none is dropped", { skip }, async (t) => {
  await openDecideSession(t, {
    mutate: (fx) => {
      fx.teams.teams[0].lanes.push({ id: "alpha-main", name: "Alpha App" });
      const stuck = (workId, lane, extra) => ({ workId, project: "proj-a", lane, state: "blocked", ...extra });
      fx.schedulerStatus.work.push(
        stuck("wrk_1", "alpha-main", { nextAction: "docs/PLAN_FEATURE_WAVES_1222.md" }),
        stuck("wrk_2", "ui", { nextAction: "Smaller cards: src/Cards.tsx, src/cards.css", blockReason: "DIRTY_CHECKOUT", promiseRef: "proposal:p-2" }),
        stuck("wrk_3", "ui", {}),
      );
    },
  }, async ({ page }) => {
    const section = page.getByTestId("decide-blocked-work");
    await section.waitFor();
    assert.equal(await section.locator('[data-row-type="blocked"]').count(), 3);
    const lines = async (id) => (await page.getByTestId(`decide-blocked-blocked:${id}`).innerText()).split("\n").map((x) => x.trim()).filter(Boolean);
    assert.deepEqual(await lines("wrk_1"), ["Alpha App", "Feature waves", "Stuck, and no reason was recorded. Open it to ask what it needs.", "Open"]);
    assert.deepEqual(await lines("wrk_2"), ["Alpha App, Interface", "Smaller cards", "Stuck: There are unsaved changes in its folder. Open it to ask what it needs.", "Open"]);
    assert.equal((await lines("wrk_3"))[1], "Work with no name");
    assert.doesNotMatch(await section.innerText(), /owner action|promise|\blane\b|\.tsx|\.md|proposal:/i);
  });
});

test("Decide final-mock: agent rows keep mark and name on one line; Resume confirmation fits", { skip }, async (t) => {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  await openDecideSession(t, {}, async ({ page }) => {
    const row = page.getByTestId("decide-waiting-in-chat-ag-perm");
    const geo = await row.evaluate((el) => {
      const box = (sel) => { const b = el.querySelector(sel).getBoundingClientRect(); return { left: b.left, right: b.right, mid: b.top + b.height / 2 }; };
      return { h: el.getBoundingClientRect().height, dot: box(".bdd-mock-dot"), body: box(".bdd-mock-q-body") };
    });
    assert.ok(geo.dot.right + 8 <= geo.body.left, `mark sits left of the name with a gap (${JSON.stringify(geo)})`);
    assert.ok(Math.abs(geo.dot.mid - geo.body.mid) < 6, `mark is level with the name (${JSON.stringify(geo)})`);
    assert.ok(geo.h <= 60, `two-line row, got ${geo.h}px`);

    const held = page.locator('[data-testid="decide-held-work"] [data-row-type="held"]').first();
    await held.getByTestId("shell-v2-hold-card").click();
    const confirm = held.getByTestId("shell-v2-lift-confirm");
    await confirm.waitFor();
    const fit = await confirm.evaluate((el) => {
      const q = document.querySelector('[data-testid="decide-mock-queue"]').getBoundingClientRect();
      const b = el.getBoundingClientRect();
      return { overflow: el.scrollWidth - el.clientWidth, left: b.left >= q.left, right: b.right <= q.right + 1 };
    });
    assert.ok(fit.overflow <= 1 && fit.left && fit.right, `confirmation stays inside the list (${JSON.stringify(fit)})`);
    assert.equal(await page.getByTestId("shell-v2-lift-no").evaluate((el) => {
      const b = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(b.left + b.width / 2, b.bottom - 2));
    }), true, "the whole Keep held button is on screen");
    await page.screenshot({ path: path.join(SHOTS_DIR, "decide-dark-resume-open.png") });
    await held.getByTestId("shell-v2-lift-no").click();
    assert.equal(await confirm.count(), 0, "Keep held closes the confirmation");
  });
});

test("Decide final-mock: a feature in the same lane is not linked without a recorded id", { skip }, async (t) => {
  await openDecideSession(t, {
    mutate: (fx, now) => fx.decisions.push(plainAsk("ny-lane-only", "proj-a", "combat", "Same lane, different feature?", now - 60_000)),
  }, async ({ page }) => {
    await page.getByTestId("decide-mock-feature").waitFor();
    await page.getByTestId("decide-mock-q-ny-lane-only").click();
    await page.getByTestId("boring-decision-card-ny-lane-only").waitFor();
    await page.waitForTimeout(200);
    assert.equal(await page.getByTestId("decide-mock-feature").count(), 0, "sharing a lane with Combat Loop is not a link");
  });
});

test("Decide final-mock: Go with all N sends exactly those N when N is more than 2", { skip }, async (t) => {
  await openDecideSession(t, {
    mutate: (fx, now) => {
      for (let i = 1; i <= 3; i++) fx.decisions.push(plainAsk(`ny-go-${i}`, i === 2 ? "proj-b" : "proj-a", i === 2 ? "panel" : "ui", `Extra pick ${i}?`, now - i * 60_000));
    },
  }, async ({ page, postedAnswers }) => {
    await page.getByTestId("decide-mock-q-ny-go-3").waitFor();
    const go = page.getByTestId("decide-mock-go-all-picks");
    assert.equal((await go.innerText()).trim(), "Go with all 6 picks");
    await go.click();
    await page.getByTestId("boring-decision-send-now-btn").click();
    await page.waitForTimeout(400);
    assert.equal(postedAnswers.length, 1, "one request");
    assert.deepEqual(postedAnswers[0].answers.map((a) => a.id).sort(), ["ny-att-1", "ny-go-1", "ny-go-2", "ny-go-3", "ny-override-4", "ny-plain-2"]);
  });
});

for (const theme of ["dark", "light"]) {
  test(`Decide final-mock: 320px fits and selected row, jump line and pick box stay readable (${theme})`, { skip }, async (t) => {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    const sels = [
      ".bdd-mock-q-row.is-selected .bdd-mock-q-title", ".bdd-mock-q-row.is-selected .bdd-mock-q-sub", ".bdd-mock-q-row.is-selected .bdd-mock-q-age",
      ".bdd-mock-jumps .mock-t", ".bdd-mock-jump-n", ".bdd-mock-lean-kicker", ".bdd-mock-lean-title",
    ];
    const contrast = async (page, label) => {
      const got = await measureContrast(page, sels);
      assert.deepEqual(got.map((c) => c.sel), sels, `${label}: every part must be on screen`);
      for (const c of got) assert.ok(c.ratio >= 4.5, `${label} ${c.sel} = ${c.ratio}:1 (${c.fg} on ${c.bg})`);
      // The pick button is a bitmap frame, so its fill comes from the pixels behind its text, not from CSS.
      const button = page.locator(".bdd-mock-lean-box button.mock-b1");
      const px = PNG.sync.read(await button.screenshot());
      const seen = new Map();
      for (let i = 0; i < px.data.length; i += 4) {
        const key = `rgb(${px.data[i]}, ${px.data[i + 1]}, ${px.data[i + 2]})`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
      const fill = [...seen].sort((a, b) => b[1] - a[1])[0][0];
      const ratio = await button.evaluate((el, bg) => {
        const lum = (c) => c.match(/\d+/g).slice(0, 3).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
        const [a, b] = [lum(getComputedStyle(el).color), lum(bg)];
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      }, fill);
      assert.ok(ratio >= 4.5, `${label} pick button = ${ratio.toFixed(2)}:1 on ${fill}`);
      const jump = page.locator(".bdd-mock-jumps .mock-t").nth(1);
      await jump.focus();
      await jump.hover();
      const [hover] = await measureContrast(page, [".bdd-mock-jumps .mock-t:hover"]);
      assert.ok(hover.ratio >= 4.5, `${label} jump hover = ${hover.ratio}:1 (${hover.fg} on ${hover.bg})`);
      await page.mouse.move(0, 0);
    };
    await openDecideSession(t, { theme }, async ({ page }) => {
      await page.getByTestId("decide-mock-lean-box-ny-att-1").waitFor();
      await contrast(page, `${theme} 1920`);
    });
    await openDecideSession(t, { theme, width: 320, height: 720, phone: true }, async ({ page }) => {
      await page.getByTestId("decide-mock-lean-box-ny-att-1").waitFor();
      await page.waitForTimeout(200);
      const spill = await page.evaluate(() => {
        const desk = document.querySelector('[data-testid="boring-decision-desk"]');
        return {
          page: document.documentElement.scrollWidth - window.innerWidth,
          out: [...desk.querySelectorAll("button, select, input, textarea, h1, h2, h3, p, img, .bdd-mock-q-title, .bdd-mock-q-sub")]
            .filter((el) => el.checkVisibility() && el.getBoundingClientRect().width > 1)
            .filter((el) => { const b = el.getBoundingClientRect(); return b.left < -1 || b.right > window.innerWidth + 1; })
            .map((el) => `${el.tagName}.${el.className}: ${(el.textContent || "").slice(0, 40)}`),
        };
      });
      await page.screenshot({ path: path.join(SHOTS_DIR, `decide-${theme}-320.png`) });
      assert.ok(spill.page <= 0, `no sideways scroll at 320px (${spill.page}px)`);
      assert.deepEqual(spill.out, [], "nothing runs off the 320px screen");
      await contrast(page, `${theme} 320`);
    });
  });
}

for (const theme of ["dark", "light"]) {
  test(`Decide final-mock: every piece of text on the Plain page reads at 4.5:1 or better (${theme})`, { skip }, async (t) => {
    await openDecideSession(t, { theme, plain: true }, async ({ page }) => {
      await page.getByTestId("decide-mock-lean-box-ny-att-1").waitFor();
      await page.getByTestId("decide-mock-feature").waitFor();
      await page.waitForTimeout(200);
      const got = await textContrast(page, ".bdd-mock-frame");
      t.diagnostic(`${got.length} texts, lowest ${got[0]?.ratio.toFixed(2)}:1 ${got[0]?.what}`);
      assert.ok(got.length > 30, `only ${got.length} texts measured`);
      assert.deepEqual(got.filter((r) => r.ratio < 4.5 || r.dimmed < 1 || r.image), [], "Plain text is solid colour on solid colour, 4.5:1 or better");
      await page.screenshot({ path: path.join(SHOTS_DIR, `decide-plain-${theme}-1920x1040.png`) });
    });
  });
}

const shotsDir = () => { fs.mkdirSync(SHOTS_DIR, { recursive: true }); return SHOTS_DIR; };

test("Decide final-mock: one tap answers, says who got it, and moves to the next question", { skip }, async (t) => {
  await openDecideSession(t, {
    width: 1440, height: 900,
    mutate: (fx, now) => {
      fx.closeAnswered = true;
      fx.decisions[0].alts = ["A: Enable 120ms buffer - tonight's session gets the more forgiving parry", "B: Keep 80ms strict window - the build stays as it is"];
      fx.decisions[0].lean = "A";
      fx.decisions[0].ts = now - 45 * 60_000;
    },
  }, async ({ page, postedAnswers }) => {
    const card = page.getByTestId("boring-decision-card-ny-att-1");
    await card.waitFor();
    assert.match(await card.innerText(), /Enable 120ms buffer\n+tonight's session gets the more forgiving parry/i);
    assert.match(await card.innerText(), /Keep 80ms strict window\n+the build stays as it is/i);
    await page.screenshot({ path: path.join(shotsDir(), "one-tap-1440x900.png") });
    await page.getByTestId("boring-decision-alt-ny-att-1-1").click();
    const going = page.getByTestId("decide-mock-going-ny-att-1");
    await going.waitFor();
    assert.match(await going.innerText(), /Your answer: Keep 80ms strict window/);
    assert.equal(postedAnswers.length, 0, "nothing goes out inside the undo window");
    await page.screenshot({ path: path.join(shotsDir(), "one-tap-undo-1440x900.png") });
    const receipt = page.getByTestId("decide-mock-receipt");
    await receipt.waitFor({ timeout: 9_000 });
    assert.deepEqual(postedAnswers, [{ answers: [{ id: "ny-att-1", choice: "alt:1" }] }]);
    assert.match(await receipt.innerText(), /Sent to Overlord: Keep 80ms strict window/);
    await page.getByTestId("boring-decision-card-ny-plain-2").waitFor();
    assert.equal(await page.getByTestId("decide-mock-q-ny-att-1").count(), 0);
    await page.screenshot({ path: path.join(shotsDir(), "one-tap-sent-1440x900.png") });
  });
});

test("Decide final-mock: Undo sends nothing; two quick answers go out once each and one can be taken back", { skip }, async (t) => {
  await openDecideSession(t, { mutate: (fx) => { fx.closeAnswered = true; } }, async ({ page, postedAnswers }) => {
    await page.getByTestId("boring-decision-alt-ny-att-1-1").dblclick({ delay: 5 }).catch(() => {});
    await page.getByTestId("decide-mock-undo-ny-att-1").click();
    assert.match(await page.getByTestId("decide-mock-receipt").innerText(), /Nothing was sent/);
    await page.waitForTimeout(5_500);
    assert.equal(postedAnswers.length, 0);
    assert.equal(await page.getByTestId("decide-mock-q-ny-att-1").locator(".bdd-mock-q-staged").count(), 0, "an undone pick is not left half chosen");

    await page.getByTestId("boring-decision-alt-ny-att-1-0").click();
    await page.getByTestId("decide-mock-q-ny-plain-2").click();
    await page.getByTestId("boring-decision-input-ny-plain-2").fill("Try both");
    await page.getByTestId("decide-mock-reply-send-ny-plain-2").click();
    await page.getByTestId("decide-mock-undo-ny-plain-2").click();
    assert.equal(await page.getByTestId("boring-decision-input-ny-plain-2").inputValue(), "Try both", "typed words survive Undo");
    await page.getByTestId("boring-decision-input-ny-plain-2").press("Enter");
    await page.getByTestId("decide-mock-undo-ny-plain-2").waitFor();
    await page.getByTestId("decide-mock-receipt").waitFor({ timeout: 9_000 });
    assert.deepEqual(postedAnswers, [{ answers: [{ id: "ny-att-1", choice: "alt:0" }, { id: "ny-plain-2", choice: "reply", text: "Try both" }] }]);
  });
});

test("Decide final-mock: an answer nobody could take stays open and says why", { skip }, async (t) => {
  await openDecideSession(t, {
    mutate: (fx) => { fx.answerWith = (answers) => answers.map((a) => ({ id: a.id, choice: a.choice, status: "failed", error: "no live asker, lead or Buddy in that lane" })); },
  }, async ({ page, postedAnswers }) => {
    await page.getByTestId("boring-decision-alt-ny-att-1-0").click();
    await page.getByTestId("boring-decision-send-now-btn").click();
    const err = page.getByTestId("boring-decision-card-ny-att-1").getByRole("alert");
    await err.waitFor();
    assert.match(await err.innerText(), /Not sent: the agent that asked has finished/);
    assert.equal(postedAnswers.length, 1);
    assert.equal((await page.getByTestId("boring-decision-alt-ny-att-1-0").innerText()).trim(), "Send again");
    assert.equal(await page.getByTestId("decide-mock-receipt").count(), 0, "no success message");
  });
});

test("Decide final-mock: questions that are probably settled are folded, uncounted and dismissed in one tap", { skip }, async (t) => {
  const HOUR = 3_600_000;
  await openDecideSession(t, {
    mutate: (fx, now) => {
      fx.closeAnswered = true;
      const old = (id, hours, live) => ({ ...plainAsk(id, "proj-a", "ui", `Old ask ${id}?`, now - hours * HOUR), ageMs: hours * HOUR, asker: { id: "ag-x", title: "Gone", live } });
      fx.decisions.push(old("ny-old-gone", 30, false), old("ny-old-live", 90, true), old("ny-new-live", 30, true));
    },
  }, async ({ page, postedAnswers }) => {
    const fold = page.getByTestId("decide-mock-older");
    await fold.waitFor();
    assert.match(await fold.locator("summary").innerText(), /probably settled 2/);
    assert.equal(await page.getByTestId("decide-mock-q-ny-old-gone").isVisible(), false);
    assert.equal(await page.getByTestId("decide-mock-q-ny-new-live").isVisible(), true);
    assert.match(await page.getByTestId("decide-mock-questions").locator("h2").innerText(), /Questions\s+7/);
    assert.equal((await page.getByTestId("decide-mock-go-all-picks").innerText()).trim(), "Go with all 4 picks", "old picks are never swept along");
    await fold.locator("summary").click();
    await page.getByTestId("decide-mock-dismiss-older").click();
    await page.getByTestId("boring-decision-send-now-btn").click();
    await page.getByTestId("decide-mock-receipt").waitFor();
    assert.deepEqual(postedAnswers[0].answers.map((a) => [a.id, a.choice]).sort(), [["ny-old-gone", "dismiss"], ["ny-old-live", "dismiss"]]);
    assert.equal(await fold.count(), 0);
  });
});

const DAY = 86_400_000;
const lowContrast = (rows) => rows.filter((r) => r.ratio < 4.5 || r.dimmed < 1);
/** Text wider or taller than its own box, or running past the page column. */
const cutOff = (page, root) => page.evaluate((sel) => {
  const box = document.querySelector(sel);
  const edge = box.getBoundingClientRect().right + 1;
  return [...box.querySelectorAll("*")].filter((el) => el.checkVisibility() && el.textContent.trim()
    && (el.getBoundingClientRect().right > edge || (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && getComputedStyle(el).overflowX !== "visible")
      || (el.scrollHeight > el.clientHeight + 2 && el.clientHeight > 0 && getComputedStyle(el).overflowY !== "visible")))
    .map((el) => `${el.className}: ${el.textContent.slice(0, 40)}`);
}, root);

const sweepPreview = (n, over = {}) => ({
  cardId: "ny-action-5", verb: "sweep-apply", project: "proj-a", previewHash: "hash-1",
  liveRoster: { status: "checked", excluded: 2 },
  targets: Array.from({ length: n }, (_, i) => ({
    path: `/home/me/.vibesquad/${i % 2 ? "scratch" : "worktrees"}/Alpha/old-unit-with-a-long-name-${i}`,
    kind: i % 2 ? "scratch" : "worktree", bytes: 3 * 1024 ** 2, capped: i === 0, owner: i === 1 ? "UID 1000" : "ag-old",
  })), ...over,
});

const grantsFixture = (now) => [
  { id: "g-branch", team: "proj-a", lane: "ui", scope: "branch", branch: "toolbar-bevel", reason: "Only one AI is up this week", expires: now + 2 * DAY, usesLeft: 1, maxUses: 1, status: "pending" },
  { id: "g-lane", team: "proj-b", lane: "panel", scope: "lane", reason: "Small text fixes", expires: now + 3 * DAY, usesLeft: 2, maxUses: 3, status: "reserved" },
];
const TECHNICAL = /waiver|\blane\b|tier a|cross-family|revoke|roster|scratch ·|worktree ·|uses left \/|director/i;

for (const theme of ["dark", "light"]) {
  test(`Decide final-mock: More reads in plain words, nothing is cut off, a skip can be taken back (${theme})`, { skip }, async (t) => {
    await openDecideSession(t, {
      theme,
      mutate: (fx, now) => {
        fx.grants = grantsFixture(now);
        fx.logsProjA.push({ ts: new Date(now - 60_000).toISOString(), type: "done", agent: "x", lane: "ui", text: "Finished a toolbar change with a long description that must wrap onto more lines and never be cut short, whatever the width of the column is" });
      },
    }, async ({ page, ownerCalls }) => {
      const more = page.getByTestId("decide-more-fold");
      await more.locator(":scope > summary").click();
      const strip = page.getByTestId("boring-decision-strip");
      await strip.waitFor();
      assert.match(await strip.innerText(), /Who is working now/i);
      const quiet = strip.getByRole("button", { name: /Show \d+ quiet/ });
      while (await quiet.count()) await quiet.first().click();
      assert.match(await strip.innerText(), /not working|working|nobody on it/);
      assert.doesNotMatch(await strip.innerText(), /Live Status|No recent done/i);

      const skips = page.locator(".boring-waiver-panel");
      if (!await skips.locator("details").evaluate((el) => el.open)) await skips.locator("summary").click();
      await skips.getByText("Why: Small text fixes").waitFor();
      const words = await skips.innerText();
      assert.match(words, /Review skips you allowed · 2 active/);
      assert.match(words, /One piece of work: toolbar-bevel/);
      assert.match(words, /Any work done entirely in this area/);
      assert.match(words, /Ends [A-Z][a-z]{2} \d+, \d+:\d\d [AP]M ET \(in \d days?\)/);
      assert.match(words, /Being used now · 2 of 3 uses left/);
      assert.doesNotMatch(words, TECHNICAL);
      assert.equal(await skips.getByRole("button", { name: /New/ }).count(), 0, "no form in the new look");
      assert.deepEqual(await cutOff(page, '[data-testid="decide-more-fold"]'), []);
      const rows = await textContrast(page, '[data-testid="decide-more-fold"]');
      t.diagnostic(`More: ${rows.length} texts, lowest ${rows[0].ratio.toFixed(2)}:1 ${rows[0].what}`);
      assert.deepEqual(lowContrast(rows), []);
      await more.scrollIntoViewIfNeeded();
      await strip.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(shotsDir(), `decide-more-${theme}.png`) });

      await page.setViewportSize({ width: 1024, height: 800 });
      await page.waitForTimeout(300);
      await strip.scrollIntoViewIfNeeded();
      assert.deepEqual(await cutOff(page, '[data-testid="decide-more-fold"]'), [], "1024px");
      assert.deepEqual(await strip.locator(".boring-decision-strip-squad-btn").evaluateAll((els) => els.map((el) => getComputedStyle(el).position)), ["static", "static"], "project names stay above their own rows");
      await page.screenshot({ path: path.join(shotsDir(), `decide-more-${theme}-1024.png`) });
      await page.setViewportSize({ width: 1920, height: 1040 });

      await skips.getByRole("button", { name: /Take back the skip for Alpha App/ }).click();
      assert.deepEqual(ownerCalls, [], "nothing is sent before the confirm");
      await skips.getByRole("button", { name: "Yes, take it back" }).click();
      await skips.getByText("Review skips you allowed · 1 active").waitFor();
      assert.deepEqual(ownerCalls, [{ kind: "DELETE", body: { id: "g-branch" } }]);
    });
  });

  test(`Decide final-mock: "Go with the 1 pick" fits and reads clearly (${theme})`, { skip }, async (t) => {
    await openDecideSession(t, { theme, mutate: (fx) => { fx.decisions = fx.decisions.filter((d) => d.id !== "ny-plain-2" && d.id !== "ny-override-4"); } }, async ({ page }) => {
      const go = page.getByTestId("decide-mock-go-all-picks");
      await go.waitFor();
      assert.equal((await go.innerText()).trim(), "Go with the 1 pick");
      assert.ok(await go.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), "label fits its button");
      const row = (await textContrast(page, ".bdd-mock-frame")).find((r) => r.what.endsWith("Go with the 1 pick"));
      t.diagnostic(`Go with the 1 pick ${row.ratio.toFixed(2)}:1 image=${row.image}`);
      assert.ok(row.ratio >= 4.5, row.colours);
      await go.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(shotsDir(), `decide-one-pick-${theme}.png`) });
    });
  });

  test(`Decide final-mock: the sweep shows every folder before anything is deleted (${theme})`, { skip }, async (t) => {
    await openDecideSession(t, { theme, mutate: (fx) => { fx.ownerAction = () => ({ json: { ok: true, preview: sweepPreview(9) } }); } }, async ({ page, ownerCalls }) => {
      await page.getByTestId("decide-mock-q-ny-action-5").click();
      const card = page.locator(".bdd-mock-focus .boring-owner-action").first();
      await card.getByRole("button", { name: "See what would be deleted" }).click();
      const list = card.getByRole("list", { name: "Folders to delete" });
      await list.waitFor();
      const paths = await list.locator("li > span").allInnerTexts();
      assert.deepEqual(paths, sweepPreview(9).targets.map((x) => x.path), "every path is on the page, none folded away");
      assert.equal(await list.isVisible(), true);
      const words = await card.innerText();
      assert.match(words, /9 folders to delete from Alpha App · at least 27 MB/);
      assert.match(words, /2 folders in use will be left alone/);
      assert.doesNotMatch(words, /UID/);
      assert.doesNotMatch(words, TECHNICAL);
      assert.deepEqual(lowContrast(await textContrast(page, ".bdd-mock-focus .boring-owner-action")), []);
      await card.getByRole("button", { name: "Delete 9 folders" }).click();
      await card.getByText("Delete these 9 folders for good?").waitFor();
      assert.deepEqual(lowContrast(await textContrast(page, ".bdd-mock-focus .boring-owner-action")), []);
      await page.screenshot({ path: path.join(shotsDir(), `decide-sweep-${theme}.png`) });
      await card.getByRole("button", { name: "Cancel" }).click();
      assert.deepEqual(ownerCalls.map((c) => c.kind), ["preview"], "looking and cancelling runs nothing");
    });
  });
}

test("Decide final-mock: a sweep preview that fails says so, and trying again works", { skip }, async (t) => {
  let answer;
  await openDecideSession(t, { mutate: (fx) => { fx.ownerAction = () => answer; } }, async ({ page }) => {
    await page.getByTestId("decide-mock-q-ny-action-5").click();
    const card = page.locator(".bdd-mock-focus .boring-owner-action").first();
    const see = card.getByRole("button", { name: "See what would be deleted" });
    const failed = card.getByRole("alert").filter({ hasText: "Could not load the sweep preview" });
    for (const [name, reply] of [
      ["server error", { status: 500, json: { ok: false, error: "down" } }],
      ["a page instead of data", { status: 200, contentType: "text/html", body: "<html></html>" }],
      ["an answer with no preview", { json: { ok: true } }],
      ["a refusal", { status: 400, json: { ok: false, code: "OWNER_ACTION_INVALID", error: "bad" } }],
    ]) {
      answer = reply;
      await see.click();
      await failed.waitFor({ timeout: 5_000 }).catch(() => assert.fail(`${name}: no message`));
      answer = { json: { ok: true, preview: sweepPreview(0, { liveRoster: { status: "unavailable", excluded: 0 } }) } };
      await see.click();
      await card.getByText("Could not check which folders are in use, so nothing can be deleted yet.").waitFor();
      assert.equal(await failed.count(), 0, "the message goes away");
      assert.equal(await card.getByRole("button", { name: /^Delete/ }).count(), 0);
      await page.getByTestId("decide-mock-q-ny-plain-2").click();
      await page.getByTestId("decide-mock-q-ny-action-5").click();
      await see.waitFor();
    }
    answer = { json: { ok: true, preview: sweepPreview(0) } };
    await see.click();
    await card.getByText("Nothing to delete right now.").waitFor();
  });
});

test("Decide final-mock: the sweep result says in plain words what was kept and why", { skip }, async (t) => {
  const preview = sweepPreview(3);
  await openDecideSession(t, {
    mutate: (fx) => {
      fx.ownerAction = (kind) => ({ json: kind === "preview" ? { ok: true, preview } : { ok: true, result: { outcomes: [
        { path: preview.targets[0].path, action: "removed", reason: null },
        { path: preview.targets[1].path, action: "kept", reason: "live-cwd" },
        { path: preview.targets[2].path, action: "failed", reason: "disk-error" },
      ] } } });
    },
  }, async ({ page, ownerCalls }) => {
    await page.getByTestId("decide-mock-q-ny-action-5").click();
    const card = page.locator(".bdd-mock-focus .boring-owner-action").first();
    await card.getByRole("button", { name: "See what would be deleted" }).click();
    await card.getByRole("button", { name: "Delete 3 folders" }).click();
    await card.getByRole("button", { name: "Yes, delete them" }).click();
    const done = page.getByTestId("sweep-result");
    await done.waitFor();
    const words = await done.innerText();
    assert.match(words, /1 deleted · 1 kept · 1 failed/);
    assert.match(words, /Kept: an agent is using it/);
    assert.match(words, /Could not delete it: disk error/);
    assert.deepEqual(ownerCalls.find((c) => c.kind === "run").body, { cardId: "ny-action-5", verb: "sweep-apply", previewHash: "hash-1" }, "the request is unchanged");
  });
});

test("Decide final-mock: review skips say when they are empty, cannot load, or cannot be taken back", { skip }, async (t) => {
  await openDecideSession(t, { mutate: (fx) => { fx.grantsFail = true; fx.takeBackFails = true; } }, async ({ page, fx }) => {
    await page.getByTestId("decide-more-fold").locator(":scope > summary").click();
    const skips = page.locator(".boring-waiver-panel");
    await skips.getByRole("alert").filter({ hasText: "Could not load your review skips. Try Refresh." }).waitFor();
    fx.grantsFail = false;
    await skips.getByRole("button", { name: "Refresh" }).click();
    await skips.getByText("Review skips you allowed · None").waitFor();
    if (!await skips.locator("details").evaluate((el) => el.open)) await skips.locator("summary").click();
    await skips.getByText("You have not allowed any skips.").waitFor();
    fx.grants = grantsFixture(Date.now());
    await skips.getByRole("button", { name: "Refresh" }).click();
    await skips.getByRole("button", { name: /Take back the skip for Alpha App/ }).click();
    await skips.getByRole("button", { name: "Yes, take it back" }).click();
    await skips.getByText("Could not tell if it was taken back. Press Refresh to check.").waitFor();
    assert.match(await skips.innerText(), /2 active/, "a failed take-back leaves the skip listed");
  });
});

test("Decide final-mock: a question that asks for a review skip reads in plain words", { skip }, async (t) => {
  const target = { team: "proj-a", lane: "ui", reason: "Only one AI is up", branch: "toolbar-bevel" };
  const reply = (existingGrants) => ({ json: { ok: true, preview: { cardId: "ny-action-5", verb: "review-waiver", previewHash: "w1", targets: [target], reviewerGate: "Tier A reviewer independence", expiresAfterMs: DAY, maxUses: 1, existingGrants } } });
  await openDecideSession(t, {
    mutate: (fx) => {
      Object.assign(fx.decisions.find((d) => d.id === "ny-action-5"), { ask: "Skip the second check?", decides: "", action: { verb: "review-waiver", args: {} } });
      fx.ownerAction = () => reply([]);
    },
  }, async ({ page, ownerCalls }) => {
    await page.getByTestId("decide-mock-q-ny-action-5").click();
    const card = page.locator(".bdd-mock-focus .boring-owner-action").first();
    await card.getByRole("button", { name: "See the details" }).click();
    await card.getByText("Works once, and ends 24 hours after you allow it").waitFor();
    assert.match(await card.innerText(), /The check by a different AI/);
    await card.getByRole("button", { name: "Allow this skip" }).click();
    await card.getByText("Let this work go in without a check by a different AI?").waitFor();
    assert.doesNotMatch(await card.innerText(), TECHNICAL);
    await card.getByRole("button", { name: "Cancel" }).click();
    assert.deepEqual(ownerCalls.map((c) => c.kind), ["preview"]);
  });
});

test("Decide final-mock: See it > Open opens a real web picture in a new tab", { skip }, async (t) => {
  const url = "http://pictures.test/shot.png";
  await openDecideSession(t, {
    mutate: (fx) => {
      const { attachment } = fx.decisions.find((d) => d.id === "ny-att-1").payload;
      fx.picture = Buffer.from(attachment.url.split(",")[1], "base64");
      attachment.url = url;
    },
  }, async ({ page, fx }) => {
    await page.context().route(url, (route) => route.fulfill({ contentType: "image/png", body: fx.picture }));
    const open = page.getByTestId("decide-mock-see-it-open");
    await open.waitFor();
    const [tab] = await Promise.all([page.context().waitForEvent("page", { timeout: 10_000 }), open.click()]);
    await tab.waitForLoadState();
    assert.equal(tab.url(), url);
    assert.equal(await tab.locator("img").evaluate((img) => img.naturalWidth), 160, "the picture itself is showing");
  });
});

for (const phone of [false, true]) {
  test(`Decide final-mock: proposal rows give their limits in ${phone ? "the phone's own" : "plain"} words`, { skip }, async (t) => {
    const mutate = (fx) => { fx.proposals.items[0].proposal.promise.spendingLimit = { maxUnits: 11, maxTokens: 2e6, maxMinutes: 30 }; };
    await openDecideSession(t, { mutate, ...(phone ? { width: 390, height: 800, phone } : {}) }, async ({ page }) => {
      const row = page.getByTestId("decide-mock-proposals-group").getByTestId("decide-mock-proposals-btn");
      await row.getByText(/Smaller feature cards/).waitFor();
      const words = await row.innerText();
      assert.match(words, phone ? /11 units, 2M tok, 30 min\b/ : /11 pieces of work, 2M tokens, 30 minutes/);
      if (!phone) assert.doesNotMatch(words, /\bunits\b|\btok\b/);
    });
  });
}

test("Decide final-mock: a phone with the new look on keeps its own words and the skip form", { skip }, async (t) => {
  await openDecideSession(t, { width: 390, height: 800, phone: true, mutate: (fx, now) => { fx.grants = grantsFixture(now); } }, async ({ page }) => {
    await page.getByTestId("decide-more-fold").locator(":scope > summary").click();
    const skips = page.locator(".boring-waiver-panel");
    await skips.getByText(/Standing waivers · 2 active/).waitFor();
    if (!await skips.locator("details").evaluate((el) => el.open)) await skips.locator("summary").click();
    assert.equal(await skips.getByRole("button", { name: "New waiver" }).count(), 1);
    assert.match(await page.getByTestId("boring-decision-strip").innerText(), /Live Status/i);
  });
});
