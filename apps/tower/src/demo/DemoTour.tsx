import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Check, ChevronDown, Route, X } from 'lucide-react';
import { isPaletteShortcut } from '@/lib/palette-launch';
import { Button } from '@/components/ui/button';
import { useWork } from '@/hooks/useWork';
import wordmark from '../notice-wordmark.svg';
import { DemoProducts } from './DemoProducts';
import { Jump, useTrial } from './Trial';
import { TourTip } from './TourTip';

const visits = ['/', '/tasks/tn-map1?project=trailnotes.example', '/agents', '/tasks/pw-help?project=pinwell.example'];
const key = 'notice:demo:tour:1';
type Visit = 'new' | 'off' | number;

function restore(): Visit {
  try {
    const value = sessionStorage.getItem(key);
    if (value === 'off') return value;
    if (value && visits[Number(value)]) return Number(value);
  } catch { /* The guide can also run in memory. */ }
  return 'new';
}

export function clearTour() {
  try { sessionStorage.removeItem(key); } catch { /* No stored visit. */ }
}

export function DemoTour({ paused }: { paused: boolean }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { stage } = useTrial();
  const [visit, setVisit] = useState<Visit>(restore);
  const launch = useRef<HTMLButtonElement>(null);
  const [showIntro, setShowIntro] = useState(false);
  // The real links, browser history and the guide all use the same routes.
  const checking = pathname === '/tasks/tn-test' || pathname === '/tasks/tn-search';
  const step = checking ? 2 : visits.findIndex(path => path.split('?')[0] === pathname);
  const active = typeof visit === 'number' && step >= 0;
  // A shared link opens the requested page. Explain the scenario there if the visitor asks for a tour.
  const offer = visit === 'new' && (step === 0 || showIntro);
  useEffect(() => {
    if (active && visit !== step) setVisit(step);
    try { sessionStorage.setItem(key, String(active ? step : visit)); } catch { /* Tab storage is unavailable. */ }
  }, [active, visit, step]);

  if (paused || pathname === '/wall') return null;
  function go(index: number) {
    setVisit(index);
    if (index === 2 && step === 1 && typeof stage === 'number') {
      void navigate('/tasks/tn-test?project=trailnotes.example');
    } else if (index !== step) void navigate(visits[index]!);
  }
  function end() {
    setVisit('off');
    requestAnimationFrame(() => launch.current?.focus({ preventScroll: true }));
  }

  if (pathname === '/tasks/tn-test' && typeof stage === 'number' && (stage !== 28 || active)) {
    return <>
      {stage !== 28 && <Jump />}
      {active && <Button size="sm" variant="ghost" onClick={end}>End tour</Button>}
    </>;
  }
  if (active) return <Walkthrough checking={checking} step={step} end={end} go={go} />;
  const resume = typeof visit === 'number' && !(pathname === '/tasks/tn-button' && stage === 28);
  if (offer) return <Welcome start={() => go(0)} explore={end} />;
  return <Button ref={launch} size="sm" variant="outline" onClick={() => visit === 'new' ? setShowIntro(true) : go(resume ? visit : 0)}>
    <Route aria-hidden />{resume ? 'Resume tour' : 'Take a tour'}
  </Button>;
}

function Welcome({ start, explore }: { start: () => void; explore: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    // Focusing Start tour can scroll straight past the introduction on short screens.
    if (node.scrollHeight > node.clientHeight) {
      node.querySelector('h1')?.focus({ preventScroll: true });
      node.scrollTop = 0;
    }
    return () => node.close();
  }, []);

  return <dialog ref={dialog} aria-labelledby="demo-welcome" aria-describedby="demo-intro" onCancel={explore}
    onKeyDown={event => {
      if (isPaletteShortcut(event.nativeEvent)) event.preventDefault();
      event.stopPropagation();
    }}
    className="@container/intro fixed inset-0 m-auto max-h-[calc(100dvh-32px)] w-[min(46rem,calc(100vw-32px))] max-w-none overflow-auto overscroll-contain rounded-panel border bg-card p-[clamp(16px,5vw,2rem)] text-foreground shadow-pop backdrop:bg-black/55 backdrop:backdrop-blur-sm max-sm:p-[16px]">
    <h1 id="demo-welcome" tabIndex={-1} className="pr-[44px] text-2xl font-semibold tracking-tight outline-none @lg/intro:text-3xl">
      Welcome to <img src={wordmark} alt="Notice" className="inline-block h-[0.76em] w-auto align-[-0.015em] brightness-0 invert [.light_&]:invert-0" />
    </h1>
    <p id="demo-intro" className="mt-2 text-sm leading-relaxed text-secondary-foreground @lg/intro:text-base">
      In this demo, you’re the founder of two fictional products. You decide which changes the AI agents can make.
    </p>
    <DemoProducts />
    <p className="mb-3 text-xs text-muted-foreground">Sample data and simulated agents. Your choices stay in this tab.</p>
    <div className="flex flex-row-reverse flex-wrap justify-between gap-2 border-t pt-3 [&_button]:h-auto [&_button]:min-h-11 [&_button]:whitespace-normal @max-[18rem]/intro:[&_button]:w-full">
      <Button onClick={start} className="@lg/intro:px-5">Start tour <ArrowRight aria-hidden /></Button>
      <Button variant="ghost" onClick={explore}>Explore on my own</Button>
    </div>
    <Button onClick={explore} variant="ghost" size="icon" className="absolute right-[8px] top-[8px] size-[44px] @lg/intro:right-4 @lg/intro:top-4" aria-label="Close welcome"><X aria-hidden /></Button>
  </dialog>;
}

function Walkthrough({ step, end, go, checking }: { checking: boolean; step: number; end: () => void; go: (index: number) => void }) {
  const { data } = useWork({ watch: false });
  const devices = useLocation().pathname === '/tasks/tn-search';
  const trail = data?.projects.find(p => p.asset === 'trailnotes.example');
  const pinwell = data?.projects.find(p => p.asset === 'pinwell.example');
  const running = trail?.inProgress.some(t => t.id === 'tn-test');
  const held = trail?.deferred.some(t => t.id === 'tn-test');
  const answered = running || held || trail?.recentlyClosed.some(t => t.id === 'tn-test');
  const pinStarted = pinwell?.inProgress.some(t => t.id === 'pw-test');
  const pinHeld = pinwell?.deferred.some(t => t.id === 'pw-test');
  const decision = 'main [data-task-decision], main [data-task-choice]';
  const stops = [
    {
      target: answered ? 'main section[aria-labelledby="today-title"]' : 'main a[href^="/demo/tasks/tn-map1"]',
      title: answered ? 'What needs attention now' : 'Trail Notes needs a decision',
      text: answered ? 'Your Trail Notes answer is saved. “Next” takes you back to your choice for Bluff Trail.'
        : 'After a redesign, 60% of Bluff Trail guide readers opened the full map, down from 80%. “Next” opens the agent’s proposal.',
    },
    {
      target: decision,
      title: answered && !held && !running ? 'The test is complete' : running ? 'The map test is underway' : held ? 'The map test is on hold' : 'The Bluff Trail map test',
      text: answered ? 'Your choice is saved. The next step shows how it changed the agent’s work.'
        : 'Your answer starts the test or puts it on hold. “Next” leaves the decision open.',
    },
    {
      target: checking ? 'main [data-task-page] [data-task-field="Description"]' : held ? 'main li:has(> a[href^="/demo/tasks/tn-search"])' : 'main li:has(> a[href^="/demo/tasks/tn-test"])',
      title: devices ? 'Was the drop larger on phones?' : running ? 'Your agent started the test' : held ? 'Other work continues' : 'The test is waiting for you',
      text: devices ? 'The agent compares how often readers opened the full map before and after the redesign, separately for phones and computers.'
        : running ? 'The preview now sits above the directions. Over 28 days, the agent will check whether 66% of readers open the full map, up from 60%.'
        : held ? 'The preview stays below the directions. Your agent is checking whether map opens fell more on phones.'
        : 'Fewer hikers open the full map since the redesign. Your agent needs your decision before it can try putting the preview first.',
    },
    {
      target: decision,
      title: pinStarted ? 'The repair is underway' : pinHeld ? 'The repair is on hold' : 'Pinwell’s help link is broken',
      text: pinStarted ? 'The agent is replacing the link and checking that the new guide opens. You can follow the repair in Agents.'
        : pinHeld ? 'The link still leads to a missing page. The agent is checking that saved papers reach the library.'
        : 'Pinwell helps researchers save papers. Its welcome page links to a missing guide. Choose whether to replace that link.',
    },
  ];
  const stop = stops[step]!;
  const last = step === stops.length - 1;
  return <TourTip key={step} target={stop.target} end={end} description={
    <div aria-live="polite" aria-atomic="true">
      <h2 className="text-lg font-semibold tracking-tight">{stop.title}</h2>
      <p className="mt-1 text-sm leading-5 text-secondary-foreground">{stop.text}</p>
    </div>
  }>
    {(open, toggle) => <div className="flex flex-wrap items-center gap-1">
      <Button variant="ghost" size="sm" onClick={toggle} aria-expanded={open}
        aria-label={`${open ? 'Collapse' : 'Show'} tour tip, ${step + 1} of ${stops.length}`} className="mr-auto gap-1 text-xs text-accent-text max-[350px]:px-1">
        <Route aria-hidden className="max-[350px]:hidden" />{step + 1} of {stops.length}<ChevronDown aria-hidden className={open ? '' : 'rotate-180'} />
      </Button>
      {step > 0 && <Button size="sm" variant="ghost" onClick={() => go(step - 1)}><ArrowLeft aria-hidden />Back</Button>}
      <Button size="sm" onClick={() => last ? end() : go(step + 1)}>
        {last ? <>Finish<Check aria-hidden /></> : <>Next<ArrowRight aria-hidden /></>}
      </Button>
      <Button size="icon" variant="ghost" className="sm:size-8" onClick={end} aria-label="End tour" title="End tour (Esc)"><X aria-hidden /></Button>
    </div>}
  </TourTip>;
}
