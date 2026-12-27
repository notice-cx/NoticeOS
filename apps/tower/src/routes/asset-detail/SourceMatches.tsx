import { useState } from "react";
import { Link } from "react-router-dom";
import type { AssetDetailResponse } from "@shared/asset-detail-views";
import { connectHref } from "@shared/connect-panel";
import type { SourceReading } from "@shared/connection-status";
import { answerSource, type SourceAnswer } from "@shared/source-match";
import { Button } from "@/components/ui/button";
import { useBrowserRuntime, useOwnerMutation, useOwnerPreferences } from "@/lib/browser-context";
import { findSources, savedDecisions, sourceMatchKey, sourceUses, type FoundSource } from "@/lib/source-matches";

type Page = Parameters<typeof findSources>[0];

/** The sources found for this product and the answers given about them: shared
 * by a hosted workspace, or kept in this browser by a standalone one. */
export function useSourceMatches(data: Page, readings: SourceReading[], nowMs: number) {
  const { owner, queries, api } = useBrowserRuntime();
  const preferences = useOwnerPreferences();
  const { asset } = data;
  const hosted = owner.mode === "hosted";
  const key = sourceMatchKey(asset);
  const [local, setLocal] = useState(() => hosted ? [] : savedDecisions(preferences.read(key)));
  const [confirmed, setConfirmed] = useState(data.sourceMatches);
  const [failed, setFailed] = useState(false);
  const remote = data.sourceMatches && data.sourceMatches.version > (confirmed?.version ?? 0) ? data.sourceMatches : confirmed;
  const update = useOwnerMutation({
    mutationFn: (answer: SourceAnswer) => api.saveSourceMatch(asset.id, { createdAt: asset.createdAt, expect: remote?.version ?? 0, ...answer }),
    onSuccess: value => {
      setConfirmed(value);
      const queryKey = ["asset-detail", asset.id];
      queries.setQueriesData<AssetDetailResponse>({ queryKey }, old =>
        old && old.asset.createdAt === asset.createdAt && "sourceMatches" in old && (old.sourceMatches?.version ?? 0) < value.version
          ? { ...old, sourceMatches: value } : old);
      void queries.invalidateQueries({ queryKey });
    },
    onError: () => setFailed(true),
  }, queries);
  const sources = findSources(data, readings, hosted ? remote?.decisions ?? [] : local);

  function answer(change: SourceAnswer) {
    setFailed(false);
    if (hosted) return update.mutate(change);
    const encoded = JSON.stringify(answerSource(savedDecisions(preferences.read(key)), change, nowMs));
    preferences.write(key, encoded);
    if (preferences.read(key) !== encoded) return setFailed(true);
    setLocal(savedDecisions(encoded));
  }
  return { sources, answer, saving: update.isPending, failed, hosted };
}

function list(words: readonly string[]) {
  return new Intl.ListFormat("en").format(words.map(word => word.toLowerCase()));
}

export function SourceMatches({ asset, readings, matches: { sources, answer, saving, failed, hosted } }: {
  asset: string;
  readings: SourceReading[];
  matches: ReturnType<typeof useSourceMatches>;
}) {
  const used = sources.filter(row => row.answer?.match !== false);
  const missing = sourceUses.filter(use => !used.some(row => row.uses.includes(use)));
  const asking = sources.filter(row => row.unclear && !row.answer).length;
  // Answering the last question must not close the list under the person's hand.
  const [open, setOpen] = useState(asking > 0);
  const send = ({ source, ref }: FoundSource, match: boolean | null) => answer({ source, ref, match });
  return <details className="max-w-3xl border-t border-border text-sm" open={open}
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer py-3 font-medium">
      Sources for this product <span className="ml-1 text-xs font-normal text-muted-foreground">
        {asking ? `${asking} to confirm` : used.length ? `${used.length} in use` : "None in use"}</span>
    </summary>
    {open && sources.length > 0 && <ul className="divide-y divide-border/60">
      {sources.map(row => {
        const { label, answer: given } = row;
        const provider = readings.find(reading => reading.id === row.source)?.provider;
        return <li key={row.source} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2" data-source-match={row.source}>
          <div className="min-w-0 flex-1 basis-48">
            <p><span className="font-medium">{label}</span>
              <span className="ml-2 text-xs text-muted-foreground">{given?.match === false ? "Not used" : list(row.uses)}</span></p>
            <p className="break-words text-xs text-muted-foreground">{row.reads}</p>
            {given?.match === false && provider && <Link to={connectHref(provider, asset)}
              className="inline-flex min-h-11 items-center text-xs font-medium underline underline-offset-4 sm:min-h-0">Change what {label} reads</Link>}
          </div>
          <div className="flex shrink-0 gap-2">
            {row.unclear && !given && <Button variant="outline" size="sm" disabled={saving} aria-label={`Use ${label} for this product`}
              onClick={() => send(row, true)}>Use it</Button>}
            {given?.match === false
              ? <Button variant="ghost" size="sm" disabled={saving} aria-label={`Undo: ${label} is this product`} onClick={() => send(row, null)}>Undo</Button>
              : <Button variant="ghost" size="sm" disabled={saving} aria-label={`${label} is not this product`} onClick={() => send(row, false)}>Not this product</Button>}
          </div>
        </li>;
      })}
    </ul>}
    <p className="pb-3 pt-1 text-xs text-muted-foreground">
      {missing.length > 0 && `Not found: ${list(missing)}. The first check can start without ${missing.length > 1 ? "them" : "it"}. `}
      {sources.length > 0 && `A source you reject stops counting toward the goal ${hosted ? "for this workspace" : "in this browser"}. Its collection doesn’t change.`}
    </p>
    {failed && <p role="alert" className="pb-3 text-error">{hosted
      ? "Couldn’t save the answer. Reload to check for changes." : "Couldn’t save the answer. Allow browser storage and try again."}</p>}
  </details>;
}
