import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Synthetic unified CLI fixture. Only the field names follow the captured Cursor OIDC session.
export function writeGrokLogin(home, expires_at = '2099-01-01T00:00:00Z') {
  const dir = join(home, '.grok');
  mkdirSync(dir, { recursive: true });
  const auth = {
    'cursor::session': {
      key: 'fake.jwt.fixture', refresh_token: 'fake-refresh', auth_mode: 'oidc',
      create_time: '2020-01-01T00:00:00Z', expires_at, oidc_issuer: 'https://issuer.invalid',
      api_origin: 'https://api.invalid', coding_data_retention_opt_out: true,
      email: null, user_id: 'fake-user',
    },
  };
  const file = join(dir, 'auth.json');
  writeFileSync(file, JSON.stringify(auth), { mode: 0o600 });
  return file;
}
