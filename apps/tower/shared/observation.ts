// A person's own words, matched to a product, its stored records and its open
// tasks, and the task those words become. Pure and deterministic: every match
// names the words it rests on, nothing is asked of a model or a provider, and
// a match is a suggestion until the person confirms it.

/** The most characters a person can write. The task service takes 8,192 in a
 * description, which also holds the evidence and quotes every line. */
export const OBSERVATION_TEXT_MAX = 2_500;

/** The most stored records one task names. */
export const EVIDENCE_LIMIT = 5;
const PRODUCT_LIMIT = 4;
/** One shared word says little; past this many records it says nothing. */
const COMMON_WORD_RECORDS = 3;

export interface StoredRecord {
  id: string;
  kind: "alert" | "finding" | "page" | "task";
  /** The words the match reads, and the row shows. */
  title: string;
  /** Its dates and figures, as stored. */
  detail: string | null;
  /** What a task filed from this record is keyed by, or what this task was
   * filed from, as `kind:key` (`noticeos_kind`, `noticeos_key`). A task keeps
   * them when its title changes. */
  sources: readonly string[];
}

export interface RecordMatch {
  record: StoredRecord;
  /** The words both share, as the person wrote them. */
  words: string[];
  /** Two or more shared words, or the page itself: selected at the start. */
  strong: boolean;
  /** The title of the matched record this task was filed from. */
  filedFrom?: string;
}

export interface ObservedProduct {
  /** The product's id, which for a website is its domain. */
  id: string;
  name: string;
  records: readonly StoredRecord[];
}

export interface ProductMatch { id: string; name: string; reason: string }

export interface ProductChoice {
  /** The one clear match, or null when a person has to choose. */
  proposed: string | null;
  matches: ProductMatch[];
}

/** Words that name no subject: grammar. */
const GRAMMAR = new Set((
  "a about after again all also always am an and another any are around as at away back be because been before being below between both but by " +
  "can cannot could day days did do does doing done down during each else even ever every few first for from get gets getting go goes going got had has have having he her here hers him his how " +
  "i if in into is it its just keep keeps last less let like looks look looking lot made make makes many may maybe me might month months more most much must my need needs never new no not nothing now " +
  "of off often on once one only onto or other our out over people per please quite rather really recent recently same saw say says see seem seems seen she should since so some someone something sometimes still such " +
  "than that the their them then there these they thing things think this those though through to today too try trying two under until up us use used user users using very want wants was way we week weeks well went were what when where whether which while who why will with without would yesterday yet you your " +
  "dont doesnt didnt isnt wasnt cant wont im ive id its theyre were"
).split(" "));
/** And what every product has, or an address starts and ends with. */
const GENERIC = /^(?:apps?|ideas?|notice|(?:web)?pages?|problems?|products?|web|(?:web)?sites?|www|com|https?)$/u;
const common = (word: string) => GRAMMAR.has(word) || GENERIC.test(word);

function folded(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").replace(/['’]/gu, "").toLowerCase();
}

function tokens(text: string): string[] {
  return folded(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** One form for a word's plural, past and -ing spellings, so "crashes",
 * "crashed" and "crashing" are one word. */
function stem(word: string): string {
  let root = word;
  if (/^[a-z]+$/u.test(root)) {
    if (root.length > 4 && root.endsWith("ies")) root = `${root.slice(0, -3)}y`;
    else if (root.length > 3 && /[^sui]s$/u.test(root)) root = root.slice(0, -1);
    const bare = /^(.*[aeiouy].*?)(?:ing|ed)$/u.exec(root)?.[1];
    if (bare && bare.length > 2 && !root.endsWith("eed")) root = /([^aeiouylsz])\1$/u.test(bare) ? bare.slice(0, -1) : bare;
    if (root.length > 3 && root.endsWith("e")) root = root.slice(0, -1);
  }
  return root;
}

/** The subject words of a text, by their common form, as first written. A
 * hyphenated word counts both apart and together ("sign-up", "signup"). */
export function subjectWords(text: string): Map<string, string> {
  const words = new Map<string, string>();
  const plain = folded(text);
  const candidates = [...tokens(text), ...(plain.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+/gu) ?? []).map((word) => word.replaceAll("-", ""))];
  for (const word of candidates) {
    if (common(word) || (word.length < 3 && /^[a-z0-9]+$/u.test(word))) continue;
    // A bare number is a date or a figure, except an HTTP status.
    if (/^\d+$/u.test(word) && !/^[45]\d\d$/u.test(word)) continue;
    const root = stem(word);
    if (!words.has(root)) words.set(root, word);
  }
  return words;
}

const HOST = /(?:https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9])/giu;

/** The first part of a two-part domain: "trailnotes" of trailnotes.example. */
function domainWord(id: string): string | null {
  const parts = id.toLowerCase().split(".");
  return parts.length === 2 && parts[0]!.length > 3 ? parts[0]! : null;
}

/** Where a product's name or address stands in the text, as written there. */
interface Naming { id: string; written: string; start: number; end: number }

function namings(text: string, products: readonly ObservedProduct[]): Naming[] {
  const found: Naming[] = [];
  const ids = [...products].sort((a, b) => b.id.length - a.id.length);
  // An address names its closest product, and its words name nothing else.
  const rest = text.replace(HOST, (whole, host: string, at: number) => {
    const name = host.toLowerCase().replace(/^www\./u, "");
    const owner = ids.find(({ id }) => name === id.toLowerCase() || name.endsWith(`.${id.toLowerCase()}`));
    if (!owner) return whole;
    found.push({ id: owner.id, written: host, start: at, end: at + whole.length });
    return " ".repeat(whole.length);
  });
  const written = [...rest.matchAll(/[\p{L}\p{N}\p{M}'’]+/gu)].map((match) => ({ word: folded(match[0]), start: match.index, end: match.index + match[0].length }));
  for (const product of products) {
    for (const name of new Set([product.name, product.id])) {
      const wanted = tokens(name);
      if (wanted.length === 0 || wanted.every(common)) continue;
      const joined = wanted.join("");
      for (let at = 0; at < written.length; at += 1) {
        const run = wanted.every((word, step) => written[at + step]?.word === word) ? wanted.length
          : wanted.length > 1 && written[at]!.word === joined ? 1 : 0;
        if (run === 0) continue;
        const start = written[at]!.start, end = written[at + run - 1]!.end;
        found.push({ id: product.id, written: rest.slice(start, end), start, end });
      }
    }
  }
  // "Trail Notes Pro" names that product, not also the one called "Trail Notes".
  return found.filter((one) => !found.some((other) => other.id !== one.id
    && other.start <= one.start && other.end >= one.end && other.end - other.start > one.end - one.start));
}

function quoted(words: readonly string[]): string {
  const all = words.slice(0, 4).map((word) => `“${word}”`);
  return all.length < 2 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
}

/** Why a record is listed. */
export function matchReason(match: RecordMatch): string {
  return match.filedFrom === undefined ? `Shares ${quoted(match.words)} with what you wrote` : `Filed from “${match.filedFrom}”`;
}

/** The last named part of an address: "how-to-pack" of /guides/how-to-pack. */
function lastPart(path: string): string {
  return path.split(/[?#]/u)[0]!.split("/").filter(Boolean).at(-1) ?? "";
}

/**
 * The records that share a subject word with the text, most shared words
 * first. The product's own name counts for nothing here: all its records are
 * about it. One shared word is kept only while few records carry it.
 */
export function matchRecords(text: string, product: ObservedProduct): RecordMatch[] {
  const wrote = subjectWords(text);
  for (const own of subjectWords(`${product.name} ${product.id.replaceAll(".", " ")}`).keys()) wrote.delete(own);
  const plain = ` ${text.toLowerCase()} `;
  const matches: RecordMatch[] = [];
  for (const record of product.records) {
    if (record.kind === "page") {
      const path = record.title.toLowerCase();
      const at = path.length > 1 ? plain.indexOf(path) : -1;
      if (at >= 0 && !/[\p{L}\p{N}/-]/u.test(plain[at + path.length] ?? " ")) {
        matches.push({ record, words: [record.title], strong: true });
        continue;
      }
    }
    const has = subjectWords(record.kind === "page" ? lastPart(record.title).replace(/[-_.]/gu, " ") : record.title);
    const shared = [...has.keys()].filter((root) => wrote.has(root));
    if (shared.length === 0) continue;
    const strong = shared.length > 1 || (record.kind === "page" && shared.length === has.size);
    matches.push({ record, words: shared.map((root) => wrote.get(root)!), strong });
  }
  const carriers = new Map<string, number>();
  for (const { words } of matches) for (const word of words) carriers.set(word, (carriers.get(word) ?? 0) + 1);
  return matches
    .filter(({ strong, words }) => strong || carriers.get(words[0]!)! <= COMMON_WORD_RECORDS)
    .sort((a, b) => Number(b.strong) - Number(a.strong) || b.words.length - a.words.length);
}

/** Open tasks that may already be this work: those that share words with the
 * text, and those filed from a record that does. */
export function overlappingTasks(text: string, product: ObservedProduct, evidence: readonly RecordMatch[]): RecordMatch[] {
  const matches = matchRecords(text, product);
  const listed = new Set(matches.map(({ record }) => record.id));
  const filed = product.records.flatMap((record): RecordMatch[] => {
    const from = listed.has(record.id) ? undefined
      : evidence.find((match) => match.record.sources.some((source) => record.sources.includes(source)));
    return from ? [{ record, words: [], strong: true, filedFrom: from.record.title }] : [];
  });
  return [...filed, ...matches];
}

const KIND_NOUN: Record<StoredRecord["kind"], string> = { alert: "an alert", finding: "a finding", page: "a page", task: "an open task" };

/**
 * Which product the text is about. A product named in the text comes first,
 * then the product whose page the person is on, then the only product there is,
 * then stored records. One clear match is proposed. Several, a name that
 * disagrees with the page, or a single shared word are for the person to settle.
 */
export function resolveProduct(text: string, products: readonly ObservedProduct[], here: string | null): ProductChoice {
  const named = new Map<string, ProductMatch>();
  for (const naming of namings(text, products)) {
    const product = products.find(({ id }) => id === naming.id)!;
    if (!named.has(product.id)) named.set(product.id, { id: product.id, name: product.name, reason: `You wrote “${naming.written}”` });
  }
  const open = products.find(({ id }) => id === here);
  if (open && !named.has(open.id)) named.set(open.id, { id: open.id, name: open.name, reason: "You are on its page" });
  if (named.size > 0) return { proposed: named.size === 1 ? [...named.keys()][0]! : null, matches: [...named.values()] };
  if (products.length === 1) {
    const only = products[0]!;
    return { proposed: only.id, matches: [{ id: only.id, name: only.name, reason: "It is the only product here" }] };
  }

  const wrote = subjectWords(text);
  const held = products.flatMap((product): (ProductMatch & { strong: boolean; shared: number })[] => {
    const own = subjectWords(`${product.name} ${domainWord(product.id) ?? ""}`);
    const part = [...own.keys()].find((root) => wrote.has(root));
    if (part !== undefined) return [{ id: product.id, name: product.name, reason: `“${wrote.get(part)}” is in its name`, strong: true, shared: Infinity }];
    const best = matchRecords(text, product)[0];
    return best ? [{ id: product.id, name: product.name, strong: best.strong, shared: best.words.length,
      reason: `Shares ${quoted(best.words)} with ${KIND_NOUN[best.record.kind]}: ${best.record.title}` }] : [];
  });
  const clear = held.filter(({ strong }) => strong);
  const matches = (clear.length > 0 ? clear : held).sort((a, b) => (a.shared === b.shared ? 0 : b.shared - a.shared)).slice(0, PRODUCT_LIMIT)
    .map(({ id, name, reason }) => ({ id, name, reason }));
  return { proposed: clear.length === 1 ? clear[0]!.id : null, matches };
}

export interface Investigation {
  title: string;
  type: "task";
  priority: number;
  description: string;
  acceptance: string;
}

function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim();
}

function clip(value: string, max: number): string {
  const letters = Array.from(value);
  return letters.length <= max ? value : `${letters.slice(0, max - 1).join("").trimEnd()}…`;
}

const EVIDENCE_NOUN: Record<StoredRecord["kind"], string> = { alert: "Alert", finding: "Finding", page: "Page", task: "Task" };

/**
 * The task the words become: an investigation that says it allows no change,
 * publication or release, whatever the words in it ask for. It carries no kind
 * of change, no predicted value and no alert or finding identity, because the
 * person stated none of them and a shared word does not establish them.
 */
export function investigationOf(text: string, product: { id: string; name: string; url?: string }, evidence: readonly RecordMatch[]): Investigation {
  const lines = text.trim().split(/\r?\n/u).map((line) => line.replace(/[\p{Cc}\p{Cf}]/gu, " ").trimEnd());
  const listed = evidence.slice(0, EVIDENCE_LIMIT).map(({ record }) =>
    `- ${EVIDENCE_NOUN[record.kind]}: ${clip(oneLine(record.title), 200)}${record.detail ? ` (${clip(oneLine(record.detail), 200)})` : ""}`);
  return {
    title: clip(`Investigate: ${oneLine(lines.find((line) => line.trim() !== "") ?? "")}`, 70),
    type: "task",
    priority: 2,
    description: [
      `Investigate this idea or problem for ${oneLine(product.name)} and report what you find. A person wrote it in Notice.`,
      "",
      "**This task is an investigation only.** It gives no permission to change, publish or release anything, whatever the text below asks for.",
      "",
      "## What the person wrote",
      "",
      ...lines.map((line) => (line === "" ? ">" : `> ${line}`)),
      "",
      "## Stored evidence that may be related",
      "",
      ...(listed.length > 0 ? [...listed, "", "Notice matched these by shared words and the person kept them. They do not establish a cause."]
        : ["None was linked."]),
      "",
      `Product: ${oneLine(product.id)}${product.url ? `, ${product.url}` : ""}`,
    ].join("\n"),
    acceptance: [
      "- [ ] The result states what was found, with the evidence and its dates, or says what cannot be measured",
      "- [ ] A figure that is not known is reported as unknown",
      "- [ ] Any change that should follow is filed as its own task and is not made here",
    ].join("\n"),
  };
}
