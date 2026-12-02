/**
 * CLI profiles: one per workspace, like AWS CLI profiles.
 *
 *   ~/.orgo/config.json   profile name -> host, OAuth client id, secret store. No secrets.
 *   secrets               OS keychain (macOS Keychain, libsecret), else ~/.orgo/credentials.json (0600).
 *   ~/.orgo/locks/        one lock per profile around refresh.
 *
 * The refresh lock is not optional: Orgo rotates the refresh token on every
 * refresh and revokes the whole grant when an old one is replayed
 * (OAuthTokenIssuer::exchangeRefreshToken), so two agent sessions refreshing
 * the same profile at once would sign the person out of that workspace.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { OAuthError, tokenRequest, type TokenSet } from '../auth/cli-oauth.js';
import { timeoutFromEnv } from '../config.js';

export type StoreKind = 'keychain' | 'libsecret' | 'file';

export interface Profile {
  host: string;
  protocol: 'https' | 'http';
  clientId: string;
  store: StoreKind;
  user?: string;
  createdAt: string;
  /** Set when the grant is gone (revoked, expired): the profile needs `orgo login` again. */
  dead?: string;
}

export interface CliConfig {
  /** OAuth client id per Orgo environment (DCR clients have no tenant, so one serves every workspace). */
  clients: Record<string, string>;
  profiles: Record<string, Profile>;
}

export class ProfileError extends Error {}

export type KeepaliveResult = { name: string; result: 'refreshed' | 'fresh' | 'dead' | 'error'; detail?: string };

const SERVICE = 'orgo-cli';
const REFRESH_MARGIN_MS = 5 * 60_000;
const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 30_000;
const SECURITY = '/usr/bin/security';

export function profileOrigin(p: Pick<Profile, 'protocol' | 'host'>): string {
  return `${p.protocol}://${p.host}`;
}

/** Hosts of one Orgo environment share one OAuth client: acme.orgo.space and b.orgo.space -> orgo.space. */
export function clientKey(protocol: string, host: string): string {
  const bare = host.replace(/:\d+$/, '');
  const env = /(^|\.)orgo\.space$/.test(bare) && bare.split('.').length > 2 ? bare.split('.').slice(1).join('.') : host;
  return `${protocol}://${env}`;
}

export class Profiles {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  get dir(): string {
    return this.env.ORGO_CONFIG_DIR?.trim() || join(homedir(), '.orgo');
  }

  private get configPath(): string {
    return join(this.dir, 'config.json');
  }

  private get credentialsPath(): string {
    return this.env.ORGO_CREDENTIALS_FILE?.trim() || join(this.dir, 'credentials.json');
  }

  get timeoutMs(): number {
    return timeoutFromEnv(this.env);
  }

  read(): CliConfig {
    if (!existsSync(this.configPath)) return { clients: {}, profiles: {} };
    const raw = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<CliConfig>;
    return { clients: raw.clients ?? {}, profiles: raw.profiles ?? {} };
  }

  write(cfg: CliConfig): void {
    writePrivate(this.configPath, JSON.stringify(cfg, null, 2) + '\n');
  }

  /** Profiles this process may use: all of them, or the ones ORGO_WORKSPACES names. */
  visible(): [string, Profile][] {
    const all = Object.entries(this.read().profiles).sort(([a], [b]) => a.localeCompare(b));
    const allow = this.env.ORGO_WORKSPACES?.split(',').map((s) => s.trim()).filter(Boolean);
    return allow?.length ? all.filter(([name]) => allow.includes(name)) : all;
  }

  save(name: string, profile: Omit<Profile, 'store'>, tokens: TokenSet): Profile {
    let store = this.detectStore();
    try {
      this.setTokens(store, account(name, profile.host), tokens);
    } catch (err) {
      if (store === 'file') throw err;
      store = 'file';
      this.setTokens(store, account(name, profile.host), tokens);
    }
    const saved: Profile = { ...profile, store };
    const cfg = this.read();
    const old = cfg.profiles[name];
    if (old && (old.store !== store || old.host !== saved.host)) this.deleteTokens(old.store, account(name, old.host));
    cfg.profiles[name] = saved;
    this.write(cfg);
    return saved;
  }

  remove(name: string): Profile | undefined {
    const cfg = this.read();
    const p = cfg.profiles[name];
    if (!p) return undefined;
    this.deleteTokens(p.store, account(name, p.host));
    delete cfg.profiles[name];
    this.write(cfg);
    return p;
  }

  markDead(name: string, reason: string): void {
    const cfg = this.read();
    if (!cfg.profiles[name]) return;
    cfg.profiles[name].dead = reason;
    this.write(cfg);
  }

  tokens(name: string): TokenSet | null {
    const p = this.read().profiles[name];
    return p ? this.getTokens(p.store, account(name, p.host)) : null;
  }

  /**
   * A usable access token: the stored one while it has 5 minutes left, else a
   * refresh under the profile lock. Inside the lock the tokens are read again,
   * so a process that waited uses the refresh another one just made.
   */
  async accessToken(name: string, opts: { force?: boolean } = {}): Promise<string> {
    const current = this.mustTokens(name);
    if (!opts.force && current.accessExpiresAt - Date.now() > REFRESH_MARGIN_MS) return current.accessToken;

    return this.withLock(name, async () => {
      const p = this.mustProfile(name);
      const t = this.mustTokens(name);
      const refreshedMeanwhile = t.refreshToken !== current.refreshToken;
      if (refreshedMeanwhile || (!opts.force && t.accessExpiresAt - Date.now() > REFRESH_MARGIN_MS)) {
        return t.accessToken;
      }
      let next: TokenSet;
      try {
        next = await tokenRequest(
          profileOrigin(p),
          { grant_type: 'refresh_token', refresh_token: t.refreshToken, client_id: p.clientId },
          this.timeoutMs,
          t.scope,
        );
      } catch (err) {
        if (err instanceof OAuthError && err.code === 'invalid_grant') {
          this.markDead(name, err.message);
          throw new ProfileError(
            `Workspace "${name}" needs a new sign-in (${err.message}). Run \`orgo login ${name}\`: it opens the browser for one Approve.`,
          );
        }
        throw err;
      }
      this.setTokens(p.store, account(name, p.host), next);
      return next.accessToken;
    });
  }

  /** Refreshes each profile not refreshed in the last 20 hours, so none reaches the 30-day idle expiry. */
  async keepalive(): Promise<KeepaliveResult[]> {
    const out: KeepaliveResult[] = [];
    for (const [name, p] of this.visible()) {
      if (p.dead) {
        out.push({ name, result: 'dead', detail: p.dead });
        continue;
      }
      try {
        const t = this.mustTokens(name);
        if (Date.now() - t.refreshedAt < 20 * 3600_000) {
          out.push({ name, result: 'fresh' });
          continue;
        }
        await this.accessToken(name, { force: true });
        out.push({ name, result: 'refreshed' });
      } catch (err) {
        out.push({ name, result: err instanceof ProfileError ? 'dead' : 'error', detail: (err as Error).message });
      }
    }
    return out;
  }

  detectStore(): StoreKind {
    const forced = this.env.ORGO_CREDENTIAL_STORE?.trim();
    if (forced === 'keychain' || forced === 'libsecret' || forced === 'file') return forced;
    if (process.platform === 'darwin' && existsSync(SECURITY)) return 'keychain';
    if (process.platform === 'linux' && this.env.DBUS_SESSION_BUS_ADDRESS && commandExists('secret-tool')) return 'libsecret';
    return 'file';
  }

  private mustProfile(name: string): Profile {
    const p = this.read().profiles[name];
    if (!p) throw new ProfileError(`No profile "${name}". Run \`orgo profiles\` to see the signed-in workspaces.`);
    return p;
  }

  private mustTokens(name: string): TokenSet {
    const p = this.mustProfile(name);
    if (p.dead) throw new ProfileError(`Workspace "${name}" needs a new sign-in (${p.dead}). Run \`orgo login ${name}\`.`);
    const t = this.getTokens(p.store, account(name, p.host));
    if (!t) throw new ProfileError(`No credentials stored for "${name}" (${p.store}). Run \`orgo login ${name}\`.`);
    return t;
  }

  private async withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const lockDir = join(this.dir, 'locks');
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const lockPath = join(lockDir, `${name}.lock`);
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        closeSync(openSync(lockPath, 'wx', 0o600));
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) unlinkSync(lockPath);
        } catch {
          // Released between the two calls.
        }
        if (Date.now() > deadline) throw new ProfileError(`Timed out waiting for the refresh lock of "${name}" (${lockPath}).`);
        await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));
      }
    }
    try {
      return await fn();
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        // Already gone.
      }
    }
  }

  private getTokens(store: StoreKind, acct: string): TokenSet | null {
    let raw: string | null = null;
    if (store === 'keychain') {
      const r = spawnSync(SECURITY, ['find-generic-password', '-s', SERVICE, '-a', acct, '-w'], { encoding: 'utf8' });
      raw = r.status === 0 ? r.stdout.trim() : null;
    } else if (store === 'libsecret') {
      const r = spawnSync('secret-tool', ['lookup', 'service', SERVICE, 'account', acct], { encoding: 'utf8' });
      raw = r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
    } else {
      return this.readCredentialsFile()[acct] ?? null;
    }
    return raw ? (JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as TokenSet) : null;
  }

  private setTokens(store: StoreKind, acct: string, tokens: TokenSet): void {
    const blob = Buffer.from(JSON.stringify(tokens)).toString('base64');
    if (store === 'keychain') {
      // Through `security -i` on stdin, so the secret never shows in the process list.
      const r = spawnSync(SECURITY, ['-i'], {
        input: `add-generic-password -U -s ${SERVICE} -a "${acct}" -l "Orgo CLI ${acct}" -w "${blob}"\n`,
        encoding: 'utf8',
      });
      if (r.status !== 0 || /error/i.test(r.stderr ?? '')) throw new Error(`Keychain write failed: ${r.stderr || r.status}`);
    } else if (store === 'libsecret') {
      const r = spawnSync('secret-tool', ['store', '--label', `Orgo CLI ${acct}`, 'service', SERVICE, 'account', acct], {
        input: blob,
        encoding: 'utf8',
      });
      if (r.status !== 0) throw new Error(`libsecret write failed: ${r.stderr || r.status}`);
    } else {
      const all = this.readCredentialsFile();
      all[acct] = tokens;
      writePrivate(this.credentialsPath, JSON.stringify(all, null, 2) + '\n');
    }
  }

  private deleteTokens(store: StoreKind, acct: string): void {
    if (store === 'keychain') {
      spawnSync(SECURITY, ['delete-generic-password', '-s', SERVICE, '-a', acct], { encoding: 'utf8' });
    } else if (store === 'libsecret') {
      spawnSync('secret-tool', ['clear', 'service', SERVICE, 'account', acct], { encoding: 'utf8' });
    } else {
      const all = this.readCredentialsFile();
      if (!(acct in all)) return;
      delete all[acct];
      writePrivate(this.credentialsPath, JSON.stringify(all, null, 2) + '\n');
    }
  }

  private readCredentialsFile(): Record<string, TokenSet> {
    return existsSync(this.credentialsPath)
      ? (JSON.parse(readFileSync(this.credentialsPath, 'utf8')) as Record<string, TokenSet>)
      : {};
  }
}

/** Keychain account: name and host, so two config dirs with the same profile name cannot collide. */
function account(name: string, host: string): string {
  return `${name}@${host}`;
}

function writePrivate(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}

function commandExists(cmd: string): boolean {
  return spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0;
}
