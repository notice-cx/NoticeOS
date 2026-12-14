import { useEffect, useRef, useState, type ComponentProps } from "react";
import { ArrowRight, CheckCircle2, CirclePause, Play, RotateCcw } from "lucide-react";
import { dismissBootSplash } from "@/lib/boot-splash";
import { WeeklyReview } from "@/routes/home/WeeklyReview";
import { Button } from "@/components/ui/button";
import { TrailVisit } from "./TrailVisit";
import { PinwellVisit } from "./PinwellVisit";
import mark from "../notice-wordmark.svg";
import trail from "../trail.webp";
import pinwell from "../pinwell.webp";

type Trail = ComponentProps<typeof TrailVisit>["stage"];
type Pin = ComponentProps<typeof PinwellVisit>["step"];
type Product = { id: string; name: string; prefix: string };
const mapState = { ask: "Review the map", held: "On hold", running: "Test started", early: "Day 7 of 28", complete: "Goal missed" };
const linkState = { broken: "Broken help link", checking: "Checking the link", review: "Review the guide", fixed: "Link repaired", saved: "Paper saved" };
const routes = { "Trail Notes": "/demo/products/trail-notes", Pinwell: "/demo/products/pinwell", Portfolio: "/demo/products", Activity: "/demo/activity" };
type View = keyof typeof routes;
const views = Object.keys(routes) as View[];
const current = () => views.find(key => routes[key] === location.pathname) ?? "Trail Notes";
const key = "notice:demo:visit:1";
const initial = { trail: "ask" as Trail, pin: "broken" as Pin, paused: false };

function restore() {
  try {
    const visit = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (typeof visit?.trail === "string" && Object.hasOwn(mapState, visit.trail) &&
      typeof visit.pin === "string" && Object.hasOwn(linkState, visit.pin) && typeof visit.paused === "boolean")
      return { trail: visit.trail as Trail, pin: visit.pin as Pin, paused: visit.paused as boolean };
  } catch { /* Storage can be unavailable in a private window. */ }
  return initial;
}

export function Visit() {
  const [assets, setAssets] = useState<Product[]>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    dismissBootSplash();
    const abort = new AbortController();
    void fetch("/demo/data/public", { credentials: "omit", redirect: "error", cache: "no-store", signal: abort.signal })
      .then(async response => {
        if (!response.ok) throw Error();
        const data = await response.json();
        if (data.visitor !== true || !Array.isArray(data.assets) ||
          !["tn", "pw"].every(prefix => data.assets.some((p: Product) => p.prefix === prefix))) throw Error();
        setAssets(data.assets);
      }).catch(() => { if (!abort.signal.aborted) fail(true); });
    return () => abort.abort();
  }, []);
  if (!assets) return <main className="grid min-h-dvh place-content-center gap-4 p-6 text-center">
    {failed ? <><p role="alert">The demo couldn’t open.</p><Button onClick={() => location.reload()}>Try again</Button></> : <p role="status">Opening the demo…</p>}
  </main>;
  return <Workspace assets={assets}/>;
}

// The server owns the portfolio. Only the visitor's tab sees these choices.
function Workspace({ assets }: { assets: Product[] }) {
  const [visit] = useState(restore);
  const [stage, setStage] = useState(visit.trail);
  const [step, setStep] = useState(visit.pin);
  const [paused, pause] = useState(visit.paused);
  const [view, select] = useState(current);
  const [reset, confirm] = useState(false);
  const [generation, restart] = useState(0);
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    try { sessionStorage.setItem(key, JSON.stringify({ trail: stage, pin: step, paused })); } catch { /* Keep this visit in memory. */ }
  }, [stage, step, paused]);
  useEffect(() => {
    const back = () => { select(current()); confirm(false); };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);
  useEffect(() => {
    document.title = view + " · Demo · Notice";
    main.current?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [view, generation]);
  function go(to: View) {
    if (view !== to) history.pushState(null, "", routes[to]);
    select(to);
    confirm(false);
  }
  const stories = [
    { name: "Trail Notes", image: trail, status: mapState[stage], done: stage === "complete" },
    { name: "Pinwell", image: pinwell, status: paused && step === "checking" ? "Check paused" : linkState[step], done: step === "saved" },
  ] as const;
  const container = "mx-auto w-[92%] max-w-[1120px]";
  return <div className="min-h-dvh bg-background text-foreground [&_button:enabled]:cursor-pointer">
    <header className="border-b bg-card">
      <div className={container + " flex flex-wrap items-center gap-x-7 gap-y-1 pt-3 lg:py-3"}>
        <a href="/" aria-label="Notice home"><img alt="Notice" src={mark} className="w-20 brightness-0 invert sm:w-24 [.light_&]:invert-0"/></a>
        <span className="rounded-md bg-accent-soft px-2 py-1 text-xs font-semibold text-accent-text">Demo</span>
        <nav aria-label="Demo workspace" className="flex w-full items-center justify-between gap-1 max-lg:order-last lg:w-auto lg:gap-6">
          {views.map(name => <a key={name} href={routes[name]} aria-current={view === name ? "page" : undefined} onClick={e => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return;
            e.preventDefault(); go(name);
          }} className="inline-flex min-h-11 items-center border-b-2 border-transparent text-[13px] font-medium text-muted-foreground hover:text-foreground aria-[current=page]:border-primary aria-[current=page]:text-accent-text aria-[current=page]:font-semibold sm:text-sm">{name}</a>)}
        </nav>
        <div className="ml-auto flex items-center">
          <Button variant="ghost" aria-label={paused ? "Resume agents" : "Pause agents"} className="min-h-11 gap-2 px-2" onClick={() => pause(!paused)}>
            {paused ? <Play/> : <CirclePause/>}<span className="hidden sm:inline">{paused ? "Resume agents" : "Pause agents"}</span>
          </Button>
          <Button variant="ghost" className="size-11" aria-label="Reset demo" title="Reset demo" onClick={() => confirm(!reset)}><RotateCcw/></Button>
        </div>
      </div>
    </header>
    <main tabIndex={-1} ref={main} className={container + " pb-8 outline-none"}>
      <div className="flex flex-wrap items-center justify-between gap-3 py-5 text-sm text-muted-foreground">
        <span role="status">{paused ? "Agents paused" : "Sample data · Simulated agents"}</span>
        {reset ? <div className="flex flex-wrap items-center gap-2">
          Start this visit over?
          <Button onClick={() => { setStage("ask"); setStep("broken"); pause(false); restart(g => g + 1); go("Trail Notes"); }}>Reset now</Button>
          <Button variant="ghost" onClick={() => confirm(false)}>Cancel</Button>
        </div> : <span>{stories.filter(s => s.done).length} of 2 complete</span>}
      </div>
      <div key={generation}>
        <div hidden={view !== "Trail Notes"}><TrailVisit stage={stage} setStage={setStage} paused={paused} onNext={() => go("Pinwell")}/></div>
        <div hidden={view !== "Pinwell"}><PinwellVisit step={step} setStep={setStep} paused={paused} onNext={() => go("Trail Notes")}/></div>
        {(view === "Portfolio" || view === "Activity") && <section className="mx-auto max-w-3xl">
          <h1 className="mb-5 text-3xl font-semibold tracking-tight">{view === "Portfolio" ? `${assets.length} products` : "Agent activity"}</h1>
          {stories.map(story => <button key={story.name} onClick={() => go(story.name)} className="flex w-full items-center gap-4 border-b py-4 text-left hover:text-accent-text">
            <img alt="" src={story.image} className="h-16 w-20 rounded-lg object-cover"/>
            <span className="flex-1 font-semibold">{story.name}<span className="block text-sm font-normal text-muted-foreground">{story.status}</span></span>
            {story.done && <CheckCircle2 className="text-muted-foreground"/>}<ArrowRight size={18}/>
          </button>)}
          {view === "Portfolio" && assets.filter(a => !["tn","pw"].includes(a.prefix)).map(a =>
            <div key={a.id} className="flex items-center justify-between gap-2 border-b py-4 text-sm"><strong>{a.name}</strong><span className="text-muted-foreground">No decisions</span></div>)}
        </section>}
        <div hidden={view !== "Activity"} className="mx-auto mt-6 max-w-3xl">
          <WeeklyReview nowMs={Date.now()} ideas={[
            { id: "routes", product: "Trail Notes", title: "Check where hikers leave", reason: "Find the routes that lost visits.", revisit: "Revisit if fewer hikers finish a route." },
            { id: "papers", product: "Pinwell", title: "Find searches with no results", reason: "Learn which papers people can’t find.", revisit: "Revisit if searches keep failing." },
          ]} results={[
            ...(stage === "complete" ? [{ id: "visits", product: "Trail Notes", verdict: "missed" as const, detail: "6,240 visits against a goal of 6,600." }] : []),
            { id: "signup", product: "Pinwell", verdict: "pending", detail: "The signup test has three weeks left." },
          ]}/>
        </div>
      </div>
    </main>
  </div>;
}
