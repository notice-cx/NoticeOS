import { useRef, useState } from 'react';
import { ArrowLeftRight, ChevronsUpDown, LogOut, UserRound } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { NavItem } from '@/components/nav-items';
import { useBrowserContext } from '@/lib/browser-context';
import { cn } from '@/lib/utils';

export const ACCOUNT_PROFILE_PAGE: NavItem = {
  to: '/profile', label: 'Profile', icon: UserRound, keywords: ['account', 'personal details'],
};

export function AccountMenu({ className, align, compact = false }: { className?: string; align?: 'start' | 'end'; compact?: boolean }) {
  const { workspaceLabel, switchWorkspace, logout } = useBrowserContext();
  const [open, setOpen] = useState(false);
  const firstAction = useRef<HTMLAnchorElement>(null);
  if (!workspaceLabel || !logout) return null;

  const item = 'h-auto min-h-11 w-full justify-start gap-2 text-start whitespace-normal';
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <Button type="button" variant="ghost" aria-label="Account menu" aria-description={workspaceLabel} title={compact ? undefined : workspaceLabel}
        className={cn('h-auto min-h-11 min-w-0 gap-2 py-1 rounded-lg px-2', className)}>
        <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-accent-soft text-xs leading-none font-semibold uppercase text-accent-text">
          {Array.from(workspaceLabel.trim())[0]}
        </span>
        <span data-sidebar-label className="min-w-0 text-start whitespace-normal wrap-anywhere max-md:sr-only">{compact ? `Account · ${workspaceLabel}` : workspaceLabel}</span>
        {!compact && <ChevronsUpDown aria-hidden className="ml-auto size-4"/>}
      </Button>
    </PopoverTrigger>
    <PopoverContent align={align} aria-label="Account" className="w-56 p-1"
      onOpenAutoFocus={event => { event.preventDefault(); firstAction.current?.focus(); }}>
      <div className="px-3 py-2 text-xs break-words text-muted-foreground">{workspaceLabel}</div>
      <Button asChild variant="ghost" className={item}>
        <Link ref={firstAction} to={ACCOUNT_PROFILE_PAGE.to} onClick={() => setOpen(false)}>
          <UserRound aria-hidden />{ACCOUNT_PROFILE_PAGE.label}
        </Link>
      </Button>
      {switchWorkspace && <Button type="button" variant="ghost" className={item} onClick={() => { setOpen(false); switchWorkspace(); }}>
        <ArrowLeftRight aria-hidden />Switch workspace
      </Button>}
      <Button type="button" variant="ghost" className={item} onClick={() => { setOpen(false); void logout(); }}>
        <LogOut aria-hidden />Sign out
      </Button>
    </PopoverContent>
  </Popover>;
}
