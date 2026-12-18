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
  assert.equal(parseLiteral("/abs/a.md", "/"), parseLiteral("/abs/a.md", "/") && parseLiteral("/abs/a.md", "/")); // root cwd does not throw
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
