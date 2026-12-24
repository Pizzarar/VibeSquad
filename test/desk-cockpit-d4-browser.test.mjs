import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("Try monitor tags a playable build and retries a failed send without duplicating or losing the draft", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const submissions = [];
    let answer;
    let onSubmission;
    const nextSubmission = () => new Promise(resolve => { onSubmission = resolve; });
    let buildAvailable = true;
    const cards = [];
    let failHits = true;
    const routeHandlers = [
      ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
      ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [{ projectId: "vibesquad",
        playable: buildAvailable ? [{ kind: "version", versionId: "pv_d4test", label: "D-4 build", status: "ready",
          href: baseUrl + "/d4-test-preview" }] : [],
      }] } })],
      ["**/__vibesquad/inbox?teamId=vibesquad", route => failHits ? route.fulfill({ status: 503 }) : route.fulfill({ json: { ok: true, cards } })],
      ["**/d4-test-preview", route => route.fulfill({ contentType: "text/html", body: "<button>Real frame control</button>" })],
      ["**/__vibesquad/tester/report", async route => {
        submissions.push(route.request().postDataJSON());
        const status = await new Promise(resolve => { answer = resolve; onSubmission(); });
        if (status === 200) cards.push({
          id: "ib-test", teamId: "vibesquad", source: "owner-playtest", intent: "apply",
          text: "[Owner playtest]\nPinned at 40% across, 60% down\n\n**Telemetry**", createdAt: "2026-12-19T22:00:00Z",
          telemetry: { versionId: submissions.at(-1).telemetry.versionId },
        });
        await route.fulfill({ status, json: status === 200 ? { ok: true, cardId: "ib-test", delivered: false } : { ok: false } });
      }],
    ];
    const url = baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=demo-lead-vs&focus=needs-you";
    const initScript = 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");';
    const { page } = await openPage({ routeHandlers, url, initScript, contextOptions: { viewport: { width: 1920, height: 1080 } } });
    const openTry = page.locator(".shell-v2-header").getByRole("button", { name: "Try", exact: true });
    const hits = page.getByRole("region", { name: "Bugs hits" });
    const hitsToggle = hits.getByRole("button", { name: "Bugs hits", exact: true });
    await hits.getByRole("alert").getByText("Could not load preview hits.").waitFor();
    assert.equal(await hitsToggle.getAttribute("aria-expanded"), "true");
    failHits = false;
    await hits.getByRole("button", { name: "Retry" }).click();
    await hits.getByText("No hits yet.", { exact: false }).waitFor({ state: "attached" });
    // Retry opens the panel (ShellV2RightStack retry(): setOpen(true) outside a decision peek, afd706fa/88b14dc9).
    assert.equal(await hitsToggle.getAttribute("aria-expanded"), "true");
    await openTry.click();
    const monitor = page.getByTestId("shell-v2-try-monitor");
    const preview = monitor.frameLocator("iframe");
    await preview.getByRole("button", { name: "Real frame control" }).click();
    await monitor.getByRole("button", { name: "Phone", exact: true }).click();
    await monitor.getByRole("button", { name: "Tag a spot" }).click();
    const first = nextSubmission();
    await monitor.getByRole("button", { name: /Tag a preview spot/ }).click({ position: { x: 40, y: 60 } });
    await first;
    // No text box: the tag itself files the pinned hit with an auto text.
    assert.equal(await monitor.getByRole("textbox").count(), 0);
    assert.equal(await monitor.getByRole("button", { name: /Send hit|Looks wrong|Too slow/ }).count(), 0);
    const sending = monitor.getByRole("button", { name: "Sending…" });
    await sending.waitFor();
    assert.equal(await sending.isDisabled(), true);
    assert.equal(await monitor.getByRole("button", { name: "Refresh" }).isDisabled(), true);
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].telemetry.versionId, "pv_d4test");
    assert.deepEqual(submissions[0].telemetry.clickedPoint, { x: 40, y: 60 });
    assert.match(submissions[0].text, /^Pinned at \d+% across, \d+% down$/);
    answer(500);
    await monitor.getByRole("alert").waitFor();
    assert.equal(await monitor.locator(".shell-v2-try-marker").count(), 1);

    // Arm the picker, then retry: the picker must go away while the retry is pending so the marker cannot be swapped.
    await monitor.getByRole("button", { name: "Tag a spot" }).click();
    await monitor.getByRole("button", { name: /Tag a preview spot/ }).waitFor();
    const retry = nextSubmission();
    await monitor.getByRole("button", { name: "Retry pin" }).click();
    await retry;
    await sending.waitFor();
    assert.equal(await monitor.getByRole("button", { name: /Tag a preview spot/ }).count(), 0);
    assert.deepEqual(submissions[1], submissions[0]);
    answer(200);
    await monitor.getByText("Hit filed in the Bugs inbox. Delivery is pending.").waitFor();
    assert.equal(await monitor.locator(".shell-v2-try-marker").count(), 0);
    await monitor.getByRole("button", { name: "Cancel tag" }).click();

    // Exercise the desktop monitor under the phone-width constraint, including simulated side insets.
    await page.addStyleTag({ content: ".shell-v2-try { width: 296px; margin-inline: 12px; }" });
    const overflow = await monitor.evaluate(node => node.scrollWidth > node.clientWidth);
    assert.equal(overflow, false);

    buildAvailable = false;
    await monitor.getByRole("button", { name: "Close Try" }).click();
    await monitor.waitFor({ state: "hidden" });
    assert.equal(await openTry.evaluate(node => node === document.activeElement), true);
    const hit = hits.getByRole("listitem");
    await hit.getByText(/Pinned at \d+% across/).waitFor();
    assert.equal(await hit.getByText("5:00 PM ET").getAttribute("datetime"), "2026-12-19T22:00:00Z");
    assert.equal(await hit.getByText("pv_d4test").count(), 1);
    await openTry.click();
    await monitor.getByText("No registered web preview for this project.").waitFor();
    assert.equal(await monitor.locator("iframe").count(), 0);
    assert.equal(submissions.length, 2);
    await monitor.getByRole("button", { name: "Close Try" }).click();
    await page.setViewportSize({ width: 700, height: 844 });
    const toggle = page.getByRole("button", { name: "Needs you, Bugs and Overlord" });
    await toggle.click();
    await hit.getByText(/Pinned at \d+% across/).waitFor();

    const { page: phone } = await openPage({ routeHandlers, url, initScript, contextOptions: { viewport: { width: 320, height: 844 } } });
    await phone.getByTestId("phone-cockpit").waitFor();
    assert.equal(await phone.getByTestId("shell-v2-try-monitor").count(), 0);
  });
});
