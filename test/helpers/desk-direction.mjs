import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVibesquadMiddleware } from "../../server/vibesquad-api.mjs";

export const team = {
  id: "studio", name: "Studio", color: "#58a6ff", paths: [],
  lanes: [{ id: "studio", name: "Hub", hub: true }, { id: "design", name: "Design", code: "des" }],
};
export const endpoint = "/__vibesquad/teams/studio/direction";

export async function directionServer(t, opts = {}) {
  const home = mkdtempSync(join(tmpdir(), "vs-direction-"));
  const file = join(home, "teams.json");
  const env = { VIBESQUAD_HOME: home, VIBESQUAD_TEAMS_FILE: file };
  const prev = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { force: true, recursive: true });
  });
  writeFileSync(file, JSON.stringify({ teams: [team], folders: [], marker: "preserved" }));
  const server = createServer(createVibesquadMiddleware(home, {
    verifyAgent: async ({ id }) => ({ id, team: team.id, role: "lead" }),
    ...opts,
  }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { home, file, base: `http://127.0.0.1:${server.address().port}` };
}
