import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Check, Route, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useWork } from '@/hooks/useWork';
import { ProductCover } from '@/components/ProductCover';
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
  const [visit, setVisit] = useState<Visit>(restore);
  const launch = useRef<HTMLButtonElement>(null);
  // The real links, browser history and the guide all use the same routes.
  const checking = pathname === '/tasks/tn-test' || pathname === '/tasks/tn-search';
  const step = checking ? 2 : visits.findIndex(path => path.split('?')[0] === pathname);
  const active = typeof visit === 'number' && step >= 0;
  const offer = visit === 'new' && step === 0;
  useEffect(() => {
    if (active && visit !== step) setVisit(step);
    try { sessionStorage.setItem(key, String(active ? step : visit)); } catch { /* Tab storage is unavailable. */ }
  }, [active, visit, step]);

  if (paused || pathname === '/wall') return null;
  function go(index: number) {
    setVisit(index);
    if (index !== step) void navigate(visits[index]!);
  }
  function end() {
    setVisit('off');
    requestAnimationFrame(() => launch.current?.focus({ preventScroll: true }));
  }

  if (active) return <Walkthrough checking={checking} step={step} end={end} go={go} />;
  const resume = typeof visit === 'number';
  if (offer) return <Welcome start={() => go(0)} explore={end} />;
  return <Button ref={launch} size="sm" variant="outline" onClick={() => go(resume ? visit : 0)}>
    <Route aria-hidden />{resume ? 'Resume tour' : 'Take a tour'}
  </Button>;
}

function Welcome({ start, explore }: { start: () => void; explore: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);

  return <dialog ref={dialog} aria-labelledby="demo-welcome" aria-describedby="demo-intro" onCancel={explore}
    className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[min(39rem,calc(100vw-2rem))] max-w-none overflow-auto overscroll-contain rounded-panel border bg-card p-4 min-[360px]:p-5 text-foreground shadow-pop backdrop:bg-black/55 backdrop:backdrop-blur-sm sm:p-8">
    <h1 id="demo-welcome" className="pr-7 text-2xl font-semibold tracking-tight sm:text-3xl">Welcome to Notice</h1>
    <p id="demo-intro" className="mt-2 text-sm leading-relaxed text-secondary-foreground sm:text-base">
      Run two products with AI agents. See how a decision changes their work in four steps.
    </p>
    <div className="my-4 grid gap-3 sm:my-6 sm:grid-cols-2 sm:gap-4">
      {([
        ['trailnotes.example', 'Trail Notes', 'A hiking guide lost visitors. Should the map come first?'],
        ['pinwell.example', 'Pinwell', 'A research library has a broken link. Should the agent fix it?'],
      ] as const).map(([id, name, summary]) => <div key={id} className="grid grid-cols-[5rem_1fr] items-center gap-3 sm:block">
        <ProductCover id={id} name={name} className="h-full rounded-control sm:h-32 sm:rounded-panel" />
        <div className="sm:mt-3">
          <h2 className="text-base font-semibold tracking-tight">{name}</h2>
          <p className="mt-1 text-sm leading-5 text-secondary-foreground">{summary}</p>
        </div>
      </div>)}
    </div>
    <p className="mb-3 text-xs text-muted-foreground">Sample data and simulated agents. Your choices stay in this tab.</p>
    <div className="flex flex-col gap-2 border-t pt-4 sm:flex-row-reverse sm:justify-between">
      <Button onClick={start} className="sm:h-11 sm:px-5">Start tour <ArrowRight aria-hidden /></Button>
      <Button variant="ghost" onClick={explore} className="sm:h-11">Explore on my own</Button>
    </div>
    <Button onClick={explore} variant="ghost" size="icon" className="absolute right-2 top-2 sm:right-4 sm:top-4" aria-label="Close welcome"><X aria-hidden /></Button>
  </dialog>;
}

function Walkthrough({ step, end, go, checking }: { checking: boolean; step: number; end: () => void; go: (index: number) => void }) {
  const { data } = useWork({ watch: false });
  const trail = data?.projects.find(p => p.asset === 'trailnotes.example');
  const pinwell = data?.projects.find(p => p.asset === 'pinwell.example');
  const running = trail?.inProgress.some(t => t.id === 'tn-test');
  const held = trail?.deferred.some(t => t.id === 'tn-test');
  const answered = running || held;
  const pinStarted = pinwell?.inProgress.some(t => t.id === 'pw-test');
  const pinHeld = pinwell?.deferred.some(t => t.id === 'pw-test');
  const decision = 'main [data-task-decision], main [data-task-choice]';
  const stops = [
    {
      target: answered ? 'main h1' : 'main a[href^="/demo/tasks/tn-map1"]',
      title: answered ? 'Revisit your decision' : 'Start with what needs you',
      text: answered ? 'Home moves on once you answer. Select Next to revisit your Trail Notes decision.'
        : 'Visits to Bluff Trail fell by a quarter. Select Review decision to see what your agent suggests.',
    },
    {
      target: decision,
      title: running ? 'The map test is underway' : held ? 'The map test is on hold' : 'Should the map come first?',
      text: answered ? 'Select Next to see how your answer changed the work in Agents.'
        : 'Pick an option and press Answer to start or hold the test. To look around without deciding, select Next.',
    },
    {
      target: checking ? 'main h1' : held ? 'main li:has(> a[href^="/demo/tasks/tn-search"])' : 'main li:has(> a[href^="/demo/tasks/tn-test"])',
      title: running ? 'Your agent started the test' : held ? 'Other work continues' : 'The test is waiting for you',
      text: running ? 'The agent is testing the map above the directions. After 28 days, check whether visits reach 6,600.'
        : held ? 'The map stays below the directions. Your agent is still checking which searches lost visitors.'
        : 'Your agent can investigate the drop, but the map test needs your answer. Go back to decide or continue to Pinwell.',
    },
    {
      target: decision,
      title: pinStarted ? 'The repair is underway' : pinHeld ? 'The repair is on hold' : 'Try a decision for Pinwell',
      text: pinStarted || pinHeld ? 'Check Agents to see what’s running. Return to Home for the next decision.'
        : 'New readers are hitting a broken link. Choose whether to replace it, then check Agents to see what changed.',
    },
  ];
  const stop = stops[step]!;
  const last = step === stops.length - 1;
  return <TourTip key={step} target={stop.target} end={end}>
    <div className="flex items-center justify-between gap-3">
      <span className="flex items-center gap-2 text-xs font-semibold text-accent-text">
        <Route size={16} aria-hidden />Demo tour · {step + 1} of {stops.length}
      </span>
      <Button size="icon" variant="ghost" className="-mr-2 sm:size-8" onClick={end} aria-label="End tour" title="End tour (Esc)"><X aria-hidden /></Button>
    </div>
    <div aria-live="polite" aria-atomic="true">
      <h2 className="text-lg font-semibold tracking-tight">{stop.title}</h2>
      <p className="mt-1 text-sm leading-5 text-secondary-foreground">{stop.text}</p>
    </div>
    <div className="mt-3 flex items-center gap-1">
      {step > 0 && <Button size="sm" variant="ghost" onClick={() => go(step - 1)}><ArrowLeft aria-hidden />Back</Button>}
      <div aria-hidden className="ml-auto mr-2 flex gap-1">
        {stops.map((_, index) => <span key={index} className={index === step ? 'h-1.5 w-4 rounded-full bg-accent-text' : 'size-1.5 rounded-full bg-muted-foreground/30'} />)}
      </div>
      <Button size="sm" onClick={() => last ? end() : go(step + 1)}>
        {last ? <>Finish<Check aria-hidden /></> : <>Next<ArrowRight aria-hidden /></>}
      </Button>
    </div>
  </TourTip>;
}
