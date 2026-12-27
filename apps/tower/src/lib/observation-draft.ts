import { useCallback, useMemo, useState } from "react";
import type { NewTask } from "@/lib/api";
import { useBrowserRuntime } from "@/lib/browser-context";
import { createOwnerStorage } from "@/lib/browser-storage";
import { randomId } from "@/lib/uuid";
import { OBSERVATION_TEXT_MAX } from "@shared/observation";

/** What a person has written in Add work and not yet filed or thrown away. */
export interface ObservationDraft {
  text: string;
  /** One key for one submission, made with the draft: however often it is
   * sent, the task service saves it once. */
  key: string;
  /** The exact request sent, while its answer is unknown. Only this request
   * can be sent under the key again. */
  sent: NewTask | null;
}

const NAME = "add-work-draft";

export function newObservationDraft(text = ""): ObservationDraft {
  return { text, key: `tower-${randomId()}`, sent: null };
}

function parsed(raw: string | null): ObservationDraft | null {
  try {
    const value = JSON.parse(raw ?? "null") as Partial<ObservationDraft> | null;
    if (typeof value?.text !== "string" || value.text.length > OBSERVATION_TEXT_MAX || typeof value.key !== "string") return null;
    const sent = value.sent;
    return { text: value.text, key: value.key,
      sent: typeof sent?.project === "string" && typeof sent.title === "string" ? sent : null };
  } catch {
    return null;
  }
}

/**
 * The draft, kept in this tab for this person and workspace. A phone may drop
 * a page in the background, and a person who gets no answer often reloads: the
 * words, the key and a request without an answer have to outlive both.
 */
export function useObservationDraft() {
  const runtime = useBrowserRuntime();
  const storage = useMemo(() => {
    let session: Storage | undefined;
    try { session = window.sessionStorage; } catch { /* The draft still lasts until a reload. */ }
    const active = () => { if (runtime.guard(() => true)() !== true) throw new Error("This browser context is no longer active."); };
    return createOwnerStorage({ ...runtime.owner, clientGeneration: 0 }, session, active, runtime.assertReadable);
  }, [runtime]);
  const [draft, setDraft] = useState<ObservationDraft>(() => parsed(storage.read(NAME)) ?? newObservationDraft());
  const save = useCallback((next: ObservationDraft) => {
    // An answer can arrive after the person signed out or changed workspace.
    if (runtime.guard(() => true)() !== true) return;
    setDraft(next);
    if (next.text === "" && next.sent === null) storage.forget(NAME);
    else storage.write(NAME, JSON.stringify(next));
  }, [runtime, storage]);
  return { draft, save };
}
