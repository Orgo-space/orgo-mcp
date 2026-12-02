import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Profiles } from '../src/lib/profiles.js';
import { ProfileWorkspaces } from '../src/lib/workspaces.js';
import { buildServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { fakeOrgo, seed, tempEnv, type FakeOrgo } from './fake-orgo.js';

const root = join(fileURLToPath(import.meta.url), '..', '..');

// spawnSync would block the fake server in this process, so the CLI runs async.
async function orgo(env: NodeJS.ProcessEnv, ...args: string[]) {
  const { spawn } = await import('node:child_process');
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', join(root, 'src/cli.ts'), ...args], {
      env: { PATH: process.env.PATH, HOME: env.ORGO_CONFIG_DIR, ...env },
      cwd: root,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function twoWorkspaces(): Promise<{ fake: FakeOrgo; env: NodeJS.ProcessEnv }> {
  const fake = await fakeOrgo();
  const env = tempEnv();
  seed(env, fake, 'acme');
  seed(env, fake, 'beta');
  return { fake, env };
}

test('an irreversible call is refused without --confirm, naming the workspace, and nothing is sent', async () => {
  const { fake, env } = await twoWorkspaces();
  const r = await orgo(env, 'call', 'DELETE', '/api/v1/roles/7', '--profile', 'acme');
  assert.equal(r.code, 3);
  assert.match(r.stderr, new RegExp(`deletes data in workspace "acme" \\(${fake.host}\\)`));
  assert.equal(fake.calls.length, 0);
  const confirmed = await orgo(env, 'call', 'DELETE', '/api/v1/roles/7', '--profile', 'acme', '--confirm');
  assert.equal(confirmed.code, 0, confirmed.stderr);
  assert.deepEqual(fake.calls.map((c) => `${c.method} ${c.path}`), ['DELETE /api/v1/roles/7']);
  await fake.close();
});

test('a write without --profile is refused while two workspaces are signed in', async () => {
  const { fake, env } = await twoWorkspaces();
  const r = await orgo(env, 'call', 'PATCH', '/api/v1/roles/7', '--data', '{"name":"x"}');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /writes never use a default/);
  assert.equal(fake.calls.length, 0);
  await fake.close();
});

test('a read goes to the named workspace with its bearer token and the result names it', async () => {
  const { fake, env } = await twoWorkspaces();
  const r = await orgo(env, 'call', 'GET', '/api/v1/roles', '--profile', 'beta', '--query', 'itemsPerPage=1');
  assert.equal(r.code, 0, r.stderr);
  const outJson = JSON.parse(r.stdout);
  assert.deepEqual(outJson.workspace, { name: 'beta', host: fake.host });
  assert.equal(fake.calls[0].auth, 'Bearer at-seed-beta');
  await fake.close();
});

test('profiles --check exits 1 naming a workspace whose grant is identity-only or dead', async () => {
  const { fake, env } = await twoWorkspaces();
  new Profiles(env).markDead('beta', 'Refresh token has expired.');
  fake.identityOnly = true;
  const r = await orgo(env, 'profiles', '--check', '--json');
  assert.equal(r.code, 1);
  const rows = JSON.parse(r.stdout) as { name: string; state: string }[];
  assert.match(rows.find((x) => x.name === 'acme')!.state, /no admin access/);
  assert.match(rows.find((x) => x.name === 'beta')!.state, /needs sign-in/);
  await fake.close();
});

async function tools(server: ReturnType<typeof buildServer>) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const list = await client.listTools();
  await client.close();
  return list.tools;
}

test('env mode keeps its tools and schemas: no workspace argument, no list_workspaces', async () => {
  const config = loadConfig({ ORGO_TENANT_HOST: 'acme.orgo.space', ORGO_API_TOKEN: 'otk_x' });
  const list = await tools(buildServer({ config }));
  const names = list.map((t) => t.name);
  assert.ok(names.includes('login') && !names.includes('list_workspaces'));
  const call = list.find((t) => t.name === 'call_endpoint')!;
  assert.ok(!('workspace' in (call.inputSchema.properties ?? {})) && !('confirm' in (call.inputSchema.properties ?? {})));
});

test('profile mode adds workspace and confirm, list_workspaces, and drops the JWT sign-in tools', async () => {
  const { fake, env } = await twoWorkspaces();
  const list = await tools(buildServer({ workspaces: new ProfileWorkspaces(new Profiles(env), env) }));
  const names = list.map((t) => t.name);
  assert.ok(names.includes('list_workspaces') && !names.includes('login'));
  const props = list.find((t) => t.name === 'call_endpoint')!.inputSchema.properties ?? {};
  assert.ok('workspace' in props && 'confirm' in props);
  await fake.close();
});
