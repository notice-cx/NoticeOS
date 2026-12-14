import "../../public/brand/shell.css";
import { useBrowserRuntime, useDemoReadonly, useOwnerPreferences, useWorkspaceReadOnlyReason } from '@/lib/browser-context';
import { AccountMenu } from '@/components/AccountMenu';
import { BrandLockup } from "@/components/BrandLockup";
import { ChevronRight, Moon, PanelLeft, PanelLeftClose, PanelLeftOpen, Pencil, Plus, Search, Sun, X } from "lucide-react";
import { Suspense, createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, NavLink, Outlet, useLocation, useMatch } from "react-router-dom";
import {
  expiringCredentialSeverity,
  expiringCredentialSummary,
  expiringCredentials,
  type IntegrationCredentialsPayload,
} from "@shared/integrations-page";
import { sitePath } from "@shared/first-run";
import { isRetired } from "@shared/asset-setup";
import type { AssetCard } from "@shared/wall";
import { RouteLoading } from "@/components/RouteLoading";
import {
  LazyCommandPalette,
  isPaletteModifier,
  isPaletteShortcut,
  preloadCommandPalette,
} from "@/lib/palette-launch";
import {
  ASSETS_ROUTE,
  PORTFOLIO_MONEY_ROUTE,
  INTEGRATIONS_ROUTE,
  TV_EDIT_ITEM,
  TV_ITEM,
  DAILY_ITEMS,
  WORKSPACE_ITEMS,
  SETTINGS_ITEM,
  type NavItem,
} from "@/components/nav-items";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import { WorkspaceDataStatus } from '@/components/DemoViewerStatus';
import { SeverityDot } from "@/components/SeverityDot";
import { openAlertsLabel } from "@/lib/severity";
import { Button } from "@/components/ui/button";
import { useIntegrationProviders } from "@/hooks/useIntegrationProviders";
import { useTheme, type Theme } from "@/hooks/useTheme";
import { useWall } from "@/hooks/useWall";
import { cn } from "@/lib/utils";
import { containDialogTab, SHORTCUT_MODIFIER } from "@/lib/keyboard-shortcuts";
import { storageKey } from "@/lib/browser-storage";
import { useBootSplashRelease } from "@/lib/boot-splash";

// The nav list lives in its own module so `CommandPalette`, which the shell
// mounts, can read it without importing the shell back.
export { NAV_ITEMS, TV_ITEM, PAGE_ITEMS, type NavItem } from "@/components/nav-items";

// `max-md:min-h-11`: below `md` the only sidebar in the DOM is the drawer's,
// whose rows must meet the thumb target.
const ITEM_BASE = "flex min-h-10 shrink-0 items-center gap-3 rounded-control px-3 text-sm font-medium outline-none transition-colors duration-[var(--brand-fast)] max-md:min-h-11 focus-visible:outline-2 focus-visible:outline-ring [&>svg]:text-muted-foreground";
const ITEM_ACTIVE = "bg-accent-soft font-semibold text-accent-text [&>svg]:text-accent-text notice-nav-active";
const ITEM_IDLE = "text-secondary-foreground hover:bg-muted hover:text-foreground";

const ASSET_ROW_BASE = "flex min-h-9 w-full items-center gap-3 rounded-control px-2.5 py-1 text-sm outline-none transition-colors duration-[var(--brand-fast)] max-md:min-h-11 focus-visible:outline-2 focus-visible:outline-ring";

/** Above this many assets the nav shows the leading slice plus "All products…". */
const NAV_ASSET_LIMIT = 12;

/** Where the sidebar remembers the asset list: whether it is open, and how
 * many rows it drew last time, so a reload reserves the right height before
 * the poll lands. */
const NAV_ASSETS_NAME = "nav-assets";
export const NAV_ASSETS_KEY = storageKey(NAV_ASSETS_NAME);

interface NavAssetsMemory {
  /** Absent until the operator has worked the chevron: the default belongs to
   * the surface (open on the desk column, closed in the drawer), and the desk
   * column mounts first, so writing it would leak into the drawer. */
  open?: boolean;
  /** Rows drawn on the last render that had data. 0 = nothing to reserve. */
  seen: number;
}

/** A storage read that fails must leave a working nav, not a blank screen. */
function readNavAssets(preferences: ReturnType<typeof useOwnerPreferences>): NavAssetsMemory {
  const empty: NavAssetsMemory = { seen: 0 };
  try {
    const raw = preferences.read(NAV_ASSETS_NAME);
    if (!raw) return empty;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return empty;
    const record = parsed as Partial<NavAssetsMemory>;
    const seen =
      typeof record.seen === "number" && Number.isFinite(record.seen) && record.seen > 0
        ? Math.min(Math.floor(record.seen), NAV_ASSET_LIMIT)
        : 0;
    return typeof record.open === "boolean" ? { open: record.open, seen } : { seen };
  } catch {
    return empty;
  }
}

/** Merge, never replace: the count and the choice are written by different
 * events from two sidebars in the DOM. */
function patchNavAssets(preferences: ReturnType<typeof useOwnerPreferences>, patch: Partial<NavAssetsMemory>): void {
  try {
    preferences.write(
      NAV_ASSETS_NAME,
      JSON.stringify({ ...readNavAssets(preferences), ...patch }),
    );
  } catch {
    /* storage disabled or full: the list still works, it just forgets */
  }
}

/** Active assets in the payload's stored order. */
function navAssetOrder(assets: AssetCard[]): AssetCard[] {
  return assets.filter((asset) => !isRetired(asset.status));
}

/** Fetch a screen's code when a pointer rests on its link or focus lands on
 * it. `App.tsx` provides the router table's prefetcher; with no provider (the
 * gallery's standalone `Sidebar`) it does nothing. */
const RoutePrefetch = createContext<((to: string) => void) | undefined>(undefined);

function useLinkIntent(): (to: string) => { onPointerEnter?: () => void; onFocus?: () => void } {
  const prefetch = useContext(RoutePrefetch);
  return (to) =>
    prefetch ? { onPointerEnter: () => prefetch(to), onFocus: () => prefetch(to) } : {};
}

export interface SidebarProps {
  compact?: boolean;
  onToggleWidth?: () => void;
  theme: Theme;
  onToggleTheme: () => void;
  /** Called after any navigation, so the mobile drawer can close itself. */
  onNavigate?: () => void;
  /** Opens the command palette. Optional because the gallery renders the
   * sidebar on its own; the button is always drawn. */
  onOpenPalette?: () => void;
  /** Gallery only: the assets to list below the main links. Passing them keeps the
   * gallery off `useWall` and off `localStorage`. */
  assets?: AssetCard[];
  /** Whether the asset list starts open when the operator has never said:
   * `true` on the desk column, `false` in the small-screen drawer. */
  assetsDefaultOpen?: boolean;
  /** Gallery only: the credential payload the Integrations entry reads its
   * expiry dot from. Passing it (even as `null`) keeps the gallery off the live query. */
  credentials?: IntegrationCredentialsPayload | null;
  className?: string;
}

/**
 * Desk navigation and the phone drawer share the same Settings footer.
 */
export function Sidebar({
  compact = false,
  onToggleWidth,
  theme,
  onToggleTheme,
  onNavigate,
  onOpenPalette,
  assets,
  assetsDefaultOpen = true,
  credentials,
  className,
}: SidebarProps) {
  const intent = useLinkIntent();
  const readOnly = useWorkspaceReadOnlyReason();
  const navId = useId();
  const toggleName = compact ? "Expand sidebar" : "Collapse sidebar";
  return (
    <div
      className={cn("flex shrink-0 flex-col border-r border-border bg-sidebar", compact ? "w-sidebar-compact" : "w-sidebar", className)}
      data-app-sidebar
      data-sidebar-compact={compact || undefined}
    >
      <div className={cn("flex min-h-17 items-center", compact ? "justify-center" : "justify-between")}>
        {!compact && <Link to="/" onClick={onNavigate} className="px-5 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <BrandLockup />
        </Link>}
        {onToggleWidth && <Button type="button" variant="ghost" size="icon" className={compact ? undefined : "mr-3"}
          aria-expanded={!compact} aria-controls={navId} aria-label={toggleName} title={compact ? undefined : toggleName} onClick={onToggleWidth}>
          {compact ? <PanelLeftOpen aria-hidden /> : <PanelLeftClose aria-hidden />}
          {compact && <span data-sidebar-label>{toggleName}</span>}
        </Button>}
      </div>

      <div className="px-3 pb-4">
        <button
          type="button"
          onClick={() => {
            onOpenPalette?.();
            onNavigate?.();
          }}
          // The palette's code arrives on first open; hover or focus fetches it early.
          onPointerEnter={() => void preloadCommandPalette()}
          onFocus={() => void preloadCommandPalette()}
          className={cn(ITEM_BASE, ITEM_IDLE, "w-full text-left", compact ? "justify-center" : "bg-card text-muted-foreground ring-1 ring-inset ring-border shadow-raise")}
        >
          <Search className="size-4" />
          <span data-sidebar-label>Search…</span>
          {!compact && <span aria-hidden className="ml-auto hidden rounded border px-1 text-xs font-normal text-muted-foreground md:inline">{SHORTCUT_MODIFIER}K</span>}
        </button>
      </div>
      <nav id={navId} aria-label="Main" className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-3 pb-3 pt-0.5">
        {DAILY_ITEMS.map((item) =>
          item.to === ASSETS_ROUTE ? (
            <PortfolioNavLink key={item.to} item={item} onNavigate={onNavigate} />
          ) : <PageNav key={item.to} item={item} onNavigate={onNavigate} />,
        )}
        {!compact && (assets === undefined ? (
          <LiveAssetNav onNavigate={onNavigate} defaultOpen={assetsDefaultOpen} />
        ) : (
          <AssetNav assets={assets} remember={false} onNavigate={onNavigate} defaultOpen={assetsDefaultOpen} />
        ))}
        <div className="mt-3 shrink-0 border-t pt-2">
          {!compact && <span className="block px-3 pb-2 pt-1 text-xs font-semibold text-muted-foreground">Workspace</span>}
        </div>
        {WORKSPACE_ITEMS.map((item) =>
          item.to === INTEGRATIONS_ROUTE ? (
            credentials === undefined ? (
              <LiveIntegrationsNav key={item.to} item={item} onNavigate={onNavigate} />
            ) : (
              <IntegrationsNav
                key={item.to}
                item={item}
                payload={credentials}
                onNavigate={onNavigate}
              />
            )
          ) : (
            <PageNav key={item.to} item={item} onNavigate={onNavigate} />
          ),
        )}
      </nav>

      <div className="flex shrink-0 flex-col gap-0.5 border-t px-3 py-2">
        <div className={cn("flex gap-0.5", compact ? "flex-col" : "items-center")}>
          <NavLink
            to={TV_ITEM.to}
            // `end`: the editor at /wall/edit lights its own Edit, not the TV.
            end
            onClick={onNavigate}
            {...intent(TV_ITEM.to)}
            className={({ isActive }) => cn(ITEM_BASE, compact ? "justify-center" : "min-w-0 flex-1", isActive ? ITEM_ACTIVE : ITEM_IDLE)}
          >
            <TV_ITEM.icon className="size-4" />
            <span data-sidebar-label>{TV_ITEM.label}</span>
          </NavLink>
          {readOnly ? null : <NavLink
            to={TV_EDIT_ITEM.to}
            onClick={onNavigate}
            {...intent(TV_EDIT_ITEM.to)}
            aria-label={TV_EDIT_ITEM.label}
            title={compact ? undefined : TV_EDIT_ITEM.label}
            className={({ isActive }) =>
              cn(
                "flex shrink-0 items-center justify-center rounded-md p-1.5 outline-none max-md:size-11 focus-visible:ring-2 focus-visible:ring-ring",
                isActive ? ITEM_ACTIVE : ITEM_IDLE,
              )
            }
          >
            <Pencil aria-hidden className="size-4" />
            {compact && <span data-sidebar-label>{TV_EDIT_ITEM.label}</span>}
          </NavLink>}
        </div>
        <div className={cn("flex gap-0.5", compact ? "flex-col items-center" : "items-center")}>
          <nav aria-label="Workspace" className={compact ? "w-full" : "min-w-0 flex-1"}>
            <PageNav item={SETTINGS_ITEM} onNavigate={onNavigate} />
          </nav>
          <ThemeToggle theme={theme} onToggle={onToggleTheme} compact={compact} />
        </div>
        <AccountMenu compact={compact} className={cn("mt-2 hidden md:flex", compact ? "justify-center px-0" : "justify-start")} />
      </div>
    </div>
  );
}

interface AssetNavProps {
  onNavigate?: () => void;
  /** The state when the operator has never said (the desk yes, the drawer no). */
  defaultOpen: boolean;
}

function PortfolioNavLink({ item, onNavigate }: { item: NavItem; onNavigate?: () => void }) {
  const intent = useLinkIntent();
  const assets = useMatch(`${ASSETS_ROUTE}/*`);
  const money = useMatch(PORTFOLIO_MONEY_ROUTE);
  const active = Boolean(assets || money);
  return (
    <Link to={item.to} onClick={onNavigate} {...intent(item.to)} aria-current={active ? "page" : undefined}
      className={cn(ITEM_BASE, active ? ITEM_ACTIVE : ITEM_IDLE)}>
      <item.icon className="size-4" />
      <span data-sidebar-label>{item.label}</span>
    </Link>
  );
}

function PageNav({ item, onNavigate }: { item: NavItem; onNavigate?: () => void }) {
  const intent = useLinkIntent();
  return (
    <NavLink
      to={item.to}
      end={item.end}
      onClick={onNavigate}
      {...intent(item.to)}
      className={({ isActive }) => cn(ITEM_BASE, isActive ? ITEM_ACTIVE : ITEM_IDLE)}
    >
      <item.icon className="size-4" />
      <span data-sidebar-label>{item.label}</span>
    </NavLink>
  );
}

// Live reads sit in their own components so the gallery, which hands fixtures
// in, never reaches the store. The same cached queries the pages run.
function LiveIntegrationsNav({
  item,
  onNavigate,
}: {
  item: NavItem;
  onNavigate?: () => void;
}) {
  const { owner } = useBrowserRuntime();
  const { data } = useIntegrationProviders(owner.mode !== 'hosted');
  return <IntegrationsNav item={item} payload={data ?? null} onNavigate={onNavigate} />;
}

/** Integrations wears a severity dot for a credential about to stop working.
 * A shared credential belongs to no asset, so the flag lane cannot carry it;
 * the pointer to the provider card lives here instead. */
function IntegrationsNav({
  item,
  payload,
  onNavigate,
}: {
  item: NavItem;
  payload: IntegrationCredentialsPayload | null;
  onNavigate?: () => void;
}) {
  const rows = expiringCredentials(payload, Date.now());
  const severity = expiringCredentialSeverity(rows);
  const intent = useLinkIntent();
  return (
    <NavLink
      to={item.to}
      end={item.end}
      onClick={onNavigate}
      {...intent(item.to)}
      className={({ isActive }) => cn(ITEM_BASE, isActive ? ITEM_ACTIVE : ITEM_IDLE)}
    >
      <item.icon className="size-4" />
      <span data-sidebar-label>{item.label}</span>
      {severity ? (
        <SeverityDot
          severity={severity}
          size="sm"
          className="ml-auto nav-credential-dot"
          title={expiringCredentialSummary(rows) ?? ""}
        />
      ) : null}
    </NavLink>
  );
}

function LiveAssetNav(props: AssetNavProps) {
  const { data } = useWall();
  return <AssetNav assets={data?.assets} remember {...props} />;
}

/**
 * One row per asset after the workspace links, active on any tab of the asset it points
 * at. A severity dot appears only for an open warning or error. The chevron is its own control, so
 * expanding the list is never mistaken for navigating.
 */
function AssetNav({
  assets,
  remember,
  onNavigate,
  defaultOpen,
}: AssetNavProps & {
  /** `undefined` while the first poll is in flight. */
  assets: AssetCard[] | undefined;
  /** Read and write `localStorage`. False in the gallery. */
  remember: boolean;
}) {
  const preferences = useOwnerPreferences();
  const readOnly = useWorkspaceReadOnlyReason();
  const demoReadonly = useDemoReadonly();
  const [memory] = useState<NavAssetsMemory>(() => (remember ? readNavAssets(preferences) : { seen: 0 }));
  const [open, setOpen] = useState(memory.open ?? defaultOpen);
  // Both sidebars can be in the DOM at once, so the list needs an id per instance.
  const listId = useId();
  const intent = useLinkIntent();
  const { pathname } = useLocation();

  const ordered = assets === undefined ? undefined : navAssetOrder(assets);
  const visible = ordered?.slice(0, NAV_ASSET_LIMIT);
  const overflow = ordered !== undefined && ordered.length > NAV_ASSET_LIMIT;
  const drawn = visible?.length ?? null;

  // Recorded only once a poll has answered: writing 0 while the read is in
  // flight would throw away the number the next reload needs.
  useEffect(() => {
    if (!remember || drawn === null) return;
    patchNavAssets(preferences, { seen: drawn });
  }, [remember, drawn, preferences]);

  function toggle() {
    const next = !open;
    setOpen(next);
    if (remember) patchNavAssets(preferences, { open: next });
  }

  return (
    <div className="mt-4 flex shrink-0 flex-col gap-1 border-t pt-3">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={open ? "Collapse the product list" : "Expand the product list"}
        onClick={toggle}
        className="flex min-h-8 items-center gap-2 rounded-lg px-2.5 text-xs font-semibold text-muted-foreground outline-none max-md:min-h-11 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        Products {ordered && (!open || overflow) && <span className="rounded-tag bg-muted px-1.5 font-medium tabular-nums">{ordered.length}</span>}
        <ChevronRight aria-hidden className={cn("ml-auto size-4 motion-safe:transition-transform", open && "rotate-90")} />
      </button>

      {open ? (
        <ul id={listId} className="flex flex-col gap-0.5 pb-1">
          {visible === undefined
            ? // Loading: the height the list had is reserved so the items
              // below do not jump when the poll lands.
              Array.from({ length: memory.seen }, (_, index) => (
                <li key={index} aria-hidden className={ASSET_ROW_BASE}>
                  <span className="size-4 shrink-0 rounded-full bg-muted" />
                  <span className="h-2 w-24 rounded-sm bg-muted" />
                </li>
              ))
            : visible.map((asset) => {
                // A site opens where its next action is (`sitePath`), but the
                // row lights on every tab of its site.
                const page = `${ASSETS_ROUTE}/${encodeURIComponent(asset.id)}`;
                const here = pathname === page || pathname.startsWith(`${page}/`);
                const to = sitePath(asset);
                return (
                <li key={asset.id}>
                  <Link
                    to={to}
                    data-nav-asset={asset.id}
                    onClick={onNavigate}
                    {...intent(to)}
                    aria-current={here ? "page" : undefined}
                    className={cn(ASSET_ROW_BASE, here ? ITEM_ACTIVE : ITEM_IDLE)}
                  >
                    <PropertyFavicon
                      domain={asset.id}
                      icons={asset.icons}
                      displayName={asset.displayName}
                      className="size-6"
                    />
                    <span className="min-w-0 flex-1 wrap-anywhere">{asset.displayName}</span>
                    {asset.worstSeverity === "error" || asset.worstSeverity === "warn" ? (
                      <SeverityDot
                        severity={asset.worstSeverity}
                        size="sm"
                        title={openAlertsLabel(asset.openError, asset.openWarn)}
                      />
                    ) : null}
                  </Link>
                </li>
                );
              })}

          {overflow ? (
            // A plain `Link`: the Assets entry above already carries
            // `aria-current` for this destination.
            <li>
              <Link
                to={ASSETS_ROUTE}
                onClick={onNavigate}
                className={cn(ASSET_ROW_BASE, ITEM_IDLE, "pl-2")}
              >
                All products…
              </Link>
            </li>
          ) : null}

          {readOnly || demoReadonly ? null : <li>
            <NavLink
              to={`${ASSETS_ROUTE}/new`}
              onClick={onNavigate}
              {...intent(`${ASSETS_ROUTE}/new`)}
              className={({ isActive }) =>
                cn(ASSET_ROW_BASE, isActive ? ITEM_ACTIVE : ITEM_IDLE)
              }
            >
              <Plus aria-hidden className="size-4 shrink-0" />
              Add a product
            </NavLink>
          </li>}
        </ul>
      ) : null}
    </div>
  );
}

function ThemeToggle({ theme, onToggle, compact }: { theme: Theme; onToggle: () => void; compact?: boolean }) {
  const next = theme === "dark" ? "light" : "dark";
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      onClick={onToggle}
      aria-label={`Switch to ${next} theme`}
      title={compact ? undefined : `Switch to ${next} theme`}
    >
      {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
      {compact && <span data-sidebar-label>{`Switch to ${next} theme`}</span>}
    </Button>
  );
}

/**
 * The desk shell: navigation on the left, the page in the middle. `/wall`
 * renders outside this layout route: the TV's tokens assume the dark emissive
 * palette, so it gets neither the sidebar, the palette nor the theme class,
 * which is why `.light` is applied here and removed on unmount rather than by
 * the theme hook.
 */
export function AppShell({
  onPrefetch,
}: {
  /** Fetch the code behind an address before it is visited; `App.tsx` passes
   * the router table's prefetcher. */
  onPrefetch?: (to: string) => void;
} = {}) {
  const { theme, toggle } = useTheme();
  const preferences = useOwnerPreferences();
  const [compact, setCompact] = useState(() => preferences.readSidebarCollapsed());
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteVisible, setPaletteVisible] = useState(false);
  const returnToMenu = useRef(false);
  function changePalette(open: boolean) {
    if (open && menuOpen) {
      returnToMenu.current = true;
      setMenuOpen(false);
    }
    setPaletteOpen(open);
  }
  useEffect(() => {
    if (!paletteOpen && !paletteVisible && !menuOpen && returnToMenu.current) {
      returnToMenu.current = false;
      menuButton.current?.focus();
    }
  }, [menuOpen, paletteOpen, paletteVisible]);
  // The shell mounts with the first desk page under it, so this is the desk's
  // first screen drawn.
  useBootSplashRelease();

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("light", theme === "light");
    return () => root.classList.remove("light");
  }, [theme]);

  useEffect(() => {
    if (!menuOpen) return;
    const desktop = window.matchMedia?.("(min-width: 48rem)");
    const onResize = () => { if (desktop?.matches) setMenuOpen(false); };
    desktop?.addEventListener("change", onResize);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      desktop?.removeEventListener("change", onResize);
      window.removeEventListener("keydown", onKey);
      if (!desktop?.matches) menuButton.current?.focus();
    };
  }, [menuOpen]);

  return (
    <RoutePrefetch.Provider value={onPrefetch}>
      <div data-notice-desk className="flex min-h-screen" inert={menuOpen || (paletteOpen && paletteVisible)}>
        <Sidebar
          theme={theme}
          onToggleTheme={toggle}
          onOpenPalette={() => changePalette(true)}
          compact={compact}
          onToggleWidth={() => {
            preferences.setSidebarCollapsed(!compact);
            setCompact(!compact);
          }}
          className="sticky top-0 z-20 hidden h-screen md:flex"
        />

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="sticky top-0 z-30 flex h-13 items-center gap-2 border-b bg-sidebar px-3 md:hidden">
            <span className="relative inline-flex">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                ref={menuButton}
                aria-label="Open navigation"
                aria-haspopup="dialog"
                aria-expanded={menuOpen}
                onClick={() => { setPaletteOpen(false); setMenuOpen(true); }}
              >
                <PanelLeft className="size-4" />
              </Button>
              <NavAlarm />
            </span>
            {/* `min-h-11` unconditionally: the header is `md:hidden`, so every
                viewport that sees this link is a touch one. */}
            <Link
              to="/"
              className="flex min-h-11 items-center text-sm font-semibold tracking-tight"
            >
              <BrandLockup size="compact" />
            </Link>
            <AccountMenu className="ml-auto" align="end" />
          </div>

          <WorkspaceDataStatus />
          {/* `page-arrive`: each page fades in as it replaces the last. */}
          <main className="page-arrive min-w-0 flex-1">
            <Outlet />
          </main>
        </div>

        {menuOpen
          ? createPortal(
              <NavDrawer
                theme={theme}
                onToggleTheme={toggle}
                onOpenPalette={() => changePalette(true)}
                onClose={() => setMenuOpen(false)}
              />,
              document.body,
            )
          : null}

        <PaletteLauncher open={paletteOpen} onOpenChange={changePalette} onVisibilityChange={setPaletteVisible} />
      </div>
    </RoutePrefetch.Provider>
  );
}

/**
 * The palette's shortcut and mount. Its code is fetched on first open, so the
 * binding lives here; nothing is drawn before the first open, because drawing
 * the lazy palette is what fetches it. Pressing the modifier alone starts the
 * fetch.
 */
function PaletteLauncher({
  open,
  onOpenChange,
  onVisibilityChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onVisibilityChange: (visible: boolean) => void;
}) {
  const [wanted, setWanted] = useState(open);
  if (open && !wanted) setWanted(true);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (open && event.key === "Escape" && !event.defaultPrevented) {
        onOpenChange(false);
        return;
      }
      if (isPaletteModifier(event)) {
        void preloadCommandPalette();
        return;
      }
      if (!isPaletteShortcut(event)) return;
      event.preventDefault();
      onOpenChange(!open);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onOpenChange, open]);

  if (!wanted) return null;
  return (
    <Suspense fallback={<RouteLoading surface="palette" />}>
      <LazyCommandPalette open={open} onOpenChange={onOpenChange} />
      {open ? <PaletteVisibility onChange={onVisibilityChange} /> : null}
    </Suspense>
  );
}

/** Keep the desk interactive until Search or its recovery panel is visible. */
function PaletteVisibility({ onChange }: { onChange: (visible: boolean) => void }) {
  useLayoutEffect(() => {
    onChange(true);
    return () => onChange(false);
  }, [onChange]);
  return null;
}

/**
 * The Integrations entry's expiry dot, on the button that hides the nav below
 * `md`: same rows, same predicate. `pointer-events-none` keeps the whole
 * target the button it sits on. Nothing else earns a badge here; alert and
 * task counts stay on their pages.
 */
function NavAlarm() {
  const { owner } = useBrowserRuntime();
  const { data } = useIntegrationProviders(owner.mode !== 'hosted');
  const rows = expiringCredentials(data ?? null, Date.now());
  const severity = expiringCredentialSeverity(rows);
  if (!severity) return null;
  return (
    <span
      data-nav-alarm={severity}
      title={expiringCredentialSummary(rows) ?? ""}
      className="pointer-events-none absolute right-1 top-1"
    >
      <SeverityDot severity={severity} size="sm" />
    </span>
  );
}

function NavDrawer({
  theme,
  onToggleTheme,
  onOpenPalette,
  onClose,
}: {
  theme: Theme;
  onToggleTheme: () => void;
  onOpenPalette: () => void;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex md:hidden">
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close navigation"
        onClick={onClose}
        className="absolute inset-0 bg-background/70 backdrop-blur-sm"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Navigation"
        onKeyDown={containDialogTab}
        className="relative flex h-full"
      >
        <Sidebar
          theme={theme}
          onToggleTheme={onToggleTheme}
          onNavigate={onClose}
          onOpenPalette={onOpenPalette}
          // A drawer is opened to go one specific place; an explicit toggle
          // still travels.
          assetsDefaultOpen={false}
          className="h-full max-md:w-[min(19rem,88vw)] shadow-xl"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Close"
          autoFocus
          onClick={onClose}
          className="absolute right-2 top-2"
        >
          <X className="size-4" />
        </Button>
      </aside>
    </div>
  );
}

export default AppShell;
