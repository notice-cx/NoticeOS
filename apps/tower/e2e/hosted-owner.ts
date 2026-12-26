import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';

/** Exercise owner-only layouts against the journey server without a real account. */
export async function mockHostedOwner(page: Page) {
  const workspace = { workspaceId: randomUUID(), displayName: 'Mountain Guides and Trail Maps Research Group',
    role: 'owner', status: 'active' };
  const session = { sessionId: randomUUID(), principalId: randomUUID(), expiresAt: new Date(Date.now() + 3600_000).toISOString() };
  const profile = { displayName: 'Sam Example', editable: true, email: 'sam@example.test' };
  await page.route('/api/session', route => route.fulfill({ json: {
    mode: 'hosted', session, workspaces: [workspace], nextCursor: null, selectedWorkspace: workspace,
  } }));
  await page.route('/api/profile', route => route.fulfill({ json: profile }));
  await page.route('/api/agent-access/connected', route => route.fulfill({ json: { agents: [
    { clientId: 'example-client', name: 'Claude Code (notice)', scopes: ['tasks:read', 'tasks:write', 'evidence:read'],
      connectedAt: new Date(Date.now() - 12 * 86_400_000).toISOString(), lastSeenAt: new Date(Date.now() - 2 * 3600_000).toISOString() },
    { clientId: 'example-reviewer', name: 'Codex', scopes: ['analysis:review'],
      connectedAt: new Date(Date.now() - 3600_000).toISOString(), lastSeenAt: null },
  ] } }));
  await page.route('/api/memberships', route => {
    const { collection } = route.request().postDataJSON();
    const member = { id: session.principalId, name: profile.displayName, email: profile.email, role: workspace.role };
    return route.fulfill({ json: { ok: true, collection, nextCursor: null, items: collection === 'members' ? [member] : [] } });
  });
}
