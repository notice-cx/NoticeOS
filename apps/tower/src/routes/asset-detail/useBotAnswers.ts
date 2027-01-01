import { useLayoutEffect, useRef, type RefObject } from "react";
import { botAnsweredRow, botDecisionId } from "@noticeos/contract/bot-corrections";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { useDecisionWriters } from "@/hooks/useDecisionWriters";
import { useFindingDecisions } from "@/hooks/useFindingDecisions";
import { BotAnswerOutdatedError } from "@/lib/api";
import { useOwnerToast } from "@/lib/browser-context";

/** Why an answer was not saved. The page reads the newest report at the same
 * time, so these ask the person to look again, and not to reload. */
const OUTDATED: Record<string, string> = {
  gone: "Your answer was not saved: the newest report does not have these visits any more.",
  changed: "Your answer was not saved: these visits look different in the newest report. Look at them again, and then answer.",
  "report-not-found": "Your answer was not saved: this page showed an older report, which Notice does not keep any more. Look at these visits again, and then answer.",
  "check-failed": "Your answer was not saved: the newest check for bots failed, so Notice cannot tell whether these visits still look the same. Answer again after the next check.",
};

/** A person's answers about bots, each saved together with the report it was
 * given for. One that the newest report no longer fits is taken back, and the
 * person is told why until they answer again or close it. `onRefused` gets the id
 * of the group or busy time before the newest report is on the page. */
export function useBotAnswers({ asset, decisions }: Pick<AssetDetailFor<"bot-detector">, "asset" | "decisions">, report: string, onRefused: (id: string) => void) {
  const toast = useOwnerToast();
  // Each message has an id of its own. Sonner closes one two frames after it is
  // told to, and would close a new one that a fast server caused in between.
  const refusal = useRef<string | number | undefined>(undefined);
  const { decideFinding, refresh } = useDecisionWriters(asset.id);
  return useFindingDecisions(decisions, (key, status) => {
    if (refusal.current !== undefined) toast.dismiss(refusal.current);
    return decideFinding(key, status, report).catch((error: unknown) => {
      if (error instanceof BotAnswerOutdatedError) onRefused(botAnsweredRow(botDecisionId(key)));
      throw error;
    });
  }, (error) => {
    if (!(error instanceof BotAnswerOutdatedError)) return toast.error("Not saved. Your answer is unchanged.");
    refusal.current = toast.error(OUTDATED[error.reason ?? ""] ?? error.message, { duration: Infinity, closeButton: true });
    return refresh();
  });
}

/** Keeps the keyboard where the person was when the control they used is gone: on
 * what took its place in the row, or on the answer at the top when the row is gone
 * too, or the whole report. An answer does that, and so does one that the store
 * refused. */
export function useKeptFocus(root: RefObject<HTMLElement | null>) {
  const last = useRef<{ control: HTMLElement; row: string | null } | null>(null);
  useLayoutEffect(() => {
    const from = last.current;
    const page = root.current;
    if (!from || !page || from.control.isConnected || document.activeElement !== document.body) return;
    last.current = null;
    const row = [...page.querySelectorAll<HTMLElement>("[data-bot-row]")].find((entry) => entry.dataset.botRow === from.row);
    (row?.querySelector<HTMLElement>("[data-bot-answer] button") ?? row?.querySelector("button") ?? page.querySelector<HTMLElement>("h2"))?.focus();
  });
  useLayoutEffect(() => () => {
    // What is shown in place of the report is on the page a moment later.
    if (last.current) queueMicrotask(() => { if (document.activeElement === document.body) document.getElementById("bot-answer")?.focus(); });
  }, []);
  return {
    onFocus: ({ target }: { target: HTMLElement }) => {
      // A sheet over the page reports its focus here too, and takes care of it.
      if (root.current?.contains(target)) last.current = { control: target, row: target.closest<HTMLElement>("[data-bot-row]")?.dataset.botRow ?? null };
    },
    onBlur: () => { last.current = null; },
  };
}
