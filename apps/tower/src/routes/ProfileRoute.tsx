import { useRef, useState } from 'react';
import '../../public/brand/workspace.css';
import { ArrowLeft, BadgeCheck, PanelsTopLeft } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Link, Navigate } from 'react-router-dom';
import { PageHeader } from '@/components/PageHeader';
import { ReadingColumn } from '@/components/surface/SectionLayout';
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
  return <div className="workspace-page">
    <PageHeader title="Profile" actions={<Button asChild variant="ghost" className="min-h-11 text-sm">
      <Link to="/"><ArrowLeft aria-hidden />Back to workspace</Link>
    </Button>} />
    {read.isError ? <ReadFailed title="Couldn't load profile" subject="read:profile" error={read.error}
      retrying={read.isFetching} onRetry={() => void read.refetch()} /> : profile ? <ReadingColumn className="flex flex-col gap-5">
      <section aria-label="Personal details" className="workspace-feature min-w-0">
        <div className="relative isolate flex flex-wrap items-center gap-4 overflow-hidden py-5 @md:gap-6 @md:py-7">
          <svg aria-hidden viewBox="0 0 230 154" className="absolute end-0 inset-y-0 -z-10 h-full max-w-[44%] text-primary opacity-20" fill="none" stroke="currentColor">
            {Array.from({ length: 13 }, (_, i) => <ellipse key={i} cx={145 + i * 6} cy="77" rx={40 + i * 4} ry="117" transform={`rotate(${i * 5 - 30} 145 77)`} />)}
          </svg>
          <span aria-hidden className="grid size-16 shrink-0 place-items-center rounded-panel bg-primary text-2xl leading-none font-semibold uppercase text-primary-foreground shadow-sm ring-4 ring-card @md:size-20 @md:text-3xl">
            {Array.from(profile.displayName.trim() || profile.email)[0]}
          </span>
          <dl className="min-w-0 flex-1 basis-32">
            <dt className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <BadgeCheck className="size-4 shrink-0 text-healthy" aria-hidden />Verified email
            </dt>
            <dd className="mt-1 text-lg font-semibold tracking-tight wrap-anywhere @md:text-xl">{profile.email}</dd>
          </dl>
        </div>
        {editable ? <form className="grid min-w-0 gap-4 border-t py-5 @md:py-6" onSubmit={event => {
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
        </form> : <dl className="border-t py-5 @md:py-6">
          <dt className="text-sm text-muted-foreground">Display name</dt>
          <dd className="font-medium wrap-anywhere">{profile.displayName || 'No display name'}</dd>
        </dl>}
      </section>
      {(workspaceLabel || workspaceRole) && <section aria-labelledby="current-workspace" className="flex items-center gap-4 border-t pt-5">
        <span className="grid size-11 shrink-0 place-items-center rounded-control bg-muted">
          <PanelsTopLeft aria-hidden className="size-5 text-accent-text" />
        </span>
        <dl className="min-w-0 flex-1">
          <dt id="current-workspace" className="text-sm text-muted-foreground">Current workspace</dt>
          <dd className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium wrap-anywhere">
            {workspaceLabel && <span>{workspaceLabel}</span>}
            {workspaceRole && <span className="rounded-tag bg-muted px-2 py-0.5 text-xs capitalize text-secondary-foreground">{workspaceRole}</span>}
          </dd>
        </dl>
      </section>}
    </ReadingColumn> : <div role="status" data-status-for="read:profile" className="text-sm text-muted-foreground">Loading profile…</div>}
  </div>;
}
