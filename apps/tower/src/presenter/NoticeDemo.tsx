import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, ArrowUpRight, Check, ChevronRight, CirclePause, Clock3, Play, RotateCcw } from "lucide-react";
import type { PortfolioInput } from "@noticeos/contract/portfolio-selection";
import { Button } from "@/components/ui/button";
import { GoalResult } from "@/components/GoalResult";
import { WeeklyReview } from "@/routes/home/WeeklyReview";
import { dismissBootSplash } from "@/lib/boot-splash";
import trail from "../trail.webp";
import pinwell from "../pinwell.webp";

type Product = { id: string; name: string; prefix: string };
type Snapshot = {
  visit: string; example: { scenario: string; summary: string; next: string } | null;
  revision: string; assets: Product[];
  stage: "ask" | "held" | "running" | "early" | "complete";
  result: null | { total: number; readers: number; openPct: number; days: number; change: number; goalPct: number; target: number; verdict: "early" | "met" | "missed" };
  fixed: boolean; allowed: boolean; paused: boolean; pinwellPaused: boolean;
  pinwellTask: string | null; trailTask: string | null; model: string | null;
  reviewFirst: boolean; suggestion: "capture" | null; attempts: number;
  lastRun: { milliseconds: number; usage: { input: number; output: number } | null } | null;
  working: string | null; issue: string | null; receipt: unknown;
};
type Work = { id: string; title: string; description: string; status: string; acceptance: string; comments: string[] };
type Screen = "today" | "products" | "activity" | "trail" | "pinwell";
const prefix = "/demo/data/p/";
const isPresenter = /^\/demo\/present(?:\/|$)/u.test(location.pathname);
const base = "/demo/present";
const paths = { today: "", products: "/products", activity: "/activity", trail: "/products/trail-notes", pinwell: "/products/pinwell" };
function screen(): Screen {
  return (Object.keys(paths) as Screen[]).find(key => base + paths[key] === location.pathname) ?? "today";
}
const read = async (path: string, init?: RequestInit) => {
  const result = await fetch(path, { ...init, cache: "no-store", redirect: "error" });
  if (!result.ok) throw new Error(result.status === 409 ? "This decision changed. Review the latest version." :
    result.status === 403 ? "Open the private presenter link from the launcher." : "Demo unavailable. Try again.");
  return result.json();
};
const ideas = [
  { id: "routes", name: "Trail Notes", title: "Compare map opens on phones and computers",
    evidence: "Check whether the drop in map opens was larger on phones." },
  { id: "search", name: "Pinwell", title: "Find searches that return no papers",
    evidence: "Check what researchers are trying to find without changing the signup test." },
];
const compareIdeas = (nowMs: number): PortfolioInput => ({ nowMs, operatorRateUsdPerMin: 1, products: ideas.map(({ id, name, title, evidence }) => ({
  productId: id, name, read: true, monitorOnly: false, goal: name, tasks: [], underway: [], setAside: [], measuring: null, parkedUntil: null, revenueUsd: null,
  suggestions: [{ concern: "improvement", window: null, closedAt: null, usdPerMonth: null, work: { source: { kind: "finding", key: id }, mode: "prepare",
    title, evidence, why: "", success: "", stop: "", task: null, mayPublish: false } }],
})) });
const number = (value: number) => value.toLocaleString("en-US");

function Handoff({ id, revision }: { id: string; revision: string }) {
  const [task, setTask] = useState<Work>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    const c = new AbortController();
    void read(prefix + "task/" + id, { signal: c.signal }).then((work: Work) => {
      if (!c.signal.aborted) { setTask(work); fail(false); }
    }).catch(() => { if (!c.signal.aborted) fail(true); });
    return () => c.abort();
  }, [id, revision]);
  return <details className="nd-record">
    <summary>Ntasks · {id} <span>{failed ? "Unavailable" : task?.status === "closed" ? "Complete" : "View task"}</span></summary>
    {failed ? <p>Couldn’t read this task. Reload to try again.</p> : task?.id === id ? <>
      <h3>{task.title}</h3><p>{task.description}</p><p>{task.acceptance}</p>
      {task.comments.map((c, i) => <p key={i}>{c}</p>)}
    </> : <p>Opening Ntasks…</p>}
  </details>;
}

function PageLink({ path, children }: { path: string; children: ReactNode }) {
  return <a target="_blank" rel="noreferrer" href={prefix + "example/" + path}>{children}<ArrowUpRight size={15} /></a>;
}

export function NoticeDemo() {
  const [s, set] = useState<Snapshot>();
  const [view, show] = useState<Screen>(screen);
  const [pending, wait] = useState(false);
  const [readError, warnRead] = useState("");
  const [error, warn] = useState("");
  const [reset, confirm] = useState(false);
  const serial = useRef(0);
  const load = useCallback(async () => {
    const n = ++serial.current;
    try {
      const data = await read(prefix + "state");
      if (n === serial.current) { set(data); warnRead(""); }
    } catch (cause) { if (n === serial.current && cause instanceof Error) warnRead(cause.message); }
  }, []);
  useEffect(() => {
    document.title = ({ today: "Today", trail: "Trail Notes", pinwell: "Pinwell", products: "Products", activity: "Activity" })[view] + " · Notice";
  }, [view]);
  useEffect(() => {
    const back = () => { confirm(false); show(screen()); };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);
  useEffect(() => {
    dismissBootSplash();
    const key = new URLSearchParams(location.hash.slice(1)).get("key");
    if (key && isPresenter) {
      history.replaceState(null, "", location.pathname);
      void read(prefix + "session", { method: "POST", headers: { "x-notice-demo": key } }).then(load).catch(e => warn(e.message));
    } else void load();
    const refresh = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [load]);
  useEffect(() => {
    if (!s?.working || pending) return;
    let ended = false;
    let tick: number;
    async function refreshWork() {
      await load();
      if (!ended) tick = window.setTimeout(refreshWork, 600);
    }
    tick = window.setTimeout(refreshWork, 600);
    return () => { ended = true; clearTimeout(tick); };
  }, [load, pending, s?.working]);
  function go(to: Screen) {
    if (screen() !== to) history.pushState(null, "", base + paths[to]);
    confirm(false); show(to);
    window.scrollTo({ top: 0 });
  }
  async function act(command: string) {
    if (pending || !s) return;
    ++serial.current;
    wait(true); warn("");
    try {
      const data = await read(prefix + "act", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ command, revision: s.revision }) });
      ++serial.current;
      set(data); warnRead("");
      if (command === "reset") go("today");
    } catch (cause) {
      warn(cause instanceof Error ? cause.message : "Action failed.");
      await load();
    } finally { wait(false); }
  }
  const message = (readError || error) && <p className="nd-error" role="alert">{readError || error} <a href={location.pathname}>Reload</a></p>;
  if (!s) return <main className="nd">{message || <p>Opening Notice…</p>}</main>;
  const { stage, result, working, paused, fixed, pinwellPaused } = s;
  const disabled = !!working || pending || !!s.receipt;
  const button = (command: string, label: string, secondary = false, blocked = disabled) =>
    <Button variant={secondary ? "outline" : "default"} disabled={blocked} onClick={() => void act(command)}>{label}</Button>;
  const here = view === "trail" || view === "pinwell";
  const outcome = stage === "complete";
  const comparison = outcome && result ? { actualPct: result.change, goalPct: result.goalPct } : undefined;
  const under = result?.verdict === "missed";
  const ask = stage === "ask";
  const first = ask ? "Move the map preview above the directions?" : stage === "held" ? "The map change is on hold" :
    stage === "running" ? "The map preview is above the directions" : stage === "early" ? "More readers are opening the map. Give it three more weeks." :
    <>Map opens after 28 days {comparison && <span className="mt-2 block"><GoalResult comparison={comparison} /></span>}</>;
  const why = ask ? "Hikers scroll past the directions to reach the preview. Put it first for 28 days to see if 66% of readers open the full map, up from 60%." :
    stage === "held" ? "Hikers still see directions first. No change has been made." :
    stage === "running" ? "Readers can tap the preview to open the full map. Notice will check how many do after one week and again after four weeks." :
    stage === "early" ? "In the first week, " + number(result!.total) + " of " + number(result!.readers) + " readers opened the full map (" + result!.openPct + "%). It’s too early to judge." :
    number(result!.total) + " of " + number(result!.readers) + " readers opened the full map (" + result!.openPct + "%). " + (under ?
      "That’s " + number(result!.target - result!.total) + " short of the goal. Compare map opens on phones and computers." :
      "Compare similar guides before expanding. Other changes may have contributed.");
  const controls = !isPresenter ? null : ask ? <>
    {button("approve", "Approve 28-day test", false, disabled || paused)}
    {button("hold", "Hold off", true)}
  </> : stage === "held" ? button("reconsider", "Review again", true) : outcome ? null :
    button(stage === "running" ? "week" : "finish", stage === "running" ? "Load day 7" : "Load day 28", false, disabled || paused);
  const trailWork = s.trailTask && <Handoff id={s.trailTask} revision={s.revision} />;
  const pinWork = s.pinwellTask && <Handoff id={s.pinwellTask} revision={s.revision} />;
  const links = isPresenter && <div className="nd-actions">
    <PageLink path="trail">Open Trail Notes</PageLink>
    {stage !== "ask" && stage !== "held" && <PageLink path="trail-before">Previous layout</PageLink>}
  </div>;
  const story = <section className="nd-story">
    <img src={trail} alt="" />
    <div className="nd-story-copy">
      <div className="nd-mark"><span>{ask ? "Your decision" : stage === "held" ? "On hold" : outcome ? "28-day result" : stage === "early" ? "Day 7" : "Test started"}</span> Trail Notes</div>
      <h2>{first}</h2><p>{why}</p>
      {result && <p>Sample data · Day {result.days} of 28</p>}
      <div className="nd-actions">{controls}
        {view !== "trail" && <button onClick={() => go("trail")}>{ask ? "See why" : "View details"}<ChevronRight /></button>}
      </div>
      {working === "approve" && <p role="status">Creating the task and checking the trail page…</p>}
    </div>
  </section>;
  const pinStatus = fixed ? "Help link fixed" : pinwellPaused ? "Repair paused" : s.suggestion ? "Ready for review" :
    working === "repair" ? (s.reviewFirst ? "Checking the guide" : "Repairing help link") : s.pinwellTask ? "Repair on hold" : "Watching signups";
  const intervention = <>
    {s.allowed && button("reviewFirst", "Show me first", true, pending || paused || pinwellPaused)}
    {s.allowed && button("revoke", "Withdraw permission", true, pending)}
    {!fixed && button(pinwellPaused ? "resumePinwell" : "pausePinwell", pinwellPaused ? "Resume Pinwell" : "Pause Pinwell", true, pending)}
  </>;
  const progress = working === "repair" && <p role="status">
    {s.receipt ? "Recording the result in Ntasks…" : paused || pinwellPaused || (!s.allowed && !s.reviewFirst) ?
      "Stopping the repair…" : s.reviewFirst ? "Checking the guides. The page will stay unchanged." : "The agent is checking the available guides…"}
  </p>;
  const repair = <section className="nd-repair">
    <div className="nd-mark"><span>{fixed ? "Verified" : "Help center"}</span> Pinwell</div>
    <h2>{fixed ? "The browser guide opens again" : s.suggestion ? "Use “Save from the web”?" : "Fix a broken help link?"}</h2>
    <p>{fixed ? "The agent replaced the missing link and opened the correct guide. The signup test stayed untouched." :
      s.suggestion ? "The agent opened the guide and checked the instructions. The original link is still in place." :
      "Researchers get a missing page when they try to learn how to save a paper. Allow the agent to change this link once. The signup form stays as it is."}</p>
    {isPresenter && <>
      <div className="nd-actions">
        {!fixed && !s.model && <span>Local agent unavailable. No repair can run.</span>}
        {!fixed && s.model && !working && <>
          {button("repair", s.suggestion ? "Use this guide" : "Allow one repair", false, disabled || paused || pinwellPaused)}
          {s.suggestion ? <PageLink path="guide/capture">Preview guide</PageLink> :
            button("inspect", "Check first", true, disabled || paused || pinwellPaused)}
        </>}
        {intervention}
      </div>
      {progress}
      <div className="nd-actions"><PageLink path="pinwell">Open Pinwell help</PageLink>
        {fixed && <PageLink path="pinwell-before">Original broken link</PageLink>}
      </div>
      {pinWork}
    </>}
  </section>;
  const portfolio = [
    { to: "trail", photo: trail, name: "Trail Notes", note: "Hiking routes",
      status: ask ? "Needs your decision" : stage === "held" ? "On hold" : outcome ? "Result ready" : "Measuring map opens" },
    { to: "pinwell", photo: pinwell, name: "Pinwell", note: "Research library",
      status: pinStatus },
  ] as const;
  const rows = portfolio.map(({to, name, note, photo, status}) =>
    <button className="nd-row" key={to} aria-label={name + " · " + status} onClick={() => go(to)}>
      <img src={photo} alt="" /><span><strong>{name}</strong><small>{note}</small></span>
      <span className="nd-status">{status}</span><ChevronRight size={18} />
    </button>);
  const waiting = <section className="nd-story"><img src={pinwell} alt="" />
    <div className="nd-story-copy">
      <div className="nd-mark"><Clock3 size={16}/> Watching signups</div>
      <h2>Give the shorter signup form more time</h2>
      <p>Researchers have used the new form for just one week. Changing it again now would make the result harder to interpret. Notice will check after four weeks.</p>
    </div>
  </section>;
  const tabs = [["today", "Today"], ["products", "Products"], ["activity", "Activity"]] as const;
  return <div className="nd">
    <header><div className="nd-bar">
      <button className="nd-logo" aria-label="Notice home" onClick={() => go("today")} />
      <nav aria-label="Workspace">{tabs.map(([key, name]) =>
        <button key={key} aria-current={(here ? "products" : view) === key ? "page" : undefined} onClick={() => go(key)}>{name}</button>)}
      </nav>
      <span className="nd-flag">{isPresenter ? "Demo · Presenter" : "Demo · Read only"}</span>
    </div></header>
    <main>
      <div className="nd-title">
        <h1>{here ? <><button onClick={() => go("products")} aria-label="Back to products"><ArrowLeft /></button>
          {view === "trail" ? "Trail Notes" : "Pinwell"}</> : tabs.find(([key]) => key === view)?.[1]}</h1>
        {isPresenter && <button className="nd-pause" disabled={pending} onClick={() => void act(paused ? "resume" : "pause")}>
          {paused ? <Play size={16}/> : <CirclePause size={16}/>}{paused ? "Resume agents" : "Pause agents"}</button>}
      </div>
      {message}
      {paused && <p className="nd-error" role="status">{working ? "Pause requested. Finishing the current step." : "Agents are paused. Resume to allow new work."}</p>}
      {s.issue && <div className="nd-error" role="status">{s.issue} {!!s.receipt && button("sync", "Retry Ntasks", true, !!working || paused || pending)}</div>}
      {view === "today" && <>
        {story}
        <h3>Your products</h3>{rows}
        <button className="nd-all" onClick={() => go("products")}>All {s.assets.length} products <ArrowRight size={16}/></button>
      </>}
      <div className="mt-6" hidden={view !== "today"}>
        <WeeklyReview key={s.visit} nowMs={Date.now()} readOnly={!isPresenter} ready products={ideas} compared={compareIdeas(Date.now())} results={[
          ...(result ? [{ id: "visits", product: "Trail Notes", verdict: result.verdict === "early" ? "pending" as const : result.verdict,
            detail: number(result.total) + " readers opened the full map (" + result.openPct + "%) after " + result.days + " days.", goalComparison: comparison }] : []),
          { id: "signup", product: "Pinwell", verdict: "pending", detail: "One week of signup data is in." },
        ]} />
      </div>
      {view === "products" && <>{rows}{s.assets.filter(a => !["pw","tn"].includes(a.prefix)).map(a =>
        <div key={a.id} className="nd-row"><span className="nd-initial">{a.name[0]}</span><strong>{a.name}</strong><span className="nd-status">No decisions</span></div>)}</>}
      {view === "trail" && <>
        {story}
        <section className="nd-repair">
          {ask || stage === "held" ? <>
            <h3>Why the map?</h3>
            <p>Hikers tap the preview in the Bluff Trail guide to open the full map. Of 10,000 readers in each 28-day period, 8,000 opened it before the redesign and 6,000 after.</p>
            <p>Moving the preview above the directions could make it easier to find. The goal is for 600 more readers to open the map.</p>
          </> : <>
            <h3>{outcome ? "How to read the result" : "What Notice is measuring"}</h3>
            <p>In the previous 28 days, 6,000 of 10,000 guide readers opened the full map{stage === "early" && ", an average of 1,500 a week"}. The goal {outcome ? "was" : "is"} {number(result?.target ?? 6600)} out of 10,000 readers (66%) in the next 28 days.</p>
            <p>Each reader counts once. The comparison alone can’t tell us how much the new position helped.</p>
          </>}
          {links}
          {trailWork}
        </section>
      </>}
      {view === "pinwell" && <>{waiting}{repair}</>}
      {view === "activity" && <>
        <section className="nd-repair"><h2>Trail Notes</h2><p>{first}</p>{trailWork}
          <button className="nd-all" onClick={() => go("trail")}>Review Trail Notes <ArrowRight size={16}/></button>
          {isPresenter && <details className="nd-record">
            <summary>Try a separate release</summary>
            <p>Try moving Save above Directions on a copy of a trail page. The map test stays as it is.</p>
            <div className="nd-actions">
              {button("broken", "Break Directions", true, disabled || paused)}
              {button("failed-recovery", "Fail the recovery check", true, disabled || paused)}
              {button("uncertain", "Compare first saves", true, disabled || paused)}
            </div>
            {s.example && <div role="status">
              <p>{s.example.scenario === "uncertain" ?
                "Of 3,000 visitors in each group, 300 saved a route on the original page and 330 on the new page." :
                "Directions failed twice. Notice restored the previous page and tested the link again."}</p>
              <h3>{s.example.summary}</h3><p>{s.example.next}</p>
            </div>}
          </details>}
        </section>
        <section className="nd-repair"><h2>Pinwell</h2>
          <p className="flex items-center gap-2">{fixed ? <><Check aria-hidden size={16}/> Help link verified</> : pinStatus}</p>
          {progress}
          {isPresenter && <>
            <p>{fixed ? "The new guide opens. The signup test continues." : s.suggestion ?
              "The guide opens. Review it before replacing the broken link." : s.pinwellTask || working === "repair" ?
              "The browser guide is missing. Only its help link can change." : "The signup test needs three more weeks. A broken help link can be fixed separately."}</p>
            {!fixed && <div className="nd-actions">{intervention}</div>}
            {s.model && <details className="nd-record">
              <summary>Agent and cost <span>Runs in Notice</span></summary>
              <p>{s.model} · Local model · Cost unknown</p>
              {s.lastRun && <p>{s.attempts === 1 ? "1 attempt" : number(s.attempts) + " attempts"} · Last attempt took {(s.lastRun.milliseconds / 1000).toFixed(1)} seconds. {s.lastRun.usage ?
                number(s.lastRun.usage.input) + " input tokens and " + number(s.lastRun.usage.output) + " output tokens." : "Usage unavailable."}</p>}
            </details>}
          </>}{pinWork}
          <button className="nd-all" onClick={() => go("pinwell")}>Review Pinwell <ArrowRight size={16}/></button>
        </section>
      </>}
      <footer>
        <span>Notice demo · Sample data</span>
        {isPresenter && (reset ? <div className="nd-actions">
          <span>Clear presenter changes and tasks?</span>
          {button("reset", "Reset now", true, !!working || pending)}
          <button onClick={() => confirm(false)}>Cancel</button>
        </div> : <button disabled={!!working || pending} onClick={() => confirm(true)}><RotateCcw size={14}/> Reset demo</button>)}
      </footer>
    </main>
  </div>;
}
