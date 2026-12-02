/**
 * The client side of Orgo's OAuth server, for `orgo login` and token refresh.
 *
 * Orgo compares redirect_uri exactly (OAuthAuthorizationCodeMinter), so the
 * loopback listener cannot take any free port as RFC 8252 suggests: the client
 * registers a fixed set of loopback ports once and binds the first free one.
 * Loopback hosts are on the connector redirect allowlist, so the consent screen
 * offers full_access to a tenant admin.
 */

import { createServer, type Server } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { hostname } from 'node:os';

export const LOOPBACK_PORTS = [47801, 47802, 47803, 47804, 47805];
export const CLI_SCOPES = 'profile email full_access';
const IDENTITY_SCOPES = new Set(['openid', 'profile', 'email', 'groups', 'roles']);

export interface TokenSet {
  accessToken: string;
  /** Epoch ms. */
  accessExpiresAt: number;
  refreshToken: string;
  scope: string;
  /** Epoch ms of the last code or refresh exchange: the 30-day refresh window counts from here. */
  refreshedAt: number;
}

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function redirectUri(port: number): string {
  return `http://127.0.0.1:${port}/callback`;
}

/** Whether a grant reaches past identity: an identity-only grant is what a non-admin gets. */
export function isDelegated(scope: string): boolean {
  return scope.split(/\s+/).some((s) => s !== '' && !IDENTITY_SCOPES.has(s));
}

export async function registerClient(origin: string, timeoutMs: number): Promise<string> {
  const res = await fetch(`${origin}/api/v1/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: `Orgo CLI (${hostname()})`,
      client_uri: 'https://github.com/orgo-space/orgo-mcp',
      redirect_uris: LOOPBACK_PORTS.map(redirectUri),
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: CLI_SCOPES,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.client_id !== 'string') {
    throw new OAuthError(
      String(body.error ?? 'registration_failed'),
      `Client registration at ${origin} failed (${res.status}): ${String(body.error_description ?? JSON.stringify(body))}`,
      res.status,
    );
  }
  return body.client_id;
}

export async function tokenRequest(
  origin: string,
  params: Record<string, string>,
  timeoutMs: number,
  previousScope = '',
): Promise<TokenSet> {
  const res = await fetch(`${origin}/api/v1/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string') {
    throw new OAuthError(
      String(body.error ?? 'token_failed'),
      String(body.error_description ?? `Token request failed (${res.status}).`),
      res.status,
    );
  }
  const now = Date.now();
  return {
    accessToken: body.access_token,
    accessExpiresAt: now + Number(body.expires_in ?? 3600) * 1000,
    refreshToken: body.refresh_token,
    scope: typeof body.scope === 'string' ? body.scope : previousScope,
    refreshedAt: now,
  };
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface AuthorizeResult {
  code: string;
  redirectUri: string;
  verifier: string;
}

/**
 * Opens the consent screen and waits for the browser to come back to the
 * loopback listener. The URL also goes to `onUrl`, so an agent can hand it to
 * the person when no browser opens on this machine.
 */
export async function authorizeInBrowser(opts: {
  origin: string;
  clientId: string;
  openBrowser: boolean;
  onUrl: (url: string) => void;
  timeoutMs?: number;
}): Promise<AuthorizeResult> {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const state = base64url(randomBytes(16));
  const { server, port } = await listenOnFirstFreePort();
  const redirect = redirectUri(port);

  const url = new URL('/authorize', opts.origin);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: opts.clientId,
    redirect_uri: redirect,
    scope: CLI_SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();

  const result = new Promise<AuthorizeResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(new OAuthError('timeout', 'No answer from the browser within 5 minutes.', 0));
    }, opts.timeoutMs ?? 5 * 60_000);

    server.on('request', (req, res) => {
      const got = new URL(req.url ?? '/', redirect);
      if (got.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const error = got.searchParams.get('error');
      const ok = !error && got.searchParams.get('state') === state && got.searchParams.get('code');
      res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        ok
          ? '<p style="font-family:sans-serif">Signed in. You can close this tab and go back to the terminal.</p>'
          : '<p style="font-family:sans-serif">Sign-in did not complete. Go back to the terminal for details.</p>',
      );
      clearTimeout(timer);
      server.close();
      if (error) {
        reject(new OAuthError(error, got.searchParams.get('error_description') ?? `The authorization was refused (${error}).`, 0));
      } else if (got.searchParams.get('state') !== state) {
        reject(new OAuthError('invalid_state', 'The browser answered with a different state; sign-in aborted.', 0));
      } else {
        resolve({ code: got.searchParams.get('code') as string, redirectUri: redirect, verifier });
      }
    });
  });

  opts.onUrl(url.toString());
  if (opts.openBrowser) openUrl(url.toString());
  return result;
}

async function listenOnFirstFreePort(): Promise<{ server: Server; port: number }> {
  for (const port of LOOPBACK_PORTS) {
    const server = createServer();
    const bound = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (bound) return { server, port };
  }
  throw new OAuthError('no_port', `Loopback ports ${LOOPBACK_PORTS.join(', ')} are all in use.`, 0);
}

function openUrl(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try {
    spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    // The URL was printed; the person can open it by hand.
  }
}
