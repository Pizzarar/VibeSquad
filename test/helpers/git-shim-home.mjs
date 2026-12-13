import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The shim starts a separate Node process and clears NODE_OPTIONS. Give that
// process a fixture account home so its main checkout can stay in test temp
// without depending on HOME or TMPDIR to decide which repos are scratch.
export function fixtureNode(home) {
  const node = join(home, 'fixture-node');
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  const preload = join(home, 'account.cjs');
  writeFileSync(preload, "require('node:os').userInfo = () => ({ homedir: __dirname });\n");
  writeFileSync(node, `#!/bin/sh\nexec ${quote(process.execPath)} --require ${quote(preload)} "$@"\n`, { mode: 0o755 });
  return node;
}
