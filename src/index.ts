#!/usr/bin/env node
/**
 * stdio entry. The MCP standard local transport — what Claude Desktop and
 * `claude` (CLI) speak by default. Each spawn is a single session.
 *
 * Usage:
 *   ORGO_TENANT_HOST=acme.orgo.space ORGO_API_TOKEN=... npx orgo-mcp
 *
 * Claude Desktop config (claude_desktop_config.json):
 *   {
 *     "mcpServers": {
 *       "orgo": {
 *         "command": "npx",
 *         "args": ["-y", "orgo-mcp"],
 *         "env": {
 *           "ORGO_TENANT_HOST": "acme.orgo.space",
 *           "ORGO_API_TOKEN": "..."
 *         }
 *       }
 *     }
 *   }
 *
 * Without ORGO_TENANT_HOST it runs in profile mode: every workspace signed in
 * with `orgo login` (src/cli.ts), narrowed by ORGO_WORKSPACES, with
 * ORGO_PROFILE as the default for reads.
 *
 * For a hosted server with OAuth, see src/http.ts.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig, describeAuth } from './config.js';
import { buildServer } from './server.js';
import { Profiles } from './lib/profiles.js';
import { ProfileWorkspaces } from './lib/workspaces.js';

async function main() {
  const server = process.env.ORGO_TENANT_HOST?.trim() ? envServer() : profileServer();

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[orgo-mcp] ready on stdio');
}

function envServer() {
  const config = loadConfig();
  // Log to stderr so we don't pollute the stdio MCP channel on stdout.
  console.error(`[orgo-mcp] connecting to ${config.baseUrl}`);
  console.error(`[orgo-mcp] auth: ${describeAuth(config.auth)}`);
  return buildServer({ config });
}

function profileServer() {
  const profiles = new Profiles();
  const names = profiles.visible().map(([n]) => n);
  if (names.length === 0) {
    throw new Error(
      'No workspace to connect to. Either set ORGO_TENANT_HOST (and a credential such as ORGO_API_TOKEN), ' +
        'or sign in to workspaces with `orgo login <workspace>` and run without ORGO_TENANT_HOST.' +
        (process.env.ORGO_WORKSPACES ? ` ORGO_WORKSPACES=${process.env.ORGO_WORKSPACES} matches no profile.` : ''),
    );
  }
  console.error(`[orgo-mcp] profile mode: ${names.join(', ')}`);
  return buildServer({ workspaces: new ProfileWorkspaces(profiles) });
}

main().catch((err) => {
  console.error('[orgo-mcp] fatal:', err);
  process.exit(1);
});
