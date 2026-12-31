import { useState } from "react";
import type { AssetDecision } from "@shared/asset-detail";
import { isBotDecisionKey } from "@noticeos/contract/bot-corrections";
import { useDemoReadonly, useOwnerToast } from "@/lib/browser-context";

/** The two states a finding can be left in. `null` is not a third state — it is
 * the absence of a decision, and the store holds no row for it. */
export type FindingDecision = "marked" | "dismissed";

/** Persist one finding decision; `null` clears it (Restore). */
export type FindingDecisionWriter = (
  key: string,
  status: FindingDecision | null,
) => Promise<void>;

/** One product's decisions: what the OS stored, under what this session has
 * written since. A write shows at once and rolls back if it fails. A page that
 * draws several lists of the same findings calls this once and hands the answer
 * to each: a list with its own copy would keep a dismissal another one undid. */
export function useFindingDecisions(
  recorded: readonly AssetDecision[],
  onDecide: FindingDecisionWriter,
  notSaved = "Not saved — this finding is unchanged",
) {
  const demoReadonly = useDemoReadonly();
  const toast = useOwnerToast();
  // Decisions this session has taken but the next poll has not returned yet.
  // A key present with `null` is an explicit clear, so it must beat the server
  // value rather than fall through to it.
  const [local, setLocal] = useState<Record<string, FindingDecision | null>>({});
  const stored = recorded
    .filter(
      (item) =>
        item.kind === "finding" &&
        (item.status === "marked" || item.status === "dismissed"),
    )
    .map((item): [string, FindingDecision] => [item.key, item.status as FindingDecision]);
  const decided = new Map<string, FindingDecision | null>([...stored, ...Object.entries(local)]);
  const decisionOf = (key: string): FindingDecision | null => decided.get(key) ?? null;

  function decide(key: string, next: FindingDecision | null, previous = decisionOf(key)) {
    if (demoReadonly) return;
    setLocal((current) => ({ ...current, [key]: next }));
    onDecide(key, next).catch(() => {
      setLocal((current) => ({ ...current, [key]: previous }));
      toast.error(notSaved);
    });
  }

  return {
    decisionOf,
    /** Every decision in force, in the shape the store sends them. One taken in
     * this session carries nothing the store wrote beside the one before it. */
    current: [...decided].flatMap(([key, status]) =>
      status === null ? [] : [{ ...(key in local ? {} : recorded.find((item) => item.kind === "finding" && item.key === key)), kind: "finding" as const, key, status }]),
    // The findings' own: a Bot Detector correction shares the table and says
    // nothing about them.
    anyStored: stored.some(([key]) => !isBotDecisionKey(key)),
    decide: (key: string, next: FindingDecision | null) => decide(key, next),
    /** Save decisions this browser kept, one after another, then show them. */
    async adopt(entries: Array<[string, FindingDecision]>) {
      for (const [key, status] of entries) await onDecide(key, status);
      setLocal((current) => ({ ...Object.fromEntries(entries), ...current }));
    },
    toggleMarked: (key: string) =>
      decide(key, decisionOf(key) === "marked" ? null : "marked"),
    restore: (key: string) => decide(key, null),
    // Reversible, and shown to be: the dismissal answers with Undo.
    dismiss(key: string) {
      if (demoReadonly) return;
      const before = decisionOf(key);
      decide(key, "dismissed");
      toast.success("Finding dismissed", {
        action: { label: "Undo", onClick: () => decide(key, before, "dismissed") },
      });
    },
  };
}

export type FindingDecisions = ReturnType<typeof useFindingDecisions>;
