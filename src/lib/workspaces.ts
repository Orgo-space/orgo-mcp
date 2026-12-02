/**
 * Which Orgo workspace a call goes to.
 *
 * Env mode (ORGO_TENANT_HOST, and the hosted server) has exactly one and the
 * tools look as they always did. Profile mode can reach every workspace signed
 * in with `orgo login`: tools then take a `workspace` argument, and a write
 * never falls back to a default while several workspaces are visible, because
 * a full-access write to the wrong organisation is real.
 */

import { OrgoClient, type CallEndpointOptions, type OrgoResponse } from './client.js';
import { Profiles, ProfileError, type Profile } from './profiles.js';

export interface Target {
  name: string;
  host: string;
  client: OrgoClient;
}

export interface Workspaces {
  /** True in profile mode: tools take a `workspace` argument and results name it. */
  readonly multi: boolean;
  resolve(workspace: string | undefined, intent: { write: boolean }): Promise<Target>;
}

export class WorkspaceError extends Error {}

/** Errors a tool or command reports to the caller instead of crashing on. */
export function isWorkspaceProblem(err: unknown): err is Error {
  return err instanceof WorkspaceError || err instanceof ProfileError;
}

export class SingleWorkspace implements Workspaces {
  readonly multi = false;

  constructor(
    private readonly host: string,
    private readonly client: OrgoClient,
  ) {}

  async resolve(): Promise<Target> {
    return { name: this.host, host: this.host, client: this.client };
  }
}

/** An OrgoClient bound to one profile: a fresh access token before each call, one forced refresh on a 401. */
class ProfileClient extends OrgoClient {
  constructor(
    private readonly profiles: Profiles,
    private readonly name: string,
    profile: Profile,
  ) {
    super({
      tenantHost: profile.host,
      protocol: profile.protocol,
      baseUrl: `${profile.protocol}://${profile.host}`,
      timeoutMs: profiles.timeoutMs,
      auth: { kind: 'none' },
    });
  }

  override async call(opts: CallEndpointOptions): Promise<OrgoResponse> {
    this.setAuth({ kind: 'oauth', token: await this.profiles.accessToken(this.name) });
    const res = await super.call(opts);
    if (res.status !== 401) return res;
    this.setAuth({ kind: 'oauth', token: await this.profiles.accessToken(this.name, { force: true }) });
    return super.call(opts);
  }
}

export class ProfileWorkspaces implements Workspaces {
  readonly multi = true;
  private readonly clients = new Map<string, OrgoClient>();

  constructor(
    readonly profiles: Profiles,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async resolve(workspace: string | undefined, intent: { write: boolean }): Promise<Target> {
    const visible = this.profiles.visible();
    const names = visible.map(([n]) => n);
    if (visible.length === 0) {
      throw new WorkspaceError(
        this.env.ORGO_WORKSPACES
          ? `No signed-in workspace matches ORGO_WORKSPACES=${this.env.ORGO_WORKSPACES}.`
          : 'No Orgo workspace is signed in here. Run `orgo login <workspace>` (one browser Approve per workspace).',
      );
    }

    let name: string;
    const wanted = workspace?.trim();
    if (wanted) {
      const hit = visible.find(([n, p]) => n === wanted || p.host === wanted);
      if (!hit) throw new WorkspaceError(`Unknown workspace "${wanted}". Signed-in workspaces: ${names.join(', ')}.`);
      name = hit[0];
    } else if (visible.length === 1) {
      name = names[0];
    } else if (intent.write) {
      throw new WorkspaceError(
        `Several workspaces are signed in (${names.join(', ')}). Name the one this change is for: writes never use a default.`,
      );
    } else if (this.env.ORGO_PROFILE && names.includes(this.env.ORGO_PROFILE)) {
      name = this.env.ORGO_PROFILE;
    } else {
      throw new WorkspaceError(`Several workspaces are signed in (${names.join(', ')}). Say which one.`);
    }

    const profile = visible.find(([n]) => n === name)![1];
    if (profile.dead) {
      throw new WorkspaceError(
        `Workspace "${name}" needs a new sign-in (${profile.dead}). Run \`orgo login ${name}\`: it opens the browser for one Approve.`,
      );
    }
    let client = this.clients.get(name);
    if (!client) {
      client = new ProfileClient(this.profiles, name, profile);
      this.clients.set(name, client);
    }
    return { name, host: profile.host, client };
  }
}
