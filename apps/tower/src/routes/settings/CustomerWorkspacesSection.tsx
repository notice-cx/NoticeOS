import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { CustomerWorkspace, CustomerWorkspaceCommand } from '@noticeos/contract/customer-workspaces';
import { ReadFailed } from '@/components/ReadFailed';
import { PageSkeleton } from '@/components/Skeleton';
import { StateChip, type StateTone } from '@/components/StateChip';
import { Button } from '@/components/ui/button';
import { emailFieldProps, fieldClass } from '@/components/ui/field';
import { ApiError } from '@/lib/api';
import { useBrowserContext, useInstallationOperator } from '@/lib/browser-context';
import { CustomerWorkspaceStopped } from '@/lib/customer-workspaces-client';
import { SettingsPanel } from '@/routes/settings/SettingsPanel';
import { customerAddress } from '../../../../../scripts/identity-protocol.mjs';

const QUERY = ['customer-workspaces'];
type Command = Exclude<CustomerWorkspaceCommand, { kind: 'list' }>;
type Notice = { error: boolean; text: string } | null;

/** Only the person this server names as its operator sees the page. The server
 * decides that again for every request. */
export function CustomerWorkspacesSection() {
  return useInstallationOperator() ? <OperatorWorkspaces /> : null;
}

const OWNER: Record<CustomerWorkspace['owner'], { label: string; tone: StateTone }> = {
  joined: { label: 'Owner joined', tone: 'affirmative' },
  invited: { label: 'Invitation sent', tone: 'neutral' },
  unsent: { label: 'Invitation not sent', tone: 'caution' },
  expired: { label: 'Invitation expired', tone: 'caution' },
  canceled: { label: 'Invitation canceled', tone: 'declined' },
  none: { label: 'No invitation', tone: 'caution' },
  other: { label: 'No owner', tone: 'caution' },
};
const day = (value: string) => new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
/** What the records say beside the state's label. */
function detail(workspace: CustomerWorkspace): string | null {
  const { owner, email, expiresAt, sentAt } = workspace;
  if (workspace.status === 'suspended') return 'Suspended';
  if (workspace.status === 'provisioning') return 'Not open yet';
  if (owner === 'other') return 'Not created on this page';
  if (owner === 'joined' || !email) return email;
  if (owner === 'canceled') return email;
  if (!expiresAt) return email;
  return [email, owner === 'invited' && sentAt ? `Sent ${day(sentAt)}` : null,
    owner === 'expired' ? `Expired ${day(expiresAt)}` : `Expires ${day(expiresAt)}`].filter(Boolean).join(' · ');
}
/** An address people can type, suggested from the name until the operator writes their own. */
const suggested = (name: string) => name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 63).replace(/-+$/u, '');

function OperatorWorkspaces() {
  const { runtime } = useBrowserContext();
  const [name, setName] = useState('');
  const [typedAddress, setTypedAddress] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const issuing = useRef(false);
  const read = useQuery({ queryKey: QUERY, queryFn: ({ signal }) => runtime.api.fetchCustomerWorkspaces(signal),
    retry: (count, error) => !(error instanceof ApiError || error instanceof CustomerWorkspaceStopped) && count < 1 });
  const update = runtime.guard((callback: () => void) => callback());
  const address = typedAddress ?? suggested(name);
  const addressRefused = address !== '' && !customerAddress(address);

  async function execute(command: Command, done: string) {
    if (issuing.current || runtime.guard(() => true)() !== true) return;
    issuing.current = true; setBusy(true); setNotice(null);
    try {
      await runtime.api.manageCustomerWorkspace(command);
      update(() => {
        setNotice({ error: false, text: done });
        if (command.kind === 'create') { setName(''); setTypedAddress(null); setEmail(''); }
      });
    } catch (error) {
      // The list below shows what was saved before the server stopped, or before an answer was lost.
      update(() => setNotice({ error: true, text: error instanceof CustomerWorkspaceStopped ? error.message
        : 'The server did not answer. Check the list, then try again: nothing is created twice.' }));
    } finally {
      if (runtime.guard(() => true)() === true) await runtime.queries.invalidateQueries({ queryKey: QUERY });
      issuing.current = false; update(() => setBusy(false));
    }
  }

  return <>
    <SettingsPanel title="New customer workspace">
      <form className="@container space-y-4" onSubmit={event => {
        event.preventDefault();
        if (!addressRefused) void execute({ kind: 'create', address, displayName: name.trim(), email: email.trim() }, `Created. The invitation was sent to ${email.trim()}.`);
      }}>
        <div className="grid gap-4 @xl:grid-cols-2">
          <div className="min-w-0 space-y-1.5">
            <label htmlFor="workspace-name" className="block text-sm font-medium">Name *</label>
            <input className={`${fieldClass} w-full`} id="workspace-name" required maxLength={80} autoComplete="off" pattern=".*\S.*"
              value={name} disabled={busy} onChange={event => setName(event.target.value)} />
          </div>
          <div className="min-w-0 space-y-1.5">
            <label htmlFor="workspace-address" className="block text-sm font-medium">Address *</label>
            <input className={`${fieldClass} w-full`} id="workspace-address" required maxLength={63} autoComplete="off" autoCapitalize="none" spellCheck={false}
              value={address} disabled={busy} aria-invalid={addressRefused || undefined} aria-describedby="workspace-address-rule"
              onChange={event => setTypedAddress(event.target.value === '' ? null : event.target.value)} />
            <p id="workspace-address-rule" className={`text-xs ${addressRefused ? 'text-error' : 'text-muted-foreground'}`}>
              {addressRefused ? 'Use lowercase letters, numbers and hyphens. Some words, such as “system”, are kept for Notice.' : 'This can’t be changed later.'}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1 basis-52 space-y-1.5">
            <label htmlFor="workspace-owner" className="block text-sm font-medium">Owner’s email *</label>
            <input className={`${fieldClass} w-full`} id="workspace-owner" {...emailFieldProps()} autoComplete="off" maxLength={320} required
              value={email} disabled={busy} onChange={event => setEmail(event.target.value)} />
          </div>
          <Button type="submit" disabled={busy || addressRefused}>Create and invite</Button>
        </div>
        <p className="text-sm text-muted-foreground">The invitation lasts 6 days. You don’t become a member, so you can’t read this workspace.</p>
      </form>
      {notice ? <div role="status" data-status-for="customer-workspaces" className={`mt-3 text-sm ${notice.error ? 'text-error' : 'text-muted-foreground'}`}>{notice.text}</div> : null}
    </SettingsPanel>
    {read.isError ? <ReadFailed title="Couldn't load customer workspaces" subject="read:customer-workspaces" error={read.error}
        retrying={read.isFetching} onRetry={() => void read.refetch()} />
      : !read.data ? <PageSkeleton subject="read:customer-workspaces" shape="form" />
      : <SettingsPanel title="Customer workspaces" caption={read.data.more ? `First ${read.data.workspaces.length}` : read.data.workspaces.length}>
        <ul className="divide-y divide-border">{read.data.workspaces.map(workspace =>
          <WorkspaceRow key={workspace.workspaceId} workspace={workspace} busy={busy} execute={execute} />)}</ul>
      </SettingsPanel>}
  </>;
}

function WorkspaceRow({ workspace, busy, execute }: { workspace: CustomerWorkspace; busy: boolean;
  execute: (command: Command, done: string) => Promise<void> }) {
  const { workspaceId, displayName, address, owner, status } = workspace;
  const [draft, setDraft] = useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);
  const open = status === 'active' && (owner === 'invited' || owner === 'unsent');
  const closed = status === 'active' && (owner === 'expired' || owner === 'canceled' || owner === 'none');
  const state = OWNER[owner], facts = detail(workspace), field = `new-invitation-${workspaceId}`;
  return <li className="flex flex-wrap items-center gap-3 py-3 first:pt-1 last:pb-0" aria-label={displayName}>
    <div className="min-w-0 flex-1 basis-52">
      <div className="break-words text-sm font-medium">{displayName} <span className="font-normal text-muted-foreground">{address}</span></div>
      {facts ? <div className="break-words text-xs text-muted-foreground">{facts}</div> : null}
    </div>
    <StateChip label={state.label} tone={state.tone} subject={`customer-workspace:${workspaceId}`} />
    {open ? canceling ? <>
      <Button variant="outline" disabled={busy} onClick={() => void execute({ kind: 'cancel', workspaceId }, `The invitation to ${displayName} was canceled.`)}>Confirm cancellation</Button>
      <Button variant="ghost" disabled={busy} onClick={() => setCanceling(false)}>Keep invitation</Button>
    </> : <>
      <Button variant="outline" disabled={busy} onClick={() => void execute({ kind: 'send', workspaceId }, `The invitation to ${displayName} was sent again.`)}>
        {owner === 'unsent' ? 'Send invitation' : 'Send again'}</Button>
      <Button variant="ghost" disabled={busy} onClick={() => setCanceling(true)}>Cancel invitation</Button>
    </> : null}
    {closed && draft === null ? <Button variant="outline" disabled={busy} onClick={() => setDraft(workspace.email ?? '')}>New invitation</Button> : null}
    {closed && draft !== null ? <form className="flex w-full flex-wrap items-end gap-3" onSubmit={event => {
      event.preventDefault();
      void execute({ kind: 'invite', workspaceId, email: draft.trim() }, `A new invitation to ${displayName} was sent to ${draft.trim()}.`);
    }}>
      <div className="min-w-0 flex-1 basis-52 space-y-1.5">
        <label htmlFor={field} className="block text-sm font-medium">Owner’s email *</label>
        <input className={`${fieldClass} w-full`} id={field} {...emailFieldProps()} autoComplete="off" maxLength={320} required autoFocus
          value={draft} disabled={busy} onChange={event => setDraft(event.target.value)} />
      </div>
      <Button type="submit" disabled={busy}>Send new invitation</Button>
      <Button type="button" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>Close</Button>
    </form> : null}
  </li>;
}
