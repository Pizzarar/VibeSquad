// idea-3462 fixture: 4 tests defined, the third calls process.exit(0): node exits 0 with only 2 of 4 reported.
import test from "node:test";
test("a", () => {}); test("b", () => {});
test("c", () => { setTimeout(() => process.exit(0), 20); return new Promise(() => {}); });
test("d", () => {});
