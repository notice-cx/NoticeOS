/** Product reports use this count independently of the asset register. */
export function productCount(count: number): string {
  return `${count} ${productNoun(count)}`;
}

export function productNoun(count: number): "product" | "products" {
  return count === 1 ? "product" : "products";
}

// The module path remains compatible with existing imports. `scripts/ui-lexicon.test.mjs` fails on a hand-rolled singular/plural.

/** "asset" for exactly one, "assets" for every other count, zero included. */
export function siteNoun(count: number): "asset" | "assets" {
  return count === 1 ? "asset" : "assets";
}

/** "1 asset", "3 assets", "0 assets". */
export function siteCount(count: number): string {
  return `${count} ${siteNoun(count)}`;
}

/** Site names in a sentence: up to three whole, a longer list as its first two
 * and how many more. */
export function nameList(names: readonly string[]): string {
  if (names.length < 2) return names[0] ?? "";
  if (names.length <= 3) return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}
