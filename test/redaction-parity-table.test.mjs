// Permanent regression & parity table test for secret redaction across all three callers:
// redactStderr (runner/provider-errors.mjs), redactRosterText (server/backend/runner-backend.mjs),
// and redactErrorSecrets (server/redact-host-paths.mjs).
// Locks in ef5a36fd1 parity, solid-w23-lane-wakes (e83a9c94f) parity for redactErrorSecrets,
// and Solid270 findings H1, M1, M2, M3, L1, L3, L4. Fake secrets only.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { redactSecrets } from "../runner/redact-secrets.mjs";
import { maskCommandSecrets } from "../runner/mask-cmd.mjs";
import { formatStderrTail, redactStderr } from "../runner/provider-errors.mjs";
import { redactRosterText } from "../server/backend/runner-backend.mjs";
import { redactErrorSecrets, redactHostPathTokens } from "../server/redact-host-paths.mjs";

// [label, input, secretFragment|null, callersMask]
// callersMask: 3-char string for [stderr, roster, errSecrets]:
//   'H' = must hide secretFragment (fixed expected invariant)
//   'K' = must keep input verbatim (readability)
//   '-' = known pre-existing leak/overmask not enforced by this invariant
const tok = (...parts) => parts.join("");
const pemMarker = (dashes, kind, label = "PRIVATE KEY") => tok(dashes, kind, " ", label, dashes);
const B_BEARER = tok("Bear", "er ");
const B_BASIC = tok("Bas", "ic ");
const URL_HTTPS = tok("htt", "ps://");
const CASES = [
  // H1: shell-style assignments whose name contains TOKEN/KEY/SECRET/PASSWORD/PASS anywhere
  ["env PGPASSWORD", "PGPASSWORD=Hx9fakePw77 psql -h db", "Hx9fakePw77", "HHH"],
  ["env DB_PASS", "DB_PASS=Hx9fakePw77 ./run", "Hx9fakePw77", "HHH"],
  ["env GHTOKEN", "GHTOKEN=Qz8fakeTok55 gh", "Qz8fakeTok55", "HHH"],
  ["env SECRET_KEY_BASE", "SECRET_KEY_BASE=Qz8fakeTok55aa rails", "Qz8fakeTok55aa", "HHH"],
  ["env GITHUB_TOKEN_V2", "GITHUB_TOKEN_V2=Qz8fakeTok55 x", "Qz8fakeTok55", "HHH"],
  ["env TOKENS", "MY_TOKENS=Qz8fakeTok55 x", "Qz8fakeTok55", "HHH"],
  ["env AUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN=Qz8fakeTok55 x", "Qz8fakeTok55", "HHH"],
  ["env API_KEY_ID", "AWS_ACCESS_KEY_ID=Qz8fakeTok55 x", "Qz8fakeTok55", "HHH"],
  ["env SECRETKEY caps", "AWS_SECRETKEY=Qz8fakeTok55 x", "Qz8fakeTok55", "HHH"],
  ["env lower apikey", "openai_apikey=Qz8fakeTok55 x", "Qz8fakeTok55", "HHH"],
  ["env UPPER_SNAKE value", "API_TOKEN=FAKE_TOKEN_VALUE_XYZ", "FAKE_TOKEN_VALUE_XYZ", "HHH"],
  ["env all-caps value", "API_KEY=ABCDEFGHIJKLMNOPQRST", "ABCDEFGHIJKLMNOPQRST", "HHH"],
  ["env lower word value", "password=hunterfake", "hunterfake", "HHH"],
  ["colon caps long", "api_key: ABCDEFGHIJKLMNOPQRSTUVWX", "ABCDEFGHIJKLMNOPQRSTUVWX", "HHH"],
  // M1: capitals and ratio exceptions only apply to `code`, never pass/pwd/auth/sig/sid or prose phrases
  ["pass caps", "pass=ABCD_EFGH", "ABCD_EFGH", "-HH"],
  ["pwd caps", "pwd: HUNTERFAKE", "HUNTERFAKE", "-HH"],
  ["ratio-like pass", "pass=123/456", "123/456", "-HH"],
  ["ratio-like pass colon", "pass: 123/456", "123/456", "-HH"],
  ["ratio-like code", "code=12/34", null, "KKK"],
  ["prose pw is caps", "the password is HUNTER_FAKE.", "HUNTER_FAKE", "-HH"],
  // JSON & escaped JSON (L3)
  ["json key", '{"access_token":"abc123fake"}', "abc123fake", "HHH"],
  ["json key spaced", '{"api_key": "fakeabcd", "n": 1}', "fakeabcd", "HHH"],
  ["escaped json", '{\\"access_token\\":\\"abc123fake\\"}', "abc123fake", "HHH"],
  ["escaped json2", '"{\\"password\\": \\"Hx9fakePw77\\"}"', "Hx9fakePw77", "HHH"],
  ["json client_secret", '{"client_secret":"Hx9fakePw77"}', "Hx9fakePw77", "HHH"],
  ["json private_key", '{"private_key":"MIIfakeABC123"}', "MIIfakeABC123", "HHH"],
  // Bearer / Basic / Auth headers (M2)
  ["bearer", `Authorization: ${B_BEARER}abcDEF123fake456`, "abcDEF123fake456", "HHH"],
  ["bearer lower", `authorization: ${B_BEARER.toLowerCase()}abcDEF123fake456`, "abcDEF123fake456", "HHH"],
  ["bearer bearer", `${B_BEARER}${B_BEARER}abcDEF123fake456`, "abcDEF123fake456", "HHH"],
  ["auth bearer bearer", `Authorization: ${B_BEARER}${B_BEARER}abcDEF123fake456`, "abcDEF123fake456", "HHH"],
  ["bearer plain", `got ${B_BEARER}abcdefghijklmnopq`, "abcdefghijklmnopq", "HHH"],
  ["basic", `Authorization: ${B_BASIC}${tok("dXNlcj", "pmYWtlcGFzcw==")}`, tok("dXNlcj", "pmYWtlcGFzcw"), "HHH"],
  ["token header", "Authorization: token ghfakeAbc123456", "ghfakeAbc123456", "HHH"],
  ["x-api-key header", "x-api-key: Qz8fakeTok55", "Qz8fakeTok55", "HHH"],
  // Cookie headers (L3)
  ["cookie header", "Cookie: session=Qz8fakeTok55", "Qz8fakeTok55", "HHH"],
  ["set-cookie", "Set-Cookie: sid=Qz8fakeTok55; Path=/", "Qz8fakeTok55", "HHH"],
  // URL creds & query params
  ["url creds", `fetch ${URL_HTTPS}user:Hx9fakePw77@example.com/x failed`, "Hx9fakePw77", "HHH"],
  ["url creds git", `git clone ${URL_HTTPS}x-access-token:Qz8fakeTok55@github.com/o/r`, "Qz8fakeTok55", "HHH"],
  ["query key", `GET ${URL_HTTPS}e.com/a?key=${tok("AIza", "FakeQueryKey123456")}&v=1`, tok("AIza", "FakeQueryKey123456"), "HHH"],
  ["query access_token", "GET /cb?access_token=Qz8fakeTok55&x=1", "Qz8fakeTok55", "HHH"],
  ["query token lowercase", "GET /cb?token=abcdefghfake", "abcdefghfake", "HHH"],
  // Token prefixes (incl L4 gho_ short)
  ["sk-", `error: ${tok("sk", "-fakeABCDEF1234567890")}`, "fakeABCDEF1234567890", "HHH"],
  ["sk-ant", tok("sk", "-ant-api03-", "fakeABCDEF1234567890"), "fakeABCDEF1234567890", "HHH"],
  ["ghp", tok("ghp", "_fakeABCDEF1234567890abcd"), "fakeABCDEF1234567890abcd", "HHH"],
  ["gho short", tok("gho", "_fakeABC"), "fakeABC", "-H-"],
  ["github_pat", tok("github_pat", "_11FAKE0000_abcdefghijk"), "abcdefghijk", "HHH"],
  ["glpat", tok("glpat", "-fakeABCDEF12345"), "fakeABCDEF12345", "HHH"],
  ["xoxb", tok("xoxb", "-1234-fake-abcdef"), "fake-abcdef", "HHH"],
  ["AKIA", tok("AKIA", "FAKEFAKEFAKEFAKE"), "FAKEFAKEFAKEFAKE", "HHH"],
  ["AIza", tok("AIza", "FakeFakeFakeFakeFake1234"), "FakeFakeFakeFakeFake1234", "HHH"],
  ["npm", tok("npm", "_FAKEabcdefghijklmnop"), "FAKEabcdefghijklmnop", "HHH"],
  ["hf", tok("hf", "_FAKEabcdefghijklmnop"), "FAKEabcdefghijklmnop", "HHH"],
  // JWT & PEM
  ["jwt", `tok ${tok("eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJmYWtlIn0.", "fakesig123")}`, tok("eyJ", "zdWIiOiJmYWtlIn0"), "HHH"],
  ["pem", `x ${pemMarker("-----", "BEGIN", "RSA PRIVATE KEY")}\nMIIfakeBODY\n${pemMarker("-----", "END", "RSA PRIVATE KEY")} y`, "MIIfakeBODY", "HHH"],
  ["pem 4dash", `x ${pemMarker("----", "BEGIN")}\nMIIfakeBODY\n${pemMarker("----", "END")} y`, "MIIfakeBODY", "HHH"],
  ["pem json", `{"k":"${pemMarker("-----", "BEGIN")}\\nMIIfakeBODY\\n${pemMarker("-----", "END")}\\n"}`, "MIIfakeBODY", "HHH"],
  ["pem orphan end", `MIIfakeBODY\n${pemMarker("-----", "END")} tail`, "MIIfakeBODY", "HHH"],
  ["pem no end", `x ${pemMarker("-----", "BEGIN", "OPENSSH PRIVATE KEY")}\nb3BlbnNzaFAKE`, "b3BlbnNzaFAKE", "HHH"],
  // Flags (L3 --password x in stderr)
  ["flag eq", "cli --token=Qz8fakeTok55 run", "Qz8fakeTok55", "HHH"],
  ["flag sp", "cli --password Hx9fakePw77 run", "Hx9fakePw77", "HHH"],
  ["flag sp lower word", "cli --password hunterfake run", "hunterfake", "HHH"],
  ["flag api-key sp", "cli --api-key Qz8fakeTok55", "Qz8fakeTok55", "HHH"],
  // Prose
  ["prose pw is", "the password is Hx9fakePw77.", "Hx9fakePw77", "-HH"],
  ["prose pw is word", "the password is hunterfake.", "hunterfake", "-HH"],
  ["prose use", "use password Hx9fakePw77 to log in", "Hx9fakePw77", "-HH"],
  ["prose with", "login with password Hx9fakePw77", "Hx9fakePw77", "-HH"],
  ["prose my pw", "my password is Hx9fakePw77", "Hx9fakePw77", "-HH"],
  // Arrows & multiple & repeat key
  ["arrow =>", "api_key => Qz8fakeTok55", "Qz8fakeTok55", "HHH"],
  ["arrow ->", "token -> Qz8fakeTok55", "Qz8fakeTok55", "HHH"],
  ["arrow unicode", "secret → Qz8fakeTok55", "Qz8fakeTok55", "HHH"],
  ["several 1", `a token=Qz8fakeTok55 b password=Hx9fakePw77 c ${tok("sk", "-fakeABCDEF1234567890")}`, "Hx9fakePw77", "HHH"],
  ["several 2", `a token=Qz8fakeTok55 b password=Hx9fakePw77 c ${tok("sk", "-fakeABCDEF1234567890")}`, "Qz8fakeTok55", "HHH"],
  ["repeat key", "A_TOKEN: A_TOKEN: A_TOKEN: Zq7SECRETVALUE9", "Zq7SECRETVALUE9", "HHH"],
  // Newline splits (M2, ported from solid-w23-lane-wakes e83a9c94f)
  ["newline split", "API_KEY=\nQz8fakeTok55", "Qz8fakeTok55", "HHH"],
  ["newline split colon", "password:\nHx9fakePw77", "Hx9fakePw77", "HHH"],
  // Shell, YAML, camelCase, hex
  ["shell export", 'export OPENAI_API_KEY="Qz8fakeTok55"', "Qz8fakeTok55", "HHH"],
  ["shell single", "OPENAI_API_KEY='Qz8fakeTok55' node", "Qz8fakeTok55", "HHH"],
  ["yaml", "apiKey: Qz8fakeTok55", "Qz8fakeTok55", "HHH"],
  ["camel accessToken", "accessToken=Qz8fakeTok55", "Qz8fakeTok55", "HHH"],
  ["hex secret", "secret: deadbeefcafe1234", "deadbeefcafe1234", "HHH"],
  // Solid286 H1: roster/error NAME= assignments and Authorization headers keep the whole word across , ; ) ] }
  ["H1 PGPASSWORD )", "ran PGPASSWORD=Hx9)k2Lm}qZw7 psql", "k2Lm}qZw7", "-HH"],
  ["H1 DB_PASSWORD ; ]", "export DB_PASSWORD=fake;Pw]9x2Lq", "Pw]9x2Lq", "-HH"],
  ["H1 GITHUB_TOKEN ,", "GITHUB_TOKEN=abc,ghfakeTok123", "ghfakeTok123", "-HH"],
  ["H1 Auth Bearer )", `Authorization: ${B_BEARER}fAkE)Tok3n99`, "Tok3n99", "HHH"],
  ["H1 Auth Bearer ,", `Authorization: ${B_BEARER}abc,Qz8fakeTok55`, "Qz8fakeTok55", "HHH"],
  ["H1 Auth Bearer quoted", `Authorization: ${B_BEARER}"Qz8fakeTok55"`, "Qz8fakeTok55", "-HH"],
  // Solid286 M1: 8+ char single-case Bearer/Basic values (lane-wakes parity) while prose stays readable
  ["M1 Bearer lower 10", `${B_BEARER}abcdefghij`, "abcdefghij", "--H"],
  ["M1 Bearer upper 12", `${B_BEARER}ABCDEFGHIJKL`, "ABCDEFGHIJKL", "--H"],
  ["M1 Basic lower 8", `${B_BASIC}abcdefgh`, "abcdefgh", "--H"],
  ["M1 Bearer prose", "bearer of bad news", null, "-KK"],
  // Solid286 L1: secret glued directly to [REDACTED]
  ["L1 kv eq glued", "token=[REDACTED]Qz8fakeTok55", "Qz8fakeTok55", "-HH"],
  ["L1 env eq glued", "API_TOKEN=[REDACTED]Qz8fakeTok55", "Qz8fakeTok55", "-HH"],
  ["L1 kv colon glued", "password: [REDACTED]Hx9fakePw77", "Hx9fakePw77", "-HH"],
  ["L1 prose glued", "the password is [REDACTED]Hx9fakePw77", "Hx9fakePw77", "-HH"],
  ["L1 query glued", "GET /cb?access_token=[REDACTED]Qz8fakeTok55&x=1", "Qz8fakeTok55", "-HH"],
  ["L1 auth hdr glued", "Authorization: Bearer [REDACTED]Qz8fakeTok55", "Qz8fakeTok55", "HHH"],
  // Solid286 L3: Cookie header in redactSecrets
  ["L3 cookie multi", "Cookie: a=b c=Qz8fakeTok55", "Qz8fakeTok55", "HHH"],
  // Readability invariants
  ["ok reason code", "refused (code: OPEN_FINDINGS)", null, "KKK"],
  ["ok max_tokens", "max_tokens: 4096", null, "KKK"],
  ["ok exit code", "exit code: 1", null, "KKK"],
  ["ok http", "HTTP 404 Not Found", null, "KKK"],
  ["ok path", "ENOENT: no such file /repo/server/x.mjs", null, "KKK"],
  ["ok shortsha", "at ef5a36fd1 base", null, "KKK"],
  ["ok agent id", "agent rn-11fdad411ae6 errored", null, "KKK"],
  ["ok model", "model claude-opus-5-5 unavailable", null, "KKK"],
  ["ok model2", 'model unavailable: openai does not offer "gpt-6.2-sol"', null, "KKK"],
  ["ok ratio", "tests: 3/3 passed", null, "KKK"],
  ["ok oauth", "auth: OAuth2 required", null, "KKK"],
  ["ok token expired", "token expired", null, "KKK"],
  ["ok reason with code", "code: ATTESTED_MODEL_MISMATCH", null, "KKK"],
  ["ok errno", "code: ECONNRESET", null, "KKK"],
  ["ok prompt_tokens", "prompt_tokens=1200", null, "KKK"],
  ["ok key word", "key: value", null, "KKK"],
  ["ok rate-limit", "rate limit: 429 Too Many Requests; retry-after: 30", null, "KKK"],
  ["ok auth status", "auth: failed", null, "KKK"],
  ["ok port flag", "--port=80", null, "KKK"],
  ["ok tokenizer word", "tokenizer failed", null, "KKK"],
  ["ok password reset", "password reset requested", null, "KKK"],
  ["ok xai reason codes", "xai-budget-exhausted xai-no-budget xai-model-unpriced xai-spend-unknown xai-usage-unavailable", null, "KKK"],
  // R5 H1 / array-split / L1 / L2 / audit cases
  ["r5 H1 spawnargs eq", "spawnargs: [ 'auth', 'login', '--token=Qx7Rv2Lm9Tp4Zw' ]", "Qx7Rv2Lm9Tp4Zw", "HHH"], // gitleaks:allow
  ["r5 H1 Args eq", '"Args": ["--api-key=Qx7Rv2Lm9Tp4Zw", "--port=80"]', "Qx7Rv2Lm9Tp4Zw", "HHH"], // gitleaks:allow
  ["r5 H1 Args eq keeps port", '"Args": ["--api-key=Qx7Rv2Lm9Tp4Zw", "--port=80"]', null, "---"], // gitleaks:allow
  ["r5 H1 array sq", "['--token', 'Qx7Rv2Lm9Tp4Zw']", "Qx7Rv2Lm9Tp4Zw", "HHH"], // gitleaks:allow
  ["r5 H1 array dq", '["--password","Qx7Rv2Lm9Tp4Zw"]', "Qx7Rv2Lm9Tp4Zw", "HHH"], // gitleaks:allow
  ["r5 H1 array esc", '[\\"--api-key\\",\\"Qx7Rv2Lm9Tp4Zw\\"]', "Qx7Rv2Lm9Tp4Zw", "HHH"],
  ["r5 H1 array chain", "['--token', '--password', 'Qx7Rv2Lm9Tp4Zw']", "Qx7Rv2Lm9Tp4Zw", "HHH"],
  ["r5 H1 access-token flag", '["--access-token=Qx7Rv2Lm9Tp4Zw", "--port=80"]', "Qx7Rv2Lm9Tp4Zw", "HHH"], // gitleaks:allow
  ["r5 L1 jwt _sk-", tok("eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJf_", "sk", "-ABCDEFGH1234567890.fakesig12345"), "fakesig12345", "HHH"],
  ["r5 L1 jwt -sk-", tok("eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJmb28-", "sk", "-ABCDEFGH1234567890.fakesig12345"), "fakesig12345", "HHH"],
  ["r5 L2 ya29", tok("ya29", ".a0AfH6SMBxFAKEfake123456"), "a0AfH6SMBxFAKEfake123456", "HHH"],
  ["r5 L2 xai", tok("xai", "-FAKEfake1234567890abcdef"), "FAKEfake1234567890abcdef", "HHH"],
  ["r5 L2 hvs", tok("hvs", ".FAKEfakeFAKEfake1234567890ab"), "FAKEfakeFAKEfake1234567890ab", "HHH"],
  ["r5 L2 npmrc _auth", `//registry.example.com/:_auth=${tok("dXNlcjp", "IdW50M3IyUGFzcyF4")}`, tok("dXNlcjp", "IdW50M3IyUGFzcyF4"), "HHH"],
  ["r5 Bearer dq", `${B_BEARER}"Qx7Rv2Lm9Tp4Zw"`, "Qx7Rv2Lm9Tp4Zw", "HHH"],
  ["r5 Auth Bearer dq", `Authorization: ${B_BEARER}"Qx7Rv2Lm9Tp4Zw"`, "Qx7Rv2Lm9Tp4Zw", "HHH"],
  ["r5 prose esc", 'the password is \\"Qx7Rv2Lm9Tp4Zw\\"', "Qx7Rv2Lm9Tp4Zw", "-HH"],
  ["r5 prose unclosed", 'the password is "Qx7Rv2Lm9Tp4Zw', "Qx7Rv2Lm9Tp4Zw", "-HH"],
  ["r5 prose glued", 'the password is "ab"Qx7Rv2Lm9Tp4Zw', "Qx7Rv2Lm9Tp4Zw", "-HH"],
  ["r5 json inner escaped quote", '{"password": "abc\\" Qx7Rv2Lm9Tp4Zw"}', "Qx7Rv2Lm9Tp4Zw", "HHH"],
];

const CALLERS = [
  ["stderr", (s) => redactStderr(s, { keep: "head", maxChars: 4096 })],
  ["roster", redactRosterText],
  ["errSecrets", redactErrorSecrets],
];

test("table parity: H1, M1, M2 (w23), L3, L4 hold across stderr, roster, and redactErrorSecrets without over-masking", () => {
  const failures = [];
  for (const [label, input, frag, mask] of CASES) {
    for (let i = 0; i < CALLERS.length; i++) {
      const [cname, fn] = CALLERS[i];
      const rule = mask[i];
      if (rule === "-") continue;
      const out = fn(input);
      if (rule === "H") {
        if (out.includes(frag)) failures.push(`[${cname}] ${label}: leaked "${frag}" in ${JSON.stringify(out)}`);
      } else if (rule === "K") {
        if (out !== input) failures.push(`[${cname}] ${label}: expected ${JSON.stringify(input)}, got ${JSON.stringify(out)}`);
      }
    }
  }
  assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
});

test("M2 (ported from solid-w23-lane-wakes e83a9c94f): redactErrorSecrets hides double Bearer, letters-only Bearer, and newline splits", () => {
  // Exact shapes from Solid270 M2 / w23 comparison
  assert.ok(!redactErrorSecrets(`${B_BEARER}${B_BEARER}abcDEF123fake456`).includes("abcDEF123fake456"));
  assert.ok(!redactErrorSecrets(`Authorization: ${B_BEARER}${B_BEARER}abcDEF123fake456`).includes("abcDEF123fake456"));
  assert.ok(!redactErrorSecrets(`got ${B_BEARER}abcdefghijklmnopq`).includes("abcdefghijklmnopq"));
  assert.ok(!redactErrorSecrets("API_KEY=\nQz8fakeTok55").includes("Qz8fakeTok55"));
  assert.ok(!redactErrorSecrets("password:\nHx9fakePw77").includes("Hx9fakePw77"));
  // Double Bearer in roster & stderr too
  assert.ok(!redactRosterText(`${B_BEARER}${B_BEARER}abcDEF123fake456`).includes("abcDEF123fake456"));
  assert.ok(!redactStderr(`Authorization: ${B_BEARER}${B_BEARER}abcDEF123fake456`).includes("abcDEF123fake456"));
  // Exact w23 lead-handoff / MCP test vectors
  const w23SkAnt = tok("sk", "-ant-secret1234567890");
  const w23Aiza = tok("AIza", "SyTestKey1234567890");
  const w23Ghp = tok("ghp", "_0123456789abcdef0123456789abcdef");
  const w23SkLive = tok("sk", "-live-999999999999999999");
  const w23Mix = `No eligible pool for lead: ${B_BEARER}${w23SkAnt} api_key=${w23Aiza} token=${w23Ghp}`;
  const w23Out = redactErrorSecrets(w23Mix);
  assert.match(w23Out, /No eligible pool for lead:/);
  assert.ok(!w23Out.includes(w23SkAnt) && !w23Out.includes(w23Aiza) && !w23Out.includes(w23Ghp.slice(0, 20)));
  assert.match(w23Out, /\[REDACTED\]/);
  const w23Pem = redactErrorSecrets(`No eligible pool for lead: {"claude":"over-quota"} ${B_BEARER}${w23SkLive} ${pemMarker("-----", "BEGIN")}\nabc\n${pemMarker("-----", "END")}`);
  assert.ok(!w23Pem.includes(w23SkLive) && !w23Pem.includes(tok("BEGIN", " PRIVATE KEY")));
});

test("L1: query parameter redaction does not double the closing bracket", () => {
  assert.equal(redactErrorSecrets("GET /cb?access_token=Qz8fakeTok55&x=1"), "GET /cb?access_token=[REDACTED]&x=1");
  assert.equal(redactErrorSecrets("GET /cb?token=abcdefghfake"), "GET /cb?token=[REDACTED]");
  assert.equal(redactErrorSecrets("GET /x?sig=Qz8fakeTok55"), "GET /x?sig=[REDACTED]");
  assert.equal(redactStderr("GET /cb?access_token=Qz8fakeTok55&x=1"), "GET /cb?access_token=[redacted]&x=1");
});

test("M3: 8 MB hostile inputs finish quickly and secrets straddling cuts never leak", () => {
  const rep = (u, b) => u.repeat(Math.ceil(b / u.length)).slice(0, b);
  const MB8 = 8 << 20;
  const shapes = {
    "query flood": "?" + rep("a=b&", MB8),
    "url no @": "a://" + rep("b:", MB8),
    "unterm dq": 'token="' + rep("a ", MB8),
    "dq flood": rep('token="', MB8),
    "plain text": rep("error: connection reset by peer at line 12 ", MB8),
  };
  for (const [name, input] of Object.entries(shapes)) {
    for (const [cname, fn] of [
      ["stderr-tail", (s) => redactStderr(s, { keep: "tail", maxChars: 4096 })],
      ["stderr-head", (s) => redactStderr(s, { keep: "head", maxChars: 4096 })],
      ["errSecrets", redactErrorSecrets],
      ["roster", redactRosterText],
    ]) {
      const t0 = performance.now();
      fn(input);
      const ms = performance.now() - t0;
      assert.ok(ms < 200, `${name} (${cname}) at 8 MB took ${ms.toFixed(1)}ms (expected < 200ms)`);
    }
  }

  // Secret straddling cut in redactErrorSecrets (head cut at 64 KB)
  const SEC = "FakeStraddleSecret99";
  const prefix = "ok ".repeat(Math.floor((65536 - 2048 - 10) / 3));
  const straddleErr = `${prefix}API_KEY=${SEC} trailing`;
  const outErr = redactErrorSecrets(straddleErr);
  assert.ok(!outErr.includes(SEC), `redactErrorSecrets leaked secret straddling 64 KB cut`);
  assert.ok(!outErr.includes("FakeStraddle"), `redactErrorSecrets leaked partial secret straddling 64 KB cut`);

  // Unclosed quoted secret cut in redactErrorSecrets
  const quotedCut = `${prefix}password="my secret ${SEC} continues forever`;
  const outQuoted = redactErrorSecrets(quotedCut);
  assert.ok(!outQuoted.includes(SEC), `redactErrorSecrets leaked unclosed quoted secret`);
  assert.ok(!outQuoted.includes("my secret"), `redactErrorSecrets leaked unclosed quoted prefix`);

  // Multi-MB PEM spanning cut in redactStderr (tail)
  const pemTail = `${pemMarker("-----", "BEGIN")}\n${"MIIfakeBodyLine12345\n".repeat(200_000)}${pemMarker("-----", "END")}\nafter-pem`;
  const outPemTail = redactStderr(pemTail, { keep: "tail", maxChars: 600 });
  assert.ok(!outPemTail.includes("MIIfakeBodyLine"), `tail PEM leaked body`);
  assert.ok(outPemTail.includes("after-pem"), `tail PEM kept safe trailer`);

  // Unclosed multi-MB PEM in redactStderr (tail)
  const pemUnclosed = `${pemMarker("-----", "BEGIN")}\n${"MIIfakeUnclosed12345\n".repeat(200_000)}`;
  assert.equal(redactStderr(pemUnclosed, { keep: "tail", maxChars: 600 }), "[redacted]");
});

// ---------------------------------------------------------------------------
// Frozen old-rule fixtures (COMPLETE exact behavior from ef5a36fd1 and e83a9c94f)
// and generated grid + seeded random differential parity tests with 4-char
// partial-leak detection: nothing the old rules hid may become visible.
// ---------------------------------------------------------------------------

// Frozen from ef5a36fd1:runner/mask-cmd.mjs
function oldMaskCommandSecrets(cmd) {
  const URL_USERINFO_RE = /(?:(?<![a-zA-Z0-9+.-])|(?<=(?:^|[\s;|&(])-[a-zA-Z]))([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^@\s/]+)@/g;
  const AUTH_HEADER_RE = /\b(Authorization\s*:\s*(?:Bearer|token|Basic)\s+)[^\s"']+/gi;
  const ENV_SECRET_RE = /(^|[\s;|&(])([A-Za-z_]\w*(?:TOKEN|KEY|SECRET|PASSWORD|PASS)\w*)=(?:"[^"]*"|'[^']*'|\S+)/gi;
  const FLAG_SECRET_EQ_RE = /(^|[\s;|&(])(--(?:password|token|api-key|secret))=(?:"[^"]*"|'[^']*'|\S+)/gi;
  const FLAG_SECRET_SP_RE = /(^|[\s;|&(])(--(?:password|token|api-key|secret))(\s+)(?:"[^"]*"|'[^']*'|[^\s"'-][^\s"']*)/gi;
  const TOKEN_PREFIX_RE = /(^|[\s"'=:,])(?:(?:ghp_|gho_|github_pat_|xox[bp]-)[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{8,})/g;
  return String(cmd ?? "")
    .replace(URL_USERINFO_RE, "$1***@")
    .replace(AUTH_HEADER_RE, "$1***")
    .replace(ENV_SECRET_RE, "$1$2=***")
    .replace(FLAG_SECRET_EQ_RE, "$1$2=***")
    .replace(FLAG_SECRET_SP_RE, "$1$2$3***")
    .replace(TOKEN_PREFIX_RE, "$1***");
}

// Frozen from ef5a36fd1:server/backend/runner-backend.mjs (complete redactRosterText pipeline)
const oldRedactRosterText = (() => {
  const ROSTER_REDACT_INPUT_CAP = 4096;
  const PROSE_PEM_BEGIN_RE = /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----/g;
  const PROSE_TOKEN_RE = /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_-]{8,}|glpat-[A-Za-z0-9_.-]{8,}|xox[baprs]-[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)[-_](?:live|test)[-_][A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|(?:AKIA|ASIA)[0-9A-Za-z]{16,}|AIza[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)/g;
  const PROSE_AUTH_RE = /\b(Bearer|Basic)(\s+)(?!\*\*\*)([^\s"'`\],;)}]+)/gi;
  const PROSE_QUERY_RE = /([?&])([A-Za-z_][A-Za-z0-9_-]{0,40})=([^&#\s"'`\],;)}]+)/g;
  const PROSE_KV_KEY_RE = /(["'`]?)\b([A-Za-z_][A-Za-z0-9_-]{0,63})(["'`]?[ \t]*(?:[:=]|->|→)[ \t]*)/g;
  const PROSE_KV_VAL_RE = /"[^"]*"|'[^']*'|`[^`]*`|["'`]?[^\s"'`\],;)}]+/y;
  const PROSE_PHRASE_RE = /\b((?:the\s+(?:password|passwd|passphrase|api[- ]?key|secret|key)\s+is|use\s+(?:password|passwd|passphrase|api[- ]?key|secret|key))\s+)("[^"]*"|'[^']*'|`[^`]*`|[^\s"'`\],;)}]+)/gi;
  const PROSE_EXPLICIT_SECRET_EXACT_RE = /^(?:api[-_]?key|private[-_]?key|secret[-_]?key|access[-_]?key|signing[-_]?key|secret|password|passwd|passphrase|token|credentials?)$/i;
  const PROSE_EXPLICIT_SECRET_SUFFIX_RE = /(?:^|[_-])(?:api[-_]?key|private[-_]?key|secret[-_]?key|access[-_]?key|signing[-_]?key|secret|password|passwd|passphrase|token|credentials?)$/i;
  const PROSE_EXPLICIT_SECRET_CAMEL_RE = /[a-z0-9](?:ApiKey|PrivateKey|SecretKey|AccessKey|SigningKey|Secret|Password|Passwd|Passphrase|Token|Credentials?)$/;
  const PROSE_SHORT_SECRET_KEY_RE = /^(?:pass|pwd|auth|sig|code|sid)$/i;
  const PROSE_QUERY_SHORT_KEY_RE = /^(?:pass|pwd|auth|sig|code|sid|key)$/i;
  const PROSE_NUMERIC_TOKEN_RE = /(?:^|[_-])(?:max|min|num|count|limit|size|length|total|input|output|context|cache|prompt|completion)[_-]tokens$|^tokens$/i;
  const OLD_NON_CREDENTIAL_WORDS = new Set([
    "a", "an", "the", "to", "in", "on", "at", "of", "for", "from", "with", "by", "as", "is", "are", "was", "were", "be", "been",
    "or", "and", "not", "no", "yes", "true", "false", "null", "none", "nil", "empty", "blank", "unset", "set", "unknown", "redacted",
    "ok", "okay", "pass", "passed", "fail", "failed", "failure", "error", "err", "denied", "rejected", "refused", "accepted",
    "missing", "invalid", "valid", "expired", "revoked", "required", "optional", "needed", "enabled", "disabled", "active", "inactive",
    "locked", "unlocked", "wrong", "incorrect", "correct", "bad", "good", "old", "new", "reset", "changed", "updated", "rotated",
    "unauthorized", "unauthenticated", "authenticated", "authorization", "authentication", "forbidden", "mismatch", "configured",
    "available", "unavailable", "found", "lost", "stored", "saved", "loaded", "read", "written", "sent", "used", "kept", "dropped",
    "blocked", "pending", "done", "ready", "setup", "idea", "basic", "bearer", "token", "tokens", "auth", "oauth", "saml", "oidc",
    "sso", "mfa", "totp", "jwt", "api", "key", "keys", "password", "passphrase", "secret", "user", "admin", "retry", "split",
    "check", "test", "debug", "manager", "resets", "also", "already", "http", "https", "tls", "ssl", "ssh", "utf8", "json", "text",
    "string", "number", "bool", "boolean", "object", "array", "timeout", "canceled", "cancelled", "aborted", "closed", "open",
    "idle", "running", "starting", "stopped", "here", "there", "this", "that", "these", "those", "it", "its", "your", "our",
    "my", "his", "her", "their", "you", "we", "they", "not-set", "not_set", "n/a", "na", "tbd", "todo", "xxx",
  ]);
  const isExplicit = (key) =>
    PROSE_EXPLICIT_SECRET_EXACT_RE.test(key)
    || PROSE_EXPLICIT_SECRET_SUFFIX_RE.test(key)
    || PROSE_EXPLICIT_SECRET_CAMEL_RE.test(key);
  const unwrap = (val) => {
    const quoted = val.length >= 2 && (val[0] === '"' || val[0] === "'" || val[0] === "`") && val[val.length - 1] === val[0];
    return { inner: quoted ? val.slice(1, -1) : val, quoted };
  };
  const isPlaceholder = (s) => !s || s === "***" || s === "..." || /^<[^>]*>$/.test(s);
  const isAuthCred = (scheme, raw) => {
    const val = raw.replace(/[.,;:!?]+$/, "");
    if (isPlaceholder(val) || OLD_NON_CREDENTIAL_WORDS.has(val.toLowerCase())) return false;
    if (/^[A-Za-z][a-z]*$/.test(val)) return false;
    const hasLower = /[a-z]/.test(val);
    const hasUpper = /[A-Z]/.test(val);
    const hasDigit = /\d/.test(val);
    const hasSym = /[-._~+/=]/.test(val);
    const classes = (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSym ? 1 : 0);
    if (scheme.toLowerCase() === "basic") {
      if (val.length >= 4 && /^[A-Za-z0-9+/]+={1,2}$/.test(val)) return true;
      return val.length >= 6 && classes >= 2 && /^[A-Za-z0-9+/=._-]+$/.test(val);
    }
    return (val.length >= 6 && classes >= 2) || (val.length >= 8 && /^\d+$/.test(val)) || val.length >= 16;
  };
  const isCredLike = (raw, { quoted = false } = {}) => {
    const val = raw.trim();
    if (isPlaceholder(val) || OLD_NON_CREDENTIAL_WORDS.has(val.toLowerCase())) return false;
    if (/^\d{1,3}$/.test(val)) return false;
    if (/^E[A-Z][A-Z0-9_]*$/.test(val) && !/\d/.test(val)) return false;
    if (/^\d{4,}$/.test(val)) return true;
    if (/^[0-9a-f]{8,}$/i.test(val)) return true;
    const hasLower = /[a-z]/.test(val);
    const hasUpper = /[A-Z]/.test(val);
    const hasDigit = /\d/.test(val);
    const hasSym = /[^A-Za-z0-9]/.test(val);
    const classes = (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSym ? 1 : 0);
    if (classes >= 2) return true;
    return quoted && val.length >= 4 && !/^[A-Z_]+$/.test(val);
  };
  const oldMaskPem = (text) => {
    const s = String(text ?? "");
    if (!s.includes("-----BEGIN ")) return s;
    let nextEnd = s.indexOf("-----END ");
    let out = "";
    let cursor = 0;
    PROSE_PEM_BEGIN_RE.lastIndex = 0;
    let m;
    while ((m = PROSE_PEM_BEGIN_RE.exec(s)) !== null) {
      if (m.index < cursor) continue;
      const bodyStart = m.index + m[0].length;
      let quoteIdx = -1;
      for (let i = bodyStart; i < s.length; i++) {
        const ch = s[i];
        if (ch === '"' || ch === "'" || ch === "`") { quoteIdx = i; break; }
      }
      while (nextEnd >= 0 && nextEnd < bodyStart) nextEnd = s.indexOf("-----END ", nextEnd + 9);
      let maskEnd = quoteIdx >= 0 ? quoteIdx : s.length;
      if (nextEnd >= bodyStart && (quoteIdx < 0 || nextEnd < quoteIdx)) {
        const closeIdx = s.indexOf("-----", nextEnd + 9);
        if (closeIdx >= 0 && closeIdx - nextEnd <= 64) {
          maskEnd = closeIdx + 5;
          nextEnd = s.indexOf("-----END ", maskEnd);
        }
      }
      out += s.slice(cursor, m.index) + "***";
      cursor = maskEnd;
      PROSE_PEM_BEGIN_RE.lastIndex = cursor;
    }
    return cursor === 0 ? s : out + s.slice(cursor);
  };
  const bound = (text, cap = ROSTER_REDACT_INPUT_CAP) => {
    const collapsed = String(text ?? "").replace(/\s+/g, " ").trim();
    if (collapsed.length <= cap) return collapsed;
    const sliced = collapsed.slice(0, cap);
    const lastSpace = sliced.lastIndexOf(" ");
    return lastSpace > 0 ? sliced.slice(0, lastSpace) : "";
  };
  const maskVal = (val) => {
    if (val.length >= 2 && (val[0] === '"' || val[0] === "'" || val[0] === "`") && val[val.length - 1] === val[0]) {
      return `${val[0]}***${val[0]}`;
    }
    if (val[0] === '"' || val[0] === "'" || val[0] === "`") return `${val[0]}***`;
    return "***";
  };
  const redactKv = (text) => {
    let out = "";
    let cursor = 0;
    PROSE_KV_KEY_RE.lastIndex = 0;
    let m;
    while ((m = PROSE_KV_KEY_RE.exec(text)) !== null) {
      const [prefix, open, key, sep] = m;
      const exp = isExplicit(key);
      const sh = !exp && PROSE_SHORT_SECRET_KEY_RE.test(key);
      if (!exp && !sh) continue;
      const valStart = m.index + prefix.length;
      PROSE_KV_VAL_RE.lastIndex = valStart;
      const vm = PROSE_KV_VAL_RE.exec(text);
      if (!vm) continue;
      const val = vm[0];
      const { inner, quoted } = unwrap(val);
      if (isPlaceholder(inner)) continue;
      if (exp && PROSE_NUMERIC_TOKEN_RE.test(key) && /^\d+$/.test(inner)) continue;
      if (sh && !isCredLike(inner, { quoted })) continue;
      out += text.slice(cursor, m.index) + `${open}${key}${sep}${maskVal(val)}`;
      cursor = valStart + val.length;
      PROSE_KV_KEY_RE.lastIndex = cursor;
    }
    return cursor === 0 ? text : out + text.slice(cursor);
  };
  const redactProse = (text) => {
    const step = oldMaskCommandSecrets(String(text ?? ""))
      .replace(PROSE_AUTH_RE, (all, scheme, ws, val) => (isAuthCred(scheme, val) ? `${scheme}${ws}***` : all))
      .replace(PROSE_TOKEN_RE, "***")
      .replace(PROSE_QUERY_RE, (all, sep, key, val) => {
        if (isExplicit(key)) {
          if (PROSE_NUMERIC_TOKEN_RE.test(key) && /^\d+$/.test(val)) return all;
          return `${sep}${key}=***`;
        }
        if (PROSE_QUERY_SHORT_KEY_RE.test(key) && isCredLike(val)) return `${sep}${key}=***`;
        return all;
      });
    return redactKv(step).replace(PROSE_PHRASE_RE, (all, prefix, val) => {
      const { inner, quoted } = unwrap(val);
      const core = quoted ? val : val.replace(/[.,;:]+$/, "");
      const trail = quoted ? "" : val.slice(core.length);
      const check = quoted ? inner : core;
      if (!isCredLike(check, { quoted })) return all;
      return `${prefix}${maskVal(core)}${trail}`;
    });
  };
  return (text) => {
    const bounded = bound(oldMaskPem(text));
    return redactHostPathTokens(redactProse(bounded)).replace(/\s+/g, " ").trim();
  };
})();

// Frozen from ef5a36fd1:runner/provider-errors.mjs (complete redactRaw incl. JWT rule, without outer cap)
const oldRedactStderr = (() => {
  const NUMERIC_FIELD_RE = /tokens$|(?:^|_)(?:max|min|num|count|limit|size|length|total)(?:_|$)/i;
  const SECRET_NAME_RE = /TOKEN|KEY|SECRET|PASSWORD/i;
  const SECRET_KEY_RE = /["']?\b([A-Za-z0-9_]+)(["']?)\s*([=:])/gi;
  const SECRET_VAL_RE = /\s*(["']?)([^\s"',}]+)["']?/y;
  const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
  const SK_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;
  const JWT_TAIL_RE = /[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/y;
  const JWT_HEAD_RE = /\beyJ[A-Za-z0-9_-]{8,}$/;
  const B64_RE = /\b[A-Za-z0-9+/_-]{40,}={0,2}/g;
  const MARK = "[redacted]";
  const isJwtChar = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
  const oldJwt = (str) => {
    let search = 0;
    let pos = 0;
    let out = "";
    let floor = 0;
    while (search < str.length) {
      const dot = str.indexOf(".", search);
      if (dot === -1) break;
      JWT_TAIL_RE.lastIndex = dot + 1;
      const tail = JWT_TAIL_RE.exec(str);
      if (!tail) { search = dot + 1; floor = search; continue; }
      let segStart = dot;
      while (segStart > floor && isJwtChar(str.charCodeAt(segStart - 1))) segStart--;
      const hm = JWT_HEAD_RE.exec(str.slice(segStart, dot));
      if (!hm) { search = dot + 1; floor = search; continue; }
      const start = segStart + hm.index;
      const end = dot + 1 + tail[0].length;
      out += str.slice(pos, start) + MARK;
      pos = end;
      search = end;
      floor = end;
    }
    return pos === 0 ? str : out + str.slice(pos);
  };
  return (line) => {
    let s = String(line ?? "").replace(BEARER_RE, `Bearer ${MARK}`);
    let out = "";
    let pos = 0;
    SECRET_KEY_RE.lastIndex = 0;
    for (let m; (m = SECRET_KEY_RE.exec(s)); ) {
      const [prefix, name, nq, sep] = m;
      if (!SECRET_NAME_RE.test(name)) continue;
      SECRET_VAL_RE.lastIndex = m.index + prefix.length;
      const valMatch = SECRET_VAL_RE.exec(s);
      if (!valMatch) continue;
      const [rest, vq, val] = valMatch;
      const all = prefix + rest;
      const masked = NUMERIC_FIELD_RE.test(name) && /^\d+$/.test(val)
        ? all
        : (sep === "=" || nq || vq || /\d/.test(val) || val.length >= 20 ? `${name}=${MARK}` : all);
      out += s.slice(pos, m.index) + masked;
      pos = m.index + prefix.length + rest.length;
      SECRET_KEY_RE.lastIndex = pos;
    }
    s = pos === 0 ? s : out + s.slice(pos);
    s = s.replace(SK_RE, MARK);
    s = oldJwt(s);
    s = s.replace(B64_RE, MARK);
    return s;
  };
})();

// Frozen from e83a9c94f:server/redact-host-paths.mjs (solid-w23-lane-wakes tip)
function oldRedactErrorSecrets(text) {
  let s = String(text ?? "");
  if (!s) return "";
  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED]");
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]");
  s = s.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]");
  s = s.replace(
    /((?:^|[\s"'({,;])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)\s*(?:=>|[=:])\s*)("[^"]*"|'[^']*'|[^\s"',;{}]+)/gi,
    "$1[REDACTED]",
  );
  return s;
}

// 4-char alphanumeric sliding-window fragments (same partial-leak detector as Solid298's fuzzer).
function secretFragments4(secret) {
  const out = new Set();
  for (const run of String(secret).split(/[^A-Za-z0-9]+/)) {
    if (run.length < 4) continue;
    for (let i = 0; i + 4 <= run.length; i++) out.add(run.slice(i, i + 4));
  }
  return [...out];
}

function realSecretFragments(input, secret) {
  const ctx = input.replace(secret, "");
  return secretFragments4(secret).filter((f) => !ctx.includes(f));
}

const PARITY_CALLERS = [
  ["stderr", oldRedactStderr, (s) => redactStderr(s, { keep: "head", maxChars: 4096 })],
  ["roster", oldRedactRosterText, redactRosterText],
  ["errSecrets", oldRedactErrorSecrets, redactErrorSecrets],
];

test("Solid298 regression cases (H1, M1, L1-L6) hide every secret fragment and preserve URL/email boundaries", () => {
  const mustHideAll = [
    // H1: quoted Cookie / Set-Cookie values across all three callers
    ["H1 cookie dq", 'Cookie: a=b; token="Qx7Rv2Lm9Tp4Zw"', "Qx7Rv2Lm9Tp4Zw", "HHH"], // gitleaks:allow
    ["H1 cookie sq", "Cookie: a=b; token='Qx7Rv2Lm9Tp4Zw'", "Qx7Rv2Lm9Tp4Zw", "HHH"], // gitleaks:allow
    ["H1 cookie session_token dq", 'Cookie: session_token="Qx7Rv2Lm9Tp4Zw"', "Qx7Rv2Lm9Tp4Zw", "HHH"], // gitleaks:allow
    ["H1 cookie sid dq", 'Cookie: sid="Qx7Rv2Lm9Tp4Zw"', "Qx7Rv2Lm9Tp4Zw", "HHH"],
    ["H1 set-cookie dq semi", 'Set-Cookie: sid="Qx7Rv2;Lm9Tp4Zw"; Path=/; HttpOnly', "Qx7Rv2;Lm9Tp4Zw", "HHH"],
    ["H1 set-cookie sq", "Set-Cookie: session_token='Qx7Rv2Lm9Tp4Zw'; Path=/", "Qx7Rv2Lm9Tp4Zw", "HHH"], // gitleaks:allow
    ["H1 cookie unclosed dq", 'Cookie: token="Qx7Rv2Lm9Tp4Zw', "Qx7Rv2Lm9Tp4Zw", "HHH"], // gitleaks:allow
    ["H1 cookie tab sep", 'Cookie:\tsid="Qx7Rv2Lm9Tp4Zw"', "Qx7Rv2Lm9Tp4Zw", "HHH"],
    // M1: URL password with raw "@"
    ["M1 url raw @", `git clone ${URL_HTTPS}x-access-token:Qx7Rv2@Lm9Tp4Zw@github.com/o/r`, "Qx7Rv2@Lm9Tp4Zw", "HHH"],
    ["M1 url multi @", `${URL_HTTPS}user:Qx7R@v2Lm@9Tp4Zw@example.com/p`, "Qx7R@v2Lm@9Tp4Zw", "HHH"],
    ["M1 url raw @ semi", `${URL_HTTPS}x-access-token:Qx7R;v2@Lm9Tp4Zw@example.com/p`, "Qx7R;v2@Lm9Tp4Zw", "HHH"],
    // L1: query value with "#" (roster/errSecrets; old stderr had no query rule)
    ["L1 query #", "GET /cb?pwd=Qx7Rv2#Lm9Tp4Zw&x=1", "Qx7Rv2#Lm9Tp4Zw", "-HH"],
    ["L1 query token #", "GET /cb?token=Qx7Rv2#Lm9Tp4Zw&x=1", "Qx7Rv2#Lm9Tp4Zw", "HHH"],
    // L2: OAuth code= in query (roster/errSecrets; old stderr had no query rule)
    ["L2 query code lower", "GET /cb?code=qxzjvkwrtpqxzjvk&state=1", "qxzjvkwrtpqxzjvk", "-HH"],
    ["L2 query code upper", "GET /cb?code=QZJXVTWRTPQZJXVT&state=1", "QZJXVTWRTPQZJXVT", "-HH"],
    // L3: glued tail after quoted --password="..."
    ["L3 flag eq dq glued", 'cli --password="ab"Qx7Rv2Lm9Tp4Zw', "Qx7Rv2Lm9Tp4Zw", "HHH"],
    ["L3 flag sp dq glued", 'cli --password "ab"Qx7Rv2Lm9Tp4Zw', "Qx7Rv2Lm9Tp4Zw", "HHH"],
    // L4: single-case Bearer/Basic with symbol outside [A-Za-z0-9._~+/=-] (old stderr only had Bearer)
    ["L4 bearer bang", `${B_BEARER}qxzjvkwrtp!qx`, "qxzjvkwrtp!qx", "HHH"],
    ["L4 basic bang", `${B_BASIC.toLowerCase()}qxzjvkwr!tpqxz`, "qxzjvkwr!tpqxz", "-HH"],
    ["L4 basic at", `${B_BASIC}39524774288842@78823]5`, "39524774288842@78823", "-HH"],
    // L5: repeated key after & with newlines / brackets / arrows (old stderr only had TOKEN|KEY|SECRET|PASSWORD)
    ["L5 repeat & nl", "x&TOKEN:\nTOKEN:\nQRQWWQQ99", "QRQWWQQ99", "HHH"],
    ["L5 repeat bracket arrow", "[authorization => authorization => 4q7rpXx2J32Z3pJx=]", "4q7rpXx2J32Z3pJx", "-HH"],
    ["L5 repeat tab", "[API_KEY:\tAPI_KEY:\t5227523324}977=4389]", "5227523324", "HHH"],
    ["L5 repeat tab full", "[API_KEY:\tAPI_KEY:\t5227523324}977=4389]", "5227523324}977=4389", "-HH"],
    // L6: unclosed quote on --password
    ["L6 unclosed flag sp", 'cli --password "alpha Qz8fAkE9sEcReT77', "Qz8fAkE9sEcReT77", "HHH"],
    ["L6 unclosed flag sp nl", 'cli --password "alpha Qz8fAkE9sEcReT77\nnext line safe', "Qz8fAkE9sEcReT77", "HHH"],
    ["L6 unclosed flag eq", 'cli --password="alpha Qz8fAkE9sEcReT77', "Qz8fAkE9sEcReT77", "HHH"],
  ];
  const failures = [];
  for (const [label, input, secret, mask] of mustHideAll) {
    const frags = realSecretFragments(input, secret);
    for (let i = 0; i < PARITY_CALLERS.length; i++) {
      if (mask[i] !== "H") continue;
      const [cname, , newFn] = PARITY_CALLERS[i];
      const out = newFn(input);
      const leaked = frags.filter((f) => out.includes(f));
      if (leaked.length) failures.push(`[${cname}] ${label}: leaked ${JSON.stringify(leaked)} in ${JSON.stringify(out)}`);
    }
  }
  // L6 must not swallow the next line on callers that preserve newlines.
  for (const [cname, , newFn] of [PARITY_CALLERS[0], PARITY_CALLERS[2]]) {
    const out = newFn('cli --password "alpha Qz8fAkE9sEcReT77\nnext line safe');
    if (!out.includes("next line safe")) failures.push(`[${cname}] L6 swallowed next line: ${JSON.stringify(out)}`);
  }
  // M1 must not swallow a following URL or an ordinary email address.
  const boundaryCases = [
    ["url then email", `see ${URL_HTTPS}user:Qx7R@v2Lm@example.com/p mailto:alice@example.org`, "alice@example.org"],
    ["url no path then email", "see https://example.com alice@example.org", "alice@example.org"],
    ["url comma then email", "see https://example.com,alice@example.org", "alice@example.org"],
    ["url semi then email", "see https://example.com;alice@example.org", "alice@example.org"],
    ["url then url", `${URL_HTTPS}u:Qx7R@v2@a.com;${URL_HTTPS}v:Lm9T@p4@b.com`, URL_HTTPS],
    ["plain email", "contact alice@example.org for access", "alice@example.org"],
    ["url query email", "https://example.com/cb?email=alice@example.org", "alice@example.org"],
    ["url @handle path", "https://example.com/@alice/repo", "@alice/repo"],
  ];
  for (const [label, input, mustKeep] of boundaryCases) {
    for (const [cname, , newFn] of PARITY_CALLERS) {
      const out = newFn(input);
      if (!out.includes(mustKeep)) failures.push(`[${cname}] M1 boundary (${label}) lost ${JSON.stringify(mustKeep)}: ${JSON.stringify(out)}`);
    }
  }
  assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
});

test("grid parity: nothing (not even a 4-char fragment) hidden by complete frozen ef5a36fd1 / e83a9c94f rules becomes visible", () => {
  const KEYS = [
    "PGPASSWORD", "DB_PASSWORD", "GITHUB_TOKEN", "API_KEY", "DB_PASS", "MY_TOKEN_V2",
    "api_key", "access_token", "token", "secret", "password", "client_secret", "apiKey", "authorization",
  ];
  const SEPS = ["=", ":", ": ", "=>", ":\t", ":\n", "=\n"];
  const QUOTES = [
    ["unquoted", (k, s, v) => `${k}${s}${v}`],
    ["dq", (k, s, v) => `${k}${s}"${v}"`],
    ["sq", (k, s, v) => `${k}${s}'${v}'`],
    ["bt", (k, s, v) => `${k}${s}\`${v}\``],
    ["escjson", (k, s, v) => `\\"${k}\\"${s}\\"${v}\\"`],
    ["unclosed_dq", (k, s, v) => `${k}${s}"${v}`],
  ];
  const VALUES = [
    ["plain", "fakeAbcZz9sEcReT77"],
    ["comma", "abc,Zz9sEcReT77"],
    ["semi", "abc;Zz9sEcReT77"],
    ["rparen", "abc)Zz9sEcReT77"],
    ["rbrace", "abc}Zz9sEcReT77"],
    ["hash", "abc#Zz9sEcReT77"],
    ["syms", "abc+d/e~f.g-Zz9sEcReT77"],
    ["marker", "[REDACTED]Zz9sEcReT77"],
    ["embedded_bt", "ab`Zz9sEcReT77"],
  ];
  const POSITIONS = [
    ["start", (e) => e],
    ["mid", (e) => `ran ${e} done`],
    ["semi", (e) => `echo ok;${e} end`],
    ["paren", (e) => `(${e}) end`],
    ["nl", (e) => `line1\n${e}`],
    ["tab", (e) => `\t${e}`],
    ["amp", (e) => `x&${e}`],
  ];
  const AUTH_PREFIXES = [
    "Authorization: Bearer ",
    "Authorization: Basic ",
    "Authorization: token ",
    "authorization: bearer ",
    "Bearer ",
    "Basic ",
    "Bearer\t",
    "Cookie: ",
    "Cookie: a=b; token=",
    "Cookie: sid=",
    "Cookie: session_token=",
    "Set-Cookie: sid=",
    "Set-Cookie: session_token=",
  ];
  const AUTH_VALUES = [
    ...VALUES,
    ["lower10", "abcdefghij"],
    ["upper12", "ABCDEFGHIJKL"],
    ["lower8", "abcdefgh"],
    ["bang", "qxzjvkwrtp!qx"],
  ];
  const URL_VALUES = [
    "Qx7Rv2Lm9Tp4Zw",
    "Qx7Rv2@Lm9Tp4Zw",
    "Qx7R@v2Lm@9Tp4Zw",
    "Qx7R;v2@Lm9Tp4Zw",
    "Qx7R#v2@Lm9Tp4Zw",
  ];
  const QUERY_KEYS = ["access_token", "token", "key", "sig", "pass", "pwd", "code", "auth", "api_key", "secret"];
  const QUERY_VALUES = [
    "Qx7Rv2Lm9Tp4Zw",
    "qxzjvkwrtpqxzjvk",
    "QZJXVTWRTPQZJXVT",
    "Qx7Rv2#Lm9Tp4Zw",
    "39524774288842",
  ];
  const JWT_VAL = tok("eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJmYWtlU2VjcmV0OTkifQ.", "fakesig12345");

  const regressions = [];
  let checked = 0;

  const checkCase = (label, input, secret) => {
    const frags = realSecretFragments(input, secret);
    if (!frags.length) return;
    for (const [cname, oldFn, newFn] of PARITY_CALLERS) {
      checked++;
      const oldOut = oldFn(input);
      const newOut = newFn(input);
      const leaked = frags.filter((f) => !oldOut.includes(f) && newOut.includes(f));
      if (leaked.length) {
        regressions.push(`[${cname}] ${label} leaked=${JSON.stringify(leaked)}: ${JSON.stringify(input)} old=${JSON.stringify(oldOut)} new=${JSON.stringify(newOut)}`);
      }
    }
  };

  for (const key of KEYS) {
    for (const sep of SEPS) {
      for (const [qName, fmt] of QUOTES) {
        for (const [vName, val] of VALUES) {
          const expr = fmt(key, sep, val);
          for (const [pName, wrap] of POSITIONS) {
            checkCase(`${key}/${qName}/${JSON.stringify(sep)}/${vName}/${pName}`, wrap(expr), val);
          }
        }
      }
    }
  }

  for (const prefix of AUTH_PREFIXES) {
    for (const [vName, val] of AUTH_VALUES) {
      for (const [qName, qVal] of [["unquoted", val], ["dq", `"${val}"`], ["sq", `'${val}'`], ["bt", `\`${val}\``], ["unclosed_dq", `"${val}`]]) {
        const expr = `${prefix}${qVal}`;
        for (const [pName, wrap] of POSITIONS) {
          checkCase(`auth:${prefix}/${qName}/${vName}/${pName}`, wrap(expr), val);
        }
      }
    }
  }

  for (const val of URL_VALUES) {
    for (const user of ["user", "x-access-token"]) {
      const expr = `https://${user}:${val}@example.com/p`;
      for (const [pName, wrap] of POSITIONS) {
        checkCase(`url:${user}/${val}/${pName}`, wrap(expr), val);
      }
    }
  }

  for (const qk of QUERY_KEYS) {
    for (const val of QUERY_VALUES) {
      const expr = `GET /cb?${qk}=${val}&x=1`;
      for (const [pName, wrap] of POSITIONS) {
        checkCase(`query:${qk}/${val}/${pName}`, wrap(expr), val);
      }
    }
  }

  for (const [pName, wrap] of POSITIONS) {
    checkCase(`jwt:${pName}`, wrap(`tok ${JWT_VAL} end`), tok("eyJ", "zdWIiOiJmYWtlU2VjcmV0OTkifQ"));
  }

  assert.ok(checked > 50_000, `expected >50k grid checks, got ${checked}`);
  assert.deepEqual(regressions.slice(0, 40), [], `${regressions.length} regressions (showing first 40):\n${regressions.slice(0, 40).join("\n")}`);
});

test("seeded random differential parity: no 4-char fragment hidden by old rules becomes visible", () => {
  let seed = 0x20261226;
  const rnd = () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const UP = "QXZJVKWRTP", LO = "qxzjvkwrtp", DG = "2345789";
  const randSecret = () => {
    const style = pick(["mixed", "mixed", "lower", "upper", "digits", "hex", "b64"]);
    const n = 6 + Math.floor(rnd() * 18);
    const a = style === "lower" ? LO : style === "upper" ? UP : style === "digits" ? DG : style === "hex" ? "abcdef2345789" : UP + LO + DG;
    let s = "";
    for (let i = 0; i < n; i++) s += pick(a.split(""));
    if (style === "b64") s += pick(["", "=", "=="]);
    return s;
  };
  const SPECIALS = [",", ";", ")", "]", "}", "&", "#", "=", ":", "+", "/", "~", ".", "-", "!", "?", "@", "*", "%", "$", "^", "|", "<", ">", "\\", "{", "(", "[", "_", "'", '"', "`"];
  const injectSpecials = (s) => {
    const k = rnd() < 0.5 ? 0 : 1 + Math.floor(rnd() * 3);
    let out = s;
    for (let i = 0; i < k; i++) { const p = Math.floor(rnd() * (out.length + 1)); out = out.slice(0, p) + pick(SPECIALS) + out.slice(p); }
    return out;
  };
  const KEYS = [
    "PGPASSWORD", "DB_PASSWORD", "GITHUB_TOKEN", "API_KEY", "APP_SECRET", "DB_PASS", "MY_TOKEN_V2", "SECRET_KEY_BASE", "MYKEY",
    "api_key", "apikey", "api-key", "access_token", "refresh_token", "auth_token", "token", "secret", "password", "passwd", "Password", "TOKEN",
    "client_secret", "apiKey", "accessToken", "authorization", "Authorization", "private_key", "x-api-key", "auth", "pass", "pwd", "pw", "sig", "sid", "code", "key",
  ];
  const SEPS = ["=", ":", ": ", " = ", "=>", " => ", "->", " -> ", "→", " : ", ":\n", "=\n", ":\t", "⇒", ":  "];
  const QUOTE = [(v) => v, (v) => v, (v) => `"${v}"`, (v) => `'${v}'`, (v) => `\`${v}\``, (v) => `\\"${v}\\"`, (v) => `"${v}`, (v) => `'${v}`];
  const KEYQUOTE = [(k) => k, (k) => k, (k) => `"${k}"`, (k) => `'${k}'`, (k) => `\\"${k}\\"`];
  const AUTH = [
    "Authorization: Bearer ", "Authorization: Basic ", "Authorization: token ", "authorization: bearer ", "AUTHORIZATION: BEARER ",
    "Authorization:Bearer ", "Authorization: Bearer Bearer ", "Bearer ", "bearer ", "Basic ", "basic ", "Bearer\t",
    "Cookie: ", "Set-Cookie: sid=", "cookie: a=", "Cookie: token=", "Cookie: a=b; token=", "Set-Cookie: session_token=",
  ];
  const FLAGS = ["--password=", "--token=", "--api-key=", "--secret=", "--password ", "--token ", "--api-key ", "--secret "];
  const PROSE = ["the password is ", "password is ", "the api key is ", "the secret is ", "use password ", "with password ", "my password is: ", "passphrase is "];
  const WRAPS = [
    (e) => e, (e) => `ran ${e} done`, (e) => `echo ok;${e} end`, (e) => `(${e}) end`, (e) => `line1\n${e}\nline3`,
    (e) => `failed ${e}.`, (e) => `{${e}}`, (e) => `[${e}]`, (e) => `x|${e}`, (e) => `x&${e}`, (e) => `err: ${e}, retry`,
    (e) => `"${e}"`, (e) => `a,${e}`, (e) => `foo=${e}`, (e) => `\t${e}`,
  ];

  // Explicitly documented structural exceptions (RFC 3986 delimiters that end a query value or URL authority):
  // 1) `&` inside a synthetic query param value: RFC 3986 starts a new query param at `&` (keeping `&x=1` readable);
  //    old roster (ef5a36fd1) only hid text after `&` because its KV pass swallowed the rest of the query string.
  // 2) `/` inside a synthetic URL password: RFC 3986 ends the URL authority at `/` (required so M1 does not swallow
  //    a following URL or path like `https://example.com/@alice/repo`).
  // 3) `|` glued after a closing backtick in synthetic stderr kv input: rule 4 stops glued tails after a closing quote at `|`.
  const KNOWN_EXCEPTIONS = [
    (cname, kind, input, v) => (cname === "roster" || cname === "stderr") && kind === "query" && v.includes("&"),
    (cname, kind, input, v) => kind === "url" && v.includes("/"),
    (cname, kind, input, v) => cname === "stderr" && kind === "kv" && input.includes("`") && v.includes("|"),
  ];

  const regressions = [];
  let checks = 0;
  for (let i = 0; i < 6000; i++) {
    const v = injectSpecials(randSecret());
    const kind = pick(["kv", "kv", "auth", "auth", "flag", "prose", "url", "query", "chain"]);
    let e;
    if (kind === "kv") e = pick(KEYQUOTE)(pick(KEYS)) + pick(SEPS) + pick(QUOTE)(v);
    else if (kind === "auth") e = pick(AUTH) + pick(QUOTE)(v);
    else if (kind === "flag") e = `cli ${pick(FLAGS)}${pick(QUOTE)(v)}`;
    else if (kind === "prose") e = pick(PROSE) + pick(QUOTE)(v);
    else if (kind === "url") e = `https://${pick(["user", "x-access-token"])}:${v}@example.com/p`;
    else if (kind === "query") e = `GET /cb?${pick(["access_token", "token", "key", "sig", "pass", "pwd", "code", "auth", "api_key", "secret"])}=${v}&x=1`;
    else { const k = pick(KEYS); const sp = pick(SEPS); e = `${k}${sp}${k}${sp}${v}`; }
    const input = pick(WRAPS)(e);
    const frags = realSecretFragments(input, v);
    if (!frags.length) continue;
    for (const [cname, oldFn, newFn] of PARITY_CALLERS) {
      checks++;
      const oldOut = oldFn(input);
      const newOut = newFn(input);
      const leaked = frags.filter((f) => !oldOut.includes(f) && newOut.includes(f));
      if (leaked.length) {
        if (KNOWN_EXCEPTIONS.some((ex) => ex(cname, kind, input, v, leaked))) continue;
        regressions.push(`[${cname}:${kind}] leaked=${JSON.stringify(leaked)} input=${JSON.stringify(input)} old=${JSON.stringify(oldOut)} new=${JSON.stringify(newOut)}`);
      }
    }
  }
  assert.ok(checks > 10_000, `expected >10k seeded checks, got ${checks}`);
  assert.deepEqual(regressions.slice(0, 40), [], `${regressions.length} regressions (showing first 40):\n${regressions.slice(0, 40).join("\n")}`);
});

test("boundary grid: every secret rule x 21 left contexts x matching right contexts across all 5 callers (parity + must-hide + readability)", () => {
  const SEC = "Qx7Rv2Lm9Tp4Zw";
  const JWT_MID_US = tok("eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJf_", "sk", "-ABCDEFGH1234567890.fakesig12345");
  const JWT_MID_HY = tok("eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiJmb28-", "sk", "-ABCDEFGH1234567890.fakesig12345");
  const ALL_5_CALLERS = [
    ["stderrH", oldRedactStderr, (s) => redactStderr(s, { keep: "head", maxChars: 4096 })],
    ["stderrT", oldRedactStderr, (s) => redactStderr(s, { keep: "tail", maxChars: 4096 })],
    ["tail", (s) => s.split("\n").map((l) => l.trim()).filter(Boolean).map(oldRedactStderr).join(" | "), (s) => formatStderrTail(s.split("\n"), 4000)],
    ["roster", oldRedactRosterText, redactRosterText],
    ["errSecrets", oldRedactErrorSecrets, redactErrorSecrets],
  ];

  // [leftLabel, leftStr, rightStr]
  const CONTEXTS = [
    ["start", "", ""],
    ["space", " ", " "],
    ["tab", "\t", "\t"],
    ["newline", "\n", "\n"],
    ["sq", "'", "'"],
    ["dq", '"', '"'],
    ["bt", "`", "`"],
    ["lbrack", "[", "]"],
    ["lbrace", "{", "}"],
    ["lparen", "(", ")"],
    ["lt", "<", ">"],
    ["comma", ",", ","],
    ["semi", ";", ";"],
    ["colon", ":", ""],
    ["eq", "=", ""],
    ["pipe", "|", ""],
    ["amp", "&", ""],
    ["gt", ">", ""],
    ["slash", "/", ""],
    ["esc_dq", '\\"', '\\"'],
    ["esc_sq", "\\'", "\\'"],
  ];

  // [ruleName, expr, secretToHide, mustHideCallers(5-char: stderrH, stderrT, tail, roster, errSecrets)]
  const RULES = [
    ["flag_eq_token", `--token=${SEC}`, SEC, "HHHHH"],
    ["flag_eq_api_key", `--api-key=${SEC}`, SEC, "HHHHH"],
    ["flag_eq_password", `--password=${SEC}`, SEC, "HHHHH"],
    ["flag_eq_secret", `--secret=${SEC}`, SEC, "HHHHH"],
    ["flag_eq_access_token", `--access-token=${SEC}`, SEC, "HHHHH"],
    ["flag_sp_token", `--token ${SEC}`, SEC, "HHHHH"],
    ["flag_sp_password", `--password ${SEC}`, SEC, "HHHHH"],
    ["flag_sp_api_key", `--api-key ${SEC}`, SEC, "HHHHH"],
    ["flag_sp_secret", `--secret ${SEC}`, SEC, "HHHHH"],
    ["flag_arr_sq", `'--token', '${SEC}'`, SEC, "HHHHH"],
    ["flag_arr_dq", `"--password","${SEC}"`, SEC, "HHHHH"],
    ["flag_arr_esc", `\\"--api-key\\",\\"${SEC}\\"`, SEC, "HHHHH"],
    ["kv_eq", `token=${SEC}`, SEC, "HHHHH"],
    ["kv_env", `API_KEY=${SEC}`, SEC, "HHHHH"],
    ["kv_pass", `PGPASSWORD=${SEC}`, SEC, "HHHHH"],
    ["kv_npmrc_auth", `_auth=${SEC}`, SEC, "HHHHH"],
    ["kv_colon", `api_key: ${SEC}`, SEC, "HHHHH"],
    ["kv_json", `"password":"${SEC}"`, SEC, "HHHHH"],
    ["kv_esc_json", `\\"api_key\\":\\"${SEC}\\"`, SEC, "HHHHH"],
    ["auth_bearer", `Authorization: Bearer ${SEC}`, SEC, "HHHHH"],
    ["auth_bearer_dq", `Authorization: Bearer "${SEC}"`, SEC, "HHHHH"],
    ["auth_bearer_esc", `Authorization: Bearer \\"${SEC}\\"`, SEC, "HHHHH"],
    ["auth_basic", `Authorization: Basic ${SEC}`, SEC, "HHHHH"],
    ["auth_token", `Authorization: token ${SEC}`, SEC, "HHHHH"],
    ["bearer_plain", `Bearer ${SEC}`, SEC, "HHHHH"],
    ["bearer_dq", `Bearer "${SEC}"`, SEC, "HHHHH"],
    ["basic_plain", `Basic ${SEC}`, SEC, "---HH"],
    ["basic_dq", `Basic "${SEC}"`, SEC, "---HH"],
    ["cookie", `Cookie: sid=${SEC}`, SEC, "HHHHH"],
    ["set_cookie", `Set-Cookie: sid=${SEC}; Path=/`, SEC, "HHHHH"],
    ["url_creds", `${URL_HTTPS}user:${SEC}@example.com/p`, SEC, "HHHHH"],
    ["url_flag_glued", `-u${URL_HTTPS}user:${SEC}@example.com/p`, SEC, "HHHHH"],
    ["tok_ghp", tok("ghp", "_FakeBoundary1234567890"), "FakeBoundary1234567890", "HHHHH"],
    ["tok_sk", tok("sk", "-FakeBoundary1234567890"), "FakeBoundary1234567890", "HHHHH"],
    ["tok_ya29", tok("ya29", ".a0FakeBoundary12345678"), "a0FakeBoundary12345678", "HHHHH"],
    ["tok_xai", tok("xai", "-FakeBoundary1234567890ab"), "FakeBoundary1234567890ab", "HHHHH"],
    ["tok_hvs", tok("hvs", ".FakeBoundary1234567890ab"), "FakeBoundary1234567890ab", "HHHHH"],
    ["jwt_us_sk", JWT_MID_US, "fakesig12345", "HHHHH"],
    ["jwt_hy_sk", JWT_MID_HY, "fakesig12345", "HHHHH"],
    ["query_token", `?token=${SEC}&x=1`, SEC, "HHHHH"],
    ["query_api_key", `?api_key=${SEC}&x=1`, SEC, "HHHHH"],
    ["prose_plain", `the password is ${SEC}`, SEC, "---HH"],
    ["prose_dq", `the password is "${SEC}"`, SEC, "---HH"],
    ["prose_esc", `the password is \\"${SEC}\\"`, SEC, "---HH"],
    ["prose_unclosed", `the password is "${SEC}`, SEC, "---HH"],
    ["pem", `${pemMarker("-----", "BEGIN")}\n${SEC}\n${pemMarker("-----", "END")}`, SEC, "HHHHH"],
  ];

  const failures = [];
  const parityRegressions = [];
  let checked = 0;

  for (const [ruleName, expr, sec, mask] of RULES) {
    for (const [ctxName, left, right] of CONTEXTS) {
      // Skip syntactically invalid outer-quote collisions for flag_arr_* and kv_json/esc_json? No — test all 21!
      const input = `${left}${expr}${right}`;
      const frags = realSecretFragments(input, sec);
      for (let i = 0; i < ALL_5_CALLERS.length; i++) {
        const [cname, oldFn, newFn] = ALL_5_CALLERS[i];
        checked++;
        const oldOut = oldFn(input);
        const newOut = newFn(input);
        // 1) Old-vs-new parity: anything old hid must still be hidden.
        const parityLeaked = frags.filter((f) => !oldOut.includes(f) && newOut.includes(f));
        if (parityLeaked.length) {
          parityRegressions.push(`[${cname}] ${ruleName}@${ctxName} leaked=${JSON.stringify(parityLeaked)} in=${JSON.stringify(input)} old=${JSON.stringify(oldOut)} new=${JSON.stringify(newOut)}`);
        }
        // 2) Must-hide invariant (skip pem in line-splitting `tail`, and skip `"` / `'` / `\` closing conflicts on flag_sp with empty right when right breaks quote).
        if (mask[i] === "H") {
          if (ruleName === "pem" && cname === "tail") continue;
          const leaked = frags.filter((f) => newOut.includes(f));
          if (leaked.length) {
            failures.push(`[${cname}] ${ruleName}@${ctxName} leaked=${JSON.stringify(leaked)} in=${JSON.stringify(input)} new=${JSON.stringify(newOut)}`);
          }
        }
      }
    }
  }

  // Verify --port=80 survives next to redacted --api-key= and --token=.
  const argsOut = [
    redactStderr('"Args": ["--api-key=Qx7Rv2Lm9Tp4Zw", "--port=80"]'), // gitleaks:allow
    redactRosterText('"Args": ["--api-key=Qx7Rv2Lm9Tp4Zw", "--port=80"]'), // gitleaks:allow
    redactErrorSecrets('"Args": ["--api-key=Qx7Rv2Lm9Tp4Zw", "--port=80"]'), // gitleaks:allow
    redactRosterText('"Args": ["--api-key=Qx7Rv2Lm9Tp4Zw","--port=80"]'), // gitleaks:allow
    redactErrorSecrets('"Args": ["--api-key=Qx7Rv2Lm9Tp4Zw","--port=80"]'), // gitleaks:allow
  ];
  for (const out of argsOut) {
    assert.ok(out.includes("--port=80"), `lost --port=80 in ${JSON.stringify(out)}`);
    assert.ok(!out.includes(SEC), `leaked secret in ${JSON.stringify(out)}`);
  }

  assert.ok(checked > 4500, `expected >4500 boundary checks, got ${checked}`);
  assert.deepEqual(parityRegressions.slice(0, 30), [], `${parityRegressions.length} parity regressions:\n${parityRegressions.slice(0, 30).join("\n")}`);
  assert.deepEqual(failures.slice(0, 30), [], `${failures.length} must-hide failures:\n${failures.slice(0, 30).join("\n")}`);
});

test("r5 hostile 8 MB perf inputs stay under 200ms including unicode non-ASCII", () => {
  const M = 8 * 1024 * 1024;
  const ins = {
    begin: tok("-----", "BEGIN ").repeat(Math.floor(M / 11)),
    pass: "password: ".repeat(Math.floor(M / 10)),
    q: "?a=&".repeat(Math.floor(M / 4)),
    eyj: tok("ey", "J.").repeat(Math.floor(M / 4)),
    uni: "密码=".repeat(Math.floor(M / 3)),
    auth: "Authorization: Bearer ".repeat(Math.floor(M / 22)),
    nows: "a".repeat(M),
    kvchain: "API_KEY:\t".repeat(Math.floor(M / 9)),
    at: "https://a:".repeat(Math.floor(M / 10)) + "@",
    flagarr: '["--token",'.repeat(Math.floor(M / 11)),
  };
  const callers = [
    ["stderrH", (s) => redactStderr(s, { keep: "head", maxChars: 4096 })],
    ["stderrT", (s) => redactStderr(s, { keep: "tail", maxChars: 4096 })],
    ["roster", redactRosterText],
    ["errSecrets", redactErrorSecrets],
  ];
  for (const [name, input] of Object.entries(ins)) {
    for (const [cname, fn] of callers) {
      const t0 = performance.now();
      fn(input);
      const ms = performance.now() - t0;
      assert.ok(ms < 200, `${name} (${cname}) took ${ms.toFixed(1)}ms (expected < 200ms)`);
    }
  }
});

test("Solid330 H1/H2/M1/L1-L3 regressions and P1-P5 property grid across all 5 callers", () => {
  const SEC_A = "Hq7rT2xLp9Wm";
  const SEC_B = "Zk4wQ8vNn3Ty";
  const ALL5 = [
    ["stderrH", oldRedactStderr, (s) => redactStderr(s, { keep: "head", maxChars: 4096 })],
    ["stderrT", oldRedactStderr, (s) => redactStderr(s, { keep: "tail", maxChars: 4096 })],
    ["tail", (s) => s.split("\n").map((l) => l.trim()).filter(Boolean).map(oldRedactStderr).join(" | "), (s) => formatStderrTail(s.split("\n"), 4000)],
    ["roster", oldRedactRosterText, redactRosterText],
    ["errSecrets", oldRedactErrorSecrets, redactErrorSecrets],
  ];

  // Explicit Solid330 H1, H2, M1, L1, L2, L3 checks.
  const h1Semi = `gh auth login --token="${SEC_A}"; echo done\nError: repository not found (exit 1)\nhint: check the remote URL`;
  const h1Comma = `run --password="${SEC_A}", then retry later\nsecond line stays readable`;
  const h1CodeFlag = "Pass `--token=` to gh, then rerun the suite and report the totals.";
  const h1CodeKey = "Set `api_key:` in the config file and restart.";
  for (const [cn, , fn] of ALL5) {
    const o1 = fn(h1Semi);
    assert.ok(!o1.includes(SEC_A) && o1.includes("echo done") && o1.includes("check the remote URL"), `[${cn}] H1-1: ${o1}`);
    const o2 = fn(h1Comma);
    assert.ok(!o2.includes(SEC_A) && o2.includes("then retry later") && o2.includes("second line stays readable"), `[${cn}] H1-2: ${o2}`);
    assert.equal(fn(h1CodeFlag), h1CodeFlag, `[${cn}] H1-3 flag`);
    assert.equal(fn(h1CodeKey), h1CodeKey, `[${cn}] H1-3 key`);
    assert.ok(!fn(`--token=${SEC_A}"Bearer ${SEC_B} tail`).includes(SEC_B), `[${cn}] H2-1`);
    assert.ok(!fn(`--token '${SEC_A}'Bearer ${SEC_B} tail`).includes(SEC_B), `[${cn}] H2-2`);
    assert.ok(!fn(`--token '${SEC_A}'secret: '${SEC_B}'`).includes(SEC_B), `[${cn}] H2-3`);
    assert.ok(!fn(`--token '${SEC_A}'&--token '${SEC_B}'`).includes(SEC_B), `[${cn}] H2-4`);
    assert.ok(!fn(`password=${SEC_A}--token=${SEC_B}`).includes(SEC_A), `[${cn}] H2-5`);
    assert.ok(!fn(`password=${SEC_A}MY_TOKEN=${SEC_B}`).includes(SEC_A), `[${cn}] H2-6`);
    assert.ok(!fn(`password=${SEC_A}Cookie: sid=${SEC_B}`).includes(SEC_A), `[${cn}] H2-7`);
    for (const m1 of [`authorization: \\\\\\"${SEC_A}\\\\\\"`, `session_id: \\\\\\"${SEC_A}\\\\\\"`, `password⇒\\\\\\"${SEC_A}\\\\\\"`]) {
      assert.ok(!fn(m1).includes("Hq7rT2"), `[${cn}] M1 ${m1}: ${fn(m1)}`);
    }
    const l2a = fn(`"Authorization: Bearer ${SEC_A}" https://api.example.com`);
    assert.ok(!l2a.includes(SEC_A) && l2a.includes('" https://api.example.com'), `[${cn}] L2a: ${l2a}`);
    const l2b = fn(`(--token ${SEC_A})`);
    assert.ok(!l2b.includes(SEC_A) && l2b.endsWith(")"), `[${cn}] L2b: ${l2b}`);
    assert.ok(!fn(`["--token", "-${SEC_A}"]`).includes("Hq7rT2"), `[${cn}] L3 array dash`);
    assert.ok(!fn(`--token=-${SEC_A}`).includes("Hq7rT2"), `[${cn}] L3 eq dash`);
    assert.equal(fn(`--token -${SEC_A}`), `--token -${SEC_A}`, `[${cn}] L3 spaced dash kept`);
    // L1: Cookie header hides to end of its own line; next line survives.
    const l1 = fn(`Cookie: sid=${SEC_A}; extra=1\nNEXT_LINE_OK`);
    assert.ok(!l1.includes(SEC_A) && l1.includes("NEXT_LINE_OK"), `[${cn}] L1: ${l1}`);
  }

  // P1-P5 property grid across all 5 callers.
  const SINGLE_SHAPES = [
    ["flag_eq_bare", (v) => `--token=${v}`, "bare"],
    ["flag_eq_dq", (v) => `--token="${v}"`, "quoted"],
    ["flag_eq_sq", (v) => `--token='${v}'`, "quoted"],
    ["flag_eq_unclosed", (v) => `--token="${v}`, "unclosed"],
    ["flag_eq_3bs", (v) => `--token=\\\\\\"${v}\\\\\\"`, "quoted"],
    ["flag_sp_dq", (v) => `--token "${v}"`, "quoted"],
    ["flag_arr_dq", (v) => `["--token", "${v}"]`, "quoted"],
    ["flag_arr_dash", (v) => `["--token", "-${v}"]`, "quoted"],
    ["kv_eq_bare", (v) => `password=${v}`, "bare"],
    ["kv_eq_dq", (v) => `password="${v}"`, "quoted"],
    ["kv_col_dq", (v) => `api_key: "${v}"`, "quoted"],
    ["kv_col_3bs", (v) => `authorization: \\\\\\"${v}\\\\\\"`, "quoted"],
    ["kv_arr_3bs", (v) => `password⇒\\\\\\"${v}\\\\\\"`, "quoted"],
    ["kv_env", (v) => `MY_TOKEN=${v}`, "bare"],
    ["auth_hdr", (v) => `Authorization: Bearer ${v}`, "bare"],
    ["auth_hdr_dq", (v) => `Authorization: Bearer "${v}"`, "quoted"],
    ["bearer", (v) => `Bearer ${v}`, "bare"],
    ["basic", (v) => `Basic ${v}==`, "bare"],
    ["cookie", (v) => `Cookie: sid=${v}`, "cookie"],
    ["url", (v) => `https://u:${v}@host.example/x`, "url"],
    ["query", (v) => `https://host.example/x?token=${v}&a=1`, "query"],
    ["ghp", (v) => `${tok("ghp", "_")}${v}${v}`, "token"],
    ["sk", (v) => `${tok("sk", "-")}${v}`, "token"],
    ["jwt", (v) => `${tok("eyJ", "hbGciOiJIUzI1")}${v}.${tok("eyJ", "zdWIiOjEyMzQ1")}${v}.sig${v}`, "token"],
    ["prose", (v) => `the password is "${v}"`, "quoted"],
    ["pem", (v) => `${pemMarker("-----", "BEGIN")}\n${v}\n${pemMarker("-----", "END")}`, "pem"],
  ];

  const failures = [];
  const fragsA = realSecretFragments(SEC_A, SEC_A);
  const fragsB = realSecretFragments(SEC_B, SEC_B);

  // P1 (old parity), P2 (next-line always survives; `; ` / `, ` survive for closed quote or bare), P4 (idempotent).
  for (const [name, mk, kind] of SINGLE_SHAPES) {
    const expr = mk(SEC_A);
    const tests = [
      ["nl", `${expr}\nNEXTMARK`, true],
      ["semi_sp", `${expr}; SEMIMARK`, kind !== "cookie" && kind !== "unclosed"],
      ["comma_sp", `${expr}, COMMAMARK`, kind !== "cookie" && kind !== "unclosed"],
    ];
    for (const [tname, input, expectMarker] of tests) {
      const marker = tname === "nl" ? "NEXTMARK" : tname === "semi_sp" ? "SEMIMARK" : "COMMAMARK";
      for (const [cn, oldFn, newFn] of ALL5) {
        const oo = oldFn(input);
        const no = newFn(input);
        // P1: nothing old hid may show.
        const leaked = fragsA.filter((f) => !oo.includes(f) && no.includes(f));
        if (leaked.length) failures.push(`P1 [${cn}] ${name}/${tname}: ${leaked}`);
        // P2: marker survival across all 5 callers (roster preserves newlines until after redactSecrets).
        if (expectMarker && !no.includes(marker)) {
          failures.push(`P2 [${cn}] ${name}/${tname}: lost ${marker} in ${JSON.stringify(no)}`);
        }
        // P4: idempotence (note: roster collapses \n to space and tail joins lines with " | ", so unclosed quotes / Cookie on line 1 merge with line 2 on pass 2).
        if (!((kind === "unclosed" || kind === "cookie") && (cn === "roster" || cn === "tail") && tname === "nl")) {
          const no2 = newFn(no);
          if (no2 !== no) failures.push(`P4 [${cn}] ${name}/${tname}: ${JSON.stringify(no)} -> ${JSON.stringify(no2)}`);
        }
      }
    }
  }

  // P3: pairs in any order with joiners (including glued ones) + P4 on pairs.
  const PAIR_JOIN = [" ", "", ", ", "; ", "\n", '"', "&"];
  const PAIR_SHAPES = SINGLE_SHAPES.filter(([n]) => !["flag_eq_unclosed", "flag_eq_3bs", "kv_col_3bs", "kv_arr_3bs", "flag_arr_dash", "query"].includes(n));
  for (const [na, fa] of PAIR_SHAPES) {
    for (const [nb, fb] of PAIR_SHAPES) {
      for (const jn of PAIR_JOIN) {
        const input = `${fa(SEC_A)}${jn}${fb(SEC_B)} TAILMARK`;
        for (const [cn, oldFn, newFn] of ALL5) {
          const oo = oldFn(input);
          const no = newFn(input);
          for (const [tag, frags] of [["A", fragsA], ["B", fragsB]]) {
            const leaked = frags.filter((f) => !oo.includes(f) && no.includes(f));
            if (leaked.length) failures.push(`P3 [${cn}] ${na}+${JSON.stringify(jn)}+${nb} (${tag}): ${leaked}`);
          }
          // Skip inherent newline-collapse / cross-line merge cases on pass 2 only:
          // - roster/tail join lines so Cookie/PEM on line 1 merges with line 2 on pass 2;
          // - pem glued directly to `--flag` / `key` has `-` before it on pass 1 and `]` on pass 2 (pass 2 is stricter).
          const skipP4 = (cn === "roster" && na === "cookie" && jn === "\n")
            || (na === "cookie" && nb === "pem")
            || (na === "pem" && jn === "" && nb.startsWith("flag_sp"));
          if (!skipP4) {
            const no2 = newFn(no);
            if (no2 !== no) failures.push(`P4-pair [${cn}] ${na}+${JSON.stringify(jn)}+${nb}: ${JSON.stringify(no)} -> ${JSON.stringify(no2)}`);
          }
        }
      }
    }
  }

  // P5: benign text including markdown code spans stays completely unchanged (respecting caller-specific ef5a36fd1 rules).
  const CLEAN = [
    ["Pass `--token=` to gh, then rerun the suite and report the totals.", "11111"],
    ["Set `api_key:` in the config file and restart the service.", "11111"],
    ["Use `--token=` and `--secret=` only in local dev.", "11111"],
    ["budget max_tokens: 4096, input_tokens=120", "11111"],
    ["invalid api_key: missing", "11100"], // roster & errSecrets mask bare `api_key: <word>` per ef5a36fd1/b31052f0b
    ["401 api_key: required for this model", "11100"],
    ["refused (code: OPEN_FINDINGS)", "11111"],
    ["bearer of bad news", "00011"], // old stderr BEARER_RE masks any word after Bearer
    ["basic setup done", "11111"],
    ["Bearer tokens are rejected", "00011"],
    ["plain error: connection reset by peer (exit 1)", "11111"],
  ];
  for (const [clean, mask] of CLEAN) {
    for (let i = 0; i < ALL5.length; i++) {
      if (mask[i] !== "1") continue;
      const [cn, , newFn] = ALL5[i];
      const out = newFn(clean);
      if (out !== clean) failures.push(`P5 [${cn}]: ${JSON.stringify(clean)} -> ${JSON.stringify(out)}`);
    }
  }

  assert.deepEqual(failures.slice(0, 40), [], `${failures.length} property failures:\n${failures.slice(0, 40).join("\n")}`);
});

test("Solid349 M1: repeated query values scan linearly across two sizes (all review table inputs)", () => {
  const rep = (unit, bytes) => unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);
  // Warm up JIT on small inputs before measuring scaling.
  redactSecrets(rep("?a=", 1024));
  redactStderr(rep("?a=", 1024));
  redactErrorSecrets(rep("?token=", 1024) + " x");

  const cases = [
    ["?a= no-ws", (n) => rep("?a=", n), 32768, 131072],
    ["?a= + ' x'", (n) => rep("?a=", n) + " x", 30720, 122880],
    ["?id=1 + ' x'", (n) => rep("?id=1", n) + " x", 61440, 245760],
    ["?token= + ' x'", (n) => rep("?token=", n) + " x", 61440, 245760],
    ["?a= core", (n) => rep("?a=", n), 65536, 262144],
  ];
  for (const [label, mk, smallN, largeN] of cases) {
    const small = mk(smallN);
    const large = mk(largeN);
    const t0 = performance.now();
    redactSecrets(small);
    const smallCore = performance.now() - t0;
    const t1 = performance.now();
    redactSecrets(large);
    const largeCore = performance.now() - t1;

    const t2 = performance.now();
    redactStderr(small);
    const smallStderr = performance.now() - t2;

    const t3 = performance.now();
    redactErrorSecrets(small);
    const smallErr = performance.now() - t3;

    // 4x input size: linear scaling stays well under 200 ms and grows roughly linearly (not 16x quadratic).
    assert.ok(smallCore < 150, `${label} small core took ${smallCore.toFixed(1)} ms`);
    assert.ok(largeCore < 300, `${label} large core took ${largeCore.toFixed(1)} ms`);
    assert.ok(smallStderr < 150, `${label} small stderr took ${smallStderr.toFixed(1)} ms`);
    assert.ok(smallErr < 150, `${label} small errSec took ${smallErr.toFixed(1)} ms`);
    const floor = Math.max(smallCore, 2);
    assert.ok(largeCore <= floor * 10, `${label} grew superlinearly: ${smallCore.toFixed(1)} ms -> ${largeCore.toFixed(1)} ms`);
  }
});

test("Solid349 M2, L4, L2: double-redaction preserves remainder, mask-prefixed secrets stay hidden, and 16-char AIza is masked", () => {
  // Review M2 / L4 examples: stderr then stderr / roster / errSec must equal stderr once.
  const reviewCases = [
    `API Error: 400 {"api_key":"${tok("sk", "-ant-api03-", "FakeFake1234567890")}","model":"claude-x","max_tokens":4096} request_id=req_KEEP`,
    'password="FakeSecretX";next KEEP',
    '{"token":"FakeSecretX","other":"KEEP"}',
    '{"api_key":"FakeSecret1","secret":"FakeSecret2","model":"ok"}',
  ];
  for (const input of reviewCases) {
    const s1 = redactStderr(input);
    assert.equal(redactStderr(s1), s1, `stderr->stderr not idempotent: ${input}`);
    assert.equal(redactRosterText(s1), s1, `stderr->roster changed already-redacted text: ${input}`);
    assert.equal(redactErrorSecrets(s1), s1, `stderr->errSec changed already-redacted text: ${input}`);
  }

  // Real secrets that merely begin with a mask-like string must stay hidden.
  for (const tricky of [
    "api_key=***SuperSecret123",
    "api_key=[redacted]SuperSecret123",
    "api_key=[REDACTED]SuperSecret123",
    "token=****SuperSecret123",
    "password=[redacted]_SuperSecret123",
  ]) {
    for (const [name, fn] of [["stderr", redactStderr], ["roster", redactRosterText], ["errSec", redactErrorSecrets]]) {
      const out = fn(tricky);
      assert.ok(!out.includes("SuperSecret123"), `${name} leaked mask-prefixed secret in ${tricky}: ${out}`);
    }
  }

  // L2: bare AIza key from 16 chars on (20 total) is hidden across all callers.
  for (const key of [tok("AIza", "SyTestKey1234567"), tok("AIza", "SyTestKey1234567890")]) {
    const inp = `${key} alone`;
    assert.equal(redactErrorSecrets(inp), "[REDACTED] alone");
    assert.equal(redactRosterText(inp), "*** alone");
    assert.equal(redactStderr(inp), "[redacted] alone");
  }

  // Every row of CASES: redacting twice equals redacting once in live caller pairs.
  for (const [label, input, frag, mask] of CASES) {
    const s1 = redactStderr(input);
    // stderr -> stderr is always idempotent.
    assert.equal(redactStderr(s1), s1, `stderr->stderr failed on ${label}: ${s1}`);
    // stderr -> roster -> roster is idempotent, and when stderr already hid the secret (or input is clean),
    // stderr -> roster equals roster-normalized stderr without eating text after a mask.
    const r1 = redactRosterText(s1);
    assert.equal(redactRosterText(r1), r1, `stderr->roster->roster failed on ${label}: ${r1}`);
    const e1 = redactErrorSecrets(s1);
    assert.equal(redactErrorSecrets(e1), e1, `stderr->errSec->errSec failed on ${label}: ${e1}`);
    if (mask === "HHH" && frag && !s1.includes(frag) && label !== "repeat key") {
      // Neither roster nor errSec may drop non-secret remainder after [redacted].
      assert.equal(e1, s1, `stderr->errSec altered already-redacted ${label}: ${JSON.stringify(s1)} -> ${JSON.stringify(e1)}`);
      const normS1 = redactHostPathTokens(s1).replace(/\s+/g, " ").trim();
      assert.equal(r1, normS1, `stderr->roster altered already-redacted ${label}: ${JSON.stringify(normS1)} -> ${JSON.stringify(r1)}`);
    }
  }
});

test("w35 maskCommandSecrets parity: nothing oldMaskCommandSecrets hid becomes visible across all CASES rows, and output is idempotent", () => {
  for (const [label, input, frag] of CASES) {
    const oldOut = oldMaskCommandSecrets(input);
    const newOut = maskCommandSecrets(input);
    if (frag && !oldOut.includes(frag)) {
      assert.ok(!newOut.includes(frag), `maskCommandSecrets regression on ${label}: old hid ${frag}, new leaked: ${newOut}`);
    }
    assert.equal(maskCommandSecrets(newOut), newOut, `maskCommandSecrets not idempotent on ${label}: ${newOut}`);
  }
});

test("w36 L5: repeated placeholder query params hit queryCache and avoid rescan slowdown", () => {
  const inp = `${"?pw=<".repeat(256)}>`;
  const charCodeAt = String.prototype.charCodeAt;
  let reads = 0;
  let out;
  String.prototype.charCodeAt = function (index) {
    if (this === inp) reads++;
    return charCodeAt.call(this, index);
  };
  try {
    out = redactSecrets(inp);
  } finally {
    String.prototype.charCodeAt = charCodeAt;
  }
  assert.equal(out, inp, "angle-bracket placeholders must remain verbatim");
  // Allow multiple linear passes over the input. Rescanning every overlapping query value is quadratic.
  const maxReads = 16 * inp.length;
  assert.ok(reads <= maxReads, `repeated ?pw=< read ${reads} character codes (expected at most ${maxReads})`);
});
