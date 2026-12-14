import { useState } from "react";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { formatCalendarDate } from "@/lib/format";
import { audiences, corrections, type Correction, type understandProduct } from "@/lib/product-understanding";

interface Props {
  review: ReturnType<typeof understandProduct>;
  history: Correction[];
  hosted: boolean;
  saving: boolean;
  version: number;
  save: (audience: Correction["audience"], reason: Correction["reason"], expect: number) => boolean | Promise<boolean>;
}

export function Understanding({ review, history, save, hosted, saving, version }: Props) {
  const { observations, active, agent, until, plan } = review;
  const [editing, edit] = useState<number | null>(null);
  const [error, setError] = useState(false);
  async function change(audience: Correction["audience"], reason: Correction["reason"]) {
    const result = save(audience, reason, editing ?? version);
    const ok = typeof result === "boolean" ? result : await result;
    setError(!ok);
    if (ok) edit(null);
  }
  return <details className="max-w-3xl space-y-3 border-t border-border text-sm">
    <summary className="cursor-pointer py-3 font-medium">Why this check?</summary>
    {observations.length ? <ul className="space-y-2">
      {observations.map(item => <li key={item.source} className="break-words">
        <span className="font-medium">{item.source}</span>
        <time className="ml-2 text-xs text-muted-foreground" dateTime={item.day}>{formatCalendarDate(item.day)}</time>
        <p className="text-muted-foreground">{item.detail}</p>
      </li>)}
    </ul> : <p className="text-muted-foreground">Waiting for the first reports.</p>}
    {observations.length > 0 && <p className="break-words"><span className="font-medium">Likely customer goal</span> · {plan.purpose}</p>}
    <details className="border-t border-border/60">
      <summary className="cursor-pointer py-3 font-medium">Proposed agent instructions</summary>
      <p className="break-words">{agent.instruction}</p>
      <p className="mt-1 pb-3 text-xs text-muted-foreground">Inspect only. Publishing needs separate approval.</p>
    </details>
    {active?.reason && until && <p role="status">
      {active.audience} · {corrections[active.reason].label} · Until {formatCalendarDate(until)}
    </p>}
    {editing !== null ? <form className="space-y-3" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      change(fields.get("audience") as Correction["audience"], fields.get("reason") as Correction["reason"]);
    }}>
      <label className="block space-y-1">
        <span>What should Notice account for?</span>
        <select className={fieldClass + " block w-full"} name="reason" defaultValue={active?.reason ?? "measurement"}>
          {Object.entries(corrections).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
        </select>
      </label>
      <label className="block space-y-1">
        <span>Who does this affect?</span>
        <select className={fieldClass + " block w-full"} name="audience" defaultValue={active?.audience ?? audiences[0]}>
          {audiences.map(audience => <option key={audience}>{audience}</option>)}
        </select>
      </label>
      <p className="text-xs text-muted-foreground">Applies to this goal for seven days {hosted ? "across this workspace." : "in this browser and sign-in."}</p>
      <Button type="submit" disabled={saving}>Save correction</Button>
      <Button variant="ghost" type="button" disabled={saving} onClick={() => { edit(null); setError(false); }}>Cancel</Button>
    </form> : <div className="flex flex-wrap gap-2">
      <Button variant="outline" disabled={saving} onClick={() => edit(version)}>{active ? "Edit correction" : "Correct this"}</Button>
      {active && <Button variant="ghost" disabled={saving} onClick={() => change(active.audience, null)}>Undo correction</Button>}
    </div>}
    {error && <p role="alert" className="text-error">{hosted
      ? "Couldn’t save. Reload to check for changes." : "Couldn’t save. Reload and check browser storage."}</p>}
    {history.length > 0 && <details>
      <summary className="cursor-pointer py-3 font-medium">Correction history</summary>
      <ol className="space-y-3">{history.slice().reverse().map((entry, index) =>
        <li key={index} className="break-words">
          {formatCalendarDate(new Date(entry.at).toISOString().slice(0, 10))} · {entry.audience} · {entry.reason ? corrections[entry.reason].label : "Undone"}
          <p className="text-muted-foreground">Previous check · {entry.previous}</p>
        </li>)}</ol>
    </details>}
  </details>;
}
