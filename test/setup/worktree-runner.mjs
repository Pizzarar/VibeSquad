// Worktree removal requires a readable runner roster, including for fixtures with zero agents.
import "./hermetic.mjs";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

mkdirSync(join(process.env.VIBESQUAD_HOME, "runner", "agents"), { recursive: true });
