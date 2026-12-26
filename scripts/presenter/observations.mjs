// Each week has 2,500 new guide readers. Count only their first tap to open the full map.
export const mapOpens = [
  192, 188, 213, 225, 233, 276, 263,
  173, 189, 195, 220, 247, 268, 258,
  211, 173, 187, 207, 235, 267, 240,
  181, 201, 212, 215, 252, 274, 245,
];

export function evaluate(days) {
  const periodReaders = 10000, baseline = 6000, goalPct = 10;
  const target = Math.ceil(baseline * (100 + goalPct) / 100);
  if (![7, 28].includes(days.length) || days.includes(undefined) ||
    days.some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('Incomplete observations');
  const readers = periodReaders * days.length / 28;
  let total = 0;
  for (let start = 0; start < days.length; start += 7) {
    const opens = days.slice(start, start + 7).reduce((sum, n) => sum + n, 0);
    if (opens > periodReaders / 4) throw new Error('More map opens than readers');
    total += opens;
  }
  const openPct = Math.round(1000 * total / readers) / 10;
  const change = Math.round(1000 * ((total / readers) / (baseline / periodReaders) - 1)) / 10;
  return { total, readers, openPct, change, target, goalPct, days: days.length, verdict: days.length < 28 ? 'early' : total >= target ? 'met' : 'missed' };
}
