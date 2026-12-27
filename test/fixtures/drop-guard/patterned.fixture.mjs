// idea-3469 M1 fixture: under --test-name-pattern, non-matching tests are filtered, not dropped.
import test from "node:test";
test("keep alpha", () => {});
test("keep beta", () => {});
test("other gamma", () => {});
test("other delta", () => {});
