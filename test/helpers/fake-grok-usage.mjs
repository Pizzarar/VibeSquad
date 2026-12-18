// Spawned with Node in place of the CLI. The harness supplies the scenario before the CLI args.
const [scenario, ...args] = process.argv.slice(2);
if (args.join(" ") !== "usage --json" || Object.keys(process.env).some(k => /^(?:GROK_|VS_|OPENAI_|NODE_OPTIONS)/i.test(k))) {
  process.exit(2);
}
const body = {
  status: "ok", plan: "SuperGrok", period: "weekly", usedPercent: 22.5, resetsAt: "2027-01-01T00:00:00Z",
  payAsYouGo: { mode: "disabled", usedCents: 0 }, partialFailure: false,
  email: "private@example.com", token: "PRIVATE_TOKEN", userId: "PRIVATE_ID",
};
switch (scenario) {
  case "timeout": setTimeout(() => process.exit(1), 60000); break;
  case "huge": process.stdout.write(" ".repeat(128 * 1024) + JSON.stringify(body)); break;
  case "malformed": console.log("PRIVATE_TOKEN"); break;
  case "login": console.error("Not logged in: PRIVATE_TOKEN"); process.exitCode = 1; break;
  case "expired": console.log(JSON.stringify({ ...body, status: "unauthorized", httpStatus: 401 })); break;
  case "error": console.error("PRIVATE_TOKEN"); process.exitCode = 1; break;
  case "partial": console.log(JSON.stringify({ ...body, partialFailure: true })); break;
  case "missing": console.log(JSON.stringify({ ...body, usedPercent: undefined })); break;
  case "over": console.log(JSON.stringify({ ...body, usedPercent: 110, period: "monthly" })); break;
  case "private": console.log(JSON.stringify({ ...body, plan: body.email })); break;
  case "ok": console.log(JSON.stringify(body)); break;
  default: process.exitCode = 1;
}
