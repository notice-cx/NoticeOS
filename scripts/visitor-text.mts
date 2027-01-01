// Page addresses, browser names and sources are written by visitors. Some hold a
// person's email address or a password token, and anybody can open a made-up
// address to leave words in a report that a person or an agent reads later.
//
// Everything Bot Detector shows from a report row goes through here. The counting
// uses the row's own value, under a number (`VisitorPages`), so no raw text can
// reach a title, an id, a note or a task by accident.

import { TOP_LEVEL } from '../packages/contract/src/bot-bursts.mts';

/** What stands for a part that is not shown. */
const HIDDEN = '…';
const PAGE_LENGTH = 80;
const PART_LENGTH = 40;

/** After a part like one of these the address holds a secret, however it looks.
 * The first list is matched anywhere in a part, as in "password-reset" or
 * "emailVerification". "otp" only begins or ends a word, because "hotpot" and
 * "footpath" are ordinary pages. The others are words of their own. */
const BEFORE_A_SECRET = [
  /reset|verif|confirm|magic|login|token|passw/,
  /(?<!\p{L})otp|otp(?!\p{L})/u,
  /^(?:activate|auth|invitation|invite|key|secret|session|signin|sign-in|unsubscribe)$/,
];
/** An email address, also one that is spelled out: "name(at)example.com". */
const MAIL = /@|[([{<]\s*at\s*[)\]}>]/i;

const cut = (value: string, length: number): string => {
  const letters = [...value];
  return letters.length <= length ? value : `${letters.slice(0, length - 1).join('')}${HIDDEN}`;
};

/** Percent signs can hide a character several times. Broken ones stay as they
 * are. */
function decode(value: string): string {
  let text = value;
  for (let round = 0; round < 10 && text.includes('%'); round += 1) {
    try {
      const next = decodeURIComponent(text);
      if (next === text) break;
      text = next;
    } catch {
      break;
    }
  }
  return text;
}

/** The same letters for a reader and for the checks here: wide and small forms
 * become plain ones, and characters that nobody sees are gone. */
const normal = (value: string): string => value.normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, '');

/** Letters and digits of every alphabet, and the few signs an address needs.
 * Direction characters, brackets, quotes and colons are gone, so what is left is
 * no link, no HTML and no Markdown. */
const plainWords = (value: string): string => value
  .replace(/\s+/g, '-').replace(/[^\p{L}\p{M}\p{N}\-_.,+…]+/gu, '');

const isDate = (value: string): boolean => /^(?:19|20)\d\d[-_.]?(?:0\d|1[0-2])(?:[-_.]?[0-3]\d)?$/.test(value);
/** How often a run of letters and digits switches between the two. */
const switches = (value: string): number => (value.match(/\p{L}(?=\p{N})|\p{N}(?=\p{L})/gu) ?? []).length;

function looksSecret(part: string): boolean {
  const joined = part.replace(/[-_.,+]/g, '');
  if (/^[\da-f]{16,}$/i.test(joined) && /\d/.test(joined)) return true;
  return part.split(/[-_.,+]/).some((word) =>
    (word.length >= 6 && switches(word) >= 2) || (word.length >= 20 && /[a-z]/.test(word) && /[A-Z0-9]/.test(word)));
}

const comesBeforeASecret = (part: string): boolean => BEFORE_A_SECRET.some((words) => words.test(part.toLowerCase()));

/** One part between two slashes, in its `normal` form. */
function cleanPart(raw: string): string {
  if (MAIL.test(raw)) return HIDDEN;
  // "login=abc" holds the secret in the same part.
  const [name = '', value] = raw.split(/[=:;&]/, 2);
  if (value && comesBeforeASecret(name)) return `${cleanPart(name)}${HIDDEN}`;
  const part = plainWords(raw);
  if (looksSecret(part)) return HIDDEN;
  if (/^[\d\-_.,+]+$/.test(part) && part.replace(/\D/g, '').length >= 7 && !isDate(part)) return HIDDEN;
  return cut(part.replace(/\d{7,}/g, (digits) => (isDate(digits) ? digits : HIDDEN)), PART_LENGTH);
}

/** An address without its query, as Bot Detector counts it. */
const pathOf = (raw: string): string => raw.trim().replace(/(?:[?#]|%3f|%23).*$/is, '');

function cleanParts(path: string): string[] {
  let secret = false;
  return normal(decode(path)).replace(/[?#].*$/s, '').split('/').filter(Boolean).map((part) => {
    const shown = secret ? HIDDEN : cleanPart(part);
    if (comesBeforeASecret(part)) secret = true;
    return shown || HIDDEN;
  });
}

/** A short code for text that is not shown, so two different values stay two. */
export function codeOf(value: string): string {
  let code = 7;
  for (const char of value) code = (code * 31 + (char.codePointAt(0) ?? 0)) % 2_147_483_647;
  return code.toString(36);
}

/** The pages of a report: a number for counting, and what may be shown. */
export class VisitorPages {
  readonly #numbers = new Map<string, number>();
  readonly #paths: string[] = [];

  /** Two addresses that differ only in their query are one page. */
  numberOf(raw: string): number {
    const path = pathOf(raw);
    const known = this.#numbers.get(path);
    if (known !== undefined) return known;
    this.#numbers.set(path, this.#paths.length);
    this.#paths.push(path);
    return this.#paths.length - 1;
  }

  /** GA4 writes "(not set)" when it knows no page. */
  isKnown(page: number): boolean {
    return !/^(?:|\(.*\))$/.test(this.#paths[page] ?? '');
  }

  label(page: number): string {
    if (!this.isKnown(page)) return '(not set)';
    return cut(`/${cleanParts(this.#paths[page] ?? '').join('/')}`, PAGE_LENGTH);
  }

  /** The first part of the address. Pages directly under the site's address are
   * one section: on a site without folders each would otherwise be its own. */
  section(page: number): string {
    const [first, second] = cleanParts(this.#paths[page] ?? '');
    return first === undefined || second === undefined ? TOP_LEVEL : `/${first}`;
  }

  /** The label for an id: with a code when something is not shown. */
  idOf(page: number): string {
    const label = this.label(page);
    const path = this.#paths[page] ?? '';
    return label === path ? label : `${label}~${codeOf(path)}`;
  }
}

/** Where visits came from. A link can name any source. */
export function cleanSource(raw: string): string {
  const source = raw.trim().toLowerCase().replace(/^www\./, '');
  return source.startsWith('(') ? '(not set)' : cut(cleanParts(source).join('-'), PART_LENGTH) || HIDDEN;
}

/** The names GA4 gives. Any other name is a visitor's own words. */
const BROWSERS = new Set([
  'Amazon Silk', 'Android Browser', 'Android Webview', 'Chrome', 'Coc Coc', 'DuckDuckGo', 'Edge', 'Firefox', 'Huawei Browser',
  'Internet Explorer', 'MIUI Browser', 'Mozilla', 'Mozilla Compatible Agent', 'Opera', 'Opera Mini', 'Safari', 'Safari (in-app)',
  'Samsung Internet', 'UC Browser', 'Whale Browser', 'YaBrowser',
]);
const SYSTEMS = new Set([
  'Android', 'BlackBerry', 'Chrome OS', 'Firefox OS', 'FreeBSD', 'HarmonyOS', 'KaiOS', 'Linux', 'Macintosh', 'Nintendo', 'OpenBSD',
  'Playstation 4', 'Playstation 5', 'Tizen', 'Web0S', 'Windows', 'Windows Phone', 'Xbox', 'iOS',
]);
const CHANNELS = new Set([
  'AI Assistant', 'Affiliates', 'Audio', 'Cross-network', 'Direct', 'Display', 'Email', 'Mobile Push Notifications', 'Organic Search',
  'Organic Shopping', 'Organic Social', 'Organic Video', 'Paid Other', 'Paid Search', 'Paid Shopping', 'Paid Social', 'Paid Video',
  'Referral', 'SMS', 'Unassigned',
]);

const OTHER_BROWSER = 'Another browser';
const OTHER_SYSTEM = 'Another system';
export const cleanBrowser = (raw: string): string => (BROWSERS.has(raw) ? raw : OTHER_BROWSER);
export const cleanSystem = (raw: string): string => (SYSTEMS.has(raw) ? raw : OTHER_SYSTEM);
/** Whether it is the name that GA4 reports, and not the one for all that are unknown. */
export const isOwnName = (shown: string): boolean => shown !== OTHER_BROWSER && shown !== OTHER_SYSTEM;
export const cleanChannel = (raw: string): string => (CHANNELS.has(raw) || raw === '' ? raw : raw.startsWith('(') ? '(not set)' : 'Another channel');
export const cleanVersion = (raw: string): string => (/^[\d.]{1,24}$/.test(raw) ? raw : '');
export const cleanLanguage = (raw: string): string => (/^[a-z]{2,3}(?:[-_@][a-z\d]{1,8}){0,3}$/i.test(raw) ? raw.toLowerCase() : 'unknown');

/** A name for an id: the known one as it is, any other with a code of its own. */
export const nameId = (shown: string, raw: string): string => {
  const words = shown.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return shown === raw ? words : `${words}~${codeOf(raw)}`;
};
