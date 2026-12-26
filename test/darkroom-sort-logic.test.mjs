import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LARGE_PROJECT_THRESHOLD,
  TEMPLATES_GROUP_ID,
  applySelectionClick,
  buildUndoEntry,
  clampSortCursor,
  classifySortStatus,
  collectRemovedPaths,
  computeSortMediaScale,
  computeVisibleWindow,
  countByFilter,
  dedupeAssets,
  defaultCollapsedGroups,
  emptySelection,
  filterSortEntries,
  formatSkippedWarning,
  groupEntriesByFolder,
  isTemplateOrGuide,
  loadCollapsedGroups,
  loadSortFitMode,
  pickDefaultSortFilter,
  popUndo,
  preloadSlice,
  pushUndo,
  saveCollapsedGroups,
  saveSortFitMode,
  splitFilenameForDisplay,
  toggleFolderSelection,
} from "../src/darkroomSortLogic.ts";
import { assembleBulkRedoBrief, assembleDeleteRequestBrief, deleteRequestTarget, resolveDarkroomTargets } from "../src/darkroomDispatch.ts";
import { fetchAllBoardAssets, formatBatchFailures, mutateBoardStatusBatch, unsortableReason } from "../src/darkroomClient.ts";
import { indexGeneratedMedia, indexMedia } from "../src/darkroomLogic.ts";

const proj = (path, extra = {}) => ({ ...indexMedia([path])[0], ...extra });
const gen = (path, extra = {}) => indexGeneratedMedia([{ source: "generated", path, name: path.split("/").pop(), ext: "png", size: 100, modifiedAt: "", ...extra }])[0];

test("selection ranges support click, ctrl/cmd toggle, shift range, and folder select-all", () => {
  const keys = ["a", "b", "c", "d", "e"];
  let s = emptySelection();
  s = applySelectionClick(s, keys, "b");
  assert.deepEqual([...s.selectedKeys], ["b"]);
  assert.equal(s.anchorKey, "b");

  // Ctrl-click adds without clearing
  s = applySelectionClick(s, keys, "d", { ctrlKey: true });
  assert.deepEqual([...s.selectedKeys].sort(), ["b", "d"]);
  assert.equal(s.anchorKey, "d");

  // Meta-click toggles off
  s = applySelectionClick(s, keys, "b", { metaKey: true });
  assert.deepEqual([...s.selectedKeys], ["d"]);

  // Shift-click forward from anchor b to d
  s = applySelectionClick(s, keys, "d", { shiftKey: true });
  assert.deepEqual([...s.selectedKeys].sort(), ["b", "c", "d"]);

  // Ctrl+shift adds another range preserving existing selection (anchor stays b)
  s = applySelectionClick(s, keys, "e", { shiftKey: true, ctrlKey: true });
  assert.deepEqual([...s.selectedKeys].sort(), ["b", "c", "d", "e"]);

  // Folder select-all selects remaining, then unselects all when already selected
  s = toggleFolderSelection(s, ["a", "b"]);
  assert.deepEqual([...s.selectedKeys].sort(), ["a", "b", "c", "d", "e"]);
  s = toggleFolderSelection(s, ["a", "b"]);
  assert.deepEqual([...s.selectedKeys].sort(), ["c", "d", "e"]);
});

test("template detection catches docs/ and *_template.png without catching normal art", () => {
  assert.equal(isTemplateOrGuide(proj("docs/art_sheet.png")), true);
  assert.equal(isTemplateOrGuide(proj("assets/docs/guide.png")), true);
  assert.equal(isTemplateOrGuide(proj("art/hero_template.png")), true);
  assert.equal(isTemplateOrGuide(proj("art/ui-template.webp")), true);
  assert.equal(isTemplateOrGuide(proj("art/templates/grid.png")), true);
  assert.equal(isTemplateOrGuide(proj("art/wireframes/hub.png")), true);
  assert.equal(isTemplateOrGuide(proj("art/layout_guide.png")), true);

  // Must NOT false-positive on normal character/art names
  assert.equal(isTemplateOrGuide(proj("art/alpha/guide_clerk.png")), false);
  assert.equal(isTemplateOrGuide(proj("art/characters/hero.png")), false);
  assert.equal(isTemplateOrGuide(proj("art/props/crate.png")), false);
});

test("dedupe folds exact content-hash copies and worktree copies, preferring canonical project files", () => {
  const hash = "abc123";
  const a = proj("art/hero.png", { size: 500, contentHash: hash });
  const b = proj("worktrees/myrepo/wt-a/art/hero.png", { size: 500, contentHash: hash });
  const c = gen("lane/unit/hero.png", { size: 500, contentHash: hash });
  const d = proj("worktrees/myrepo/wt-b/art/crate.png", { size: 222 });
  const e = proj("worktrees/myrepo/wt-c/art/crate.png", { size: 222 });
  const f = proj("art/unique.png", { size: 500, contentHash: "def456" });

  const deduped = dedupeAssets([b, c, a, d, e, f]);
  assert.equal(deduped.length, 3);
  const hero = deduped.find((x) => x.asset.name === "hero.png");
  assert.equal(hero.asset.path, "art/hero.png");
  assert.equal(hero.duplicateCount, 3);
  assert.equal(hero.copies.length, 3);

  const crate = deduped.find((x) => x.asset.name === "crate.png");
  assert.equal(crate.duplicateCount, 2);
  assert.equal(collectRemovedPaths([hero]).length, 3);
});

test("filters, counts, search, and folder grouping separate templates and respect verdicts", () => {
  const items = [
    gen("art/cast/alice.png"),
    gen("art/cast/bob.png", { verdict: "PASS" }),
    gen("art/props/lamp.png", { verdict: "REMOVED" }),
    gen("art/props/sign.png", { verdict: "REDO" }),
    proj("docs/overview.png"),
    proj("art/hero_template.png"),
  ];
  const verdicts = {
    "generated:art/cast/bob.png": "PASS",
    "generated:art/props/lamp.png": "REMOVED",
    "generated:art/props/sign.png": "REDO",
  };
  const deduped = dedupeAssets(items, verdicts);
  assert.deepEqual(countByFilter(deduped, verdicts), { review: 1, kept: 3, removed: 1, redo: 1, all: 6 });
  assert.equal(classifySortStatus(items[2], verdicts), "removed");
  assert.equal(classifySortStatus(items[3], verdicts), "redo");

  const redoOnly = filterSortEntries(deduped, verdicts, { filter: "redo" });
  assert.deepEqual(redoOnly.map((e) => e.asset.name), ["sign.png"]);

  const failureMsg = formatBatchFailures([{ source: "project", path: "art/missing.png", error: "file not found" }], 4);
  assert.match(failureMsg, /Updated 4/);
  assert.match(failureMsg, /missing\.png/);
  assert.equal(formatBatchFailures([]), "");

  const reviewOnly = filterSortEntries(deduped, verdicts, { filter: "review" });
  assert.deepEqual(reviewOnly.map((e) => e.asset.name), ["alice.png"]);

  const searchFolder = filterSortEntries(deduped, verdicts, { filter: "all", search: "templates" });
  assert.deepEqual(searchFolder.map((e) => e.asset.name).sort(), ["hero_template.png", "overview.png"]);

  const groups = groupEntriesByFolder(deduped, verdicts);
  assert.equal(groups.at(-1).id, TEMPLATES_GROUP_ID);
  assert.equal(groups.at(-1).template, true);
  assert.equal(groups.at(-1).count, 2);
});

test("large projects default to To review with all groups collapsed except the first, persisted per project", () => {
  const items = [
    ...Array.from({ length: 30 }, (_, i) => gen(`art/a/item_${i}.png`)),
    ...Array.from({ length: 35 }, (_, i) => gen(`art/b/item_${i}.png`)),
    proj("art/box_template.png"),
  ];
  const deduped = dedupeAssets(items);
  assert.ok(deduped.length >= LARGE_PROJECT_THRESHOLD);
  const counts = countByFilter(deduped, {});
  assert.equal(pickDefaultSortFilter(counts, deduped.length), "review");

  const groups = groupEntriesByFolder(deduped, {});
  const collapsed = defaultCollapsedGroups(groups, deduped.length);
  assert.equal(collapsed["art/a"], false);
  assert.equal(collapsed["art/b"], true);
  assert.equal(collapsed[TEMPLATES_GROUP_ID], true);

  // Small project keeps real groups open and templates collapsed
  const small = defaultCollapsedGroups(groups, 5);
  assert.equal(small["art/a"], false);
  assert.equal(small["art/b"], false);
  assert.equal(small[TEMPLATES_GROUP_ID], true);

  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  saveCollapsedGroups("proj-1", storage, { "art/b": false });
  assert.deepEqual(loadCollapsedGroups("proj-1", storage), { "art/b": false });
  assert.deepEqual(loadCollapsedGroups("proj-2", storage), {});
});

test("undo stack captures exact previous verdicts including null and expands duplicates", () => {
  const a1 = proj("art/hero.png", { size: 100, contentHash: "h1" });
  const a2 = proj("copy/hero.png", { size: 100, contentHash: "h1" });
  const b = gen("art/unit/npc.png", { verdict: "NEEDS_REVIEW" });
  const verdicts = { "generated:art/unit/npc.png": "NEEDS_REVIEW" };
  const deduped = dedupeAssets([a1, a2, b], verdicts);

  const entry = buildUndoEntry("Removed", deduped, verdicts, "REMOVED");
  assert.equal(entry.items.length, 3);
  assert.equal(entry.items.find((i) => i.asset.path === "art/hero.png").before, null);
  assert.equal(entry.items.find((i) => i.asset.path === "art/unit/npc.png").before, "NEEDS_REVIEW");

  let stack = [];
  for (let i = 0; i < 60; i++) stack = pushUndo(stack, { ...entry, id: String(i) }, 50);
  assert.equal(stack.length, 50);
  const { entry: popped, rest } = popUndo(stack);
  assert.equal(popped.id, "59");
  assert.equal(rest.length, 49);
});

test("cursor clamping, preload slice, and virtual window math handle 5,000 items", () => {
  assert.equal(clampSortCursor(5, 0), 0);
  assert.equal(clampSortCursor(10, 4), 3);
  assert.equal(clampSortCursor(-2, 4), 0);

  const list = [0, 1, 2, 3, 4, 5, 6, 7];
  assert.deepEqual(preloadSlice(list, 2, 3, 1), [1, 3, 4, 5]);
  assert.deepEqual(preloadSlice([], 0), []);

  const win = computeVisibleWindow({
    totalItems: 5000,
    containerWidth: 1200,
    scrollTop: 4000,
    viewportHeight: 800,
    minCardWidth: 172,
    rowHeight: 192,
    gap: 10,
    overscanRows: 2,
  });
  assert.ok(win.columns >= 5);
  assert.ok(win.endIndex - win.startIndex < 100, "only visible slice + overscan renders");
  assert.ok(win.totalHeight > 50_000);
  assert.equal(computeVisibleWindow({ totalItems: 0, containerWidth: 1200, scrollTop: 0, viewportHeight: 800 }).totalHeight, 0);
});

test("skipped folder warning names unreadable folders in plain words", () => {
  assert.equal(formatSkippedWarning([], false), "");
  const msg = formatSkippedWarning([{ source: "generated", folder: "art/huge", reason: "too deep" }], false);
  assert.match(msg, /art\/huge \(too deep\)/);
});

test("delete request brief targets Overlord, asks for branch, unused check, and normal review", () => {
  const lead = { id: "lead", title: "Overlord", status: "idle", labels: { team: "studio", role: "lead" } };
  const painter = { id: "painter", title: "Painter", status: "idle", labels: { team: "studio", role: "worker", profile: "Art Painter" } };
  const targets = resolveDarkroomTargets([painter, lead], { projectId: "studio" });
  assert.equal(deleteRequestTarget(targets)?.id, "lead");

  const text = assembleDeleteRequestBrief("Sample Game", ["art/old_b.png", "art/old_a.png", "art/old_a.png"]);
  assert.match(text, /remove 2 unused files from Sample Game/);
  assert.match(text, /new branch/);
  assert.match(text, /nothing in the code, scenes, manifests, or docs still uses/i);
  assert.match(text, /normal review/);
  assert.match(text, /- art\/old_a\.png\n- art\/old_b\.png/);
  assert.throws(() => assembleDeleteRequestBrief("Sample Game", []), /No files/);

  const redo = assembleBulkRedoBrief(["art/a.png", "art/b.png"], "Make lines darker");
  assert.match(redo, /redo 2 pictures/);
  assert.match(redo, /Make lines darker/);
});

test("mutateBoardStatusBatch preserves earlier chunk progress on later failure and never drops read-only/pruned copies", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  // 1. repo-scratch and pruned items are returned in failed with plain reasons
  const repoScratch = { ...indexGeneratedMedia([{ source: "repo-scratch", path: "shots/a.png", name: "a.png", ext: "png", size: 10, modifiedAt: "" }])[0] };
  const pruned = gen("lane/unit/gone.png", { pruned: true });
  const writable = gen("lane/unit/ok.png");
  assert.match(unsortableReason(repoScratch) ?? "", /read-only/i);
  assert.match(unsortableReason(pruned) ?? "", /deleted earlier/i);
  assert.equal(unsortableReason(writable), null);

  // buildUndoEntry also excludes non-writable copies so undo never pretends they changed
  const undoMixed = buildUndoEntry("Removed", dedupeAssets([repoScratch, pruned, writable]), {}, "REMOVED");
  assert.deepEqual(undoMixed.items.map((i) => i.asset.path), ["lane/unit/ok.png"]);

  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init.body));
    return {
      ok: true,
      async json() {
        return { ok: true, updatedCount: body.items ? body.items.length : 1 };
      },
    };
  };
  const mixedRes = await mutateBoardStatusBatch("/fixture/repo", [
    { asset: repoScratch, verdict: "REMOVED" },
    { asset: pruned, verdict: "REMOVED" },
    { asset: writable, verdict: "REMOVED" },
  ]);
  assert.equal(calls, 1);
  assert.equal(mixedRes.updatedCount, 1);
  assert.equal(mixedRes.failed.length, 2);
  assert.match(mixedRes.failed[0].error, /read-only/i);
  assert.match(mixedRes.failed[1].error, /deleted earlier/i);

  // 2. Across two 1,000-item chunks, failure on chunk 2 preserves chunk 1's updatedCount and marks chunk 2 failed
  const big = Array.from({ length: 1200 }, (_, i) => proj(`art/pic_${String(i).padStart(4, "0")}.png`));
  let chunkNo = 0;
  globalThis.fetch = async (_url, init) => {
    chunkNo++;
    const body = JSON.parse(String(init.body));
    if (chunkNo === 1) {
      return { ok: true, async json() { return { ok: true, updatedCount: body.items.length }; } };
    }
    return { ok: false, async json() { return { ok: false, error: "server exploded" }; } };
  };
  const partialRes = await mutateBoardStatusBatch("/fixture/repo", big.map((asset) => ({ asset, verdict: "REMOVED" })));
  assert.equal(chunkNo, 2);
  assert.equal(partialRes.updatedCount, 1000);
  assert.equal(partialRes.failed.length, 200);
  assert.equal(partialRes.failed[0].path, "art/pic_1000.png");
  assert.equal(partialRes.failed[0].error, "server exploded");
  assert.match(formatBatchFailures(partialRes.failed, partialRes.updatedCount), /Updated 1000\. Could not update 200/);

  // 3. Thrown fetch on chunk 2 also preserves chunk 1's updatedCount
  chunkNo = 0;
  globalThis.fetch = async (_url, init) => {
    chunkNo++;
    if (chunkNo === 1) {
      const body = JSON.parse(String(init.body));
      return { ok: true, async json() { return { ok: true, updatedCount: body.items.length }; } };
    }
    throw new Error("connection reset");
  };
  const throwRes = await mutateBoardStatusBatch("/fixture/repo", big.map((asset) => ({ asset, verdict: "PASS" })));
  assert.equal(throwRes.updatedCount, 1000);
  assert.equal(throwRes.failed.length, 200);
  assert.equal(throwRes.failed[0].error, "connection reset");
});

test("computeSortMediaScale scales small sprites to largest whole-number fit, caps at 16x, keeps large sheets contain, and remembers 1x/fit", () => {
  // 66x90 sprite in 1300x800 stage -> floor(min(1300/66=19.6, 800/90=8.88)) = 8x
  const small = computeSortMediaScale({ naturalWidth: 66, naturalHeight: 90, stageWidth: 1300, stageHeight: 800, fitMode: "fit" });
  assert.deepEqual(small, { width: 528, height: 720, scale: 8, contain: false, integerScaled: true });

  // Tiny 8x8 icon in huge stage -> capped at 16x
  const tiny = computeSortMediaScale({ naturalWidth: 8, naturalHeight: 8, stageWidth: 1800, stageHeight: 1200, fitMode: "fit" });
  assert.deepEqual(tiny, { width: 128, height: 128, scale: 16, contain: false, integerScaled: true });

  // Large contact sheet 2257x4718 in 1300x800 stage -> contain (non-integer downscale)
  const big = computeSortMediaScale({ naturalWidth: 2257, naturalHeight: 4718, stageWidth: 1300, stageHeight: 800, fitMode: "fit" });
  assert.equal(big.contain, true);
  assert.equal(big.integerScaled, false);
  assert.ok(big.scale < 1 && big.height <= 800 && big.width <= 1300);

  // 1x mode always returns natural dimensions
  const oneX = computeSortMediaScale({ naturalWidth: 66, naturalHeight: 90, stageWidth: 1300, stageHeight: 800, fitMode: "1x" });
  assert.deepEqual(oneX, { width: 66, height: 90, scale: 1, contain: false, integerScaled: false });

  // Persisted 1x / fit preference
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.equal(loadSortFitMode(storage), "fit");
  saveSortFitMode(storage, "1x");
  assert.equal(loadSortFitMode(storage), "1x");
  saveSortFitMode(storage, "fit");
  assert.equal(loadSortFitMode(storage), "fit");
});

test("DarkroomApiError with stateUnknown is never treated as a confirmed refusal and uses unknown message", async () => {
  const { DarkroomApiError, isConfirmedDarkroomRefusal, moveAssetToTrash, TRASH_UNKNOWN_MSG, MAX_TRASH_THUMB_BYTES } = await import("../src/darkroomClient.ts");
  assert.equal(MAX_TRASH_THUMB_BYTES, 5 * 1024 * 1024);
  assert.equal(isConfirmedDarkroomRefusal(new DarkroomApiError("refused", 403, "forbidden", false)), true);
  assert.equal(isConfirmedDarkroomRefusal(new DarkroomApiError("unknown", 403, "Unexpected file", true)), false);
  assert.equal(isConfirmedDarkroomRefusal(new DarkroomApiError("err", 500, "boom", true)), false);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: "Unexpected file inside trash entry.", stateUnknown: true }), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });
  try {
    await assert.rejects(
      () => moveAssetToTrash("/fixture/repo", "project", "art/a.png"),
      (err) => {
        assert.ok(err instanceof DarkroomApiError);
        assert.equal(err.stateUnknown, true);
        assert.equal(isConfirmedDarkroomRefusal(err), false);
        assert.equal(err.message, TRASH_UNKNOWN_MSG);
        return true;
      },
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("M1: fetchAllBoardAssets restarts and deduplicates on listVersion change, sets truncated on retry exhaustion and MAX_PAGES", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const makeItem = (name) => ({
    source: "generated",
    path: `art/unit/${name}.png`,
    name: `${name}.png`,
    ext: "png",
    size: 10,
    modifiedAt: "2026-01-01T00:00:00.000Z",
  });

  // 1. Mid-paging listVersion change restarts from offset 0 and returns deduplicated snapshot v2
  const calls = [];
  let phase = 0;
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url), "http://x");
    const offset = Number(parsed.searchParams.get("offset"));
    calls.push(offset);
    let payload;
    if (phase === 0 && offset === 0) {
      phase = 1;
      payload = { items: [makeItem("old_a")], total: 2, offset: 0, limit: 1000, hasMore: true, nextOffset: 1000, counts: { generated: 2, scratch: 0, repoScratch: 0 }, verdicts: { "generated:art/unit/old_a.png": "PASS" }, listVersion: "v1", truncated: false, skippedFolders: [] };
    } else if (phase === 1 && offset === 1000) {
      phase = 2;
      payload = { items: [makeItem("v2_b")], total: 2, offset: 1000, limit: 1000, hasMore: false, nextOffset: null, counts: { generated: 2, scratch: 0, repoScratch: 0 }, verdicts: {}, listVersion: "v2", truncated: false, skippedFolders: [] };
    } else if (offset === 0) {
      payload = { items: [makeItem("v2_a"), makeItem("v2_a")], total: 2, offset: 0, limit: 1000, hasMore: true, nextOffset: 1000, counts: { generated: 2, scratch: 0, repoScratch: 0 }, verdicts: { "generated:art/unit/v2_a.png": "REDO" }, listVersion: "v2", truncated: false, skippedFolders: [] };
    } else {
      payload = { items: [makeItem("v2_b")], total: 2, offset: 1000, limit: 1000, hasMore: false, nextOffset: null, counts: { generated: 2, scratch: 0, repoScratch: 0 }, verdicts: {}, listVersion: "v2", truncated: false, skippedFolders: [] };
    }
    return { ok: true, async json() { return payload; } };
  };
  const restarted = await fetchAllBoardAssets("/fixture/repo", new AbortController().signal);
  assert.deepEqual(calls, [0, 1000, 0, 1000]);
  assert.equal(restarted.truncated, false);
  assert.equal(restarted.listVersion, "v2");
  assert.deepEqual(restarted.items.map((i) => i.name), ["v2_a.png", "v2_b.png"]);
  assert.deepEqual(restarted.verdicts, { "generated:art/unit/v2_a.png": "REDO" });

  // 2. Persistent version churn exhausts retries and surfaces truncated: true honestly
  let seq = 0;
  let churnCalls = 0;
  globalThis.fetch = async (url) => {
    churnCalls++;
    const offset = Number(new URL(String(url), "http://x").searchParams.get("offset"));
    const v = `v${++seq}`;
    return {
      ok: true,
      async json() {
        return {
          items: [makeItem(`item_${seq}`)],
          total: 2000,
          offset,
          limit: 1000,
          hasMore: true,
          nextOffset: offset + 1000,
          counts: { generated: 2000, scratch: 0, repoScratch: 0 },
          verdicts: {},
          listVersion: v,
          truncated: false,
          skippedFolders: [],
        };
      },
    };
  };
  const exhausted = await fetchAllBoardAssets("/fixture/repo", new AbortController().signal);
  assert.equal(exhausted.truncated, true);
  assert.equal(churnCalls, 6); // 3 attempts x 2 pages each (mismatch detected on page 2)

  // 3. Hitting MAX_PAGES (200) with hasMore: true sets truncated: true
  let pageHits = 0;
  globalThis.fetch = async (url) => {
    pageHits++;
    const offset = Number(new URL(String(url), "http://x").searchParams.get("offset"));
    return {
      ok: true,
      async json() {
        return {
          items: [makeItem(`p_${pageHits}`)],
          total: 250_000,
          offset,
          limit: 1000,
          hasMore: true,
          nextOffset: offset + 1000,
          counts: { generated: 250_000, scratch: 0, repoScratch: 0 },
          verdicts: {},
          listVersion: "stable-big",
          truncated: false,
          skippedFolders: [],
        };
      },
    };
  };
  const capped = await fetchAllBoardAssets("/fixture/repo", new AbortController().signal);
  assert.equal(pageHits, 200);
  assert.equal(capped.truncated, true);
  assert.equal(capped.items.length, 200);

  // 4. Exactly MAX_PAGES (200) pages where the 200th has hasMore: false stays truncated: false
  let exactHits = 0;
  globalThis.fetch = async (url) => {
    exactHits++;
    const offset = Number(new URL(String(url), "http://x").searchParams.get("offset"));
    const hasMore = exactHits < 200;
    return {
      ok: true,
      async json() {
        return {
          items: [makeItem(`e_${exactHits}`)],
          total: 200,
          offset,
          limit: 1000,
          hasMore,
          nextOffset: hasMore ? offset + 1000 : null,
          counts: { generated: 200, scratch: 0, repoScratch: 0 },
          verdicts: {},
          listVersion: "exact-200",
          truncated: false,
          skippedFolders: [],
        };
      },
    };
  };
  const exact = await fetchAllBoardAssets("/fixture/repo", new AbortController().signal);
  assert.equal(exactHits, 200);
  assert.equal(exact.truncated, false);
});

test("L1: buildUndoEntry preserves legacy WIP, APPROVED, and FAIL verdicts (uppercased)", () => {
  const w = gen("art/legacy/w.png", { verdict: "wip" });
  const a = gen("art/legacy/a.png", { verdict: "APPROVED" });
  const f = gen("art/legacy/f.png", { verdict: "FAIL" });
  const entry = buildUndoEntry("Removed", dedupeAssets([w, a, f]), {}, "REMOVED");
  assert.equal(entry.items.find((i) => i.asset.path === "art/legacy/w.png").before, "WIP");
  assert.equal(entry.items.find((i) => i.asset.path === "art/legacy/a.png").before, "APPROVED");
  assert.equal(entry.items.find((i) => i.asset.path === "art/legacy/f.png").before, "FAIL");
});

test("L3: mutateBoardStatusBatch resolves >300-char failing paths by index so client rollback matches exact full key", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const longDir = Array.from({ length: 12 }, (_, i) => `nested_folder_${String(i).padStart(2, "0")}_segment`).join("/");
  const longPath = `${longDir}/deep_sprite_final.png`;
  assert.ok(longPath.length > 300);

  const okAsset = proj("art/ok.png");
  const longAsset = proj(longPath);

  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return {
        ok: true,
        updatedCount: 1,
        failed: [{ index: 1, source: "project", path: longPath.slice(0, 300), error: "file not found" }],
      };
    },
  });

  const res = await mutateBoardStatusBatch("/fixture/repo", [
    { asset: okAsset, verdict: "PASS" },
    { asset: longAsset, verdict: "REMOVED" },
  ]);
  assert.equal(res.updatedCount, 1);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].source, "project");
  assert.equal(res.failed[0].path, longPath);
  const failedKeys = new Set(res.failed.map((f) => `${f.source}:${f.path}`));
  assert.equal(failedKeys.has(`project:${longPath}`), true);
  assert.equal(failedKeys.has("project:art/ok.png"), false);
  assert.match(formatBatchFailures(res.failed, res.updatedCount), /deep_sprite_final\.png/);
});

test("splitFilenameForDisplay keeps short names whole and protects distinguishing suffixes for long names", () => {
  assert.deepEqual(splitFilenameForDisplay(""), { head: "", tail: "" });
  assert.deepEqual(splitFilenameForDisplay("piece_0001.png"), { head: "piece_0001.png", tail: "" });
  assert.deepEqual(splitFilenameForDisplay("box_template.png"), { head: "box_template.png", tail: "" });

  const scav0 = "AI_gemini_2026-10-31_sprite_armored_scav_f0.png";
  const scav1 = "AI_gemini_2026-10-31_sprite_armored_scav_f1.png";
  const mage0 = "AI_gemini_2026-10-31_sprite_armored_mage_f0.png";
  assert.deepEqual(splitFilenameForDisplay(scav0), { head: "AI_gemini_2026-10-31_sprite_armored", tail: "_scav_f0.png" });
  assert.deepEqual(splitFilenameForDisplay(scav1), { head: "AI_gemini_2026-10-31_sprite_armored", tail: "_scav_f1.png" });
  assert.deepEqual(splitFilenameForDisplay(mage0), { head: "AI_gemini_2026-10-31_sprite_armored", tail: "_mage_f0.png" });

  const longVer = "AI_gemini_2026-10-31_sprite_armored_scav_idle_frame_003_v2.png";
  const verParts = splitFilenameForDisplay(longVer);
  assert.equal(verParts.head + verParts.tail, longVer);
  assert.equal(verParts.tail, "_003_v2.png");

  const noSep = "longnamewithnoseparatorsatallvariant2.png";
  const noSepParts = splitFilenameForDisplay(noSep);
  assert.equal(noSepParts.head + noSepParts.tail, noSep);
  assert.ok(noSepParts.tail.endsWith("variant2.png"));
});
