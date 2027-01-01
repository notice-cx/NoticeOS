import { UserRoundCheck } from "lucide-react";
import type { ReactNode } from "react";
import type { BotCertainty } from "@noticeos/contract/bot-detector";
import type { BotAnswer, BotParts, BotShareDay } from "@shared/bot-detector";
import { BarStrip } from "@/components/viz/BarStrip";
import { cn } from "@/lib/utils";
import { CERTAINTY_WORD, comingLine, countingFrom, dayShare, shareSentence } from "./bot-figures";

/** One colour and one name per kind of visit, wherever the page shows one. */
export const PART = {
  people: { name: "Look like people", ink: "text-traffic" },
  notChecked: { name: "No device details", ink: "text-unchecked" },
  unclear: { name: "Odd, but unclear", ink: "text-unclear" },
  bots: { name: "Likely bots", ink: "text-foreground" },
} as const;

export type Part = keyof typeof PART;

const PARTS = Object.keys(PART) as Part[];

export function PartKey({ part, children }: { part: Part; children?: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden className={cn("size-2.5 shrink-0 rounded-xs bg-current", PART[part].ink)} />
      {children ?? PART[part].name}
    </span>
  );
}

/** The visits as one bar, split. The figures under it say the same in words. */
export function SplitBar({ parts, className }: { parts: BotParts; className?: string }) {
  return (
    <div aria-hidden data-bot-split="" className={cn("flex h-6 gap-0.5 overflow-hidden rounded-xs", className)}>
      {PARTS.map((part) => parts[part] > 0 ? (
        <span key={part} data-part={part} className={cn("min-w-0.75 bg-current", PART[part].ink)} style={{ flexGrow: parts[part], flexBasis: 0 }} />
      ) : null)}
    </div>
  );
}

const STEPS: Record<BotCertainty, number> = { high: 3, medium: 2 };

/** How sure Notice is: three steps and always the word. Without a level it is
 * unclear, and which way that leans stays a quiet hint. */
export function Certainty({ level, hint }: { level: BotCertainty | null; hint?: string | null }) {
  const steps = level ? STEPS[level] : 0;
  return (
    <span className="inline-flex items-start gap-2 text-xs font-medium text-foreground" data-certainty={level ?? "none"}>
      <span aria-hidden className="flex h-3 shrink-0 items-end gap-0.5">
        {[1, 2, 3].map((step) => (
          <span key={step} className={cn("w-1 rounded-xs", step <= steps ? "bg-foreground" : "bg-muted-foreground/30")} style={{ height: `${step * 0.25}rem` }} />
        ))}
      </span>
      <span>
        <span className="sr-only">How sure: </span>{level ? CERTAINTY_WORD[level] : "Unclear"}
        {hint ? <>, <span className="whitespace-nowrap font-normal text-muted-foreground">{hint}</span></> : null}
      </span>
    </span>
  );
}

/** In place of the certainty once a person has answered. */
export function DecidedMark() {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium text-accent-text">
      <UserRoundCheck aria-hidden className="size-3.5" />Answered
    </span>
  );
}

/** Whether it is over, in a line of its own. When Notice calls a bot gone is in
 * the bot's row. */
export function ComingLine({ answer, className }: { answer: BotAnswer; className?: string }) {
  const line = comingLine(answer);
  return line ? (
    <p className={cn("m-0 mt-2 text-secondary-foreground", className)} data-bot-coming={answer.coming?.state ?? "stopped"}>
      <strong className="font-semibold text-foreground">{line.word}:</strong> {line.rest}
    </p>
  ) : null;
}

/** Likely bots as a share of each day, with the day that stands out named. */
export function ShareStrip({ shares, className }: { shares: readonly BotShareDay[]; className?: string }) {
  const said = shareSentence(shares);
  if (!said) return null;
  return (
    <div className={cn("min-w-0", className)} data-bot-shares="">
      <p className="m-0 mb-2 text-xs text-muted-foreground">Likely bots, share of each day</p>
      <BarStrip
        data={shares.map((day) => ({ t: day.date, v: day.share === null ? null : day.share * 100 }))}
        tone={PART.bots.ink}
        inked
        highlight={said.day ?? ""}
        provisionalFrom={countingFrom(shares)}
        format={(percent) => dayShare(percent / 100)}
        missingLabel="not known"
        ariaLabel="Likely bots, share of each day"
        className="h-20"
      />
      <p className="m-0 mt-2 text-sm leading-relaxed text-muted-foreground">
        <strong className="font-semibold text-foreground">{said.main}</strong>{said.rest ? ` ${said.rest}` : ""}
      </p>
    </div>
  );
}
