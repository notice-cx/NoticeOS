import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { EMPTY_RETURN_STATE, applyReturnChange, parseReturnState, type ReturnChange, type ReturnState } from "@shared/return-state";
import { useBackupPreview, useBrowserRuntime, useOwnerPreferences } from "@/lib/browser-context";
import { storageKey } from "@/lib/browser-storage";

const RETURN_STATE_KEY: QueryKey = ["return-state"];
/** The name a standalone browser keeps the same state under. */
const RETURN_STATE_NAME = "return";

export interface ReturnStateRead {
  /** False in the demo and a read-only backup, which remember nobody. */
  offered: boolean;
  /** Null while unread and when the read failed: the last visit and the
   * reminders are then unknown, never empty. */
  state: ReturnState | null;
  failed: boolean;
  /** Saves one change and answers the state as stored; throws with the reason. */
  change: (change: ReturnChange) => Promise<ReturnState>;
  /** What a page's first draw waits for. */
  read: { isPending: boolean; fetchStatus: "fetching" | "paused" | "idle" };
}

/**
 * When this person last read Home, and their reminders. A hosted workspace
 * keeps them per person, so every device reads the same ones on entry and
 * whenever its window is looked at again. A standalone installation has no
 * person and keeps them in this browser, shared by its tabs.
 */
export function useReturnState(): ReturnStateRead {
  const { owner, api } = useBrowserRuntime();
  const { fetchReturnState, changeReturnState } = api;
  const preferences = useOwnerPreferences();
  const queries = useQueryClient();
  const backup = useBackupPreview();
  const hosted = owner.mode === "hosted";
  const offered = owner.mode !== "demo" && !backup;

  const stored = useCallback((): ReturnState => {
    try { return parseReturnState(JSON.parse(preferences.read(RETURN_STATE_NAME) ?? "null")) ?? EMPTY_RETURN_STATE; }
    catch { return EMPTY_RETURN_STATE; }
  }, [preferences]);
  const [local, setLocal] = useState(stored);
  useEffect(() => {
    if (hosted) return;
    const changed = (event: StorageEvent) => { if (event.key === null || event.key === storageKey(RETURN_STATE_NAME)) setLocal(stored()); };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [hosted, stored]);

  const remote = useQuery<ReturnState>({
    queryKey: RETURN_STATE_KEY,
    queryFn: ({ signal }) => fetchReturnState(signal),
    enabled: hosted && offered,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    staleTime: 60_000,
    // Home waits for this read before it draws, so a failure is known soon.
    retry: 1,
    retryDelay: 250,
  });

  const change = useCallback(async (next: ReturnChange): Promise<ReturnState> => {
    if (hosted) {
      // A read already on its way would answer the state from before this save.
      await queries.cancelQueries({ queryKey: RETURN_STATE_KEY });
      const saved = await changeReturnState(next);
      queries.setQueryData(RETURN_STATE_KEY, saved);
      return saved;
    }
    const saved = applyReturnChange(stored(), next, Date.now());
    if (typeof saved === "string") throw new Error("This reminder can’t be saved.");
    preferences.write(RETURN_STATE_NAME, JSON.stringify(saved));
    // Browser storage can refuse without a word: read back what it kept.
    if (JSON.stringify(stored()) !== JSON.stringify(saved)) throw new Error("This browser didn’t keep the change.");
    setLocal(saved);
    return saved;
  }, [hosted, queries, changeReturnState, preferences, stored]);

  return useMemo(() => ({
    offered,
    state: !offered ? null : hosted ? remote.data ?? null : local,
    failed: offered && hosted && remote.isError && remote.data === undefined,
    change,
    read: hosted ? { isPending: remote.isPending, fetchStatus: remote.fetchStatus } : { isPending: false, fetchStatus: "idle" as const },
  }), [offered, hosted, remote.data, remote.isError, remote.isPending, remote.fetchStatus, local, change]);
}
