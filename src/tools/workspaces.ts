/**
 * list_workspaces: profile mode only. What this server can reach, read live
 * from the profiles, so a workspace signed in after start-up shows up.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ProfileWorkspaces } from '../lib/workspaces.js';
import { jsonResult } from './shared.js';

export function registerWorkspaceTools(server: McpServer, workspaces: ProfileWorkspaces) {
  server.registerTool(
    'list_workspaces',
    {
      title: 'List the signed-in Orgo workspaces',
      description:
        'The Orgo workspaces this server can act in, each a separate organisation signed in with `orgo login`. ' +
        'Pass a name as `workspace` to the other tools. A workspace marked as needing sign-in needs the person: ' +
        'ask them to run `orgo login <name>` (one browser Approve).',
      inputSchema: {},
    },
    async () =>
      jsonResult({
        notice:
          'Each workspace is a separate organisation and data controller. Never copy member or contact data from one into another unless the person asks for exactly that.',
        workspaces: workspaces.profiles.visible().map(([name, p]) => ({
          name,
          host: p.host,
          user: p.user ?? null,
          state: p.dead ? `needs sign-in: ${p.dead}` : 'signed in',
        })),
      }),
  );
}
