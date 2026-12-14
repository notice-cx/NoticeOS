import { Link } from "react-router-dom";
import { FileText, Sprout, CookingPot, ArrowRight, ArrowUpRight, ChevronRight, Clock3, Search, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ProductCover } from "@/components/ProductCover";
import { cn } from "@/lib/utils";
import { measure, type Experiment, type VisitState, type Product, type Action } from "./visit-state";
import { ProductPreview } from "./ProductPreview";
import { TrailPage } from "./TrailVisit";
import { PinwellVisit } from "./PinwellVisit";

export type Asset = { id: string; name: string; prefix: Product };
export type Item = Asset & { to: string; label: string; image?: string };
export type Send = (action: Action) => void;
export const order: Product[] = ["tn", "pw", "lb", "wp", "fr"];
export const paths = { tn: "trail-notes", pw: "pinwell", lb: "light-brief", wp: "weeknight-pantry", fr: "fresh-rows" };
const ideas = {
  tn: ["Move the map above directions?", "Visits fell from 8,000 to 6,000 after the redesign. Hikers now scroll past all three stops to see the route.", "Test the map first on one route. Leave the other routes unchanged."],
  lb: ["Make exporting a brief easier?", "Writers finish briefs but miss the Export option inside the menu.", "Put Export next to the title for a month."],
  wp: ["Give recipe photos more space?", "Saves fell after the holiday peak. A smaller Save button could make the recipes harder to keep.", "Check whether the season explains the drop before changing the button."],
  fr: ["Remind growers to finish their checks?", "Fresh Rows is new. People start the garden checklist and leave the last box empty.", "Check when people drop off before trying a reminder."],
} as const;
const tests = { tn: "Testing a map above directions", lb: "Testing a visible Export button", wp: "Testing a smaller Save button", fr: "Testing checklist reminders" };
const pin = {
  broken: ["Your decision", "Repair the broken saving guide?", "A missing page blocks readers who want to save a paper. Check for a working guide before changing the link."],
  checking: ["Checking", "Checking the help link", "The agent is looking for a working guide. The original link is still in place."],
  review: ["Your decision", "Replace the broken link?", "The agent found a working guide. This change affects one help link and leaves the signup test alone."],
  fixed: ["Repaired", "The saving guide opens again", "Try saving a paper from the guide to check the entire path."],
  saved: ["Verified", "Paper saved", "The repaired link took you from the guide to your reading list."],
} as const;

const number = (n: number) => n.toLocaleString("en-US");
export function status(s: VisitState, id: Product) {
  if (id === "pw") return pin[s.pin];
  const { action, total, metric, result, finding, elapsed, goal } = measure(s, id);
  const [title, detail] = ideas[id];
  if (action === "hold") return ["On hold", title, "The original stays in place. You can start a test or investigate at any time."] as const;
  if (action === "restore") return ["Restored", "Original version restored", "The test is over. No further changes are scheduled."] as const;
  if (action === "study") return finding
    ? ["Your decision", title, finding] as const
    : ["Investigating", title, "A read-only check is underway. Skip a week to see what the agent finds."] as const;
  if (result) return [result, `${number(total)} ${metric} in 28 days`, result === "Goal met" ?
    "Check whether the gain lasts before expanding." : result === "Decline" ?
    "The result is below the previous 28 days. Restore the original version." : `The goal was ${number(goal)}. Check where people leave before expanding.`] as const;
  if (action === "test") return ["Measuring", tests[id], elapsed
    ? `${number(total)} ${metric} in ${elapsed} days. Wait for the full 28 days before deciding.`
    : `The change is live in this sample. The agent will check for ${number(goal)} ${metric} over 28 days.`] as const;
  return [id === "tn" ? "Your decision" : "Monitoring", title, detail] as const;
}
export const active = (s: VisitState, id: Product) => ["Checking", "Investigating", "Measuring"].includes(status(s, id)[0]);
export const waiting = (s: VisitState, id: Product) => ["Your decision", "Decline"].includes(status(s, id)[0]);

export function ProductIcon({ item }: { item: Item }) {
  const style = "grid size-12 min-h-0 shrink-0 place-items-center rounded-control sm:size-14";
  if (item.prefix === "lb") return <span className={style+" bg-indigo-100 text-indigo-800"}><FileText/></span>;
  if (item.prefix === "wp") return <span className={style+" bg-orange-100 text-orange-800"}><CookingPot/></span>;
  if (item.prefix === "fr") return <span className={style+" bg-emerald-100 text-emerald-800"}><Sprout/></span>;
  return <ProductCover {...item} className={style}/>;
}

export function Rows({ items, state, agents = false }: { items: Item[]; state: VisitState; agents?: boolean }) {
  return <div className="divide-y">
    {items.map(p => {
      const [label, title, detail] = status(state, p.prefix);
      const working = active(state, p.prefix);
      return <Link key={p.id} to={p.to} className="group flex items-center gap-3 py-4 sm:gap-4">
        <ProductIcon item={p}/>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <strong className="text-sm font-semibold">{p.name}</strong>
            <span className={cn("text-xs font-medium", waiting(state,p.prefix) ? "text-accent-text" : "text-muted-foreground")}>
              {state.paused && working ? "Paused" : label}
            </span>
          </div>
          <p className="mt-1 text-pretty font-medium tracking-tight group-hover:text-accent-text">{!agents && label === "Monitoring" && p.prefix !== "pw" ?
            `${number(measure(state,p.prefix).before)} ${measure(state,p.prefix).metric} in the last 28 days` : title}</p>
          {agents && <p className="mt-1 text-sm text-muted-foreground">{detail}</p>}
        </div>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
      </Link>;
    })}
  </div>;
}

export function Assignments({ items, state, send }: { items: Item[]; state: VisitState; send: Send }) {
  return <div className="divide-y">{items.map(item => {
    const id = item.prefix;
    const [label, title, detail] = status(state, id);
    const inspection = id === "pw" ? null : measure(state,id);
    const phase = state.paused ? "Paused" : label;
    const fraction = inspection ? inspection.elapsed / (inspection.action === "study" ? 7 : 28) : state.progress / 3;
    const entry = state.history.find(e => e.product === id);
    return <article key={id} className="grid items-center gap-4 py-5 lg:grid-cols-[1fr_auto]">
      <div className="flex items-start gap-4">
        <ProductIcon item={item}/>
        <div className="min-w-0 flex-1 space-y-2">
        <p className="flex flex-wrap items-center gap-2 text-sm font-medium">{item.name} agent <span className="rounded-tag bg-accent-soft px-2 py-1 text-xs text-accent-text">{phase}</span></p>
        <h3 className="font-semibold">{title}</h3>
        <p className="text-sm text-muted-foreground">{detail}</p>
        <div role="progressbar" aria-label={item.name + " progress"} aria-valuenow={Math.round(fraction*100)} className="h-1.5 max-w-md overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary" style={{ width: fraction*100 + "%" }}/></div>
        {entry && <p className="text-xs text-muted-foreground">Day {entry.day} · {entry.text}</p>}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button asChild variant="outline" className={button}><Link to={item.to}>Inspect work<ArrowRight/></Link></Button>
        {id === "pw" ? <Button variant="outline" className={button} onClick={() => send("broken")}>Withdraw permission</Button> :
          <Button variant="outline" className={button} disabled={state.paused} onClick={() => send(inspection?.action === "study" ? `${id}:hold` : `${id}:restore`)}>
            {inspection?.action === "study" ? "Stop investigation" : "Restore original"}
          </Button>}
      </div>
    </article>;
  })}</div>;
}

export function Activity({ state, items, limit }: { state: VisitState; items: Item[]; limit?: number }) {
  const entries = [...state.history,
    { day: 0, product: "pw", text: "A reader reported a missing saving guide." },
    { day: 0, product: "tn", text: "Visits fell 25% after the redesign." }];
  return <ol className="divide-y">{entries.filter(e => !e.product || items.some(p => p.prefix === e.product)).slice(0,limit).map((e,i) => {
    const item = items.find(p => p.prefix === e.product);
    return <li key={i} className="flex items-start gap-3 py-3 text-sm">
      <Clock3 aria-hidden className="mt-1 size-4 shrink-0 text-muted-foreground"/>
      <div><p className="mb-1 text-xs text-muted-foreground">{item ? <Link to={item.to} className="font-medium hover:underline">{item.name}</Link> : "Workspace"} · {e.day === state.day ? "Today" : `${state.day-e.day} days ago`}</p>
        {e.text}</div>
    </li>;
  })}</ol>;
}

const button = "min-h-11 h-auto max-w-full whitespace-normal px-4 py-2";
export function Focus({ item, state, send }: { item: Item; state: VisitState; send: Send }) {
  const id = item.prefix;
  const [label, title, detail] = status(state,id);
  return <section className="grid overflow-hidden rounded-panel border bg-card shadow-raise lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
    <ProductCover {...item} className="h-36 sm:h-48 lg:order-last lg:h-full"/>
    <div className="min-w-0 p-5 sm:p-8">
      <div className="flex flex-wrap items-center gap-3 text-sm font-medium">
        <span className="rounded-tag bg-accent-soft px-2 py-1 text-xs text-accent-text">{label}</span>
        <Link to={item.to} className="inline-flex items-center gap-1 hover:underline">{item.name}<ArrowUpRight className="size-4"/></Link>
      </div>
      <h2 className="mt-4 text-balance text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">{title}</h2>
      <p className="mt-3 text-pretty leading-relaxed text-secondary-foreground">{detail}</p>
      <div className="mt-6 flex flex-wrap gap-2">
        <Button asChild className={button}><Link to={item.to}>{id === "tn" && !state.plans.tn ? "Compare layouts" : "Review decision"}<ArrowRight/></Link></Button>
        {id !== "pw" && !state.plans[id] && <Button variant="outline" disabled={state.paused} className={button} onClick={() => send(`${id}:hold`)}>Hold off</Button>}
        {id === "pw" && state.pin === "broken" && <Button variant="outline" disabled={state.paused} className={button} onClick={() => send("checking")}>Check the link</Button>}
      </div>
    </div>
  </section>;
}

export function Evidence({ state, id }: { state: VisitState; id: Experiment }) {
  const { observed, total, before, metric, goal, result } = measure(state, id);
  const rows: [string, number][] = [["Previous",before],["Goal",goal]];
  if (observed.length) rows.push([result ? "Result" : `${observed.length * 7} days`,total]);
  return <figure className="space-y-3 text-sm">
    <figcaption className="font-semibold">28-day goal · {metric}</figcaption>
    {rows.map(([name, value]) => <div key={name} className="grid grid-cols-[5rem_minmax(0,1fr)_3rem] items-center gap-2">
      <span>{name}</span><span className="h-2 overflow-hidden rounded-full bg-muted">
        <span className={cn("block h-full rounded-full",name === "Previous" ? "bg-spark" : name === "Goal" ? "border border-dashed border-muted-foreground" : result === "Decline" ? "bg-error" : result === "Goal met" ? "bg-healthy" : "bg-traffic")}
          style={{width: value / Math.max(before,goal,total) * 100 + "%"}}/></span>
      <strong className="text-right font-medium tabular-nums">{number(value)}</strong></div>)}
    {observed.length > 0 && <details><summary className="cursor-pointer py-1 text-accent-text">Weekly observations</summary>
      {observed.map((value,i) => <p key={i}>Week {i+1} · {number(value)} {metric}</p>)}
      <p className="mt-2 text-muted-foreground">Other factors can change these numbers. This comparison alone can’t show what caused the change.</p>
    </details>}
  </figure>;
}

export function ProductDetail({ item, state, send }: { item: Item; state: VisitState; send: Send }) {
  const id = item.prefix;
  if (id === "pw") return <PinwellVisit step={state.pin} setStep={send} paused={state.paused} progress={state.progress}/>;
  const [label,title,detail] = status(state,id);
  const { action, finding } = measure(state,id);
  return <div className="grid items-start gap-6 lg:grid-cols-2 lg:gap-10">
    <div className="min-w-0 space-y-5">
      <div aria-live="polite"><p className="text-sm font-medium text-accent-text">{label}</p>
        <h2 className="my-2 text-balance text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">{title}</h2>
        <p className="text-pretty leading-relaxed text-secondary-foreground">{detail}</p></div>
      <Evidence state={state} id={id}/>
      {action !== "restore" && action !== "test" && <div className="space-y-4">
        {!action && <p className="rounded-control bg-accent-soft p-4 text-sm leading-relaxed"><strong>Recommendation</strong><br/>{ideas[id][2]}</p>}
        <div className="flex flex-wrap gap-2">
          <Button className={button} disabled={state.paused} onClick={() => send(`${id}:test`)}>Approve 28-day test</Button>
          {action !== "study" && <Button className={button} variant="outline" disabled={state.paused} onClick={() => send(`${id}:study`)}><Search/>Investigate first</Button>}
          {action !== "hold" && <Button className={button} variant="ghost" disabled={state.paused} onClick={() => send(`${id}:hold`)}>Hold off</Button>}
        </div>
        {action === "study" && !finding && <p className="text-sm text-muted-foreground">Approving now ends the investigation.</p>}
      </div>}
      {action === "test" && <Button className={button} disabled={state.paused} variant="outline" onClick={() => send(`${id}:restore`)}><Undo2/>Restore original</Button>}
    </div>
    {id === "tn" ? <TrailPage key={action} approved={action === "test"}/> :
      <ProductPreview key={id + action} id={id} approved={action === "test"}/>}
  </div>;
}
