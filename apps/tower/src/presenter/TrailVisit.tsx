import { useState } from "react";
import { ArrowRight, Check, Map, Mountain, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import trail from "../trail.webp";

type Stage = "ask" | "held" | "running" | "early" | "complete";
interface Props {
  stage: Stage;
  setStage: (stage: Stage) => void;
  paused: boolean;
  onNext: () => void;
}

const stops = [
  { x: 162, y: 154, name: "Beach", mile: "0 mi", text: "Start at the beach and follow the bluff path north." },
  { x: 286, y: 98, name: "Cypress bend", mile: "0.8 mi", text: "Climb the switchbacks past the lone cypress." },
  { x: 404, y: 40, name: "Overlook", mile: "1.6 mi", text: "Take in the view, then return the same way." },
];
const coast = "M305 -5 Q290 31 237 27 T145 58 Q178 80 118 88 T88 130 Q127 147 90 166 T19 209";
const path = "M162 154 C218 174 263 135 191 125 Q154 116 212 106 L286 98 Q330 94 314 80 L267 66 Q246 58 289 60 L348 68 Q397 74 404 40";

function RouteMap({ stop, select }: { stop: number; select: (index: number) => void }) {
  return <section aria-label="Route map" className="relative aspect-[2.8] bg-lime-100">
    <svg aria-hidden viewBox="0 0 560 200" className="absolute inset-0 size-full">
      <path d="M290 0 Q283 40 345 56 T498 35 Q522 58 560 55 V0 Z M129 200 Q226 164 341 173 T560 140 V200 Z"
        className="fill-emerald-800/15" />
      <g fill="none" className="stroke-lime-800/25">
        {Array.from({ length: 11 }, (_, i) =>
          <path key={i} d="M-35 141 C6 88 78 205 160 138 S268 107 296 50 S428 87 468 -60"
            transform={`translate(${i * 23} ${i * 7})`} />)}
      </g>
      <path d={coast + " H-5 V-5 Z"} className="fill-sky-200 stroke-amber-50" strokeWidth="6"/>
      {[16, 33, 52].map(x => <path key={x} d={coast} transform={`translate(-${x} -6)`} fill="none" className="stroke-sky-400/45"/>)}
      <text x="31" y="52" className="fill-sky-800" fontFamily="Georgia,serif" fontStyle="italic" fontSize="19">Pacific Ocean</text>
      <path d={path} fill="none" stroke="white" strokeWidth="10"/>
      <path d={path} fill="none" stroke="var(--brand-blue)" strokeWidth="5"/>
      <g className="fill-emerald-950" fontSize="16" fontWeight="600">
        <text x="192" y="188">Beach</text><text x="320" y="119">Cypress bend</text><text x="422" y="22">Overlook</text>
        <text x="528" y="138">N</text><path d="M534 145L523 177L534 171L545 177Z"/>
      </g>
    </svg>
    {stops.map(({ x, y, name }, i) =>
      <button type="button" key={name} aria-label={`Stop ${i + 1}, ${name}`} aria-pressed={stop === i} onClick={() => select(i)}
        className="group absolute grid size-11 -translate-1/2 place-items-center rounded-full focus-visible:outline-2"
        style={{ left: x / 560 * 100 + "%", top: y / 2 + "%" }}>
        <span className="grid size-6 place-items-center rounded-full bg-white text-sm font-bold text-[var(--brand-blue)] shadow-md group-aria-pressed:bg-[var(--brand-blue)] group-aria-pressed:text-white group-aria-pressed:ring-3 group-aria-pressed:ring-white">{i + 1}</span>
      </button>)}
  </section>;
}

function TrailPage({ approved }: { approved: boolean }) {
  const [first, setFirst] = useState(approved);
  const [stop, select] = useState(0);
  const routeMap = <RouteMap stop={stop} select={select}/>;
  return <section aria-label="Trail Notes page preview" className="min-w-0 overflow-hidden rounded-2xl border bg-card shadow-raise">
    <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
      <span className="flex items-center gap-2 text-sm font-medium"><Map size={16}/>Route preview</span>
      <div role="group" aria-label="Compare layouts" className="flex rounded-lg bg-muted p-1">
        {["Original", "Map first"].map((label, i) => <button key={label} type="button" aria-pressed={first === Boolean(i)}
          onClick={() => setFirst(Boolean(i))} className="flex min-h-9 items-center gap-1 rounded-md px-3 text-sm font-medium text-muted-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-raise max-sm:min-h-11">
          {first === Boolean(i) && <Check size={14}/>}{label}
        </button>)}
      </div>
    </div>
    <div className="relative flex h-36 items-end overflow-hidden p-5 text-white sm:h-44">
      <img src={trail} alt="" className="absolute inset-0 size-full object-cover" />
      <div className="absolute inset-0 bg-linear-to-t from-black/80 via-black/15 to-transparent" />
      <div className="relative">
        <h2 className="font-serif text-3xl font-semibold tracking-tight">Bluff Trail</h2>
        <p className="mt-1 text-sm">3.2 mi · Out and back · 1 hr 20 min</p>
      </div>
    </div>
    {first && routeMap}
    <section className="px-4 py-4 sm:px-5">
      <h3 className="mb-1 text-base font-semibold">Directions</h3>
      <ol>{stops.map(({ name, text, mile }, i) => <li key={name}>
        <button type="button" aria-pressed={stop === i} onClick={() => select(i)}
          className="flex min-h-12 w-full items-center gap-3 rounded-lg px-2 py-2 text-left text-sm hover:bg-muted aria-pressed:bg-accent-soft">
          <span className="grid size-6 shrink-0 place-items-center rounded-full bg-card font-medium text-accent-text ring-1 ring-border">{i + 1}</span>
          <span><strong>{name}</strong><span className="ml-2 text-xs text-muted-foreground">{mile}</span><br/>{text}</span>
        </button>
      </li>)}</ol>
    </section>
    {!first && routeMap}
  </section>;
}

const story = {
  ask: ["Your decision", "Move the map above the directions?", "Visits fell 25% after the redesign. Hikers now have to scroll past directions to see the route."],
  held: ["On hold", "Directions stay first", "The page hasn’t changed. Compare both layouts before deciding whether to start the test."],
  running: ["Test started", "The map comes first", "The example page now opens with the route above the directions. Notice will compare visits over two 28-day periods."],
  early: ["Day 7 of 28", "Visits are up 6% so far", "The first week brought 90 more visits than the previous weekly average. Wait three more weeks before deciding."],
  complete: ["Day 28 of 28", "Visits rose 4% but missed the goal", "The test finished 360 visits short. Check which routes still lose visitors before changing more pages."],
} as const;
const next = { ask: "running", held: "ask", running: "early", early: "complete", complete: "ask" } as const;
const action = { ask: "Approve 28-day test", held: "Review again", running: "Load day 7", early: "Load day 28", complete: "Try Pinwell" };

function Visits({ stage }: { stage: Stage }) {
  const rows: [string, number][] = stage === "early" ? [["Weekly average", 1500], ["First week", 1590]] :
    stage === "complete" ? [["Previous", 6000], ["Map first", 6240], ["Goal", 6600]] :
    stage === "running" ? [["Previous", 6000], ["Goal", 6600]] :
    [["Before redesign", 8000], ["After redesign", 6000], ["Goal", 6600]];
  return <figure className="space-y-3 border-y py-5 text-sm">
    <figcaption className="font-semibold">{stage === "early" ? "Visits over 7 days" : "Visits over 28 days"}</figcaption>
    {rows.map(([label, value], i) => <div key={label} className="grid grid-cols-[7rem_1fr_3rem] items-center gap-3">
      <span>{label}</span>
      <div aria-hidden className="h-2.5 rounded-full bg-muted">
        <div className={`h-full rounded-full ${label === "Goal" ? "border border-dashed border-muted-foreground" : i === 0 ? "bg-spark" : "bg-traffic"}`}
          style={{ width: value / (stage === "early" ? 1700 : 8000) * 100 + "%" }}/>
      </div>
      <span className="text-right font-medium tabular-nums">{value.toLocaleString("en-US")}</span>
    </div>)}
    {stage === "early" && <p className="text-muted-foreground">The 28-day goal is 6,600 visits, up from 6,000.</p>}
  </figure>;
}

export function TrailVisit({ stage, setStage, paused, onNext }: Props) {
  const [status, question, reason] = story[stage];
  const approved = stage !== "ask" && stage !== "held";
  const complete = stage === "complete";
  return <div className="grid items-start gap-8 font-[family-name:system-ui] [&_button]:cursor-pointer [&_button]:focus-visible:outline-2 [&_button]:focus-visible:outline-offset-2 [&_button]:focus-visible:outline-ring motion-reduce:[&_button]:transition-none lg:grid-cols-[0.85fr_1.15fr] lg:gap-14">
    <section className="grid min-w-0 gap-5 lg:py-6">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <Mountain size={20} className="text-accent-text"/>Trail Notes <span className="font-normal text-muted-foreground">· {status}</span>
      </div>
      <div aria-live="polite" aria-atomic="true">
        <h1 className="text-3xl leading-[1.08] font-semibold tracking-[-0.04em] text-balance sm:text-[2.5rem]">{question}</h1>
        <p className="mt-3 leading-relaxed text-secondary-foreground">{reason}</p>
      </div>
      <Visits stage={stage}/>
      <p className="text-sm leading-relaxed text-muted-foreground">{approved ?
        "Comparing visits before and after the move can’t tell us how much of the change the map caused." :
        "Try the map first on this example page for 28 days. Holding off keeps the directions first."}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={!complete && paused} onClick={() => complete ? onNext() : setStage(next[stage])}
          className="min-h-11 rounded-lg px-4 text-sm">{action[stage]}<ArrowRight size={16}/></Button>
        {stage === "ask" && <Button variant="ghost" className="min-h-11 px-3 text-sm" disabled={paused} onClick={() => setStage("held")}>Hold off</Button>}
        {complete && <Button variant="ghost" className="min-h-11 px-3 text-sm" disabled={paused} onClick={() => setStage("ask")}><RotateCcw/>Replay test</Button>}
      </div>
    </section>
    <TrailPage key={stage} approved={approved}/>
  </div>;
}
