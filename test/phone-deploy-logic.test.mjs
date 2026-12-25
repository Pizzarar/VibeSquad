import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDeployStatusAnnouncement,
  buildDeploySteps,
  buildDeployTopSummary,
  classifyDeployPollResponse,
  classifyDeployReconcileResponse,
  describeCancelFailure,
  describeDeployFailure,
  describeDeployPhase,
  formatBuildSource,
  formatElapsedMs,
  formatShortCommit,
  isActiveDeployPhase,
  isTerminalDeployPhase,
  isDeployJobOlderThan,
  isValidJobId,
  isValidProjectSlug,
  nextDeployPollDelayMs,
  parseBranchSuggestions,
  parseBranchSuggestionsResponse,
  parseDeployJob,
  parseDeployJobResponse,
  parseDeployStatusResponse,
  sanitizeErrorDetails,
  shouldAcceptDeployResponse,
  shouldAdoptPeerFinishedJob,
  shouldPollDeploy,
} from "../src/phoneDeployLogic.ts";

const SAMPLE_JOB = {
  jobId: "dep_abcd1234",
  deviceId: "dev_fakeemulator01",
  project: "vibesquad",
  ref: "unit-and-phone-p5b",
  slug: "unit-and-phone-p5b",
  sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  target: "x86_64",
  phase: "building",
  reusedApk: false,
  startedAt: "2026-12-24T20:00:00.000Z",
  updatedAt: "2026-12-24T20:00:12.000Z",
  finishedAt: null,
  code: null,
  error: null,
};

test("parseDeployJob validates untrusted server JSON and strips control characters", () => {
  const parsed = parseDeployJob({
    ...SAMPLE_JOB,
    ref: "master\x00\x07",
    error: "line 1\x1b[31m\x00\nline 2",
  });
  assert.ok(parsed);
  assert.equal(parsed.jobId, "dep_abcd1234");
  assert.equal(parsed.deviceId, "dev_fakeemulator01");
  assert.equal(parsed.ref, "master");
  assert.equal(parsed.sha, "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678");
  assert.equal(parsed.phase, "building");
  assert.equal(parsed.reusedApk, false);
  assert.equal(parsed.error?.includes("\x00"), false);
  assert.equal(parsed.error?.includes("\n"), true);

  assert.equal(parseDeployJob(null), null);
  assert.equal(parseDeployJob({ ...SAMPLE_JOB, jobId: "../bad" }), null);
  assert.equal(parseDeployJob({ ...SAMPLE_JOB, deviceId: "bad" }), null);
  assert.equal(parseDeployJob({ ...SAMPLE_JOB, phase: "unknown_phase" }), null);
  assert.equal(parseDeployJob({ ...SAMPLE_JOB, ref: "" }), null);

  assert.deepEqual(parseDeployJobResponse({ job: null }), { job: null });
  assert.equal(parseDeployJobResponse({ job: SAMPLE_JOB })?.job?.jobId, "dep_abcd1234");
  assert.equal(parseDeployJobResponse("bad"), null);
});

test("parseBranchSuggestions parses try-builds options and deduplicates", () => {
  const suggestions = parseBranchSuggestions({
    ok: true,
    options: [
      { ref: "master", title: "Latest finished work", landed: true },
      { ref: "unit-and-phone-p5b", title: "Phone branch deploy\x00" },
      { ref: "master", title: "Duplicate" },
      { ref: "", title: "Empty ref" },
      null,
    ],
  });
  assert.deepEqual(suggestions, [
    { ref: "master", title: "Latest finished work", landed: true },
    { ref: "unit-and-phone-p5b", title: "Phone branch deploy", landed: false },
  ]);
  assert.deepEqual(parseBranchSuggestions(null), []);
  assert.equal(isValidJobId("dep_abc12345"), true);
  assert.equal(isValidJobId("job_abc12345"), false);
  assert.equal(isValidProjectSlug("vibesquad"), true);
  assert.equal(isValidProjectSlug("../etc"), false);
});

test("phase classification, labels, steps, commit formatting, and elapsed time use plain words", () => {
  assert.equal(isActiveDeployPhase("queued"), true);
  assert.equal(isActiveDeployPhase("building"), true);
  assert.equal(isActiveDeployPhase("launching"), true);
  assert.equal(isActiveDeployPhase("done"), false);
  assert.equal(isTerminalDeployPhase("done"), true);
  assert.equal(isTerminalDeployPhase("failed"), true);
  assert.equal(isTerminalDeployPhase("cancelled"), true);
  assert.equal(isTerminalDeployPhase("installing"), false);

  const forbidden = /\b(slug|sha|toolchain|scratch|queued|preparing|installing|launching)\b/i;
  for (const phase of ["queued", "preparing", "building", "installing", "launching", "done", "failed", "cancelled"]) {
    const label = describeDeployPhase(phase);
    assert.ok(label.length > 0);
    // Avoid internal terms like slug/sha/toolchain/scratch/queued/preparing/launching
    assert.equal(/\b(slug|sha|toolchain|scratch|queued|preparing|launching)\b/i.test(label), false, `phase ${phase}: ${label}`);
  }
  assert.equal(forbidden.test(formatBuildSource(true)), false);
  assert.equal(formatBuildSource(true), "Reused saved build");
  assert.equal(formatBuildSource(false), "New build");
  assert.equal(formatShortCommit(SAMPLE_JOB.sha), "a1b2c3d");
  assert.equal(formatShortCommit("not-a-hash"), null);

  assert.equal(formatElapsedMs("2026-12-24T20:00:00.000Z", Date.parse("2026-12-24T20:00:07.500Z")), "7s");
  assert.equal(formatElapsedMs("2026-12-24T20:00:00.000Z", Date.parse("2026-12-24T20:02:05.000Z")), "2m 05s");
  assert.equal(
    formatElapsedMs("2026-12-24T20:00:00.000Z", Date.parse("2026-12-24T20:05:00.000Z"), "2026-12-24T20:00:42.000Z"),
    "42s",
  );

  const stepsBuilding = buildDeploySteps("building", false);
  assert.deepEqual(
    stepsBuilding.map((s) => s.state),
    ["done", "active", "pending", "pending"],
  );
  const stepsReused = buildDeploySteps("installing", true);
  assert.equal(stepsReused[1].label, "Saved");
  assert.deepEqual(
    stepsReused.map((s) => s.state),
    ["done", "done", "active", "pending"],
  );
  assert.deepEqual(
    buildDeploySteps("done", false).map((s) => s.state),
    ["done", "done", "done", "done"],
  );
});

test("describeDeployFailure maps MISSING_TOOLCHAIN, CANCELLED_INSTALL_IN_FLIGHT, INTERRUPTED, and build/install errors", () => {
  const missing = describeDeployFailure({
    code: "MISSING_TOOLCHAIN",
    error: "Cannot build Android preview APK: missing Android SDK; Android NDK",
    missing: ["Android SDK (set ANDROID_HOME/ANDROID_SDK_ROOT)", "Android NDK\x00"],
    status: 503,
  });
  assert.equal(missing.title, "This computer can't build Android apps yet");
  assert.deepEqual(missing.missingItems, [
    "Android SDK (set ANDROID_HOME/ANDROID_SDK_ROOT)",
    "Android NDK",
  ]);
  assert.ok(missing.details?.includes("Cannot build Android preview APK"));

  // Fallback parsing when missing array is omitted
  const missingFallback = describeDeployFailure({
    code: "MISSING_TOOLCHAIN",
    error: "Cannot build Android preview APK: missing JDK (set JAVA_HOME); Rust target x86_64-linux-android",
    status: 503,
  });
  assert.equal(missingFallback.title, "This computer can't build Android apps yet");
  assert.deepEqual(missingFallback.missingItems, [
    "JDK (set JAVA_HOME)",
    "Rust target x86_64-linux-android",
  ]);

  const inFlight = describeDeployFailure({
    code: "CANCELLED_INSTALL_IN_FLIGHT",
    error: "deploy cancelled while install was in progress",
  });
  assert.equal(inFlight.tone, "warn");
  assert.ok(inFlight.title.includes("Cancelled"));
  assert.ok(inFlight.nextStep.includes("installing"));
  assert.ok(inFlight.details);

  const interrupted = describeDeployFailure({
    code: "INTERRUPTED",
    error: "deploy interrupted by server shutdown",
  });
  assert.equal(interrupted.tone, "warn");
  assert.ok(interrupted.title.includes("restarted"));
  assert.ok(interrupted.nextStep.includes("Start it again"));

  const buildFail = describeDeployFailure({
    code: "BUILD_FAILED",
    error: "error[E0425]: cannot find value",
  });
  assert.equal(buildFail.tone, "err");
  assert.equal(buildFail.title, "The app could not be built");
  assert.equal(buildFail.details, "error[E0425]: cannot find value");

  const auth401 = describeDeployFailure({ status: 401, error: "not signed in" });
  assert.equal(auth401.title, "Sign in to continue");

  const auth403 = describeDeployFailure({ status: 403, error: "owner only" });
  assert.equal(auth403.title, "Access refused");

  const notFound = describeDeployFailure({ code: "NOT_FOUND", status: 404, error: "job not found" });
  assert.equal(notFound.title, "Build is no longer known");
  assert.equal(notFound.tone, "warn");
  assert.ok(notFound.nextStep.includes("Start it again"));

  const notFoundStatusOnly = describeDeployFailure({ status: 404 });
  assert.equal(notFoundStatusOnly.title, "Build is no longer known");
});

test("nextDeployPollDelayMs backs off and caps; classifyDeployPollResponse stops on 404/401/403 and retries only 5xx/network", () => {
  assert.equal(nextDeployPollDelayMs(0), 1000);
  assert.equal(nextDeployPollDelayMs(1), 2000);
  assert.equal(nextDeployPollDelayMs(2), 4000);
  assert.equal(nextDeployPollDelayMs(3), 8000);
  assert.equal(nextDeployPollDelayMs(4), 15000);
  assert.equal(nextDeployPollDelayMs(20), 15000);

  assert.deepEqual(classifyDeployPollResponse({ ok: true, status: 200 }), { action: "accept" });
  assert.deepEqual(classifyDeployPollResponse({ ok: false, status: 404, code: "NOT_FOUND" }), { action: "reconcile_not_found" });
  assert.deepEqual(classifyDeployPollResponse({ ok: false, status: 500 }), { action: "retry_backoff" });
  assert.deepEqual(classifyDeployPollResponse({ ok: false, status: 503 }), { action: "retry_backoff" });
  assert.deepEqual(classifyDeployPollResponse({ ok: false, networkError: true }), { action: "retry_backoff" });

  const stop401 = classifyDeployPollResponse({ ok: false, status: 401, error: "not signed in" });
  assert.equal(stop401.action, "stop_error");
  assert.equal(stop401.error.title, "Sign in to continue");

  const stop403 = classifyDeployPollResponse({ ok: false, status: 403, error: "owner only" });
  assert.equal(stop403.action, "stop_error");
  assert.equal(stop403.error.title, "Access refused");

  const stop400 = classifyDeployPollResponse({ ok: false, status: 400, code: "BAD_REF" });
  assert.equal(stop400.action, "stop_error");
  assert.equal(stop400.error.title, "Branch not found");
});

test("shouldPollDeploy and shouldAcceptDeployResponse gate polling and ignore stale device answers", () => {
  const activeJob = parseDeployJob(SAMPLE_JOB);
  const doneJob = parseDeployJob({ ...SAMPLE_JOB, phase: "done" });

  assert.equal(shouldPollDeploy({ job: activeJob, selectedDeviceId: "dev_fakeemulator01", isVisible: true, isMounted: true }), true);
  assert.equal(shouldPollDeploy({ job: activeJob, selectedDeviceId: "dev_fakeemulator01", isVisible: false, isMounted: true }), false);
  assert.equal(shouldPollDeploy({ job: activeJob, selectedDeviceId: "dev_fakeemulator01", isVisible: true, isMounted: false }), false);
  assert.equal(shouldPollDeploy({ job: activeJob, selectedDeviceId: "dev_fakeemulator02", isVisible: true, isMounted: true }), false);
  assert.equal(shouldPollDeploy({ job: doneJob, selectedDeviceId: "dev_fakeemulator01", isVisible: true, isMounted: true }), false);
  assert.equal(shouldPollDeploy({ job: null, selectedDeviceId: "dev_fakeemulator01", isVisible: true, isMounted: true }), false);

  assert.equal(
    shouldAcceptDeployResponse({
      responseDeviceId: "dev_fakeemulator01",
      currentDeviceId: "dev_fakeemulator01",
      requestSeq: 3,
      currentSeq: 3,
      job: activeJob,
    }),
    true,
  );
  // Stale request sequence rejected
  assert.equal(
    shouldAcceptDeployResponse({
      responseDeviceId: "dev_fakeemulator01",
      currentDeviceId: "dev_fakeemulator01",
      requestSeq: 2,
      currentSeq: 3,
      job: activeJob,
    }),
    false,
  );
  // Device switched before response arrived
  assert.equal(
    shouldAcceptDeployResponse({
      responseDeviceId: "dev_fakeemulator01",
      currentDeviceId: "dev_fakeemulator02",
      requestSeq: 3,
      currentSeq: 3,
      job: activeJob,
    }),
    false,
  );
  // Job belongs to another device
  assert.equal(
    shouldAcceptDeployResponse({
      responseDeviceId: "dev_fakeemulator02",
      currentDeviceId: "dev_fakeemulator02",
      requestSeq: 3,
      currentSeq: 3,
      job: activeJob,
    }),
    false,
  );

  assert.ok(buildDeployStatusAnnouncement(doneJob, null).includes("Opened unit-and-phone-p5b on the phone"));
  assert.equal(sanitizeErrorDetails("a\x00b\nc\x07d"), "a b\nc d");
});

test("otherBranch phase copy, top summary, cancel failure, and reconcile classifier", () => {
  assert.equal(describeDeployPhase("queued"), "Getting the phone ready…");
  assert.equal(describeDeployPhase("queued", { otherBranch: true }), "Another build is getting the phone ready…");
  assert.equal(describeDeployPhase("building", { otherBranch: true }), "Another build is running…");
  assert.equal(describeDeployPhase("preparing", { otherBranch: true }), "Another build is getting ready…");

  const activeJob = parseDeployJob(SAMPLE_JOB);
  const doneJob = parseDeployJob({ ...SAMPLE_JOB, phase: "done" });
  const failedJob = parseDeployJob({ ...SAMPLE_JOB, phase: "failed", code: "BUILD_FAILED" });

  assert.equal(buildDeployTopSummary({ job: null, requestError: null }), null);
  const sActive = buildDeployTopSummary({ job: activeJob, requestError: null });
  assert.deepEqual(sActive, { text: "Building unit-and-phone-p5b…", actionLabel: "Show progress", tone: "active" });
  const sOther = buildDeployTopSummary({ job: activeJob, requestError: null, isBusyOtherBranch: true });
  assert.deepEqual(sOther, { text: "Another build (unit-and-phone-p5b) running…", actionLabel: "Show progress", tone: "warn" });
  const sDone = buildDeployTopSummary({ job: doneJob, requestError: null });
  assert.deepEqual(sDone, { text: "Opened unit-and-phone-p5b.", actionLabel: "Show result", tone: "ok" });
  const sFail = buildDeployTopSummary({ job: failedJob, requestError: null });
  assert.deepEqual(sFail, { text: "Build failed.", actionLabel: "Show details", tone: "err" });

  const c500 = describeCancelFailure({ status: 500, error: "adb busy" });
  assert.equal(c500.title, "Could not cancel the build");
  const c403 = describeCancelFailure({ status: 403, error: "owner only" });
  assert.equal(c403.title, "Access refused");

  assert.deepEqual(classifyDeployReconcileResponse({ ok: true, status: 200 }), { action: "reconcile" });
  assert.deepEqual(classifyDeployReconcileResponse({ ok: false, status: 500 }), { action: "retry_backoff" });
  assert.deepEqual(classifyDeployReconcileResponse({ ok: false, status: 503 }), { action: "retry_backoff" });
  assert.deepEqual(classifyDeployReconcileResponse({ ok: false, networkError: true }), { action: "retry_backoff" });
  const rec401 = classifyDeployReconcileResponse({ ok: false, status: 401 });
  assert.equal(rec401.action, "stop_error");
  assert.equal(rec401.error.title, "Sign in to continue");
  const rec403 = classifyDeployReconcileResponse({ ok: false, status: 403 });
  assert.equal(rec403.action, "stop_error");
  assert.equal(rec403.error.title, "Access refused");
});

test("H1/M2/L1: parseDeployStatusResponse, parseBranchSuggestionsResponse, otherServer summaries, cancel refusal, and BAD_RESPONSE", () => {
  const peerStatus = parseDeployStatusResponse({
    job: { ...SAMPLE_JOB, otherServer: true, busy: true },
    busy: true,
    otherServer: true,
  });
  assert.ok(peerStatus);
  assert.equal(peerStatus.busy, true);
  assert.equal(peerStatus.otherServer, true);
  assert.equal(peerStatus.job?.otherServer, true);
  assert.equal(peerStatus.job?.busy, true);

  const peerNoJob = parseDeployStatusResponse({ job: null, busy: true, otherServer: true });
  assert.deepEqual(peerNoJob, { job: null, busy: true, otherServer: true });
  assert.equal(parseDeployStatusResponse({ job: { invalid: true } }), null);
  assert.equal(parseDeployStatusResponse({}), null);

  const refs = parseBranchSuggestionsResponse({
    ok: true,
    app: "VibeSquad",
    repo: "VibeSquad-repo",
    options: [{ ref: "master", title: "Main branch", landed: true }],
  });
  assert.equal(refs.app, "VibeSquad");
  assert.equal(refs.repo, "VibeSquad-repo");
  assert.deepEqual(refs.options, [{ ref: "master", title: "Main branch", landed: true }]);

  const activeJob = parseDeployJob(SAMPLE_JOB);
  const inFlightCancelJob = parseDeployJob({ ...SAMPLE_JOB, phase: "cancelled", code: "CANCELLED_INSTALL_IN_FLIGHT" });
  assert.deepEqual(buildDeployTopSummary({ job: activeJob, requestError: null, isOtherServerBusy: true }), {
    text: "Other server busy (unit-and-phone-p5b)",
    actionLabel: "Show progress",
    tone: "warn",
  });
  assert.deepEqual(buildDeployTopSummary({ job: null, requestError: null, isOtherServerBusy: true }), {
    text: "Other server busy",
    actionLabel: "Show progress",
    tone: "warn",
  });
  assert.deepEqual(buildDeployTopSummary({ job: inFlightCancelJob, requestError: null, isOtherServerBusy: true }), {
    text: "Another server is finishing an install…",
    actionLabel: "Show progress",
    tone: "warn",
  });

  const cPeer = describeCancelFailure({ status: 409, code: "DEPLOY_BUSY", otherServer: true, error: "other server" });
  assert.equal(cPeer.title, "Cancel from the other server");
  assert.equal(cPeer.tone, "warn");
  const cNoActive = describeCancelFailure({ status: 409, code: "NO_ACTIVE_DEPLOY" });
  assert.equal(cNoActive.title, "Build was not cancelled here");
  assert.equal(cNoActive.tone, "warn");
  const cMismatch = describeCancelFailure({ status: 409, code: "JOB_MISMATCH", error: "newer build" });
  assert.equal(cMismatch.title, "A newer build is now running");
  assert.match(cMismatch.nextStep, /newer build is now running and was not cancelled/i);
  assert.equal(cMismatch.tone, "warn");
  const cBadJobId = describeCancelFailure({ status: 400, code: "BAD_JOB_ID" });
  assert.equal(cBadJobId.tone, "warn");

  const olderDone = parseDeployJob({
    ...SAMPLE_JOB,
    jobId: "dep_older01",
    phase: "done",
    startedAt: "2026-12-24T10:00:00.000Z",
    updatedAt: "2026-12-24T10:00:10.000Z",
    finishedAt: "2026-12-24T10:00:10.000Z",
  });
  const newerDone = parseDeployJob({
    ...SAMPLE_JOB,
    jobId: "dep_newer01",
    phase: "done",
    startedAt: "2026-12-24T10:01:00.000Z",
    updatedAt: "2026-12-24T10:01:10.000Z",
    finishedAt: "2026-12-24T10:01:10.000Z",
  });
  assert.ok(olderDone && newerDone);
  assert.equal(isDeployJobOlderThan(olderDone, newerDone), true);
  assert.equal(isDeployJobOlderThan(newerDone, olderDone), false);
  assert.equal(shouldAdoptPeerFinishedJob({ candidate: newerDone, current: null, prePeerJob: olderDone }), true);
  assert.equal(shouldAdoptPeerFinishedJob({ candidate: olderDone, current: newerDone }), false);
  assert.equal(shouldAdoptPeerFinishedJob({ candidate: olderDone, current: null, prePeerJob: olderDone }), false);

  const badResp = describeDeployFailure({ code: "BAD_RESPONSE", error: "bad json" });
  assert.equal(badResp.title, "Could not read the server's reply");
  assert.equal(badResp.tone, "warn");
});

test("RESULT_UNKNOWN uses warn tone and avoids claiming failure, success, or cancellation", () => {
  const unknownJob = parseDeployJob({
    ...SAMPLE_JOB,
    phase: "failed",
    code: "RESULT_UNKNOWN",
    error: "could not save final job record",
    finishedAt: "2026-12-24T20:01:00.000Z",
  });
  assert.ok(unknownJob);

  const summary = buildDeployTopSummary({ job: unknownJob, requestError: null });
  assert.deepEqual(summary, {
    text: "Build ended, result unknown.",
    actionLabel: "Show details",
    tone: "warn",
  });

  const phaseText = describeDeployPhase("failed", { code: "RESULT_UNKNOWN" });
  assert.equal(phaseText, "Build ended, result unknown");

  const view = describeDeployFailure({ code: "RESULT_UNKNOWN", error: unknownJob.error });
  assert.equal(view.tone, "warn");
  assert.equal(view.title, "Build ended, result unknown");
  assert.equal(view.nextStep, "Its result could not be saved. Check the phone, or build again.");
  assert.deepEqual(view.missingItems, []);
  assert.equal(view.details, "could not save final job record");

  const spoken = buildDeployStatusAnnouncement(unknownJob, null);
  assert.equal(spoken, "Build ended, result unknown. Its result could not be saved. Check the phone, or build again.");

  const forbiddenOutcome = /\b(failed|succeeded|success|cancelled|canceled)\b/i;
  for (const text of [summary.text, phaseText, view.title, view.nextStep, spoken]) {
    assert.equal(forbiddenOutcome.test(text), false, `unexpected outcome claim in: ${text}`);
  }
});
