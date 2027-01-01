import type { BotNote, BotReport } from "@noticeos/contract/bot-detector";
import { botDayGaps } from "@shared/bot-detector";
import { botNotes, tellNote, type BotStory } from "@shared/bot-story";
import type { SurfaceAnnotation } from "@shared/surface";
import { HeroChart, type HeroCallout, type HeroSeries } from "@/components/surface/HeroChart";
import { formatInt, formatSeriesDate } from "@/lib/format";
import { PART, type Part } from "./BotMarks";
import { countingFrom, storyNote, storySentence } from "./bot-figures";
import type { BotFixed } from "./bot-fixes";

const DAY_MS = 86_400_000;
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/** A note as the chart states it. Bots are told in the figures of the days that
 * are drawn. */
type Told = BotNote & { story: BotStory | null };

/** A crowd's first sentence stands out, and the rest explains it. */
function callout({ date, to, text, story, kind, ref }: Told): HeroCallout {
  const id = [kind, ref, date, to].join(" ");
  if (story) return { id, from: story.from, to: story.to, ...storyNote(story) };
  const [, title, rest] = /^(.*?\.)\s+(.*)$/s.exec(text) ?? [null, text, ""];
  return { id, from: date, to, title: title!, text: rest! };
}

const CHART_PARTS = ["people", "notChecked", "unclear", "bots"] as const satisfies readonly Part[];

/** The visits of each day, split, with the days that need an explanation named. */
export function DayChart({ report, split, from, to, fixes, site }: {
  report: BotReport;
  /** False while there are too few visits to say what they are. */
  split: boolean;
  from: string;
  to: string;
  fixes: readonly BotFixed[];
  site: string;
}) {
  const days = report.days.filter((day) => day.date >= from && day.date <= to);
  const series: HeroSeries[] = split ? CHART_PARTS.map((part) => ({
    name: PART[part].name,
    colorClass: PART[part].ink,
    points: days.flatMap((day) => (day[part] === null ? [] : [{ t: day.date, v: day[part] }])),
  })) : [{ name: "Visits", colorClass: "text-muted-foreground", points: days.map((day) => ({ t: day.date, v: day.visits })) }];
  const provisionalFrom = countingFrom(days);
  const early = days.filter((day) => day.provisional && (provisionalFrom === null || day.date < provisionalFrom));
  const cut = days.filter((day) => day.truncated);
  const withoutDevices = days.filter((day) => day.basis === "pages");
  const inRange = botNotes(report).filter((note) => note.date <= to && note.to >= from)
    .map((note): Told => ({ ...note, story: note.kind === "crowd" ? null : tellNote(report, note, from, to) }))
    // A busy time of which the answer covers no visit in these days.
    .filter((note) => note.story ?? note.text);
  const missing = Object.fromEntries(botDayGaps(report, from, to).missing.map((date) => [date, "Notice has no report for this day."]));
  const notesByDate = { ...missing, ...Object.fromEntries(days.map((day) => [day.date, [
    ...inRange.filter((note) => note.date <= day.date && note.to >= day.date).map((note) => storySentence(note.story) ?? note.text),
    ...(day.basis === "pages" ? ["Google Analytics gave no device details for this day."] : []),
    ...(day.truncated ? [day.missingVisits
      ? `Google Analytics' report about pages has ${formatInt(day.missingVisits)} more visits for this day than its report about devices.`
      : "Google Analytics cut this day's report, so there were more visits than this."] : []),
    ...(early.includes(day) ? ["Google Analytics was still counting this day when Notice read it."] : []),
  ].join(" ")]).filter(([, text]) => text)) };
  // The largest burst and the largest crowd, the two days that could be mistaken
  // for each other, or two bursts.
  const size = (note: BotNote) => {
    const inNote = (day: { date: string }) => day.date >= note.date && day.date <= note.to;
    const group = report.groups.find((entry) => entry.id === note.ref);
    return group ? sum(group.days.filter(inNote).map((day) => day.visits)) : report.crowds.find((entry) => entry.id === note.ref)?.visits ?? 0;
  };
  const largest = (notes: Told[], most: number) => notes.sort((a, b) => size(b) - size(a)).slice(0, most);
  const crowd = largest(inRange.filter((note) => note.kind === "crowd"), 1);
  const callouts = [...largest(inRange.filter((note) => note.alert), 2 - crowd.length), ...crowd].map(callout);
  const annotations: SurfaceAnnotation[] = fixes.filter((fix) => fix.on >= from && fix.on <= to)
    .map((fix) => ({ date: fix.on, label: "Fix went live", detail: `${fix.group?.name ?? "A bot"} · task ${fix.task.taskId}` }));
  const firstWithDevices = days.find((day) => day.basis === "devices")?.date;
  const unseen = withoutDevices.length === 0 ? null
    : !firstWithDevices ? "Google Analytics gave no device details for these days, so Notice could only look at the pages."
      : withoutDevices.every((day) => day.date < firstWithDevices)
        ? `Google Analytics gives device details from ${formatSeriesDate(firstWithDevices)}. For the days before, Notice could only look at the pages.`
        : `Google Analytics gave no device details for ${withoutDevices.length} of these days. There Notice could only look at the pages.`;
  return (
    <>
      <HeroChart
        series={series}
        variant="bars"
        stacked
        range={(Date.parse(to) - Date.parse(from)) / DAY_MS + 1}
        rangeShown
        end={to}
        height={280}
        format={formatInt}
        provisionalFrom={provisionalFrom}
        partialDates={[...cut, ...early].map((day) => day.date)}
        notesByDate={notesByDate}
        missingValue="Not known"
        annotations={annotations}
        callouts={callouts}
        ariaLabel={`Visits a day on ${site}${split ? `, split into ${CHART_PARTS.map((part) => `“${PART[part].name}”`).join(", ")}` : ""}`}
      />
      {unseen ? <p className="m-0 text-xs leading-relaxed text-muted-foreground">{unseen}</p> : null}
    </>
  );
}
