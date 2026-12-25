import type { RecurringCost } from "./financials";
import { integrationLabel } from "./integrations";

/** The name people read for the source a cost line is booked under. */
export function costSourceLabel(source: string | null, recurringCosts: readonly RecurringCost[]): string | null {
  if (source === null) return null;
  if (source.startsWith("recurring:")) {
    const id = source.slice("recurring:".length);
    return recurringCosts.find((cost) => cost.id === id)?.label ?? id;
  }
  if (source.startsWith("metered:")) {
    const id = source.slice("metered:".length);
    return integrationLabel(id, id);
  }
  if (source.startsWith("inference:")) {
    const provider = source.slice("inference:".length);
    return provider ? `Model usage · ${integrationLabel(provider, provider.replace(/[-_]+/gu, " "))}` : "Model usage";
  }
  if (source === "domains") return "Domain orders";
  return source;
}
