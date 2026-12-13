// Legacy profile aliases (docs/PLAN_PROFILES_ROLE_ONLY.md P5c, idea-77): the ONE alias table. Old/short spawn names ->
// the canonical profile name. profiles.mjs re-exports it as LEGACY_PROFILE_ALIASES; provider-failover.mjs and the
// spawn hook (server/hooks/agent-duties.ts matchStoredProfile) read it from here. Coordinator aliases use
// the shared Claude defaults. Workaround: removed with the old names in P5f.
import { coordinatorProfileAlias } from "./coordinator-profiles.mjs";

export const LEGACY_PROFILE_ALIASES = Object.freeze({
  "Lead - Opus": "Lead - Claude",
  "Brainstorm - Opus": "Brainstorm - Claude",
  "Art - Gemini": "Art Director - Gemini",
  "Art - Opus": "Art Painter - Opus",
  "Builder - Gemini": "Lead - Gemini",
  "Reviewer - Gemini": "Review - Gemini",
  Lead: coordinatorProfileAlias("Lead"),
  Brainstorm: coordinatorProfileAlias("Brainstorm"),
  Buddy: coordinatorProfileAlias("Buddy"),
  RiffBot: coordinatorProfileAlias("RiffBot"),
  Worker: "Implement - Sonnet",
  Coder: "Work Order - DSP",
  Reviewer: "Review - Gemini",
  Fast: "Pre-check - Flash",
});
