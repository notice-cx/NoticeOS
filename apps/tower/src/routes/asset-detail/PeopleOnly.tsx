import type { ComponentProps } from "react";
import { useSearchParams } from "react-router-dom";
import type { BotDay } from "@noticeos/contract/bot-detector";
import { HeroChart, type HeroSeries } from "@/components/surface/HeroChart";
import { pillChoiceClass, pillChoiceStateClass, pillPickerStateClass } from "@/components/ui/pill";
import { formatInt } from "@/lib/format";
import { cn } from "@/lib/utils";
import { VISITS_CHOICE, VISITS_PARAM, countVisits, countingFrom, dayRange, gapSentence, withoutBots } from "./bot-figures";
import { PART, type Part } from "./BotMarks";
import { TrendPanel } from "./trend-panels";

const STAYS_IN = ["people", "notChecked", "unclear"] as const satisfies readonly Part[];

/** The sessions chart with a switch that leaves the likely bots out. Off, it is
 * the chart as Google Analytics counts it. On, it says so, and it draws the
 * device report's own total beside what is left: the two reports count
 * differently, so nothing is taken off the daily total. */
export function SessionsPanel({ botDays, ...panel }: ComponentProps<typeof TrendPanel> & { botDays: readonly BotDay[] | null }) {
  const [params, setParams] = useSearchParams();
  const on = params.get(VISITS_PARAM) === "people";
  const setOn = (next: boolean) => setParams((current) => {
    const updated = new URLSearchParams(current);
    if (next) updated.set(VISITS_PARAM, "people");
    else updated.delete(VISITS_PARAM);
    return updated;
  }, { replace: true });
  const left = botDays && withoutBots(botDays, panel.days);
  if (!left) return <TrendPanel {...panel} />;
  const control = (
    <span role="group" aria-label="Which visits" className="inline-flex flex-wrap items-center gap-1 rounded-control bg-muted/75 p-1">
      {[false, true].map((people) => (
        <button key={String(people)} type="button" aria-pressed={on === people} onClick={() => setOn(people)}
          className={cn(pillChoiceClass, people && on ? pillPickerStateClass(true) : pillChoiceStateClass(on === people), "motion-reduce:transition-none")}>
          {people ? VISITS_CHOICE.people : VISITS_CHOICE.all}
        </button>
      ))}
    </span>
  );
  if (!on) return <TrendPanel {...panel} control={control} />;
  const { days, from, to, visits, bots, unclear, notChecked, gaps } = left;
  const series: HeroSeries[] = [
    ...STAYS_IN.map((part) => ({
      name: PART[part].name, colorClass: PART[part].ink, points: days.map((day) => ({ t: day.date, v: day[part] ?? 0 })),
    })),
    { name: VISITS_CHOICE.all, colorClass: "text-foreground", reference: true, points: days.map((day) => ({ t: day.date, v: day.visits })) },
  ];
  const stay = [
    notChecked > 0 ? `${countVisits(notChecked)} without device details` : null,
    unclear > 0 ? `${countVisits(unclear)} that ${unclear === 1 ? "is" : "are"} odd, but unclear,` : null,
  ].filter(Boolean).join(" and ");
  const about = gapSentence(gaps);
  const notes = (dates: readonly string[], text: string) => dates.map((date) => [date, text]);
  return (
    <article className="min-w-0 border-t border-border/60 pt-3" data-growth-chart={panel.title} data-people-only="">
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
        <h3 className="text-[13px] font-semibold">{panel.title}</h3>
        {control}
        <span className="ml-auto text-xs tabular-nums text-foreground">{countVisits(visits - bots)}</span>
      </div>
      <p className="m-0 mt-1 text-xs tabular-nums text-muted-foreground">{dayRange(from, to)}{days.length < left.length ? `, ${days.length} of these ${left.length} days` : ""}</p>
      <p role="status" className="m-0 mt-2.5 rounded-control bg-accent-soft px-3 py-2 text-xs leading-relaxed text-accent-text">
        <strong className="font-semibold">{VISITS_CHOICE.people} is on.</strong>{" "}
        {bots > 0 ? `${formatInt(bots)} likely bot ${bots === 1 ? "visit is" : "visits are"} left out of ${formatInt(visits)}.` : `No likely bots among ${countVisits(visits)}, so nothing is left out.`}
        {stay ? ` ${stay} stay in.` : ""}{about ? ` ${about}` : ""}
      </p>
      <HeroChart
        series={series}
        variant="bars"
        stacked
        range={left.length}
        rangeShown
        end={to}
        height={180}
        provisionalFrom={countingFrom(days)}
        partialDates={gaps.counting}
        notesByDate={Object.fromEntries([
          ...notes(gaps.missing, "Notice has no report for this day."),
          ...notes(gaps.cut, "Google Analytics does not list every visit of this day by device."),
          ...notes(gaps.counting, "Google Analytics was still counting this day when Notice read it."),
        ])}
        format={formatInt}
        className="mt-2.5"
        missingValue="Not known"
        ariaLabel={`${panel.asset} visits a day without likely bots, beside all visits`}
      />
      <p className="m-0 mt-2 text-xs leading-relaxed text-muted-foreground">
        Both numbers come from Google Analytics' report about devices. It counts more visits than the daily total under {VISITS_CHOICE.all}, so the two do not have to match.
      </p>
    </article>
  );
}
