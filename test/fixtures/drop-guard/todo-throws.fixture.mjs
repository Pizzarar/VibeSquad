// idea-3469: a throwing todo test is not a failure; its file must not land in failingFiles.
import test from "node:test";
test("todo throws", { todo: true }, () => { throw new Error("expected todo failure"); });
test("ok", () => {});
