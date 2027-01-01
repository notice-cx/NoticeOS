import { Copy } from "lucide-react";
import { useId, useMemo, type ReactNode } from "react";
import { FileTaskButton } from "@/components/TaskComposer";
import { Button } from "@/components/ui/button";
import { Sheet } from "@/components/ui/sheet";
import { useCopyFlash } from "@/hooks/useCopyFlash";
import { FIX_APPROVAL, FIX_LIMITS, botFixHandoff, botFixText, coversPart, fixConditions, type FixableBot } from "@/lib/bot-fix-task";
import { ruleTests } from "@/lib/bot-fix-rule";
import { copyText } from "@/lib/clipboard";
import { formatInt } from "@/lib/format";
import { countVisits } from "./bot-figures";

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="m-0 text-sm font-semibold text-foreground">{title}</h3>
      <div className="mt-1.5 flex flex-col gap-2 text-sm leading-relaxed text-secondary-foreground">{children}</div>
    </section>
  );
}

/** What keeping one bot out of the numbers changes, and the task for it. The
 * task is only created when the person confirms it in the task form. */
export function BotFixSheet({ group, day, site, evidenceUrl, onClose, onCreate }: {
  group: FixableBot;
  /** What the page calls it when it is the bot of one day: "the Jun 29 bot". */
  day: string | null;
  site: { id: string; name: string };
  evidenceUrl?: string;
  onClose: () => void;
  /** Opens the task form in place of this sheet. */
  onCreate: () => void;
}) {
  const heading = useId();
  const [copied, flash] = useCopyFlash();
  const handoff = useMemo(() => botFixHandoff(group, site, evidenceUrl), [group, site, evidenceUrl]);
  const { fix } = group;
  return (
    <Sheet
      labelledBy={heading}
      onClose={onClose}
      className="md:max-w-[520px]"
      data={{ "data-bot-fix": group.id }}
      header={<p className="m-0 min-w-0 text-sm text-muted-foreground wrap-anywhere">Fix this: {group.name}{day ? `, ${day}` : ""}</p>}
    >
      <h2 id={heading} data-autofocus="" tabIndex={-1} className="m-0 -mt-3 text-figure-sm text-foreground outline-none">Keep {coversPart(group) ? "a part of " : ""}this bot out of your numbers</h2>
      <p className="m-0 text-sm leading-relaxed text-foreground">Notice prepares a task for whoever works on {site.name}. {FIX_APPROVAL}</p>
      <Part title="What changes">
        <p className="m-0">{site.name} stops sending {coversPart(group) ? <>a part of this bot's visits to Google Analytics: {formatInt(fix.catches)} of its {countVisits(group.visits)} in this report match the rule.</> : <>this bot's visits to Google Analytics: {countVisits(fix.catches)} in this report would match.</>}</p>
        <ul className="m-0 flex list-disc flex-col gap-1 ps-5">{FIX_LIMITS.map((line) => <li key={line}>{line}</li>)}</ul>
      </Part>
      <Part title="The exact rule">
        <div className="rounded-control bg-muted px-4 py-3">
          <p className="m-0 text-foreground">{fix.text}</p>
          <dl className="m-0 mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
            {fixConditions(fix.conditions).map(({ label, values }) => (
              <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="m-0 font-mono text-foreground wrap-anywhere">{values.join(" or ")}</dd></div>
            ))}
          </dl>
        </div>
        <p className="m-0 text-xs text-muted-foreground">The browser version is not in the rule: people's browsers can report the same one.</p>
      </Part>
      <Part title="Who it could wrongly affect"><p className="m-0">{fix.affected}</p></Part>
      <Part title="How to test it">
        <p className="m-0">On a copy of {site.name}, before anything is published. First block its requests to Google Analytics and to every other counter on the page: a copy reports to the same ones, so each test would add a visit to your numbers.</p>
        <ol className="m-0 flex list-decimal flex-col gap-1.5 ps-5">{ruleTests(fix.conditions).map((test) => <li key={test}>{test}</li>)}</ol>
      </Part>
      <Part title="Afterwards">
        <p className="m-0">Notice compares the days before and after, and shows here if the bot is gone. It takes the date from the release that names the task, or from the day the task is closed.</p>
      </Part>
      <div className="sticky -bottom-5 -mx-5 -mb-5 mt-auto flex flex-wrap items-center gap-2 border-t border-border bg-card px-5 py-4">
        <FileTaskButton label="Create task" variant="default" size="default" onOpen={onCreate} />
        <Button type="button" variant="outline" onClick={() => { void copyText(botFixText(handoff)).then(flash, () => {}); }}>
          <Copy aria-hidden />{copied ? "Copied" : "Copy the text"}
        </Button>
      </div>
    </Sheet>
  );
}
