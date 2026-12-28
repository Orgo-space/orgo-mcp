/**
 * How the builder tools (website, newsletter) answer: compact JSON beside the
 * notice that its text is data, and pictures fetched from known hosts only.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DATA_NOTICE } from './invoke.js';

export const JSON_ACCEPT = 'application/json';

/** Compact JSON: these answers are read by a model, and indentation doubles their size. */
export function compact(payload: unknown): CallToolResult {
  return { content: [dataText(payload)] };
}

/** Page text, article bodies and photo descriptions were written by other people: the same notice call_endpoint puts beside its data. */
export function dataText(data: unknown): { type: 'text'; text: string } {
  return { type: 'text', text: JSON.stringify({ notice: DATA_NOTICE, data }) };
}

export function list(body: unknown): any[] {
  if (Array.isArray(body)) return body;
  const b = body as Record<string, unknown> | null;
  return (b?.['hydra:member'] ?? b?.member ?? []) as any[];
}

// The site's own media bucket (S3_URL in every Orgo environment) and Unsplash's previews. The URLs come from
// API answers, which carry text other people wrote, so any other host is skipped: the MCP box must not become a fetcher.
const IMAGE_HOSTS = new Set(['orgostatic.s3.eu-central-1.amazonaws.com', 'images.unsplash.com']);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export async function fetchImage(url: string): Promise<{ data: string; mimeType: string } | null> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' || target.port !== '' || !IMAGE_HOSTS.has(target.hostname)) return null;
  try {
    // A redirect could leave the allowed hosts, so it is not followed.
    const res = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const mimeType = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    if (res.status !== 200 || !mimeType.startsWith('image/') || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_IMAGE_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return { data: Buffer.concat(chunks).toString('base64'), mimeType };
  } catch {
    return null;
  }
}
