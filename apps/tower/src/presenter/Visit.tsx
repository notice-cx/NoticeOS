import { useCallback, useEffect, useMemo, useState } from "react";
import { BrowserRouter, Link, useLocation, useNavigate } from "react-router-dom";
import { ArrowRight, CheckCircle2, Clock3, FastForward } from "lucide-react";
import { dismissBootSplash } from "@/lib/boot-splash";
import { Button } from "@/components/ui/button";
import { productIllustration } from "@/components/ProductCover";
import { WeeklyReview } from "@/routes/home/WeeklyReview";
import { Activity, Assignments, active, type Asset, Evidence, Focus, type Item, order, paths, ProductDetail, Rows, status, waiting } from "./VisitOverview";
import { apply, initial, measure, replay, type Action } from "./visit-state";
import { VisitShell } from "./VisitShell";

const weeklyStorage = {
  read: () => { try { return sessionStorage.getItem("notice:demo:week"); } catch { return null; } },
  write: (_: string, value: string) => { try { sessionStorage.setItem("notice:demo:week", value); } catch { /* memory only */ } },
};
const key = "notice:demo:visit:2";
function restore() {
  try { return replay(sessionStorage.getItem(key)); } catch { return []; }
}

export function Visit() {
  const [assets, setAssets] = useState<Asset[]>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    dismissBootSplash();
    const abort = new AbortController();
    void fetch("/demo/data/public", { credentials: "omit", redirect: "error", cache: "no-store", signal: abort.signal })
      .then(async response => {
        if (!response.ok) throw Error();
        const data = await response.json();
        if (data.visitor !== true || !Array.isArray(data.assets) ||
          !order.every(prefix => data.assets.some((p: Asset) => p.prefix === prefix))) throw Error();
        setAssets(data.assets);
      }).catch(() => { if (!abort.signal.aborted) fail(true); });
    return () => abort.abort();
  }, []);
  if (!assets) return <main className="grid min-h-dvh place-content-center gap-4 p-6 text-center">
    {failed ? <><p role="alert">The demo couldn’t open.</p><Button onClick={() => location.reload()}>Try again</Button></> : <p role="status">Opening the demo…</p>}
  </main>;
  return <BrowserRouter basename="/demo"><Workspace assets={assets}/></BrowserRouter>;
}

function Workspace({ assets }: { assets: Asset[] }) {
  const [actions, setActions] = useState(restore);
  const state = useMemo(() => actions.reduce(apply, initial), [actions]);
  const send = useCallback((action: Action) => setActions(old => [...old, action]), []);
  const { pathname } = useLocation();
  const go = useNavigate();
  const { paused, day, pin, progress } = state;
  useEffect(() => {
    try { sessionStorage.setItem(key, JSON.stringify(actions)); } catch { /* Keep memory-only visits usable. */ }
  }, [actions]);
  // Keep a running check alive across page changes, including the Agents view.
  useEffect(() => {
    if (paused || pin !== "checking") return;
    const timer = setTimeout(() => send("tick"), 1600);
    return () => clearTimeout(timer);
  }, [paused, pin, progress, send]);

  const items: Item[] = order.map(prefix => {
    const asset = assets.find(p => p.prefix === prefix)!;
    return { ...asset, to: "/products/" + paths[prefix], label: asset.name, image: productIllustration(asset.id) ?? undefined };
  });
  const product = items.find(item => item.to === pathname);
  const requests = items.filter(p => waiting(state, p.prefix));
  const working = items.filter(p => active(state, p.prefix));
  const measured = items.filter(p => p.prefix !== "pw" && state.plans[p.prefix]?.action === "test");
  const pending = working.some(p => p.prefix !== "pw");
  const links = [
    { to: "/", label: "Today", count: requests.length }, { to: "/products", label: "Portfolio" },
    { to: "/tasks", label: "Tasks" }, { to: "/agents", label: "Agents", count: paused ? 0 : working.length },
    { to: "/results", label: "Results" }, { to: "/activity", label: "Activity" },
  ];
  const title = product?.name ?? links.find(link => link.to === pathname)?.label ?? "Today";
  useEffect(() => { document.title = title + " · Demo · Notice"; }, [title]);
  const focus = requests.find(p => status(state,p.prefix)[0] === "Decline") ?? requests.find(p => p.prefix === "pw" && pin === "review") ?? requests[0];
  const heading = "mb-2 text-lg font-semibold tracking-tight";
  const recent = (limit?: number) => <section>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className={heading}>Recent activity</h2>
      {limit && <Link className="text-sm font-medium text-accent-text hover:underline" to="/activity">View all</Link>}
    </div>
    <Activity items={product ? [product] : items} state={state} limit={limit}/>
  </section>;
  return <VisitShell links={links} products={items} paused={paused} onPause={() => send(paused ? "resume" : "pause")}
    onReset={() => { weeklyStorage.write("", "[]"); setActions([]); go("/"); }}>
    <div className="space-y-7 wrap-anywhere">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {product && <Link className="text-sm text-muted-foreground hover:underline" to="/products">Portfolio</Link>}
          <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {(pending || day > 0) && <span className="mr-1 inline-flex items-center gap-2 text-muted-foreground"><Clock3 size={15}/>Day {day}</span>}
          {pending && <>
            <Button disabled={paused} variant="outline" onClick={() => send("week")}><FastForward/>Skip 7 days</Button>
            <Button disabled={paused} variant="outline" onClick={() => send("month")}>Skip 28 days</Button>
          </>}
        </div>
      </div>
      {paused && <p role="status" className="rounded-control bg-accent-soft p-4 text-sm font-medium">All agents are paused. Resume to keep working or start a new test.</p>}
      {pathname === "/" && <>
        {focus ? <Focus item={focus} state={state} send={send}/> :
          <p className="flex items-center gap-3 rounded-panel bg-accent-soft p-6 text-xl font-semibold"><CheckCircle2/>Nothing needs your decision</p>}
        <div className="grid gap-8 lg:grid-cols-[1.7fr_1fr] lg:gap-12">
          <section><h2 className={heading}>Across your products</h2>
            <Rows items={items.filter(p => p !== focus)} state={state}/></section>
          {recent(4)}
        </div>
      </>}
      {product && <>
        <ProductDetail item={product} state={state} send={send}/>
        <div className="grid gap-5 border-t pt-5 sm:grid-cols-2">
          {recent(5)}
          <div className="flex flex-wrap items-start gap-2">
            {["/tasks", "/agents", "/results"].map(to => <Button asChild key={to} variant="outline">
              <Link to={to}>{links.find(link => link.to === to)?.label}<ArrowRight/></Link>
            </Button>)}
          </div>
        </div>
      </>}
      {pathname === "/products" && <Rows items={items} state={state} agents/>}
      {pathname === "/tasks" && <>
        <section><h2 className={heading}>Waiting for you · {requests.length}</h2><Rows items={requests} state={state}/></section>
        <section><h2 className={heading}>Work by product</h2>
          <div className="divide-y">{items.map(item => {
            const last = state.history.find(e => e.product === item.prefix);
            return <Link to={item.to} key={item.id} className="group grid items-center gap-2 py-4 sm:grid-cols-[1fr_2fr_auto]">
              <span className="text-sm font-semibold">{item.name}</span>
              <span className="text-sm group-hover:text-accent-text">{last?.text ?? status(state,item.prefix)[1]}</span>
              <span className="text-sm text-muted-foreground">{paused && active(state,item.prefix) ? "Paused" : status(state,item.prefix)[0]}</span>
            </Link>;
          })}</div>
        </section>
      </>}
      {pathname === "/agents" && <>
        <section><h2 className={heading}>{paused ? "Paused" : "Working now"} · {working.length}</h2>
          {!working.length && <p className="text-muted-foreground">No checks or tests in progress.</p>}
          <Assignments items={working} state={state} send={send}/>
        </section>
        <section><h2 className={heading}>Other assignments</h2><Rows items={items.filter(p => !working.includes(p))} state={state} agents/></section>
        {recent(4)}
      </>}
      {pathname === "/results" && <>
        {measured.map(p => p.prefix !== "pw" && <section key={p.id} className="grid gap-6 rounded-panel border bg-card p-6 md:grid-cols-2">
          <div><Link to={p.to} className="font-medium text-accent-text hover:underline">{p.name} · {status(state,p.prefix)[0]}</Link>
            <h2 className="my-2 text-xl font-semibold">{status(state,p.prefix)[1]}</h2>
            <p className="text-sm text-muted-foreground">{status(state,p.prefix)[2]}</p></div>
          <Evidence id={p.prefix} state={state}/>
        </section>)}
        <section><h2 className={heading}>Checks and findings</h2>
          <Rows state={state} agents items={items.filter(p => !measured.includes(p))}/></section>
        {recent(5)}
      </>}
      {pathname === "/activity" && <>
        <Activity state={state} items={items}/>
        <WeeklyReview preferences={weeklyStorage} nowMs={Date.now() + day * 86_400_000} ideas={[
          { id: "routes", product: "Trail Notes", title: "Check where hikers leave", reason: "Find the routes that lost visits.", revisit: "Revisit if fewer hikers finish a route." },
          { id: "papers", product: "Pinwell", title: "Find searches with no results", reason: "Learn which papers people can’t find.", revisit: "Revisit if searches keep failing." },
        ]} results={measured.flatMap(p => {
          if (p.prefix === "pw") return [];
          const result = measure(state,p.prefix).result;
          return [{ id:p.id, product:p.name, verdict: result === "Goal met" ? "met" : result ? "missed" : "pending", detail:status(state,p.prefix)[2] }];
        })}/>
      </>}
    </div>
  </VisitShell>;
}
