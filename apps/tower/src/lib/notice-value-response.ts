import { CHECK_RESULTS } from "@noticeos/contract/notice-value";
import { isSupportedCurrency } from "@noticeos/contract/money";
import { RUN_COST_BASES, type NoticeRunPayload, type NoticeValuePayload } from "@shared/notice-value";
import {
  invalidResponse, responseBoolean as boolean, responseEnum as oneOf, responseFields as fields, responseInstant as instant,
  responseInteger as integer, responseList as list, responseMonth as month, responseNullable as nullable, responseNumber as number, responseString as string,
} from "./response-value";

const amount = nullable((value) => Number.isSafeInteger(value));
const cost = (value: unknown) => fields(value, {
  amounts: list((item) => fields(item, { currency: isSupportedCurrency, billed: amount, pending: amount })), unavailable: integer,
});
const attempts = (value: unknown) => fields(value, { done: integer, failed: integer, running: integer, unconfirmed: integer, recovered: integer, failedCost: cost });
const totals = (value: unknown) => fields(value, {
  product: nullable(string), cost, sources: list((item) => fields(item, { source: string, cost })), runs: attempts, searches: attempts,
  results: (results) => fields(results, Object.fromEntries(CHECK_RESULTS.map((result) => [result, integer]))), measuring: integer, unchecked: integer,
});
const run = (value: unknown) => fields(value, {
  id: string, workflowId: string, name: string, product: nullable(string), at: instant, state: oneOf(["done", "failed", "running", "unconfirmed"]),
  retry: boolean, recovered: boolean, basis: oneOf(RUN_COST_BASES), cost,
});

export function decodeNoticeValue(value: unknown, period: string): NoticeValuePayload {
  if (!fields(value, {
    generatedAt: instant, period: (item) => item === period, open: boolean, total: totals, unassigned: totals,
    products: list((item) => totals(item) && fields(item, { product: string, displayName: string })),
    runs: list(run),
    changes: list((item) => fields(item, { change: string, product: nullable(string), result: oneOf(CHECK_RESULTS), countedBefore: boolean,
      checks: list((check) => fields(check, { id: string, measure: string, scope: nullable(string), changePct: nullable(number), closedAt: instant })) })),
    closedTasks: list((item) => fields(item, { product: nullable(string), closed: integer, unreadDays: integer })),
  })) invalidResponse("Notice cost and results");
  return value as unknown as NoticeValuePayload;
}

export function decodeNoticeRun(value: unknown, id: string): NoticeRunPayload {
  if (!fields(value, { period: month, run: (item) => run(item) && fields(item, { id: (found) => found === id }), modelUsage: cost })) invalidResponse("Run cost");
  return value as unknown as NoticeRunPayload;
}
