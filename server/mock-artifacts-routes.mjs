// @Dra M3a: pure handlers over server/mock-artifacts.mjs (not wired into vibesquad-api.mjs yet; M3b mounts them).
// Each handler returns { status, body } and never throws. Also: riff prompt builder and extractHtml for seat replies.
import {
  MAX_MOCK_BYTES, MockArtifactError, addMockVersion, createMock, getMock, listMockVersions,
} from "./mock-artifacts.mjs";

const STATUS = {
  MOCK_NOT_FOUND: 404, MOCK_TOO_LARGE: 413, INVALID_CONTENT: 400, BINARY_CONTENT: 400, INVALID_TITLE: 400,
  INVALID_PROJECT: 400, INVALID_MOCK_ID: 400, INVALID_VERSION: 400, NOT_HTML: 422,
};
const ok = (body, status = 200) => ({ status, body });
const err = (e) => {
  if (e instanceof MockArtifactError) return { status: STATUS[e.code] ?? 400, body: { error: e.code, message: e.message } };
  return { status: 500, body: { error: "INTERNAL", message: String(e?.message ?? e) } };
};
async function guard(fn) { try { return await fn(); } catch (e) { return err(e); } }

export const createMockHandler = (project, { html, title, createdBy } = {}, options) =>
  guard(async () => ok(await createMock(project, html, { title: title ?? null, createdBy: createdBy ?? null }, options), 201));

export const addVersionHandler = (project, id, { html, title, createdBy } = {}, options) =>
  guard(async () => ok(await addMockVersion(project, id, html, { title: title ?? null, createdBy: createdBy ?? null }, options), 201));

export const listVersionsHandler = (project, id, options) =>
  guard(async () => {
    const versions = listMockVersions(project, id, options);
    return versions.length ? ok({ artifactId: id, versions }) : err(new MockArtifactError("MOCK_NOT_FOUND", "Unknown mock artifact"));
  });

/** version: undefined/null = latest; numeric strings accepted (query params). */
export const getMockHandler = (project, id, version, options) =>
  guard(async () => {
    let v = version;
    if (typeof v === "string" && v !== "") v = /^\d+$/.test(v) ? Number(v) : NaN;
    if (v === "") v = undefined;
    if (typeof v === "number" && !Number.isInteger(v)) return err(new MockArtifactError("INVALID_VERSION", "Version must be an integer"));
    const found = getMock(project, id, v, options);
    return found ? ok(found) : err(new MockArtifactError("MOCK_NOT_FOUND", "Unknown mock artifact or version"));
  });

const RULES = [
  "Reply with exactly ONE complete, self-contained single-file HTML document (<!doctype html> ... </html>) in one ```html fenced block.",
  "Inline all CSS and JS. No external network references: no http(s) URLs for scripts, styles, images, fonts or fetch/XHR; use inline SVG or data: URIs.",
  `Keep it under ${Math.round(MAX_MOCK_BYTES / 1024)} KB. No explanation outside the block.`,
];

/** Seat prompt for a riff (or first draft when currentHtml is empty). */
export function buildRiffPrompt({ spec = "", currentHtml = "", instruction = "" } = {}) {
  const parts = ["You are building a clickable HTML mock of a UI screen."];
  if (spec.trim()) parts.push("## Spec\n" + spec.trim());
  if (currentHtml.trim()) parts.push("## Current HTML\n```html\n" + currentHtml.trim() + "\n```");
  parts.push("## Instruction\n" + (instruction.trim() || (currentHtml.trim() ? "Refine the mock." : "Write the first version from the spec.")));
  parts.push("## Rules\n" + RULES.map(r => "- " + r).join("\n"));
  return parts.join("\n\n");
}

const looksHtml = s => /^\s*(<!doctype\s+html|<html[\s>])/i.test(s) || (/<\/?(html|body|div|main|section|head)[\s>]/i.test(s) && /<[a-z][^>]*>/i.test(s) && /<\/[a-z]+>/i.test(s));

/** Pull the HTML document out of a fenced block or a raw reply. Returns { ok, html } or { ok:false, error }. */
export function extractHtml(reply) {
  if (typeof reply !== "string" || !reply.trim()) return { ok: false, error: "NOT_HTML", message: "Empty reply" };
  const fences = [...reply.matchAll(/```([a-zA-Z]*)[^\n]*\n([\s\S]*?)```/g)];
  const htmlFence = fences.find(m => /^html?$/i.test(m[1]) && looksHtml(m[2]))
    ?? fences.find(m => m[1] === "" && looksHtml(m[2]));
  let html = htmlFence ? htmlFence[2] : null;
  if (html === null && !fences.length && looksHtml(reply)) {
    const start = reply.search(/<!doctype\s+html|<html[\s>]/i);
    const end = reply.search(/<\/html\s*>(?![\s\S]*<\/html)/i);
    html = start >= 0 ? reply.slice(start, end >= 0 ? reply.indexOf(">", end) + 1 : undefined) : reply;
  }
  if (html === null || !looksHtml(html)) return { ok: false, error: "NOT_HTML", message: "Reply contained no HTML document" };
  html = html.trim();
  if (Buffer.byteLength(html, "utf8") > MAX_MOCK_BYTES) return { ok: false, error: "MOCK_TOO_LARGE", message: "HTML exceeds mock size cap" };
  return { ok: true, html };
}
