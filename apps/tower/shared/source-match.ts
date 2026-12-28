/** Sources a product's goal can draw on. The first four are connections;
 * the rest arrive with the product's own report or its task project. */
export const matchedSources = [
  "ga4", "posthog", "gsc", "bing-webmaster", "nightly-report", "code-checks", "tasks",
] as const;
export type MatchedSource = typeof matchedSources[number];

/** One person's answer about one source as it was mapped then. `ref` names what
 * the source read, so a new mapping asks again. */
export interface SourceDecision {
  source: MatchedSource;
  ref: string;
  match: boolean;
  at: number;
}
export interface SourceMatches { version: number; decisions: SourceDecision[] }
export type SourceAnswer = Pick<SourceDecision, "source" | "ref"> & { match: boolean | null };
export type SourceMatchWrite = SourceAnswer & { createdAt: string; expect: number };

export function isSourceAnswer(input: unknown): input is SourceAnswer {
  if (!input || typeof input !== "object") return false;
  const { source, ref, match } = input as Partial<SourceAnswer>;
  return matchedSources.some(id => id === source) && typeof ref === "string" && ref.length <= 300 &&
    (match === null || typeof match === "boolean");
}

export function readDecisions(input: unknown): SourceDecision[] | null {
  return Array.isArray(input) && input.length <= matchedSources.length && input.every(row =>
    isSourceAnswer(row) && row.match !== null && "at" in row &&
    Number.isSafeInteger(row.at) && Number(row.at) > 0 && Number(row.at) < 8e15) ? input : null;
}

/** Answers about sources that only a later release knows. They mean nothing to
 * this one, which keeps them for when that release runs again. */
export const laterDecisions = (input: unknown): unknown[] => Array.isArray(input) ? input.filter(row =>
  !!row && typeof row === "object" && typeof row.source === "string" && !matchedSources.some(id => id === row.source)) : [];

/** One answer per source. `null` takes the answer back. */
export function answerSource(decisions: SourceDecision[], { source, ref, match }: SourceAnswer, at: number) {
  const others = decisions.filter(row => row.source !== source);
  return match === null ? others : [...others, { source, ref, match, at }];
}
