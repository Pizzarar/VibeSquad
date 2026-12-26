// Behavioral JVM parity test for UnifiedPush endpoint validation (review rn-65ebc43435c6 L1/L2).
// Extracts the real constants and functions from src-tauri/android/VsPush.kt, compiles them with
// the cached Kotlin compiler on the local JDK, and runs the probe matrix against BOTH the Kotlin
// client validator and server/push-native.mjs validateNativePushEndpoint.
// Skips cleanly on hosts without a JDK or Kotlin compiler/jars.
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

describe("UnifiedPush endpoint validator JVM parity (rn-65ebc43435c6 L1/L2)", () => {
  test(
    "Kotlin VsPush.isValidEndpoint matches server validateNativePushEndpoint across full probe matrix",
    { skip: toolchain.reason ? `JVM/Kotlin unavailable: ${toolchain.reason}` : false },
    () => {
      const ktSrc = readFileSync(new URL("../src-tauri/android/VsPush.kt", import.meta.url), "utf8");
      const maxLen = extractLine(ktSrc, /private const val MAX_ENDPOINT_LEN = \d+/, "MAX_ENDPOINT_LEN");
      const upRe = extractLine(ktSrc, /private val UP_TOPIC_SEGMENT_REGEX = Regex\([^\n]+/, "UP_TOPIC_SEGMENT_REGEX");
      const disallowedRe = extractLine(ktSrc, /private val DISALLOWED_ENDPOINT_CHARS_REGEX = Regex\([^\n]+/, "DISALLOWED_ENDPOINT_CHARS_REGEX");
      const userinfoRe = extractLine(ktSrc, /private val AUTHORITY_USERINFO_REGEX = Regex\([^\n]+/, "AUTHORITY_USERINFO_REGEX");
      const parseHttpsOrigin = extractFun(ktSrc, "private fun parseHttpsOrigin(raw: String): String?");
      const isValidNtfyBase = extractFun(ktSrc, "private fun isValidNtfyBase(raw: String): Boolean");
      const isValidEndpoint = extractFun(ktSrc, "internal fun isValidEndpoint(raw: String, ntfyBase: String?): Boolean");

      const harnessKt = `
import java.net.IDN
import java.net.URL
import java.util.Base64

object ValidatorProbe {
    ${maxLen}
    ${upRe}
    ${disallowedRe}
    ${userinfoRe}

    ${parseHttpsOrigin}

    ${isValidNtfyBase}

    ${isValidEndpoint}
}

fun main() {
    val dec = Base64.getDecoder()
    val out = StringBuilder()
    generateSequence(::readLine).forEach { line ->
        if (line.isBlank()) return@forEach
        val parts = line.split("\\t", limit = 2)
        val base = String(dec.decode(parts[0]), Charsets.UTF_8)
        val ep = String(dec.decode(parts[1]), Charsets.UTF_8)
        val ok = ValidatorProbe.isValidEndpoint(ep, base)
        out.append(if (ok) "1" else "0").append('\\n')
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
          "-cp", toolchain.stdlib,
          ktFile,
          "-d", outJar,
        ],
        { stdio: "pipe", encoding: "utf8" },
      );

      const base = "https://ntfy.example.com";
      const basePort = "https://100.64.9.9:8443";
      // Probe matrix from review rn-65ebc43435c6 + L1 IDN/punycode + L3 bare-origin sub-path checks.
      const probes = [
        // Accepted
        { base, ep: "https://ntfy.example.com/upAbc123", expect: true, note: "plain topic" },
        { base, ep: "https://ntfy.example.com/upAbc123?up=1", expect: true, note: "with ?up=1" },
        { base, ep: `https://ntfy.example.com/up${"a".repeat(126)}`, expect: true, note: "topic up+126" },
        { base, ep: `https://ntfy.example.com/up${"a".repeat(126)}?up=1`, expect: true, note: "topic up+126 with ?up=1" },
        { base: basePort, ep: `${basePort}/upAbc_123-xyz?up=1`, expect: true, note: "non-default port match" },
        { base: "https://ntfy.example.com:443", ep: "https://ntfy.example.com/upAbc123?up=1", expect: true, note: "base explicit :443, canonical ep" },
        { base: "https://münchen.de", ep: "https://xn--mnchen-3ya.de/upAbc123", expect: true, note: "punycode ep vs IDN base (L1)" },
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
        { base: "https://münchen.de", ep: "https://münchen.de/upAbc123", expect: false, note: "raw Unicode IDN host (L1)" },
        { base: "https://xn--mnchen-3ya.de", ep: "https://münchen.de/upAbc123", expect: false, note: "raw Unicode ep vs punycode base (L1)" },
        { base: "https://аpple.com", ep: "https://аpple.com/upAbc123", expect: false, note: "Cyrillic homoglyph host (L1)" },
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

      const rawOut = execFileSync(toolchain.javaExe, ["-cp", `${outJar}${delimiter}${toolchain.stdlib}`, "ValidatorProbeKt"], {
        input,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      const jvmResults = rawOut.trim().split(/\r?\n/);
      assert.equal(jvmResults.length, probes.length, "unexpected JVM output line count");

      for (let i = 0; i < probes.length; i += 1) {
        const p = probes[i];
        const serverOk = validateNativePushEndpoint(p.ep, { baseUrl: p.base }).ok;
        const clientOk = jvmResults[i] === "1";
        assert.equal(serverOk, p.expect, `server mismatch on [${p.note}] ${JSON.stringify(p.ep)}`);
        assert.equal(clientOk, p.expect, `client mismatch on [${p.note}] ${JSON.stringify(p.ep)}`);
        assert.equal(clientOk, serverOk, `client/server disagreement on [${p.note}] ${JSON.stringify(p.ep)}`);
      }
    },
  );
});
