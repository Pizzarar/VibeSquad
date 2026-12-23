import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SHOTS_DIR = process.env.DECIDE_SHOTS || path.join(process.env.HOME || "", ".cache/vs-test-tmp/hub-mock-decide/shots");
const MOCK_REF = "/home/brimblebean/.vibesquad/scratch/VibeSquad/ux-mock-final/shots/01-decide.png";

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
      reviewOverrideAsk: true,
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

async function openDecideSession(t, { theme = "dark", skin = true, plain = false, width = 1920, height = 1040, logsOverride = null }, body) {
  const now = Date.now();
  const fx = makeFixture(now);
  if (logsOverride) fx.logsProjA = logsOverride(now);
  const postedAnswers = [];
  const postedPermissions = [];

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: fx.teams })],
        ["**/api/auth/status", (route) => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (route) => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/bugs/hits*", (route) => route.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        ["**/__vibesquad/leave*", (route) => route.fulfill({ json: { projects: [{ id: "proj-a", keepBuilding: false }] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (route) => route.fulfill({ json: { entries: [], hasOlder: false } })],
        ["**/__vibesquad/decisions", (route) => route.fulfill({ json: { items: fx.decisions } })],
        ["**/__vibesquad/decisions/answer", async (route) => {
          const payload = route.request().postDataJSON();
          postedAnswers.push(payload);
          const results = (payload?.answers ?? []).map((a) => ({ id: a.id, choice: a.choice, status: "delivered", summary: a.choice }));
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
        ${skin ? 'localStorage.setItem("vs.skin", "final-mock");' : 'localStorage.removeItem("vs.skin");'}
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
    await page.getByTestId("shell-v2-frame").waitFor();
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await body({ page, postedAnswers, postedPermissions, fx });
  });
}

test("Decide final-mock: layout, lean box, See it, The feature, Go with all N picks, contrast, and shots", { skip, timeout: 120_000 }, async (t) => {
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
    assert.match(agentsText, /Review: retry/);
    assert.equal(await page.getByTestId("decide-mock-allow-ag-perm").count(), 1, "inline Allow button visible");
    assert.equal(await page.getByTestId("decide-mock-deny-ag-perm").count(), 1, "inline Deny button visible");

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

    // 4. "Go with all N picks" covers ONLY eligible lean questions (ny-att-1 and ny-plain-2; NOT bare-letter ny-bare-3, NOT override ny-override-4, NOT action ny-action-5, NOT offscreen ny-offscreen-6, NOT permissions)
    const goAllBtn = page.getByTestId("decide-mock-go-all-picks");
    assert.equal((await goAllBtn.innerText()).trim(), "Go with all 2 picks");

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

    // 7. Click "Go with all 2 picks" -> reuses batch Undo bar and dispatches ONLY ny-att-1 and ny-plain-2
    await goAllBtn.click();
    await page.getByTestId("boring-decision-undo-btn").waitFor();
    await page.getByTestId("boring-decision-send-now-btn").click();
    await page.waitForTimeout(300);
    assert.equal(postedAnswers.length, 1, "one batch request dispatched");
    const sentIds = postedAnswers[0].answers.map((a) => a.id).sort();
    assert.deepEqual(sentIds, ["ny-att-1", "ny-plain-2"], "only eligible lean questions sent");

    // 8. Inline permission Allow/Deny wired through answerPermissionRow -> respondToPermission.
    // In non-DEMO runner-only backend, PermissionCard.respondToPermission rejects honestly (no server /permissions POST endpoint).
    const allowBtn = page.getByTestId("decide-mock-allow-ag-perm");
    assert.equal(await allowBtn.count(), 1, "inline Allow must be rendered");
    await allowBtn.click();
    const permErr = page.getByTestId("decide-mock-perm-error");
    await permErr.waitFor({ timeout: 5_000 });
    assert.match(await permErr.innerText(), /no permission prompt to answer for ag-perm/);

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

test("Decide final-mock: light theme contrast & screenshot, plain fallback, skin-off unchanged", { skip, timeout: 120_000 }, async (t) => {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });

  // Light theme
  await openDecideSession(t, { theme: "light", skin: true, width: 1920, height: 1040 }, async ({ page }) => {
    await page.getByTestId("decide-mock-win").waitFor();
    await page.waitForTimeout(300);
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
    await page.waitForTimeout(200);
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

test("Decide final-mock: empty Already answered shows plain line while Finished work stays in More", { skip, timeout: 120_000 }, async (t) => {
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
      assert.equal((await emptyLine.innerText()).trim(), "No questions answered yet.");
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
