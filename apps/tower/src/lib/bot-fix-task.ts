/** The task that keeps one bot out of a site's visit numbers, for the Fix this
 * sheet, the task form and the copied text. Every figure, the rule and who it
 * could affect come from the detection. */

import type { BotCertainty, BotFix, BotGroup } from "@noticeos/contract/bot-detector";
import { botDecisionKey } from "@noticeos/contract/bot-corrections";
import { ruleTests, rulesInCode, type Conditions } from "@/lib/bot-fix-rule";
import { taskHandoffSection, type TaskHandoff } from "@/lib/task-handoff";
import { formatCalendarRange, formatInt } from "@/lib/format";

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

/** Whether only the days that Google Analytics is still counting keep the
 * detection from offering a rule. */
export const mayGetRule = (group: BotGroup): boolean =>
  group.verdict === "bot" && group.fix.ruleCanFollow && group.provisionalDates.length > 0;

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

/** Text from the report as words alone: no link, no HTML and no Markdown. */
const plain = (text: string): string => text
  .replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/[[\]<>`*|\\#~]+/g, "").replace(/\b(?:[a-z][a-z+.-]*:\/\/|www\.)\S*/giu, "…").replace(/\s+/g, " ").trim();

const sentence = (text: string): string => (/[.!?]$/.test(text) ? plain(text) : `${plain(text)}.`);

/** The first facts that the verdict stands on. The page holds the others. One
 * that repeats a page address is left out too: a visitor wrote it. */
function strongestFacts({ evidence, pages }: BotGroup) {
  const addresses = [...pages.sections.map((part) => part.section), ...pages.examples.map((example) => example.page)].filter((address) => address.length > 1);
  return evidence.filter((fact) => fact.weight === "strong" && !addresses.some((address) => `${fact.text} ${fact.detail ?? ""}`.includes(address))).slice(0, 3);
}

/** Whether the id under which Notice keeps this bot ends in its language, which
 * no rule uses. */
const endsInLanguage = ({ id, technical }: BotGroup): boolean => technical.languages.some((entry) => id.endsWith(`:${entry.split(" ")[0]!}`));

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
    "Every condition must match. This is what Google Analytics reports and how code sees it. The user agent is `navigator.userAgent`.",
    "",
    ...rulesInCode(fix.conditions).map((line) => `- ${line}`),
    "",
    `Do not add the browser version or the language: people's browsers report the same ones.${endsInLanguage(group) ? " This task's key ends in the language only to tell bots apart." : ""}`,
    "",
    "The simplest way is not to start Google Analytics for such a visit. Google's script may still load where something else on the page needs it.",
    "",
    // Where it covers only a part, its own text has said so.
    ...(coversPart(group) ? [] : [`It matches ${formatInt(fix.catches)} of this bot's ${formatInt(group.visits)} visits from ${formatCalendarRange(group.firstSeen, group.lastSeen)}.`, ""]),
    "## Why Notice thinks this is a bot",
    "",
    `${group.certainty ? `Notice is ${SURE[group.certainty]}` : "A person marked it as a bot in Notice"}. The strongest signs, as data:`,
    "",
    ...strongestFacts(group).map((fact) => `- ${sentence(fact.text)}${fact.detail ? ` ${sentence(fact.detail)}` : ""}`),
    "",
    "## Who the rule could wrongly affect",
    "",
    sentence(fix.affected),
    "",
    "## How to test it",
    "",
    "Test a copy before you publish. It reports to the same Google Analytics as the published product, so block the requests whose path ends in `/g/collect`, or answer them yourself. Otherwise every test adds a visit to the owner's numbers. A blocked request means that the visit would be counted.",
    "",
    ...ruleTests(fix.conditions).map((test, index) => `${index + 1}. ${test}`),
    "",
    "If the page asks for consent, test a visitor who agreed earlier and one who agrees after the page has loaded. Some products send nothing before that, others already do.",
    "",
    "## Limits",
    "",
    ...FIX_LIMITS.map((line) => `- ${line}`),
    "- Change nothing else: other counters, ads and the consent banner stay as they are.",
    "",
    "## Publishing",
    "",
    `1. ${FIX_APPROVAL} Show the change and the test results, then ask. Where a push publishes the change, ask before the push.`,
    "2. Before you publish, write `Refs: <this task's ID>` in the commit message or the release note.",
    "3. Close the task once the change is live. Notice dates the fix by the release that names the task, or else by the day the task was closed, and compares the days before and after on the Bot Detector page.",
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
      "A visit that differs only in the browser, only in the system or only in the screen size is still counted.",
      "Every visitor, matching or not, gets the same page and nobody is blocked.",
      "The owner approved publishing, and the commit or the release names this task.",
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
