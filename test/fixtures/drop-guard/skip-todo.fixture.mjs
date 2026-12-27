// idea-3469 M1 fixture: skipped, todo (passing and throwing) and t.skip tests must not trip the drop guard.
import test, { describe, it } from "node:test";
test("skip opt", { skip: true }, () => {});
test("skip reason", { skip: "later" }, () => {});
test("todo ok", { todo: true }, () => {});
test("todo reason", { todo: "wip" }, () => {});
test("t.skip inside", (t) => { t.skip("not now"); });
test("t.todo inside", (t) => { t.todo("wip"); });
describe("suite", { skip: true }, () => { it("never runs", () => {}); });
test("real", () => {});
