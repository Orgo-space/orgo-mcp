import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Profiles, clientKey } from '../src/lib/profiles.js';
import { ProfileWorkspaces } from '../src/lib/workspaces.js';
import { irreversibleEffect } from '../src/lib/irreversible.js';
import { prepareCall } from '../src/tools/invoke.js';
import { OpenApiIndex } from '../src/lib/openapi.js';
import { fakeOrgo, seed, tempEnv } from './fake-orgo.js';

const root = join(fileURLToPath(import.meta.url), '..', '..');

test('secrets go to the 0600 credentials file, never into config.json', async () => {
  const fake = await fakeOrgo();
  const env = tempEnv();
  seed(env, fake, 'acme');
  const config = readFileSync(join(env.ORGO_CONFIG_DIR!, 'config.json'), 'utf8');
  assert.ok(!config.includes('rt-seed-acme') && !config.includes('at-seed-acme'));
  const creds = join(env.ORGO_CONFIG_DIR!, 'credentials.json');
  assert.equal(statSync(creds).mode & 0o777, 0o600);
  assert.ok(readFileSync(creds, 'utf8').includes('rt-seed-acme'));
  await fake.close();
});

test('three processes needing a refresh at once refresh exactly once and all get the new token', async () => {
  const fake = await fakeOrgo();
  const env = tempEnv();
  seed(env, fake, 'acme', { expired: true });
  const script = join(env.ORGO_CONFIG_DIR!, 'refresh.mts');
  writeFileSync(
    script,
    `import { Profiles } from ${JSON.stringify(join(root, 'src/lib/profiles.ts'))};\n` +
      `process.stdout.write(await new Profiles().accessToken('acme'));\n`,
  );
  const run = () =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', script], { env: { ...process.env, ...env }, cwd: root });
      let outText = '';
      let errText = '';
      child.stdout.on('data', (c) => (outText += c));
      child.stderr.on('data', (c) => (errText += c));
      child.on('close', (code) => (code === 0 ? resolve(outText) : reject(new Error(errText))));
    });
  const tokens = await Promise.all([run(), run(), run()]);
  assert.equal(fake.refreshes, 1);
  assert.deepEqual(tokens, ['at-1', 'at-1', 'at-1']);
  await fake.close();
});

test('a refused refresh marks the profile dead and later calls say to sign in again', async () => {
  const fake = await fakeOrgo();
  const env = tempEnv();
  seed(env, fake, 'acme', { expired: true });
  fake.valid.clear();
  const profiles = new Profiles(env);
  await assert.rejects(profiles.accessToken('acme'), /orgo login acme/);
  assert.match(profiles.read().profiles.acme.dead ?? '', /revoked/);
  await assert.rejects(new ProfileWorkspaces(profiles, env).resolve('acme', { write: false }), /needs a new sign-in/);
  await fake.close();
});

test('writes never take a default while several workspaces are visible', async () => {
  const fake = await fakeOrgo();
  const env = tempEnv({ ORGO_PROFILE: 'acme' });
  seed(env, fake, 'acme');
  seed(env, fake, 'beta');
  const ws = new ProfileWorkspaces(new Profiles(env), env);
  await assert.rejects(ws.resolve(undefined, { write: true }), /writes never use a default/);
  assert.equal((await ws.resolve(undefined, { write: false })).name, 'acme');
  assert.equal((await ws.resolve('beta', { write: true })).name, 'beta');
  await assert.rejects(ws.resolve('gamma', { write: false }), /Unknown workspace "gamma"/);
  await fake.close();
});

test('ORGO_WORKSPACES hides the other profiles, and then one visible profile is the default', async () => {
  const fake = await fakeOrgo();
  const env = tempEnv();
  seed(env, fake, 'acme');
  seed(env, fake, 'beta');
  const narrowed = { ...env, ORGO_WORKSPACES: 'beta' };
  const ws = new ProfileWorkspaces(new Profiles(narrowed), narrowed);
  assert.equal((await ws.resolve(undefined, { write: true })).name, 'beta');
  await assert.rejects(ws.resolve('acme', { write: false }), /Unknown workspace "acme"/);
  await fake.close();
});

test('keepalive refreshes only profiles not refreshed for 20 hours', async () => {
  const fake = await fakeOrgo();
  const env = tempEnv();
  seed(env, fake, 'old', { refreshedAt: Date.now() - 21 * 3600_000 });
  seed(env, fake, 'new');
  const results = await new Profiles(env).keepalive();
  assert.deepEqual(results, [
    { name: 'new', result: 'fresh' },
    { name: 'old', result: 'refreshed' },
  ]);
  assert.equal(fake.refreshes, 1);
  await fake.close();
});

test('one OAuth client per Orgo environment', () => {
  assert.equal(clientKey('https', 'acme.orgo.space'), clientKey('https', 'beta.orgo.space'));
  assert.notEqual(clientKey('https', 'acme.orgo.space'), clientKey('https', 'acme.staging.orgo.space'));
  assert.equal(clientKey('http', 'localhost:8098'), 'http://localhost:8098');
});

test('irreversible operations are recognised by their catalog template', () => {
  assert.ok(irreversibleEffect('DELETE', '/api/v1/tasks/{id}'));
  assert.ok(irreversibleEffect('PATCH', '/api/v1/newsletters/{uuid}/send'));
  assert.ok(irreversibleEffect('POST', '/api/v1/website-publish'));
  assert.equal(irreversibleEffect('PATCH', '/api/v1/newsletters/{uuid}'), null);
  assert.equal(irreversibleEffect('GET', '/api/v1/newsletters/{uuid}/send'), null);
});

test('a concrete path finds its catalog template; a missing placeholder is refused', () => {
  const index = new OpenApiIndex();
  const concrete = prepareCall(index, 'PATCH', '/api/v1/roles/5');
  assert.deepEqual(concrete, { ok: true, template: '/api/v1/roles/{id}', realized: '/api/v1/roles/5' });
  const missing = prepareCall(index, 'PATCH', '/api/v1/roles/{id}');
  assert.ok(!missing.ok && /Missing path parameter "id"/.test(missing.message));
  assert.ok(!prepareCall(index, 'GET', '/api/v1/membres').ok);
});
