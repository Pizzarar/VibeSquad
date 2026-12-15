import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authorizeProposalBuild, upsertProposal } from "../../server/proposals.mjs";

export const lead = {
  id: "rn-leave", title: "Design lead", status: "running",
  labels: { team: "studio", lane: "design", role: "lead" },
};
export const promise = {
  kind: "deliver", direction: "Finish the studio pass", accountableLead: lead.id,
  acceptanceScene: "Open the studio and inspect the lighting.",
  completionCondition: "All three preview scenes load.",
  spendingLimit: { maxUsd: 12, maxMinutes: 30 },
};

export function seedLeave(home) {
  const path = "docs/PLAN_STUDIO.md";
  mkdirSync(join(home, "docs", "brainstorm"), { recursive: true });
  mkdirSync(join(home, "teams", "studio"), { recursive: true });
  writeFileSync(join(home, "docs", "brainstorm", "design.md"), "## In flight\n- Active: " + path + "\n");
  writeFileSync(join(home, path), [
    "# Studio lighting",
    "## Blocks",
    "| Block | Next gate | Status |",
    "|---|---|---|",
    "| B1 Gather references | Review | In flight |",
    "| B2 Set the lighting | UX review | Pending |",
    "| B3 Verify the scenes | Suite → owner decision | Pending |",
  ].join("\n"));
  writeFileSync(join(home, "teams", "studio", "log.jsonl"), [
    { type: "handoff", lane: "design", plan: path, text: "Studio lighting" },
    { type: "done", lane: "design", plan: path, text: "B1 PASS", pass: true },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
}

export function seedLeavePromise(home) {
  const owner = { kind: "owner", id: "owner" };
  const { proposal } = upsertProposal("studio", "design", { id: "lighting", title: "Lighting pass", promise }, owner, home);
  authorizeProposalBuild("studio", "design", { proposalId: proposal.id, revision: proposal.revision }, owner, home);
}
