// Read-only vault transports (`local` and `ssh`). NEVER writes, renames, or deletes anything
// inside the owner's vault folder, `.obsidian`, or sibling project folders.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sanitizeVaultRelPath } from "./vault-format.mjs";

export const DEFAULT_MAX_FILES = 500;
export const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
export const DEFAULT_SSH_CONNECT_TIMEOUT_S = 4;
export const DEFAULT_SSH_TIMEOUT_MS = 8000;

const SAFE_SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;

export function isValidSshHost(host) {
  return typeof host === "string" && SAFE_SSH_HOST_RE.test(host) && !host.startsWith("-");
}

/**
 * Normalize vault config from project/settings JSON.
 * Returns null when nothing is configured (so Storybook keeps its existing behavior).
 */
export function normalizeVaultConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const transport = raw.transport === "local" ? "local" : raw.transport === "ssh" ? "ssh" : (raw.host ? "ssh" : "local");
  const vaultPath = typeof raw.path === "string" ? raw.path.trim() : "";
  if (!vaultPath || vaultPath.includes("\0")) return null;
  const format = typeof raw.format === "string" && raw.format.trim() ? raw.format.trim() : "export-v1";
  const baselinePath = typeof raw.baselinePath === "string" && raw.baselinePath.trim() && !raw.baselinePath.includes("\0")
    ? raw.baselinePath.trim()
    : null;
  const maxFiles = Number.isInteger(raw.maxFiles) && raw.maxFiles > 0 ? Math.min(raw.maxFiles, 2000) : DEFAULT_MAX_FILES;
  const maxFileBytes = Number.isInteger(raw.maxFileBytes) && raw.maxFileBytes > 0 ? Math.min(raw.maxFileBytes, 4 * 1024 * 1024) : DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = Number.isInteger(raw.maxTotalBytes) && raw.maxTotalBytes > 0 ? Math.min(raw.maxTotalBytes, 50 * 1024 * 1024) : DEFAULT_MAX_TOTAL_BYTES;
  if (transport === "ssh") {
    const host = typeof raw.host === "string" ? raw.host.trim() : "";
    if (!isValidSshHost(host)) return null;
    const connectTimeoutS = Number.isInteger(raw.connectTimeoutS) && raw.connectTimeoutS > 0 ? Math.min(raw.connectTimeoutS, 15) : DEFAULT_SSH_CONNECT_TIMEOUT_S;
    const timeoutMs = Number.isInteger(raw.timeoutMs) && raw.timeoutMs >= 500 ? Math.min(raw.timeoutMs, 30_000) : DEFAULT_SSH_TIMEOUT_MS;
    return { transport: "ssh", host, path: vaultPath, baselinePath, format, maxFiles, maxFileBytes, maxTotalBytes, connectTimeoutS, timeoutMs };
  }
  return { transport: "local", host: null, path: vaultPath, baselinePath, format, maxFiles, maxFileBytes, maxTotalBytes };
}

function sanitizeAnyRelPath(rel) {
  if (typeof rel !== "string") return null;
  const trimmed = rel.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (trimmed === ".") return ".";
  const norm = trimmed.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!norm || /^[A-Za-z]:/.test(norm)) return null;
  const parts = norm.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  if (parts[0] === ".obsidian" || parts.some((p) => p === ".obsidian")) return null;
  return parts.join("/");
}

/**
 * Read all `.md` files inside a local directory (read-only).
 * Ignores non-`.md` files, `.obsidian`, dotfiles inside subpaths if skipped, and symlinks.
 */
export function readLocalVault(rootDir, opts = {}) {
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const resolvedRoot = path.resolve(String(rootDir));
  const stat = fs.lstatSync(resolvedRoot, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) {
    const err = new Error("Vault folder not found.");
    err.code = "ENOENT";
    throw err;
  }
  const realRoot = fs.realpathSync(resolvedRoot);
  const files = {};
  const skipped = [];
  let totalBytes = 0;
  let fileCount = 0;
  let truncated = false;
  let truncatedReason = null;

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      const relDir = sanitizeAnyRelPath(path.relative(realRoot, dir) || ".");
      if (relDir) skipped.push({ rel: relDir, reason: "unreadable" });
      return;
    }
    for (const entry of entries) {
      if (truncated) break;
      const name = entry.name;
      if (name === ".obsidian") continue;
      const full = path.join(dir, name);
      let lst;
      try {
        lst = fs.lstatSync(full);
      } catch {
        const relUn = sanitizeAnyRelPath(path.relative(realRoot, full));
        if (relUn) skipped.push({ rel: relUn, reason: "unreadable" });
        continue;
      }
      if (lst.isSymbolicLink()) {
        const relSym = sanitizeAnyRelPath(path.relative(realRoot, full));
        if (relSym) skipped.push({ rel: relSym, reason: "symlink" });
        continue;
      }
      if (lst.isDirectory()) {
        walk(full);
        continue;
      }
      if (!lst.isFile()) continue;
      if (!name.toLowerCase().endsWith(".md")) continue;
      const rel = sanitizeVaultRelPath(path.relative(realRoot, full));
      if (!rel) continue;
      if (fileCount >= maxFiles) {
        truncated = true;
        truncatedReason = "file-cap";
        skipped.push({ rel, reason: "file-cap" });
        break;
      }
      if (lst.size > maxFileBytes) {
        skipped.push({ rel, reason: "file-too-large", size: lst.size });
        continue;
      }
      if (totalBytes + lst.size > maxTotalBytes) {
        truncated = true;
        truncatedReason = "total-size-cap";
        skipped.push({ rel, reason: "total-size-cap" });
        break;
      }
      let realFull;
      try {
        realFull = fs.realpathSync(full);
      } catch {
        skipped.push({ rel, reason: "unreadable" });
        continue;
      }
      if (realFull !== realRoot && !realFull.startsWith(realRoot + path.sep)) {
        skipped.push({ rel, reason: "outside-root" });
        continue;
      }
      let buf;
      try {
        buf = fs.readFileSync(realFull);
      } catch {
        skipped.push({ rel, reason: "unreadable" });
        continue;
      }
      if (buf.length > maxFileBytes) {
        skipped.push({ rel, reason: "file-too-large", size: buf.length });
        continue;
      }
      totalBytes += buf.length;
      fileCount++;
      files[rel] = buf.toString("utf8");
    }
  };

  walk(realRoot);
  return { files, skipped, truncated, truncatedReason, totalBytes, fileCount };
}

/**
 * Build a PowerShell `-EncodedCommand` script that safely reads `.md` files from `remotePath`.
 * The remote path is embedded purely as a base64-encoded UTF-8 byte string — never interpolated
 * into shell or PowerShell syntax — so spaces, quotes, `$`, backticks, and non-ASCII names are safe.
 */
export function buildWindowsReadCommand(remotePath, { maxFiles = DEFAULT_MAX_FILES, maxFileBytes = DEFAULT_MAX_FILE_BYTES, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES } = {}) {
  const pathB64 = Buffer.from(String(remotePath), "utf8").toString("base64");
  const mf = Math.max(1, Math.min(2000, Math.floor(Number(maxFiles) || DEFAULT_MAX_FILES)));
  const mfb = Math.max(1, Math.min(4 * 1024 * 1024, Math.floor(Number(maxFileBytes) || DEFAULT_MAX_FILE_BYTES)));
  const mtb = Math.max(1, Math.min(50 * 1024 * 1024, Math.floor(Number(maxTotalBytes) || DEFAULT_MAX_TOTAL_BYTES)));
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    `$root = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${pathB64}'))`,
    "if (-not (Test-Path -LiteralPath $root -PathType Container)) { Write-Output '{\"ok\":false,\"error\":\"missing\"}'; exit 0 }",
    "$rootItem = Get-Item -LiteralPath $root -Force",
    "$rootFull = $rootItem.FullName.TrimEnd('\\')",
    "$rootPrefix = $rootFull + '\\'",
    `$maxFiles = ${mf}`,
    `$maxFileBytes = ${mfb}`,
    `$maxTotalBytes = ${mtb}`,
    "$files = @()",
    "$skipped = @()",
    "$totalBytes = 0",
    "$truncated = $false",
    "$truncatedReason = $null",
    "$queue = New-Object System.Collections.Generic.Queue[string]",
    "$queue.Enqueue($rootFull)",
    "while ($queue.Count -gt 0 -and -not $truncated) {",
    "  $dir = $queue.Dequeue()",
    "  try {",
    "    $entries = @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction Stop | Sort-Object Name)",
    "  } catch {",
    "    $relDir = if ($dir.Length -gt $rootPrefix.Length) { $dir.Substring($rootPrefix.Length).Replace('\\', '/') } else { '' }",
    "    $relB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($relDir))",
    "    $skipped += [PSCustomObject]@{ relB64 = $relB64; reason = 'unreadable' }",
    "    continue",
    "  }",
    "  foreach ($item in $entries) {",
    "    if ($truncated) { break }",
    "    $full = $item.FullName",
    "    if (-not $full.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) { continue }",
    "    $rel = $full.Substring($rootPrefix.Length).Replace('\\', '/')",
    "    if ($rel -match '(^|/)\\.obsidian(/|$)') { continue }",
    "    $relB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($rel))",
    "    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {",
    "      $skipped += [PSCustomObject]@{ relB64 = $relB64; reason = 'reparse-point' }",
    "      continue",
    "    }",
    "    if ($item.PSIsContainer) {",
    "      $queue.Enqueue($full)",
    "      continue",
    "    }",
    "    if (-not $rel.ToLowerInvariant().EndsWith('.md')) { continue }",
    "    if ($files.Count -ge $maxFiles) { $truncated = $true; $truncatedReason = 'file-cap'; $skipped += [PSCustomObject]@{ relB64 = $relB64; reason = 'file-cap' }; break }",
    "    if ($item.Length -gt $maxFileBytes) { $skipped += [PSCustomObject]@{ relB64 = $relB64; reason = 'file-too-large'; size = $item.Length }; continue }",
    "    if (($totalBytes + $item.Length) -gt $maxTotalBytes) { $truncated = $true; $truncatedReason = 'total-size-cap'; $skipped += [PSCustomObject]@{ relB64 = $relB64; reason = 'total-size-cap' }; break }",
    "    try {",
    "      $bytes = [System.IO.File]::ReadAllBytes($full)",
    "    } catch {",
    "      $skipped += [PSCustomObject]@{ relB64 = $relB64; reason = 'unreadable' }",
    "      continue",
    "    }",
    "    $totalBytes += $bytes.Length",
    "    $contentB64 = [Convert]::ToBase64String($bytes)",
    "    $files += [PSCustomObject]@{ relB64 = $relB64; contentB64 = $contentB64; size = $bytes.Length }",
    "  }",
    "}",
    "@{ ok = $true; files = @($files); skipped = @($skipped); truncated = $truncated; truncatedReason = $truncatedReason; totalBytes = $totalBytes } | ConvertTo-Json -Compress -Depth 4",
  ].join("\n");
  return Buffer.from(script, "utf16le").toString("base64");
}

/** Decode the JSON payload emitted by `buildWindowsReadCommand` (also exported for unit tests). */
export function parseRemoteReadPayload(stdout, { maxFiles = DEFAULT_MAX_FILES, maxFileBytes = DEFAULT_MAX_FILE_BYTES, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES } = {}) {
  const raw = String(stdout ?? "").replace(/^\uFEFF/, "").trim();
  if (!raw) throw new Error("Empty response from vault host.");
  // Strip any SSH banners that could precede the JSON object.
  const idx = raw.indexOf("{");
  if (idx < 0) throw new Error("Unexpected response from vault host.");
  const data = JSON.parse(raw.slice(idx));
  if (!data?.ok) {
    const err = new Error(data?.error === "missing" ? "Vault folder not found on remote host." : "Could not read remote vault folder.");
    err.code = data?.error === "missing" ? "ENOENT" : "EREMOTE";
    throw err;
  }
  const files = {};
  const skipped = [];
  let totalBytes = 0;
  let fileCount = 0;
  let truncated = Boolean(data.truncated);
  let truncatedReason = typeof data.truncatedReason === "string" && data.truncatedReason ? data.truncatedReason : null;
  for (const s of Array.isArray(data.skipped) ? data.skipped : []) {
    try {
      const rel = Buffer.from(String(s.relB64 ?? ""), "base64").toString("utf8");
      skipped.push({ rel, reason: String(s.reason ?? "skipped"), ...(Number.isFinite(s.size) ? { size: s.size } : {}) });
    } catch { /* ignore malformed skip entry */ }
  }
  for (const f of Array.isArray(data.files) ? data.files : []) {
    if (fileCount >= maxFiles) {
      truncated = true;
      truncatedReason ??= "file-cap";
      try {
        const capRel = Buffer.from(String(f.relB64 ?? ""), "base64").toString("utf8");
        skipped.push({ rel: capRel, reason: "file-cap" });
      } catch { /* ignore */ }
      break;
    }
    let rel;
    let buf;
    try {
      rel = Buffer.from(String(f.relB64 ?? ""), "base64").toString("utf8");
      buf = Buffer.from(String(f.contentB64 ?? ""), "base64");
    } catch {
      continue;
    }
    const safeRel = sanitizeVaultRelPath(rel);
    if (!safeRel) {
      skipped.push({ rel, reason: "unsafe-path" });
      continue;
    }
    if (buf.length > maxFileBytes) {
      skipped.push({ rel: safeRel, reason: "file-too-large", size: buf.length });
      continue;
    }
    if (totalBytes + buf.length > maxTotalBytes) {
      truncated = true;
      truncatedReason ??= "total-size-cap";
      skipped.push({ rel: safeRel, reason: "total-size-cap" });
      break;
    }
    totalBytes += buf.length;
    fileCount++;
    files[safeRel] = buf.toString("utf8");
  }
  if (truncated && !truncatedReason) {
    truncatedReason = skipped.find((s) => s.reason === "file-cap" || s.reason === "total-size-cap")?.reason ?? "cap";
  }
  return { files, skipped, truncated, truncatedReason, totalBytes, fileCount };
}

/**
 * Read all `.md` files from a Windows host over `ssh` (read-only). Never hangs.
 * Injectable `execFileFn` for unit tests.
 */
export function readSshVault(cfg, { execFileFn = execFile } = {}) {
  if (!isValidSshHost(cfg?.host)) {
    return Promise.reject(Object.assign(new Error("Invalid SSH host."), { code: "EINVAL" }));
  }
  const encoded = buildWindowsReadCommand(cfg.path, cfg);
  const args = [
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${cfg.connectTimeoutS ?? DEFAULT_SSH_CONNECT_TIMEOUT_S}`,
    "-o", "ServerAliveInterval=3",
    "-o", "ServerAliveCountMax=1",
    "--",
    cfg.host,
    `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`,
  ];
  const timeout = cfg.timeoutMs ?? DEFAULT_SSH_TIMEOUT_MS;
  const maxBuffer = Math.max(4 * 1024 * 1024, Math.ceil((cfg.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES) * 1.5) + 1024 * 1024);
  return new Promise((resolve, reject) => {
    execFileFn("ssh", args, { timeout, maxBuffer, windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        const msg = err.killed || err.signal === "SIGTERM"
          ? `Timed out reaching ${cfg.host}.`
          : `Could not reach ${cfg.host}.`;
        const wrapped = new Error(msg);
        wrapped.code = err.killed ? "ETIMEDOUT" : (err.code || "EUNREACHABLE");
        wrapped.detail = String(stderr || err.message || "").slice(0, 300);
        reject(wrapped);
        return;
      }
      try {
        resolve(parseRemoteReadPayload(stdout, cfg));
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}

/** Dispatch a read-only vault read using the normalized config. */
export async function readVault(cfg, opts = {}) {
  if (!cfg) throw Object.assign(new Error("Vault is not configured."), { status: 404 });
  if (cfg.transport === "local") return readLocalVault(cfg.path, cfg);
  if (cfg.transport === "ssh") return readSshVault(cfg, opts);
  throw new Error(`Unsupported vault transport: ${cfg.transport}`);
}
