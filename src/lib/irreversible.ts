/**
 * Operations that cannot be undone, refused in profile mode until the caller
 * confirms (`--confirm` on the CLI, `confirm: true` on the MCP tool).
 *
 * This is a soft gate: an agent can pass the flag itself. It catches mistakes
 * and gives a harness with command approval something to gate on. The
 * server-side approval that an agent cannot pass is step 2 and uses this list.
 */

const RULES: { method: string; path: string; effect: string }[] = [
  { method: 'PATCH', path: '/api/v1/newsletters/{uuid}/send', effect: 'sends or schedules a newsletter to its whole audience' },
  { method: 'PATCH', path: '/api/v1/newsletter_template/{id}/send', effect: 'sends a newsletter' },
  { method: 'POST', path: '/api/v1/events/{uuid}/send-invites', effect: 'emails event invitations' },
  { method: 'POST', path: '/api/v1/waitlist_entries/bulk-notify', effect: 'emails waitlisted people' },
  { method: 'POST', path: '/api/v1/website-publish', effect: 'publishes pages and can put the website live' },
  { method: 'PATCH', path: '/api/v1/invoices/{id}/refund', effect: 'refunds a paid invoice' },
  { method: 'PATCH', path: '/api/v1/product-payment/{id}/refund', effect: 'refunds a payment' },
  { method: 'PATCH', path: '/api/v1/product-payment/{id}/cancel', effect: 'cancels a payment' },
  { method: 'POST', path: '/api/v1/contacts/bulk-delete', effect: 'deletes contacts in bulk' },
  { method: 'POST', path: '/api/v1/user_roles', effect: 'grants a role and its permissions' },
  { method: 'PATCH', path: '/api/v1/user_roles/{id}', effect: 'changes a granted role' },
  { method: 'POST', path: '/api/v1/user-roles/transfer', effect: 'assigns a role' },
  { method: 'PATCH', path: '/api/v1/users/{id}/update-roles', effect: "changes a member's roles" },
  { method: 'PATCH', path: '/api/v1/roles/{id}', effect: "changes a role's permissions for everyone who holds it" },
];

/** What the operation does that cannot be undone, or null. `path` is the catalog template. */
export function irreversibleEffect(method: string, path: string): string | null {
  const m = method.toUpperCase();
  if (m === 'DELETE') return 'deletes data';
  return RULES.find((r) => r.method === m && r.path === path)?.effect ?? null;
}

export function confirmationNeeded(opts: {
  method: string;
  path: string;
  effect: string;
  workspace: string;
  host: string;
  how: string;
}): string {
  return (
    `Not sent. ${opts.method} ${opts.path} ${opts.effect} in workspace "${opts.workspace}" (${opts.host}), and that cannot be undone. ` +
    `Show the person exactly this and ask. Only after they say yes, repeat the call with ${opts.how}.`
  );
}
