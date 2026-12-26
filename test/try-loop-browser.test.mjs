// The whole Try loop against a fixture project: real git repo, real preview servers, real intake and fix record. Only the
// cockpit's own reads are stood in for.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { listPreviews, stopPreview } from "../server/branch-preview.mjs";
import { listHits, reopenCardHits, resolveHit } from "../server/preview-hits.mjs";
import { buildReturnDigest } from "../server/return-digest.mjs";
import { fileRiffHit } from "../server/riff-hit.mjs";
import { resolveTeamsFilePath } from "../server/teams-file.mjs";
import { listTryOptions, startTryBuild } from "../server/try-builds.mjs";

const tmp = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub-fin-try");
const shotsDir = join(tmp, "shots");
const pw = resolvePlaywright({ npx: false }), exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

test("Try loop: pick work, build it, mark a scrolled spot, and come back to it in the build that fixes it", { skip }, async t => {
  mkdirSync(shotsDir, { recursive: true });
  const base = mkdtempSync(join(tmp, "loop-")), repoRoot = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home"), project = "demo";
  for (const dir of [repoRoot, root, home]) mkdirSync(dir);
  t.after(async () => {
    for (const preview of listPreviews(project, { home })) await stopPreview({ project, ref: preview.ref, repoRoot, root, home }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  const app = text => {
    writeFileSync(join(repoRoot, "index.html"), `<!doctype html><html><head><script type="module" src="/app.js"></script></head>
      <body style="margin:0;height:3000px;background:#234;color:#fff"><a href="#boss">Boss</a><p style="margin-top:900px">${text}</p><i id="ticks">0</i></body></html>`);
    writeFileSync(join(repoRoot, "app.js"), `localStorage.setItem("seen", "1"); navigator.serviceWorker.addEventListener("message", () => {}); let n = 0;
      const tick = () => { document.getElementById("ticks").textContent = ++n; requestAnimationFrame(tick); }; tick();`);
    git(repoRoot, "add", "-A");
  };
  git(repoRoot, "init", "-q", "-b", "master");
  writeFileSync(join(repoRoot, "vite.config.ts"), "export default {};\n");
  git(repoRoot, "add", "vite.config.ts");
  git(repoRoot, "commit", "-q", "-m", "start");
  git(repoRoot, "checkout", "-q", "-b", "slower-roach");
  app("wind-up 400ms");
  git(repoRoot, "commit", "-q", "-m", "feat(fight): slower roach");
  const team = { id: project, name: "Demo", color: "#9b72e8", paths: [repoRoot], lanes: [{ id: project, name: "Demo", hub: true, paths: [repoRoot] }] };
  writeFileSync(resolveTeamsFilePath(base), JSON.stringify({ teams: [team] }));
  const build = async cwd => execFileSync("sh", ["-c", "mkdir -p dist && cp index.html app.js dist/"], { cwd });
  const scope = { project, repoRoot, home }, cards = [], thread = [], jobs = [];
  const backend = { listAgents: async () => [] };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      label: "try-loop", url: null, contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" }, defaultTimeout: 15_000,
      initScript: `if (window.top === window) { localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" })); }`,
      routes: context => context.route(url => url.origin === new URL(baseUrl).origin, async route => {
        const request = route.request(), path = new URL(request.url()).pathname, json = value => route.fulfill({ json: value });
        const body = request.method() === "POST" ? request.postDataJSON() : null;
        if (path === "/api/teams") return json({ teams: [team], revision: "loop" });
        if (path === "/__vibesquad/health") return json({ ok: true, role: "owner" });
        if (path === "/__vibesquad/runner/status") return json({ enabled: true });
        if (path === "/__vibesquad/runner/events") return route.fulfill({ contentType: "text/event-stream", body: 'data: {"kind":"roster","agents":[]}\n\n' });
        if (path === "/__vibesquad/log") return json([]);
        if (path === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (path === "/__vibesquad/return") return json(await buildReturnDigest({ project, portfolio: true, rootDir: base, homeDir: home, backend }));
        if (path === "/__vibesquad/inbox") return json({ ok: true, cards });
        if (path === "/__vibesquad/inbox/triage") { Object.assign(cards.find(card => card.id === body.cardId), body.patch); return json({ ok: true }); }
        if (path === "/__vibesquad/tester/thread") { thread.push(body); return json({ ok: true }); }
        if (path === "/__vibesquad/tester/report") {
          const card = { id: `idea-${cards.length + 1}`, teamId: project, source: "owner-playtest", intent: body.intent, status: "accepted", telemetry: body.telemetry,
            text: `[Owner playtest]\n${body.text}\n\n**Telemetry**\n`, createdAt: new Date().toISOString(), deliveredAt: new Date().toISOString() };
          cards.push(card);
          const filed = await fileRiffHit({ home, project, text: body.text, tel: body.telemetry, card });
          assert.ok(filed.hit, JSON.stringify(filed));
          return json({ ok: true, cardId: card.id, delivered: true, toldBuilder: true });
        }
        if (path === "/__vibesquad/try-builds") {
          if (!body) return json({ ok: true, options: await listTryOptions(scope) });
          if (body.stillOff) return json({ ok: true, reopened: await reopenCardHits(project, body.stillOff, { home }) });
          const job = await startTryBuild({ ...scope, root, build, ref: body.ref, refresh: body.refresh });
          jobs.push(job.done);
          return json({ ok: true, state: job.state });
        }
        if (path.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        return path.startsWith("/__vibesquad/") ? json({ ok: true }) : route.continue();
      }),
    });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${baseUrl}/?team=${project}&station=try`, { waitUntil: "domcontentloaded" });
    await page.locator("#station-tab-try").click();
    const monitor = page.getByTestId("shell-v2-try-monitor"), app1 = monitor.frameLocator("iframe").first();
    await monitor.getByRole("heading", { name: "Pick something to try" }).waitFor();
    await page.screenshot({ path: join(shotsDir, "loop-1-pick.png") });
    await monitor.getByRole("button", { name: "Try Slower roach" }).click();
    await monitor.getByText("Building… usually about 30 seconds", { exact: false }).waitFor();
    await app1.getByText("wind-up 400ms").waitFor();
    await page.waitForFunction(() => document.body.innerText.includes("Holds still while you mark"));

    const place = () => page.frames().find(frame => frame.url().startsWith("http://127.0.0.1") && frame !== page.mainFrame());
    await place().evaluate(() => { location.hash = "#boss"; scrollTo(0, 640); });
    await page.waitForTimeout(700);
    await monitor.getByRole("button", { name: "Circle", exact: true }).click();
    await page.waitForTimeout(300);
    const ticks = () => place().evaluate(() => Number(document.getElementById("ticks").textContent));
    const held = await ticks();
    await page.waitForTimeout(400);
    assert.equal(await ticks(), held, "the build holds still while a marking tool is on");
    await monitor.locator(".try-mock-picker").click();
    await monitor.getByLabel("Your note for this mark").fill("wind-up still too fast");
    await page.screenshot({ path: join(shotsDir, "loop-2-mark.png") });
    await monitor.getByRole("button", { name: "Change", exact: true }).click();
    await monitor.getByText("Sent to Bugs and to the team building it.").waitFor();
    assert.equal(cards[0].telemetry.scene, "/#boss");
    assert.deepEqual(cards[0].telemetry.mark.scroll, [0, 640]);
    await page.waitForFunction(async () => true);
    await page.waitForTimeout(300);
    assert.ok(await ticks() > held, "and moves again afterwards");

    app("wind-up 520ms");
    git(repoRoot, "commit", "-q", "-m", "fix(fight): longer wind-up");
    const [hit] = listHits(project, { home });
    await resolveHit({ project, id: hit.id, resolvedSha: git(repoRoot, "rev-parse", "HEAD"), home, log: () => {} });
    await place().evaluate(() => scrollTo(0, 200));
    await monitor.getByText("A newer version fixes mark 1").waitFor({ timeout: 40_000 });
    await monitor.getByRole("button", { name: "Build it" }).click();
    await monitor.getByText("New build ready: fixes mark 1").waitFor();
    await app1.getByText("wind-up 400ms").waitFor();
    await page.screenshot({ path: join(shotsDir, "loop-3-landed.png") });
    await monitor.getByRole("button", { name: "Switch" }).click();
    await app1.getByText("wind-up 520ms").waitFor();
    const mark = monitor.getByRole("article", { name: "Mark 1", exact: true });
    await mark.getByText("Fixed, try it again").waitFor();
    await page.waitForTimeout(700);
    assert.deepEqual(await place().evaluate(() => [location.hash, scrollY]), ["#boss", 200], "the newer build opens where the owner was");
    await mark.getByRole("button", { name: "Go back to it" }).click();
    await monitor.getByText("Back where you made mark 1").waitFor();
    await page.waitForTimeout(500);
    assert.equal(await place().evaluate(() => scrollY), 640);
    await mark.getByText("Fixed. Feel right?").waitFor();
    await page.screenshot({ path: join(shotsDir, "loop-4-back.png") });

    await mark.getByRole("button", { name: "Still off" }).click();
    await monitor.getByText("Mark 1 is open again and Bugs was told.").waitFor();
    await mark.getByText("With Bugs").waitFor();
    assert.equal(thread.length, 1);
    assert.deepEqual(listHits(project, { home }).map(item => item.status), ["open"]);

    await page.getByRole("button", { name: "More to try" }).click();
    await monitor.getByText("Open now", { exact: true }).waitFor();
    await page.screenshot({ path: join(shotsDir, "loop-5-more.png") });
    assert.deepEqual(errors, []);
    await Promise.all(jobs);
  });
});
