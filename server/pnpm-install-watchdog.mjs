// idea-1801: detached child of `vs worktree create`. Runs `pnpm install --frozen-lockfile --prefer-offline` in cwd and, past
// the cap (argv[2] ms), kills pnpm's whole process group (lifecycle scripts included): SIGTERM, then SIGKILL after 30s.
// win32 has no groups: taskkill /T /F via killTrees. Output goes to the inherited log fd.
import { spawn } from "node:child_process";
import { killTrees } from "./proc-tree.mjs";

const capMs = Number(process.argv[2]) || 15 * 60_000;
const win = process.platform === "win32";
const child = spawn("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], {
  stdio: "inherit", shell: win, windowsHide: true, detached: !win, // POSIX: own group, so -pid reaches the whole tree
});
const killGroup = (sig) => {
  try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
};
let killTimer = null;
let capped = false;
const capTimer = setTimeout(() => {
  capped = true;
  console.error(`pnpm install exceeded ${capMs}ms: killing`);
  if (win) { killTrees([child.pid], { sync: true }); process.exit(124); }
  killGroup("SIGTERM");
  killTimer = setTimeout(() => { killGroup("SIGKILL"); process.exit(124); }, 30_000);
}, capMs);
child.on("error", (e) => { console.error(`pnpm install failed to start: ${e?.message ?? e}`); process.exit(127); });
child.on("exit", (code, sig) => {
  clearTimeout(capTimer);
  clearTimeout(killTimer);
  if (capped && !win) killGroup("SIGKILL"); // SIGTERM-ignoring grandchildren
  process.exit(capped ? 124 : code ?? (sig ? 1 : 0));
});
