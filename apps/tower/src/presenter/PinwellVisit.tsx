import { useLayoutEffect, useRef, useState } from "react";
import {
  ArrowRight, BookMarked, Bookmark, Check, CheckCircle2, ChevronRight,
  Circle, CirclePause, Clock3, FileText, Folder, Link2Off, LoaderCircle, Undo2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import pinwell from "../pinwell.webp";

type Step = "broken" | "checking" | "review" | "fixed" | "saved";
type Page = "help" | "missing" | "guide" | "paper" | "collections" | "library";
type Props = { step: Step; setStep: (step: Step) => void; paused: boolean; progress: number };

const article = "When California poppies bloom after rain";
const guide = "Save from the web";
const checks = [
  ["Opening the old link", "Confirmed the missing page (404)"],
  ["Searching Pinwell help", `Found “${guide}”`],
  ["Checking the instructions", "Verified how to save a paper"],
];
const action = "min-h-11 h-auto max-w-full px-4 py-2 text-sm whitespace-normal motion-reduce:transition-none";
const label = "flex items-center gap-2 text-sm font-medium text-muted-foreground";
const title = "text-xl font-semibold leading-tight tracking-tight sm:text-2xl";

export function PinwellVisit({ step, setStep, paused, progress }: Props) {
  const [page, setPage] = useState<Page>("help");
  const [notice, setNotice] = useState("");
  const decision = useRef<HTMLHeadingElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const checking = step === "checking";
  const repaired = step === "fixed" || step === "saved";
  const current = step === "saved" ? "library" : checking || step === "review" ? "missing" :
    step === "broken" && page !== "missing" ? "help" : page;

  // Move focus only after the visitor acts. An agent finishing a check
  // in the background must leave focus on the current workspace page.
  const pendingFocus = useRef<"decision" | "preview" | null>(null);
  useLayoutEffect(() => {
    const next = pendingFocus.current;
    if (!next) return;
    pendingFocus.current = null;
    const target = next === "decision" ? decision : preview;
    target.current?.focus();
  }, [page, step]);

  function visit(next: Page, change?: Step) {
    pendingFocus.current = next === "missing" || next === "library" || change === "broken" ? "decision" : "preview";
    setNotice(change === "broken" ? repaired ? "Original link restored." : "Permission withdrawn. The link is unchanged." : "");
    setPage(next);
    if (change) setStep(change);
  }

  const heading = step === "saved" ? "The paper is in your library" :
    repaired ? page === "help" ? "The new link is live in the demo" : "The guide opens again" :
    step === "review" ? `Use “${guide}” instead?` :
    checking ? paused ? "Link check paused" : "Checking the help link" :
    "Repair the guide for saving papers";
  const message = step === "saved" ? "You followed the updated link and saved a sample paper to Reading list." :
    repaired ? page === "help" ? "Open the updated guide in Pinwell and try saving a sample paper." :
      "Follow the guide in Pinwell to save the sample paper to Reading list." :
    step === "review" ? "The replacement guide opens and explains how to save a paper. Approve it to update this one link in the demo." :
    checking ? "The agent can read Pinwell help. Replacing the link needs your approval." :
    "The help link leads to a missing page. Let the agent find a working guide, then review it before anything changes.";

  return <div className="grid items-start gap-6 lg:grid-cols-[0.9fr_1.1fr] lg:gap-10">
      <section className="flex min-w-0 flex-col gap-4 lg:py-3">
        <div aria-live="polite" aria-atomic="true">
          <p className="mb-2 text-sm font-medium text-accent-text">
            {repaired ? "One link changed" : step === "review" ? "Ready for approval" : checking ? "Read only" : "Recommended fix"}
          </p>
          <h2 ref={decision} tabIndex={-1} className={`${title} text-balance outline-none`}>{heading}</h2>
          <p className="mt-2 text-sm leading-relaxed text-secondary-foreground sm:text-base">{message}</p>
        </div>
        {(checking || step === "review") && <ol className="space-y-2 text-sm" aria-live="polite">
          {checks.map(([working, done], index) => {
            const complete = !checking || index < progress;
            const active = checking && index === progress;
            const Icon = complete ? CheckCircle2 : active ? paused ? CirclePause : LoaderCircle : Circle;
            return <li key={done} className={`flex items-center gap-2.5 ${active || complete ? "" : "text-muted-foreground"}`}>
              <Icon aria-hidden size={16} className={`shrink-0 ${complete ? "text-healthy" : active && !paused ? "motion-safe:animate-spin text-primary" : ""}`} />
              {complete ? done : working}
            </li>;
          })}
        </ol>}
        {notice && <p role="status" className="text-sm">{notice}</p>}
        {paused && !repaired && <p className="text-sm text-muted-foreground">Resume agents to continue.</p>}
        <div className="flex flex-wrap gap-2">
          {step === "broken" && <Button className={action} disabled={paused} onClick={() => visit("missing", "checking")}>
            Check the link <ArrowRight />
          </Button>}
          {step === "review" && <Button className={action} disabled={paused} onClick={() => visit("help", "fixed")}>
            Replace one link <ArrowRight />
          </Button>}
          {(checking || step === "review") && <Button variant="outline" className={action} onClick={() => visit("help", "broken")}>
            Withdraw permission
          </Button>}
          {repaired && <Button variant="outline" className={action} onClick={() => visit("help", "broken")}>
            <Undo2 /> Undo link change
          </Button>}
        </div>
        <aside className="flex items-start gap-2.5 border-t border-border pt-4 text-sm">
          <Clock3 size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
          <div><h3 className="font-medium">Signup test unchanged</h3>
            <p className="mt-1 text-muted-foreground">This repair covers only the help link. The signup form stays the same.</p>
          </div>
        </aside>
      </section>
      <div ref={preview} tabIndex={-1} role="region" aria-label="Pinwell sample library"
        className="min-w-0 overflow-hidden rounded-panel border border-border bg-card shadow-raise outline-none">
        <img src={pinwell} alt="" className="h-28 w-full object-cover sm:h-40" />
        <div className="space-y-4 p-5 sm:p-6" aria-live="polite">
          <p className={label}><BookMarked size={16} /> Pinwell <ChevronRight size={14} />
            {current === "library" ? "Reading list" : current === "paper" || current === "collections" ? "Sample paper" : "Help center"}
          </p>
          {current === "help" && <>
            <h2 className={title}>Building your library</h2>
            <Button variant={repaired ? "default" : "outline"} className={action} onClick={() => visit(repaired ? "guide" : "missing")}>
              Save a paper from your browser <ArrowRight />
            </Button>
          </>}
          {current === "missing" && <>
            <h2 className={title}>404 · Guide not found</h2>
            <p className={label}><Link2Off size={16} className="shrink-0 text-warn" /> Save a paper from your browser</p>
            {step === "review" && <div className="space-y-2 rounded-control bg-accent-soft p-4 text-sm">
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
                  {name}{i === 0 && <span className="ml-auto flex shrink-0 items-center gap-1 text-healthy"><Check size={15} /> Saved</span>}
                </li>)}
            </ul>
          </>}
        </div>
      </div>
  </div>;
}

function Instructions() {
  return <p>Open the paper in your browser, choose <strong>Save to Pinwell</strong>, then select a collection.</p>;
}
