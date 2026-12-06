// Mask inline credentials in shell commands before storing or exposing them in /health, logs or tool events (idea-1408 M2, idea-1431). idea-1433: the second lookbehind arm lets a URL glued to a short flag (curl -xhttp://u:pw@h, pip -ihttps://...) mask too.
const URL_USERINFO_RE = /(?:(?<![a-zA-Z0-9+.-])|(?<=(?:^|[\s;|&(])-[a-zA-Z]))([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^@\s/]+)@/g;
const AUTH_HEADER_RE = /\b(Authorization\s*:\s*(?:Bearer|token|Basic)\s+)[^\s"']+/gi;
const ENV_SECRET_RE = /(^|[\s;|&(])([A-Za-z_]\w*(?:TOKEN|KEY|SECRET|PASSWORD|PASS)\w*)=(?:"[^"]*"|'[^']*'|\S+)/gi;
const FLAG_SECRET_EQ_RE = /(^|[\s;|&(])(--(?:password|token|api-key|secret))=(?:"[^"]*"|'[^']*'|\S+)/gi;
const FLAG_SECRET_SP_RE = /(^|[\s;|&(])(--(?:password|token|api-key|secret))(\s+)(?:"[^"]*"|'[^']*'|[^\s"'-][^\s"']*)/gi;
const TOKEN_PREFIX_RE = /(^|[\s"'=:,])(?:(?:ghp_|gho_|github_pat_|xox[bp]-)[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{8,})/g;

export function maskCommandSecrets(cmd) {
  return String(cmd ?? '')
    .replace(URL_USERINFO_RE, '$1***@')
    .replace(AUTH_HEADER_RE, '$1***')
    .replace(ENV_SECRET_RE, '$1$2=***')
    .replace(FLAG_SECRET_EQ_RE, '$1$2=***')
    .replace(FLAG_SECRET_SP_RE, '$1$2$3***')
    .replace(TOKEN_PREFIX_RE, '$1***');
}
