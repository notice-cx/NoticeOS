import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowRight, BookMarked, Bookmark, Check, CheckCircle2, ChevronRight,
  Circle, CirclePause, Clock3, FileText, Folder, Link2Off, LoaderCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import pinwell from "../pinwell.webp";

type Step = "broken" | "checking" | "review" | "fixed" | "saved";
type Page = "help" | "missing" | "guide" | "paper" | "collections" | "library";
type Props = { step: Step; setStep: (step: Step) => void; paused: boolean; onNext: () => void };

const article = "When California poppies bloom after rain";
const guide = "Save from the web";
const checks = [
  ["Opening the old link", "Confirmed the missing page (404)"],
  ["Searching Pinwell help", `Found “${guide}”`],
  ["Checking the instructions", "Verified the guide explains how to save a paper"],
];
const action = "min-h-11 h-auto rounded-lg px-4 py-2 text-sm whitespace-normal cursor-pointer motion-reduce:transition-none";
const label = "flex items-center gap-2 text-sm font-medium text-muted-foreground";
const title = "text-2xl font-semibold leading-tight tracking-tight";

export function PinwellVisit({ step, setStep, paused, onNext }: Props) {
  const [page, setPage] = useState<Page>("help");
  const [progress, setProgress] = useState(0);
  const [withdrawn, setWithdrawn] = useState(false);
  const decision = useRef<HTMLHeadingElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const checking = step === "checking";
  const repaired = step === "fixed" || step === "saved";
  const current = step === "saved" ? "library" : checking || step === "review" ? "missing" :
    step === "broken" && page !== "missing" ? "help" : page;

  useEffect(() => {
    if (!checking || paused) return;
    const timer = window.setTimeout(() => {
      if (progress + 1 === checks.length) setStep("review");
      else setProgress(progress + 1);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [checking, paused, progress, setStep]);

  // Move focus with the new view. A pending animation frame can steal
  // focus from someone who already advanced to the next button.
  const pendingFocus = useRef<Page | null>(null);
  useLayoutEffect(() => {
    const next = pendingFocus.current;
    if (!next) return;
    pendingFocus.current = null;
    const target = next === "missing" || next === "library" ? decision : preview;
    target.current?.focus();
  }, [page, step]);

  function visit(next: Page, change?: Step) {
    pendingFocus.current = next;
    setPage(next);
    if (change) setStep(change);
  }

  const heading = step === "saved" ? "The paper is in your library" :
    repaired ? page === "help" ? "Does the new link work?" : "The guide opens again" :
    step === "review" ? `Use “${guide}”?` :
    checking ? paused ? "Link check paused" : "Checking the help link" :
    "Fix a broken help link?";
  const message = step === "saved" ? "You followed the new guide and saved a paper to Reading list. The repair is complete." :
    repaired ? page === "help" ? "One link changed. Open it again in Pinwell to verify the repair." :
      "Now follow the instructions in Pinwell to save a sample paper." :
    step === "review" ? "The new guide opens and explains how to save a paper. Only this help link would change." :
    checking ? "The simulated agent can read Pinwell help. It needs your approval to replace the link." :
    page === "missing" ? "The link returns a 404. Let the simulated agent find a working guide. You’ll review it before anything changes." :
    "Researchers can’t find instructions for saving papers. Open the link in Pinwell to see what happens.";

  return <div className="grid items-start gap-8 lg:grid-cols-[0.85fr_1.15fr] lg:gap-14">
      <section className="flex min-w-0 flex-col gap-5 lg:py-6">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <BookMarked size={20} className="text-accent-text" /> Pinwell <span className="font-normal text-muted-foreground">· Research library</span>
        </div>
        <div aria-live="polite" aria-atomic="true">
          <h1 ref={decision} tabIndex={-1} className="text-3xl leading-[1.08] font-semibold tracking-[-0.04em] text-balance outline-none sm:text-[2.5rem]">{heading}</h1>
          <p className="mt-3 leading-relaxed text-secondary-foreground">{message}</p>
        </div>
        {(checking || step === "review") && <ol className="space-y-3 text-sm" aria-live="polite">
          {checks.map(([working, done], index) => {
            const complete = !checking || index < progress;
            const active = checking && index === progress;
            const Icon = complete ? CheckCircle2 : active ? paused ? CirclePause : LoaderCircle : Circle;
            return <li key={done} className={`flex items-center gap-3 ${active || complete ? "" : "text-muted-foreground"}`}>
              <Icon size={17} className={`shrink-0 ${complete ? "text-healthy" : active && !paused ? "motion-safe:animate-spin text-primary" : ""}`} />
              {complete ? done : working}
            </li>;
          })}
        </ol>}
        {paused && !repaired && <p className="text-sm text-muted-foreground">Resume agents to continue. The link hasn’t changed.</p>}
        {step === "broken" && page === "missing" && <div className="space-y-3">
          {withdrawn && <p role="status" className="text-sm">Permission withdrawn. The original link is still in place.</p>}
          <Button className={action} disabled={paused} onClick={() => {
            setProgress(0); setWithdrawn(false); visit("missing", "checking");
          }}>Check the link <ArrowRight /></Button>
        </div>}
        {(checking || step === "review") && <div className="flex flex-wrap gap-3">
          {step === "review" && <Button className={action} disabled={paused} onClick={() => visit("help", "fixed")}>
            Replace one link <ArrowRight />
          </Button>}
          <Button variant="outline" className={action} onClick={() => {
            setWithdrawn(true); visit("missing", "broken");
          }}>Withdraw permission</Button>
        </div>}
        {step === "saved" && <div><Button className={action} onClick={onNext}>Try Trail Notes <ArrowRight /></Button></div>}
      </section>
      <div ref={preview} tabIndex={-1} role="region" aria-label="Pinwell sample library"
        className="min-w-0 overflow-hidden rounded-2xl border border-border bg-card shadow-raise outline-none">
        <img src={pinwell} alt="" className="h-32 w-full object-cover sm:h-48 lg:h-52" />
        <div className="space-y-4 p-5 sm:p-7" aria-live="polite">
          <p className={label}><BookMarked size={16} /> Pinwell <ChevronRight size={14} />
            {current === "library" ? "Reading list" : current === "paper" || current === "collections" ? "Sample paper" : "Help center"}
          </p>
          {current === "help" && <>
            <h2 className={title}>Building your library</h2>
            <Button className={action} onClick={() => visit(repaired ? "guide" : "missing")}>
              Save a paper from your browser <ArrowRight />
            </Button>
          </>}
          {current === "missing" && <>
            <h2 className={title}>404 · Guide not found</h2>
            <p className={label}><Link2Off size={16} className="shrink-0 text-warn" /> Save a paper from your browser</p>
            {step === "review" && <div className="space-y-2 rounded-xl bg-accent-soft p-4 text-sm">
              <p className="font-medium text-accent-text">Proposed guide · {guide}</p>
              <Instructions />
            </div>}
          </>}
          {current === "guide" && <>
            <h2 className={title}>{guide}</h2>
            <Instructions />
            <Button className={action} onClick={() => visit("paper")}>Open sample paper <ArrowRight /></Button>
          </>}
          {current === "paper" && <>
            <h2 className="font-serif text-3xl leading-tight">{article}</h2>
            <p className="text-sm text-muted-foreground">Western Botany · Field observations</p>
            <Button className={action} onClick={() => visit("collections")}><Bookmark /> Save to Pinwell</Button>
          </>}
          {current === "collections" && <>
            <h2 className={title}>Choose a collection</h2>
            <p>{article}</p>
            <Button variant="outline" className={action} onClick={() => visit("library", "saved")}><Folder /> Reading list <ChevronRight /></Button>
          </>}
          {current === "library" && <>
            <h2 className={title}>Reading list</h2>
            <ul className="divide-y divide-border text-sm">
              {[article, "Wildflowers of the coastal bluffs", "A field guide to native bees"].map((name, i) =>
                <li key={name} className="flex items-center gap-2 py-3"><FileText size={16} className="shrink-0 text-muted-foreground" />
                  {name}{i === 0 && <span className="ml-auto flex items-center gap-1 text-healthy"><Check size={15} /> Saved</span>}
                </li>)}
            </ul>
          </>}
        </div>
      </div>
      <aside className="flex items-start gap-3 border-t border-border pt-5 text-sm lg:col-span-2">
        <Clock3 size={18} className="mt-0.5 shrink-0 text-muted-foreground" />
        <div><h2 className="font-semibold">Signup test unchanged · Week 1 of 4</h2>
          <p className="mt-1 text-muted-foreground">The shorter form needs three more weeks of results. This repair only covers the help link.</p>
        </div>
      </aside>
  </div>;
}

function Instructions() {
  return <p>Open the paper in your browser, choose <strong>Save to Pinwell</strong>, then select a collection.</p>;
}
