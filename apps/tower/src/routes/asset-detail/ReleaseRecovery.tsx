import { useState, type FormEvent, type ReactNode } from "react";
import { OWNER_ONLY_AREAS, RECOVERY_ACTION_MAX, RECOVERY_VERSION_MAX, versionName, type RecordedRelease, type RecoveryStatus,
  type RecoveryStep, type UndoPlan } from "@noticeos/contract/release-recovery";
import { TASK_CHANGE_CLASS_LABELS, TASK_CHANGE_CLASSES, type TaskChangeClass } from "@noticeos/contract/task-change-class";
import type { AssetDetailFor, AssetDetailResponse } from "@shared/asset-detail-views";
import type { RecoveryItem, RecoveryWrite, ReleaseRecoveryView } from "@shared/release-recovery";
import type { Severity } from "@shared/wall";
import { SeverityDot } from "@/components/SeverityDot";
import { StatusBanner } from "@/components/surface/StatusBanner";
import { Panel } from "@/components/surface/Panel";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { useBrowserContext, useCanEditWorkspace, useOwnerMutation } from "@/lib/browser-context";
import { formatCalendarDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useAssetTabPath } from "./AssetTabs";

const UNREADABLE = "The saved release record can’t be read. Hold every change to this product until it can.";
const AREAS = `${OWNER_ONLY_AREAS.slice(0, -1).join(", ")} or ${OWNER_ONLY_AREAS.at(-1)!}`;

const severityOf = ({ state }: RecoveryStatus): Severity | null =>
  state === "failed" ? "error" : ["ask", "unverified", "ready"].includes(state) ? "warn" : null;
const day = (at: number | string) => formatCalendarDate(new Date(at).toISOString().slice(0, 10));
const releaseName = ({ version, title, at }: RecordedRelease) => [version && versionName(version), title, day(at)].filter(Boolean).join(" · ");

/** The product's most urgent release problem, in one line on its Overview. */
export function RecoveryNotice({ data }: { data: AssetDetailFor<"overview"> }) {
  const tabPath = useAssetTabPath();
  const recovery = data.releaseRecovery;
  const first = recovery?.items[0];
  const severity = recovery && !recovery.suspension.known ? "error" : first ? severityOf(first.status) : null;
  return <StatusBanner open={severity !== null} severity={severity} subject={`release-recovery:${data.asset.id}`} lead="Release problem"
    action={{ label: "Review release", to: tabPath(data.asset.id, "activity") }}>
    {recovery?.suspension.known ? first?.status.summary : UNREADABLE}
  </StatusBanner>;
}

/** What a harmful release needs next. Every button records an observation or an
 * answer; none of them changes the product. */
export function ReleaseRecovery({ data, nowMs }: { data: AssetDetailFor<"activity">; nowMs: number }) {
  const { asset } = data;
  const recovery = data.releaseRecovery;
  const { runtime, workspaceRole } = useBrowserContext();
  const editable = useCanEditWorkspace();
  const owner = editable && (runtime.owner.mode === "standalone" || workspaceRole === "owner");
  const me = runtime.owner.mode === "hosted" ? runtime.owner.principalId : null;
  const [opening, setOpening] = useState(false);
  const save = useOwnerMutation({
    mutationFn: (change: Pick<RecoveryWrite, "release" | "subject" | "step">) =>
      runtime.api.saveReleaseRecovery(asset.id, { createdAt: asset.createdAt, expect: recovery?.version ?? 0, ...change }),
    onSuccess: (value: ReleaseRecoveryView) => {
      setOpening(false);
      const queryKey = ["asset-detail", asset.id];
      runtime.queries.setQueriesData<AssetDetailResponse>({ queryKey }, old =>
        old && old.asset.createdAt === asset.createdAt && old.releaseRecovery && old.releaseRecovery.version < value.version
          ? { ...old, releaseRecovery: value } : old);
      void runtime.queries.invalidateQueries({ queryKey });
    },
  }, runtime.queries);
  if (!recovery) return null;
  if (!recovery.suspension.known) return <Panel title="Release recovery"><p role="alert" className="text-sm text-error">{UNREADABLE}</p></Panel>;

  const { latest, items } = recovery;
  const own = items.some(item => item.release.id === latest?.id || item.status.ask === "newer");
  const error = save.isError && <p role="alert" className="text-sm text-error">Couldn’t save. Reload to check for changes.</p>;
  if (!items.length && !opening) {
    return latest && editable ? <div className="order-last flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-sm">
      <p className="min-w-0 text-muted-foreground wrap-anywhere">Latest release · {releaseName(latest)}</p>
      <Button variant="outline" size="sm" onClick={() => setOpening(true)}>Check this release</Button>
    </div> : null;
  }
  return <Panel title="Release recovery">
    <div className="flex max-w-3xl flex-col gap-6">
      {items.map(item => <Recovery key={item.release.id} item={item} view={recovery} owner={owner} editable={editable} me={me} nowMs={nowMs}
        saving={save.isPending} send={(step, done, release = item.release.id, subject) => save.mutate({ step, release, subject }, { onSuccess: done })} />)}
      {latest && editable && !own && (opening
        ? <CheckForm release={latest} previous={recovery.previous} last={null} declined={false} subject={null} saving={save.isPending}
            cancel={() => setOpening(false)} send={(step, subject) => save.mutate({ step, release: latest.id, subject })} />
        : <Button variant="outline" size="sm" className="self-start" onClick={() => setOpening(true)}>Check the latest release</Button>)}
      {error}
    </div>
  </Panel>;
}

type Subject = NonNullable<RecoveryWrite["subject"]>;

function Recovery({ item, view, owner, editable, me, nowMs, saving, send }: {
  item: RecoveryItem; view: ReleaseRecoveryView; owner: boolean; editable: boolean; me: string | null; nowMs: number; saving: boolean;
  send: (step: RecoveryStep, done?: () => void, release?: number, subject?: Subject) => void;
}) {
  const [form, setForm] = useState<"check" | "result" | null>(null);
  const { status, release } = item, { state, ask, undo, checkFrom } = status;
  const severity = severityOf(status);
  const kind = item.kind && TASK_CHANGE_CLASS_LABELS[item.kind].toLowerCase();
  const held = !!view.suspension.known && view.suspension.kinds.some(entry => entry.releaseId === release.id);
  // Only the live release can be checked, so an earlier one opens the live one's record.
  const target = ask === "newer" ? view.latest ?? release : release;
  const first = ask === "newer" || item.check === null;
  const canCheck = editable && ["ask", "kept", "working"].includes(state) && ask !== "approve" && !undo?.allowed;
  const canRecord = editable && !!undo?.allowed && ["ask", "ready", "restored", "unverified"].includes(state);
  const due = checkFrom !== null && nowMs >= checkFrom;
  const needsOwner = (ask === "approve" || ask === "clear") && !owner;

  return <article className="flex min-w-0 flex-col gap-3" data-release-recovery={state}>
    <div className="flex items-start gap-3">
      <span className="flex h-6 shrink-0 items-center"><SeverityDot severity={severity} healthy={state === "recovered" || state === "working"} size="lg" /></span>
      <div className="min-w-0 space-y-1 wrap-anywhere">
        <h3 className="m-0 text-base font-semibold">{status.summary}</h3>
        <p className="m-0 text-sm">{status.next}{checkFrom !== null && !due ? ` Due ${day(checkFrom)}.` : null}</p>
        {held && <p className="m-0 text-sm font-medium">Further {kind} changes to this product are suspended.</p>}
        <p className="m-0 text-xs text-muted-foreground">{releaseName(release)}</p>
      </div>
    </div>
    {undo && (ask === "approve" || undo.allowed) && !["recovered", "failed"].includes(state) && <Plan undo={undo} me={me} />}
    {form === "check" ? <CheckForm release={target} previous={target === release ? item.previous : view.previous} last={first ? null : item.check}
      declined={item.check === null && ask === "check"} subject={first ? item : null} fixed={!first} saving={saving} cancel={() => setForm(null)}
      send={(step, subject) => send(step, () => setForm(null), target.id, subject)} />
    : form === "result" && undo ? <ResultForm undo={undo} action={item.action!} numbers={due} saving={saving} cancel={() => setForm(null)}
      send={step => send(step, () => setForm(null))} />
    : <div className="flex flex-wrap gap-2 empty:hidden">
      {owner && (ask === "approve" || state === "kept") && <Button disabled={saving} variant={state === "kept" ? "outline" : "default"} onClick={() => send({ type: "answer", allow: true })}>Allow this undo</Button>}
      {owner && ask === "approve" && <Button disabled={saving} variant="outline" onClick={() => send({ type: "answer", allow: false })}>Leave it running</Button>}
      {owner && (state === "failed" || state === "unverified") && <Button disabled={saving} variant="outline" onClick={() => send({ type: "clear" })}>Allow {kind} changes again</Button>}
      {canCheck && <Button disabled={saving} variant={state === "kept" || state === "working" ? "outline" : "default"} onClick={() => setForm("check")}>{ask === "newer" ? "Check the latest release" : "Record a check"}</Button>}
      {canRecord && <Button disabled={saving} variant={state === "restored" && !due ? "outline" : "default"} onClick={() => setForm("result")}>Record the result</Button>}
      {owner && undo?.allowed && (state === "ready" || state === "ask") && <Button disabled={saving} variant="ghost" onClick={() => send({ type: "answer", allow: false })}>Withdraw</Button>}
    </div>}
    {needsOwner && <p className="m-0 text-sm text-muted-foreground">A workspace owner has to answer.</p>}
  </article>;
}

function Plan({ undo, me }: { undo: UndoPlan; me: string | null }) {
  const { allowed } = undo;
  const rows: [string, ReactNode][] = [
    ["Reverses", <span title={undo.reverses}>{versionName(undo.reverses)}, this release only</span>],
    ["Restores", <span title={undo.restores}>{versionName(undo.restores)}</span>],
    ["Allowed by", allowed ? `${me === null || allowed.by === me ? "You" : "Another owner"} · ${day(allowed.at)}` : "Nobody yet"],
    ["Then check", <ul className="m-0 list-none space-y-0.5 p-0">{undo.checks.map(check => <li key={check}>{check}</li>)}</ul>],
    ["Never covers", `Changes to ${AREAS}`],
  ];
  return <div className="space-y-2">
    <dl className="m-0 grid gap-x-4 gap-y-1.5 rounded-lg bg-muted/40 p-3 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
      {rows.map(([label, value]) => <div key={label} className="contents">
        <dt className="text-muted-foreground max-sm:mt-1">{label}</dt><dd className="m-0 min-w-0 wrap-anywhere">{value}</dd>
      </div>)}
    </dl>
    <p className="m-0 text-xs text-muted-foreground">Notice does not carry out the undo. You or your agent does it where you deploy.</p>
  </div>;
}

const ANSWERS = { yes: true, no: false, unsure: null } as const;
const answer = (form: FormData, name: string) => ANSWERS[form.get(name) as keyof typeof ANSWERS] ?? null;
const answered = (value: boolean | null | undefined) => value === true ? "yes" : value === false ? "no" : value === null ? "unsure" : "";
const typed = (form: FormData, name: string) => (form.get(name) as string | null)?.trim() || null;

function Question({ label, name, initial, onChange }: { label: string; name: string; initial?: boolean | null; onChange?: (value: string) => void }) {
  return <label className="block space-y-1 text-sm">
    <span>{label}</span>
    <select name={name} required defaultValue={answered(initial)} className={cn(fieldClass, "block w-full max-w-xs")} onChange={event => onChange?.(event.target.value)}>
      <option value="" disabled>Choose</option><option value="yes">Yes</option><option value="no">No</option><option value="unsure">Not sure</option>
    </select>
  </label>;
}

function TextField({ label, name, max, initial, required }: { label: string; name: string; max: number; initial?: string | null; required?: boolean }) {
  return <label className="block space-y-1 text-sm">
    <span>{label}</span>
    <input type="text" name={name} required={required} pattern=".*\S.*" maxLength={max} defaultValue={initial ?? ""} className={cn(fieldClass, "block w-full")} />
  </label>;
}

function FormShell({ title, submit, saving, cancel, onSubmit, children }: { title: string; submit: string; saving: boolean; cancel: () => void;
  onSubmit: (form: FormData) => void; children: ReactNode }) {
  return <form aria-label={title} className="flex max-w-xl flex-col gap-3" onSubmit={(event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit(new FormData(event.currentTarget));
  }}>
    <p className="m-0 text-sm font-medium wrap-anywhere">{title}</p>
    {children}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={saving}>{submit}</Button>
      <Button type="button" variant="ghost" disabled={saving} onClick={cancel}>Cancel</Button>
    </div>
  </form>;
}

function CheckForm({ release, previous, last, declined, subject, fixed = false, saving, cancel, send }: {
  release: RecordedRelease; previous: RecordedRelease | null; last: RecoveryItem["check"]; declined: boolean;
  /** What an earlier record says the change was, offered as a start. */
  subject: { action: string | null; kind: TaskChangeClass | null } | null;
  /** The release has a record, which already fixed its action and kind. */
  fixed?: boolean; saving: boolean; cancel: () => void; send: (step: RecoveryStep, subject?: Subject) => void;
}) {
  const [works, setWorks] = useState("");
  const more = declined || (works !== "" && works !== "yes") || !!last;
  return <FormShell title={releaseName(release)} submit="Save check" saving={saving} cancel={cancel} onSubmit={form => send({
    type: "check", releaseWorks: answer(form, "works"), previousWorks: answer(form, "previousWorks"), ownerOnly: answer(form, "ownerOnly"),
    named: { release: typed(form, "releaseName"), previous: typed(form, "previousName") },
  }, fixed ? undefined : { action: typed(form, "action")!, kind: form.get("kind") as TaskChangeClass })}>
    {!fixed && <>
      <TextField label="What should customers be able to do?" name="action" max={RECOVERY_ACTION_MAX} initial={subject?.action} required />
      <label className="block space-y-1 text-sm">
        <span>What kind of change was it?</span>
        <select name="kind" required defaultValue={subject?.kind ?? ""} className={cn(fieldClass, "block w-full max-w-xs")}>
          <option value="" disabled>Choose</option>
          {TASK_CHANGE_CLASSES.map(kind => <option key={kind} value={kind}>{TASK_CHANGE_CLASS_LABELS[kind]}</option>)}
        </select>
      </label>
    </>}
    <Question label="Does it work on this release?" name="works" onChange={setWorks} />
    {more && <>
      <Question label="Does it work on the version before it?" name="previousWorks" />
      <Question label={`Does this release change ${AREAS}?`} name="ownerOnly" initial={last?.ownerOnly ?? undefined} />
      {!release.version && <TextField label="Name of this release" name="releaseName" max={RECOVERY_VERSION_MAX} initial={last?.named.release} />}
      {!previous?.version && <TextField label="Name of the version before it" name="previousName" max={RECOVERY_VERSION_MAX} initial={last?.named.previous} />}
    </>}
  </FormShell>;
}

function ResultForm({ undo, action, numbers, saving, cancel, send }: { undo: UndoPlan; action: string; numbers: boolean; saving: boolean;
  cancel: () => void; send: (step: RecoveryStep) => void }) {
  return <FormShell title="What did you find after the undo?" submit="Save result" saving={saving} cancel={cancel} onSubmit={form => send({
    type: "result", previousRuns: answer(form, "previousRuns"), works: answer(form, "works"), numbers: answer(form, "numbers"),
  })}>
    <Question label={`Is ${versionName(undo.restores)} running?`} name="previousRuns" />
    <Question label={`Does “${action}” work?`} name="works" />
    {numbers && <Question label="Are the numbers this release changed back to normal?" name="numbers" />}
  </FormShell>;
}
