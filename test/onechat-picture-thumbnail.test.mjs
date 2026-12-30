import assert from "node:assert/strict";
import test from "node:test";
import { withSavedReply } from "../server/context-chips.mjs";
import { rememberSent, sentImagesFor } from "../src/imageDrafts.ts";

const chips = "# Context chips (vibesquad, from vs records; capped 6000 chars)\n\n## Active work\n- none";

function rememberPicture(t, agentId, text) {
  rememberSent(agentId, text, [{ blob: new Blob(["picture"], { type: "image/png" }) }]);
  const urls = sentImagesFor(agentId, text);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /^blob:/);
  t.after(() => URL.revokeObjectURL(urls[0]));
  return urls;
}

test("a picture-only One Chat echo resolves its cached thumbnail", (t) => {
  const text = "(image)";
  const urls = rememberPicture(t, "rn-picture-only", text);
  assert.deepEqual(sentImagesFor("rn-picture-only", `${chips}\n\n${text}`), urls);
});

test("One Chat compares the entire caption after context chips and a quoted reply", (t) => {
  const agentId = "rn-picture-with-caption";
  const caption = "Compare these pictures\n\nHere is the first one";
  const urls = rememberPicture(t, agentId, caption);
  const context = withSavedReply(chips, { text: "Send me the pictures" });
  assert.deepEqual(sentImagesFor(agentId, `${context}\n\n${caption}`), urls);
  assert.deepEqual(sentImagesFor(agentId, `${context}\n\nDifferent caption\n\n${caption}`), []);
  assert.deepEqual(sentImagesFor(agentId, `Unrelated prefix\n\n${caption}`), []);
  assert.deepEqual(sentImagesFor("rn-other-lane", `${context}\n\n${caption}`), []);
  assert.deepEqual(sentImagesFor(agentId, undefined), []);
});
