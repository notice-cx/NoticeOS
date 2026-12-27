import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { checkConflict, MAX_CHECK, type CheckProposal, type FirstCheckWrite, type HandoffBlocker, type HandoffTask } from "@shared/first-check";
import { findingTaskKey } from "@shared/finding-task";
import { corrections } from "@shared/product-goal";
import { TASK_PROJECTS_PATH, taskActorLabel } from "@shared/tasks";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api";
import { useBrowserRuntime, useOwnerMutation } from "@/lib/browser-context";
import { formatCalendarDate, formatTimestamp } from "@/lib/format";
import { useProductTaskPath } from "@/lib/product-task-links";
import type { understandProduct } from "@/lib/product-understanding";

type Data = AssetDetailFor<"overview"> | AssetDetailFor<"sources">;
type Review = ReturnType<typeof understandProduct>;
type Unstamped<T> = T extends unknown ? Omit<T, "createdAt"> : never;

/** What the page suggests now, with the row it came from, so that its task shows on that row too. */
function proposal(data: Data, { plan, work }: Review): CheckProposal {
  const clip = (value: string) => value.length <= MAX_CHECK ? value : value.slice(0, MAX_CHECK - 1).trimEnd() + "…";
  const finding = work?.source.kind === "finding" && "executive" in data
    ? data.executive?.items.find(item => item.key === work.source.key) : undefined;
  const alert = work?.source.kind === "alert" ? data.flags.open.find(item => String(item.id) === work.source.key) : undefined;
  const row = finding ? { ...findingTaskKey(finding), rule: finding.key }
    : alert && work ? { ...work.source, rule: alert.ruleId } : null;
  return {
    check: clip(work ? `${plan.next} ${work.stop}` : plan.next),
    evidence: clip([plan.evidence, plan.access].filter(Boolean).join(" ")),
    subject: work ? clip(work.title) : null,
    source: row && { noticeos_kind: row.kind, noticeos_rule: row.rule, noticeos_key: row.key },
  };
}

interface Destination { to: string; label: string }
const PROJECTS: Destination = { to: TASK_PROJECTS_PATH, label: "Open Task projects" };

function remedy(blocker: HandoffBlocker, product: string): { missing: string; fix: string; open: Destination | null } {
  switch (blocker.kind) {
    case "work-paused": return { open: { to: "/agents", label: "Open Agents" }, missing: `Agent work is paused for ${product}.`,
      fix: "Resume it on Agents, then send the check." };
    case "not-connected": return { open: PROJECTS, missing: "Ntasks is not connected to this workspace.",
      fix: "Connect it in Task projects, then send the check." };
    case "key-refused": return { open: PROJECTS, missing: "Ntasks refused the saved service credential.",
      fix: "Make a new one in Ntasks and replace it in Task projects." };
    case "misconfigured": return { open: PROJECTS, missing: "The Ntasks connection or its project list is not valid.",
      fix: "Check the connection, and that no two products share a task prefix." };
    case "not-answering": return { open: null, missing: "Ntasks is not answering.", fix: "Try again in a few minutes." };
    case "not-mapped": return { open: PROJECTS, missing: `${product} has no task project.`,
      fix: "Add a row for it in Task projects with the prefix of its Ntasks project." };
    case "project-not-reached": return { open: PROJECTS, missing: `The saved credential reaches no Ntasks project with the prefix “${blocker.prefix}”.`,
      fix: "Correct the prefix, or replace the credential with one that also reaches that project." };
    case "read-only": return { open: PROJECTS, missing: `The saved credential can read ${blocker.project} but cannot add tasks to it.`,
      fix: "Make a credential in Ntasks with write access to that project and replace the saved one." };
    case "project-changed": return { open: PROJECTS, missing: `This check was sent to the Ntasks project ${blocker.project}, which the product no longer uses.`,
      fix: "Link the product to that project again to find out whether the task exists." };
    case "task-refused": return { open: PROJECTS, missing: "Ntasks refused the task, so none was created.",
      fix: "Check that the project is still active in Ntasks and that the credential can add tasks to it." };
  }
}

function progressText({ stage, agent, since }: HandoffTask): string {
  const name = agent && taskActorLabel(agent);
  // Ntasks records a person by an account number or an email address, which this page does not show.
  const who = name && !/@|[0-9a-f]{8}-/iu.test(name) ? name : "Someone", when = since ? " " + formatTimestamp(since) : "";
  switch (stage) {
    case "waiting": return "Waiting for an agent to pick it up.";
    case "working": return `${who} is working on it.${when && " Started" + when + "."}`;
    case "interrupted": return `Work stopped before it was finished.${when && " Last activity" + when + "."} The next agent continues from the same task.`;
    case "needs-person": return "Waiting for a person. Open the task to answer.";
    case "finished": return `Finished.${when && " Closed" + when + "."}`;
    case "dropped": return `Closed without finishing.${when && " Closed" + when + "."}`;
    case "missing": return "Ntasks no longer shows this task to Notice.";
    case "unread": return "Its progress can’t be read from Ntasks right now.";
  }
}

const LIVE: ReadonlySet<HandoffTask["stage"]> = new Set(["waiting", "working", "interrupted", "needs-person", "unread"]);

/** Approving the suggested check and following the one task it becomes. `held`:
 * the week's plan keeps improvements back here, so nothing new is offered. */
export function CheckHandoff({ data, goalVersion, review, held }: { data: Data; goalVersion: number; review: Review; held?: boolean }) {
  const { queries, api } = useBrowserRuntime();
  const taskPath = useProductTaskPath();
  const { id, createdAt } = data.asset;
  const queryKey = ["first-check", id, createdAt, goalVersion];
  const read = useQuery({ queryKey, queryFn: ({ signal }) => api.fetchFirstCheck(id, signal), retry: false,
    refetchInterval: ({ state }) => state.data?.approved?.progress === "sending" ? 4_000
      : state.data?.task && LIVE.has(state.data.task.stage) ? 60_000 : false }, queries);
  const write = useOwnerMutation({
    mutationFn: (change: Unstamped<FirstCheckWrite>) => api.sendFirstCheck(id, { createdAt, ...change } as FirstCheckWrite),
    onSuccess: value => { queries.setQueryData(queryKey, value); },
    onError: error => {
      void queries.invalidateQueries({ queryKey });
      if (error instanceof ApiError && error.status === 409) void queries.invalidateQueries({ queryKey: ["asset-detail", id] });
    },
  }, queries);
  const handoff = read.data;
  if (!handoff) return read.isError ? <div className="space-y-2 pt-2">
    <p role="alert">Couldn’t read whether this check was sent.</p>
    <Button variant="outline" onClick={() => void read.refetch()}>Try again</Button>
  </div> : null;

  const { approved, task, blocker, earlier } = handoff;
  const suggested = proposal(data, review);
  const current = approved && !approved.outdated ? approved : null;
  const waits = checkConflict(review.active, suggested, review.work?.mode === "protect" ? "harm" : null);
  const next: CheckProposal | null = !waits ? suggested : review.active && review.later ? { check: review.later, subject: null, source: null,
    evidence: `A correction on ${formatCalendarDate(new Date(review.active.at).toISOString().slice(0, 10))} · ${corrections[review.active.reason].label}.` } : null;
  const offered = !current && !held && review.work?.mode !== "wait" && !review.work?.task;
  const fix = current && blocker ? remedy(blocker, id) : null;
  const send = (label: string) => <Button disabled={write.isPending} variant={fix ? "outline" : "default"}
    onClick={() => write.mutate({ send: current!.id })}>{write.isPending ? "Sending…" : label}</Button>;
  return <div className="space-y-2 pt-2" aria-live="polite">
    {approved?.outdated && <p>The goal or its correction changed after a check was approved. That check was not sent.</p>}
    {offered && waits && <p>This check waits for a correction. {waits}{next && " The correction’s own check can go first: " + next.check}</p>}
    {offered && next && <>
      <Button disabled={write.isPending} onClick={() => write.mutate({ expect: handoff.version, goalVersion, ...next })}>
        {write.isPending ? "Sending…" : "Approve and send to an agent"}</Button>
      <p className="text-xs text-muted-foreground">Creates one task in Ntasks to investigate and report back. Publishing needs separate approval.</p>
    </>}
    {current && current.check !== suggested.check && <p><span className="font-medium">Approved check</span> · {current.check}</p>}
    {current?.progress === "saved" && <>
      <p className="font-medium">Approved, not sent</p>
      {fix ? <p>{fix.missing} {fix.fix} Your approval is saved.</p> : <p>Your approval is saved. Send it when you are ready.</p>}
    </>}
    {current?.progress === "sending" && <p>Sending this check to Ntasks…</p>}
    {current?.progress === "unconfirmed" && <>
      <p className="font-medium">Sent, not confirmed</p>
      <p>{fix ? `${fix.missing} ${fix.fix}` : "Ntasks may already have this task."} Checking again looks for it first, so there is never a second one.</p>
    </>}
    {current?.progress === "filed" && <>
      {task && <>
        <Link className="inline-flex min-h-11 items-center font-medium underline underline-offset-4" to={taskPath(task.id)}>Open task {task.id}</Link>
        <p>{progressText(task)}</p>
        {task.result && <p className="whitespace-pre-line"><span className="font-medium">Result</span> · {task.result}</p>}
      </>}
      <p className="text-xs text-muted-foreground">Investigation only. Publishing needs separate approval.</p>
    </>}
    {(current?.progress === "saved" || current?.progress === "unconfirmed") && <div className="flex flex-wrap items-center gap-2">
      {send(current.progress === "saved" ? "Send to an agent" : "Check again")}
      {fix?.open && <Button asChild><Link to={fix.open.to}>{fix.open.label}</Link></Button>}
    </div>}
    {write.error && <p role="alert" className="text-error">{write.error instanceof ApiError ? write.error.message
      : "Notice did not answer. Nothing is lost: this shows what was saved."}</p>}
    {earlier && <p className="text-muted-foreground">For an earlier goal, “{earlier.goal}”, an agent received{" "}
      <Link className="underline underline-offset-4" to={taskPath(earlier.taskId)}>{earlier.taskId}</Link>.</p>}
  </div>;
}
