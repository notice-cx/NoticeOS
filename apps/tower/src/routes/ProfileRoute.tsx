import { useRef, useState } from 'react';
import { ArrowLeft, BadgeCheck, PanelsTopLeft } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Link, Navigate } from 'react-router-dom';
import { PageHeader } from '@/components/PageHeader';
import { ReadFailed } from '@/components/ReadFailed';
import { Button } from '@/components/ui/button';
import { fieldClass } from '@/components/ui/field';
import { cn } from '@/lib/utils';
import { useBrowserContext, useOwnerMutation } from '@/lib/browser-context';
import { DISPLAY_NAME_LIMIT, normalizedDisplayName } from '../../../../scripts/identity-protocol.mjs';

const PROFILE = ['personal-profile'];

export default function ProfileRoute() {
  const { runtime } = useBrowserContext();
  return runtime.owner.mode === 'hosted' ? <PersonalProfile /> : <Navigate to="/" replace />;
}

function PersonalProfile() {
  const { runtime, workspaceLabel, workspaceRole, backupPreview } = useBrowserContext();
  const [draft, setDraft] = useState<string | null>(null);
  const read = useQuery({ queryKey: PROFILE, queryFn: ({ signal }) => runtime.api.fetchPersonalProfile(signal) });
  const profile = read.data;
  const name = normalizedDisplayName(draft);
  const input = useRef<HTMLInputElement>(null);
  const save = useOwnerMutation({
    mutationFn: runtime.api.savePersonalDisplayName,
    onSuccess: updated => {
      runtime.queries.setQueryData(PROFILE, updated);
      setDraft(null);
    },
  });
  const editable = profile?.editable === true && !backupPreview;
  const canSave = editable && name !== null && name !== profile.displayName && !save.isPending;
  const dirty = draft !== null && draft !== profile?.displayName;
  return <div className="mx-auto flex w-full max-w-2xl flex-col gap-5 p-4 md:p-6">
    <PageHeader title="Profile" actions={<Button asChild variant="ghost" className="min-h-11 text-sm">
      <Link to="/"><ArrowLeft aria-hidden />Back to workspace</Link>
    </Button>} />
    {read.isError ? <ReadFailed title="Couldn't load profile" subject="read:profile" error={read.error}
      retrying={read.isFetching} onRetry={() => void read.refetch()} /> : profile ? <>
      <section aria-label="Personal details" className="grid min-w-0 gap-5 rounded-panel border bg-card p-5 sm:p-6">
        <div className="flex items-center gap-3">
          <span aria-hidden className="grid size-12 shrink-0 place-items-center rounded-control bg-accent-soft text-xl leading-none font-semibold uppercase text-accent-text">
            {Array.from(profile.displayName.trim() || profile.email)[0]}
          </span>
          <dl className="min-w-0">
            <dt className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <BadgeCheck className="size-4" aria-hidden />Verified email
            </dt>
            <dd className="mt-0.5 font-medium wrap-anywhere">{profile.email}</dd>
          </dl>
        </div>
        {editable ? <form className="grid min-w-0 gap-4 border-t pt-5" onSubmit={event => {
          event.preventDefault();
          if (canSave && name !== null) save.mutate(name);
        }}>
          <div className="space-y-1.5">
            <label htmlFor="profile-name" className="block text-sm font-medium">Display name *</label>
            <input ref={input} id="profile-name" className={cn(fieldClass, 'h-11 w-full px-3 text-base')} autoComplete="name"
              required maxLength={DISPLAY_NAME_LIMIT} disabled={save.isPending} value={draft ?? profile.displayName}
              aria-invalid={dirty && name === null} aria-describedby={dirty && name === null ? 'name-error' : undefined}
              onChange={event => { save.reset(); setDraft(event.target.value); }} />
            {dirty && name === null ? <p id="name-error" className="text-sm text-error">Enter a display name.</p> : null}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" className="min-h-11 px-4 text-sm" disabled={!canSave}>{save.isPending ? 'Saving…' : 'Save name'}</Button>
            {dirty && <Button type="button" variant="ghost" className="min-h-11 text-sm" disabled={save.isPending}
              onClick={() => { save.reset(); setDraft(null); input.current?.focus(); }}>Cancel</Button>}
            {save.isSuccess ? <span role="status" data-status-for="profile:display-name" className="text-sm text-muted-foreground">Name saved.</span> : null}
            {save.isError ? <span role="alert" className="text-sm text-error">Couldn't save your name. Try again.</span> : null}
          </div>
        </form> : <dl className="border-t pt-5">
          <dt className="text-sm text-muted-foreground">Display name</dt>
          <dd className="font-medium wrap-anywhere">{profile.displayName || 'No display name'}</dd>
        </dl>}
      </section>
      {(workspaceLabel || workspaceRole) && <section aria-labelledby="current-workspace" className="flex items-center gap-3 px-2">
        <PanelsTopLeft aria-hidden className="size-5 shrink-0 text-muted-foreground" />
        <dl className="min-w-0 flex-1">
          <dt id="current-workspace" className="text-sm text-muted-foreground">Current workspace</dt>
          <dd className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium wrap-anywhere">
            {workspaceLabel && <span>{workspaceLabel}</span>}
            {workspaceRole && <span className="rounded-tag bg-muted px-2 py-0.5 text-xs capitalize text-muted-foreground">{workspaceRole}</span>}
          </dd>
        </dl>
      </section>}
    </> : <div role="status" data-status-for="read:profile" className="text-sm text-muted-foreground">Loading profile…</div>}
  </div>;
}
