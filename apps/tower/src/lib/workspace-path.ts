import { customerAddress } from '../../../../scripts/identity-protocol.mjs';

export function usesWorkspacePaths() {
  return !!document.querySelector('meta[name="notice-cloud"]');
}

/** Whether an address shows the TV dashboard, which opens and reloads with nobody
 * there. The router also takes a slash at the end and capital letters. */
export function isTvDashboard(path: string) {
  return /^\/(?:[a-z0-9-]+\/)?wall\/?$/iu.test(path);
}

// These are instance endpoints, never organization names. Unrecognized
// workspace links must not use a different selection remembered in the tab.
export function namedWorkspace(path: string) {
  if (path === '/' || path === '/sign-in' || path === '/tasks/signed-in') return null;
  const part = path.split('/')[1] ?? '';
  return customerAddress(part) ? part : '';
}
