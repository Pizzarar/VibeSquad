import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Keep repository Markdown unchanged. Publish provenance before the atomic
// brief rename, keyed by revision so concurrent readers never pair two edits.
export function briefOriginPath(file, text, home = process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad")) {
  const key = createHash("sha256").update(resolve(file)).update("\0").update(text).digest("hex");
  return join(home, "brief-origins", key + ".json");
}
