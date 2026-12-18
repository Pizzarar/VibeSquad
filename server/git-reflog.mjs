/** A reflog message for a commit authored here (not a checkout, reset, branch move or fast-forward). */
const OWN_COMMIT_MSG = /^(?:commit(?: \([^)]*\))?|cherry-pick(?: \([^)]*\))?|revert(?: \([^)]*\))?|am|rebase(?: -[im])? \((?:pick|squash|fixup|reword|edit|continue)\))(?::|$)/;
const ownCommitEntry = (msg) => OWN_COMMIT_MSG.test(msg) || (/^(?:merge [^:]*|pull[^:]*):/.test(msg) && !/Fast-forward/i.test(msg));

export function reflogHasOwnCommit(text) {
  for (const line of text.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab >= 0 && ownCommitEntry(line.slice(tab + 1).trim())) return true;
  }
  return false;
}
