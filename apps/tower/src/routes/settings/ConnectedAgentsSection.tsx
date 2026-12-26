import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { EmptyState } from '@/components/EmptyState';
import { ReadFailed } from '@/components/ReadFailed';
import { Button } from '@/components/ui/button';
import { AGENT_ACCESS_WORDS, type ConnectedAgent } from '@/lib/agent-access';
import { useBrowserRuntime, useHasConnectedAgents, useOwnerMutation } from '@/lib/browser-context';
import { useNow } from '@/hooks/useNow';
import { formatTimestamp } from '@/lib/format';
import { SettingsPanel } from '@/routes/settings/SettingsPanel';
import { formatAge } from '@shared/freshness';

const QUERY = ['connected-agents'];
/** The button that was pressed leaves with its row, so its result takes the focus. */
const takeFocus = (element: HTMLElement | null) => element?.focus();

export function ConnectedAgentsSection() {
  return useHasConnectedAgents() ? <OwnAgents /> : null;
}

/** The signed-in person's own agents, in every workspace they belong to.
 * Nobody sees or disconnects another person's. */
function OwnAgents() {
  const { api, queries } = useBrowserRuntime();
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  // A person comes back to this page from the agent they just connected.
  const read = useQuery({ queryKey: QUERY, queryFn: ({ signal }) => api.fetchConnectedAgents(signal), refetchOnWindowFocus: true });
  const disconnect = useOwnerMutation({
    mutationFn: (agent: ConnectedAgent) => api.disconnectAgent(agent.clientId),
    onMutate: () => setNotice(null),
    onSuccess: (_done, agent) => {
      queries.setQueryData<readonly ConnectedAgent[]>(QUERY, agents => agents?.filter(({ clientId }) => clientId !== agent.clientId));
      setNotice({ error: false, text: `${agent.name} is disconnected.` });
      void queries.invalidateQueries({ queryKey: QUERY });
    },
    onError: (_error, agent) => setNotice({ error: true, text: `Couldn't disconnect ${agent.name}. Try again.` }),
  });
  if (!read.data) {
    return read.isError ? <ReadFailed title="Couldn't load your agents" subject="read:agents" error={read.error}
      retrying={read.isFetching} onRetry={() => void read.refetch()} />
      : <div role="status" data-status-for="read:agents" className="text-sm text-muted-foreground">Loading agents…</div>;
  }
  return <SettingsPanel title="Connected agents">
    {notice ? <p ref={takeFocus} tabIndex={-1} role="status" data-status-for="agents:disconnect"
      className={`mb-3 text-sm wrap-anywhere outline-none ${notice.error ? 'text-error' : 'text-muted-foreground'}`}>{notice.text}</p> : null}
    {read.data.length === 0 ? <EmptyState size="sm" title="No agents connected" /> : <>
      <p className="mb-3 max-w-prose text-sm text-muted-foreground">
        They work under your name in all your workspaces. Your role in each one limits what they can do.
      </p>
      <ul className="divide-y divide-border">{read.data.map(agent => <AgentRow key={agent.clientId} agent={agent}
        busy={disconnect.isPending} onDisconnect={() => disconnect.mutate(agent)} />)}</ul>
      <p className="mt-3 max-w-prose text-xs text-muted-foreground">
        Notice sees an agent when it signs in, then about once an hour while it works.
      </p>
    </>}
    <p className="mt-3 max-w-prose text-xs text-muted-foreground">An agent signs in to Ntasks separately, and you end that sign-in in Ntasks.</p>
  </SettingsPanel>;
}

function Ago({ at }: { at: string }) {
  const age = useNow(30_000, at) - Date.parse(at);
  return <time dateTime={at} title={formatTimestamp(at)}>{age < 60_000 ? 'just now' : `${formatAge(age)} ago`}</time>;
}

function AgentRow({ agent, busy, onDisconnect }: { agent: ConnectedAgent; busy: boolean; onDisconnect: () => void }) {
  const [confirming, setConfirming] = useState(false);
  // Tasks live in Ntasks, so a task scope reaches nothing here and Disconnect ends nothing there.
  const may = agent.scopes.filter(scope => !scope.startsWith('tasks:') && AGENT_ACCESS_WORDS[scope]);
  return <li className="flex flex-wrap items-start gap-3 py-3 first:pt-1 last:pb-0">
    <div className="min-w-0 flex-1 basis-60 space-y-1">
      <div className="text-sm font-medium wrap-anywhere"><bdi>{agent.name}</bdi></div>
      {may.length > 0 ? <ul className="list-disc space-y-0.5 pl-4 text-sm">
        {may.map(scope => <li key={scope}>{AGENT_ACCESS_WORDS[scope]}</li>)}
      </ul> : null}
      <div className="text-xs text-muted-foreground tabular-nums">
        Connected <Ago at={agent.connectedAt} />{agent.lastSeenAt ? <> · Last seen <Ago at={agent.lastSeenAt} /></> : null}
      </div>
    </div>
    {confirming ? <><Button variant="outline" autoFocus disabled={busy} aria-label={`Confirm disconnecting ${agent.name}`} onClick={onDisconnect}>Confirm disconnect</Button>
      <Button variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button></>
      : <Button variant="ghost" disabled={busy} aria-label={`Disconnect ${agent.name}`} onClick={() => setConfirming(true)}>Disconnect</Button>}
  </li>;
}
