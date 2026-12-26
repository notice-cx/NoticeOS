export const mapOpens: readonly number[];
export function evaluate(days: readonly number[]): {
  total: number;
  readers: number;
  openPct: number;
  change: number;
  target: number;
  goalPct: number;
  days: number;
  verdict: "early" | "met" | "missed";
};
