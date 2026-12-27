import { useId, useState, type MouseEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, Lightbulb, UserRound } from "lucide-react";
import { Link } from "react-router-dom";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { hiddenFindings } from "@shared/finding-value";
import {
  BRIEF_SECTIONS, BUSINESS_MODELS, conflictDependents, dependents, MAX_STATEMENT, STATED_SECTIONS,
  type Belief, type BeliefKind, type Brief, type BriefChange, type BriefSection, type BriefWrite, type BusinessModel,
  type Dependent, type ProductBriefView, type RecheckReason, type StatedSection,
} from "@shared/product-brief";
import type { FindingDecisions } from "@/components/ExecutiveFindingsList";
import { ReadingColumn } from "@/components/surface/SectionLayout";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useCanEditWorkspace, useOwnerMutation, useTowerApi, useVerifiedDemoMode } from "@/lib/browser-context";
import { formatCalendarDate, formatTimestamp } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useAssetTabPath } from "./AssetTabs";

const SECTIONS: Record<BriefSection, string> = {
  customers: "Customers", business: "Business model", journeys: "Key journeys", tests: "Active tests", constraints: "Constraints",
};

const KINDS: Record<BeliefKind, { label: string; icon: typeof Eye; badge: string }> = {
  instruction: { label: "Founder instruction", icon: UserRound, badge: "border-foreground bg-foreground text-background" },
  observation: { label: "Observation", icon: Eye, badge: "border-border bg-muted text-foreground" },
  inference: { label: "Inference", icon: Lightbulb, badge: "border-dashed border-muted-foreground bg-transparent text-muted-foreground" },
};

const CHANGES: Record<BriefChange["change"], string> = {
  new: "New", replaced: "Replaced", recheck: "Needs another look", contradicted: "Contradicted", settled: "Holds again", ended: "No longer concluded",
};

const isDay = (at: string) => /^\d{4}-\d{2}-\d{2}$/u.test(at);
/** A reporting day is the provider's; an instant is shown on the reader's day. */
const day = (at: string) => isDay(at) ? formatCalendarDate(at)
  : new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric" }).format(Date.parse(at));
const Day = ({ at }: { at: string }) => <time dateTime={at} title={isDay(at) ? undefined : formatTimestamp(at)}>{day(at)}</time>;

function reasonText(reason: RecheckReason): string {
  switch (reason.code) {
    case "release": return `${reason.label} shipped on ${day(reason.at)}, after this evidence.`;
    case "refused": return `${reason.label} refused the last read.${reason.at ? ` It last answered on ${day(reason.at)}.` : ""}`;
    case "off": return `${reason.label} is turned off for this product.`;
    case "missing": return `${reason.label} no longer reports this.`;
    case "old": return `${reason.label} last covered ${day(reason.at)}.`;
  }
}

const disclosure = "cursor-pointer py-3 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring";
const link = "inline-flex min-h-11 items-center font-medium underline underline-offset-4 sm:min-h-0";

interface Props {
  data: AssetDetailFor<"overview">;
  decisions: FindingDecisions;
  /** Opens the list that holds every recommendation of this product. */
  showAllFindings: () => void;
}

/** Who the product serves, how it earns, and what each conclusion rests on. */
export function ProductBrief(props: Props) {
  const { asset } = props.data;
  // The browser sample holds saved reports only, and a brief is not one.
  const sample = useVerifiedDemoMode();
  if (sample || asset.isOs || asset.status === "retired") return null;
  return <BriefReader key={asset.id + asset.createdAt} {...props} />;
}

type Draft = { section: StatedSection; text: string; models: BusinessModel[]; expect: number };

function BriefReader({ data, decisions, showAllFindings }: Props) {
  const { asset, executive } = data;
  const api = useTowerApi();
  const queries = useQueryClient();
  const writable = useCanEditWorkspace();
  const queryKey = ["product-brief", asset.id, asset.createdAt];
  const read = useQuery({ queryKey, queryFn: ({ signal }) => api.fetchProductBrief(asset.id, signal), staleTime: 60_000 });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const change = useOwnerMutation({
    mutationFn: (write: BriefWrite) => api.saveProductBrief(asset.id, write),
    onSuccess: (saved: ProductBriefView) => { queries.setQueryData(queryKey, saved); setDraft(null); setFailure(null); },
    onError: async (error: Error) => {
      if (!(error instanceof ApiError && error.code === "brief_changed")) {
        setFailure("Couldn’t save. Reload to check for changes.");
        return;
      }
      // What the person typed stays; only the version it answers moves on.
      const newest = (await read.refetch()).data;
      if (newest) setDraft(current => current && { ...current, expect: newest.version });
      setFailure("Someone else saved this brief first. The newest version is shown now. Check it, then save again.");
    },
  }, queries);

  const view = read.data;
  if (!view) return (
    <Frame>
      {read.isError
        ? <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">Couldn’t read the product brief.
          <Button variant="outline" size="sm" onClick={() => void read.refetch()}>Try again</Button></div>
        : <div className="text-sm text-muted-foreground">Loading…</div>}
    </Frame>
  );

  const { current, version, saved, changes } = view;
  const send = (write: { save: true } | { withdraw: StatedSection } | { remove: string }) =>
    change.mutate({ createdAt: asset.createdAt, expect: version, ...write });
  const edit = (section: StatedSection) => {
    const stated = current.beliefs.find(belief => belief.kind === "instruction" && belief.key === `${section}.founder`);
    setFailure(null);
    setDraft(before => ({ section, text: stated?.statement ?? "", models: stated?.models ?? [], expect: before?.expect ?? version }));
  };
  const hidden = new Set(executive ? hiddenFindings(executive, decisions.current) : []);
  const findings = (executive?.items ?? []).filter(item => !hidden.has(item) && decisions.decisionOf(item.key) !== "dismissed");
  const recommendations = (rows: Dependent[]) => <Recommendations rows={rows} asset={asset.id} showAllFindings={showAllFindings} />;

  return (
    <Frame caption={saved ? <>Version {version} · saved <Day at={saved.savedAt} /> by {saved.by}</> : "Not saved yet"}>
      {changes.length > 0 && <details className="border-t border-border">
        <summary className={disclosure}>{changes.length} {changes.length === 1 ? "change" : "changes"} since version {version}</summary>
        <Changes rows={changes} />
      </details>}

      <Conflicts brief={current}>{pair => recommendations(conflictDependents(pair, current.beliefs, findings))}</Conflicts>

      <BriefBody brief={current} actions={belief => <>
        {recommendations(dependents(belief, findings))}
        {writable && belief.kind === "instruction" && isStated(belief) && <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={change.isPending} onClick={() => edit(belief.section as StatedSection)}>Edit instruction</Button>
          <Button variant="ghost" size="sm" disabled={change.isPending} onClick={() => send({ withdraw: belief.section as StatedSection })}>Withdraw</Button>
        </div>}
        {writable && version > 0 && belief.carried &&
          <Button variant="ghost" size="sm" disabled={change.isPending} onClick={() => send({ remove: belief.key })}>Remove from the brief</Button>}
      </>} />

      {writable && (draft
        ? <StatementForm draft={draft} pending={change.isPending} pick={edit} update={setDraft} cancel={() => { setDraft(null); setFailure(null); }}
          submit={() => change.mutate({ createdAt: asset.createdAt, expect: draft.expect, statement: { section: draft.section, text: draft.text.trim(),
            ...(draft.section === "business" && draft.models.length ? { models: draft.models } : {}) } })} />
        : <div className="flex flex-wrap items-center gap-2">
          {(!version || changes.length > 0) && <Button variant="outline" disabled={change.isPending} onClick={() => send({ save: true })}>Save version {version + 1}</Button>}
          <Button variant="ghost" disabled={change.isPending} onClick={() => edit(current.unknown.map(row => row.section).find(isStatedSection) ?? "customers")}>State an instruction</Button>
        </div>)}
      {failure && <div role="alert" className="text-sm text-error">{failure}</div>}
      {read.isError && !failure && <div role="status" className="text-sm text-warn">The newest read failed. This brief is from {formatTimestamp(current.asOf)}.</div>}

      {version > 0 && <Versions asset={asset.id} view={view} queryKey={queryKey} />}
      <details className="border-t border-border">
        <summary className={disclosure}>How this brief is written</summary>
        <div className="space-y-2 pb-3 text-sm text-muted-foreground">
          <p>Read from stored reports and settings at {formatTimestamp(current.asOf)}.</p>
          <p>A founder instruction is what a person in this workspace stated or decided. An observation is what a report or a saved setting says. An inference is what Notice concludes from one of those, and it can be wrong.</p>
          <p>Opening this page saves nothing. Once a version is saved, an hourly check saves another when a release or a source changes a conclusion. Saved versions are never changed; only Erase history empties them.</p>
        </div>
      </details>
    </Frame>
  );
}

function Frame({ caption, children }: { caption?: ReactNode; children: ReactNode }) {
  const id = useId();
  return <section id="brief" aria-labelledby={id} className="scroll-mt-4" data-product-brief="">
    <ReadingColumn className="@container flex flex-col gap-3">
      <SectionLabel id={id} title="Product brief" caption={caption} />
      {children}
    </ReadingColumn>
  </section>;
}

const isStatedSection = (section: BriefSection): section is StatedSection => (STATED_SECTIONS as readonly string[]).includes(section);
/** What a founder said here, as opposed to a goal or a limit saved elsewhere. */
const isStated = (belief: Belief) => isStatedSection(belief.section) && belief.key === `${belief.section}.founder`;

/** The five sections. A section with no conclusion says so, and what would answer it. */
function BriefBody({ brief, actions }: { brief: Brief; actions?: (belief: Belief) => ReactNode }) {
  return <dl className="m-0 divide-y divide-border border-y border-border">
    {BRIEF_SECTIONS.map(section => {
      const beliefs = brief.beliefs.filter(belief => belief.section === section);
      const unknown = brief.unknown.find(row => row.section === section);
      return <div key={section} data-brief-section={section} className="grid gap-x-6 py-2 @2xl:grid-cols-[9rem_minmax(0,1fr)]">
        <dt className="py-2 text-sm font-semibold">{SECTIONS[section]}</dt>
        <dd className="m-0 min-w-0">
          {beliefs.length ? <ul className="m-0 list-none divide-y divide-border/60 p-0">
            {beliefs.map(belief => <BeliefRow key={belief.key} belief={belief} brief={brief}>{actions?.(belief)}</BeliefRow>)}
          </ul> : unknown && <div className="py-2 text-sm"><span className="font-medium">Not known yet.</span>{" "}
            <span className="text-muted-foreground">{unknown.answer}</span></div>}
        </dd>
      </div>;
    })}
  </dl>;
}

function BeliefRow({ belief, brief, children }: { belief: Belief; brief: Brief; children?: ReactNode }) {
  const { kind, statement, recheck, contradictedBy, sources, replaced, by, since, until } = belief;
  return <li className="m-0" data-belief={belief.key} data-belief-kind={kind}>
    <details className="group">
      <summary className="grid min-h-11 cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto] gap-x-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 space-y-1">
          <span className="block wrap-anywhere">{statement}</span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <Kind kind={kind} />
            {by && <span>{by}</span>}
            <Day at={kind === "instruction" ? since : newest(belief) ?? since} />
          </span>
          {recheck.length > 0 && <span className="block text-xs text-warn"><span className="font-semibold">Needs another look.</span> {recheck.map(reasonText).join(" ")}</span>}
          {contradictedBy.length > 0 && <span className="block text-xs text-warn"><span className="font-semibold">Contradicted by:</span>{" "}
            {contradictedBy.map(key => brief.beliefs.find(other => other.key === key)?.statement ?? "").join(" ")}</span>}
        </span>
        <span aria-hidden className="self-start text-muted-foreground group-open:rotate-90 motion-safe:transition-transform">›</span>
      </summary>
      <div className="flex flex-col items-start gap-3 pb-3 text-sm">
        <Sources sources={sources} />
        <p className="text-xs text-muted-foreground">
          Concluded <Day at={since} />{until ? <> · holds until <Day at={until} /></> : null}
        </p>
        {replaced && <p className="text-xs text-muted-foreground wrap-anywhere">
          Replaced: “{replaced.statement}” ({KINDS[replaced.kind].label.toLowerCase()}, <Day at={replaced.since} />)
        </p>}
        {children}
      </div>
    </details>
  </li>;
}

const newest = (belief: Pick<Belief, "sources">) => belief.sources.map(source => source.at).filter(at => at !== null).sort().at(-1);

function Kind({ kind }: { kind: BeliefKind }) {
  const { label, icon: Icon, badge } = KINDS[kind];
  return <Badge variant="outline" className={badge}><Icon className="size-3" aria-hidden />{label}</Badge>;
}

function Sources({ sources }: Pick<Belief, "sources">) {
  return <ul className="m-0 list-none space-y-2 p-0">
    {sources.map((source, index) => <li key={index} className="m-0 text-sm wrap-anywhere" data-brief-source={source.id}>
      <span className="font-medium">{source.label}</span>
      <span className="ml-2 text-xs text-muted-foreground">
        {source.from && source.at ? <><Day at={source.from} /> to <Day at={source.at} /></> : source.at ? <Day at={source.at} /> : "Date unknown"}
        {" · "}{source.scope}
      </span>
      <p className="text-muted-foreground tabular-nums">{source.detail}</p>
    </li>)}
  </ul>;
}

/** Both sides of every disagreement, and what rests on either. */
function Conflicts({ brief, children }: { brief: Brief; children?: (pair: [string, string]) => ReactNode }) {
  if (!brief.conflicts.length) return null;
  return <section aria-label="Conflicting evidence" className="space-y-3 border-t border-border pt-3" data-brief-conflicts="">
    <h3 className="text-sm font-semibold text-warn">Conflicting evidence</h3>
    {brief.conflicts.map(pair => <div key={pair.join()} className="space-y-2">
      <div className="grid gap-x-6 gap-y-3 @2xl:grid-cols-2">
        {pair.map(key => brief.beliefs.find(belief => belief.key === key)).map(belief => belief && <div key={belief.key} className="min-w-0 space-y-1.5">
          <Kind kind={belief.kind} />
          <p className="text-sm font-medium wrap-anywhere">{belief.statement}</p>
          <Sources sources={belief.sources} />
        </div>)}
      </div>
      {children?.(pair)}
    </div>)}
  </section>;
}

/** The recommendations listed on this page that use the evidence above. */
function Recommendations({ rows, asset, showAllFindings }: { rows: Dependent[]; asset: string; showAllFindings: () => void }) {
  const tabPath = useAssetTabPath();
  if (!rows.length) return <p className="text-xs text-muted-foreground">No listed recommendation uses this evidence.</p>;
  const open = (event: MouseEvent, key: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const find = () => [...document.querySelectorAll<HTMLElement>("[data-finding-row],[data-finding]")]
      .find(row => row.dataset.findingRow === key || row.dataset.finding === key);
    if (!find()) flushSync(showAllFindings);
    const row = find();
    if (!row) return;
    event.preventDefault();
    row.scrollIntoView?.({ block: "center" });
    row.querySelector<HTMLElement>("summary, button")?.focus({ preventScroll: true });
  };
  return <div className="text-sm">
    <p className="font-medium">Recommendations that depend on this</p>
    <ul className="m-0 list-none p-0">{rows.map(row => <li key={row.key} className="m-0">
      <Link className={cn(link, "wrap-anywhere")} to={tabPath(asset, "overview") + "#insights"} onClick={event => open(event, row.key)}>{row.title}</Link>
      <span className="block text-xs text-muted-foreground">{row.why}</span>
    </li>)}</ul>
  </div>;
}

function Changes({ rows }: { rows: BriefChange[] }) {
  return <ul className="m-0 list-none space-y-2 p-0 pb-3 text-sm">
    {rows.map(row => <li key={row.key} className="m-0 wrap-anywhere">
      <span className="font-medium">{CHANGES[row.change]}</span> · {SECTIONS[row.section]} · {row.statement}
      {row.was && row.was !== row.statement && <span className="block text-xs text-muted-foreground">Was: {row.was}</span>}
    </li>)}
  </ul>;
}

function StatementForm({ draft, pending, pick, update, submit, cancel }: {
  draft: Draft; pending: boolean; pick: (section: StatedSection) => void; update: (draft: Draft) => void; submit: () => void; cancel: () => void;
}) {
  const id = useId();
  const { section, text, models } = draft;
  const toggle = (model: BusinessModel) => update({ ...draft, models: models.includes(model) ? models.filter(row => row !== model)
    : model === "none" ? ["none"] : [...models.filter(row => row !== "none"), model] });
  return <form aria-label="State an instruction" className="space-y-3 text-sm"
    onSubmit={event => { event.preventDefault(); if (text.trim()) submit(); }}>
    <div className="space-y-1"><label className="font-medium" htmlFor={id + "-about"}>About</label>
      <select id={id + "-about"} className={cn(fieldClass, "block w-full")} value={section} disabled={pending} onChange={event => pick(event.target.value as StatedSection)}>
        {STATED_SECTIONS.map(option => <option key={option} value={option}>{SECTIONS[option]}</option>)}
      </select>
    </div>
    <div className="space-y-1"><label className="font-medium" htmlFor={id}>What is true, in your words</label>
      <textarea id={id} required rows={3} maxLength={MAX_STATEMENT} className={cn(fieldClass, "block w-full resize-y")} value={text} disabled={pending}
        onChange={event => update({ ...draft, text: event.target.value })} />
    </div>
    {section === "business" && <fieldset className="m-0 border-0 p-0"><legend className="font-medium">How it earns</legend>
      <p className="text-xs text-muted-foreground">Compared with the revenue its sources report.</p>
      <div className="flex flex-wrap gap-x-5">{(Object.keys(BUSINESS_MODELS) as BusinessModel[]).map(model =>
        <label key={model} className="flex min-h-11 items-center gap-2">
          <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={models.includes(model)} disabled={pending} onChange={() => toggle(model)} />
          {BUSINESS_MODELS[model].label}
        </label>)}</div>
    </fieldset>}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="submit" disabled={pending || !text.trim()}>Save instruction</Button>
      <Button type="button" variant="ghost" disabled={pending} onClick={cancel}>Cancel</Button>
      <span className="text-xs text-muted-foreground">Saved with your name and today’s date. It gives no permission to publish.</span>
    </div>
  </form>;
}

const PAGE = 20;

/** Every saved version, newest first. None is ever changed or dropped, so an
 * older one than the list names is still one press away. */
function Versions({ asset, view, queryKey }: { asset: string; view: ProductBriefView; queryKey: readonly unknown[] }) {
  const [shown, setShown] = useState(PAGE);
  const listed = Array.from({ length: Math.min(shown, view.version) }, (_, index) => view.version - index);
  return <details className="border-t border-border">
    <summary className={disclosure}>Saved versions <span className="text-muted-foreground tabular-nums">{view.version}</span></summary>
    <ol className="m-0 list-none divide-y divide-border/60 p-0">
      {listed.map(version => <VersionRow key={version} asset={asset} version={version} queryKey={queryKey} summary={view.versions.find(row => row.version === version)} />)}
    </ol>
    {listed.length < view.version && <Button variant="ghost" size="sm" onClick={() => setShown(shown + PAGE)}>Show older versions</Button>}
  </details>;
}

function VersionRow({ asset, version, summary, queryKey }: {
  asset: string; version: number; summary: ProductBriefView["versions"][number] | undefined; queryKey: readonly unknown[];
}) {
  const api = useTowerApi();
  const [open, setOpen] = useState(false);
  const read = useQuery({ queryKey: [...queryKey, version], enabled: open, staleTime: Infinity,
    queryFn: ({ signal }) => api.fetchBriefVersion(asset, version, signal) });
  const entry = read.data ?? summary;
  return <li className="m-0" data-brief-version={version}>
    <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className={disclosure}>Version {version}
        {entry && <span className="ml-2 text-xs font-normal text-muted-foreground"><Day at={entry.savedAt} /> · {entry.by} · {entry.changes.length} {entry.changes.length === 1 ? "change" : "changes"}</span>}
      </summary>
      {!open ? null : read.isError ? <p role="alert" className="pb-3 text-sm">Couldn’t read this version. Close it and open it again.</p>
        : !read.data ? <p className="pb-3 text-sm text-muted-foreground">Loading…</p>
        : <div className="space-y-3 pb-3">
          <Changes rows={read.data.changes} />
          <Conflicts brief={read.data.brief} />
          <BriefBody brief={read.data.brief} />
        </div>}
    </details>
  </li>;
}
