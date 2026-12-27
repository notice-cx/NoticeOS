import { useId, useState } from "react";
import {
  DELEGATION_DAYS, DELEGATION_LEVELS, DELEGATION_LEVEL_LABELS, PROTECTED_AREAS, RELEASE_LIMIT, delegationScope,
  type DelegationLevel, type DelegationWrite, type ProductDelegation,
} from "@noticeos/contract/delegation";
import { TASK_CHANGE_CLASSES, TASK_CHANGE_CLASS_LABELS, type TaskChangeClass } from "@noticeos/contract/task-change-class";
import type { AssetInfo } from "@shared/asset-detail";
import type { AssetDetailResponse } from "@shared/asset-detail-views";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { useBrowserRuntime, useCanManageMembers, useOwnerMutation } from "@/lib/browser-context";
import { ApiError } from "@/lib/api";
import { formatCalendarDate } from "@/lib/format";
import { Panel } from "@/routes/asset-detail/shared";

const EXAMPLES: Readonly<Record<TaskChangeClass, string>> = {
  "content-data": "Tables, translations and titles",
  copy: "Page text, headlines and help articles",
  template: "Shared layouts and components",
  feature: "New or changed behavior",
  infra: "Builds, servers and configuration",
};

const ALLOWS: Readonly<Record<DelegationLevel, string>> = {
  observe: "Read reports and say what needs attention.",
  prepare: "Draft a change for you to review. Nothing goes live.",
  "ship-approved": "Publish a change after you approve that exact change.",
  maintain: "Repeat this kind of change without asking each time.",
};

const unavailable = (level: DelegationLevel) => DELEGATION_LEVELS.indexOf(level) > DELEGATION_LEVELS.indexOf(RELEASE_LIMIT);
const day = (at: number | string) => formatCalendarDate(new Date(at).toISOString().slice(0, 10));
const protectedAreas = new Intl.ListFormat("en", { type: "conjunction" }).format(Object.values(PROTECTED_AREAS));

/** What stands between the saved choice and what is allowed at `now`. */
function condition(delegation: ProductDelegation, kind: TaskChangeClass, now: number): string {
  const { level, limit } = delegationScope(delegation, kind, now);
  const choice = delegation.saved?.choices[kind];
  const hold = delegation.saved?.holds[kind];
  if (!choice) return "Nothing chosen yet.";
  const chosen = `${DELEGATION_LEVEL_LABELS[choice.level]} chosen`;
  if (limit === "incident" && hold) {
    return `${chosen}. An incident on ${day(hold.at)} limited this to ${DELEGATION_LEVEL_LABELS[level]} until an owner chooses again. Recorded: ${hold.reason}`;
  }
  if (limit === "monitor-only") return `${chosen}. Limited to Observe while this product is set to Monitor only.`;
  if (limit === "expired" && choice.until !== null) return `${chosen}, ended ${day(choice.until)}. Limited to Observe until an owner chooses again.`;
  if (choice.until === null) return ALLOWS.observe;
  return unavailable(level)
    ? `${chosen} until ${day(choice.until)}, but it is not available yet.`
    : `${chosen} until ${day(choice.until)}. ${ALLOWS[level]}`;
}

/** An owner's choice of how far Notice may go with each kind of change to one
 * product. A standalone installation has no signed-in owner to tie it to. */
export function DelegationPanel({ asset, delegation, nowMs }: { asset: AssetInfo; delegation: ProductDelegation | null; nowMs: number }) {
  const { owner, queries, api } = useBrowserRuntime();
  const canChoose = useCanManageMembers();
  const [confirmed, setConfirmed] = useState(delegation);
  // The version this form was opened on, so a change made meanwhile is refused.
  const [editing, setEditing] = useState<{ kind: TaskChangeClass; expect: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = delegation && delegation.version > (confirmed?.version ?? 0) ? delegation : confirmed;
  const save = useOwnerMutation({
    mutationFn: (change: DelegationWrite) => api.saveDelegation(asset.id, change),
    onSuccess: value => {
      setConfirmed(value);
      setEditing(null);
      setError(null);
      const queryKey = ["asset-detail", asset.id];
      queries.setQueriesData<AssetDetailResponse>({ queryKey }, old =>
        old && old.asset.createdAt === asset.createdAt && "delegation" in old && (old.delegation?.version ?? 0) < value.version
          ? { ...old, delegation: value } : old);
      void queries.invalidateQueries({ queryKey });
    },
    onError: failure => {
      const changed = failure instanceof ApiError && failure.status === 409;
      setError(changed ? "This changed while you were editing. Cancel, check the current choice and try again." : "Couldn’t confirm the save. Reload to check your choice.");
      if (changed) void queries.invalidateQueries({ queryKey: ["asset-detail", asset.id] });
    },
  }, queries);
  if (owner.mode === "standalone" || !current) return null;
  // The server decides from the setting itself; this keeps the words in step with it.
  const shown = { ...current, monitorOnly: asset.senseOnly || current.monitorOnly };
  return (
    <Panel id="delegation" title="How far Notice may go">
      <p className="m-0 text-sm text-muted-foreground">
        Choose for each kind of change. For now your choice is only a record: you start and stop every agent yourself, Notice publishes
        nothing, and the control that would stop an agent is not built.
      </p>
      {!canChoose && <p className="mt-2 text-sm text-muted-foreground">Only an owner can change this.</p>}
      {current.version > 0 && !current.saved && <p role="status" className="mt-2 text-sm text-warn">
        The saved choices couldn’t be read, so Notice only observes. Choosing again replaces them.
      </p>}
      <ul className="mt-2">
        {TASK_CHANGE_CLASSES.map(kind => <li key={kind} data-delegation={kind} className="border-b border-border py-3 last:border-0">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h3 className="text-sm font-medium">{TASK_CHANGE_CLASS_LABELS[kind]}</h3>
              <p className="text-xs text-muted-foreground">{EXAMPLES[kind]}</p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {/* What applies, not what was chosen: a choice can be ahead of what is allowed. */}
              <span className="text-sm font-medium"><span className="font-normal text-muted-foreground">Today </span>{DELEGATION_LEVEL_LABELS[delegationScope(shown, kind, nowMs).today]}</span>
              {canChoose && editing?.kind !== kind && <Button variant="outline" size="sm" disabled={save.isPending}
                aria-label={`Change ${TASK_CHANGE_CLASS_LABELS[kind]}`}
                onClick={() => { setError(null); setEditing({ kind, expect: current.version }); }}>Change</Button>}
            </div>
          </div>
          <p className="mt-1 break-words text-sm text-muted-foreground">{condition(shown, kind, nowMs)}</p>
          {canChoose && editing?.kind === kind && <ChoiceForm kind={kind} level={current.saved?.choices[kind]?.level ?? "observe"}
            saving={save.isPending} error={error} onCancel={() => { setError(null); setEditing(null); }}
            onSave={(level, days) => save.mutate({ createdAt: asset.createdAt, expect: editing.expect, kind, ...(level === "observe" ? { level } : { level, days }) })} />}
        </li>)}
      </ul>
      <div className="mt-3 space-y-1 text-sm">
        <h3 className="font-medium">Always yours</h3>
        <p className="text-muted-foreground">No choice here covers {protectedAreas}.</p>
        <p className="text-muted-foreground">Logging an incident on Results limits every kind of change to Observe until an owner chooses again. Good results never widen a choice.</p>
      </div>
      {current.history.length > 0 && <details className="mt-3 text-sm">
        <summary className="cursor-pointer py-2 font-medium">Earlier choices</summary>
        <ol className="space-y-2">{current.history.map(({ at, text }, index) => <li key={index} className="break-words">
          <time className="mr-2 text-xs text-muted-foreground" dateTime={at}>{day(at)}</time>{text}
        </li>)}</ol>
      </details>}
    </Panel>
  );
}

function ChoiceForm({ kind, level: saved, saving, error, onSave, onCancel }: {
  kind: TaskChangeClass;
  level: DelegationLevel;
  saving: boolean;
  error: string | null;
  onSave: (level: DelegationLevel, days: (typeof DELEGATION_DAYS)[number]) => void;
  onCancel: () => void;
}) {
  const name = useId();
  const [level, setLevel] = useState(saved);
  const [days, setDays] = useState<(typeof DELEGATION_DAYS)[number]>(DELEGATION_DAYS[0]);
  return (
    <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); onSave(level, days); }}>
      <fieldset disabled={saving} className="min-w-0 space-y-2">
        <legend className="sr-only">How far Notice may go with {TASK_CHANGE_CLASS_LABELS[kind]}</legend>
        {DELEGATION_LEVELS.map(option => <label key={option}
          className="flex items-start gap-3 rounded-control border p-3 text-sm has-checked:border-primary/60 has-checked:bg-accent-soft has-enabled:cursor-pointer">
          <input type="radio" name={name} checked={level === option} onChange={() => setLevel(option)} className="mt-0.5 size-4 shrink-0 accent-primary" />
          <span className="min-w-0">
            <span className="block font-medium">{DELEGATION_LEVEL_LABELS[option]}</span>
            <span className="block text-muted-foreground">
              {ALLOWS[option]}{unavailable(option) ? ` Not available yet: today it allows ${DELEGATION_LEVEL_LABELS[RELEASE_LIMIT]}.` : ""}
            </span>
          </span>
        </label>)}
        {level !== "observe" && <label className="flex flex-wrap items-center gap-2 text-sm">
          Ends after
          <select className={fieldClass} value={days} onChange={event => setDays(DELEGATION_DAYS.find(value => value === Number(event.target.value)) ?? DELEGATION_DAYS[0])}>
            {DELEGATION_DAYS.map(value => <option key={value} value={value}>{value} days</option>)}
          </select>
        </label>}
      </fieldset>
      {error && <p role="alert" className="text-sm text-error">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={saving}>Save choice</Button>
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
