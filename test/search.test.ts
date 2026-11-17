import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenApiIndex } from '../src/lib/openapi.js';

test('search reads the whole description, not the 600 characters the index keeps', () => {
  const index = new OpenApiIndex();
  const hits = index.searchEndpoints({ query: 'interestCustomFieldId' }).map((e) => `${e.method} ${e.path}`);

  assert.ok(hits.includes('GET /api/v1/workspace-settings/users'), hits.join(', '));
});
