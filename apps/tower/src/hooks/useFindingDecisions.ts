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
  /** Says why a decision was not saved. It is rolled back by then. */
  onRefused?: (error: unknown) => void,
) {
  const demoReadonly = useDemoReadonly();
  const toast = useOwnerToast();
  // Decisions this session has taken but the next poll has not returned yet.
  // A key present with `null` is an explicit clear, so it must beat the server
  // value rather than fall through to it.
  const [local, setLocal] = useState<Record<string, FindingDecision | null>>({});
  // When the row that each of those replaces was written. A row that says the same
  // and was written since is the decision itself, as the store has it.
  const [replaced, setReplaced] = useState<Record<string, string | undefined>>({});
  const rowOf = (key: string) => recorded.find((item) => item.kind === "finding" && item.key === key);
  const isStored = (key: string, status: FindingDecision): boolean => {
    const row = rowOf(key);
    return !(key in local) || (row?.status === status && row.updatedAt !== replaced[key]);
  };
  const stored = recorded
    .filter(
      (item) =>
        item.kind === "finding" &&
        (item.status === "marked" || item.status === "dismissed"),
    )
    .map((item): [string, FindingDecision] => [item.key, item.status as FindingDecision]);
  const decided = new Map<string, FindingDecision | null>([...stored, ...Object.entries(local)]);
  const decisionOf = (key: string): FindingDecision | null => decided.get(key) ?? null;

  /** Resolves to whether it was saved. */
  async function decide(key: string, next: FindingDecision | null, previous = decisionOf(key)): Promise<boolean> {
    if (demoReadonly) return false;
    setLocal((current) => ({ ...current, [key]: next }));
    setReplaced((current) => ({ ...current, [key]: rowOf(key)?.updatedAt }));
    try {
      await onDecide(key, next);
      return true;
    } catch (error) {
      // What the store has shows through again, and a newer read of it with it.
      const before = new Map(stored).get(key) ?? null;
      setLocal(({ [key]: _refused, ...others }) => (previous === before ? others : { ...others, [key]: previous }));
      if (onRefused) onRefused(error);
      else toast.error("Not saved — this finding is unchanged");
      return false;
    }
  }

  return {
    decisionOf,
    /** Every decision in force, in the shape the store sends them. One taken in
     * this session carries nothing the store wrote beside the one before it, and
     * what the store wrote beside this one as soon as it is read. */
    current: [...decided].flatMap(([key, status]) =>
      status === null ? [] : [{ ...(isStored(key, status) ? rowOf(key) : {}), kind: "finding" as const, key, status }]),
    // The findings' own: a Bot Detector correction shares the table and says
    // nothing about them.
    anyStored: stored.some(([key]) => !isBotDecisionKey(key)),
    decide: (key: string, next: FindingDecision | null) => decide(key, next),
    /** Save decisions this browser kept, one after another, then show them. */
    async adopt(entries: Array<[string, FindingDecision]>) {
      for (const [key, status] of entries) await onDecide(key, status);
      setLocal((current) => ({ ...Object.fromEntries(entries), ...current }));
    },
    toggleMarked: (key: string) => void decide(key, decisionOf(key) === "marked" ? null : "marked"),
    restore: (key: string) => void decide(key, null),
    // Reversible, and shown to be: the dismissal answers with Undo.
    dismiss(key: string) {
      if (demoReadonly) return;
      const before = decisionOf(key);
      void decide(key, "dismissed");
      toast.success("Finding dismissed", {
        action: { label: "Undo", onClick: () => void decide(key, before, "dismissed") },
      });
    },
  };
}

export type FindingDecisions = ReturnType<typeof useFindingDecisions>;
