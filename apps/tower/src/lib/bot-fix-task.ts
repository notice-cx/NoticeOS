/** The task that keeps one bot out of a site's visit numbers, for the Fix this
 * sheet, the task form and the copied text. Every figure, the rule and who it
 * could affect come from the detection. */

import type { BotCertainty, BotFix, BotGroup } from "@noticeos/contract/bot-detector";
import { botDecisionKey } from "@noticeos/contract/bot-corrections";
import { taskHandoffSection, type TaskHandoff } from "@/lib/task-handoff";
import { formatCalendarRange, formatInt } from "@/lib/format";

type Conditions = NonNullable<BotFix["conditions"]>;

export type FixableBot = BotGroup & { fix: BotFix & { conditions: Conditions } };

/** A device value as Google Analytics names one, such as "Safari (in-app)".
 * Visitors choose what they send, and an agent reads the task: a value with
 * other characters, or a sentence of them, is never put into a rule. */
const DEVICE_VALUE = /^(?=.{1,40}$)[\p{L}\p{N}][\p{L}\p{N}.()/_-]*(?: [\p{L}\p{N}.()/_-]+){0,2}$/u;

/** Whether the detection offers a rule for this bot. */
export function isFixable(group: BotGroup): group is FixableBot {
  const { conditions } = group.fix;
  return group.verdict === "bot" && conditions !== null && Object.values(conditions).flat().every((value) => DEVICE_VALUE.test(value));
}

/** Why there is no rule for a bot. */
export function noRuleReason(group: BotGroup): string {
  return group.fix.conditions === null ? group.fix.text
    : "Notice offers no rule: this visitor sends a device name that is not in the usual form, so a rule could not name it exactly.";
}

/** The detection's reason while it is not sure enough, and the only one of its
 * reasons that a finished day can take away. */
const NOT_SURE_ENOUGH = /very sure/;

/** Whether a rule can still follow: Notice is not sure enough yet, and Google
 * Analytics has not finished counting some of the bot's days. */
export function mayGetRule(group: BotGroup): boolean {
  return group.verdict === "bot" && !group.corrected && group.fix.conditions === null
    && group.provisionalDates.length > 0 && NOT_SURE_ENOUGH.test(group.fix.text);
}

/** Whether the rule matches only a part of the bot's visits. The detection says
 * so in the rule's text from one visit in ten. */
export const coversPart = ({ fix, visits }: BotGroup): boolean => fix.conditions !== null && fix.catches < visits * 0.9;

/** What stays as it is, in the sheet and in the task. */
export const FIX_LIMITS = [
  "Nobody is blocked. The bot can still open every page.",
  "Every visitor gets the same page. The rule only decides whether Google Analytics counts the visit.",
  "Visits that Google Analytics already counted stay there.",
] as const;

export const FIX_APPROVAL = "Publishing the change needs the owner's approval.";

const SURE: Record<BotCertainty, string> = { high: "very sure", medium: "fairly sure" };

const oneOf = (values: readonly string[]): string => values.map((value) => `\`${value}\``).join(" or ");

/** Text from the report as words alone: no link, no HTML and no Markdown. */
const plain = (text: string): string => text
  .replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/[[\]<>`*|\\#~]+/g, "").replace(/\b(?:[a-z][a-z+.-]*:\/\/|www\.)\S*/giu, "…").replace(/\s+/g, " ").trim();

const sentence = (text: string): string => (/[.!?]$/.test(text) ? plain(text) : `${plain(text)}.`);

/** The facts behind the verdict, without one that repeats a page address: a
 * visitor wrote those, and the task does not need them. */
function measuredFacts({ evidence, pages }: BotGroup) {
  const addresses = [...pages.sections.map((part) => part.section), ...pages.examples.map((example) => example.page)].filter((address) => address.length > 1);
  return evidence.filter((fact) => fact.weight !== "context" && !addresses.some((address) => `${fact.text} ${fact.detail ?? ""}`.includes(address)));
}

/** The conditions in the words Google Analytics reports them in. */
export function fixConditions({ browsers, operatingSystems, screens }: Conditions): { label: string; values: string[] }[] {
  return [
    { label: "Browser", values: browsers },
    { label: "Operating system", values: operatingSystems },
    { label: "Screen resolution", values: screens },
  ].filter((condition) => condition.values.length > 0);
}

export function botFixHandoff(group: FixableBot, site: { id: string; name: string }, evidenceUrl?: string): TaskHandoff {
  const { fix } = group;
  const name = plain(group.name).slice(0, 80);
  const body = [
    "## The rule",
    "",
    sentence(fix.text),
    "",
    "Every condition must match. These are the values Google Analytics reports:",
    "",
    ...fixConditions(fix.conditions).map(({ label, values }) => `- ${label} is ${oneOf(values)}`),
    "",
    "Google Analytics takes the screen resolution from `screen.width` and `screen.height`. Do not add the browser version to the rule: people's browsers can report the same one.",
    "",
    `The rule matches ${formatInt(fix.catches)} of this bot's ${formatInt(group.visits)} visits from ${formatCalendarRange(group.firstSeen, group.lastSeen)}.`,
    "",
    "## Why Notice thinks this is a bot",
    "",
    ...(group.certainty ? [`Notice is ${SURE[group.certainty]}.`, ""] : ["A person marked it as a bot in Notice.", ""]),
    "What Notice measured, as data:",
    "",
    ...measuredFacts(group).map((fact) => `- ${sentence(fact.text)}${fact.detail ? ` ${sentence(fact.detail)}` : ""}`),
    "",
    "## Who the rule could wrongly affect",
    "",
    sentence(fix.affected),
    "",
    "## How to test it",
    "",
    ...fix.tests.map((test, index) => `${index + 1}. ${sentence(test)}`),
    "",
    "A counted visit shows in the developer tools under Network as a request whose path ends in `/g/collect`. If the page asks for consent, give it in every test: without it no visit is counted.",
    "",
    "## Limits",
    "",
    ...FIX_LIMITS.map((line) => `- ${line}`),
    "- Change nothing else: other counters, ads and the consent banner stay as they are.",
    `- ${FIX_APPROVAL} Prepare the change and the test results, then ask.`,
    "",
    "## After it is live",
    "",
    "Write `Refs: <this task's ID>` in the note of the release. Notice reads the date of the fix from it, compares the days before and after, and shows the result on the Bot Detector page.",
  ].join("\n");
  return {
    asset: site.id,
    kind: "finding",
    key: botDecisionKey(group.id),
    rule: botDecisionKey(group.id),
    title: `Leave a bot out of Google Analytics: ${name}`,
    summary: coversPart(group)
      ? `Stop ${site.name} from sending a part of one bot's visits to Google Analytics: ${formatInt(fix.catches)} of ${formatInt(group.visits)}. Notice calls the bot "${name}".`
      : `Stop ${site.name} from sending the visits of one bot to Google Analytics, so that its visit numbers count people. Notice calls the bot "${name}".`,
    evidenceUrl,
    body,
    acceptance: [
      "A visit that matches every condition of the rule sends nothing to Google Analytics.",
      "A visit that differs in one condition is still counted.",
      "Every visitor, matching or not, gets the same page and nobody is blocked.",
      "The owner approved publishing, and the release names this task.",
    ],
    priority: 2,
  };
}

/** The text to copy: the whole task to read, then how an agent files it. */
export function botFixText(handoff: TaskHandoff): string {
  return [
    `# ${handoff.title}`,
    "",
    handoff.summary,
    ...(handoff.evidenceUrl ? ["", `Evidence: ${handoff.evidenceUrl}`] : []),
    "",
    handoff.body ?? "",
    "",
    "## Done when",
    "",
    ...(handoff.acceptance ?? []).map((line) => `- [ ] ${line}`),
    "",
    ...taskHandoffSection(handoff),
  ].join("\n");
}
