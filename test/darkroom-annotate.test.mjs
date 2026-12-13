import assert from "node:assert/strict";
import { test } from "node:test";
import {
  annotationCropRect, formatAnnotationMarkdown, naturalToScreen, normalizeDragBox, screenToNatural,
} from "../src/darkroomAnnotate.ts";

const image = { width: 240, height: 160 };
const box = { id: "box", number: 1, kind: "box", bbox: { x: 12.5, y: 0, width: 25, height: 14.4 }, note: "Brighten the edge.\nKeep the silhouette." };
const pin = { id: "pin", number: 2, kind: "pin", point: { x: 120, y: 80 }, note: "Fix highlight." };

test("converts client coordinates with stage offset, image layout, pan, zoom and DPR", () => {
  const layout = {
    stage: { left: 100, top: 30 },
    image: { x: 12, y: 3, width: 120, height: 80 },
    natural: image,
    transform: { x: -64, y: 27, scale: 1.75 },
  };
  const point = { x: 80, y: 52 };
  const css = { x: 127, y: 107.75 };
  assert.deepEqual(naturalToScreen(point, layout), css);
  for (const dpr of [1, 1.25, 2, 3]) {
    const screen = { x: css.x * dpr, y: css.y * dpr };
    assert.deepEqual(naturalToScreen(point, { ...layout, dpr }), screen);
    const natural = screenToNatural(screen, { ...layout, dpr });
    assert.ok(Math.abs(natural.x - point.x) < 1e-9);
    assert.ok(Math.abs(natural.y - point.y) < 1e-9);
  }
});

test("normalizes reverse drags, clamps both corners, and rejects a line or tiny drag", () => {
  const a = { x: 270, y: 180 };
  const b = { x: -5, y: 20 };
  const bounds = { x: 0, y: 20, width: 240, height: 140 };
  assert.deepEqual(normalizeDragBox(a, b, image), bounds);
  assert.deepEqual(normalizeDragBox(b, a, image), bounds);
  assert.equal(normalizeDragBox({ x: 10, y: 10 }, { x: 11, y: 11 }, image), undefined);
  assert.equal(normalizeDragBox(a, { x: 250, y: 0 }, image), undefined);
});

test("box crops cover fractional pixels and clamp context padding", () => {
  assert.deepEqual(annotationCropRect(box, image), { x: 12, y: 0, width: 26, height: 15 });
  assert.deepEqual(annotationCropRect(box, image, { padding: 5 }), { x: 7, y: 0, width: 36, height: 20 });
});

test("pin crops center a square where possible and keep it inside the image", () => {
  assert.deepEqual(annotationCropRect(pin, image), { x: 72, y: 32, width: 96, height: 96 });
  assert.deepEqual(annotationCropRect({ ...pin, point: { x: 239, y: 0 } }, image, { pinSize: 31 }),
    { x: 209, y: 0, width: 31, height: 31 });
  assert.deepEqual(annotationCropRect(pin, { width: 50, height: 20 }), { x: 30, y: 0, width: 20, height: 20 });
});

test("markdown contains asset dimensions, numbered geometry, and fix notes", () => {
  assert.equal(formatAnnotationMarkdown("art/frame.svg", image, [box, pin]), [
    "## Darkroom annotations",
    "**Asset:** art/frame.svg\n**Natural dimensions:** 240 × 160 px",
    "- **#1 Box** · bbox (x=12.5, y=0, width=25, height=14.4)\n  > Brighten the edge.\n  > Keep the silhouette.",
    "- **#2 Pin** · point (x=120, y=80)\n  > Fix highlight.",
  ].join("\n\n"));
});

test("adds generated source and manifest context to the send note", () => {
  const path = "lighttable/D4b/frame.png";
  const manifest = { source: "generated", unit: "D4b", lane: "lighttable", round: 2, kind: "cast",
    verdict: "PASS", promotedTo: "art/canon.png" };
  const markdown = formatAnnotationMarkdown(path, image, [box], manifest);
  for (const line of [`**Asset:** ${path}`, "**Source:** generated", "**Unit:** D4b", "**Lane:** lighttable",
    "**Round:** 2", "**Kind:** cast", "**Verdict:** PASS", "**PromotedTo:** art/canon.png"]) {
    assert.ok(markdown.split("\n").includes(line), line);
  }
  assert.match(markdown, /Brighten the edge/);
  assert.doesNotMatch(formatAnnotationMarkdown(path, image, [], { source: "scratch" }), /\*\*Round:/);
});
