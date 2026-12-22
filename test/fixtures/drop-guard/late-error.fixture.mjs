// idea-3462 fixture (not in the suite glob): defines 3 tests, then throws an async error after they end.
import test from "node:test";
test("a", () => {}); test("b", () => {}); test("c", () => {});
setTimeout(() => { throw new Error("late boom"); }, 150);
