// Behavioral JVM parity & parsePing tests for VsPush.kt (rn-65ebc43435c6 L1/L2, idea-3833).
// Extracts the real constants and functions from src-tauri/android/VsPush.kt, compiles an Android
// libcore-faithful org.json stub jar (no network downloads; Android SDK android.jar only contains
// throwing stubs) onto the compile/run classpath, and runs:
// 1. UnifiedPush endpoint probe matrix against BOTH Kotlin and server/push-native.mjs.
// 2. Non-ASCII / non-printable-ASCII ntfyBase refusal checks (IDNA2003 vs UTS46 guard).
// 3. Strict parsePing behavioral tests (incl. duplicate keys & trailing tokens).
// Without a JDK/Kotlin toolchain, reports a clear skip reason via t.skip("...") — or fails when
// VS_REQUIRE_JDK=1.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, test } from "node:test";
import { validateNativePushEndpoint } from "../server/push-native.mjs";

const tmpBase = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpBase, { recursive: true });
const work = mkdtempSync(join(tmpBase, "and-push-ep-jvm-"));
after(() => { try { rmSync(work, { recursive: true, force: true }); } catch {} });

function findJava() {
  const candidates = [];
  if (process.env.JAVA_HOME) candidates.push(join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java"));
  const toolsDir = join(homedir(), ".vibesquad", "tools");
  if (existsSync(toolsDir)) {
    for (const entry of readdirSync(toolsDir).filter((n) => n.startsWith("jdk-")).sort().reverse()) {
      candidates.push(join(toolsDir, entry, "bin", process.platform === "win32" ? "java.exe" : "java"));
    }
  }
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  try {
    execFileSync("java", ["-version"], { stdio: "ignore" });
    return "java";
  } catch {
    return null;
  }
}

function findJar(modulesRoot, group, artifact, preferredVersion = null) {
  const dir = join(modulesRoot, group, artifact);
  if (!existsSync(dir)) return null;
  const versions = readdirSync(dir).sort().reverse();
  const ordered = preferredVersion && versions.includes(preferredVersion)
    ? [preferredVersion, ...versions.filter((v) => v !== preferredVersion)]
    : versions;
  for (const ver of ordered) {
    const verDir = join(dir, ver);
    for (const hash of readdirSync(verDir)) {
      const hashDir = join(verDir, hash);
      if (!existsSync(hashDir)) continue;
      const jar = join(hashDir, `${artifact}-${ver}.jar`);
      if (existsSync(jar)) return jar;
    }
  }
  return null;
}

function findKotlinToolchain() {
  const javaExe = findJava();
  if (!javaExe) return { reason: "no JDK found" };
  const gradleHomes = [
    process.env.GRADLE_USER_HOME,
    join(homedir(), ".vibesquad", "cache", "gradle"),
    join(homedir(), ".gradle"),
  ].filter(Boolean);
  for (const gh of gradleHomes) {
    const modules = join(gh, "caches", "modules-2", "files-2.1");
    if (!existsSync(modules)) continue;
    const compiler = findJar(modules, "org.jetbrains.kotlin", "kotlin-compiler-embeddable", "2.2.10");
    const stdlib = findJar(modules, "org.jetbrains.kotlin", "kotlin-stdlib", "2.2.10");
    if (!compiler || !stdlib) continue;
    const extras = [
      findJar(modules, "org.jetbrains.kotlin", "kotlin-reflect", "2.2.10"),
      findJar(modules, "org.jetbrains.kotlin", "kotlin-script-runtime", "2.2.10"),
      findJar(modules, "org.jetbrains", "annotations", "23.0.0"),
      findJar(modules, "org.jetbrains.kotlinx", "kotlinx-coroutines-core-jvm"),
      findJar(modules, "net.java.dev.jna", "jna"),
    ].filter(Boolean);
    return {
      javaExe,
      stdlib,
      compilerCp: [compiler, stdlib, ...extras].join(delimiter),
    };
  }
  return { reason: "no cached kotlin-compiler-embeddable/kotlin-stdlib jars found" };
}

function extractLine(src, pattern, label) {
  const m = src.match(pattern);
  assert.ok(m, `could not extract ${label} from VsPush.kt`);
  return m[0];
}

function extractFun(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `could not locate ${signature} in VsPush.kt`);
  const eqExpr = src.indexOf("=", start);
  const braceOpen = src.indexOf("{", start);
  // Expression-body function (isValidNtfyBase) vs block-body functions (parseHttpsOrigin / isValidEndpoint)
  if (signature.includes("isValidNtfyBase(")) {
    const end = src.indexOf("\n", start);
    return src.slice(start, end);
  }
  assert.ok(braceOpen > start && eqExpr !== 0);
  let depth = 0;
  for (let i = braceOpen; i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed function body for ${signature}`);
}

const toolchain = findKotlinToolchain();
const requireJdk = process.env.VS_REQUIRE_JDK === "1";

function ensureToolchain(t) {
  if (!toolchain.reason) return true;
  const msg = `JVM/Kotlin unavailable: ${toolchain.reason}`;
  if (requireJdk) {
    assert.fail(`${msg} (VS_REQUIRE_JDK=1)`);
  }
  t.diagnostic(msg);
  t.skip(msg);
  return false;
}

const ORG_JSON_STUB_KT = `
package org.json

open class JSONException(message: String) : Exception(message)

/**
 * Minimal Android libcore-faithful org.json.JSONObject stub for JVM tests (no network deps).
 * Models Android JSONTokener/JSONObject quirks intentionally:
 * - Duplicate keys overwrite silently (last value wins).
 * - Stops parsing at the closing '}' (ignores trailing tokens).
 * - Accepts integer values as Int (or Long if out of Int range) and decimals/exponents as Double.
 */
class JSONObject(source: String) {
    companion object {
        @JvmField
        val NULL: Any = object : Any() {
            override fun toString(): String = "null"
        }
    }

    private val map = LinkedHashMap<String, Any>()
    private var pos = 0
    private val s = source

    init {
        skipWs()
        if (peek() != '{') throw JSONException("Value must begin with '{'")
        pos += 1
        skipWs()
        if (peek() == '}') {
            pos += 1
        } else {
            while (true) {
                skipWs()
                val key = readKey()
                skipWs()
                if (peek() != ':') throw JSONException("Expected ':' after key")
                pos += 1
                skipWs()
                val value = readValue()
                // Android org.json uses LinkedHashMap.put -> duplicate keys overwrite silently.
                map[key] = value
                skipWs()
                when (peek()) {
                    ',' -> {
                        pos += 1
                        skipWs()
                        if (peek() == '}') {
                            // Android org.json tolerates trailing comma.
                            pos += 1
                            break
                        }
                    }
                    '}' -> {
                        pos += 1
                        break
                    }
                    else -> throw JSONException("Expected ',' or '}' in object")
                }
            }
        }
    }

    fun length(): Int = map.size
    fun opt(name: String): Any? = map[name]

    private fun peek(): Char = if (pos < s.length) s[pos] else '\\u0000'
    private fun skipWs() {
        while (pos < s.length && (s[pos] == ' ' || s[pos] == '\\t' || s[pos] == '\\n' || s[pos] == '\\r')) pos += 1
    }

    private fun readKey(): String {
        val c = peek()
        if (c == '"' || c == '\\'') return readString(c)
        val start = pos
        while (pos < s.length && (s[pos].isLetterOrDigit() || s[pos] == '_' || s[pos] == '-')) pos += 1
        if (pos == start) throw JSONException("Expected object key")
        return s.substring(start, pos)
    }

    private fun readString(quote: Char): String {
        pos += 1
        val sb = StringBuilder()
        while (pos < s.length) {
            val ch = s[pos++]
            if (ch == quote) return sb.toString()
            if (ch == '\\\\') {
                if (pos >= s.length) throw JSONException("Unterminated escape")
                when (val esc = s[pos++]) {
                    '"', '\\'', '\\\\', '/' -> sb.append(esc)
                    'b' -> sb.append('\\b')
                    'f' -> sb.append('\\u000c')
                    'n' -> sb.append('\\n')
                    'r' -> sb.append('\\r')
                    't' -> sb.append('\\t')
                    'u' -> {
                        if (pos + 4 > s.length) throw JSONException("Invalid unicode escape")
                        val hex = s.substring(pos, pos + 4)
                        pos += 4
                        sb.append(hex.toInt(16).toChar())
                    }
                    else -> throw JSONException("Unknown escape")
                }
            } else {
                sb.append(ch)
            }
        }
        throw JSONException("Unterminated string")
    }

    private fun readValue(): Any {
        skipWs()
        return when (val c = peek()) {
            '"', '\\'' -> readString(c)
            '{' -> readNestedObject()
            '[' -> readArray()
            't' -> if (s.startsWith("true", pos)) { pos += 4; true } else throw JSONException("Invalid literal")
            'f' -> if (s.startsWith("false", pos)) { pos += 5; false } else throw JSONException("Invalid literal")
            'n' -> if (s.startsWith("null", pos)) { pos += 4; NULL } else throw JSONException("Invalid literal")
            '-', in '0'..'9' -> readNumber()
            else -> throw JSONException("Unexpected value char")
        }
    }

    private fun readNestedObject(): JSONObject {
        val start = pos
        var depth = 0
        var inStr: Char = '\\u0000'
        var esc = false
        while (pos < s.length) {
            val c = s[pos++]
            if (inStr != '\\u0000') {
                if (esc) esc = false
                else if (c == '\\\\') esc = true
                else if (c == inStr) inStr = '\\u0000'
            } else {
                when (c) {
                    '"', '\\'' -> inStr = c
                    '{' -> depth += 1
                    '}' -> {
                        depth -= 1
                        if (depth == 0) return JSONObject(s.substring(start, pos))
                    }
                }
            }
        }
        throw JSONException("Unterminated nested object")
    }

    private fun readArray(): List<Any> {
        pos += 1
        val out = ArrayList<Any>()
        skipWs()
        if (peek() == ']') { pos += 1; return out }
        while (true) {
            skipWs()
            out.add(readValue())
            skipWs()
            when (peek()) {
                ',' -> pos += 1
                ']' -> { pos += 1; return out }
                else -> throw JSONException("Expected ',' or ']' in array")
            }
        }
    }

    private fun readNumber(): Any {
        val start = pos
        if (peek() == '-') pos += 1
        while (pos < s.length && s[pos].isDigit()) pos += 1
        var isFloat = false
        if (peek() == '.') {
            isFloat = true
            pos += 1
            while (pos < s.length && s[pos].isDigit()) pos += 1
        }
        if (peek() == 'e' || peek() == 'E') {
            isFloat = true
            pos += 1
            if (peek() == '+' || peek() == '-') pos += 1
            while (pos < s.length && s[pos].isDigit()) pos += 1
        }
        val numStr = s.substring(start, pos)
        if (numStr.isEmpty() || numStr == "-") throw JSONException("Invalid number")
        return if (isFloat) {
            numStr.toDouble()
        } else {
            val l = numStr.toLongOrNull() ?: throw JSONException("Invalid integer")
            if (l in Int.MIN_VALUE..Int.MAX_VALUE) l.toInt() else l
        }
    }
}
`;

let compiledPromise = null;

function buildProbeJars() {
  if (compiledPromise) return compiledPromise;
  const ktSrc = readFileSync(new URL("../src-tauri/android/VsPush.kt", import.meta.url), "utf8");
  const maxLen = extractLine(ktSrc, /private const val MAX_ENDPOINT_LEN = \d+/, "MAX_ENDPOINT_LEN");
  const upRe = extractLine(ktSrc, /private val UP_TOPIC_SEGMENT_REGEX = Regex\([^\n]+/, "UP_TOPIC_SEGMENT_REGEX");
  const disallowedRe = extractLine(ktSrc, /private val DISALLOWED_ENDPOINT_CHARS_REGEX = Regex\([^\n]+/, "DISALLOWED_ENDPOINT_CHARS_REGEX");
  const userinfoRe = extractLine(ktSrc, /private val AUTHORITY_USERINFO_REGEX = Regex\([^\n]+/, "AUTHORITY_USERINFO_REGEX");
  const strictPingRe = extractLine(ktSrc, /private val STRICT_PING_REGEX = Regex\([^\n]+/, "STRICT_PING_REGEX");
  const isPrintableAscii = extractFun(ktSrc, "private fun isPrintableAscii(raw: String): Boolean");
  const parseHttpsOrigin = extractFun(ktSrc, "private fun parseHttpsOrigin(raw: String): String?");
  const isValidNtfyBase = extractFun(ktSrc, "private fun isValidNtfyBase(raw: String): Boolean");
  const isValidEndpoint = extractFun(ktSrc, "internal fun isValidEndpoint(raw: String, ntfyBase: String?): Boolean");
  const parsePing = extractFun(ktSrc, "fun parsePing(raw: String): Boolean");

  const orgJsonKt = join(work, "OrgJsonStub.kt");
  const orgJsonJar = join(work, "org-json-stub.jar");
  writeFileSync(orgJsonKt, ORG_JSON_STUB_KT, "utf8");
  execFileSync(
    toolchain.javaExe,
    [
      "-cp", toolchain.compilerCp,
      "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
      "-no-stdlib",
      "-no-reflect",
      "-cp", toolchain.stdlib,
      orgJsonKt,
      "-d", orgJsonJar,
    ],
    { stdio: "pipe", encoding: "utf8" },
  );

  const harnessKt = `
import org.json.JSONObject
import java.net.URL
import java.util.Base64

object ValidatorProbe {
    ${maxLen}
    ${upRe}
    ${disallowedRe}
    ${userinfoRe}
    ${strictPingRe}

    ${isPrintableAscii}

    ${parseHttpsOrigin}

    ${isValidNtfyBase}

    fun checkNtfyBase(raw: String): Boolean = isValidNtfyBase(raw)

    ${isValidEndpoint}

    ${parsePing}
}

fun main(args: Array<String>) {
    val dec = Base64.getDecoder()
    val mode = args.firstOrNull() ?: "endpoint"
    val out = StringBuilder()
    when (mode) {
        "endpoint" -> generateSequence(::readLine).forEach { line ->
            if (line.isBlank()) return@forEach
            val parts = line.split("\\t", limit = 2)
            val base = String(dec.decode(parts[0]), Charsets.UTF_8)
            val ep = String(dec.decode(parts[1]), Charsets.UTF_8)
            val baseOk = ValidatorProbe.checkNtfyBase(base)
            val epOk = ValidatorProbe.isValidEndpoint(ep, base)
            out.append(if (epOk) "1" else "0").append(':').append(if (baseOk) "1" else "0").append('\\n')
        }
        "ping" -> generateSequence(::readLine).forEach { line ->
            if (!line.startsWith(":")) return@forEach
            val raw = String(dec.decode(line.substring(1)), Charsets.UTF_8)
            out.append(if (ValidatorProbe.parsePing(raw)) "1" else "0").append('\\n')
        }
        "stub-quirks" -> {
            // Confirm our org.json stub faithfully reproduces Android's permissive quirks.
            val dup = JSONObject("""{"v":1,"type":"secret","type":"ping"}""")
            val trailing = JSONObject("""{"v":1,"type":"ping"}{"extra":"secret"}""")
            val dupOk = dup.length() == 2 && dup.opt("v") == 1 && dup.opt("type") == "ping"
            val trailingOk = trailing.length() == 2 && trailing.opt("v") == 1 && trailing.opt("type") == "ping"
            out.append(if (dupOk && trailingOk) "1" else "0").append('\\n')
        }
        else -> error("unknown mode: $mode")
    }
    print(out.toString())
}
`;
  const ktFile = join(work, "ValidatorProbe.kt");
  const outJar = join(work, "validator-probe.jar");
  writeFileSync(ktFile, harnessKt, "utf8");
  execFileSync(
    toolchain.javaExe,
    [
      "-cp", toolchain.compilerCp,
      "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
      "-no-stdlib",
      "-no-reflect",
      "-cp", [toolchain.stdlib, orgJsonJar].join(delimiter),
      ktFile,
      "-d", outJar,
    ],
    { stdio: "pipe", encoding: "utf8" },
  );

  compiledPromise = {
    runCp: [outJar, orgJsonJar, toolchain.stdlib].join(delimiter),
  };
  return compiledPromise;
}

describe("UnifiedPush endpoint validator JVM parity (rn-65ebc43435c6 L1/L2, idea-3833)", () => {
  test(
    "Kotlin VsPush.isValidEndpoint matches server validateNativePushEndpoint across full ASCII probe matrix",
    (t) => {
      if (!ensureToolchain(t)) return;
      const { runCp } = buildProbeJars();

      const base = "https://ntfy.example.com";
      const basePort = "https://100.64.9.9:8443";
      // Probe matrix from review rn-65ebc43435c6 + L1 punycode + L3 bare-origin sub-path checks.
      // Non-ASCII ntfyBase cases are tested separately below because VsPush.kt refuses them before
      // URL parsing (idea-3833: IDNA2003 vs UTS46 mismatch).
      const probes = [
        // Accepted
        { base, ep: "https://ntfy.example.com/upAbc123", expect: true, note: "plain topic" },
        { base, ep: "https://ntfy.example.com/upAbc123?up=1", expect: true, note: "with ?up=1" },
        { base, ep: `https://ntfy.example.com/up${"a".repeat(126)}`, expect: true, note: "topic up+126" },
        { base, ep: `https://ntfy.example.com/up${"a".repeat(126)}?up=1`, expect: true, note: "topic up+126 with ?up=1" },
        { base: basePort, ep: `${basePort}/upAbc_123-xyz?up=1`, expect: true, note: "non-default port match" },
        { base: "https://ntfy.example.com:443", ep: "https://ntfy.example.com/upAbc123?up=1", expect: true, note: "base explicit :443, canonical ep" },
        { base: "https://xn--mnchen-3ya.de", ep: "https://xn--mnchen-3ya.de/upAbc123?up=1", expect: true, note: "punycode ep vs punycode base" },
        { base: "https://[::1]:8443", ep: "https://[::1]:8443/upAbc123?up=1", expect: true, note: "IPv6 literal origin" },
        // Query variants (rejected)
        { base, ep: "https://ntfy.example.com/upAbc123?up=1&x", expect: false, note: "extra query param" },
        { base, ep: "https://ntfy.example.com/upAbc123?UP=1", expect: false, note: "uppercase UP query" },
        { base, ep: "https://ntfy.example.com/upAbc123?up=1#", expect: false, note: "trailing empty fragment" },
        { base, ep: "https://ntfy.example.com/upAbc123?up=01", expect: false, note: "leading zero up=01" },
        { base, ep: "https://ntfy.example.com/upAbc123?", expect: false, note: "trailing ?" },
        { base, ep: "https://ntfy.example.com/upAbc123?up=1?", expect: false, note: "trailing ? after up=1" },
        { base, ep: "https://ntfy.example.com/upAbc123?up%3D1", expect: false, note: "percent-encoded =" },
        { base, ep: "https://ntfy.example.com/upAbc123?up=1&", expect: false, note: "trailing &" },
        { base, ep: "https://ntfy.example.com/upAbc123?&up=1", expect: false, note: "leading &" },
        { base, ep: "https://ntfy.example.com/upAbc123?up=１", expect: false, note: "fullwidth digit 1" },
        { base, ep: "https://ntfy.example.com/upAbc123?up=1 ", expect: false, note: "trailing space" },
        { base, ep: "https://ntfy.example.com/upAbc123?up=1\u2028", expect: false, note: "trailing U+2028" },
        { base, ep: "https://ntfy.example.com/upAbc123\n", expect: false, note: "trailing newline" },
        // Host and authority variants (rejected)
        { base, ep: "https://ntfy.example.com:443/upAbc123", expect: false, note: "explicit :443 non-canonical" },
        { base, ep: "https://ntfy.example.com:8443/upAbc123", expect: false, note: "wrong port :8443" },
        { base, ep: "https://NTFY.EXAMPLE.COM/upAbc123", expect: false, note: "uppercase host" },
        { base, ep: "HTTPS://ntfy.example.com/upAbc123", expect: false, note: "uppercase scheme" },
        { base, ep: "https://user:pass@ntfy.example.com/upAbc123", expect: false, note: "userinfo" },
        { base, ep: "https://@ntfy.example.com/upAbc123", expect: false, note: "empty userinfo" },
        { base, ep: "https://ntfy.example.com./upAbc123", expect: false, note: "trailing-dot host" },
        { base: "https://xn--mnchen-3ya.de", ep: "https://münchen.de/upAbc123", expect: false, note: "raw Unicode ep vs punycode base (L1)" },
        { base, ep: "https://xn--invalid/upAbc123", expect: false, note: "mismatched xn-- label" },
        { base, ep: "https:ntfy.example.com/upAbc123", expect: false, note: "missing //" },
        { base, ep: "https:/ntfy.example.com/upAbc123", expect: false, note: "single slash" },
        { base, ep: "https://ntfy.example.\tcom/upAbc123", expect: false, note: "tab in host" },
        { base, ep: "https://evil.com/upAbc123?x=@ntfy.example.com", expect: false, note: "authority confusion in query" },
        // Topic variants (rejected)
        { base, ep: "https://ntfy.example.com/up", expect: false, note: "/up alone" },
        { base, ep: "https://ntfy.example.com/Upabc", expect: false, note: "/Upabc" },
        { base, ep: "https://ntfy.example.com/abc", expect: false, note: "/abc" },
        { base, ep: "https://ntfy.example.com/upa/b", expect: false, note: "multi-segment" },
        { base, ep: "https://ntfy.example.com/up..", expect: false, note: "dot chars in topic" },
        { base, ep: "https://ntfy.example.com/upAbc123/", expect: false, note: "trailing /" },
        { base, ep: "https://ntfy.example.com//upAbc123", expect: false, note: "double leading slash" },
        { base, ep: `https://ntfy.example.com/up${"a".repeat(127)}`, expect: false, note: "topic up+127" },
        // http loopback base + sub-path base
        { base: "http://127.0.0.1:8080", ep: "http://127.0.0.1:8080/upAbc123", expect: false, note: "http loopback rejected" },
        { base: "http://127.0.0.1:8080", ep: "https://127.0.0.1:8080/upAbc123", expect: false, note: "scheme mismatch vs http base" },
        { base: "https://ntfy.example.com/sub", ep: "https://ntfy.example.com/sub/upAbc123", expect: false, note: "sub-path rejected (L3)" },
      ];

      const input = probes
        .map((p) => `${Buffer.from(p.base, "utf8").toString("base64")}\t${Buffer.from(p.ep, "utf8").toString("base64")}`)
        .join("\n") + "\n";

      const rawOut = execFileSync(toolchain.javaExe, ["-cp", runCp, "ValidatorProbeKt", "endpoint"], {
        input,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      const jvmResults = rawOut.trim().split(/\r?\n/);
      assert.equal(jvmResults.length, probes.length, "unexpected JVM output line count");

      for (let i = 0; i < probes.length; i += 1) {
        const p = probes[i];
        const serverOk = validateNativePushEndpoint(p.ep, { baseUrl: p.base }).ok;
        const clientOk = jvmResults[i].split(":")[0] === "1";
        assert.equal(serverOk, p.expect, `server mismatch on [${p.note}] ${JSON.stringify(p.ep)}`);
        assert.equal(clientOk, p.expect, `client mismatch on [${p.note}] ${JSON.stringify(p.ep)}`);
        assert.equal(clientOk, serverOk, `client/server disagreement on [${p.note}] ${JSON.stringify(p.ep)}`);
      }
    },
  );

  test(
    "Kotlin VsPush refuses non-ASCII and non-printable-ASCII ntfyBase before URL parsing (idea-3833)",
    (t) => {
      if (!ensureToolchain(t)) return;
      const { runCp } = buildProbeJars();

      // Note: server/push-native.mjs normalizeBaseUrl still converts Unicode hosts via WHATWG/UTS46.
      // VsPush.kt intentionally refuses any non-ASCII or non-printable-ASCII ntfyBase before URL
      // parsing to eliminate IDNA2003 vs UTS46 mismatches on Android.
      const cases = [
        { base: "https://münchen.de", ep: "https://xn--mnchen-3ya.de/upAbc123", note: "IDN base vs punycode ep" },
        { base: "https://münchen.de", ep: "https://münchen.de/upAbc123", note: "IDN base vs IDN ep" },
        { base: "https://straße.de", ep: "https://xn--strae-oqa.de/upAbc123", note: "eszett base vs UTS46 punycode ep" },
        { base: "https://straße.de", ep: "https://strasse.de/upAbc123", note: "eszett base vs IDNA2003 ss ep" },
        { base: "https://аpple.com", ep: "https://аpple.com/upAbc123", note: "Cyrillic homoglyph base and ep" },
        { base: "https://аpple.com", ep: "https://xn--pple-43d.com/upAbc123", note: "Cyrillic homoglyph base vs punycode ep" },
        { base: "https://ntfy.example.com/\u200b", ep: "https://ntfy.example.com/upAbc123", note: "zero-width space in base" },
        { base: "https://ntfy.example.com\u00a0", ep: "https://ntfy.example.com/upAbc123", note: "NBSP in base" },
        { base: "https://ntfy.example.com\n", ep: "https://ntfy.example.com/upAbc123", note: "newline control char in base" },
        { base: "https://ntfy.example.com\t", ep: "https://ntfy.example.com/upAbc123", note: "tab control char in base" },
        { base: "https://ntfy.example.com ", ep: "https://ntfy.example.com/upAbc123", note: "space in base" },
        { base: "", ep: "https://ntfy.example.com/upAbc123", note: "empty base" },
      ];

      const input = cases
        .map((c) => `${Buffer.from(c.base, "utf8").toString("base64")}\t${Buffer.from(c.ep, "utf8").toString("base64")}`)
        .join("\n") + "\n";

      const rawOut = execFileSync(toolchain.javaExe, ["-cp", runCp, "ValidatorProbeKt", "endpoint"], {
        input,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      const jvmResults = rawOut.trim().split(/\r?\n/);
      assert.equal(jvmResults.length, cases.length, "unexpected JVM output line count");

      for (let i = 0; i < cases.length; i += 1) {
        const c = cases[i];
        const [epFlag, baseFlag] = jvmResults[i].split(":");
        assert.equal(baseFlag, "0", `isValidNtfyBase must reject [${c.note}] ${JSON.stringify(c.base)}`);
        assert.equal(epFlag, "0", `isValidEndpoint must reject [${c.note}] base=${JSON.stringify(c.base)} ep=${JSON.stringify(c.ep)}`);
      }
    },
  );

  test(
    "Kotlin VsPush.parsePing enforces strict {\"v\":1,\"type\":\"ping\"} even with permissive org.json (idea-3833)",
    (t) => {
      if (!ensureToolchain(t)) return;
      const { runCp } = buildProbeJars();

      // First prove our stub org.json reproduces Android's permissive duplicate-key and trailing-token quirks.
      const quirkOut = execFileSync(toolchain.javaExe, ["-cp", runCp, "ValidatorProbeKt", "stub-quirks"], {
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      }).trim();
      assert.equal(quirkOut, "1", "org.json stub must model duplicate-key overwrite and trailing-token truncation");

      const cases = [
        // Accepted
        { raw: '{"v":1,"type":"ping"}', expect: true, note: "canonical ping" },
        { raw: '{"type":"ping","v":1}', expect: true, note: "reversed key order" },
        { raw: '  { "v" : 1 , "type" : "ping" }  ', expect: true, note: "surrounding and internal spaces" },
        { raw: '{\n  "v": 1,\n  "type": "ping"\n}', expect: true, note: "multiline whitespace" },
        // Extra keys (refused)
        { raw: '{"v":1,"type":"ping","extra":1}', expect: false, note: "extra numeric key" },
        { raw: '{"v":1,"type":"ping","body":"secret"}', expect: false, note: "extra text key" },
        { raw: '{"v":1,"type":"ping","cardId":"c1"}', expect: false, note: "extra cardId key" },
        // Duplicate keys (refused despite Android org.json last-wins behavior)
        { raw: '{"v":1,"type":"ping","v":1}', expect: false, note: "duplicate v key" },
        { raw: '{"v":2,"v":1,"type":"ping"}', expect: false, note: "duplicate v key overriding 2->1" },
        { raw: '{"v":1,"type":"secret","type":"ping"}', expect: false, note: "duplicate type key smuggling secret text" },
        { raw: '{"v":1,"type":"ping","type":"ping"}', expect: false, note: "duplicate type key" },
        // Trailing tokens / concatenated objects (refused despite Android JSONTokener stopping at '}')
        { raw: '{"v":1,"type":"ping"}{"v":1,"type":"ping"}', expect: false, note: "concatenated ping objects" },
        { raw: '{"v":1,"type":"ping"} {}', expect: false, note: "trailing object" },
        { raw: '{"v":1,"type":"ping"}x', expect: false, note: "trailing garbage" },
        // Wrong v / type values and JSON types (refused)
        { raw: '{"v":2,"type":"ping"}', expect: false, note: "wrong v=2" },
        { raw: '{"v":0,"type":"ping"}', expect: false, note: "wrong v=0" },
        { raw: '{"v":-1,"type":"ping"}', expect: false, note: "negative v" },
        { raw: '{"v":"1","type":"ping"}', expect: false, note: "string v" },
        { raw: '{"v":1.0,"type":"ping"}', expect: false, note: "float v=1.0" },
        { raw: '{"v":true,"type":"ping"}', expect: false, note: "boolean v" },
        { raw: '{"v":null,"type":"ping"}', expect: false, note: "null v" },
        { raw: '{"v":01,"type":"ping"}', expect: false, note: "leading zero v" },
        { raw: '{"v":1,"type":"pong"}', expect: false, note: "wrong type=pong" },
        { raw: '{"v":1,"type":"PING"}', expect: false, note: "uppercase type=PING" },
        { raw: '{"v":1,"type":"ping "}', expect: false, note: "trailing space in type" },
        { raw: '{"v":1,"type":1}', expect: false, note: "numeric type" },
        { raw: '{"v":1,"type":null}', expect: false, note: "null type" },
        { raw: '{"v":1,"type":true}', expect: false, note: "boolean type" },
        { raw: '{"v":1,"type":"\\u0070ing"}', expect: false, note: "unicode-escaped type refused by strict match" },
        // Missing keys / empty / non-object / malformed / non-standard JSON (refused)
        { raw: '{"v":1}', expect: false, note: "missing type" },
        { raw: '{"type":"ping"}', expect: false, note: "missing v" },
        { raw: '{}', expect: false, note: "empty object" },
        { raw: '[]', expect: false, note: "empty array" },
        { raw: '"ping"', expect: false, note: "bare string" },
        { raw: '', expect: false, note: "empty string" },
        { raw: '   ', expect: false, note: "whitespace only" },
        { raw: 'null', expect: false, note: "bare null" },
        { raw: '1', expect: false, note: "bare number" },
        { raw: '{v:1,type:"ping"}', expect: false, note: "unquoted keys" },
        { raw: "{'v':1,'type':'ping'}", expect: false, note: "single-quoted keys/value" },
        { raw: '{"v":1,"type":"ping",}', expect: false, note: "trailing comma" },
        { raw: '{"v":1,"type":"ping"', expect: false, note: "missing closing brace" },
        { raw: '{"v":1,"type":}', expect: false, note: "truncated value" },
      ];

      const input = cases.map((c) => `:${Buffer.from(c.raw, "utf8").toString("base64")}`).join("\n") + "\n";
      const rawOut = execFileSync(toolchain.javaExe, ["-cp", runCp, "ValidatorProbeKt", "ping"], {
        input,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      const jvmResults = rawOut.trim().split(/\r?\n/);
      assert.equal(jvmResults.length, cases.length, "unexpected JVM output line count");

      for (let i = 0; i < cases.length; i += 1) {
        const c = cases[i];
        const actual = jvmResults[i] === "1";
        assert.equal(actual, c.expect, `parsePing mismatch on [${c.note}] ${JSON.stringify(c.raw)}`);
      }
    },
  );
});
