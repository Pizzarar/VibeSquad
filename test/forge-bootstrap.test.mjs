import "./setup/hermetic.mjs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("forge-bootstrap.sh parses as Bash", { skip: process.platform !== "linux" }, () => {
  const script = fileURLToPath(new URL("../scripts/forge-bootstrap.sh", import.meta.url));
  execFileSync("bash", ["-n", script]);
});
