// Mask inline credentials in shell commands before storing or exposing them in /health, logs or tool events (idea-1408 M2).
const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^@\s/]+)@/g;
const ENV_SECRET_RE = /\b(\w*(?:TOKEN|KEY|SECRET|PASSWORD|PASS)\w*)=(?:"[^"]*"|'[^']*'|\S+)/gi;

export function maskCommandSecrets(cmd) {
  return String(cmd ?? '')
    .replace(URL_USERINFO_RE, '$1***@')
    .replace(ENV_SECRET_RE, '$1=***');
}
