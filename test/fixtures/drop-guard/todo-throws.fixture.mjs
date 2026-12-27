// idea-3469: a throwing todo test is not a failure; its file must not land in failingFiles.
import test from "node:test";
test("todo throws", { todo: true }, () => { throw new Error("expected todo failure"); });
test("todo empty string throws", { todo: "" }, () => { throw new Error("expected todo failure"); });
test("t.todo empty string throws", (t) => { t.todo(""); throw new Error("expected todo failure"); });
test("ok", () => {});
