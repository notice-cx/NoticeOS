import { customerAddress } from '../../../../scripts/identity-protocol.mjs';

export function usesWorkspacePaths() {
  return !!document.querySelector('meta[name="notice-cloud"]');
}

// These are instance endpoints, never organization names. Unrecognized
// workspace links must not use a different selection remembered in the tab.
export function namedWorkspace(path: string) {
  if (path === '/' || path === '/sign-in' || path === '/tasks/signed-in') return null;
  const part = path.split('/')[1] ?? '';
  return customerAddress(part) ? part : '';
}
