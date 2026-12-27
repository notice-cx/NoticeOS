import { useEffect, useState } from "react";
import { RETURN_AFTER_MS, readThrough, returnRecap, visitToSave, type RecapInputs, type ReturnRecap } from "@shared/return-recap";
import type { ReturnStateRead } from "./useReturnState";

/** A visit this page moved: what it recapped, and the state it saved. */
interface Kept {
  since: string;
  at: string | null;
  savedMs: number;
  /** The person marked it as read, rather than moving it by using Home. */
  read: boolean;
}

export interface ReturnVisit {
  /** Null when there is nothing to say: a first visit, or a person who was
   * here a short while ago. */
  recap: ReturnRecap | null;
  /** This recap was marked as read on this page. */
  read: boolean;
  /** Null when the reads give no time to save, so nothing can be marked. */
  markRead: (() => Promise<void>) | null;
}

/**
 * The recap for this visit, and the only writer of the last visit. Drawing,
 * reloading and refreshing Home save nothing. While a recap lists something,
 * only marking it as read moves the visit. With nothing to read, the person's
 * own first press, key or scroll does. A person with no visit yet gets one
 * when Home is first in view: there is no recap they could miss.
 */
export function useReturnVisit({ state, change }: ReturnStateRead, inputs: Omit<RecapInputs, "seenAt">): ReturnVisit {
  const [kept, setKept] = useState<Kept | null>(null);
  const [refused, setRefused] = useState(false);
  const { nowMs } = inputs;
  const seenAt = state?.seenAt ?? null;
  // Another device that moved the visit on ends what this page kept.
  const pinned = kept !== null && kept.at === seenAt && nowMs - kept.savedMs < RETURN_AFTER_MS ? kept : null;
  const recap = state === null ? null : returnRecap({ ...inputs, seenAt: pinned?.since ?? seenAt });
  const through = readThrough(inputs);
  // Newer tasks are still on their way: a visit saved now would date from the
  // old ones, and what they bring would pass for news from this visit.
  const arriving = inputs.workOld && !!inputs.work?.capturedAt;
  const next = state === null || refused || arriving ? null : visitToSave(seenAt, through, pinned ? null : recap);
  const quietSince = !pinned && recap?.quiet ? recap.since : null;

  useEffect(() => {
    if (next === null) return;
    let sent = false;
    const save = () => {
      if (sent || document.visibilityState === "hidden") return;
      sent = true;
      // Refused, the visit stays where it was and the next recap starts there.
      change({ seen: next }).then(
        (saved) => setKept(quietSince === null ? null : { since: quietSince, at: saved.seenAt, savedMs: Date.now(), read: false }),
        () => setRefused(true),
      );
    };
    if (seenAt === null) {
      save();
      document.addEventListener("visibilitychange", save);
      return () => document.removeEventListener("visibilitychange", save);
    }
    const acts = ["pointerdown", "keydown", "wheel"] as const;
    for (const act of acts) window.addEventListener(act, save, { passive: true });
    return () => { for (const act of acts) window.removeEventListener(act, save); };
  }, [next, seenAt, quietSince, change]);

  const markRead = through === null || recap === null ? null : async () => {
    const saved = await change({ seen: through });
    setKept({ since: recap.since, at: saved.seenAt, savedMs: Date.now(), read: true });
  };
  return {
    // What changes while a person is here is not news from an absence.
    recap: pinned && !pinned.read && !recap?.quiet ? null : recap,
    read: pinned?.read ?? false,
    markRead,
  };
}
