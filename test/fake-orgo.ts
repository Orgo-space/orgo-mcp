/**
 * A stand-in for an Orgo host: the OAuth token endpoint with rotating refresh
 * tokens (a replayed or unknown one is invalid_grant, as in
 * OAuthTokenIssuer::exchangeRefreshToken) and an API that records calls.
 */

import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Profiles } from '../src/lib/profiles.js';

export interface FakeOrgo {
  host: string;
  refreshes: number;
  calls: { method: string; path: string; auth: string }[];
  /** Refresh tokens the server still accepts. */
  valid: Set<string>;
  identityOnly: boolean;
  close(): Promise<void>;
}

export async function fakeOrgo(): Promise<FakeOrgo> {
  const state = { refreshes: 0, calls: [], valid: new Set<string>(), identityOnly: false } as unknown as FakeOrgo;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'POST' && url.pathname === '/api/v1/oauth/token') {
        const p = new URLSearchParams(body);
        const rt = p.get('refresh_token') ?? '';
        if (p.get('grant_type') !== 'refresh_token' || !state.valid.has(rt)) {
          return json(400, { error: 'invalid_grant', error_description: 'Refresh token has been revoked.' });
        }
        state.valid.delete(rt);
        state.refreshes++;
        const next = `rt-${state.refreshes}-${Math.random()}`;
        state.valid.add(next);
        // Slow enough that concurrent callers really overlap.
        setTimeout(
          () => json(200, { access_token: `at-${state.refreshes}`, expires_in: 3600, refresh_token: next, scope: 'profile email full_access' }),
          80,
        );
        return;
      }
      state.calls.push({ method: req.method ?? '', path: url.pathname, auth: String(req.headers.authorization ?? '') });
      if (state.identityOnly && url.pathname !== '/api/v1/me') {
        return json(403, { detail: 'The granted OAuth scope does not include this resource.' });
      }
      json(200, { ok: true, path: url.pathname });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  // A failed assertion skips close(); the test file must still end.
  server.unref();
  const addr = server.address();
  state.host = `127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  state.close = () => new Promise((r) => server.close(() => r()));
  return state;
}

export function tempEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ORGO_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'orgo-cli-')), ORGO_CREDENTIAL_STORE: 'file', ...extra };
}

/** A signed-in profile against the fake host. `expired` makes the next call refresh. */
export function seed(env: NodeJS.ProcessEnv, fake: FakeOrgo, name: string, opts: { expired?: boolean; refreshedAt?: number } = {}) {
  const refreshToken = `rt-seed-${name}`;
  fake.valid.add(refreshToken);
  new Profiles(env).save(
    name,
    { host: fake.host, protocol: 'http', clientId: 'dcr_test', user: `${name}@example.org`, createdAt: new Date().toISOString() },
    {
      accessToken: `at-seed-${name}`,
      accessExpiresAt: opts.expired ? Date.now() - 1000 : Date.now() + 3600_000,
      refreshToken,
      scope: 'profile email full_access',
      refreshedAt: opts.refreshedAt ?? Date.now(),
    },
  );
}
