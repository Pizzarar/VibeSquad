// Ordered from strongest to weakest. An absent floor leaves mechanical work alone.
export const STAKES_VALUES = ["tierA-security", "tierA-invariant", "normal", "mechanical"];
export function effectiveStakes(callerStakes, authMinStakes, floorStakes) {
  const caller = String(callerStakes ?? "").trim();
  const requested = STAKES_VALUES.includes(caller) ? caller : "normal";
  return STAKES_VALUES.find(level => [requested, authMinStakes, floorStakes].includes(level)) ?? requested;
}

// Pure JS POSIX path normalizer (matches node:path posix.normalize) so this module stays browser-safe:
// Vite dev serves server/provider-registry.mjs -> server/risk-classifier.mjs directly to the client.
function normalizePosix(p) {
  const isAbsolute = p.startsWith("/");
  const trailingSlash = p.length > 1 && p.endsWith("/");
  const parts = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
      else if (!isAbsolute) parts.push("..");
    } else {
      parts.push(seg);
    }
  }
  let body = parts.join("/");
  if (!body && !isAbsolute) body = ".";
  if (body && trailingSlash) body += "/";
  return isAbsolute ? "/" + body : body;
}

// Positive allowlist of directories narrowed out of non-credential filename rules.
// server/, runner/, cli/, scripts/, src-tauri/, .githooks/, bare and unknown paths keep full rules.
// `credentials` always runs unchanged on every path.
const NARROWED_ZONE_PREFIXES = ["docs/", "test/", "src/"];

function isNarrowedZone(path) {
  // Accept Windows separators and a leading "./". Other normalization must
  // never move a path into a zone where fewer rules apply.
  const relative = path.replaceAll("\\", "/").replace(/^\.\//, "");
  if (path.endsWith("/") || relative.endsWith("/")) return false;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(relative) || relative !== normalizePosix(relative)) return false;
  if (/\.(?:[cm]?[jt]sx?|css)\.[^/]+$/i.test(relative) || /\.[^./]*[A-Z][^./]*$/.test(relative)) return false;
  return NARROWED_ZONE_PREFIXES.some(prefix => relative.startsWith(prefix));
}

export const RISK_RULES = [
  ["credentials", "tierA-security", /^(?:auth(?:entication|orization)?|oauth|credentials?|tokens?|secrets?|host-?keys?|pairing|crypto|relay|remote-?proxy)$/],
  ["provider-routing", "tierA-security", /^(?:provider-registry|route-override|spawn-route|review-writer|stakes-ladder|risk-classifier|review-risk|agent-duties|provider-failover|role-route|review-eligibility|review-rule|verdict)$/],
  ["external-release", "tierA-security", /^(?:releases?|sign|signing|codesign|packaging|package-(?:app|desktop|windows|mac|linux|mjs|sh|ps1|cjs|js|ts)|publish(?:ing)?)$/],
  ["persistence", "tierA-invariant", /^(?:teams-file|storage|state|stores?|locks?|locking|migrations?|migrate)$/],
  ["spending-controls", "tierA-invariant", /^(?:quotas?|caps?|capped|headroom|spill|rate-?limit(?:s|er|ing)?|usage|spending|credit-guard|limits?)$/],
];

export function classifyRisk(paths) {
  const matches = [];
  for (const path of new Set(paths)) {
    const narrowed = isNarrowedZone(path);
    const normalized = path.replaceAll("\\", "/")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase();
    const words = normalized.split(/[^a-z0-9]+/);
    const tokens = [...words, ...words.slice(1).map((word, i) => words[i] + "-" + word)];
    for (const [capability, floor, rule] of RISK_RULES) {
      if (narrowed && capability !== "credentials") continue;
      if (tokens.some(token => rule.test(token)) ||
          (capability === "persistence" && /(?:^|\/)profiles\.json$/.test(normalized))) {
        matches.push({ capability, path, floor });
      }
    }
  }
  const capabilities = [...new Set(matches.map(m => m.capability))].sort();
  const floorStakes = STAKES_VALUES.find(level => matches.some(m => m.floor === level)) ?? null;
  return { floorStakes, capabilities, matches };
}

export function reviewRisk(paths, labels = {}) {
  const risk = classifyRisk(paths);
  const caller = String(labels.stakes ?? "").trim();
  const minimum = String(labels["vs.min-stakes"] ?? "").trim();
  if (minimum && !STAKES_VALUES.includes(minimum)) throw new Error("Invalid vs.min-stakes");
  const stakes = effectiveStakes(caller, minimum, risk.floorStakes);
  const metric = risk.floorStakes
    ? `risk-elevated=${risk.capabilities.join(",")} stakes=${stakes} paths=${JSON.stringify([...new Set(risk.matches.map(m => m.path))])}`
    : caller.startsWith("tierA-") && STAKES_VALUES.includes(caller)
      ? `risk-discretionary-escalation stakes=${stakes} stakesReason=${JSON.stringify(labels.stakesReason ?? "")}`
      : "";
  // idea-3379 (owner rule ny-4313066e): `elevated` (any Tier A) keeps the full-base, writer-evidence and weakest-line rules;
  // only an effective tierA-security (caller, vs.min-stakes or a path floor: the strongest wins) makes the Review wait for
  // an independent family. tierA-invariant takes the binding same-family review like normal stakes.
  return { ...risk, stakes, elevated: stakes.startsWith("tierA-"), requiresIndependent: stakes === "tierA-security", metric };
}
