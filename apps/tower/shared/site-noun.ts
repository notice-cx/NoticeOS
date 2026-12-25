// `scripts/ui-lexicon.test.mjs` fails on a hand-rolled singular/plural.

/** "product" for exactly one, "products" for every other count, zero included. */
export function productNoun(count: number): "product" | "products" {
  return count === 1 ? "product" : "products";
}

/** "1 product", "3 products", "0 products". */
export function productCount(count: number): string {
  return `${count} ${productNoun(count)}`;
}

/** Site names in a sentence: up to three whole, a longer list as its first two
 * and how many more. */
export function nameList(names: readonly string[]): string {
  if (names.length < 2) return names[0] ?? "";
  if (names.length <= 3) return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}
