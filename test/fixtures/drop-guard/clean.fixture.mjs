// idea-3462 fixture: a normal file with a nested test, a suite and a skip. The guard must not flag it.
import test, { describe, it } from "node:test";
test("a", async (t) => { await t.test("n1", () => {}); });
describe("s", () => { it("x", () => {}); it.skip("y", () => {}); });
