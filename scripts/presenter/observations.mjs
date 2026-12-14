// Daily visits to the same set of routes. These are samples, not live analytics.
export const visits = [
  192, 188, 213, 225, 233, 276, 263,
  173, 189, 195, 220, 247, 268, 258,
  211, 173, 187, 207, 235, 267, 240,
  181, 201, 212, 215, 252, 274, 245,
];

export function evaluate(days) {
  const baseline = 6000, goalPct = 10, target = Math.ceil(baseline * (100 + goalPct) / 100);
  if (![7, 28].includes(days.length) || days.includes(undefined) ||
    days.some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('Incomplete observations');
  const total = days.reduce((sum, n) => sum + n, 0);
  const change = Math.round(1000 * (total / (baseline * days.length / 28) - 1)) / 10;
  return { total, change, target, goalPct, days: days.length, verdict: days.length < 28 ? 'early' : total >= target ? 'met' : 'missed' };
}
