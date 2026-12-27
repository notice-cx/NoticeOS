import type { Audience, GoalPlan } from "@shared/goal-plan";
import { actions, goalTopic } from "./goal-measures";

/** How to try the product as the people the goal is for. */
export const asAudience: Record<Audience, string> = {
  Everyone: "on a phone",
  "First-time visitors": "in a private window",
  "Returning visitors": "as someone coming back",
  "People on phones": "on a phone",
};
export const audiencePeople: Record<Audience, string> = {
  Everyone: "people",
  "First-time visitors": "first-time visitors",
  "Returning visitors": "returning visitors",
  "People on phones": "people on phones",
};

export interface GoalWork {
  kind: "maintain" | "improve";
  text: string;
  /** What it waits for, or null when it can start now. */
  waits: string | null;
}

/** The upkeep and the improvement that follow the first check, for the people
 * and the result the goal names. Upkeep needs no measurement. An improvement
 * waits for one, because nothing could show whether it helped. Neither files
 * work or permits a release. */
export function goalWork({ goal, plan, purpose, website, measuring, urgent }: {
  goal: string; plan: GoalPlan;
  /** What people come to do, when the goal's own words don't say. */
  purpose: string;
  website: boolean;
  /** An outcome check is open on this product. */
  measuring: boolean;
  /** The first check looks into a problem. */
  urgent: boolean;
}): GoalWork[] {
  const who = audiencePeople[plan.audience], as = asAudience[plan.audience];
  const noun = goalTopic(goal)?.noun, measure = plan.baseline?.measure ?? "";
  const about = noun?.startsWith("search") ? "search" : noun === "visitors" ? "visitors" : noun ? "action"
    : /\/(?:clicks|impressions)$/.test(measure) ? "search" : /\/(?:active_users|people)$/.test(measure) ? "visitors" : "action";
  const task = (actions.find(action => action.value === noun)?.purpose ?? purpose).replace(/^./u, letter => letter.toLowerCase());
  const work = {
    search: {
      maintain: `search for this product ${as} and check that ${who} still reach the page each result describes.`,
      improve: `Rewrite the title of a page that ${who} see in search but rarely open.`,
    },
    visitors: {
      maintain: `open the page most visitors land on ${as} and check that it still loads for ${who}.`,
      improve: `Find the page that brings in the most ${who} and make its next step clearer.`,
    },
    action: {
      maintain: `open ${website ? "the home page" : "the first screen"} ${as} and check that ${who} can still ${task}.`,
      improve: `Find where ${who} stop before they can ${task}, and suggest one change there.`,
    },
  }[about];
  return [
    { kind: "maintain", waits: null, text: `After each release, ${work.maintain}` },
    { kind: "improve", text: work.improve,
      waits: measuring ? "Waits for the open outcome check" : !plan.baseline ? "Waits for a baseline"
        : urgent ? "Waits for the first check" : null },
  ];
}
