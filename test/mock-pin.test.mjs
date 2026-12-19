import assert from "node:assert/strict";
import test from "node:test";
import { pinMockAsSpec, slugifyScreenId } from "../src/mockPin.ts";
import { validateWireframeSpec } from "../src/wireframeSpec.ts";
import { previousVersion, resolveSelected } from "../src/mockArtifactView.ts";

test("pin stub validates for ordinary, odd and missing titles", () => {
  for (const title of ["Settings Screen", "  ", null, undefined, "123 go!", "日本語", "---", "A".repeat(200), "Café — Menu"]) {
    const spec = pinMockAsSpec({ artifactId: "mock_abc123_aabbcc", version: 2, title });
    assert.deepEqual(validateWireframeSpec(spec), { ok: true, errors: [] }, String(title));
  }
  const s = pinMockAsSpec({ artifactId: "mock_abc123_aabbcc", version: 2, title: "Settings Screen" });
  assert.equal(s.screen, "settings-screen");
  assert.deepEqual(s.sourceFiles, ["mock:mock_abc123_aabbcc/v2"]);
});
test("slugifyScreenId", () => {
  assert.equal(slugifyScreenId("123 go"), "mock-123-go");
  assert.equal(slugifyScreenId("日本語"), "mock");
});
test("version helpers", () => {
  const vs = [{ version: 1 }, { version: 2 }, { version: 3 }];
  assert.equal(previousVersion(vs, 3), 2); assert.equal(previousVersion(vs, null), 2); assert.equal(previousVersion(vs, 1), null);
  assert.equal(resolveSelected(vs, 2).version, 2); assert.equal(resolveSelected(vs, 99).version, 3); assert.equal(resolveSelected([], 1), null);
});
test("untitled pin: slug derives from the same fallback title as root.text", () => {
  const s = pinMockAsSpec({ artifactId: "mock_abc123_aabbcc", title: " " });
  assert.equal(s.screen, slugifyScreenId(s.root.text));
  assert.notEqual(s.screen, "mock");
});
