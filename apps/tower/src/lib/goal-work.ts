import type { Audience, GoalPlan } from "@shared/goal-plan";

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

/** The upkeep and the improvement that follow the first check. Upkeep needs no
 * measurement. An improvement waits for one, because nothing could show
 * whether it helped. Neither files work or permits a release. */
export function goalWork({ plan, purpose, website, measuring, urgent }: {
  plan: GoalPlan; purpose: string; website: boolean;
  /** An outcome check is open on this product. */
  measuring: boolean;
  /** The first check looks into a problem. */
  urgent: boolean;
}): GoalWork[] {
  const who = audiencePeople[plan.audience], measure = plan.baseline?.measure ?? "";
  const task = purpose[0]!.toLowerCase() + purpose.slice(1);
  return [
    { kind: "maintain", waits: null,
      text: `After each release, open ${website ? "the home page" : "the first screen"} ${asAudience[plan.audience]} and check that ${who} can still ${task}.` },
    { kind: "improve",
      waits: measuring ? "Waits for the open outcome check" : !plan.baseline ? "Waits for a baseline"
        : urgent ? "Waits for the first check" : null,
      text: /\/(?:clicks|impressions)$/.test(measure)
        ? `Rewrite the title of a page that ${who} see in search but rarely open.`
        : /\/(?:active_users|people)$/.test(measure)
          ? `Find the page that brings in the most ${who} and make its next step clearer.`
          : `Find where ${who} stop before they can ${task}, and suggest one change there.` },
  ];
}
