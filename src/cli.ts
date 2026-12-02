#!/usr/bin/env node
/**
 * `orgo`: AWS-CLI-style profiles for Orgo workspaces, for people and agents in
 * any harness. One profile per workspace, signed in through the browser
 * (OAuth with PKCE, full_access, tenant admins only), refreshed under a lock,
 * kept alive by a scheduled `orgo keepalive`.
 *
 * Reuses the MCP server's catalog (OpenApiIndex), path checks (prepareCall),
 * client and workspace rules, so the CLI and the local MCP behave the same.
 */

import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { OpenApiIndex } from './lib/openapi.js';
import { OrgoClient } from './lib/client.js';
import { Profiles, clientKey, profileOrigin } from './lib/profiles.js';
import { ProfileWorkspaces, isWorkspaceProblem } from './lib/workspaces.js';
import { confirmationNeeded, irreversibleEffect } from './lib/irreversible.js';
import { callResult, prepareCall } from './tools/invoke.js';
import { authorizeInBrowser, isDelegated, registerClient, tokenRequest } from './auth/cli-oauth.js';
import { AGENT_GUIDE } from './guide.js';
import { VERSION } from './lib/version.js';

const HELP = `orgo ${VERSION}: Orgo workspaces from the command line

  orgo login <workspace|host> [--name <profile>] [--http] [--no-browser]
  orgo login --email <address> [--all | --pick a,b]   list (and sign in to) your workspaces
  orgo logout <profile>
  orgo profiles [--check] [--json]
  orgo whoami [--profile <p>]
  orgo call <METHOD> <path> [--profile <p>] [--param k=v]... [--query k=v]... [--data <json>|@file|-] [--confirm]
  orgo endpoints search <words> [--method M] [--tag T] [--limit N]
  orgo endpoints describe <operationId> | <METHOD> <path>
  orgo keepalive [--install | --uninstall]
  orgo guide
  orgo setup-agent [--yes]

Environment: ORGO_PROFILE (default for reads), ORGO_WORKSPACES (allowlist), ORGO_CONFIG_DIR,
ORGO_CREDENTIAL_STORE (keychain|libsecret|file), ORGO_CREDENTIALS_FILE, ORGO_DOMAIN, ORGO_AUTH_HOST.
Exit codes: 0 ok, 1 failed, 2 usage, 3 needs confirmation.`;

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const HOST_RE = /^[a-z0-9.-]+(:\d{1,5})?$/i;
const PROBE_PATH = '/api/v1/roles';
const SCOPE_GATE_TEXT = 'granted OAuth scope';

class UsageError extends Error {}

type Flags = Record<string, string | boolean | string[] | undefined>;

const env = process.env;
const profiles = new Profiles(env);
const domain = () => env.ORGO_DOMAIN?.trim() || 'orgo.space';
const err = (s: string): void => void process.stderr.write(s + '\n');
const out = (v: unknown): void => void process.stdout.write((typeof v === 'string' ? v : JSON.stringify(v, null, 2)) + '\n');

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      profile: { type: 'string', short: 'p' },
      name: { type: 'string' },
      email: { type: 'string' },
      all: { type: 'boolean' },
      pick: { type: 'string' },
      http: { type: 'boolean' },
      'no-browser': { type: 'boolean' },
      'auth-host': { type: 'string' },
      check: { type: 'boolean' },
      json: { type: 'boolean' },
      param: { type: 'string', multiple: true },
      query: { type: 'string', multiple: true },
      data: { type: 'string' },
      accept: { type: 'string' },
      'content-type': { type: 'string' },
      confirm: { type: 'boolean' },
      method: { type: 'string' },
      tag: { type: 'string' },
      limit: { type: 'string' },
      install: { type: 'boolean' },
      uninstall: { type: 'boolean' },
      yes: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  const flags = values as Flags;
  const [cmd, ...args] = positionals;

  if (flags.version) return out(VERSION), 0;
  if (flags.help || !cmd) return out(HELP), cmd || flags.help ? 0 : 2;

  switch (cmd) {
    case 'login':
      return login(args, flags);
    case 'logout':
      return logout(args);
    case 'profiles':
      return listProfiles(flags);
    case 'whoami':
      return whoami(flags);
    case 'call':
      return call(args, flags);
    case 'endpoints':
      return endpoints(args, flags);
    case 'keepalive':
      return keepalive(flags);
    case 'guide':
      return out(AGENT_GUIDE), 0;
    case 'setup-agent':
      return setupAgent(flags);
    default:
      throw new UsageError(`Unknown command "${cmd}". Run \`orgo --help\`.`);
  }
}

// ---------------------------------------------------------------- login

async function login(args: string[], flags: Flags): Promise<number> {
  const protocol = flags.http ? 'http' : 'https';
  if (typeof flags.email === 'string') return loginByEmail(flags.email, protocol, flags);

  const target = args[0];
  if (!target) throw new UsageError('Usage: orgo login <workspace|host> (or --email <address>).');
  const host = toHost(target);
  const ok = await loginOne(host, protocol, typeof flags.name === 'string' ? flags.name : defaultName(host), flags);
  if (ok) await offerKeepalive();
  return ok ? 0 : 1;
}

async function loginByEmail(email: string, protocol: 'http' | 'https', flags: Flags): Promise<number> {
  const authHost = (typeof flags['auth-host'] === 'string' ? flags['auth-host'] : env.ORGO_AUTH_HOST?.trim()) || `app.${domain()}`;
  const res = await fetch(`${protocol}://${authHost}/api/v1/auth-tenant`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email }),
    signal: AbortSignal.timeout(profiles.timeoutMs),
  });
  if (!res.ok) throw new Error(`Workspace lookup failed (${res.status}).`);
  const rows = (await res.json()) as { slug?: string; name?: string; appHost?: string | null; kind?: string }[];
  const found = rows
    .filter((r) => r.kind === 'user' && r.slug)
    .map((r) => ({
      profile: r.slug as string,
      name: r.name ?? r.slug,
      host: toHost(r.appHost || (r.slug as string)),
    }));
  out(found);

  const picks = flags.all
    ? found
    : typeof flags.pick === 'string'
      ? found.filter((f) => (flags.pick as string).split(',').map((s) => s.trim()).includes(f.profile))
      : [];
  if (picks.length === 0) {
    err(
      found.length
        ? 'Member accounts found. Sign in with `orgo login <profile>` per workspace, or --pick a,b / --all. Only workspaces where you are an administrator can be added.'
        : 'No member account uses that email.',
    );
    return 0;
  }
  let failures = 0;
  for (const f of picks) {
    if (!(await loginOne(f.host, protocol, f.profile, flags))) failures++;
  }
  await offerKeepalive();
  return failures ? 1 : 0;
}

async function loginOne(host: string, protocol: 'http' | 'https', name: string, flags: Flags): Promise<boolean> {
  if (!NAME_RE.test(name)) throw new UsageError(`Profile name "${name}" must be letters, digits, dot, dash or underscore.`);
  const origin = profileOrigin({ protocol, host });
  const cfg = profiles.read();
  const key = clientKey(protocol, host);
  let clientId = cfg.clients[key];
  if (!clientId) {
    clientId = await registerClient(origin, profiles.timeoutMs);
    cfg.clients[key] = clientId;
    profiles.write(cfg);
  }

  err(`Signing in to ${host}: approve in the browser.`);
  const auth = await authorizeInBrowser({
    origin,
    clientId,
    openBrowser: !flags['no-browser'],
    onUrl: (url) => err(`If no browser opened, open this URL (it waits 5 minutes):\n  ${url}`),
  });
  const tokens = await tokenRequest(
    origin,
    { grant_type: 'authorization_code', code: auth.code, redirect_uri: auth.redirectUri, client_id: clientId, code_verifier: auth.verifier },
    profiles.timeoutMs,
  );
  if (!isDelegated(tokens.scope)) {
    err(
      `${host}: not added. The grant reaches only your identity (scope "${tokens.scope}"): the account is not an administrator there (ROLE_ADMIN_TENANT), or the access switches were turned off on the consent screen.`,
    );
    return false;
  }

  const me = await new OrgoClient({
    tenantHost: host,
    protocol,
    baseUrl: origin,
    timeoutMs: profiles.timeoutMs,
    auth: { kind: 'oauth', token: tokens.accessToken },
  }).call({ method: 'GET', path: '/api/v1/me', accept: 'application/json' });
  const body = (me.body ?? {}) as Record<string, unknown>;
  const user = typeof body.email === 'string' ? body.email : typeof body.username === 'string' ? body.username : undefined;

  const saved = profiles.save(name, { host, protocol, clientId, user, createdAt: new Date().toISOString() }, tokens);
  const scopes = tokens.scope.split(/\s+/).filter((s) => !['profile', 'email'].includes(s));
  err(
    `Signed in: profile "${name}" -> ${host}${user ? ` as ${user}` : ''}. Access: ${scopes.join(', ')}. Secrets in: ${saved.store}.` +
      (scopes.includes('full_access') ? '' : ' Not full access: some areas will answer 403.'),
  );
  return true;
}

async function logout(args: string[]): Promise<number> {
  const name = args[0];
  if (!name) throw new UsageError('Usage: orgo logout <profile>.');
  const p = profiles.remove(name);
  if (!p) throw new UsageError(`No profile "${name}".`);
  err(
    `Removed "${name}" and its stored secrets. To revoke the grant itself, open ${profileOrigin(p)} > Account settings > Security > Connected apps (Orgo accepts revocation only from your browser session).`,
  );
  return 0;
}

// ---------------------------------------------------------------- profiles, whoami

async function listProfiles(flags: Flags): Promise<number> {
  const rows: { name: string; host: string; user: string | null; store: string; state: string }[] = [];
  const workspaces = new ProfileWorkspaces(profiles, env);
  let bad = 0;
  const visible = profiles.visible();
  await Promise.all(
    visible.map(async ([name, p]) => {
      let state = p.dead ? `needs sign-in: ${p.dead}` : 'signed in';
      if (flags.check && !p.dead) state = await probe(workspaces, name);
      if (!/^(ok|signed in)/.test(state)) bad++;
      rows.push({ name, host: p.host, user: p.user ?? null, store: p.store, state });
    }),
  );
  rows.sort((a, b) => a.name.localeCompare(b.name));
  if (flags.json) out(rows);
  else if (rows.length === 0) err('No workspace signed in. Run `orgo login <workspace>`.');
  else out(rows.map((r) => `${r.name.padEnd(20)} ${r.host.padEnd(32)} ${(r.user ?? '').padEnd(28)} ${r.state}`).join('\n'));
  return flags.check && (bad || rows.length === 0) ? 1 : 0;
}

/** Live check: a refresh if due, then one cheap call past the identity surface, so a revoked grant or lost admin rights both show. */
async function probe(workspaces: ProfileWorkspaces, name: string): Promise<string> {
  try {
    const { client } = await workspaces.resolve(name, { write: false });
    const res = await client.call({ method: 'GET', path: PROBE_PATH, query: { itemsPerPage: 1 } });
    if (res.ok) {
      const t = profiles.tokens(name);
      const days = t ? Math.floor((Date.now() - t.refreshedAt) / 86_400_000) : 0;
      return days >= 25 ? `ok, expires in ${30 - days} days unless refreshed (orgo keepalive)` : 'ok';
    }
    if (res.status === 403 && JSON.stringify(res.body).includes(SCOPE_GATE_TEXT)) return 'no admin access: the account is no longer an administrator there';
    if (res.status === 401) return 'needs sign-in: the grant was refused';
    return `error: ${res.status} ${res.statusText}`;
  } catch (e) {
    if (isWorkspaceProblem(e)) return `needs sign-in: ${e.message}`;
    return `error: ${(e as Error).message}`;
  }
}

async function whoami(flags: Flags): Promise<number> {
  const target = await new ProfileWorkspaces(profiles, env).resolve(str(flags.profile), { write: false });
  const res = await target.client.call({ method: 'GET', path: '/api/v1/me', accept: 'application/json' });
  out({ workspace: { name: target.name, host: target.host }, status: res.status, body: res.body });
  return res.ok ? 0 : 1;
}

// ---------------------------------------------------------------- call, endpoints

async function call(args: string[], flags: Flags): Promise<number> {
  const [rawMethod, path] = args;
  if (!rawMethod || !path) throw new UsageError('Usage: orgo call <METHOD> <path> [--profile p] [--param k=v] [--query k=v] [--data json].');
  const method = rawMethod.toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new UsageError(`Unsupported method ${rawMethod}.`);

  const index = new OpenApiIndex();
  const prepared = prepareCall(index, method, path, pairs(flags.param));
  if (!prepared.ok) {
    err(prepared.message);
    return 1;
  }
  const target = await new ProfileWorkspaces(profiles, env).resolve(str(flags.profile), { write: method !== 'GET' });
  const effect = irreversibleEffect(method, prepared.template);
  if (effect && !flags.confirm) {
    err(confirmationNeeded({ method, path: prepared.realized, effect, workspace: target.name, host: target.host, how: '--confirm' }));
    return 3;
  }

  const query = queryPairs(flags.query);
  const body = readData(str(flags.data));
  const res = await target.client.call({
    method,
    path: prepared.realized,
    query,
    body,
    accept: str(flags.accept),
    contentType: str(flags['content-type']),
  });
  out({
    workspace: { name: target.name, host: target.host },
    ...callResult(
      { method, path: prepared.realized, query, hasBody: body !== undefined },
      { status: res.status, statusText: res.statusText, ok: res.ok, body: res.body },
    ),
  });
  return res.ok ? 0 : 1;
}

async function endpoints(args: string[], flags: Flags): Promise<number> {
  const [sub, ...rest] = args;
  const index = new OpenApiIndex();
  if (sub === 'search') {
    out(
      index.searchEndpoints({
        query: rest.join(' ') || undefined,
        method: str(flags.method),
        tag: str(flags.tag),
        limit: flags.limit ? Number(flags.limit) : 30,
      }),
    );
    return 0;
  }
  if (sub === 'describe') {
    const found =
      rest.length === 1
        ? index.findById(rest[0])
        : (() => {
            const method = (rest[0] ?? '').toUpperCase();
            const template = index.templateFor(method, rest[1] ?? '');
            const op = template ? index.findOperation(method, template) : undefined;
            return op && template ? { method, path: template, op } : undefined;
          })();
    if (!found) {
      err('No such operation. Use `orgo endpoints search <words>`.');
      return 1;
    }
    out({ method: found.method, path: found.path, operation: found.op });
    return 0;
  }
  throw new UsageError('Usage: orgo endpoints search <words> | orgo endpoints describe <operationId> | <METHOD> <path>.');
}

// ---------------------------------------------------------------- keepalive

const PLIST = join(homedir(), 'Library', 'LaunchAgents', 'space.orgo.cli.keepalive.plist');
const CRON_TAG = '# orgo-keepalive';

async function keepalive(flags: Flags): Promise<number> {
  if (flags.install) return installKeepalive(), 0;
  if (flags.uninstall) return uninstallKeepalive(), 0;
  const results = await profiles.keepalive();
  out(results);
  return results.some((r) => r.result === 'dead' || r.result === 'error') ? 1 : 0;
}

function keepaliveInstalled(): boolean {
  if (process.platform === 'darwin') return existsSync(PLIST);
  const r = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.includes(CRON_TAG);
}

function installKeepalive(): void {
  const cli = fileURLToPath(import.meta.url);
  const log = join(profiles.dir, 'keepalive.log');
  mkdirSync(profiles.dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'darwin') {
    const envXml = env.ORGO_CONFIG_DIR
      ? `<key>EnvironmentVariables</key><dict><key>ORGO_CONFIG_DIR</key><string>${xml(env.ORGO_CONFIG_DIR)}</string></dict>`
      : '';
    mkdirSync(dirname(PLIST), { recursive: true });
    writeFileSync(
      PLIST,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>space.orgo.cli.keepalive</string>
<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(cli)}</string><string>keepalive</string></array>
<key>StartInterval</key><integer>43200</integer>
<key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>${xml(log)}</string>
<key>StandardErrorPath</key><string>${xml(log)}</string>
${envXml}
</dict></plist>
`,
    );
    spawnSync('launchctl', ['unload', PLIST], { stdio: 'ignore' });
    const r = spawnSync('launchctl', ['load', '-w', PLIST], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`launchctl load failed: ${r.stderr}`);
    err(`Keepalive installed: launchd runs \`orgo keepalive\` every 12 hours (${PLIST}, log ${log}).`);
    return;
  }
  const current = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  const lines = (current.status === 0 ? current.stdout : '').split('\n').filter((l) => l && !l.includes(CRON_TAG));
  const prefix = env.ORGO_CONFIG_DIR ? `ORGO_CONFIG_DIR=${sh(env.ORGO_CONFIG_DIR)} ` : '';
  lines.push(`0 */12 * * * ${prefix}${sh(process.execPath)} ${sh(cli)} keepalive >> ${sh(log)} 2>&1 ${CRON_TAG}`);
  const r = spawnSync('crontab', ['-'], { input: lines.join('\n') + '\n', encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`crontab failed: ${r.stderr}`);
  err(`Keepalive installed: cron runs \`orgo keepalive\` every 12 hours (log ${log}).`);
}

function uninstallKeepalive(): void {
  if (process.platform === 'darwin') {
    spawnSync('launchctl', ['unload', '-w', PLIST], { stdio: 'ignore' });
    if (existsSync(PLIST)) unlinkSync(PLIST);
  } else {
    const current = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
    if (current.status === 0) {
      const lines = current.stdout.split('\n').filter((l) => l && !l.includes(CRON_TAG));
      spawnSync('crontab', ['-'], { input: lines.join('\n') + '\n', encoding: 'utf8' });
    }
  }
  err('Keepalive removed. Profiles unused for 30 days will need `orgo login` again.');
}

async function offerKeepalive(): Promise<void> {
  if (keepaliveInstalled()) return;
  const hint = 'Profiles unused for 30 days need a new sign-in. `orgo keepalive --install` refreshes them every 12 hours.';
  if (!process.stdin.isTTY || !process.stderr.isTTY) return err(hint);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await rl.question(`${hint}\nInstall it now? [y/N] `);
  rl.close();
  if (/^y(es)?$/i.test(answer.trim())) installKeepalive();
}

// ---------------------------------------------------------------- setup-agent

const AGENT_FILES = [
  { harness: 'Claude Code', path: join(homedir(), '.claude', 'CLAUDE.md') },
  { harness: 'Codex', path: join(homedir(), '.codex', 'AGENTS.md') },
  { harness: 'Gemini CLI', path: join(homedir(), '.gemini', 'GEMINI.md') },
];
const AGENT_BLOCK =
  '<!-- orgo-cli -->\nOrgo workspaces: run `orgo guide` before using Orgo, and `orgo profiles --check` at session start.\n<!-- /orgo-cli -->\n';

function setupAgent(flags: Flags): number {
  const targets = AGENT_FILES.filter((f) => existsSync(dirname(f.path)));
  const todo = targets.filter((f) => !existsSync(f.path) || !readFileSync(f.path, 'utf8').includes('<!-- orgo-cli -->'));
  if (targets.length === 0) return err('No supported harness found (Claude Code, Codex, Gemini CLI).'), 0;
  if (todo.length === 0) return err('Already set up in: ' + targets.map((t) => t.path).join(', ')), 0;
  if (!flags.yes) {
    err(
      'Would append these lines:\n\n' + AGENT_BLOCK + '\nto:\n' + todo.map((t) => `  ${t.path} (${t.harness})`).join('\n') +
        '\n\nAsk the person, then rerun with --yes.',
    );
    return 0;
  }
  for (const t of todo) {
    const before = existsSync(t.path) ? readFileSync(t.path, 'utf8') : '';
    writeFileSync(t.path, before + (before && !before.endsWith('\n') ? '\n' : '') + (before ? '\n' : '') + AGENT_BLOCK);
    err(`Added to ${t.path} (${t.harness}).`);
  }
  return 0;
}

// ---------------------------------------------------------------- helpers

function toHost(target: string): string {
  const host = target.includes('.') || target.includes(':') ? target.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : `${target}.${domain()}`;
  if (!HOST_RE.test(host)) throw new UsageError(`"${target}" is not a workspace name or host.`);
  return host.toLowerCase();
}

function defaultName(host: string): string {
  const bare = host.replace(/:\d+$/, '');
  return bare.endsWith(`.${domain()}`) ? bare.slice(0, -domain().length - 1) : bare;
}

function str(v: Flags[string]): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function splitPair(item: string): [string, string] {
  const i = item.indexOf('=');
  if (i < 1) throw new UsageError(`Expected key=value, got "${item}".`);
  return [item.slice(0, i), item.slice(i + 1)];
}

function pairs(list: Flags[string]): Record<string, string> {
  return Object.fromEntries((Array.isArray(list) ? list : []).map(splitPair));
}

/** Repeated keys become arrays (sent as key[]=a&key[]=b). */
function queryPairs(list: Flags[string]): Record<string, string | string[]> | undefined {
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const q: Record<string, string | string[]> = {};
  for (const item of list) {
    const [k, v] = splitPair(item);
    const prev = q[k];
    q[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return q;
}

function readData(data: string | undefined): unknown {
  if (data === undefined) return undefined;
  const text = data === '-' ? readFileSync(0, 'utf8') : data.startsWith('@') ? readFileSync(data.slice(1), 'utf8') : data;
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError('--data must be JSON (inline, @file or - for stdin).');
  }
}

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sh(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    if (e instanceof UsageError) {
      err(e.message);
      process.exit(2);
    }
    err(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
