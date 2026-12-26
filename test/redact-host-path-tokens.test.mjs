// idea-419: forwarded worker reports (watch completion pings, the lane-log [done] relay, auto-forwarded reports) redact host
// paths token by token. The idea-249 error-text redactor used to swap every path-bearing report line for
// "request failed (detail names a host path; see the server log)", so reviews lost most of their findings.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const { redactHostPathTokens, redactHostPaths, redactErrorSecrets } = await import("../server/redact-host-paths.mjs");

// A fake project root with a space (the real home dir is a root too, so the fixtures avoid it except where noted).
const ROOT = String.raw`C:\Users\Jo Smith\projects\Proj`;
const opts = { repoRoots: [ROOT] };
const r = (text, o = opts) => redactHostPathTokens(text, o);

const home = os.homedir();
/** Any absolute host path form the redactor must never let through. */
function leaks(text) {
  const t = String(text);
  return (
    /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/.test(t) ||
    /file:/i.test(t) ||
    /%3A|%5C|%2F(home|Users)/i.test(t) ||
    /\b(Smith|Ann|Lee|bob|Program Files|My App|secret)\b/.test(t) ||
    /%(LOCALAPPDATA|APPDATA|USERPROFILE)%/i.test(t) ||
    /(?<![\w.~-])\/(?:home|Users)\/[^/\s]/i.test(t) ||
    /(?<![\w.~-])\/(?:mnt\/)?[a-z]\/Users\//i.test(t) ||
    /\\\\[A-Za-z0-9]/.test(t) ||
    t.toLowerCase().includes(home.toLowerCase()) ||
    t.toLowerCase().includes(home.replaceAll("\\", "/").toLowerCase()) ||
    /jo smith|jo%20smith/i.test(t)
  );
}

test("idea-419: a review report keeps every line; only the path tokens change", () => {
  const report = [
    "PASS H/M/L 0/1/2 f2d9ca8",
    "",
    "## Findings",
    String.raw`- **Medium** [server/foo.ts:12](file:///C:/Users/Jo%20Smith/AppData/Local/VibeSquad/worktrees/Proj/unit-x/server/foo.ts#L12): null deref when the lane has no lead.`,
    String.raw`- **Low** ` + "`" + String.raw`C:\Users\Jo Smith\projects\Proj\server\a.mjs:40` + "`" + ": the retry never backs off.",
    String.raw`- **Low** the log at C:\Users\Jo Smith\AppData\Local\VibeSquad\runner\agents\rn-1.jsonl shows the race.`,
    "Ran `npx tsx --test plugin/coordination-e2e.test.ts` from /c/Users/Jo Smith/projects/Proj: 41/41 pass.",
    "Live-Needs: server-restart",
  ].join("\n");
  const out = r(report);
  assert.equal(leaks(out), false, out);
  assert.doesNotMatch(out, /request failed|detail names a host path/);
  const lines = out.split("\n");
  assert.equal(lines.length, 8);
  assert.equal(lines[0], "PASS H/M/L 0/1/2 f2d9ca8");
  assert.equal(lines[2], "## Findings");
  assert.equal(lines[3], "- **Medium** [server/foo.ts:12](server/foo.ts#L12): null deref when the lane has no lead.");
  assert.equal(lines[4], "- **Low** `server/a.mjs:40`: the retry never backs off.");
  assert.equal(lines[5], "- **Low** the log at <host-path> shows the race.");
  assert.equal(lines[6], "Ran `npx tsx --test plugin/coordination-e2e.test.ts` from <repo-root>: 41/41 pass.");
  assert.equal(lines[7], "Live-Needs: server-restart");
});

test("idea-419: file:// markdown links into a worktree become repo-relative links", () => {
  const md = String.raw`See [vs.mjs](file:///C:/Users/Jo%20Smith/AppData/Local/VibeSquad/worktrees/VibeSquad/unit-redact-tokens/cli/vs.mjs:88) and [the dir](file:///C:/Users/Jo%20Smith/AppData/Local/VibeSquad/worktrees/VibeSquad/unit-redact-tokens).`;
  const out = r(md);
  assert.equal(out, "See [vs.mjs](cli/vs.mjs:88) and [the dir](<worktree:unit-redact-tokens>).");
  assert.equal(leaks(out), false);
});

test("idea-419: Windows, POSIX, Git-Bash, WSL, UNC, env-var and JSON-escaped paths are all swapped; punctuation stays", () => {
  const cases = [
    [String.raw`also D:\work\hidden\file.txt, then stop.`, "also <host-path>, then stop."],
    [String.raw`see D:/work/hidden/file.txt for more`, "see <host-path> for more"],
    ["posix /home/alice/src/x.js and /Users/alice/z.md here", "posix <host-path> and <host-path> here"],
    ["file:///home/alice/x.txt", "<host-path>"],
    ["git-bash /c/Users/Jo Smith/projects/Proj/test/a.test.mjs ok", "git-bash test/a.test.mjs ok"],
    ["wsl /mnt/c/Users/Jo Smith/projects/Proj/README.md ok", "wsl README.md ok"],
    [String.raw`share \\nas\share\stuff.txt ok`, "share <host-path> ok"],
    [String.raw`%LOCALAPPDATA%\VibeSquad\worktrees\VibeSquad\unit-y\cli\vs.mjs and %LOCALAPPDATA%\VibeSquad\runner`, "cli/vs.mjs and <host-path>"],
    [String.raw`json {"cwd":"C:\\Users\\Jo Smith\\projects\\Proj\\server"}`, String.raw`json {"cwd":"server"}`],
    [String.raw`root C:\Users\Jo Smith\projects\Proj done`, "root <repo-root> done"],
    ["upper C:/USERS/jo smith/Projects/proj/src/App.tsx", "upper src/App.tsx"],
  ];
  for (const [input, want] of cases) {
    const out = r(input);
    assert.equal(out, want, input);
    assert.equal(leaks(out), false, `${input} -> ${out}`);
  }
});

test("idea-419 R2: percent-encoded file:// URLs, file://host/ and encoded bare paths are swapped (review High 1)", () => {
  const cases = [
    ["[a](file:///C%3A/Users/Jo%20Smith/projects/Proj/src/a.ts#L9) x", "[a](src/a.ts#L9) x"],
    ["[w](file:///C%3A%5CUsers%5CAnn%20Lee%5CAppData%5CLocal%5CVibeSquad%5Cworktrees%5CVibeSquad%5Cunit-q%5Ccli%5Cvs.mjs) x", "[w](cli/vs.mjs) x"],
    ["[s](file:///C%3A%5CUsers%5Cbob%5Csecret.txt) x", "[s](<host-path>) x"],
    ["[n](file://nas/share/secret.md) and FILE://nas/share/secret.md", "[n](<host-path>) and <host-path>"],
    ["link file:%2F%2F%2FD%3A%2Fwork%2Fsecret ok", "link <host-path> ok"],
    ["bare C%3A%5CUsers%5Cbob%5Cx.txt and D%3A%2Fwork%2Fsecret ok", "bare <host-path> and <host-path> ok"],
    ["unc %5C%5Cnas%5Cshare%5Csecret ok; posix %2Fhome%2Fbob%2Fx ok", "unc <host-path> ok; posix <host-path> ok"],
  ];
  for (const [input, want] of cases) {
    const out = r(input);
    assert.equal(out, want, input);
    assert.equal(leaks(out), false, `${input} -> ${out}`);
  }
});

test("idea-419 R2: multi-space and spaced forward-slash paths outside the repo roots are swapped whole (review High 2)", () => {
  const cases = [
    [String.raw`log C:\Users\Ann  Lee\docs\x.txt ok`, "log <host-path> ok"],
    ["log C:/Users/Ann  Lee/docs/x.txt ok", "log <host-path> ok"],
    ["run C:/Program Files/My App/bin/x.exe ok", "run <host-path> ok"],
    ["see D:/Users/Ann Lee/x.md, done", "see <host-path>, done"],
    ["posix /home/ann lee/notes/x.txt ok", "posix <host-path> ok"],
    ["mac /Users/Ann Lee/Library/x.plist ok", "mac <host-path> ok"],
    [String.raw`tab C:\Users\Ann   Lee\x and more`, "tab <host-path> and more"],
  ];
  for (const [input, want] of cases) {
    const out = r(input);
    assert.equal(out, want, input);
    assert.equal(leaks(out), false, `${input} -> ${out}`);
  }
  // What ends the token: sentence punctuation, a digit-led word, a word with no separator.
  assert.equal(r("Ran from D:/x/Proj: 41/41 pass"), "Ran from <host-path>: 41/41 pass");
  assert.equal(r(String.raw`at D:\x\y.ts 3/4 tests`), "at <host-path> 3/4 tests");
  assert.equal(r("at D:/x/y.ts and https://github.com/a/b ok"), "at <host-path> and https://github.com/a/b ok");
});

test("idea-419: text without a host path is returned unchanged", () => {
  const keep = [
    "https://github.com/Pizzarar/VibeSquad/blob/master/server/x.ts#L10 and http://localhost:6767/__vibesquad/status",
    "docs/Users/guide.md, src/home/page.tsx, a/b/c, and/or, w/ tests, 0/1/2, H/M/L, 3:2 ratio",
    "`vs status rn-1debc446477c` -- `npm test -- --queue` ~/notes.md ./server/x.mjs",
    "Live-Needs: build, frontend-reload",
    "",
  ];
  for (const t of keep) assert.equal(r(t), t);
  assert.equal(r(keep.join("\r\n")), keep.join("\r\n"), "line endings are kept");
});

test("idea-419: the real home dir is redacted; a repo root at or above home does not make home paths relative", () => {
  const under = path.join(home, "AppData", "Local", "secret", "x.txt");
  assert.equal(r(`log ${under} here`, { repoRoots: [home] }), "log <host-path> here");
  assert.equal(r(`log ${under} here`, { repoRoots: [path.dirname(home)] }), "log <host-path> here");
  const out = r(`file:///${under.replaceAll("\\", "/")} and \`${under}\``, { repoRoots: [] });
  assert.equal(leaks(out), false, out);
});

test("idea-419: the error-text behaviour for API errors is unchanged (head kept, the rest cut)", () => {
  const out = redactHostPaths({ error: String.raw`could not retire the old lead: EPERM, open 'C:\Users\Jo Smith\runner\agents.json'` });
  assert.equal(out.error, "could not retire the old lead (detail names a host path; see the server log)");
  assert.equal(redactHostPaths({ note: String.raw`C:\x\y failed` }).note, "request failed (detail names a host path; see the server log)");
});

test("w26-redaction-lows item 8: redactErrorSecrets masks JSON keys, prefixed env names, URL credentials, github_pat_, Authorization: token, and stays linear on BEGIN floods", () => {
  assert.equal(typeof redactErrorSecrets, "function", "redactErrorSecrets must be exported");
  const tok = (...parts) => parts.join("");
  const patTok = tok("github_pat", "_11FAKEPATTOKEN1234567890");
  const ghpTok = tok("ghp", "_FakeAuthTok1234567890");
  const urlCreds = tok("https", "://user:", "FakeUrlPass99", "@example.com/repo.git");
  const mustMask = [
    ["JSON password", '{"password":"FakeHunter2"}', "FakeHunter2"],
    ["JSON camelCase apiKey", '{"apiKey": "FakeApiKey99"}', "FakeApiKey99"],
    ["prefixed env GITHUB_TOKEN", "GITHUB_TOKEN=FakeGhTok123456", "FakeGhTok123456"],
    ["client_secret=", "client_secret=FakeClientSec99", "FakeClientSec99"],
    ["x-api-key header", "x-api-key: FakeHeaderKey99", "FakeHeaderKey99"],
    ["URL credentials", urlCreds, "FakeUrlPass99"],
    ["github_pat_ token", `auth failed for ${patTok}`, patTok],
    ["Authorization: token", `Authorization: token ${ghpTok}`, ghpTok],
    ["arrow => separator", "'password' => 'FakeArrowPw99'", "FakeArrowPw99"],
    ["arrow U+21D2 separator", "password \u21d2 FakeUnicodePw99", "FakeUnicodePw99"],
  ];
  for (const [label, input, leaked] of mustMask) {
    const out = redactErrorSecrets(input);
    assert.ok(!out.includes(leaked), `${label} leaked "${leaked}" in: ${out}`);
    assert.ok(out.includes("[REDACTED]"), `${label} missing [REDACTED] marker in: ${out}`);
  }

  // Benign reason codes and counts stay readable.
  assert.equal(redactErrorSecrets("(code: OPEN_FINDINGS)"), "(code: OPEN_FINDINGS)");
  assert.equal(redactErrorSecrets("max_tokens: 4096"), "max_tokens: 4096");

  // Linear time on unclosed BEGIN flood (124 KB vs 496 KB).
  const pemBeginWord = ["BEGIN", "PRIVATE KEY"].join(" ");
  const unit = ["-----", pemBeginWord, "----- "].join("");
  const small = unit.repeat(4_500); // ~126 KB
  const large = unit.repeat(18_000); // ~504 KB (4x)
  const t0 = performance.now();
  const outSmall = redactErrorSecrets(small);
  const msSmall = performance.now() - t0;
  const t1 = performance.now();
  const outLarge = redactErrorSecrets(large);
  const msLarge = performance.now() - t1;
  assert.ok(!outSmall.includes("BEGIN PRIVATE KEY") && !outLarge.includes("BEGIN PRIVATE KEY"));
  assert.ok(msLarge < 250, `504 KB BEGIN flood took ${msLarge.toFixed(1)}ms (126 KB took ${msSmall.toFixed(1)}ms)`);
});
