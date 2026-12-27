// What a weekly choice for one product changes, and when it stops counting.
// Pure: the server applies a change with these rules, and the page previews the
// same change with them before it is saved.

import type { NextWork } from "@noticeos/contract/work-selection";
import { calendarDayStart } from "./reporting-calendar";
import { shiftRevenueDate } from "./revenue-projection";
import { isTaskId } from "./tasks";
import { workWeekStart, type WorkItem } from "./work";

export const PLAN_CHOICES = ["focus", "hold", "stop"] as const;
export type PlanChoice = (typeof PLAN_CHOICES)[number];

/** One product's choice in the shape a portfolio comparison reads. */
export interface ProductChoice {
  productId: string;
  choice: PlanChoice;
  /** The instant the choice stops counting. */
  until: string;
}

/** The place this plan gives one task in Next, the list agents take work from
 * first in Ntasks. `source` names one revision of one plan, so taking a place
 * back can never take one a person or a later revision set. */
export interface PlanPlace {
  productId: string;
  task: string;
  source: string;
}

export interface PlannedProduct extends ProductChoice {
  /** The improvement this product's focus puts first. */
  place?: PlanPlace;
}

export interface WeeklyPlan {
  /** The day the week started on, on the installation's clock. */
  week: string;
  /** The instant the week, and every choice in it, ends. */
  until: string;
  /** The calendar day that is: when each choice is looked at again. */
  revisit: string;
  version: number;
  choices: PlannedProduct[];
  /** Places this plan no longer wants. One can still stand when Ntasks did not
   * answer at the time. */
  released: PlanPlace[];
  canUndo: boolean;
  /** Choosing what to work on never permits releasing it. */
  mayPublish: false;
}

export type PlanChange =
  | { productId: string; choice: PlanChoice; task?: string }
  | { productId: string; choice: null }
  | { undo: true };

/** Where Ntasks says one task stands in agents' Next. */
export interface TaskNext {
  status: string;
  inNext: boolean;
  /** The plan that put it there; null when a person did, or nobody. */
  source: string | null;
}

interface Entry {
  productId: string;
  /** When the product was added. One added again under the same address starts without a choice. */
  createdAt: string;
  choice: PlanChoice;
  task?: string;
  source?: string;
}

/** The stored document. The week is its key and the version its row's. */
export interface PlanDocument {
  choices: Entry[];
  released: PlanPlace[];
  /** The last changed product and what it had before; null when there is nothing to undo. */
  undo: { productId: string; before: Entry | null } | null;
}

export const EMPTY_PLAN: PlanDocument = Object.freeze({ choices: [], released: [], undo: null });
const MOST_RELEASED = 20;

export function isPlanChoice(value: unknown): value is PlanChoice {
  return PLAN_CHOICES.some(choice => choice === value);
}

/** The week `now` falls in and the midnight that ends it. */
export function planWeek(now: Date, timeZone: string): Pick<WeeklyPlan, "week" | "until" | "revisit"> {
  const week = workWeekStart(now, timeZone);
  const revisit = shiftRevenueDate(week, 7);
  return { week, revisit, until: new Date(calendarDayStart(revisit, timeZone)).toISOString() };
}

/** The day a choice is looked at again, as a person reads it. */
export const revisitDay = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US",
  { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 255;
const row = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function entry(value: unknown): value is Entry {
  return row(value) && text(value.productId) && text(value.createdAt) && isPlanChoice(value.choice) &&
    (value.task === undefined ? value.source === undefined : text(value.task) && isTaskId(value.task) && text(value.source));
}

/** A stored body, without the parts this release cannot read: a damaged
 * choice counts as no choice, which leaves that product's work as it was. */
export function readPlanDocument(body: unknown): PlanDocument {
  if (!row(body)) return EMPTY_PLAN;
  const { choices, released, undo } = body;
  return {
    choices: Array.isArray(choices) ? choices.filter(entry) : [],
    released: Array.isArray(released) ? released.filter((place): place is PlanPlace =>
      row(place) && text(place.productId) && text(place.task) && isTaskId(place.task) && text(place.source)) : [],
    undo: row(undo) && text(undo.productId) && (undo.before === null || entry(undo.before))
      ? { productId: undo.productId, before: undo.before } : null,
  };
}

/** The document after one change, or null when there is nothing to undo.
 * `revision` is the version it will be saved as. */
export function revisePlan(document: PlanDocument, change: PlanChange, week: string, revision: number,
  createdAt: (productId: string) => string | undefined): PlanDocument | null {
  const undoing = "undo" in change;
  if (undoing && !document.undo) return null;
  const productId = undoing ? document.undo!.productId : change.productId;
  const added = createdAt(productId);
  if (added === undefined) return null;
  const current = document.choices.find(item => item.productId === productId && item.createdAt === added) ?? null;
  const wanted = undoing ? document.undo!.before : change;
  const choice = wanted?.choice ?? null;
  const task = choice === "focus" && wanted && "task" in wanted ? wanted.task : undefined;
  const kept = task !== undefined && current?.task === task;
  const next: Entry | null = choice === null ? null : { productId, createdAt: added, choice,
    ...(task === undefined ? {} : { task, source: kept ? current.source! : `Weekly review ${week} r${revision}` }) };
  const gone = current?.task !== undefined && !kept ? [{ productId, task: current.task, source: current.source! }] : [];
  return {
    choices: [...document.choices.filter(item => item.productId !== productId), ...(next ? [next] : [])],
    released: [...document.released, ...gone].slice(-MOST_RELEASED),
    undo: undoing ? null : { productId, before: current },
  };
}

/** The plan as every reader gets it: only products that still exist. */
export function planView(document: PlanDocument, span: Pick<WeeklyPlan, "week" | "until" | "revisit">, version: number,
  createdAt: (productId: string) => string | undefined): WeeklyPlan {
  return {
    ...span, version, released: document.released, mayPublish: false,
    choices: document.choices.filter(item => createdAt(item.productId) === item.createdAt)
      .map(({ productId, choice, task, source }) => ({ productId, choice, until: span.until,
        ...(task !== undefined && source !== undefined ? { place: { productId, task, source } } : {}) })),
    canUndo: document.undo !== null && createdAt(document.undo.productId) !== undefined,
  };
}

/** The choices that count now. A page left open past the end of the week holds
 * last week's plan, and none of it applies any more. */
export function activeChoices(plan: WeeklyPlan | null | undefined, nowMs: number): PlannedProduct[] {
  return plan ? plan.choices.filter(item => nowMs < Date.parse(item.until)) : [];
}

/** The saved plan for a portfolio comparison. */
export function productChoices(plan: WeeklyPlan | null | undefined, nowMs: number): ProductChoice[] {
  return activeChoices(plan, nowMs).map(({ productId, choice, until }) => ({ productId, choice, until }));
}

/** Only work somebody recorded as an improvement can wait for a plan. A fix, a
 * chore, an approval, top priority work and anything not recorded clearly
 * counts as necessary and keeps its place. */
export function isImprovement(item: Pick<WorkItem, "issueType" | "changeClass" | "priority">): boolean {
  return item.priority > 0 && (item.issueType === "feature" || (item.issueType === "task" && item.changeClass === "feature"));
}

/** Whether Notice still offers this work for a product. `risk` marks work about
 * something that may be harming customers; no choice ever withholds that. */
export function offeredUnderPlan(work: Pick<NextWork, "mode">, risk: boolean, choice: PlanChoice | undefined): boolean {
  if (risk || work.mode === "protect" || work.mode === "wait") return true;
  return choice === "stop" ? false : choice === "hold" ? work.mode !== "prepare" : true;
}

/** Products in the order their improvements come: focus, then undecided in the
 * suggested order, then held and stopped. */
export function planOrder<T extends { productId: string }>(products: readonly T[], choices: readonly { productId: string; choice: PlanChoice }[]): T[] {
  const chosen = new Map(choices.map(item => [item.productId, item.choice]));
  const rank = ({ productId }: T) => {
    const choice = chosen.get(productId);
    return choice === "focus" ? 0 : choice === undefined ? 1 : choice === "hold" ? 2 : 3;
  };
  return products.map((product, index) => ({ product, index }))
    .sort((a, b) => rank(a.product) - rank(b.product) || a.index - b.index).map(({ product }) => product);
}

/** The choices as they would be after one more. */
export function withChoice(choices: readonly { productId: string; choice: PlanChoice }[], productId: string, choice: PlanChoice | null) {
  const others = choices.filter(item => item.productId !== productId);
  return choice === null ? others : [...others, { productId, choice }];
}

/** The product whose improvement comes first, or null when none may start. */
export function firstInPlan<T extends { productId: string; title: string | null }>(products: readonly T[],
  choices: readonly { productId: string; choice: PlanChoice }[]): T | null {
  const waiting = new Set(choices.filter(item => item.choice !== "focus").map(item => item.productId));
  return planOrder(products, choices).find(product => product.title !== null && !waiting.has(product.productId)) ?? null;
}

/** What saving one plan over another asks of agents' Next in Ntasks. A place
 * that stays in the plan is left alone, because a person may have taken it out
 * of Next since. */
export function placeChanges(before: WeeklyPlan | null | undefined, after: WeeklyPlan): { add: PlanPlace[]; remove: PlanPlace[] } {
  const had = new Set(before?.choices.flatMap(item => item.place?.source ?? []));
  return {
    add: after.choices.flatMap(item => item.place && !had.has(item.place.source) ? [item.place] : []),
    remove: after.released,
  };
}
