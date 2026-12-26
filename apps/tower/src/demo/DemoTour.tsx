import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Check, ChevronDown, Route, X } from 'lucide-react';
import { isPaletteShortcut } from '@/lib/palette-launch';
import { Button } from '@/components/ui/button';
import { useWork } from '@/hooks/useWork';
import wordmark from '../notice-wordmark.svg';
import { DemoProducts } from './DemoProducts';
import { Jump, useTrial } from './Trial';
import { buttonTest, mapDecision, mapTest, reading, type Stage } from './trail-test';
import { TourTip } from './TourTip';

const visits = {
  home: '/',
  decision: '/tasks/tn-map1?project=trailnotes.example',
  agents: '/agents',
  pinwell: '/tasks/pw-help?project=pinwell.example',
  test: '/tasks/tn-test?project=trailnotes.example',
};
type Stop = keyof typeof visits;
const standard: Stop[] = ['home', 'decision', 'agents', 'pinwell'];
const withTest: Stop[] = ['home', 'decision', 'test', 'agents', 'pinwell'];
const key = 'notice:demo:tour:1';
type Visit = 'new' | 'off' | Stop;

function restore(): Visit {
  try {
    const value = sessionStorage.getItem(key);
    if (value === 'off') return value;
    if (value) return withTest.find(stop => stop === value) ?? standard[Number(value)] ?? 'new';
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
  const steps = typeof stage === 'number' ? withTest : standard;
  const checking = pathname === '/tasks/tn-search' || (pathname === '/tasks/tn-test' && steps === standard);
  const step = checking ? 'agents' : steps.find(stop => visits[stop].split('?')[0] === pathname);
  const resume = visit !== 'new' && visit !== 'off';
  const active = resume && step !== undefined;
  // A shared link opens the requested page. Explain the scenario there if the visitor asks for a tour.
  const offer = visit === 'new' && (step === 'home' || showIntro);
  useEffect(() => {
    if (active && visit !== step) setVisit(step);
    try { sessionStorage.setItem(key, String(active ? step : visit)); } catch { /* Tab storage is unavailable. */ }
  }, [active, visit, step]);

  if (paused || pathname === '/wall') return null;
  function go(stop: Stop) {
    setVisit(stop);
    if (stop !== step) void navigate(visits[stop]);
  }
  function end() {
    setVisit('off');
    requestAnimationFrame(() => launch.current?.focus({ preventScroll: true }));
  }

  if (active) return <Walkthrough checking={checking} stage={stage} steps={steps} stop={step} end={end} go={go} />;
  if (offer) return <Welcome start={() => go('home')} explore={end} />;
  const jump = pathname === '/tasks/tn-test' && (stage === 0 || stage === 7);
  const label = resume ? 'Resume tour' : 'Take a tour';
  return <>
    {jump && <Jump />}
    <Button ref={launch} size="sm" variant="outline" title={label} className={jump ? 'max-sm:size-11 max-sm:px-0' : undefined}
      onClick={() => visit === 'new' ? setShowIntro(true) : go(resume ? visit : 'home')}>
      <Route aria-hidden /><span className={jump ? 'max-sm:sr-only' : undefined}>{label}</span>
    </Button>
  </>;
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

function Walkthrough({ stop, steps, stage, end, go, checking }: {
  checking: boolean; stop: Stop; steps: Stop[]; stage: Stage; end: () => void; go: (stop: Stop) => void;
}) {
  const { data } = useWork({ watch: false });
  const devices = useLocation().pathname === '/tasks/tn-search';
  const trail = data?.projects.find(p => p.asset === 'trailnotes.example');
  const pinwell = data?.projects.find(p => p.asset === 'pinwell.example');
  const running = stage === 0 || stage === 7;
  const held = stage === 'held';
  // The work can be closed independently of the question that authorized it.
  const closed = trail?.recentlyClosed.find(t => t.id === mapDecision);
  const assigned = (id: string) => trail?.inProgress.some(t => t.id === id) || trail?.blocked?.some(t => t.id === id);
  const assignment = [buttonTest, mapTest, 'tn-search'].find(assigned);
  const pinStarted = pinwell?.inProgress.some(t => t.id === 'pw-test');
  const pinHeld = pinwell?.deferred.some(t => t.id === 'pw-test');
  const decision = 'main [data-task-decision], main [data-task-choice]';
  const stops = {
    home: {
      target: closed ? 'main section[aria-labelledby="today-title"]' : 'main a[href^="/demo/tasks/tn-map1"]',
      title: closed ? 'What needs attention now' : 'Trail Notes needs a decision',
      text: closed?.choice ? 'Your Trail Notes answer is saved. “Next” takes you back to your choice for Bluff Trail.'
        : closed ? 'The Trail Notes decision is closed. “Next” takes you back to the question.'
        : 'After a redesign, 60% of Bluff Trail guide readers opened the full map, down from 80%. “Next” opens the agent’s proposal.',
    },
    decision: {
      target: closed && !closed.choice ? 'main [data-task-page] header h1' : decision,
      title: !closed ? 'The Bluff Trail map decision' : stage === 'stopped' ? 'The test was closed'
        : stage === 28 ? 'The test is complete' : running ? 'The map test is underway' : 'The map test is on hold',
      text: stage === 'stopped' ? (closed ? 'The decision and the test are both closed. “Next” shows current work.'
        : 'The test task was closed before you answered. You can still record your choice here.')
        : closed?.choice ? 'Your choice is saved. The next step shows how it changed the agent’s work.'
        : closed ? 'The decision is closed. “Next” shows what your agents are working on.'
        : 'Your answer starts the test or puts it on hold. “Next” leaves the decision open.',
    },
    test: {
      target: `main [data-stage="day${stage}"]`,
      title: stage === 28 ? 'The 28-day result' : stage === 7 ? 'One week in' : 'The map now comes first',
      text: stage === 28 ? 'Open the recommendation to compare the small link with a larger button. “Next” shows the agent’s work.'
        : stage === 7 ? 'One week is too soon to decide. Jump to day 28 to see how the result compares with the 66% goal.'
        : 'Check the updated guide, then jump to day 7 to see how many readers opened the full map.',
    },
    agents: {
      target: checking ? 'main [data-task-page] [data-task-field="Description"]'
        : assignment ? `main li:has(> a[href^="/demo/tasks/${assignment}"])` : 'main section[aria-label="Connected agents"]',
      title: devices ? 'Was the drop larger on phones?' : stage === 28 ? 'The map test is complete'
        : stage === 'stopped' ? 'The test was closed' : running ? 'Your agent started the test' : held ? 'Other work continues' : 'The test is waiting for you',
      text: devices ? 'The agent compares how often readers opened the full map before and after the redesign, separately for phones and computers.'
        : stage === 28 ? `${reading(28).openPct}% of readers opened the full map. Notice suggested testing a larger button on phones.`
        : stage === 'stopped' ? 'The map test is no longer active. You can still check what your agents are working on.'
        : running ? 'The preview now sits above the directions. Over 28 days, the agent will check whether 66% of readers open the full map, up from 60%.'
        : held ? 'The preview stays below the directions. Your agent is checking whether map opens fell more on phones.'
        : 'Fewer hikers open the full map since the redesign. Your agent needs your decision before it can try putting the preview first.',
    },
    pinwell: {
      target: decision,
      title: pinStarted ? 'The repair is underway' : pinHeld ? 'The repair is on hold' : 'Pinwell’s help link is broken',
      text: pinStarted ? 'The agent is replacing the link and checking that the new guide opens. You can follow the repair in Agents.'
        : pinHeld ? 'The link still leads to a missing page. The agent is checking that saved papers reach the library.'
        : 'Pinwell helps researchers save papers. Its welcome page links to a missing guide. Choose whether to replace that link.',
    },
  };
  const step = steps.indexOf(stop);
  const last = step === steps.length - 1;
  return <TourTip key={stop} target={stops[stop].target} end={end} description={
    <div aria-live="polite" aria-atomic="true">
      <h2 className="text-lg font-semibold tracking-tight">{stops[stop].title}</h2>
      <p className="mt-1 text-sm leading-5 text-secondary-foreground">{stops[stop].text}</p>
    </div>
  }>
    {(open, toggle) => <div className="flex flex-wrap items-center gap-1">
      {stop === 'test' && running && <div className="flex w-full justify-center py-1"><Jump /></div>}
      <Button variant="ghost" size="sm" onClick={toggle} aria-expanded={open}
        aria-label={`${open ? 'Collapse' : 'Show'} tour tip, ${step + 1} of ${steps.length}`} className="mr-auto gap-1 text-xs text-accent-text max-[350px]:px-1">
        <Route aria-hidden className="max-[350px]:hidden" />{step + 1} of {steps.length}<ChevronDown aria-hidden className={open ? '' : 'rotate-180'} />
      </Button>
      {step > 0 && <Button size="sm" variant="ghost" onClick={() => go(steps[step - 1]!)}><ArrowLeft aria-hidden />Back</Button>}
      <Button size="sm" onClick={() => last ? end() : go(steps[step + 1]!)}>
        {last ? <>Finish<Check aria-hidden /></> : <>Next<ArrowRight aria-hidden /></>}
      </Button>
      <Button size="icon" variant="ghost" className="sm:size-8" onClick={end} aria-label="End tour" title="End tour (Esc)"><X aria-hidden /></Button>
    </div>}
  </TourTip>;
}
