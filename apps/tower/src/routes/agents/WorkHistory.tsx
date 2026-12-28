import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { MAX_DIRECTION, runControls, WORK_STATES, type AgentRun, type AgentWorkPause, type RunAction, type WorkState } from "@shared/agent-runs";
import { formatAge } from "@shared/freshness";
import { AgentMark } from "@/components/AgentMark";
import { EmptyState } from "@/components/EmptyState";
import { CONNECTED_AGENTS_ITEM } from "@/components/nav-items";
import { ReadFailed } from "@/components/ReadFailed";
import { STATE_TONE, StateChip, type StateTone } from "@/components/StateChip";
import { StatusBanner } from "@/components/surface/StatusBanner";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { useCachedSite } from "@/hooks/useSiteIcons";
import { useWork } from "@/hooks/useWork";
import { useWorkflows } from "@/hooks/useWorkflows";
import type { ConnectedAgent } from "@/lib/agent-access";
import { useCustomerServer, useCanEditWorkspace, useOwnerMutation, useTowerApi } from "@/lib/browser-context";
import { formatInt, formatTimestamp } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ANALYSIS_QUERY, useAnalysisRequestKey } from "@/routes/workflows/analysis-workflow-links";
import { PANEL } from "./agent-panels";
import { GROUPS, workEntries, type WorkEntry } from "./work-entries";

const AGENT_WORK_QUERY = ["agent-work"];
const FINISHED_SHOWN = 5;
/** Only Notice's own reading is drawn as good or bad. What an agent reported
 * stays in plain ink, and what nobody can confirm asks for attention. */
const TONE: Partial<Record<WorkState, StateTone>> = {
  verified: "connected", missed: "critical", errored: "critical", stale: "caution", unknown: "caution", "stop-requested": "caution", decision: "caution", blocked: "caution",
};

export function WorkHistory({ nowMs, tasks }: { nowMs: number; tasks: boolean }) {
  const api = useTowerApi();
  const writable = useCanEditWorkspace();
  const nameOf = useProductName();
  const customer = useCustomerServer();
  const work = useWork({ watch: false, enabled: tasks });
  const workflows = useWorkflows();
  const agents = useQuery({ queryKey: ["connected-agents"], queryFn: ({ signal }) => api.fetchConnectedAgents(signal) });
  const read = useQuery({ queryKey: AGENT_WORK_QUERY, queryFn: ({ signal }) => api.fetchAgentWork(signal), refetchInterval: 30_000, refetchOnWindowFocus: true });
  const [all, setAll] = useState(false);
  if (!read.data) return read.isError ? <ReadFailed title="Couldn’t load agent work" subject="read:agent-work" error={read.error} retrying={read.isFetching} onRetry={() => void read.refetch()} />
    : <p role="status" data-status-for="read:agent-work" className="text-sm text-muted-foreground">Loading agent work…</p>;
  const { pause, more } = read.data;
  const groups = workEntries({ agentWork: read.data, readAgo: nowMs - read.dataUpdatedAt, work: tasks ? work.data : undefined, workFailed: work.isError, workflows: workflows.data, agents: agents.data, now: nowMs, customer });
  const shown = GROUPS.filter(({ id }) => groups[id].length > 0);
  const unread = tasks ? work.data?.projects.filter(project => !project.ok).map(project => project.name) ?? [] : [];
  return <section aria-labelledby="work-history" className={cn(PANEL, "@container")}>
    <SectionLabel id="work-history" title="Work history" caption="Work by Notice and your connected agents">
      {writable && !pause.all ? <PauseButton pause={pause} paused confirm label="Pause all agent work" /> : null}
    </SectionLabel>
    <StatusBanner open={read.isError} severity="warn" subject="agent-work:refresh" lead="Couldn’t refresh agent work">Showing the last successful read.</StatusBanner>
    <StatusBanner open={unread.length > 0} severity="warn" subject="agent-work:projects" lead="Some tasks are missing">{unread.join(", ")} could not be read.</StatusBanner>
    <StatusBanner open={more.open} severity="warn" subject="agent-work:older" lead="Older unfinished analyses are not listed">Open them from <Link className="underline underline-offset-4" to="/workflows">Workflows</Link>.</StatusBanner>
    <StatusBanner open={more.unread} severity="warn" subject="agent-work:unread" lead="Some analyses are not listed">Notice could not read who holds them.</StatusBanner>
    {pause.all || pause.products.length ? <div className="flex flex-col gap-2 rounded-control bg-muted/50 p-3 text-sm" role="status" data-status-for="agent-work:pause">
      <p className="max-w-prose"><strong className="font-semibold">{pause.all ? "All agent work is paused." : "Agent work is paused for some products."}</strong>{" "}
        Notice refuses results and proposals from agents until you resume. It does not stop an agent’s app or its tasks in Ntasks.</p>
      {writable ? <div className="flex flex-wrap gap-2">
        {pause.all ? <PauseButton pause={pause} paused={false} label="Resume agent work" /> : null}
        {pause.products.map(product => <PauseButton key={product} pause={pause} paused={false} product={product} label={`Resume work on ${nameOf(product)}`} />)}
      </div> : null}
    </div> : null}
    {shown.length === 0 ? <EmptyState title="No agent work yet" hint="Work appears here once an agent takes a task or a saved analysis starts." /> : null}
    {shown.map(({ id, label }) => {
      const entries = groups[id];
      const visible = id === "finished" && !all ? entries.slice(0, FINISHED_SHOWN) : entries;
      return <section key={id} aria-label={`${label} work`} className="flex min-w-0 flex-col">
        <h3 className="m-0 py-1 text-sm font-semibold">{label} <span className="font-normal text-muted-foreground tabular-nums">{formatInt(entries.length)}{id === "finished" && more.finished ? "+" : ""}</span></h3>
        <ul className="divide-y divide-border border-y border-border">{visible.map(entry => <EntryRow key={entry.key} entry={entry}
          pause={pause} agents={agents.data ?? []} writable={writable} />)}</ul>
        {visible.length < entries.length ? <Button variant="ghost" className="mt-1 self-start max-sm:min-h-11" onClick={() => setAll(true)}>Show {entries.length - visible.length} more</Button> : null}
      </section>;
    })}
  </section>;
}

function useProductName() {
  const siteFor = useCachedSite();
  return (product: string) => siteFor(product)?.displayName ?? product;
}

function EntryRow({ entry, pause, agents, writable }: { entry: WorkEntry; pause: AgentWorkPause; agents: readonly ConnectedAgent[]; writable: boolean }) {
  const nameOf = useProductName();
  const { state, who, at, age, run } = entry;
  const tone = TONE[state] ?? "neutral";
  return <li className="min-w-0"><details className="group">
    <summary className="flex cursor-pointer list-none items-start gap-2 rounded-control py-3 outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
      <ChevronRight aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:transition-transform group-open:rotate-90" />
      <span className="flex min-w-0 flex-1 flex-col gap-1.5 @2xl:flex-row @2xl:items-center @2xl:gap-4">
        <span className="min-w-0 flex-1 wrap-anywhere"><span className="block text-sm font-semibold">{entry.title}</span>
          {entry.products.length ? <span className="block text-xs text-muted-foreground">{entry.products.map(nameOf).join(", ")}</span> : null}</span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground @2xl:justify-end">
          <span className="inline-flex min-w-0 items-center gap-1.5 wrap-anywhere">{who ? <><AgentMark name={who} size="small" />{who}</> : "No agent yet"}</span>
          {at !== null && age !== null ? <time dateTime={new Date(at).toISOString()} title={formatTimestamp(new Date(at).toISOString())} className="tabular-nums">
            {entry.atLabel} {age < 60_000 ? "just now" : `${formatAge(age)} ago`}</time> : <span>Time unknown</span>}
          <StateChip label={WORK_STATES[state].label} tone={tone} subject={`work:${entry.key}`} dot={tone === "neutral" ? "hollow" : "solid"} />
        </span>
      </span>
    </summary>
    <div className="flex min-w-0 flex-col gap-4 pb-5 pl-6">
      {entry.notes.map(note => <p key={note} className={cn("max-w-prose text-sm wrap-anywhere", tone === "caution" && STATE_TONE.caution.text)}>{note}</p>)}
      <dl className="grid max-w-3xl gap-x-4 gap-y-1.5 text-sm @xl:grid-cols-[9rem_minmax(0,1fr)]">
        {[...entry.facts, { label: "Next", value: entry.next }].map(({ label, value }) => <div key={label} className="contents">
          <dt className="text-muted-foreground max-@xl:mt-1">{label}</dt><dd className="m-0 whitespace-pre-wrap wrap-anywhere">{value}</dd></div>)}
      </dl>
      <div className="flex flex-wrap items-center gap-2">
        <Button asChild variant="outline"><Link to={entry.href} aria-label={`${entry.linkLabel}: ${entry.title}`}>{entry.linkLabel}</Link></Button>
        {writable && run && !run.outcome && !pause.all ? run.products.filter(product => !pause.products.includes(product)).map(product =>
          <PauseButton key={product} pause={pause} paused product={product} confirm label={`Pause work on ${nameOf(product)}`} />) : null}
      </div>
      {writable && run ? <RunControls key={run.control.assignment} run={run} agents={agents} /> : null}
    </div>
  </details></li>;
}

function useAgentWorkChange<Input>(mutationFn: (input: Input) => Promise<unknown>, done?: () => void) {
  const cache = useQueryClient();
  return useOwnerMutation<unknown, Error, Input>({ mutationFn, onSuccess: done, onSettled: () => {
    void cache.invalidateQueries({ queryKey: AGENT_WORK_QUERY });
    void cache.invalidateQueries({ queryKey: ANALYSIS_QUERY });
  } });
}

function PauseButton({ pause, paused, product, label, confirm = false }: { pause: AgentWorkPause; paused: boolean; product?: string; label: string; confirm?: boolean }) {
  const api = useTowerApi();
  const [asking, setAsking] = useState(false);
  const change = useAgentWorkChange<void>(() => api.setAgentWorkPause({ expect: pause.version, paused, ...(product === undefined ? {} : { product }) }), () => setAsking(false));
  return <span className="inline-flex flex-wrap items-center gap-2">
    {asking ? <><Button variant="outline" autoFocus disabled={change.isPending} aria-label={`Confirm: ${label}`} onClick={() => change.mutate()}>Confirm pause</Button>
      <Button variant="ghost" disabled={change.isPending} onClick={() => setAsking(false)}>Cancel</Button></>
      : <Button variant="outline" disabled={change.isPending} onClick={() => confirm ? setAsking(true) : change.mutate()} className="h-auto min-h-9 max-w-full whitespace-normal wrap-anywhere">{label}</Button>}
    {change.error ? <span role="alert" className="text-sm text-error">{change.error.message}</span> : null}
  </span>;
}

const RESULT = {
  stop: "Asks the agent to stop. Notice refuses its result from now on, and shows the stop as requested until the agent confirms it.",
  "take-over": "Ends the agent’s hold on this work now. Notice refuses anything it submits later.",
  "hand-over": "Ends the current hold and starts a new assignment. Anyone who held the work before can no longer change it.",
  retry: "Starts a new run from the same saved evidence.",
  replace: "Starts a new run from the same saved evidence. Nobody can finish this one after that.",
};

/** What a person can do to one run. Each control is a write the server carries
 * out against the assignment on screen, and refuses once that has moved on. */
function RunControls({ run, agents }: { run: AgentRun; agents: readonly ConnectedAgent[] }) {
  const api = useTowerApi();
  const requestKey = useAnalysisRequestKey();
  const [open, setOpen] = useState<RunAction | "retry" | null>(null);
  const id = useId();
  const { assignment, holder, seen } = run.control;
  const change = useAgentWorkChange((body: { action: RunAction; direction?: string; clientId?: string }) =>
    api.controlAgentRun(run.workflowId, run.id, { ...body, assignment }), () => setOpen(null));
  const retry = useAgentWorkChange<void>(() => {
    const body = { retryOf: run.id, ...(run.outcome ? {} : { assignment }) };
    return api.startAnalysisRun(run.workflowId, body, requestKey.for(body));
  }, () => { requestKey.confirmed(); setOpen(null); });
  const controls = runControls(run);
  if (controls.length === 0) return null;
  const labels = { stop: "Ask to stop", "take-over": "Take over", "hand-over": holder === "person" ? "Hand to an agent" : "Redirect", retry: run.outcome ? "Retry" : "Start again" };
  const pending = change.isPending || retry.isPending, error = change.error ?? retry.error;
  const reviewers = agents.filter(agent => agent.scopes.includes("analysis:review"));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !open) return;
    if (open === "retry") return retry.mutate();
    if (open !== "hand-over") return change.mutate({ action: open });
    const form = new FormData(event.currentTarget);
    const direction = String(form.get("direction") ?? "").trim(), clientId = String(form.get("agent") ?? "");
    change.mutate({ action: open, ...(direction ? { direction } : {}), ...(clientId ? { clientId } : {}) });
  }
  return <div className="flex min-w-0 max-w-2xl flex-col gap-3 border-t border-border pt-4">
    <div role="group" aria-label={`Change ${run.name}`} className="flex flex-wrap items-center gap-2">
      {controls.map(name => <Button key={name} variant="outline" aria-expanded={open === name} aria-controls={id} disabled={pending} onClick={() => setOpen(open === name ? null : name)}>{labels[name]}</Button>)}
      {seen?.own && !run.outcome ? <Link className="inline-flex items-center px-2 text-sm underline underline-offset-4 max-sm:min-h-11" to={CONNECTED_AGENTS_ITEM.to}>End an agent’s access</Link> : null}
    </div>
    {open ? <form id={id} aria-label={labels[open]} className="flex flex-col gap-3" onSubmit={submit}>
      <p className="text-sm text-muted-foreground">{RESULT[open === "retry" && !run.outcome ? "replace" : open]}</p>
      {open === "hand-over" ? <>
        <label className="grid gap-1 text-sm">Who does it<select name="agent" className={fieldClass}>
          <option value="">Any connected agent that may submit reviews</option>
          {reviewers.map(agent => <option key={agent.clientId} value={agent.clientId}>{agent.name}</option>)}
        </select></label>
        <label className="grid gap-1 text-sm">Direction for the agent (optional)<textarea name="direction" rows={3} maxLength={MAX_DIRECTION} defaultValue={run.control.direction ?? ""} className={fieldClass} /></label>
      </> : null}
      <div className="flex gap-2"><Button type="submit" disabled={pending}>{pending ? "Saving…" : labels[open]}</Button>
        <Button type="button" variant="ghost" disabled={pending} onClick={() => setOpen(null)}>Cancel</Button></div>
    </form> : null}
    {error ? <p role="alert" className="text-sm text-error">{error.message}</p> : null}
  </div>;
}
