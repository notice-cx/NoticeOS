import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, CircleSlash2 } from 'lucide-react';
import type { CollectionSource } from '@noticeos/contract/collection-sources';
import { InlineSaveState, type InlineSave } from '@/components/InlineSaveState';
import { ReadFailed } from '@/components/ReadFailed';
import { PageSkeleton } from '@/components/Skeleton';
import { StateChip } from '@/components/StateChip';
import { pillChoiceClass, pillChoiceStateClass } from '@/components/ui/pill';
import { ApiError } from '@/lib/api';
import { useBackupPreview, useBrowserContext, useCanManageMembers, useCustomerServer } from '@/lib/browser-context';
import { cn } from '@/lib/utils';
import { SettingsPanel } from '@/routes/settings/SettingsPanel';

const QUERY = ['collection-sources'];

/** Which sources a customer workspace's schedule collects from. The server
 * lists them, so a source added there has its switch here. */
export function CollectionSourcesPanel() {
  const server = useCustomerServer(), restored = useBackupPreview();
  // A restored backup collects nothing.
  return server && !restored ? <Sources /> : null;
}

function Sources() {
  const { runtime } = useBrowserContext();
  // The same people who manage members: the server admits an owner alone.
  const owner = useCanManageMembers();
  const [save, setSave] = useState<{ source: string; state: InlineSave } | null>(null);
  const read = useQuery({ queryKey: QUERY, queryFn: ({ signal }) => runtime.api.fetchCollectionSources(signal) });
  const update = runtime.guard((callback: () => void) => callback());

  async function choose(source: string, on: boolean, undone = false) {
    const seen = runtime.queries.getQueryData<typeof read.data>(QUERY);
    if (!seen || save?.state.state === 'saving' || runtime.guard(() => true)() !== true) return;
    setSave({ source, state: { state: 'saving' } });
    try {
      const saved = await runtime.api.chooseCollectionSource({ source, on, expect: seen.version });
      runtime.queries.setQueryData(QUERY, saved);
      update(() => setSave(undone ? null : { source, state: { state: 'saved', onUndo: () => void choose(source, !on, true) } }));
    } catch (error) {
      update(() => setSave({ source, state: { state: 'refused',
        refusal: error instanceof ApiError ? error.message : 'The server did not answer. Check this switch, then try again.' } }));
      if (runtime.guard(() => true)() === true) await runtime.queries.invalidateQueries({ queryKey: QUERY });
    }
  }

  if (read.isError && !read.data) return <ReadFailed title="Couldn't load collection sources" subject="read:collection-sources" error={read.error}
    retrying={read.isFetching} onRetry={() => void read.refetch()} />;
  if (!read.data) return <PageSkeleton subject="read:collection-sources" shape="form" />;
  // What this workspace can collect comes first.
  const sources = read.data.sources.toSorted((left, right) => Number(left.allowed === false) - Number(right.allowed === false));
  return <SettingsPanel title="Sources" caption="Scheduled collection">
    <ul className="divide-y divide-border">{sources.map(source =>
      <SourceRow key={source.id} source={source} owner={owner} busy={save?.state.state === 'saving'}
        save={save?.source === source.id ? save.state : { state: 'idle' }} choose={choose} />)}</ul>
    <p className="text-sm text-muted-foreground">
      {owner ? 'A source also needs its connection on Integrations. Turning one off keeps what was collected.' : 'An owner of this workspace chooses these.'}
    </p>
  </SettingsPanel>;
}

function SourceRow({ source, owner, busy, save, choose }: { source: CollectionSource; owner: boolean; busy: boolean; save: InlineSave;
  choose: (source: string, on: boolean) => Promise<void> }) {
  const { id, label, jobs, on, allowed } = source, name = `collection-source-${id}`;
  const only = jobs.length === 1 && jobs[0] === label;
  return <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3 first:pt-1" data-collection-source={id}>
    <div className="min-w-0 flex-1 basis-52">
      <div id={name} className="break-words text-sm font-medium">{label}</div>
      {only ? null : <div className="break-words text-xs text-muted-foreground">{jobs.join(' · ')}</div>}
      <InlineSaveState save={save} subject={`field:${label}`} />
    </div>
    {/* The server collects nothing from it here, whatever the choice, so there is nothing to press. */}
    {allowed === false ? <StateChip label="Not available on this server" tone="na" subject={`collection-source:${id}`} />
      : owner ? <button type="button" role="switch" aria-checked={on} aria-labelledby={name} disabled={busy}
        onClick={() => void choose(id, !on)} className={cn(pillChoiceClass, pillChoiceStateClass(on), 'disabled:opacity-60')}>
        {on ? <Check aria-hidden className="size-3" /> : <CircleSlash2 aria-hidden className="size-3" />}{on ? 'On' : 'Off'}
      </button>
      : <StateChip label={on ? 'On' : 'Off'} tone={on ? 'affirmative' : 'na'} subject={`collection-source:${id}`} />}
  </li>;
}
