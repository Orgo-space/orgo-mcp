/**
 * Shared helpers for MCP tool callbacks.
 *
 * MCP tool results have a tight shape: `{ content: [{ type: 'text', text }], isError? }`.
 * These helpers keep call sites short and consistent.
 */

import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { isWorkspaceProblem, type Target, type Workspaces } from '../lib/workspaces.js';

export function jsonResult(payload: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

export function textResult(text: string, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

const workspaceArgs = {
  workspace: z
    .string()
    .optional()
    .describe(
      'Workspace profile name (see list_workspaces). Each workspace is a separate organisation. Required for writes while several workspaces are signed in.',
    ),
};

/**
 * The `workspace` argument, in profile mode only: env mode and the hosted
 * server keep their schemas. Typed as always present so callbacks can read it;
 * in env mode it is simply undefined.
 */
export function workspaceArg(workspaces: Workspaces): typeof workspaceArgs {
  return (workspaces.multi ? workspaceArgs : {}) as typeof workspaceArgs;
}

/** Runs a tool against the resolved workspace; a missing, ambiguous or signed-out workspace becomes a tool error the model can read. */
export async function inWorkspace(
  workspaces: Workspaces,
  workspace: string | undefined,
  write: boolean,
  fn: (target: Target) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await fn(await workspaces.resolve(workspace, { write }));
  } catch (err) {
    if (isWorkspaceProblem(err)) return textResult(err.message, true);
    throw err;
  }
}
