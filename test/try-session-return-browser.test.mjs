// Focused browser checks for idea-3537: quick return to unresolved feedback in the current
// Try session, jumping to marked frames or existing bookmarks, and honestly surfacing missing frames.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { listPreviews, stopPreview } from "../server/branch-preview.mjs";
import { buildReturnDigest } from "../server/return-digest.mjs";
import { resolveTeamsFilePath } from "../server/teams-file.mjs";
import { listTryOptions, startTryBuild } from "../server/try-builds.mjs";

const tmp = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "try-session-return");
const shotsDir = process.env.VS_TEST_TRY_RETURN_SHOTS || join(tmp, "shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

const lowContrast = page => page.evaluate(() => {
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  const rgba = css => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
  const lum = ([r, g, b]) => [r, g, b].map(v => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const bad = [];
  for (const el of document.querySelectorAll(".try-return-bar *, .try-return-meta *")) {
    const own = [...el.childNodes].some(node => node.nodeType === 3 && node.data.trim());
    if (!own || !el.getClientRects().length || el.closest("svg, option")) continue;
    let back = el, fill = [0, 0, 0, 0];
    while (back && fill[3] < 255) { fill = rgba(getComputedStyle(back).backgroundColor); back = back.parentElement; }
    const [a, b] = [lum(rgba(getComputedStyle(el).color)), lum(fill)];
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 4.5) bad.push(`${el.className || el.tagName} "${el.textContent.trim().slice(0, 30)}" ${ratio.toFixed(2)}`);
  }
  return bad;
});

const tabTo = async (page, target, maxTabs = 40) => {
  const handle = await target.elementHandle();
  if (!handle) throw new Error("tabTo target not attached");
  for (let i = 0; i < maxTabs; i++) {
    const focused = await handle.evaluate(el => el === document.activeElement);
    if (focused) return handle;
    await page.keyboard.press("Tab");
  }
  const active = await page.evaluate(() => ({ tag: document.activeElement?.tagName, text: document.activeElement?.textContent?.trim()?.slice(0, 40) }));
  throw new Error(`Could not Tab to target within ${maxTabs} presses; active=${JSON.stringify(active)}`);
};

const focusRingInfo = async handle => handle.evaluate(el => {
  const cs = getComputedStyle(el);
  return {
    matchesFocusVisible: el.matches(":focus-visible"),
    outlineStyle: cs.outlineStyle,
    outlineWidth: parseFloat(cs.outlineWidth) || 0,
    outlineColor: cs.outlineColor,
    borderColor: cs.borderColor,
  };
});

test("Try session return: reporting frame, session membership, fixed state, keyboard focus, last-resolve focus, desktop and narrow light/dark", { skip }, async t => {
  mkdirSync(tmp, { recursive: true });
  mkdirSync(shotsDir, { recursive: true });
  const base = mkdtempSync(join(tmp, "ret-"));
  const repoRoot = join(base, "repo");
  const root = join(base, "scratch");
  const home = join(base, "home");
  const project = "demo";
  for (const dir of [repoRoot, root, home]) mkdirSync(dir);
  t.after(async () => {
    for (const preview of listPreviews(project, { home })) await stopPreview({ project, ref: preview.ref, repoRoot, root, home }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });

  git(repoRoot, "init", "-q", "-b", "master");
  writeFileSync(join(repoRoot, "index.html"), `<!doctype html><html><head><meta charset="utf-8"><script type="module" src="/app.js"></script></head>
    <body style="margin:0;height:2600px;background:#1a1230;color:#f7f0ff;font:16px sans-serif">
      <div style="padding:20px"><a href="#boss" id="boss-link">Boss</a> · <a href="#vault" id="vault-link">Vault</a></div>
      <section style="margin-top:600px;padding:20px;border-top:2px solid #4bd7e8" id="boss-zone">Boss arena</section>
      <section style="margin-top:500px;padding:20px;border-top:2px solid #ffc46c" id="vault-zone">Vault door</section>
    </body></html>`);
  writeFileSync(join(repoRoot, "app.js"), `// vsTry test harness`);
  writeFileSync(join(repoRoot, "vite.config.ts"), "export default {};\n");
  git(repoRoot, "add", "-A");
  git(repoRoot, "commit", "-q", "-m", "start");
  const team = { id: project, name: "Demo", color: "#9b72e8", paths: [repoRoot], lanes: [{ id: project, name: "Demo", hub: true, paths: [repoRoot] }] };
  writeFileSync(resolveTeamsFilePath(base), JSON.stringify({ teams: [team] }));
  const build = async cwd => execFileSync("sh", ["-c", "mkdir -p dist && cp index.html app.js dist/"], { cwd });
  const scope = { project, repoRoot, home };
  const job = await startTryBuild({ ...scope, root, build, ref: "master", refresh: true });
  await job.done;

  const cards = [
    {
      id: "bm-nav",
      teamId: project,
      source: "owner-playtest",
      intent: "apply",
      status: "inbox",
      createdAt: "2027-01-01T10:00:00Z",
      text: "[Owner playtest]\nDoor lock label clips\n\n**Telemetry**\n",
      telemetry: { versionId: job.state.versionId, bookmark: { scene: "/#vault", encounterId: "vault-door" } },
    },
    {
      id: "bm-godot",
      teamId: project,
      source: "owner-playtest",
      intent: "apply",
      status: "inbox",
      createdAt: "2027-01-01T10:01:00Z",
      text: "[Owner playtest]\nBoss audio pops\n\n**Telemetry**\n",
      telemetry: {
        versionId: job.state.versionId,
        mark: { shape: "mark", from: { x: 0.5, y: 0.5 }, to: { x: 0.5, y: 0.5 }, at: 5, session: "old-session", versionId: job.state.versionId },
        bookmark: { scene: "res://scenes/boss.tscn" },
      },
    },
    {
      id: "bm-fixed",
      teamId: project,
      source: "owner-playtest",
      intent: "apply",
      status: "archived",
      createdAt: "2027-01-01T10:02:00Z",
      text: "[Owner playtest]\nHealth bar overlap\n\n**Telemetry**\n",
      telemetry: {
        versionId: job.state.versionId,
        mark: { shape: "circle", from: { x: 0.1, y: 0.1 }, to: { x: 0.3, y: 0.3 }, at: 8, session: "old-session", versionId: job.state.versionId, place: "/#boss", scroll: [0, 600] },
      },
    },
  ];
  const mutations = { triage: [], thread: [], keeps: [], reports: [] };
  const backend = { listAgents: async () => [] };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      label: "try-return",
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 15_000,
      initScript: `if (window.top === window) {
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
      }`,
      routes: context => context.route(url => url.origin === new URL(baseUrl).origin, async route => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        const json = value => route.fulfill({ json: value });
        const body = req.method() === "POST" ? req.postDataJSON() : null;
        if (path === "/api/teams") return json({ teams: [team], revision: "ret" });
        if (path === "/__vibesquad/health") return json({ ok: true, role: "owner" });
        if (path === "/__vibesquad/runner/status") return json({ enabled: true });
        if (path === "/__vibesquad/runner/events") return route.fulfill({ contentType: "text/event-stream", body: 'data: {"kind":"roster","agents":[]}\n\n' });
        if (path === "/__vibesquad/log") return json([]);
        if (path === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (path === "/__vibesquad/return") {
          const digest = await buildReturnDigest({ project, portfolio: true, rootDir: base, homeDir: home, backend });
          const proj = digest.projects.find(p => p.projectId === project);
          if (proj?.playable?.[0]) proj.playable[0].fixes = ["bm-fixed"];
          return json(digest);
        }
        if (path === "/__vibesquad/try-builds") return json({ ok: true, options: await listTryOptions(scope) });
        if (path === "/__vibesquad/inbox") return json({ ok: true, cards });
        if (path === "/__vibesquad/inbox/triage") { mutations.triage.push(body); return json({ ok: true }); }
        if (path === "/__vibesquad/tester/thread") { mutations.thread.push(body); return json({ ok: true }); }
        if (path === "/__vibesquad/judgments") { mutations.keeps.push(body); return json({ ok: true }); }
        if (path === "/__vibesquad/tester/report") {
          mutations.reports.push(body);
          // Drop place on the second submitted report to simulate a mark whose frame could not be captured.
          const tel = mutations.reports.length === 2
            ? { ...body.telemetry, mark: { ...body.telemetry.mark, place: undefined, scroll: undefined }, scene: undefined }
            : body.telemetry;
          const card = {
            id: `sess-${mutations.reports.length}`,
            teamId: project,
            source: "owner-playtest",
            intent: body.intent,
            status: "inbox",
            telemetry: tel,
            text: `[Owner playtest]\n${body.text}\n\n**Telemetry**\n`,
            createdAt: new Date(Date.now() + mutations.reports.length * 1000).toISOString(),
            ...(body.intent === "apply" && { deliveredAt: new Date().toISOString() }),
          };
          cards.push(card);
          return json({ ok: true, cardId: card.id, delivered: body.intent === "apply" });
        }
        if (path.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        return path.startsWith("/__vibesquad/") ? json({ ok: true }) : route.continue();
      }),
    });

    const errors = [];
    page.on("pageerror", err => errors.push(err.message));

    await page.goto(`${baseUrl}/?team=${project}&station=try`, { waitUntil: "domcontentloaded" });
    await page.locator("#station-tab-try").click();
    const monitor = page.getByTestId("shell-v2-try-monitor");
    await monitor.getByRole("article", { name: "Mark 1", exact: true }).waitFor();
    await page.waitForFunction(() => document.body.innerText.includes("Holds still while you mark"));

    // Existing bookmark fallback on point-free mark (Mark 1), non-navigable Godot scene (Mark 2), and Fixed state (Mark 3).
    const bmCard = monitor.getByRole("article", { name: "Mark 1", exact: true });
    await bmCard.getByText("Earlier session").waitFor();
    await bmCard.getByText("Bookmark /#vault · vault-door").waitFor();
    const godotCard = monitor.getByRole("article", { name: "Mark 2", exact: true });
    await godotCard.getByText("Earlier session").waitFor();
    await godotCard.getByText("Missing frame · res://scenes/boss.tscn").waitFor();
    const fixedCard = monitor.getByRole("article", { name: "Mark 3", exact: true });
    await fixedCard.getByText("Fixed, try it again").waitFor();
    assert.equal(await fixedCard.getAttribute("data-unresolved-session"), null);
    assert.equal(await monitor.getByTestId("try-session-return-bar").count(), 0, "older/fixed marks must not populate session bar");

    // Reporting frame preserves direct jump for both bookmark and Fixed mark.
    await bmCard.getByRole("button", { name: "Open bookmark" }).click();
    await monitor.getByText("Bookmark for mark 1: /#vault · vault-door").waitFor();
    const frame = () => page.frames().find(f => f.url().startsWith("http://127.0.0.1") && f !== page.mainFrame());
    await page.waitForFunction(() => true);
    assert.equal(await frame().evaluate(() => location.hash), "#vault");

    await fixedCard.getByRole("button", { name: "Go back to it" }).click();
    await page.waitForTimeout(500);
    assert.deepEqual(await frame().evaluate(() => [location.hash, scrollY]), ["#boss", 600]);
    await fixedCard.getByText("Fixed. Feel right?").waitFor();

    // Create 1 marked-frame unresolved mark at /#boss y=600, 1 missing-frame unresolved mark, and 1 Keep mark.
    await monitor.getByRole("button", { name: "Circle", exact: true }).click();
    await monitor.locator(".try-mock-picker").click();
    await monitor.getByLabel("Your note for this mark").fill("Boss arena border clips");
    await monitor.getByRole("button", { name: "Change", exact: true }).click();
    await monitor.getByText("Sent to Bugs.").waitFor();

    // Scroll elsewhere and record a mark with no saved frame.
    await frame().evaluate(() => scrollTo(0, 100));
    await page.waitForTimeout(400);
    await monitor.getByRole("button", { name: "Mark", exact: true }).click();
    await monitor.locator(".try-mock-picker").click();
    await monitor.getByLabel("Your note for this mark").fill("Flash hides timer");
    await monitor.getByRole("button", { name: "Change", exact: true }).click();
    await monitor.getByText("Sent to Bugs.").waitFor();

    // Record a Keep mark (must NOT be counted as unresolved, still marked "This session").
    await monitor.getByRole("button", { name: "Note", exact: true }).click();
    await monitor.locator(".try-mock-picker").click();
    await monitor.getByLabel("Your note for this mark").fill("Love the palette");
    await monitor.getByRole("button", { name: "Keep", exact: true }).click();
    await monitor.getByText("Kept.", { exact: true }).waitFor();

    // Quick-return bar shows exactly the 2 unresolved marks from this session (Mark 4 and Mark 5).
    const bar = monitor.getByTestId("try-session-return-bar");
    await bar.waitFor();
    await bar.getByText("2 unresolved").waitFor();

    // Sidebar clearly distinguishes "This session" from "Earlier session" Waiting for Bugs marks.
    const sessMark1 = monitor.getByRole("article", { name: "Mark 4", exact: true });
    const sessMark2 = monitor.getByRole("article", { name: "Mark 5", exact: true });
    const sessKeep = monitor.getByRole("article", { name: "Mark 6", exact: true });
    assert.equal(await sessMark1.getAttribute("data-unresolved-session"), "true");
    assert.equal(await sessMark1.getAttribute("data-session-scope"), "current");
    await sessMark1.getByText("This session").waitFor();
    assert.equal(await sessMark2.getAttribute("data-unresolved-session"), "true");
    await sessMark2.getByText("This session").waitFor();
    assert.equal(await sessKeep.getAttribute("data-unresolved-session"), null);
    assert.equal(await sessKeep.getAttribute("data-session-scope"), "current");
    await sessKeep.getByText("This session").waitFor();
    assert.equal(await bmCard.getAttribute("data-session-scope"), "earlier");
    assert.equal(await godotCard.getAttribute("data-session-scope"), "earlier");

    // Keyboard Tab/Enter & focus ring evidence on Return, Prev, Next, and Back to live.
    await monitor.getByRole("button", { name: "Play", exact: true }).focus();
    const returnBtn = bar.getByRole("button", { name: "Return to unresolved mark 4" });
    const returnHandle = await tabTo(page, returnBtn);
    const returnRing = await focusRingInfo(returnHandle);
    assert.equal(returnRing.matchesFocusVisible, true, "Return button must match :focus-visible");
    assert.ok(returnRing.outlineStyle !== "none" && returnRing.outlineWidth >= 2, `Return ring missing: ${JSON.stringify(returnRing)}`);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    assert.deepEqual(await frame().evaluate(() => [location.hash, scrollY]), ["#boss", 600]);
    await bar.getByText("Mark 4", { exact: false }).waitFor();
    await bar.getByText("Frame /#boss").waitFor();

    // Focus must move cleanly to Back to live (not document.body) when Return button unmounts.
    const backBtn = bar.getByRole("button", { name: "Back to live" });
    assert.equal(await backBtn.evaluate(el => el === document.activeElement), true, "Enter on Return moves focus to Back to live");
    const backRing = await focusRingInfo(await backBtn.elementHandle());
    assert.equal(backRing.matchesFocusVisible, true, "Back to live must match :focus-visible");
    assert.ok(backRing.outlineStyle !== "none" && backRing.outlineWidth >= 2, `Back ring missing: ${JSON.stringify(backRing)}`);

    // Shift+Tab to Next, verify focus ring, press Enter -> Mark 5 (missing frame).
    const nextBtn = bar.getByRole("button", { name: "Next unresolved mark" });
    await page.keyboard.press("Shift+Tab");
    assert.equal(await nextBtn.evaluate(el => el === document.activeElement), true, "Shift+Tab focuses Next");
    const nextRing = await focusRingInfo(await nextBtn.elementHandle());
    assert.equal(nextRing.matchesFocusVisible, true, "Next must match :focus-visible");
    assert.ok(nextRing.outlineStyle !== "none" && nextRing.outlineWidth >= 2, `Next ring missing: ${JSON.stringify(nextRing)}`);
    await page.keyboard.press("Enter");
    await bar.getByText("Missing frame — no saved view or bookmark. Play to it yourself.").waitFor();
    await monitor.getByText("Mark 5 was here. Play to it yourself").waitFor();
    assert.equal(await nextBtn.evaluate(el => el === document.activeElement), true, "Enter on Next keeps focus on Next");

    // Shift+Tab to Prev, verify focus ring, press Enter -> back to Mark 4.
    const prevBtn = bar.getByRole("button", { name: "Previous unresolved mark" });
    await page.keyboard.press("Shift+Tab");
    assert.equal(await prevBtn.evaluate(el => el === document.activeElement), true, "Shift+Tab focuses Prev");
    const prevRing = await focusRingInfo(await prevBtn.elementHandle());
    assert.equal(prevRing.matchesFocusVisible, true, "Prev must match :focus-visible");
    assert.ok(prevRing.outlineStyle !== "none" && prevRing.outlineWidth >= 2, `Prev ring missing: ${JSON.stringify(prevRing)}`);
    await page.keyboard.press("Enter");
    await bar.getByText("Mark 4", { exact: false }).waitFor();

    // Verify no floating toast overlaps any button in the quick-return bar.
    const feedbackOverlap = await page.evaluate(() => {
      const fb = document.querySelector(".try-mock-feedback")?.getBoundingClientRect();
      if (!fb || fb.width === 0 || fb.height === 0) return false;
      for (const btn of document.querySelectorAll("[data-testid='try-session-return-bar'] button")) {
        const b = btn.getBoundingClientRect();
        if (!(fb.right <= b.left + 1 || fb.left >= b.right - 1 || fb.bottom <= b.top + 1 || fb.top >= b.bottom - 1)) return true;
      }
      return false;
    });
    assert.equal(feedbackOverlap, false, "feedback toast must not overlap quick-return buttons");

    // Leave Mark 5 (missing frame detail line visible) for comprehensive screenshots.
    await nextBtn.click();
    await bar.getByText("Missing frame — no saved view or bookmark. Play to it yourself.").waitFor();

    // Desktop dark screenshot + contrast.
    await page.screenshot({ path: join(shotsDir, "try-session-return-desktop-dark.png") });
    assert.deepEqual(await lowContrast(page), [], "desktop dark contrast >= 4.5:1");

    // Desktop light screenshot + contrast.
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(shotsDir, "try-session-return-desktop-light.png") });
    assert.deepEqual(await lowContrast(page), [], "desktop light contrast >= 4.5:1");

    // Narrow light (601px) screenshot + overflow + contrast.
    await page.setViewportSize({ width: 601, height: 800 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(shotsDir, "try-session-return-narrow-light.png") });
    const narrowLightFit = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth <= innerWidth,
      bar: (() => {
        const el = document.querySelector("[data-testid='try-session-return-bar']");
        return Boolean(el) && el.scrollWidth <= el.clientWidth + 1;
      })(),
    }));
    assert.deepEqual(narrowLightFit, { page: true, bar: true });
    assert.deepEqual(await lowContrast(page), [], "narrow light contrast >= 4.5:1");

    // Narrow dark (601px) screenshot + overflow + contrast.
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(shotsDir, "try-session-return-narrow-dark.png") });
    const narrowDarkFit = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth <= innerWidth,
      bar: (() => {
        const el = document.querySelector("[data-testid='try-session-return-bar']");
        return Boolean(el) && el.scrollWidth <= el.clientWidth + 1;
      })(),
    }));
    assert.deepEqual(narrowDarkFit, { page: true, bar: true });
    assert.deepEqual(await lowContrast(page), [], "narrow dark contrast >= 4.5:1");

    // Back to desktop; press Enter on Back to live -> clears selection and moves focus to Return button.
    await page.setViewportSize({ width: 1440, height: 900 });
    await backBtn.focus();
    await page.keyboard.press("Enter");
    await monitor.getByText("Running", { exact: true }).waitFor();
    assert.equal(await returnBtn.evaluate(el => el === document.activeElement), true, "Enter on Back to live returns focus to Return button");

    // Keep focus inside the return bar while the last unresolved marks resolve via the real poll.
    // Focus must NOT drop to document.body when TrySessionReturnBar unmounts.
    for (const card of cards) {
      if (card.id.startsWith("sess-") && card.intent === "apply") card.status = "archived";
    }
    await bar.waitFor({ state: "detached", timeout: 25_000 });
    const afterResolveFocus = await page.evaluate(() => ({
      isBody: document.activeElement === document.body,
      tag: document.activeElement?.tagName,
      label: document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent?.trim(),
    }));
    assert.equal(afterResolveFocus.isBody, false, `focus must not fall to body when last unresolved mark resolves: ${JSON.stringify(afterResolveFocus)}`);

    // Zero backend status mutations or auto-sends during return/jump/step/clear/resolve.
    assert.deepEqual(mutations.triage, []);
    assert.deepEqual(mutations.thread, []);
    assert.deepEqual(mutations.keeps, []);
    assert.equal(mutations.reports.length, 3, "only the 3 user-submitted marks were sent");
    assert.deepEqual(errors, []);
  });
});

test("Try session return: non-reporting frame after user navigation does not implicitly reload until explicit Open saved path", { skip }, async t => {
  mkdirSync(tmp, { recursive: true });
  mkdirSync(shotsDir, { recursive: true });
  const base = mkdtempSync(join(tmp, "norep-"));
  const repoRoot = join(base, "repo");
  const root = join(base, "scratch");
  const home = join(base, "home");
  const project = "demo";
  for (const dir of [repoRoot, root, home]) mkdirSync(dir);
  t.after(async () => {
    for (const preview of listPreviews(project, { home })) await stopPreview({ project, ref: preview.ref, repoRoot, root, home }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });

  git(repoRoot, "init", "-q", "-b", "master");
  writeFileSync(join(repoRoot, "index.html"), `<!doctype html><html><body>placeholder</body></html>`);
  writeFileSync(join(repoRoot, "vite.config.ts"), "export default {};\n");
  git(repoRoot, "add", "-A");
  git(repoRoot, "commit", "-q", "-m", "start");
  const team = { id: project, name: "Demo", color: "#9b72e8", paths: [repoRoot], lanes: [{ id: project, name: "Demo", hub: true, paths: [repoRoot] }] };
  writeFileSync(resolveTeamsFilePath(base), JSON.stringify({ teams: [team] }));
  const build = async cwd => execFileSync("sh", ["-c", "mkdir -p dist && cp index.html dist/"], { cwd });
  const scope = { project, repoRoot, home };
  const job = await startTryBuild({ ...scope, root, build, ref: "master", refresh: true });
  await job.done;

  const cards = [
    {
      id: "nr-bm",
      teamId: project,
      source: "owner-playtest",
      intent: "apply",
      status: "inbox",
      createdAt: "2027-01-01T10:00:00Z",
      text: "[Owner playtest]\nVault tooltip clips\n\n**Telemetry**\n",
      telemetry: { versionId: job.state.versionId, bookmark: { scene: "/#vault", encounterId: "vault-1" } },
    },
    {
      id: "nr-fixed",
      teamId: project,
      source: "owner-playtest",
      intent: "apply",
      status: "archived",
      createdAt: "2027-01-01T10:01:00Z",
      text: "[Owner playtest]\nOld HUD jitter\n\n**Telemetry**\n",
      telemetry: {
        versionId: job.state.versionId,
        mark: { shape: "mark", from: { x: 0.4, y: 0.4 }, to: { x: 0.4, y: 0.4 }, at: 6, session: "old-session", versionId: job.state.versionId, place: "/#boss", scroll: [0, 600] },
      },
    },
  ];
  const mutations = { triage: [], thread: [], keeps: [], reports: [] };
  const backend = { listAgents: async () => [] };
  let docLoads = 0;
  const nonReportingHtml = seq => `<!doctype html><html><head><meta charset="utf-8"></head>
    <body style="margin:0;height:2000px;background:#1a1230;color:#f7f0ff;font:16px sans-serif">
      <div style="padding:20px" id="status">Non-reporting game</div>
      <script>
        window.__LOAD_COUNT__ = ${seq};
        window.__GAME_STATE__ = { level: 1, score: 0 };
        document.getElementById("status").textContent = "Loads=" + ${seq} + " hash=" + location.hash;
        window.addEventListener("hashchange", () => {
          document.getElementById("status").textContent = "Loads=" + ${seq} + " hash=" + location.hash;
        });
      </script>
    </body></html>`;

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const appOrigin = new URL(baseUrl).origin;
    const { page } = await openPage({
      label: "try-return-nonreporting",
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 15_000,
      initScript: `if (window.top === window) {
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
      }`,
      routes: context => context.route("**/*", async route => {
        const req = route.request();
        const url = new URL(req.url());
        // Strip try-place by serving a non-reporting HTML document for the preview frame.
        if (url.origin !== appOrigin && url.hostname === "127.0.0.1" && req.resourceType() === "document") {
          docLoads += 1;
          return route.fulfill({ contentType: "text/html; charset=utf-8", body: nonReportingHtml(docLoads) });
        }
        if (url.origin !== appOrigin) return route.continue();
        const path = url.pathname;
        const json = value => route.fulfill({ json: value });
        const body = req.method() === "POST" ? req.postDataJSON() : null;
        if (path === "/api/teams") return json({ teams: [team], revision: "norep" });
        if (path === "/__vibesquad/health") return json({ ok: true, role: "owner" });
        if (path === "/__vibesquad/runner/status") return json({ enabled: true });
        if (path === "/__vibesquad/runner/events") return route.fulfill({ contentType: "text/event-stream", body: 'data: {"kind":"roster","agents":[]}\n\n' });
        if (path === "/__vibesquad/log") return json([]);
        if (path === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (path === "/__vibesquad/return") {
          const digest = await buildReturnDigest({ project, portfolio: true, rootDir: base, homeDir: home, backend });
          const proj = digest.projects.find(p => p.projectId === project);
          if (proj?.playable?.[0]) proj.playable[0].fixes = ["nr-fixed"];
          return json(digest);
        }
        if (path === "/__vibesquad/try-builds") return json({ ok: true, options: await listTryOptions(scope) });
        if (path === "/__vibesquad/inbox") return json({ ok: true, cards });
        if (path === "/__vibesquad/inbox/triage") { mutations.triage.push(body); return json({ ok: true }); }
        if (path === "/__vibesquad/tester/thread") { mutations.thread.push(body); return json({ ok: true }); }
        if (path === "/__vibesquad/judgments") { mutations.keeps.push(body); return json({ ok: true }); }
        if (path === "/__vibesquad/tester/report") {
          mutations.reports.push(body);
          // Attach a saved path on the report to simulate returning to a saved route while `here` is null.
          const card = {
            id: `nr-sess-${mutations.reports.length}`,
            teamId: project,
            source: "owner-playtest",
            intent: body.intent,
            status: "inbox",
            telemetry: { ...body.telemetry, mark: { ...body.telemetry.mark, place: "/#boss", scroll: [0, 600] } },
            text: `[Owner playtest]\n${body.text}\n\n**Telemetry**\n`,
            createdAt: new Date(Date.now() + mutations.reports.length * 1000).toISOString(),
            deliveredAt: new Date().toISOString(),
          };
          cards.push(card);
          return json({ ok: true, cardId: card.id, delivered: true });
        }
        if (path.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        return path.startsWith("/__vibesquad/") ? json({ ok: true }) : route.continue();
      }),
    });

    const errors = [];
    page.on("pageerror", err => errors.push(err.message));

    await page.goto(`${baseUrl}/?team=${project}&station=try`, { waitUntil: "domcontentloaded" });
    await page.locator("#station-tab-try").click();
    const monitor = page.getByTestId("shell-v2-try-monitor");
    await monitor.getByRole("article", { name: "Mark 1", exact: true }).waitFor();
    await page.waitForFunction(() => document.body.innerText.includes("Keeps running while you mark"));

    const frame = () => page.frames().find(f => f.url().startsWith("http://127.0.0.1") && f !== page.mainFrame());
    await page.waitForFunction(() => true);
    await frame().waitForFunction(() => window.__LOAD_COUNT__ === 1);

    // User navigates inside the non-reporting frame and builds up unsaved game state.
    await frame().evaluate(() => {
      location.hash = "#user-level-3";
      window.__GAME_STATE__ = { level: 3, score: 42 };
    });

    // Click older bookmark (Mark 1) -> must NOT reload iframe; offers explicit Open saved path with consequence.
    const bmCard = monitor.getByRole("article", { name: "Mark 1", exact: true });
    await bmCard.getByRole("button", { name: "Show mark" }).click();
    await bmCard.getByText("Reloads build and loses unsaved state.").waitFor();
    assert.deepEqual(
      await frame().evaluate(() => ({ loads: window.__LOAD_COUNT__, hash: location.hash, state: window.__GAME_STATE__ })),
      { loads: 1, hash: "#user-level-3", state: { level: 3, score: 42 } },
      "showing bookmark on non-reporting frame must not reload or lose state",
    );

    // Click Fixed mark (Mark 2) -> must NOT reload iframe; offers explicit Open saved path with consequence.
    const fixedCard = monitor.getByRole("article", { name: "Mark 2", exact: true });
    await fixedCard.getByRole("button", { name: "Show the spot" }).click();
    await fixedCard.getByText("Reloads build and loses unsaved state.").waitFor();
    assert.deepEqual(
      await frame().evaluate(() => ({ loads: window.__LOAD_COUNT__, hash: location.hash, state: window.__GAME_STATE__ })),
      { loads: 1, hash: "#user-level-3", state: { level: 3, score: 42 } },
      "showing fixed mark on non-reporting frame must not reload or lose state",
    );

    // Create a current-session unresolved mark with saved path /#boss while `here === null`.
    await monitor.getByRole("button", { name: "Circle", exact: true }).click();
    await monitor.locator(".try-mock-picker").click();
    await monitor.getByLabel("Your note for this mark").fill("Door clips on boss path");
    await monitor.getByRole("button", { name: "Change", exact: true }).click();
    await monitor.getByText("Sent to Bugs.").waitFor();

    const bar = monitor.getByTestId("try-session-return-bar");
    await bar.waitFor();
    await bar.getByRole("button", { name: "Return to unresolved mark 3" }).click();
    await bar.getByText(/Saved path is \/#boss.*Not opened automatically.*reloads the build and loses unsaved state/i).waitFor();

    // Still NO reload and game state is 100% preserved!
    assert.equal(docLoads, 1, "network document load count must stay 1");
    assert.deepEqual(
      await frame().evaluate(() => ({ loads: window.__LOAD_COUNT__, hash: location.hash, state: window.__GAME_STATE__ })),
      { loads: 1, hash: "#user-level-3", state: { level: 3, score: 42 } },
      "return bar click on non-reporting frame must not implicitly reload or lose state",
    );
    await page.screenshot({ path: join(shotsDir, "try-session-return-nonreporting-dark.png") });
    assert.deepEqual(await lowContrast(page), [], "non-reporting dark contrast >= 4.5:1");

    // Rapid switch/clear must not throw or leave stale aside selection.
    await bmCard.getByRole("button", { name: "Show mark" }).click();
    await bar.getByRole("button", { name: "Return to unresolved mark 3" }).click();
    await bar.getByRole("button", { name: "Back to live" }).click();
    await monitor.getByText("Running", { exact: true }).waitFor();
    await bar.getByRole("button", { name: "Return to unresolved mark 3" }).click();

    // Explicit click on "Open saved path" NOW reloads the iframe at /#boss.
    const prevFrame = frame();
    assert.ok(prevFrame, "initial non-reporting frame must exist before explicit reload");
    const deadline = Date.now() + 10_000;
    const [reloadedFrame] = await Promise.all([
      page.waitForEvent("framenavigated", {
        predicate: f => f !== page.mainFrame() && f !== prevFrame && f.url().startsWith("http://127.0.0.1") && new URL(f.url()).hash === "#boss",
        timeout: 10_000,
      }),
      bar.getByRole("button", { name: /Open saved path for mark 3/ }).click(),
    ]);
    await reloadedFrame.waitForFunction(
      () => window.__LOAD_COUNT__ === 2 && location.hash === "#boss",
      undefined,
      { timeout: Math.max(1, deadline - Date.now()) },
    );
    await bar.getByText("Reloaded at saved path /#boss. Live scroll position unavailable.").waitFor();
    assert.equal(docLoads, 2);
    assert.equal(await reloadedFrame.evaluate(() => window.__LOAD_COUNT__), 2);
    assert.equal(await reloadedFrame.evaluate(() => location.hash), "#boss");

    // Verify zero unintended mutations.
    assert.deepEqual(mutations.triage, []);
    assert.deepEqual(mutations.thread, []);
    assert.deepEqual(mutations.keeps, []);
    assert.equal(mutations.reports.length, 1);
    assert.deepEqual(errors, []);
  });
});
