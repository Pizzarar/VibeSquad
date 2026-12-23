// @Dra M2 (docs/PLAN_WIREFRAME_ARTIFACTS_1220.md): pure logic for MockFrame, the sandboxed live-HTML mock pane.
// Mocks are untrusted single-file HTML written by a seat. Their scripts must run (clickable mocks) but stay isolated:
//   - <iframe srcdoc sandbox="allow-scripts">, NO allow-same-origin -> opaque origin, no parent DOM/storage/cookie access;
//     no allow-top-navigation*/popups/forms/modals/downloads -> no top navigation, window.open, form submit, alert().
//   - A CSP <meta> that is the first element in <head>, so no network (fetch/XHR/img/css/font/frame/websocket) and
//     no <base>/form targets. The parent also sets the same policy on the iframe `csp` attribute (CSP Embedded
//     Enforcement, Chromium) as a second layer.
//   - The mock frame sits inside a fixed CSP shell frame, so the mock cannot navigate itself to a URL (see buildMockShell).
// How the CSP stays first: we never parse or edit the mock. We PREPEND a fixed prologue that opens <html><head> and
// writes the CSP meta, then append the mock verbatim. The HTML parser consumes our bytes first, so whatever the mock
// contains (its own doctype/<html>/<head> tags, comments, uppercase tags, "</head>" inside a script, its own CSP,
// <base>, meta refresh) is parsed after the policy is in force: a repeated <head> is ignored, a second <html> only
// merges attributes, and a second CSP can only add restrictions (policies intersect, never loosen).
// Not reused on purpose: FilePreview.tsx's sanitizeHtmlPreview (it strips scripts; mocks need them).

// webrtc 'block' (CSP3): WebRTC ICE/STUN/TURN traffic is not covered by default-src/connect-src, so a mock could
// otherwise send UDP to any host. Enforced only where the browser implements the directive. MEASURED GAP: Chromium 159
// logs "Unrecognized Content-Security-Policy directive 'webrtc'" and still sends STUN packets
// (test/mock-frame-sandbox-e2e.test.mjs, "WebRTC control" test). Kept for forward compatibility.
// Browser-level WebRTC policy (idea-2938), by surface:
//   - Windows desktop (Tauri/WebView2): PROTECTED for UDP. src-tauri/tauri.conf.json additionalBrowserArgs carries
//     --webrtc-ip-handling-policy=disable_non_proxied_udp: no host/srflx candidates, no STUN, no TURN-over-UDP, from any
//     frame (browser-wide). Measured with Chromium 159 launched with the exact config args (e2e "desktop policy" test);
//     the switch string is present in WebView2 159 msedge.dll, but a run inside real WebView2 is still an owner follow-up.
//     (--force-webrtc-ip-handling-policy, the older name, is absent from both 159 builds.)
//   - Windows desktop, residual: TURN over TCP/TLS still connects directly to a host:port the mock names (no proxy to
//     route through; no Chromium switch turns it off). e2e "KNOWN GAP" todo.
//   - NOT covered: the web UI in a normal browser (Chrome/Edge/Firefox ignore CSP webrtc), Android (System WebView gets
//     no args), and Linux WebKitGTK (wry 0.57.1 leaves enable-webrtc at WebKitGTK's default, which is off; not measured).
// WEBRTC_OFF_SCRIPT below is a JS speed bump on every surface, not a boundary.
export const MOCK_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; " +
  "form-action 'none'; base-uri 'none'; webrtc 'block'";

/** Sandbox tokens. Only allow-scripts: adding allow-same-origin here would let the mock reach the parent. */
export const MOCK_SANDBOX = "allow-scripts" as const;
/** @Dra seat fix H2: script-less preview (every sandbox restriction, no scripts) for any version not yet approved to run. */
export const MOCK_SANDBOX_INERT = "" as const;
export type MockSandbox = typeof MOCK_SANDBOX | typeof MOCK_SANDBOX_INERT;

/** Tokens that must never appear on the mock iframe (checked by tests and by assertSafeSandbox). */
export const FORBIDDEN_SANDBOX_TOKENS = [
  "allow-same-origin",
  "allow-top-navigation",
  "allow-top-navigation-by-user-activation",
  "allow-top-navigation-to-custom-protocols",
  "allow-popups",
  "allow-popups-to-escape-sandbox",
  "allow-forms",
  "allow-modals",
  "allow-downloads",
  "allow-pointer-lock",
  "allow-presentation",
  "allow-storage-access-by-user-activation",
  "allow-orientation-lock",
] as const;

/** Same cap as the M1 artifact store (512 KB, UTF-8 bytes). */
export const MAX_MOCK_BYTES = 512 * 1024;

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${MOCK_CSP}">`;

/**
 * Defence in depth for the WebRTC gap above, NOT a security boundary: runs before any mock byte and pins the WebRTC
 * constructors on the mock's window to undefined (non-configurable, so the mock cannot redefine them). Stops naive or
 * library use of RTCPeerConnection. A deliberately hostile mock can still create a srcdoc child frame, whose fresh realm
 * has RTCPeerConnection (measured in the e2e "WebRTC control" test); only browser enforcement of webrtc 'block' or the
 * desktop shell's browser-level WebRTC policy (MOCK_CSP note above) closes it. A frame-level guard (e.g. removing nested
 * iframes) was not added: shadow roots and declarative shadow DOM make it another denylist, not a boundary.
 */
export const WEBRTC_OFF_SCRIPT =
  `<script>(()=>{for(const k of ["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCIceCandidate",` +
  `"RTCSessionDescription","RTCIceTransport","RTCSctpTransport","RTCDtlsTransport","RTCRtpSender","RTCRtpReceiver",` +
  `"RTCRtpTransceiver"])try{Object.defineProperty(window,k,{value:undefined,writable:false,configurable:false})}catch{}})()</script>`;

/**
 * Fixed bytes placed before every mock. The CSP meta is the first element the parser creates inside <head>.
 * The charset/referrer/dns-prefetch metas and the WebRTC speed bump come after it and are hardening only.
 */
export const MOCK_PROLOGUE =
  `<!DOCTYPE html><html><head>${CSP_META}` +
  `<meta charset="utf-8"><meta name="referrer" content="no-referrer">` +
  `<meta http-equiv="x-dns-prefetch-control" content="off">${WEBRTC_OFF_SCRIPT}\n`;

export type MockDocResult =
  | { ok: true; srcdoc: string; bytes: number }
  | { ok: false; reason: "not-text" | "empty" | "too-large"; bytes: number; message: string };

export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Builds the iframe srcdoc for an untrusted mock: prologue + mock verbatim. Never throws. */
export function buildMockSrcdoc(html: unknown, maxBytes = MAX_MOCK_BYTES): MockDocResult {
  if (typeof html !== "string") {
    return { ok: false, reason: "not-text", bytes: 0, message: "Mock is not text." };
  }
  const bytes = utf8Bytes(html);
  if (!html.trim()) return { ok: false, reason: "empty", bytes, message: "Mock is empty." };
  if (bytes > maxBytes) {
    return {
      ok: false,
      reason: "too-large",
      bytes,
      message: `Mock is ${Math.ceil(bytes / 1024)} KB; the limit is ${Math.floor(maxBytes / 1024)} KB.`,
    };
  }
  return { ok: true, srcdoc: MOCK_PROLOGUE + html, bytes };
}

/** Throws when a sandbox string carries any privilege beyond allow-scripts. Guards against a future edit widening it. */
export function assertSafeSandbox(sandbox: string): void {
  const tokens = sandbox.toLowerCase().split(/\s+/).filter(Boolean);
  const extra = tokens.filter((t) => t !== "allow-scripts");
  if (extra.length) throw new Error(`MockFrame sandbox may only be allow-scripts, got: ${extra.join(" ")}`);
}

export type MockFrameProps = {
  sandbox: MockSandbox;
  /** Shell document (buildMockShell) wrapping the mock's own srcdoc (buildMockSrcdoc). */
  srcDoc: string;
  /** The mock's own document (prologue + mock), for tests and diagnostics; it is embedded in srcDoc. */
  mockDoc: string;
  title: string;
  referrerPolicy: "no-referrer";
  csp: string;
  allow: string;
};

/** Props spread onto the <iframe>. Returns null with a reason when the mock is refused (too large, empty, not text). */
export function getMockFrameProps(html: unknown, title = "Mock", { scripts = false }: { scripts?: boolean } = {}):
  | { ok: true; props: MockFrameProps }
  | { ok: false; reason: string; message: string } {
  const doc = buildMockSrcdoc(html);
  if (!doc.ok) return { ok: false, reason: doc.reason, message: doc.message };
  const sandbox: MockSandbox = scripts ? MOCK_SANDBOX : MOCK_SANDBOX_INERT;
  assertSafeSandbox(sandbox);
  return {
    ok: true,
    props: {
      sandbox,
      srcDoc: buildMockShell(doc.srcdoc, title, sandbox),
      mockDoc: doc.srcdoc,
      title,
      referrerPolicy: "no-referrer",
      csp: MOCK_CSP,
      // Permissions Policy: deny powerful features outright (opaque origins are already cross-origin, this is belt-and-braces).
      allow: "camera 'none'; microphone 'none'; geolocation 'none'; usb 'none'; serial 'none'; hid 'none'; clipboard-read 'none'; clipboard-write 'none'; payment 'none'; display-capture 'none'",
    },
  };
}

/** Escapes text for a double-quoted HTML attribute value: no `"` survives, so the value cannot be closed early. */
export function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Self-navigation: a sandboxed frame may still navigate ITSELF (link click, location=, meta refresh), and CSP inside
 * the frame cannot stop that, so that request would reach the network (measured: test/mock-frame-sandbox-e2e).
 * Navigations of a nested frame are checked against its CONTAINER document's frame-src. So the mock runs one level
 * down, inside a fixed shell document whose CSP (default-src 'none' -> frame-src 'none') refuses every URL the mock
 * frame tries to navigate to, before any request is sent. The shell has no script and no user bytes outside one
 * escaped srcdoc attribute; the mock cannot navigate the shell (sandboxed frames may only navigate themselves).
 */
export const SHELL_PROLOGUE =
  `<!DOCTYPE html><html><head>${CSP_META}<meta charset="utf-8"><meta name="referrer" content="no-referrer">` +
  `<style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%}</style></head><body>`;

export function buildMockShell(innerSrcdoc: string, title = "Mock", sandbox: MockSandbox = MOCK_SANDBOX_INERT): string {
  assertSafeSandbox(sandbox);
  const inertAttr = sandbox === MOCK_SANDBOX_INERT ? ` tabindex="-1" inert` : "";
  return (
    SHELL_PROLOGUE +
    `<iframe sandbox="${sandbox}"${inertAttr} csp="${escapeAttr(MOCK_CSP)}" referrerpolicy="no-referrer" title="${escapeAttr(title)}" ` +
    `srcdoc="${escapeAttr(innerSrcdoc)}"></iframe></body></html>`
  );
}
