import { useLayoutEffect, useRef, useState } from "react";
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

/** A decision of this session, shown until the store's row is read again. */
interface Taken {
  status: FindingDecision | null;
  /** Which write it is. */
  write: number;
  settled: boolean;
  /** When the row it replaces was written. A row that says the same and was written
   * since is the decision itself, as the store has it. */
  replaced: string | undefined;
  /** The row that the page had when the write was done. */
  row: string;
}

const versionOf = (row: AssetDecision | undefined): string => (row ? `${row.status} ${row.updatedAt}` : "");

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
  // Decisions this session has taken but the store's rows do not show yet. One of
  // them can be `null`, an explicit clear, so it must beat the row rather than fall
  // through to it.
  const [taken, setTaken] = useState<Record<string, Taken>>({});
  const rowOf = (key: string, rows = recorded) => rows.find((item) => item.kind === "finding" && item.key === key);
  // `saved`: what the store took last, while its rows do not show it yet. A write
  // that fails goes back to it, and to the row after that.
  const writes = useRef({ count: 0, last: new Map<string, Promise<unknown>>(), saved: new Map<string, Taken>() });
  // A write settles later than the page was drawn that started it.
  const newest = useRef(recorded);
  useLayoutEffect(() => {
    newest.current = recorded;
    const { saved } = writes.current;
    for (const [key, { row }] of saved) if (row !== versionOf(rowOf(key, recorded))) saved.delete(key);
  }, [recorded]);

  // Once the row changes after the write, the store speaks for itself again: what
  // it says then can be somebody else's decision, or that there is none.
  const answered = Object.keys(taken).filter((key) => taken[key]!.settled && taken[key]!.row !== versionOf(rowOf(key)));
  if (answered.length > 0) setTaken((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !answered.includes(key))));
  const local = Object.entries(taken).filter(([key]) => !answered.includes(key));
  const isStored = (key: string, status: FindingDecision): boolean => {
    const mine = local.find(([taken]) => taken === key)?.[1];
    const row = rowOf(key);
    return !mine || (row?.status === status && row.updatedAt !== mine.replaced);
  };
  const stored = recorded
    .filter(
      (item) =>
        item.kind === "finding" &&
        (item.status === "marked" || item.status === "dismissed"),
    )
    .map((item): [string, FindingDecision] => [item.key, item.status as FindingDecision]);
  const decided = new Map<string, FindingDecision | null>([...stored, ...local.map(([key, { status }]): [string, FindingDecision | null] => [key, status])]);
  const decisionOf = (key: string): FindingDecision | null => decided.get(key) ?? null;

  /** Writes about one finding go one after another: an Undo that overtook the
   * decision would leave the decision in the store. */
  async function save(key: string, status: FindingDecision | null, write: number): Promise<Taken> {
    const { last, saved } = writes.current;
    const pending = last.get(key);
    const replaced = rowOf(key)?.updatedAt;
    const sent = pending ? pending.catch(() => {}).then(() => onDecide(key, status)) : onDecide(key, status);
    last.set(key, sent);
    try {
      await sent;
      const done = { status, write, replaced, settled: true, row: versionOf(rowOf(key, newest.current)) };
      saved.set(key, done);
      return done;
    } finally {
      if (last.get(key) === sent) last.delete(key);
    }
  }

  /** Resolves to whether it was saved. */
  async function decide(key: string, next: FindingDecision | null): Promise<boolean> {
    if (demoReadonly) return false;
    const write = (writes.current.count += 1);
    setTaken((current) => ({ ...current, [key]: { status: next, write, replaced: rowOf(key)?.updatedAt, settled: false, row: "" } }));
    // A later decision about the same finding stays on the page.
    const settle = (shown: Taken | undefined) => setTaken(({ [key]: current, ...others }) =>
      current?.write !== write ? { ...others, ...(current ? { [key]: current } : {}) } : { ...others, ...(shown ? { [key]: shown } : {}) });
    try {
      settle(await save(key, next, write));
      return true;
    } catch (error) {
      const kept = writes.current.saved.get(key);
      settle(kept && { ...kept, write });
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
    decide,
    /** Save decisions this browser kept, one after another, then show them. */
    async adopt(entries: Array<[string, FindingDecision]>) {
      const adopted: Record<string, Taken> = {};
      for (const [key, status] of entries) adopted[key] = await save(key, status, 0);
      setTaken((current) => ({ ...adopted, ...current }));
    },
    toggleMarked: (key: string) => void decide(key, decisionOf(key) === "marked" ? null : "marked"),
    restore: (key: string) => void decide(key, null),
    // Reversible, and shown to be: the dismissal answers with Undo.
    dismiss(key: string) {
      if (demoReadonly) return;
      const before = decisionOf(key);
      void decide(key, "dismissed");
      toast.success("Finding dismissed", {
        action: { label: "Undo", onClick: () => void decide(key, before) },
      });
    },
  };
}

export type FindingDecisions = ReturnType<typeof useFindingDecisions>;
