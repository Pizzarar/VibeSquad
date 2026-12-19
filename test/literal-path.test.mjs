import test from "node:test";
import assert from "node:assert/strict";
import { actionAttrs, isAttachableRel, parseHrefLiteral, parseLiteral, parseTokenLiteral, platformOf } from "../src/literalPath.ts";

const P = "/repo/ws";
const W = "C:\\Users\\me\\ws";

test("platform follows the workspace: drive and UNC are Windows, everything else POSIX", () => {
  assert.equal(platformOf("/repo/ws"), "posix");
  assert.equal(platformOf("C:\\a"), "win");
  assert.equal(platformOf("c:/a"), "win");
  assert.equal(platformOf("\\\\srv\\share\\a"), "win");
});

test("POSIX: trailing/leading whitespace in names is data, relative and absolute", () => {
  assert.equal(parseLiteral("docs/notes.md ", P).rel, "docs/notes.md ");
  assert.equal(parseLiteral("/repo/ws/docs/notes.md ", P).rel, "docs/notes.md ");
  assert.equal(parseLiteral("/repo/ws/docs/ a.md", P).rel, "docs/ a.md");
  assert.equal(parseLiteral("/repo/ws/docs/notes.md ", P).name, "notes.md ");
  assert.notEqual(parseLiteral("/repo/ws/docs/notes.md ", P).rel, parseLiteral("/repo/ws/docs/notes.md", P).rel);
});

test("POSIX: a backslash is part of a name, never a separator: refused rather than mapped to another file", () => {
  assert.equal(parseLiteral("a\\b.md", P), null);
  assert.equal(parseLiteral("/repo/ws/a\\b.md", P), null);
  // distinct POSIX workspaces differing only by backslash/slash stay distinct
  assert.equal(parseLiteral("/teams/a/b/docs/notes.md", "/teams/a\\b"), null);
  assert.equal(parseLiteral("/teams/a\\b/docs/notes.md", "/teams/a\\b").rel, "docs/notes.md");
  assert.equal(parseTokenLiteral("docs\\a.md:3", P), null);
  assert.equal(parseHrefLiteral("file:///repo/ws/a%5Cb.md", P), null);
});

test("POSIX containment is exact: prefix siblings, case, dot segments and other-platform absolutes are outside", () => {
  assert.equal(parseLiteral("/repo/ws2/a.md", P), null);
  assert.equal(parseLiteral("/repo/WS/a.md", P), null);
  assert.equal(parseLiteral("/repo/ws/../x.md", P), null);
  assert.equal(parseLiteral("/repo/ws/./x.md", P), null);
  assert.equal(parseLiteral("C:\\repo\\ws\\a.md", P), null);
  assert.equal(parseLiteral("/repo/ws", P), null);
  assert.equal(parseLiteral("/repo/ws/dir/", P), null);
  assert.equal(parseLiteral("../a.md", P), null);
  assert.equal(parseLiteral("a//b.md", P), null);
  assert.equal(parseLiteral("./docs/a.md", P).rel, "docs/a.md");
  assert.equal(parseLiteral("/abs/a.md", "/").rel, "abs/a.md");
  assert.equal(parseLiteral("a\0b.md", P), null);
  assert.equal(parseLiteral("a.md", ""), null);
  assert.equal(parseLiteral("a.md", undefined), null);
});

test("Windows: drive paths are case-insensitive, either separator, contained, and relative paths use /", () => {
  assert.equal(parseLiteral("C:\\Users\\me\\ws\\docs\\a.md", W).rel, "docs/a.md");
  assert.equal(parseLiteral("c:/users/ME/ws/docs/a.md", W).rel, "docs/a.md");
  assert.equal(parseLiteral("docs\\a.md", W).rel, "docs/a.md");
  assert.equal(parseLiteral("C:\\Users\\me\\ws2\\a.md", W), null);
  assert.equal(parseLiteral("D:\\Users\\me\\ws\\a.md", W), null);
  assert.equal(parseLiteral("C:\\Users\\me\\ws\\..\\a.md", W), null);
  assert.equal(parseLiteral("/Users/me/ws/a.md", W), null);
  assert.equal(parseLiteral("D:a.md", W), null);
  assert.equal(parseLiteral("a.md:stream", W), null);
  assert.equal(parseLiteral("C:\\Users\\me\\ws\\notes.md ", W).rel, "notes.md "); // whitespace kept here too
  assert.equal(parseLiteral("C:\\Users\\me\\ws\\a.md", "C:\\Users\\me\\ws\\").rel, "a.md");
});

test("Windows UNC workspace", () => {
  const U = "\\\\srv\\share\\ws";
  assert.equal(parseLiteral("\\\\srv\\share\\ws\\docs\\a.md", U).rel, "docs/a.md");
  assert.equal(parseLiteral("\\\\SRV\\SHARE\\WS\\a.md", U).rel, "a.md");
  assert.equal(parseLiteral("\\\\srv\\share\\other\\a.md", U), null);
  assert.equal(parseLiteral("\\\\srv\\share\\ws\\a.md", P), null);
});

test("tokens drop only the display line suffix; hrefs decode once and keep %23/%3F in names", () => {
  assert.equal(parseTokenLiteral("src/a.ts:12", P).rel, "src/a.ts");
  assert.equal(parseTokenLiteral("src/a.ts#L12-L20", P).rel, "src/a.ts");
  assert.equal(parseHrefLiteral("file:///repo/ws/docs/a%20b.md", P).rel, "docs/a b.md");
  assert.equal(parseHrefLiteral("file:///repo/ws/docs/a%23b.md#frag", P).rel, "docs/a#b.md");
  assert.equal(parseHrefLiteral("file:///C:/Users/me/ws/a.md", W).rel, "a.md");
  assert.equal(parseHrefLiteral("C:\\Users\\me\\ws\\a.md", W).rel, "a.md");
  assert.equal(parseHrefLiteral("file://host/repo/ws/a.md", P), null);
  assert.equal(parseHrefLiteral("file:////srv/share/a.md", P), null);
  assert.equal(parseHrefLiteral("file:///repo/ws/%E0%A4%A", P), null);
});

test("attach eligibility and stamp attributes", () => {
  assert.equal(isAttachableRel("docs/a.md"), true);
  assert.equal(isAttachableRel("docs/a.TXT"), true);
  assert.equal(isAttachableRel("docs/a.ts"), false);
  assert.equal(isAttachableRel(".git/a.md"), false);
  assert.equal(isAttachableRel("docs/.hidden/a.md"), false);
  assert.deepEqual(actionAttrs(parseLiteral("a.md", P), P), { "data-vs-file": "a.md", "data-vs-cwd": P });
  assert.deepEqual(actionAttrs(null, P), {});
  assert.deepEqual(actionAttrs(parseLiteral("a.md", P), undefined), {});
});

// r2-2: the click and Download derive from the SAME typed literal path; URL decoding happens only for an href.
import { parseInlineCodePath, localLinkTarget, localPathTarget } from "../src/fileLinks.ts";
import { parseHrefLiteral as hrefLit, parseTokenLiteral as tokLit } from "../src/literalPath.ts";
import { setAgentCwd, repoPathFor } from "../src/attachments.ts";
test("r2-2: absolute inline code docs/a%20b.md is the literal percent file for the click AND Download (docs/a b.md is another file)", () => {
  const cwd = "/ws/repo";
  const click = parseInlineCodePath("/ws/repo/docs/a%20b.md:7", cwd);
  const dl = tokLit("/ws/repo/docs/a%20b.md:7", cwd);
  assert.deepEqual(click, { path: "docs/a%20b.md", line: 7, isDir: false });
  assert.equal(dl.rel, click.path);
  assert.equal(localPathTarget("/ws/repo/docs/a%20b.md", cwd).path, "docs/a%20b.md");
  // an md link href IS URL syntax: decoded once, identically for the click and the action
  const href = "file:///ws/repo/docs/a%20b.md";
  assert.equal(localLinkTarget(href, cwd).path, "docs/a b.md");
  assert.equal(hrefLit(href, cwd).rel, "docs/a b.md");
});
test("r2-2: legacy mappers no longer rewrite POSIX backslashes", () => {
  assert.equal(localPathTarget("/ws/repo/docs/a\\b.md", "/ws/repo").path, null);
  assert.equal(localLinkTarget("file:///ws/repo/docs/a%5Cb.md", "/ws/repo").path, null);
  assert.equal(parseInlineCodePath("/ws/repo/docs/a\\b.md", "/ws/repo"), null);
  setAgentCwd("px", "/ws/repo");
  assert.equal(repoPathFor("px", "docs/a\\b.md"), null);
  assert.equal(repoPathFor("px", "/ws/repo/docs/a%20b.md"), "docs/a%20b.md");
  // drive paths keep their Windows separators
  assert.equal(localPathTarget("C:\\Repo\\docs\\a.md", "C:\\Repo").path, "docs/a.md");
});

import { literalClickTarget, parseFileToken } from "../src/fileLinks.ts";
test("click target: POSIX literal backslash is refused, never rewritten to a separator", () => {
  const tgt0 = parseFileToken("docs/a\\b.md", { backticked: true });
  assert.ok(tgt0, "legacy parser would accept it");
  assert.deepEqual(literalClickTarget(tgt0, "docs/a\\b.md", "/ws/repo"), { tgt: null, lit: null });
  assert.deepEqual(literalClickTarget(tgt0, "docs/a\\b.md", undefined), { tgt: null, lit: null });
  const ok = parseFileToken("docs/a.md:3", { backticked: true });
  const r = literalClickTarget(ok, "docs/a.md:3", "/ws/repo");
  assert.equal(r.tgt.path, "docs/a.md"); assert.equal(r.tgt.line, 3); assert.equal(r.lit.rel, "docs/a.md");
  const w = parseFileToken("docs\\a.md", { backticked: true });
  assert.equal(literalClickTarget(w, "docs\\a.md", "C:\\repo").tgt.path, "docs/a.md"); // Windows workspace: separator
});

// r5: classification comes from the ORIGINAL token; Windows directories keep backslash separators
import { isBareNameToken } from "../src/fileLinks.ts";
test("r5: explicit tokens are never bare names", () => {
  for (const t of ["./Guide.md", ".\\Guide.md", "docs/Guide.md", "docs\\Guide.md", "../Guide.md"]) assert.equal(isBareNameToken(t), false, t);
  for (const t of ["Guide.md", "Guide.md:3"]) assert.equal(isBareNameToken(t), true, t);
  const tgt = parseInlineCodePath(".\\Guide.md", "/ws");
  assert.equal(tgt?.path, "Guide.md"); // legacy normalised form: why the original token must decide
  assert.deepEqual(literalClickTarget(tgt, ".\\Guide.md", "/ws"), { tgt: null, lit: null });
});
test("r5: Windows directory links with backslashes stay clickable, POSIX/no-workspace refuse", () => {
  const d = parseFileToken("docs\\", { backticked: true });
  assert.ok(d?.isDir);
  assert.equal(literalClickTarget(d, "docs\\", "C:/workspace/project").tgt?.path, "docs");
  assert.equal(literalClickTarget(d, "docs\\", "/workspace/project").tgt, null);
  assert.equal(literalClickTarget(d, "docs\\", undefined).tgt, null);
});

// r6: one table closes the class. A token the syntax parser would change is never a bare name (no lookup, no wrong file);
// the lookup name is the original spelling minus only the recognised line suffix.
import { bareNameOf, literalClickTarget as lct, parseInlineCodePath as pic, parseFileToken as pft } from "../src/fileLinks.ts";
test("r6: bare-name eligibility and lookup name come from the original token bytes (every normalisation class)", () => {
  const notBare = {
    "leading space": " Guide.md", "trailing space": "Guide.md ", "both spaces": " Guide.md ", "inner space": "Guide .md",
    tab: "\tGuide.md", nbsp: "\u00a0Guide.md", "space after suffix": " Guide.md:3 ", "dot slash": "./Guide.md", "dot backslash": ".\\Guide.md",
    "dotdot": "../Guide.md", backslash: "docs\\Guide.md", slash: "docs/Guide.md", "trailing slash": "Guide.md/", "trailing dot": "Guide.md.",
    "trailing comma": "Guide.md,", "trailing paren": "Guide.md)", "suffix then junk": "Guide.md:3x",
  };
  for (const [k, tok] of Object.entries(notBare)) {
    assert.equal(bareNameOf(tok), null, k);
    for (const cwd of ["/ws", undefined]) {
      const tgt = pic(tok, cwd);
      const r = lct(tgt, tok, cwd);
      assert.notEqual(r.tgt?.path, "docs/notes/Guide.md", k);
      if (/\s/.test(tok)) assert.equal(r.tgt, null, `${k}: whitespace is data, never trimmed into a path`);
    }
  }
  const legit = { "Guide.md": "Guide.md", "Guide.md:3": "Guide.md", "Guide.md:3:4": "Guide.md", "Guide.md#L3": "Guide.md", "guide.md": "guide.md", "Guide.md:3-5": "Guide.md" };
  for (const [tok, name] of Object.entries(legit)) assert.equal(bareNameOf(tok), name, tok);
  // Inline directory fallback: raw spelling too.
  for (const tok of [" docs/ ", "docs/ ", " docs/", "\tdocs/"]) {
    const d = pft(tok, { backticked: true });
    assert.equal(lct(d, tok, "/ws").tgt, null, JSON.stringify(tok));
  }
  assert.equal(lct(pft("docs/", { backticked: true }), "docs/", "/ws").tgt?.path, "docs");
});

// r7: a leading hyphen or dot is a single filename (indexed); ./ ../ and separators stay explicit; whitespace still refuses.
import { bareNameOf as bn7, lookupBareName as look7, _resetBareNames as reset7, invalidateBareNameMisses as inv7 } from "../src/fileLinks.ts";
test("r7: leading hyphen/dot names are bare names; classes from r6 stay refused", () => {
  const yes = { "-Guide.md": "-Guide.md", "-Guide.md:3": "-Guide.md", ".hidden.md": ".hidden.md", ".env.md#L2": ".env.md", "a-b.md": "a-b.md" };
  for (const [tok, name] of Object.entries(yes)) {
    assert.equal(bn7(tok), name, tok);
    assert.equal(pic(tok, "/ws")?.path, name, `parser leaves ${tok} unchanged`);
  }
  for (const tok of ["./-Guide.md", "../.hidden.md", " -Guide.md", "-Guide .md", "docs/-Guide.md", "-Guide.md,", ".\\-Guide.md"]) assert.equal(bn7(tok), null, tok);
});
test("r7: -Guide.md lookup: hit, miss and ambiguous answers (null) are applied through the index, not a root literal", async () => {
  const answers = { "-Hit.md": "docs/notes/-Hit.md", "-Miss.md": null, "-Amb.md": null };
  const seen = [];
  const fetcher = async (u) => { const n = new URL(u, "http://x").searchParams.get("name"); seen.push(n); return { json: async () => ({ ok: true, cwd: "/ws", path: answers[n] }) }; };
  reset7();
  for (const n of Object.keys(answers)) look7("a1", "/ws", n, fetcher);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen.sort(), ["-Amb.md", "-Hit.md", "-Miss.md"]);
  assert.equal(look7("a1", "/ws", "-Hit.md", fetcher), "docs/notes/-Hit.md");
  assert.equal(look7("a1", "/ws", "-Miss.md", fetcher), null);
  assert.equal(look7("a1", "/ws", "-Amb.md", fetcher), null);
  reset7(); void inv7;
});
