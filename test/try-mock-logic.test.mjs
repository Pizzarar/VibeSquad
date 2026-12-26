import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildKeepRef, decideRelayPlayTransition, defaultMarkText, extractTryFrameBasePath, fetchTryFrameLink, fetchTryFrameUrl, fetchTryMarks, fetchTryOptions,
  formatPlayed, formatRelayMegabytes, formatRelayProgress, isLoopbackHref, isRelayConnectionError, isRelayConnectionHttpStatus, isRelayTransferFailure,
  isTryFrameEntryValid, keepTry,
  landedInBuild, listTryBuilds, markKeepRef, nextTryFrameCacheState, parseTryBuildSizeFromHtml, probeTryBuildSize,
  probeTrySandboxAvailable, readTryMarks, reopenTryMark, resolveTryFrameLink, resolveTryFrameUrl, sendTryHit, shapeFromDrag,
  shapeSpot, shouldFetchTryFrame, stillCrop, stopTryOption, tagTryPoint, TRY_FRAME_EXPIRY_MARGIN_MS, TRY_RELAY_LARGE_BUILD_BYTES,
  TRY_RELAY_STALL_MS, TRY_RELAY_UNAVAILABLE_MESSAGE, tryMarkStatus, fixesText, opensHere, placeHref, plainLanding, previousBuild, readTryPlace
} from "../src/shellV2TryMonitorLogic.ts";

const version = {
  kind: "version", versionId: "pv_newest1", label: "Build B", status: "ready", href: "https://preview.example/b",
  createdAt: "2026-12-23T12:00:00Z", verdicts: [],
};
const older = { ...version, versionId: "pv_older01", label: "Build A", href: "https://preview.example/a", createdAt: "2026-12-22T12:00:00Z" };
const digest = (...playable) => ({ projects: [{ projectId: "Studio", playable }] });
const mark = { shape: "circle", from: { x: 0.2, y: 0.2 }, to: { x: 0.4, y: 0.6 }, at: 31, session: "s1", versionId: "pv_older01" };
const card = {
  id: "idea-1", teamId: "studio", source: "owner-playtest", status: "parked", intent: "apply", createdAt: "2026-12-22T13:00:00Z",
  text: "[owner playtest]\nwind-up is fast\nsecond line\n\n**Telemetry**\n- Intent: apply",
  telemetry: { versionId: "pv_older01", bucket: "change", mark },
};

test("builds list newest first, skip unplayable ones, and carry only active keeps", () => {
  const kept = [
    { judgmentId: "j1", kind: "keep", status: "active", objectRef: "version:pv_newest1" },
    { judgmentId: "j2", kind: "keep", status: "revoked", objectRef: "card:idea-1" },
    { judgmentId: "j3", kind: "reject", status: "active", objectRef: "card:idea-2" },
  ];
  const builds = listTryBuilds(digest({ ...version, verdicts: kept }, { ...version, status: "queued" },
    { ...version, href: "javascript:alert(1)" }, { kind: "playtest", href: "https://x.example" }, older), "studio");
  assert.deepEqual(builds.map(build => build.versionId), ["pv_newest1", "pv_older01"]);
  assert.deepEqual(builds[0].keptRefs, [buildKeepRef("pv_newest1")]);
  assert.deepEqual(listTryBuilds(digest({ ...version, verdicts: undefined }), "studio")[0].keptRefs, []);
  assert.deepEqual(listTryBuilds(digest(version), "other"), []);
  assert.throws(() => listTryBuilds(null, "studio"), /unavailable/);
});

test("landed work is only what merged between two known builds", () => {
  const [now, before] = listTryBuilds(digest(version, older), "studio");
  const entry = (kind, at, text) => ({ kind, at, text });
  const changes = [{ plan: null, entries: [
    entry("merge", "2026-12-22T11:00:00Z", "too old"), entry("merge", "2026-12-22T18:00:00Z", "first"),
    entry("pass", "2026-12-22T19:00:00Z", "a review"), entry("merge", "2026-12-23T10:00:00Z", "second"),
    entry("merge", "2026-12-23T13:00:00Z", "after the build"),
  ] }];
  assert.deepEqual(landedInBuild(changes, now, before), ["Second", "First"]);
  assert.deepEqual(landedInBuild(changes, now, undefined), []);
});

test("a build is compared only with the last one of the same work", () => {
  const at = (versionId, branch) => ({ versionId, branch });
  const builds = [at("a2", "a"), at("b1", "b"), at("a1", "a"), at("p2", null), at("p1", null)];
  assert.equal(previousBuild(builds, builds[0]).versionId, "a1");
  assert.equal(previousBuild(builds, builds[1]), undefined, "another feature is not the last build of this one");
  assert.equal(previousBuild(builds, builds[3]).versionId, "p1");
  assert.equal(previousBuild(builds, at("gone", "a")), undefined);
});

test("finished work reads without work names, ids or commit codes", () => {
  assert.equal(plainLanding("PASS: Merged hub-fin-join2: page update 2, steady chat (@vibesquad hub-fin-join2)\nmore"), "Page update 2, steady chat");
  assert.equal(plainLanding("merge @bug-chaser 3c0201c25 a yes counts only after the ask is posted (idea-3586)"), "A yes counts only after the ask is posted");
  assert.equal(plainLanding("Merged @uip idea-3520"), null);
  assert.equal(plainLanding("Softer landing (hold to glide) at 1234567 points"), "Softer landing (hold to glide) at 1234567 points");
});

test("a drag draws the shape, a click gets a default size, and nothing leaves the stage", () => {
  assert.deepEqual(shapeFromDrag("arrow", { x: 0.1, y: 0.2 }, { x: 0.5, y: 0.6 }), { from: { x: 0.1, y: 0.2 }, to: { x: 0.5, y: 0.6 } });
  assert.deepEqual(shapeFromDrag("mark", { x: 0.1, y: 0.1 }, { x: 0.5, y: 1.4 }), { from: { x: 0.5, y: 1 }, to: { x: 0.5, y: 1 } });
  assert.deepEqual(shapeFromDrag("circle", { x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }), { from: { x: 0.42, y: 0.4 }, to: { x: 0.58, y: 0.6 } });
  assert.deepEqual(shapeFromDrag("arrow", { x: 0, y: 0 }, { x: 0, y: 0 }), { from: { x: 0.1, y: 0 }, to: { x: 0, y: 0 } });
  assert.equal(shapeFromDrag("mark", { x: NaN, y: 0 }, { x: NaN, y: 0 }), null);
  assert.deepEqual(shapeSpot({ shape: "arrow", from: { x: 0, y: 0 }, to: { x: 1, y: 1 } }), { x: 1, y: 1 });
  assert.equal(defaultMarkText({ shape: "circle", from: { x: 0.2, y: 0.2 }, to: { x: 0.4, y: 0.6 } }), "Circled 30% across, 40% down");
});

test("session time reads as a clock", () => {
  assert.deepEqual([-3, 0, 46.9, 600, 3725].map(formatPlayed), ["0:00", "0:00", "0:46", "10:00", "1:02:05"]);
});

test("a still is cropped to the stage, and a frame of some other window is refused", () => {
  const stage = { left: 100, top: 50, width: 400, height: 300 };
  assert.deepEqual(stillCrop(stage, { width: 1000, height: 500 }, { width: 2000, height: 1000 }), { x: 200, y: 100, width: 800, height: 600 });
  assert.deepEqual(stillCrop({ ...stage, top: 400 }, { width: 1000, height: 500 }, { width: 1000, height: 500 }), { x: 100, y: 400, width: 400, height: 100 });
  assert.equal(stillCrop(stage, { width: 1000, height: 500 }, { width: 1000, height: 900 }), null);
  assert.equal(stillCrop(stage, { width: 1000, height: 500 }, { width: 0, height: 0 }), null);
});

test("statuses say what the inbox proves and never claim a fix", () => {
  const status = patch => tryMarkStatus({ ...card, ...patch });
  assert.equal(status({}), "Waiting for Bugs");
  assert.equal(status({ deliveredAt: "2026-12-22T13:01:00Z" }), "With Bugs");
  assert.equal(status({ status: "handed-off", deliveredAt: "x" }), "Handed off");
  assert.equal(status({ status: "archived", deliveredAt: "x" }), "Closed");
  assert.equal(status({ status: "rejected" }), "Turned down");
  assert.equal(status({ intent: "note", telemetry: { bucket: "keep" } }), "Kept");
  assert.equal(status({ intent: "note", telemetry: { bucket: "next" } }), "Saved for next");
  assert.equal(status({ intent: "note", telemetry: {} }), "Saved");
});

test("marks keep closed cards, older pins, and point-free in-game notes without fake pins", () => {
  const pin = {
    ...card, id: "idea-0", createdAt: "2026-12-21T00:00:00Z", status: "archived", text: "[owner playtest]\nPinned",
    telemetry: { clickedPoint: { x: 30, y: 80 }, viewport: { w: 120, h: 100 } },
  };
  const noSpot = {
    ...card, id: "idea-7", createdAt: "2026-12-22T14:00:00Z", text: "[owner playtest]\nMenu button feels cramped",
    telemetry: { versionId: "pv_older01" },
  };
  const marks = readTryMarks([
    card, pin, null, { ...card, id: "idea-9", teamId: "other" }, { ...card, id: "idea-8", source: "agent" },
    noSpot, { ...card, id: "idea-6", createdAt: "nope" }, { ...card, id: "idea-5", telemetry: undefined },
  ], "Studio");
  assert.deepEqual(marks.map(({ cardId, n, status }) => [cardId, n, status]), [
    ["idea-0", 1, "Closed"],
    ["idea-1", 2, "Waiting for Bugs"],
    ["idea-7", 3, "Waiting for Bugs"],
  ]);
  assert.deepEqual(marks[0].mark, { shape: "mark", from: { x: 0.25, y: 0.8 }, to: { x: 0.25, y: 0.8 }, at: null, session: null });
  assert.equal(marks[1].text, "wind-up is fast\nsecond line");
  assert.equal(marks[1].mark.at, 31);
  assert.equal(marks[2].text, "Menu button feels cramped");
  assert.equal(marks[2].mark, null, "point-free in-game note must not invent a fake pin");
  assert.equal(marks[2].versionId, "pv_older01");
  // Intake drops a version it cannot resolve to a commit. The mark still knows its build.
  assert.equal(readTryMarks([{ ...card, telemetry: { mark } }], "studio")[0].versionId, "pv_older01");
});

test("a failed marks read is an error, not an empty list", async () => {
  const { signal } = new AbortController();
  await assert.rejects(fetchTryMarks("studio", signal, async () => new Response(null, { status: 500 })), /Could not load marks/);
  await assert.rejects(fetchTryMarks("studio", signal, async () => Response.json({ ok: true })), /Could not load marks/);
  assert.equal((await fetchTryMarks("studio", signal, async () => Response.json({ ok: true, cards: [card] }))).length, 1);
});

test("Change asks for work; Keep and Next are notes; the shape and still travel with the hit", async () => {
  const tag = tagTryPoint(30, 40, 100, 100);
  const bodies = [];
  const request = attached => async (_path, { body }) => {
    bodies.push(JSON.parse(body));
    return Response.json({ ok: true, cardId: "idea-1", delivered: true, screenshotAttached: attached });
  };
  const input = { projectId: "Studio", build: version, tag, text: "x", clientReportId: "id", mark };
  await sendTryHit({ ...input, bucket: "change" }, request());
  await sendTryHit({ ...input, bucket: "keep" }, request());
  await sendTryHit({ ...input, bucket: "next" }, request());
  assert.deepEqual(bodies.map(body => [body.intent, body.telemetry.bucket]), [["apply", "change"], ["note", "keep"], ["note", "next"]]);
  assert.deepEqual(bodies[0].telemetry.mark, mark);
  assert.equal("screenshotBase64" in bodies[0], false);
  const still = "data:image/jpeg;base64,AAAA";
  assert.deepEqual(await sendTryHit({ ...input, bucket: "change", still }, request(true)), { cardId: "idea-1", delivered: true });
  assert.equal(bodies.at(-1).screenshotBase64, still);
  assert.equal((await sendTryHit({ ...input, bucket: "change", still }, request(false))).stillMissing, true);
  await assert.rejects(sendTryHit(input, async () => new Response(null, { status: 500 })), /mark was filed.*send it again/);
});

test("Keep it records a keep on that build", async () => {
  await keepTry("Studio", "pv_newest1", markKeepRef("idea-1"), async (path, { body }) => {
    assert.equal(path, "/__vibesquad/judgments");
    assert.deepEqual(JSON.parse(body), { project: "studio", objectRef: "card:idea-1", versionId: "pv_newest1", kind: "keep" });
    return Response.json({ ok: true });
  });
  await assert.rejects(keepTry("Studio", "pv_newest1", "card:x", async () => new Response(null, { status: 403 })), /Couldn't save/);
});

test("Still off reopens first, then tells Bugs, and says when nobody was told", async () => {
  const [target] = readTryMarks([{ ...card, status: "archived" }], "studio");
  const calls = [];
  const request = threadStatus => async (path, { body }) => {
    calls.push([path, JSON.parse(body)]);
    return Response.json({ ok: true }, { status: path.endsWith("thread") ? threadStatus : 200 });
  };
  assert.deepEqual(await reopenTryMark("Studio", target, version, request(200)), { told: true });
  assert.deepEqual(calls, [
    ["/__vibesquad/inbox/triage", { action: "update", cardId: "idea-1", patch: { status: "accepted" } }],
    ["/__vibesquad/tester/thread", { teamId: "Studio", cardId: "idea-1", text: "Still off in Build B: wind-up is fast\nsecond line" }],
  ]);
  assert.deepEqual(await reopenTryMark("Studio", target, version, request(409)), { told: false });
  calls.length = 0;
  await assert.rejects(reopenTryMark("Studio", target, version, async path => {
    calls.push(path);
    return new Response(null, { status: 403 });
  }), /Couldn't reopen/);
  assert.equal(calls.length, 1, "a failed reopen must not message Bugs");
});

test("a place stays inside the build, fixes name the owner's own numbers, and a loopback build is known to open only here", () => {
  const build = { versionId: "pv_aaaaaa", label: "A", href: "http://127.0.0.1:4100/" };
  assert.deepEqual(readTryPlace({ place: "/level?x=1#boss", scroll: [0, 640] }), { place: "/level?x=1#boss", scroll: [0, 640] });
  assert.deepEqual(readTryPlace({ place: "/", scroll: ["a"] }), { place: "/", scroll: [0, 0] });
  for (const place of ["//evil.test/", "/\\evil.test", "https://evil.test/", "", null, `/${"a".repeat(300)}`]) assert.equal(readTryPlace({ place }), null);
  assert.equal(placeHref(build, readTryPlace({ place: "/level#boss" })), "http://127.0.0.1:4100/level#boss");
  assert.equal(placeHref(build, null), build.href);
  const marks = ["a", "b", "c"].map((cardId, i) => ({ cardId, n: i + 1 }));
  assert.equal(fixesText(["b"], marks), "fixes mark 2");
  assert.equal(fixesText(["c", "a", "b"], marks), "fixes marks 1, 2 and 3");
  assert.equal(fixesText(["someone-else"], marks), null);
  assert.equal(opensHere(build.href, "localhost"), true);
  assert.equal(opensHere(build.href, "box.example"), false);
  assert.equal(opensHere("https://play.example/", "box.example"), true);
  assert.equal(isLoopbackHref(build.href), true);
  assert.equal(isLoopbackHref("https://play.example/"), false);
  assert.equal(placeHref(build, readTryPlace({ place: "/level#boss" }), "/__vibesquad/try-frame/tok123/"), "/__vibesquad/try-frame/tok123/level#boss");
  assert.equal(placeHref(build, readTryPlace({ place: "/" }), "/__vibesquad/try-frame/tok123/"), "/__vibesquad/try-frame/tok123/");
  assert.equal(placeHref(build, null, "/__vibesquad/try-frame/tok123/"), "/__vibesquad/try-frame/tok123/");
});

test("fetchTryFrameUrl mints a try-frame URL and returns null on refusal or non-frame responses", async () => {
  const { signal } = new AbortController();
  const okUrl = await fetchTryFrameUrl("Studio", "pv_aaaaaa", signal, async (path, init) => {
    assert.equal(path, "/__vibesquad/try-frame");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { project: "studio", versionId: "pv_aaaaaa" });
    return Response.json({ ok: true, url: "/__vibesquad/try-frame/tok123/" });
  });
  assert.equal(okUrl, "/__vibesquad/try-frame/tok123/");
  assert.equal(await fetchTryFrameUrl("Studio", "pv_aaaaaa", signal, async () => new Response(null, { status: 404 })), null);
  assert.equal(await fetchTryFrameUrl("Studio", "pv_aaaaaa", signal, async () => Response.json({ ok: true, url: "https://evil.example/" })), null);
});

test("fetchTryOptions forwards query parameter q only when non-empty", async () => {
  const { signal } = new AbortController();
  const urls = [];
  const fake = async url => {
    urls.push(String(url));
    return Response.json({ ok: true, options: [] });
  };
  await fetchTryOptions("Studio", signal, fake, "  ");
  await fetchTryOptions("Studio", signal, fake, " lantern ");
  assert.equal(urls[0], "/__vibesquad/try-builds?project=studio");
  assert.equal(urls[1], "/__vibesquad/try-builds?project=studio&q=lantern");
});

test("stopTryOption posts stop: true and surfaces plain errors", async () => {
  const res = await stopTryOption("Studio", "feat-a", async (path, init) => {
    assert.equal(path, "/__vibesquad/try-builds");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { project: "studio", ref: "feat-a", stop: true });
    return Response.json({ ok: true, stopped: true, cancelled: true });
  });
  assert.deepEqual(res, { stopped: true, cancelled: true });
  await assert.rejects(
    stopTryOption("Studio", "bad", async () => Response.json({ ok: false, error: "owner-only" }, { status: 403 })),
    /owner-only/,
  );
  await assert.rejects(
    stopTryOption("Studio", "x", async () => new Response(null, { status: 500 })),
    /could not be stopped/i,
  );
});

test("resolveTryFrameUrl mints in relay mode and never falls back to loopback", async () => {
  const { signal } = new AbortController();
  const loopbackBuild = { versionId: "pv_aaaaaa", label: "Build A", href: "http://127.0.0.1:4199/" };
  const externalBuild = { versionId: "pv_bbbbbb", label: "Build B", href: "https://preview.example/b" };
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    return Response.json({ ok: true, url: "/__vibesquad/try-frame/tok123/" });
  };

  assert.equal(TRY_RELAY_UNAVAILABLE_MESSAGE, "Couldn't open this build from here.");
  assert.doesNotMatch(TRY_RELAY_UNAVAILABLE_MESSAGE, /\b(relay|sandbox|sandboxed)\b/i);
  assert.deepEqual(
    await resolveTryFrameUrl("Studio", loopbackBuild, "relay.example", signal, { relay: true, request: fakeFetch }),
    { href: "/__vibesquad/try-frame/tok123/", reason: "ok" },
  );
  assert.equal(calls, 1, "relay mode mints a try-frame token for /try-sandbox");

  assert.deepEqual(
    await resolveTryFrameUrl("Studio", loopbackBuild, "127.0.0.1", signal, { relay: true, request: async () => new Response(null, { status: 404 }) }),
    { href: null, reason: "unavailable" },
  );

  assert.deepEqual(
    await resolveTryFrameUrl("Studio", externalBuild, "relay.example", signal, { relay: true, request: fakeFetch }),
    { href: "https://preview.example/b", reason: "ok" },
  );
  assert.equal(calls, 1);

  assert.deepEqual(
    await resolveTryFrameUrl("Studio", loopbackBuild, "phone.example", signal, { relay: false, request: fakeFetch }),
    { href: "/__vibesquad/try-frame/tok123/", reason: "ok" },
  );
  assert.equal(calls, 2);

  assert.deepEqual(
    await resolveTryFrameUrl("Studio", loopbackBuild, "phone.example", signal, { relay: false, request: async () => new Response(null, { status: 404 }) }),
    { href: null, reason: "unavailable" },
  );
});

test("relay progress formatting, size probing, sandbox probe, and connection error helpers", async () => {
  const { signal } = new AbortController();
  assert.equal(TRY_RELAY_LARGE_BUILD_BYTES, 25 * 1024 * 1024);
  assert.equal(extractTryFrameBasePath("/__vibesquad/try-frame/abcdefghijklmnopqrstuvwxyz012345/level2"), "/__vibesquad/try-frame/abcdefghijklmnopqrstuvwxyz012345");
  assert.equal(extractTryFrameBasePath("https://example.com/"), null);
  assert.equal(formatRelayMegabytes(38 * 1024 * 1024), "38 MB");
  assert.equal(formatRelayProgress(12 * 1024 * 1024, 86 * 1024 * 1024), "12 of 86 MB");
  assert.equal(formatRelayProgress(12 * 1024 * 1024, null), "12 MB");

  const godotHtml = `<script>const GODOT_CONFIG = {"fileSizes":{"index.pck":29112,"index.wasm":39514754}};</script>`;
  assert.deepEqual(parseTryBuildSizeFromHtml(godotHtml), { knownBytes: 39543866, assetPaths: [] });

  const viteHtml = `<link rel="stylesheet" href="/assets/app.css"><script type="module" src="/assets/index.js"></script><script src="https://evil.example/a.js"></script>`;
  assert.deepEqual(parseTryBuildSizeFromHtml(viteHtml), { knownBytes: null, assetPaths: ["assets/index.js", "assets/app.css"] });

  assert.equal(await probeTrySandboxAvailable(signal, async () => new Response(null, { status: 200 })), "ok");
  assert.equal(await probeTrySandboxAvailable(signal, async () => new Response(null, { status: 404 })), "unavailable");
  assert.equal(await probeTrySandboxAvailable(signal, async () => new Response(null, { status: 503 })), "unavailable");
  assert.equal(await probeTrySandboxAvailable(signal, async () => { throw new TypeError("Failed to fetch"); }), "error");

  const probedGodot = await probeTryBuildSize("/__vibesquad/try-frame/tok123", signal, async (url) => {
    assert.equal(url, "/__vibesquad/try-frame/tok123/index.html");
    return new Response(godotHtml, { status: 200, headers: { "content-type": "text/html" } });
  });
  assert.equal(probedGodot.status, "ok");
  assert.equal(probedGodot.totalBytes, 39543866 + godotHtml.length);

  const headCalls = [];
  const probedVite = await probeTryBuildSize("/__vibesquad/try-frame/tok123", signal, async (url, init) => {
    if (init?.method === "HEAD") {
      headCalls.push(url);
      return new Response(null, { status: 200, headers: { "content-length": "1024" } });
    }
    return new Response(viteHtml, { status: 200 });
  });
  assert.equal(headCalls.length, 2);
  assert.equal(probedVite.status, "ok");
  assert.equal(probedVite.totalBytes, viteHtml.length + 2048);

  const expired = await probeTryBuildSize("/__vibesquad/try-frame/tok123", signal, async () => new Response(null, { status: 404 }));
  assert.deepEqual(expired, { status: "expired" });

  assert.equal(isRelayConnectionError(new DOMException("aborted", "AbortError")), false);
  assert.equal(isRelayConnectionError(new TypeError("Failed to fetch")), true);
  assert.equal(isRelayConnectionError(new Error("relay closed mid-response")), true);
  assert.equal(isRelayConnectionError(new Error("reconnect timed out")), true);
});

test("try-frame cache helpers reuse valid links, avoid caching failures, and refresh expired links", async () => {
  const { signal } = new AbortController();
  const t0 = Date.parse("2026-12-26T03:00:00Z");
  const expiresIso = new Date(t0 + 2 * 60 * 60_000).toISOString();
  const expiresMs = Date.parse(expiresIso);
  const key = "studio:pv_aaaaaa:http://127.0.0.1:4199/";

  // fetchTryFrameLink and resolveTryFrameLink preserve expiresAt.
  const link = await fetchTryFrameLink("Studio", "pv_aaaaaa", signal, async () => Response.json({
    ok: true,
    url: "/__vibesquad/try-frame/tok123/",
    expiresAt: expiresIso,
  }));
  assert.deepEqual(link, { url: "/__vibesquad/try-frame/tok123/", expiresAt: expiresMs });

  const resolvedLink = await resolveTryFrameLink(
    "Studio",
    { versionId: "pv_aaaaaa", label: "A", href: "http://127.0.0.1:4199/" },
    "phone.example",
    signal,
    {
      relay: false,
      request: async () => Response.json({ ok: true, url: "/__vibesquad/try-frame/tok123/", expiresAt: expiresIso }),
    },
  );
  assert.deepEqual(resolvedLink, { href: "/__vibesquad/try-frame/tok123/", reason: "ok", expiresAt: expiresMs });

  // 1. Valid unexpired link is cached and reused (no refetch loop).
  const okState = nextTryFrameCacheState(key, `${key}:0:0`, resolvedLink, t0);
  assert.deepEqual(okState, {
    resolved: { key, href: "/__vibesquad/try-frame/tok123/", expiresAt: expiresMs },
    failedAttemptKey: null,
  });
  assert.equal(isTryFrameEntryValid(okState.resolved, key, t0 + 60_000), true);
  assert.equal(shouldFetchTryFrame(okState.resolved, okState.failedAttemptKey, key, `${key}:1:0`, t0 + 60_000), false);

  // 2. Failed request is NOT cached as resolved; suppresses same-attempt loop, retries on refresh/new attempt.
  const failState = nextTryFrameCacheState(key, `${key}:0:0`, { href: null, expiresAt: null }, t0);
  assert.deepEqual(failState, { resolved: null, failedAttemptKey: `${key}:0:0` });
  assert.equal(shouldFetchTryFrame(failState.resolved, failState.failedAttemptKey, key, `${key}:0:0`, t0), false);
  assert.equal(shouldFetchTryFrame(failState.resolved, failState.failedAttemptKey, key, `${key}:0:1`, t0), true);
  assert.equal(shouldFetchTryFrame(failState.resolved, null, key, `${key}:0:0`, t0), true);

  // 3. Expired link (or inside safety margin) triggers a fresh fetch; already-expired server response does not loop.
  const insideMargin = expiresMs - TRY_FRAME_EXPIRY_MARGIN_MS;
  assert.equal(isTryFrameEntryValid(okState.resolved, key, insideMargin - 1), true);
  assert.equal(isTryFrameEntryValid(okState.resolved, key, insideMargin), false);
  assert.equal(shouldFetchTryFrame(okState.resolved, null, key, `${key}:1:0`, insideMargin), true);

  const serverExpired = nextTryFrameCacheState(
    key,
    `${key}:1:0`,
    { href: "/__vibesquad/try-frame/stale/", expiresAt: t0 + TRY_FRAME_EXPIRY_MARGIN_MS - 1 },
    t0,
  );
  assert.deepEqual(serverExpired, { resolved: null, failedAttemptKey: `${key}:1:0` });
  assert.equal(shouldFetchTryFrame(serverExpired.resolved, serverExpired.failedAttemptKey, key, `${key}:1:0`, t0), false);

  // 4. Missing expiresAt (legacy / local fallback) stays valid until explicit retry.
  const noExpiry = nextTryFrameCacheState(key, `${key}:0:0`, { href: "http://127.0.0.1:4199/", expiresAt: null }, t0);
  assert.equal(isTryFrameEntryValid(noExpiry.resolved, key, t0 + 24 * 60 * 60_000), true);
});

test("Major 1 helpers: play transition never treats dropped or stalled downloads as playing", () => {
  const MB = 1024 * 1024;
  assert.equal(TRY_RELAY_STALL_MS, 20_000);

  // HTTP statuses
  assert.equal(isRelayConnectionHttpStatus(502), true);
  assert.equal(isRelayConnectionHttpStatus(503), true);
  assert.equal(isRelayConnectionHttpStatus(504), true);
  assert.equal(isRelayConnectionHttpStatus(404), false);
  assert.equal(isRelayConnectionHttpStatus(200), false);
  assert.equal(isRelayConnectionHttpStatus(206), false);
  assert.equal(isRelayConnectionHttpStatus(401), false);
  assert.equal(isRelayConnectionHttpStatus(403), false);

  // Transfer error classification: transport aborts/timeouts fail; caller/parent/size-confirm aborts do not.
  assert.equal(isRelayTransferFailure(new TypeError("Failed to fetch")), true);
  assert.equal(isRelayTransferFailure(new DOMException("transport aborted", "AbortError")), true);
  assert.equal(isRelayTransferFailure(new DOMException("timed out", "TimeoutError")), true);
  assert.equal(isRelayTransferFailure(new DOMException("cancelled", "AbortError"), { requestAborted: true }), false);
  assert.equal(isRelayTransferFailure(new TypeError("Failed to fetch"), { requestAborted: true }), false);
  assert.equal(isRelayTransferFailure(new TypeError("Failed to fetch"), { parentAborted: true }), false);
  assert.equal(isRelayTransferFailure(new DOMException("size confirm", "AbortError"), { sizeConfirmAbort: true }), false);
  assert.equal(isRelayTransferFailure(null), false);

  // 38 MB Godot build hanging at ~7 MB (openStreams=1, activeRequests=0): must NOT settle!
  assert.equal(
    decideRelayPlayTransition({
      sawBytes: true,
      loadedBytes: 7 * MB,
      bridgeTotalBytes: 38 * MB,
      probedTotalBytes: 38 * MB,
      activeRequests: 0,
      openStreams: 1,
      pendingRequests: 0,
      hasTransferError: false,
    }),
    "wait",
  );

  // 38 MB Godot build where transfer failed at ~7 MB (openStreams=0): must NOT settle!
  assert.equal(
    decideRelayPlayTransition({
      sawBytes: true,
      loadedBytes: 7 * MB,
      bridgeTotalBytes: 38 * MB,
      probedTotalBytes: 38 * MB,
      activeRequests: 0,
      openStreams: 0,
      pendingRequests: 0,
      hasTransferError: true,
    }),
    "wait",
  );

  // Silent short finish where opened streams announced 38 MB but only 7 MB loaded: must NOT settle!
  assert.equal(
    decideRelayPlayTransition({
      sawBytes: true,
      loadedBytes: 7 * MB,
      bridgeTotalBytes: 38 * MB,
      probedTotalBytes: 38 * MB,
      activeRequests: 0,
      openStreams: 0,
      pendingRequests: 0,
      hasTransferError: false,
    }),
    "wait",
  );

  // Queued pending requests block playing.
  assert.equal(
    decideRelayPlayTransition({
      sawBytes: true,
      loadedBytes: 38 * MB,
      bridgeTotalBytes: 38 * MB,
      probedTotalBytes: 38 * MB,
      activeRequests: 0,
      openStreams: 0,
      pendingRequests: 1,
      hasTransferError: false,
    }),
    "wait",
  );

  // Build with no known total still reaches playing once idle with no error.
  assert.equal(
    decideRelayPlayTransition({
      sawBytes: true,
      loadedBytes: 12_000,
      bridgeTotalBytes: null,
      probedTotalBytes: null,
      activeRequests: 0,
      openStreams: 0,
      pendingRequests: 0,
      hasTransferError: false,
    }),
    "settle",
  );

  // Build that lists extra files it never downloads (probed=53 MB, requested=48 MB) still reaches playing.
  assert.equal(
    decideRelayPlayTransition({
      sawBytes: true,
      loadedBytes: 48 * MB,
      bridgeTotalBytes: 48 * MB,
      probedTotalBytes: 53 * MB,
      activeRequests: 0,
      openStreams: 0,
      pendingRequests: 0,
      hasTransferError: false,
    }),
    "settle",
  );

  // Godot AudioWorklet scripts briefly open right at 99%+ of known total still settle promptly.
  assert.equal(
    decideRelayPlayTransition({
      sawBytes: true,
      loadedBytes: 37.9 * MB,
      bridgeTotalBytes: 38 * MB,
      probedTotalBytes: 38 * MB,
      activeRequests: 0,
      openStreams: 2,
      pendingRequests: 0,
      hasTransferError: false,
    }),
    "settle",
  );

  // Never settles before seeing any bytes.
  assert.equal(
    decideRelayPlayTransition({
      sawBytes: false,
      loadedBytes: 0,
      bridgeTotalBytes: null,
      probedTotalBytes: null,
      activeRequests: 0,
      openStreams: 0,
      pendingRequests: 0,
      hasTransferError: false,
    }),
    "wait",
  );
});

test("Major 2 plain words: no user-visible Try text mentions relay or sandbox", () => {
  const tryFrameSrc = readFileSync(new URL("../src/TryFrameStage.tsx", import.meta.url), "utf8");
  const monitorSrc = readFileSync(new URL("../src/ShellV2TryMonitor.tsx", import.meta.url), "utf8");
  const phoneSrc = readFileSync(new URL("../src/ShellV2PhoneTabs.tsx", import.meta.url), "utf8");
  const sandboxSrc = readFileSync(new URL("../src/trySandboxEntry.ts", import.meta.url), "utf8");

  // Extract JSX text and user-facing strings from the TryFrameStage overlays / bar.
  const jsxOverlaySection = tryFrameSrc.slice(tryFrameSrc.indexOf("return (\n    <div className=\"vs-try-relay-wrap\""));
  for (const m of jsxOverlaySection.matchAll(/>([^<>{]+)</g)) {
    const text = m[1].trim();
    if (!text) continue;
    assert.doesNotMatch(text, /\b(relay|sandbox|sandboxed)\b/i, `TryFrameStage visible text: "${text}"`);
  }

  for (const [name, src] of [
    ["ShellV2TryMonitor.tsx", monitorSrc],
    ["ShellV2PhoneTabs.tsx", phoneSrc],
  ]) {
    assert.doesNotMatch(src, /over the relay/i, `${name} must not say "over the relay"`);
    assert.doesNotMatch(src, /Relay connection lost/i, `${name} must not say "Relay connection lost"`);
    assert.doesNotMatch(src, /reset its own sandbox/i, `${name} must not say "reset its own sandbox"`);
  }
  assert.doesNotMatch(sandboxSrc, /sandboxed build/i, "trySandboxEntry.ts must use plain error text");
  assert.doesNotMatch(TRY_RELAY_UNAVAILABLE_MESSAGE, /\b(relay|sandbox|sandboxed)\b/i);
});
