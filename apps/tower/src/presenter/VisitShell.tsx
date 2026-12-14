import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import {
  Activity, Bot, ChartNoAxesCombined, CirclePause, Globe, House, ListTodo, Moon, PanelLeft,
  PanelLeftClose, PanelLeftOpen, Play, RotateCcw, Sun, X, type LucideIcon,
} from "lucide-react";
import { BrandLockup } from "@/components/BrandLockup";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Destination = { to: string; label: string; count?: number; image?: string };
type Navigation = { links: readonly Destination[]; products: readonly Destination[] };
type Props = Navigation & { children: ReactNode; paused: boolean; onPause: () => void; onReset: () => void };

const symbols: Record<string, LucideIcon> = {
  "/": House, "/products": Globe, "/tasks": ListTodo, "/agents": Bot, "/results": ChartNoAxesCombined, "/activity": Activity,
};

function Sidebar({ links, products, light, toggleTheme, close }: Navigation & {
  light: boolean; toggleTheme: () => void; close?: () => void;
}) {
  const [compact, setCompact] = useState(false);
  const navId = useId();
  const label = compact ? "Expand sidebar" : "Collapse sidebar";
  const Toggle = compact ? PanelLeftOpen : PanelLeftClose;
  const ThemeIcon = light ? Moon : Sun;
  const themeLabel = light ? "Switch to dark theme" : "Switch to light theme";
  function item({ to, label, count, image }: Destination) {
    const Icon = symbols[to];
    return <NavLink key={to} to={to} end onClick={close} aria-label={label} aria-description={count && count > 0 ? String(count) : undefined}
      className={({ isActive }) => cn(
        "flex min-h-9 shrink-0 items-center gap-2.5 rounded-control px-2.5 py-1 text-nav font-medium outline-none transition-colors focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-11",
        isActive ? "bg-accent-soft text-accent-text" : "text-secondary-foreground hover:bg-muted hover:text-foreground [&>svg]:text-muted-foreground",
      )}>
      {image ? <img alt="" src={image} className="size-6 shrink-0 rounded-tag object-cover" /> :
        Icon ? <Icon aria-hidden className="size-4 shrink-0" /> :
          <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-tag bg-muted text-xs">{label.slice(0, 1)}</span>}
      <span data-sidebar-label className="min-w-0 wrap-anywhere">{label}</span>
      {!compact && count !== undefined && count > 0 && (
        <span className="ml-auto min-w-5 rounded-tag bg-card px-1.5 text-center text-xs font-semibold leading-5 tabular-nums text-accent-text">{count}</span>
      )}
    </NavLink>;
  }
  return <div data-app-sidebar data-sidebar-compact={compact || undefined}
    className={cn("flex shrink-0 flex-col border-r bg-sidebar", close ? "h-full w-full" : "sticky top-0 z-30 hidden h-dvh md:flex",
      !close && (compact ? "w-sidebar-compact" : "w-sidebar"))}>
    <div className={cn("flex min-h-15 items-center", compact ? "justify-center" : "justify-between")}>
      {!compact && <Link to="/" onClick={close} className="ml-3 rounded-control px-2 py-3"><BrandLockup /></Link>}
      {close ? <Button aria-label="Close navigation" variant="ghost" size="icon" className="mr-3 size-11" onClick={close}><X /></Button>
        : <Button aria-label={label} aria-expanded={!compact} aria-controls={navId} variant="ghost" size="icon"
          className={compact ? undefined : "mr-3"} onClick={() => setCompact(!compact)}>
          <Toggle />{compact && <span data-sidebar-label>{label}</span>}
        </Button>}
    </div>
    <nav id={navId} aria-label="Demo workspace" className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain px-3 pt-0.5 pb-3">
      {links.map(item)}
      {products.length > 0 && <div className="mt-3 flex flex-col gap-0.5 border-t pt-2">
        {!compact && <p className="px-2.5 py-2 text-xs font-semibold text-muted-foreground">Products
          <span className="ml-2 font-normal tabular-nums">{products.length}</span>
        </p>}
        {products.map(item)}
      </div>}
    </nav>
    <div className="border-t p-3">
      <Button variant="ghost" className={cn("min-h-9 w-full gap-2.5 max-md:min-h-11", !compact && "justify-start")}
        aria-label={themeLabel} onClick={toggleTheme}>
        <ThemeIcon /><span data-sidebar-label>{light ? "Dark theme" : "Light theme"}</span>
      </Button>
    </div>
  </div>;
}

export function VisitShell({ links, products, children, paused, onPause, onReset }: Props) {
  const { pathname } = useLocation();
  const [light, setLight] = useState(() => document.documentElement.classList.contains("light") ||
    Boolean(window.matchMedia?.("(prefers-color-scheme: light)").matches));
  const drawer = useRef<HTMLDialogElement>(null);
  const reset = useRef<HTMLDialogElement>(null);
  const main = useRef<HTMLElement>(null);
  const title = useId();
  const pauseLabel = paused ? "Resume agents" : "Pause agents";
  const sidebar = { links, products, light, toggleTheme: () => setLight(value => !value) };

  // A visit never changes the signed-in workspace's stored appearance.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const previous = root.classList.contains("light");
    root.classList.toggle("light", light);
    return () => { root.classList.toggle("light", previous); };
  }, [light]);
  useLayoutEffect(() => {
    const wide = window.matchMedia?.("(min-width: 48rem)");
    const close = () => { if (wide.matches) drawer.current?.close(); };
    wide?.addEventListener("change", close);
    return () => wide?.removeEventListener("change", close);
  }, []);
  useLayoutEffect(() => {
    if (drawer.current?.open) drawer.current.close();
    if (reset.current?.open) reset.current.close();
    main.current?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [pathname]);

  return <div data-notice-desk className="flex min-h-dvh text-foreground [&_button:enabled]:cursor-pointer">
    <Sidebar {...sidebar} />
    <dialog ref={drawer} aria-label="Navigation" className="fixed inset-0 m-0 h-dvh max-h-none w-[min(20rem,92vw)] max-w-none border-0 p-0 text-foreground backdrop:bg-black/40"
      onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
      <Sidebar {...sidebar} close={() => drawer.current?.close()} />
    </dialog>
    <div className="min-w-0 flex-1">
      <header className="sticky top-0 z-20 flex flex-wrap items-center gap-x-2 gap-y-1 border-b bg-background/95 px-3 py-1.5 backdrop-blur-sm md:min-h-15 md:px-6">
        <Button aria-label="Open navigation" aria-haspopup="dialog" variant="ghost" size="icon" className="size-11 md:hidden" onClick={() => drawer.current?.showModal()}>
          <PanelLeft />
        </Button>
        <Link to="/" className="flex min-h-11 items-center md:hidden"><BrandLockup size="compact" /></Link>
        <span className="rounded-tag bg-accent-soft px-2 py-1 text-xs font-semibold text-accent-text">Demo</span>
        <span role="status" className="text-xs text-muted-foreground max-lg:order-last max-lg:w-full max-lg:pb-1 max-lg:pl-1">
          Sample data · Simulated agents{paused && <span className="font-medium text-foreground"> · Paused</span>}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button variant={paused ? "default" : "outline"} aria-label={pauseLabel} title={pauseLabel} className="min-h-9 max-sm:px-2" onClick={onPause}>
            {paused ? <Play /> : <CirclePause />}<span className="max-[370px]:hidden">{paused ? "Resume" : "Pause"}<span className="hidden sm:inline"> agents</span></span>
          </Button>
          <Button variant="ghost" aria-label="Reset demo" title="Reset demo" aria-haspopup="dialog" className="min-h-9 max-sm:px-2" onClick={() => reset.current?.showModal()}>
            <RotateCcw /><span className="hidden sm:inline">Reset demo</span>
          </Button>
        </div>
      </header>
      <main tabIndex={-1} ref={main} className="page-arrive mx-auto w-full max-w-[1168px] p-4 pb-10 outline-none md:p-6 md:pb-12">
        {children}
      </main>
    </div>
    <dialog ref={reset} aria-labelledby={title} className="fixed inset-0 m-auto w-[min(26rem,92vw)] rounded-panel border bg-card p-5 text-foreground shadow-xl backdrop:bg-black/40">
      <h2 id={title} className="text-lg font-semibold tracking-tight">Start this visit over?</h2>
      <p className="mt-2 text-sm text-muted-foreground">Resetting clears the decisions and progress in this tab.</p>
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={() => reset.current?.close()}>Cancel</Button>
        <Button onClick={() => { reset.current?.close(); onReset(); }}>Reset now</Button>
      </div>
    </dialog>
  </div>;
}
