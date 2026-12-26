import assert from "node:assert/strict";
import test from "node:test";
import { decodeOsc52Write } from "../src/terminalIo.ts";

test("OSC 52 decodes UTF-8 for clipboard, primary, default, and combined c/p selections", () => {
  const text = "\uFEFFcafé 日本語 🐈\n";
  const payload = Buffer.from(text).toString("base64");
  for (const selection of ["c", "p", "cp", "pc", "cs", "p0", ""]) {
    assert.equal(decodeOsc52Write(`${selection};${payload}`), text, selection);
  }
  assert.equal(decodeOsc52Write("c;"), "");
});

test("OSC 52 ignores clipboard read queries", () => {
  for (const selection of ["c", "p", "cp", "pc", ""]) {
    assert.equal(decodeOsc52Write(`${selection};?`), null, selection);
  }
});

test("OSC 52 rejects unsupported selections, malformed base64, and invalid UTF-8", () => {
  for (const data of ["c", "s;YQ==", "q;YQ==", "0;YQ==", "c\n;YQ==", "C;YQ==", "c;YQ==;YQ==", "c;!!!", "c;/w=="]) {
    assert.equal(decodeOsc52Write(data), null, data);
  }
});

test("OSC 52 enforces the 1 MiB decoded limit even when padding hides the difference", () => {
  const maxBytes = 1024 * 1024;
  const payload = (size) => Buffer.alloc(size, 97).toString("base64");
  const atLimit = payload(maxBytes);
  const overLimit = payload(maxBytes + 1);
  assert.equal(atLimit.length, overLimit.length);
  assert.equal(decodeOsc52Write(`c;${atLimit}`), "a".repeat(maxBytes));
  assert.equal(decodeOsc52Write(`c;${overLimit}`), null);
  assert.equal(decodeOsc52Write(`c;${payload(maxBytes + 3)}`), null);
});
