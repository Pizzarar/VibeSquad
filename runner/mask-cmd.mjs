// Mask inline credentials in shell commands before storing or exposing them in /health, logs or tool events
// (idea-1408 M2, idea-1431, idea-1433). Delegates to the shared one-pass span redactor in runner/redact-secrets.mjs
// so shell commands share the same boundary-safe rules without a second regex set.
import { redactSecrets } from './redact-secrets.mjs';

export function maskCommandSecrets(cmd) {
  return redactSecrets(cmd, { mask: '***', includePem: true, includeProse: false, commandMode: true });
}
