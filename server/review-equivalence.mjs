// idea-2834 (1219A C2): does a review of commit R still cover candidate tip C after a merge or a fast-forward?
//
// The verdict gate compared the verdict's SHA prefix with the candidate tip, so a clean `Merge origin/master into <unit>`
// (a new SHA) read as "hash mismatch (stale review)" and Hubs overrode by hand-matching hunks (onechat-b8 rn-1309adbfb2ec
// 4d26bf54 -> cbb56405; mod-grok-review-row2 rn-86f0bec596e2 58b79666 -> 9fcf45f3, 12-18). reviewCoversTip is the one rule
// `vs verdict` (cli/vs.mjs) and the hooks (server/push-guard.mjs) share. It fails closed: anything it cannot prove is stale.
//
// Path "tree": R is an ancestor of C, both resolve to the same tree, and every intervening commit in R..C (at most
// MAX_TRANSITION_COMMITS) resolves to that exact tree (empty/no-op follow-ups; commit+revert or side-branch drift falls
// through to unit-diff / stale).
// Path "unit-diff": C = R plus merges of upstream only. `upstream` must be a trusted integration commit the caller chose
// (origin's master for `vs verdict`, the master side of the merge for the hooks), never a ref from the verdict or a flag:
//   1. reviewed base B = the unique merge-base(R, upstream), B != R; a range verdict's own base must be B or below it (the
//      reviewed range covers the whole unit), and B must sit under the candidate's base N (upstream only moved forward);
//   2. candidate base N = the unique merge-base(C, upstream), N != C;
//   3. every commit C has that neither R nor upstream has is a 2-parent merge of the unit side (R descendant) with an
//      upstream ancestor (p2 <= upstream), at most MAX_TRANSITION_COMMITS;
//   4. for every such merge M (including C) with merge-base N_M = onlyBase(M, upstream), the canonical unit diff B..R
//      equals N_M..M byte for byte (canonicalUnitDiff: modes, binary blob ids, renames as delete+add, hunk bodies with
//      context; only hunk positions are dropped);
//   5. for every such merge M (including C), replaying B..R onto N_M with git's own merge
//      (`merge-tree --write-tree --merge-base B N_M R`) is clean and gives M's exact tree, pinning every hunk and refusing
//      unreviewed changes smuggled into an intermediate merge tree and reverted before C.
// Tier A scope and writer checks (server/review-risk.mjs verifyReview) are not touched: they still run against C.
import { execFileSync } from "node:child_process";

export const MAX_TRANSITION_COMMITS = 64;
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function defaultGit(args, cwd, input) {
  return execFileSync("git", args, { cwd, encoding: "utf8", ...(input === undefined ? { stdio: ["ignore", "pipe", "pipe"] } : { input, stdio: ["pipe", "pipe", "pipe"] }), maxBuffer: 256 * 1024 * 1024 });
}

/** Plumbing patch flags, fixed so user config (renames, algorithm, prefixes, color) cannot change the canonical form. */
const PATCH_ARGS = ["diff-tree", "-r", "-p", "--no-renames", "--full-index", "--binary", "-U3", "--diff-algorithm=myers", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];

/**
 * The canonical form of a `diff-tree -p` patch for comparing one unit's change on two bases: every line kept byte for byte
 * except (a) a hunk header's start lines and function context (`@@ -12,3 +14,4 @@ fn` -> `@@ -,3 +,4 @@`), since upstream
 * lines above a hunk move it, and (b) a text file's `index <old>..<new>` blob ids (its hunks carry the content). A binary
 * file keeps its blob ids: a binary delta read on another base could mean other bytes. Pure.
 */
export function canonicalUnitDiff(patch) {
  const files = String(patch ?? "").split(/(?=^diff --git )/m);
  return files.map((file) => {
    const binary = /^(?:GIT binary patch|Binary files )/m.test(file);
    return file.split("\n").map((line) => {
      if (line.startsWith("@@ ")) {
        const m = /^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/.exec(line);
        return m ? `@@ -${m[1] ?? ""} +${m[2] ?? ""} @@` : line;
      }
      if (!binary && line.startsWith("index ")) return line.replace(/^index [0-9a-f]+\.\.[0-9a-f]+/, "index");
      return line;
    }).join("\n");
  }).join("");
}

/**
 * Does a review of `reviewed` (full sha; optional range `base`, a sha or prefix the verdict named) cover `candidate` (full
 * sha)? `upstream`: the trusted integration commit (see the header). Returns { ok, path: "same"|"tree"|"unit-diff"|null,
 * reason }. Any git error, ambiguity or limit is { ok: false } (stale).
 */
export function reviewCoversTip({ reviewed, candidate, base = "", upstream = "", cwd = process.cwd(), git = defaultGit } = {}) {
  const stale = (reason) => ({ ok: false, path: null, reason });
  const run = (args) => git(args, cwd);
  const ok = (args) => {
    try {
      run(args);
      return true;
    } catch {
      return false;
    }
  };
  const commit = (rev) => {
    try {
      return run(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).trim().toLowerCase();
    } catch {
      return "";
    }
  };
  const R = String(reviewed ?? "").trim().toLowerCase();
  const C = String(candidate ?? "").trim().toLowerCase();
  if (!FULL_SHA_RE.test(R) || !FULL_SHA_RE.test(C) || commit(R) !== R || commit(C) !== C) return stale("reviewed or candidate commit does not resolve");
  if (R === C) return { ok: true, path: "same", reason: "" };
  if (!ok(["merge-base", "--is-ancestor", R, C])) return stale(`reviewed ${R.slice(0, 8)} is not an ancestor of ${C.slice(0, 8)}`);
  try {
    const rTree = run(["rev-parse", `${R}^{tree}`]).trim().toLowerCase();
    const cTree = run(["rev-parse", `${C}^{tree}`]).trim().toLowerCase();
    const sameTree = FULL_SHA_RE.test(rTree) && rTree === cTree;
    if (sameTree) {
      // idea-2969 (Sol rn-2d9fad39f1e8 M1): equal endpoint trees alone let intervening non-equivalent commits (e.g.
      // commit + revert) ride a prior PASS. Require every commit in R..C (within MAX_TRANSITION_COMMITS) to have R^{tree}.
      const lines = run(["rev-list", "--format=%T", `--max-count=${MAX_TRANSITION_COMMITS + 1}`, C, `^${R}`]).split(/\r?\n/).filter(Boolean);
      if (lines.length >= 2 && lines.length % 2 === 0 && lines.length / 2 <= MAX_TRANSITION_COMMITS) {
        let allSame = true;
        for (let i = 0; i < lines.length; i += 2) {
          const sha = lines[i].startsWith("commit ") ? lines[i].slice(7).trim().toLowerCase() : "";
          if (!FULL_SHA_RE.test(sha) || lines[i + 1].trim().toLowerCase() !== rTree) {
            allSame = false;
            break;
          }
        }
        if (allSame) return { ok: true, path: "tree", reason: "" };
      }
    }
    const U = String(upstream ?? "").trim().toLowerCase();
    if (!FULL_SHA_RE.test(U) || commit(U) !== U) {
      return stale(sameTree ? "intervening commit trees differ and no verified upstream to account for it" : "trees differ and no verified upstream to account for it");
    }
    const onlyBase = (a, b) => {
      let out = "";
      try {
        out = run(["merge-base", "--all", a, b]).trim();
      } catch {
        return "";
      }
      const all = out.split(/\s+/).filter(Boolean);
      return all.length === 1 ? all[0].toLowerCase() : "";
    };
    const B = onlyBase(R, U);
    const N = onlyBase(C, U);
    if (!B || !N) return stale("no unique merge base with upstream");
    if (B === R || N === C) return stale("the reviewed or candidate commit is already upstream");
    const b0 = String(base ?? "").trim().toLowerCase();
    if (b0) {
      const from = commit(b0);
      if (!from || !from.startsWith(b0) || !ok(["merge-base", "--is-ancestor", from, B])) return stale("the reviewed range does not cover the whole unit");
    }
    if (!ok(["merge-base", "--is-ancestor", B, N])) return stale("the candidate is merged onto an older upstream than the review");
    const extra = run(["rev-list", "--parents", `--max-count=${MAX_TRANSITION_COMMITS + 1}`, C, `^${R}`, `^${U}`]).split(/\r?\n/).filter(Boolean);
    if (!extra.length) return stale("no transition commits between the reviewed commit and the candidate");
    if (extra.length > MAX_TRANSITION_COMMITS) return stale("too many commits between the reviewed commit and the candidate");
    // H1 (rn-0b92c90d0085): verify every intervening merge commit in C ^R ^U against trusted upstream U and its expected
    // tree, so an intermediate merge cannot smuggle an unreviewed change and revert it before C or merge a non-upstream line.
    const merges = [];
    for (const line of extra) {
      const [sha, ...parents] = line.trim().split(/\s+/).map((s) => s.toLowerCase());
      if (!FULL_SHA_RE.test(sha) || parents.length !== 2) {
        return stale(`commit ${sha.slice(0, 8)} after the review is not an upstream merge`);
      }
      const [p1, p2] = parents;
      if (!ok(["merge-base", "--is-ancestor", R, p1]) || !ok(["merge-base", "--is-ancestor", p2, U])) {
        return stale(`commit ${sha.slice(0, 8)} after the review is not an upstream merge`);
      }
      merges.push(sha);
    }
    const reviewedDiff = canonicalUnitDiff(run([...PATCH_ARGS, B, R]));
    if (!reviewedDiff) return stale("the unit diff changed since the review");
    for (const m of merges) {
      const nm = m === C ? N : onlyBase(m, U);
      if (!nm || nm === m) return stale(`commit ${m.slice(0, 8)} has no unique merge base with upstream`);
      if (!ok(["merge-base", "--is-ancestor", B, nm])) return stale(`commit ${m.slice(0, 8)} is merged onto an older upstream than the review`);
      const mDiff = canonicalUnitDiff(run([...PATCH_ARGS, nm, m]));
      if (mDiff !== reviewedDiff) {
        return stale(m === C ? "the unit diff changed since the review" : `intermediate merge ${m.slice(0, 8)} changed the unit diff`);
      }
      let replay = "";
      try {
        replay = run(["merge-tree", "--write-tree", "--no-messages", "--merge-base", B, nm, R]).split(/\r?\n/)[0].trim().toLowerCase();
      } catch {
        return stale(m === C ? "the reviewed change does not replay cleanly onto the candidate's upstream" : `the reviewed change does not replay cleanly at intermediate merge ${m.slice(0, 8)}`);
      }
      if (!replay || replay !== run(["rev-parse", `${m}^{tree}`]).trim().toLowerCase()) {
        return stale(m === C ? "the candidate tree is not the reviewed change on its upstream" : `intermediate merge ${m.slice(0, 8)} tree is not the reviewed change on its upstream`);
      }
    }
    return { ok: true, path: "unit-diff", reason: "" };
  } catch (err) {
    return stale(`git: ${String(err?.message ?? err).split("\n")[0]}`);
  }
}

/**
 * The commits a review may name for candidate `tip` (full sha) merged onto `upstream`: tip's first-parent chain outside
 * upstream, newest first, after tip itself, through the first non-merge commit (a reviewed commit is below the upstream merges
 * a writer or Hub made afterwards). At most `max`. Candidates only: reviewCoversTip decides. [] on any git error.
 */
export function reviewAliases({ tip, upstream, cwd = process.cwd(), git = defaultGit, max = 16 } = {}) {
  const t = String(tip ?? "").toLowerCase();
  const u = String(upstream ?? "").toLowerCase();
  if (!FULL_SHA_RE.test(t) || !FULL_SHA_RE.test(u)) return [];
  let lines = [];
  try {
    lines = git(["rev-list", "--first-parent", "--parents", `--max-count=${max + 1}`, t, `^${u}`], cwd).split("\n").filter(Boolean);
  } catch {
    return [];
  }
  const out = [];
  for (const [i, line] of lines.entries()) {
    const [sha, ...parents] = line.trim().split(/\s+/);
    if (i > 0) out.push(sha.toLowerCase());
    if (i > 0 && parents.length < 2) break;
  }
  return out.slice(0, max);
}

/**
 * idea-2946 (gate audit 12-19 row 11): does a review of `reviewed` (full sha; optional range `base`) still hold for `candidate`
 * when the reviewed commits were cherry-picked or rebased onto a newer upstream (a different SHA, not a descendant)? Callers
 * use it only at ordinary stakes: Tier A stays bound to the exact SHA (or reviewCoversTip). Fail closed, in order:
 *   1. reviewed base B = the unique merge-base(R, upstream), B != R; a range verdict's own base must be B or below it;
 *   2. candidate base N = the unique merge-base(C, upstream), N != C, and B is an ancestor of N (the new base contains the
 *      reviewed base);
 *   3. the unit change is the same and nothing rides along (M2, rn-3fa14ffe113a): B..R has a non-empty net diff, N..C has
 *      no merge commit, and either the `git patch-id --stable` sequence of the non-merge commits in B..R equals that of
 *      N..C (commit-for-commit cherry-pick/rebase) or N..C is one commit whose canonical diff equals B..R's (a squash);
 *   4. replaying B..R onto N (`merge-tree --write-tree --merge-base B N R`) is clean and gives C's tree exactly, which pins
 *      every hunk to its place and refuses a whitespace-only drift patch-id would ignore; commit for commit, each prefix
 *      B..r_i replayed onto N must also give the i-th candidate commit's tree (no unreviewed intermediate tree).
 * Returns { ok, path: "patch-equivalent"|null, reason }.
 */
export function reviewPatchEquivalent({ reviewed, candidate, base = "", upstream = "", cwd = process.cwd(), git = defaultGit } = {}) {
  const stale = (reason) => ({ ok: false, path: null, reason });
  const run = (args, input) => git(args, cwd, input);
  const ok = (args) => {
    try {
      run(args);
      return true;
    } catch {
      return false;
    }
  };
  const commit = (rev) => {
    try {
      return run(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).trim().toLowerCase();
    } catch {
      return "";
    }
  };
  const onlyBase = (a, b) => {
    try {
      const all = run(["merge-base", "--all", a, b]).trim().split(/\s+/).filter(Boolean);
      return all.length === 1 ? all[0].toLowerCase() : "";
    } catch {
      return "";
    }
  };
  const R = String(reviewed ?? "").trim().toLowerCase();
  const C = String(candidate ?? "").trim().toLowerCase();
  const U = String(upstream ?? "").trim().toLowerCase();
  if (!FULL_SHA_RE.test(R) || !FULL_SHA_RE.test(C) || commit(R) !== R || commit(C) !== C) return stale("reviewed or candidate commit does not resolve");
  if (R === C) return stale("same commit");
  if (!FULL_SHA_RE.test(U) || commit(U) !== U) return stale("no verified upstream to compare bases against");
  try {
    const B = onlyBase(R, U);
    const N = onlyBase(C, U);
    if (!B || !N) return stale("no unique merge base with upstream");
    if (B === R || N === C) return stale("the reviewed or candidate commit is already upstream");
    const b0 = String(base ?? "").trim().toLowerCase();
    if (b0) {
      const from = commit(b0);
      if (!from || !from.startsWith(b0) || !ok(["merge-base", "--is-ancestor", from, B])) return stale("the reviewed range does not cover the whole unit");
    }
    if (!ok(["merge-base", "--is-ancestor", B, N])) return stale("the candidate's base does not contain the reviewed base");
    // M2 (rn-3fa14ffe113a): fail closed instead of modelling history. A net-empty reviewed change, or a merge in the
    // candidate's own commits, never carries; the candidate's commits are the reviewed ones commit for commit (same
    // patch-id sequence) or one squash commit with the same net diff, so no extra or reverting commit rides along.
    const reviewedDiff = canonicalUnitDiff(run([...PATCH_ARGS, B, R]));
    if (!reviewedDiff.trim()) return stale("the reviewed change has an empty net diff");
    if (run(["rev-list", "--merges", "--max-count=1", C, `^${N}`]).trim()) return stale("the candidate's commits include a merge");
    const ids = (from, to) => {
      const shas = run(["rev-list", "--reverse", "--no-merges", `--max-count=${MAX_TRANSITION_COMMITS + 1}`, to, `^${from}`]).split("\n").filter(Boolean);
      if (shas.length > MAX_TRANSITION_COMMITS) return null;
      return shas.map((sha) => ({ sha, id: run(["patch-id", "--stable"], run([...PATCH_ARGS, `${sha}^`, sha])).trim().split(/\s+/)[0] ?? "" }));
    };
    const a = ids(B, R);
    const b = ids(N, C);
    if (!a?.length || !b?.length || [...a, ...b].some((x) => !x.id)) return stale("the candidate's change is not patch-equivalent to the reviewed change");
    const commitForCommit = a.map((x) => x.id).join(",") === b.map((x) => x.id).join(",");
    const squash = b.length === 1 && reviewedDiff === canonicalUnitDiff(run([...PATCH_ARGS, N, C]));
    if (!commitForCommit && !squash) return stale("the candidate's change is not patch-equivalent to the reviewed change");
    const replayOnto = (rev) => {
      try {
        return run(["merge-tree", "--write-tree", "--no-messages", "--merge-base", B, N, rev]).split("\n")[0].trim();
      } catch {
        return "";
      }
    };
    // Round 3 M1 (rn-1d1c1e0171f7): patch-id ignores whitespace and hunk positions, so equal ids plus an equal final tree
    // still let an unreviewed intermediate tree through. Commit for commit, each candidate commit's tree must be the
    // reviewed prefix B..r_i replayed onto N; any conflict or mismatch refuses.
    if (commitForCommit && b.length > 1) {
      for (const [i, r] of a.entries()) {
        const t = replayOnto(r.sha);
        if (!t || t !== run(["rev-parse", `${b[i].sha}^{tree}`]).trim()) return stale(`candidate commit ${b[i].sha.slice(0, 8)} is not reviewed commit ${r.sha.slice(0, 8)} on the candidate's base`);
      }
    }
    const replay = replayOnto(R);
    if (!replay) return stale("the reviewed change does not replay cleanly onto the candidate's base");
    if (replay !== run(["rev-parse", `${C}^{tree}`]).trim()) return stale("the candidate tree is not the reviewed change on its base");
    return { ok: true, path: "patch-equivalent", reason: "" };
  } catch (err) {
    return stale(`git: ${String(err?.message ?? err).split("\n")[0]}`);
  }
}
