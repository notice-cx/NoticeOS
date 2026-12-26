import { TEMPO_MPP_SOURCE } from "@noticeos/contract/tempo-mpp";
import { sitePath } from "@shared/first-run";
import { laneProvider } from "@shared/integrations";
import type { UnreadRevenue } from "@shared/revenue-coverage";
import { nameList } from "@shared/site-noun";
import { TASK_SOURCES_PATH } from "@shared/task-source";
import type { AssetCard, PortfolioBand, SystemBand } from "@shared/wall";
import type { WorkPayload } from "@shared/work";
import { failingRevenue, missedYesterday, readRevenue, revenueIssues, sourcesPath } from "./revenue-reading";
import { trafficIssues } from "./traffic-reading";
import { compareIssues, wallIssues, type WallIssue, type WallIssueInputs } from "./wall-issues";
import { withSystemIssues } from "./wall-system-state";
import { taskPath } from "./task-path";

/** Portfolio problems keep their scope when a surface hides ordinary asset rows. */
export function portfolioIssues({ system, ...inputs }: WallIssueInputs & { system?: SystemBand }): WallIssue[] {
  return withSystemIssues(wallIssues(inputs), system, inputs.nowMs);
}

/** The projects whose waiting tasks a task read could not count. */
export const unreadProjects = (work: Pick<WorkPayload, "projects" | "refusedProjects">): string[] =>
  [...work.refusedProjects ?? [], ...work.projects.filter((project) => !project.ok || project.counts.waiting === null).map((project) => project.name)];

/** With no start: every read dates itself, and none records when a project
 * stopped answering. */
function taskIssues(projects: readonly string[]): WallIssue[] {
  if (projects.length === 0) return [];
  return [{
    key: "tasks-unread", severity: "warn", assets: [], site: nameList(projects),
    line: "Tasks could not be read", mark: "Tasks not read", since: null, conditions: ["signal-freshness"],
  }];
}

type UnreadLists = Pick<PortfolioBand, "unreadRevenue" | "unreadOtherRevenue">;

/** Every source the open month is missing a day of, whatever its currency. */
export const unreadSources = (portfolio: UnreadLists | undefined): UnreadRevenue[] =>
  [...portfolio?.unreadRevenue ?? [], ...portfolio?.unreadOtherRevenue ?? []];

/** The Wall's problems and every read a desk total is short of, so a figure
 * drawn as a dash always has its source in the list. */
export function deskIssues({ portfolio, unreadTasks = [], ...inputs }: WallIssueInputs & {
  system?: SystemBand;
  portfolio?: UnreadLists;
  /** The projects the newest task read could not count. */
  unreadTasks?: readonly string[];
}): WallIssue[] {
  const month = readRevenue(unreadSources(portfolio), inputs.connections, inputs.nowMs).failed;
  const failed = [...month, ...missedYesterday(inputs.assets, inputs.connections, inputs.nowMs).filter((day) =>
    !month.some(({ asset, source, fault }) => asset === day.asset && source === day.source && fault === day.fault))];
  return [
    ...portfolioIssues(inputs),
    ...revenueIssues([...failed, ...failingRevenue(inputs.assets, { failed }, inputs.connections, inputs.nowMs)]),
    ...trafficIssues(inputs.assets, inputs.connections, inputs.nowMs),
    ...taskIssues(unreadTasks),
  ].sort(compareIssues);
}

/** A problem that is a source not read, which System health explains. */
export const isUnreadSource = (issue: Pick<WallIssue, "key">) => /^(?:source|revenue|traffic|tasks)-/.test(issue.key);

export function issueDestination(issue: WallIssue, assets: readonly AssetCard[]): string {
  if (issue.task) return taskPath(issue.task, issue.assets.length === 1 ? issue.assets[0] : undefined);
  if (issue.key.startsWith("tasks-")) return TASK_SOURCES_PATH;
  // The source a total is missing: "revenue-tempo-mpp-failing", "traffic-ga4-overdue".
  const source = /^(?:revenue|traffic)-(.+)-[a-z]+$/.exec(issue.key)?.[1];
  if (source === TEMPO_MPP_SOURCE) return sourcesPath(issue.assets, source);
  const asset = issue.assets.length === 1 ? assets.find(candidate => candidate.id === issue.assets[0]) : undefined;
  if (asset) return isUnreadSource(issue) ? sourcesPath([asset.id]) : sitePath(asset);
  if (source) return `/integrations?provider=${laneProvider(source) ?? source}`;
  return issue.key.startsWith("system-") || isUnreadSource(issue) ? "/health" : "/alerts";
}
