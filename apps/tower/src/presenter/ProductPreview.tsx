import { useState } from "react";
import { Bell, Bookmark, Check, ChefHat, Download, Ellipsis, FileText, Sprout } from "lucide-react";

const brands = { lb: ["Light Brief", FileText], wp: ["Weeknight Pantry", ChefHat], fr: ["Fresh Rows", Sprout] } as const;
const control = "inline-flex min-h-11 items-center justify-center gap-2 rounded-control px-3 text-sm font-semibold";

export function ProductPreview({ id, approved }: { id: keyof typeof brands; approved: boolean }) {
  const [proposed, select] = useState(approved);
  const [name, Icon] = brands[id];
  const Screen = id === "lb" ? Brief : id === "wp" ? Recipe : Garden;
  return <section aria-label={name + " page preview"} className="min-w-0 overflow-hidden rounded-panel border bg-card shadow-raise">
    <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
      <span className="flex items-center gap-2 text-sm font-medium"><Icon size={16}/>{name}</span>
      <div role="group" aria-label="Compare layouts" className="flex rounded-control bg-muted p-1">
        {["Original", "Proposed"].map((label, i) => <button type="button" key={label} aria-pressed={proposed === Boolean(i)}
          onClick={() => select(Boolean(i))} className={control + " min-h-9 text-muted-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-raise max-sm:min-h-11"}>
          {proposed === Boolean(i) && <Check size={14}/>}{label}
        </button>)}
      </div>
    </div>
    <Screen key={id + proposed} proposed={proposed}/>
  </section>;
}

const story = "Follow a baker, a florist and a bus driver through the city before sunrise. Start at the first lit window on Market Street.";
function Brief({ proposed }: { proposed: boolean }) {
  const [open, toggle] = useState(false);
  const [ready, exportText] = useState(false);
  const action = <button type="button" className={control + " bg-indigo-950 text-white"} onClick={() => exportText(true)}><Download size={16}/>Export</button>;
  return <div className="bg-violet-50 text-indigo-950">
    <svg viewBox="0 0 460 130" className="w-full bg-indigo-900" aria-hidden>
      <circle cx="330" cy="94" r="72" fill="#ffb483"/>
      {[62,39,80,48,34,70,44,56,36,84,69,51].map((h,i) => <g key={i} transform={`translate(${i*40-8} ${130-h})`}>
        <path fill={i%2 ? "#7464c1" : "#ada2ef"} d="M0 0h40v100H0z"/>
        <path stroke="#fff2b3" strokeWidth="6" strokeDasharray="7 10" d="M8 12h26M8 26h26"/>
      </g>)}
      <path fill="#211944" d="M0 90 50 72 92 97V79h60v20h72V71l38-24 40 24v43h64V81h93v49H0Z"/>
    </svg>
    <div className="space-y-3 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-serif text-3xl">Before dawn</h2>
        {proposed ? action : <button className={control + " bg-white"} type="button" aria-expanded={open} onClick={() => toggle(!open)}><Ellipsis size={18}/>Menu</button>}
      </div>
      {open && <div className="flex justify-end">{action}</div>}
      <p className="text-sm leading-relaxed">{story}</p>
      {ready && <p role="status" className="text-sm"><Check size={16} className="inline"/> Export ready · <a className="underline" download="before-dawn.txt" href={"data:text/plain;charset=utf-8," + encodeURIComponent("Before dawn\n\n" + story)}>Download text</a></p>}
    </div>
  </div>;
}

function Recipe({ proposed }: { proposed: boolean }) {
  const [saved, save] = useState(false);
  return <>
    <div className="relative bg-orange-200">
      <svg viewBox="0 0 460 200" aria-hidden className="w-full">
        <path d="M-20 50 270 200M40 0l380 200M212 0l300 160" stroke="#f6ad79" strokeWidth="44"/>
        <circle cx="221" cy="98" r="133" fill="#fff8e7"/><circle cx="221" cy="98" r="111" fill="#f9be59"/>
        {Array.from({ length: 10 }, (_, i) => <g key={i} transform={`rotate(${i*36} 221 98)`}>
          <path d="M174 107q-18-71 32-102t62 62q12 53-43 52" fill="none" stroke="#fff0ae" strokeWidth="6"/>
          <circle cx="226" cy="24" r="14" fill="#b9301b"/><circle cx="223" cy="21" r="10" fill="#f75b32"/>
          {i % 2 === 0 && <path fill="#216247" d="M221 94q-30-32 3-59 20 32-3 59"/>}
        </g>)}
      </svg>
      <button type="button" aria-label="Save recipe" aria-pressed={saved} onClick={() => save(!saved)}
        className={control + " absolute top-3 right-3 min-w-11 bg-red-900 text-white shadow-md"}>
        <Bookmark size={18} fill={saved ? "currentColor" : "none"}/>{!proposed && (saved ? "Saved" : "Save recipe")}
      </button>
    </div>
    <div className="space-y-1 p-5"><h2 className="font-serif text-3xl">Tomato basil pasta</h2>
      <p role="status" className="text-sm text-muted-foreground">{saved ? "Saved to Weeknight dinners" : "20 minutes · Serves two"}</p></div>
  </>;
}

const jobs = ["Water the basil", "Check the tomato ties", "Pick ripe peas"];
function Garden({ proposed }: { proposed: boolean }) {
  const [done, mark] = useState([true, true, false]);
  const left = jobs.filter((_, i) => !done[i]);
  return <>
    <div className="relative isolate overflow-hidden bg-emerald-950 p-5 text-lime-100">
      <Sprout size={168} aria-hidden className="absolute -right-4 -bottom-10 -z-10 text-lime-300/20"/>
      <h2 className="font-serif text-3xl">Kitchen garden</h2>
      <p role="status" className="mt-2 text-sm">{left.length ? `${jobs.length-left.length} of ${jobs.length} checks complete` : "All done for today"}</p>
    </div>
    <div className="p-4">
      {proposed && left.length > 0 && <p role="status" className="mb-2 flex items-center gap-2 rounded-control bg-lime-100 p-3 text-sm text-emerald-950"><Bell size={16}/>Still to do · {left[0]}</p>}
      {jobs.map((job, i) => <label className="flex min-h-12 cursor-pointer items-center gap-3 border-b px-1 text-sm last:border-0" key={job}>
        <input type="checkbox" className="size-5 accent-emerald-700" checked={done[i]} onChange={() => mark(done.map((v,j) => i === j ? !v : v))}/>
        <span className={done[i] ? "text-muted-foreground line-through" : ""}>{job}</span>
      </label>)}
    </div>
  </>;
}
