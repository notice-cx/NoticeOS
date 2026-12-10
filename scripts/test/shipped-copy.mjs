// How the copy guards (ui-lexicon.test.mjs, ui-noun.test.mjs) read a file: the
// text a person sees, with offsets that still point into the file.

import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PLACEHOLDER = '${…}';

// Newlines SURVIVE the blanking, so the line number in a failure is the line
// in the file. Blanking them too makes every number after the first multi-line
// comment point at the wrong place, and a guard nobody can navigate from is a
// guard people learn to ignore.
const blank = (m) => m.replace(/[^\n]/g, ' ');

/** Comments only, offsets kept — the text an expression-level rule reads.
 * Block comments (JSX `{/* … *\/}` included) go whole; line comments only when
 * the `//` opens the line, so a `https://…` inside a string survives. */
export function commentsBlanked(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/^[ \t]*\/\/.*$/gm, blank);
}

/** Comments are not labels, and neither is a module path. `${…}` is an
 * EXPRESSION. `from "…"` and `import("…")` are module specifiers —
 * `@shared/changeset` and `components/decision-lanes` are file names. */
export function withoutComments(source) {
  return commentsBlanked(source)
    .replace(/\$\{[^{}]*\}/g, blank)
    .replace(/\bfrom\s+(["'])(?:[^"'\\\n]|\\.)*\1/g, blank)
    .replace(/\bimport\s*\(\s*(["'])(?:[^"'\\\n]|\\.)*\1\s*\)/g, blank);
}

/** Is the hit at `at` covered by one of `phrases`? Checked against THIS hit,
 * not "the line mentions a path somewhere". `window` is `text.slice(from, …)`,
 * so `from` maps back to file offsets. */
export function coveredByPhrase(window, from, at, phrases) {
  return phrases.some((phrase) => {
    for (let found = window.indexOf(phrase); found >= 0; found = window.indexOf(phrase, found + 1)) {
      const start = from + found;
      if (start <= at && at < start + phrase.length) return true;
    }
    return false;
  });
}

/** Every string VALUE in a parsed config, with a JSON-path label for the error
 * message. Keys are deliberately not yielded: a key is code. */
export function* stringValues(node, at = '$') {
  if (typeof node === 'string') yield [at, node];
  else if (Array.isArray(node)) {
    for (const [i, child] of node.entries()) yield* stringValues(child, `${at}[${i}]`);
  } else if (node && typeof node === 'object') {
    for (const [key, child] of Object.entries(node)) yield* stringValues(child, `${at}.${key}`);
  }
}

/** The `.ts`/`.tsx` files under `dir` (repo-relative), less `skip`. */
export function sourceFiles(root, dir, skip) {
  const found = [];
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) found.push(...sourceFiles(root, rel, skip));
    else if (/\.tsx?$/.test(entry.name) && !skip.has(rel)) found.push(rel);
  }
  return found;
}

// ---------------------------------------------------------------------------
// AST visible-string extraction (used by ui-lexicon.test.mjs)
// ---------------------------------------------------------------------------

let typescript = null;

/** Resolve the TypeScript compiler from the workspace that owns it. */
export function loadTypeScript(roots = [REPO_ROOT]) {
  if (typescript) return typescript;
  const tried = [];
  for (const root of [...roots, REPO_ROOT]) {
    for (const owner of ['apps/tower', 'packages/contract']) {
      const manifest = path.join(root, owner, 'package.json');
      tried.push(manifest);
      try {
        typescript = createRequire(manifest)('typescript');
        return typescript;
      } catch {
        // try the next owner
      }
    }
  }
  throw new Error(`shipped-copy: cannot load the typescript package (run pnpm install). Tried:\n  ${tried.join('\n  ')}`);
}

function countWords(text) {
  let words = 0;
  for (const token of String(text).split(/\s+/)) {
    if (!token) continue;
    if (/[\p{L}\p{N}]/u.test(token) || token.includes(PLACEHOLDER)) words++;
  }
  return words;
}

const collapse = (text) => String(text).replace(/\s+/g, ' ').trim();
const hasLetters = (text) => /\p{L}/u.test(String(text).replaceAll(PLACEHOLDER, ''));

const NON_VISIBLE_NAMES = new Set([
  'className', 'class', 'style', 'key', 'id', 'htmlFor', 'role', 'type', 'href', 'src', 'srcSet',
  'to', 'rel', 'target', 'method', 'accept', 'autoComplete', 'inputMode', 'pattern', 'lang', 'dir',
  'd', 'points', 'viewBox', 'transform', 'fill', 'stroke', 'strokeDasharray', 'clipPath', 'mask',
  'xmlns', 'ref', 'form', 'sql', 'testId',
  'aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-owns', 'aria-activedescendant',
  'aria-errormessage', 'aria-details', 'aria-flowto',
]);

const CLASS_NAME_RE = /(?:^class(?:es)?$|Class(?:Name|Names|es)?$|^classNames?$)/;
const ACCESSIBLE_NAME_RE =
  /^(?:aria-(?:label|description|roledescription|valuetext|placeholder|braillelabel)|alt|aria(?:Label|Description)|[A-Za-z]+Aria(?:Label|Description)|srLabel|screenReader[A-Za-z]*)$/;
const ACCESSIBLE_ONLY_PROPS = new Map([['InfoTooltip', new Set(['label'])]]);
const FAILURE_NAME_RE = /(?:error|fail|refus|reject|invalid|problem|denied|forbidden|blocked)/i;

const NON_VISIBLE_CALLS = new Set([
  'cn', 'clsx', 'cva', 'cx', 'twMerge', 'classNames',
  'require', 'prepare', 'exec', 'querySelector', 'querySelectorAll', 'getElementById', 'matchMedia',
  'RegExp', 'URL', 'fetch', 'addEventListener', 'removeEventListener', 'setAttribute',
  'getAttribute', 'getItem', 'setItem', 'removeItem',
]);

const TERMINAL_CALL_RE = /^(?:process\.(?:stdout|stderr)\.write|(?:[\w$]+\.)*logger\.(?:error|warn|warnOnce|info|debug|log))$/;

const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'em', 'i', 'kbd', 'mark', 'q',
  's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'Link', 'NavLink',
]);
const BREAK_TAGS = new Set(['br', 'wbr']);
const DISCLOSURE_TAGS = new Set(['About', 'InfoTooltip', 'details', 'EvidencePopover']);

const UTILITY_WORDS = new Set([
  'flex', 'grid', 'block', 'inline', 'hidden', 'contents', 'table', 'relative', 'absolute', 'fixed',
  'sticky', 'static', 'border', 'rounded', 'truncate', 'underline', 'italic', 'uppercase',
  'lowercase', 'capitalize', 'shrink', 'grow', 'group', 'peer', 'container', 'invisible', 'visible',
  'transform', 'transition', 'shadow', 'outline', 'ring', 'antialiased', 'isolate', 'grayscale',
  'blur', 'filter', 'resize', 'collapse', 'ordinal', 'prose', 'sr-only',
]);

function looksLikeClassList(text) {
  const tokens = collapse(text).replaceAll(PLACEHOLDER, '').split(' ').filter(Boolean);
  if (tokens.length < 3) return false;
  if (!tokens.every((token) => /^[!a-z0-9:[\]/.%#()&>*=,@~+_'"-]+$/.test(token))) return false;
  if (tokens.some((token) => /[.,]$/.test(token) && !token.includes('['))) return false;
  const utility = tokens.filter((token) => /[-:[/]/.test(token) || UTILITY_WORDS.has(token)).length;
  return utility / tokens.length >= 0.6;
}

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'INNER', 'GROUP', 'ORDER', 'BY', 'LIMIT', 'VALUES',
  'COALESCE', 'INSERT', 'UPDATE', 'DELETE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'UNION', 'HAVING',
  'DISTINCT', 'IS', 'NULL', 'AND', 'OR', 'AS', 'IN', 'INTO', 'SET', 'ON', 'CONFLICT', 'EXISTS', 'ASC',
  'DESC',
]);

function looksLikeSql(text) {
  const clean = collapse(text);
  if (/^(?:SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|ALTER|DROP|PRAGMA|REPLACE)\b/.test(clean)) return true;
  if (/\(.*\) AS [a-z][a-z0-9]*_[a-z0-9_]*,?$/.test(clean)) return true;
  const tokens = clean.split(' ').map((token) => token.replace(/^[('"]+|[),;'"]+$/g, ''));
  const keywords = tokens.filter((token) => SQL_KEYWORDS.has(token)).length;
  const snake = tokens.filter((token) => /^[a-z][a-z0-9]*_[a-z0-9_]+$/.test(token)).length;
  return keywords >= 3 || (keywords >= 1 && snake >= 2);
}

function looksLikeGraphql(text) {
  return /^(?:query|mutation|subscription|fragment)\b[^{}]*\{[\s\S]*\}$/.test(collapse(text));
}

const ENTITIES = {
  amp: '&', apos: "'", quot: '"', lt: '<', gt: '>', nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”',
  ldquo: '“', mdash: '—', ndash: '–', hellip: '…', middot: '·', times: '×', rarr: '→', larr: '←',
};

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[name.toLowerCase()] ?? match;
  });
}

/**
 * Every visible string in one source file, with its kind and word count.
 *
 * @returns {{ line: number, start: number, end: number, text: string,
 *   words: number, kind: 'label'|'failure'|'accessible', context: string }[]}
 */
export function extractVisibleStrings(source, fileName, ts = loadTypeScript(), { renderErrorsShown = true } = {}) {
  const scriptKind = fileName.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : fileName.endsWith('.json')
      ? ts.ScriptKind.JSON
      : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind);
  const consumed = new Set();
  const found = [];

  const lineOf = (node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const tagName = (element) => {
    const opening = ts.isJsxElement(element) ? element.openingElement : element;
    return opening.tagName.getText(file);
  };
  const attributesOf = (element) => {
    const opening = ts.isJsxElement(element) ? element.openingElement : element;
    return opening.attributes.properties;
  };
  const attribute = (element, name) => {
    for (const property of attributesOf(element)) {
      if (ts.isJsxAttribute(property) && property.name.getText(file) === name) return property;
    }
    return null;
  };
  const attributeText = (element, name) => {
    const attr = attribute(element, name);
    if (!attr?.initializer) return null;
    if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text;
    return attr.initializer.getText(file);
  };

  const isPlus = (node) => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

  const plusOperands = (node) => {
    if (isPlus(node)) return [...plusOperands(node.left), ...plusOperands(node.right)];
    if (ts.isParenthesizedExpression(node) && isPlus(node.expression)) return plusOperands(node.expression);
    return [node];
  };

  const longestLeaf = (leaves) => leaves.reduce((a, b) => (countWords(b.text) > countWords(a.text) ? b : a));

  const stringLeaves = (node) => {
    if (!node) return null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return [{ node, text: node.text }];
    }
    if (ts.isTemplateExpression(node)) {
      const text = node.head.text + node.templateSpans.map((span) => PLACEHOLDER + span.literal.text).join('');
      return [{ node, text }];
    }
    if (ts.isParenthesizedExpression(node)) return stringLeaves(node.expression);
    if (ts.isConditionalExpression(node)) {
      const a = stringLeaves(node.whenTrue);
      const b = stringLeaves(node.whenFalse);
      return a && b ? [...a, ...b] : null;
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return stringLeaves(node.right);
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        const a = stringLeaves(node.left);
        const b = stringLeaves(node.right);
        return a && b ? [...a, ...b] : null;
      }
      if (op === ts.SyntaxKind.PlusToken) {
        const parts = plusOperands(node).map((operand) => stringLeaves(operand));
        if (!parts.some(Boolean)) return null;
        const chosen = parts.filter(Boolean).map(longestLeaf);
        const text = parts.map((leaves) => (leaves ? longestLeaf(leaves).text : PLACEHOLDER)).join('');
        return [{ node, text, chosen: chosen.flatMap((leaf) => leaf.chosen ?? [leaf.node]) }];
      }
    }
    return null;
  };

  const consumeString = (node) => {
    if (!node || !stringLeaves(node)) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      consumed.add(node);
    } else if (ts.isParenthesizedExpression(node)) {
      consumeString(node.expression);
    } else if (ts.isConditionalExpression(node)) {
      consumeString(node.whenTrue);
      consumeString(node.whenFalse);
    } else if (isPlus(node)) {
      const markChain = (part) => {
        if (ts.isParenthesizedExpression(part) && isPlus(part.expression)) markChain(part.expression);
        else if (isPlus(part)) {
          consumed.add(part);
          markChain(part.left);
          markChain(part.right);
        }
      };
      markChain(node);
      for (const operand of plusOperands(node)) consumeString(operand);
    } else if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) consumeString(node.left);
      consumeString(node.right);
    }
  };

  const containsJsx = (node) => {
    let hit = false;
    const visit = (child) => {
      if (hit) return;
      if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) {
        hit = true;
        return;
      }
      ts.forEachChild(child, visit);
    };
    visit(node);
    return hit;
  };

  const isSrOnly = (element) => /\bsr-only\b/.test(attributeText(element, 'className') ?? '');

  const elementSaysFailure = (element) => {
    if (attributeText(element, 'role') === 'alert') return true;
    if (/(?:Error|Failure|Refus)/.test(tagName(element))) return true;
    for (const name of ['tone', 'severity', 'variant', 'state']) {
      const value = attributeText(element, name);
      if (value && /^["'`]?(?:error|destructive|failed|failure)["'`]?$/.test(value)) return true;
    }
    return false;
  };

  const nameOf = (node) => {
    const name = node.name;
    if (!name) return null;
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
    if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
    if (ts.isJsxNamespacedName?.(name)) return name.getText(file);
    return name.getText(file);
  };

  const calleeName = (call) => {
    let callee = call.expression;
    while (ts.isParenthesizedExpression(callee) || ts.isNonNullExpression(callee)) callee = callee.expression;
    if (ts.isIdentifier(callee)) return { last: callee.text, full: callee.text };
    if (ts.isPropertyAccessExpression(callee)) {
      return { last: callee.name.text, full: callee.getText(file) };
    }
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return { last: 'import', full: 'import' };
    return { last: '', full: callee.getText(file) };
  };

  const isFunctionLike = (node) =>
    ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node);

  const functionName = (fn) => {
    if (fn.name && !ts.isArrowFunction(fn)) return fn.name.getText(file);
    let parent = fn.parent;
    while (
      parent &&
      (ts.isParenthesizedExpression(parent) ||
        (ts.isCallExpression(parent) && /^(?:React\.)?(?:memo|forwardRef)$/.test(parent.expression.getText(file))))
    ) {
      parent = parent.parent;
    }
    return parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : null;
  };

  const runsDuringRender = (fn) => {
    if (ts.isMethodDeclaration(fn)) return fn.name.getText(file) === 'render';
    const name = functionName(fn);
    if (!name) return false;
    if (/^use[A-Z0-9]/.test(name)) return true;
    return /^[A-Z]/.test(name) && containsJsx(fn);
  };

  const judge = (node, initialContext) => {
    let kind = 'label';
    let context = initialContext ?? null;
    let anchored = false;
    let disclosure = null;
    const nameVerdict = (name, tag) => {
      if (!name) return null;
      if (NON_VISIBLE_NAMES.has(name) || name.startsWith('data-') || CLASS_NAME_RE.test(name)) return 'skip';
      if (ACCESSIBLE_NAME_RE.test(name)) return 'accessible';
      if (tag && ACCESSIBLE_ONLY_PROPS.get(tag)?.has(name)) return 'accessible';
      if (FAILURE_NAME_RE.test(name)) return 'failure';
      return 'label';
    };
    const anchor = (name, tag, describe) => {
      const verdict = nameVerdict(name, tag);
      if (!anchored) {
        anchored = true;
        context ??= describe;
        if (verdict === 'skip') return false;
        if (verdict === 'accessible') kind = 'accessible';
      }
      if (verdict === 'failure' && kind === 'label') kind = 'failure';
      return true;
    };
    const failure = () => {
      if (kind === 'label') kind = 'failure';
    };
    let thrown = false;
    let throwSiteChecked = false;

    let child = node;
    for (let current = node.parent; current && !ts.isSourceFile(current); child = current, current = current.parent) {
      if (thrown && !throwSiteChecked && isFunctionLike(current)) {
        throwSiteChecked = true;
        if (!renderErrorsShown && runsDuringRender(current)) return null;
      }
      if (ts.isTypeNode(current)) return null;
      if (ts.isImportDeclaration(current) || ts.isExportDeclaration(current) || ts.isExternalModuleReference(current)) {
        return null;
      }
      if (ts.isTemplateSpan(current)) return null;
      if (ts.isComputedPropertyName(current)) return null;
      if (ts.isElementAccessExpression(current) && child === current.argumentExpression) return null;
      if (ts.isCaseClause(current) && child === current.expression) return null;
      if (ts.isExpressionStatement(current) && child === current.expression && ts.isStringLiteral(child)) {
        return null;
      }
      if (ts.isJsxAttribute(current)) {
        const element = current.parent.parent;
        const tag = element ? tagName(element) : undefined;
        if (!anchor(current.name.getText(file), tag, `${current.name.getText(file)}=`)) return null;
        continue;
      }
      if (
        (ts.isPropertyAssignment(current) || ts.isPropertyDeclaration(current) || ts.isVariableDeclaration(current) ||
          ts.isParameter(current) || ts.isBindingElement(current)) &&
        child === current.initializer
      ) {
        const name = ts.isBindingElement(current) && current.propertyName
          ? current.propertyName.getText(file)
          : nameOf(current);
        const describe = ts.isVariableDeclaration(current) ? `const ${name}` : `${name}:`;
        if (!anchor(name, undefined, describe)) return null;
        continue;
      }
      if ((ts.isPropertyAssignment(current) || ts.isPropertyDeclaration(current) || ts.isEnumMember(current) ||
        ts.isPropertySignature(current) || ts.isMethodDeclaration(current)) && child === current.name) {
        return null;
      }
      if (ts.isCallExpression(current) || ts.isNewExpression(current)) {
        if (child === current.expression) continue;
        const { last, full } = calleeName(current);
        if (NON_VISIBLE_CALLS.has(last) || full.startsWith('console.') || TERMINAL_CALL_RE.test(full) || last === 'import') return null;
        if (/^(?:[A-Z][A-Za-z]*)?Error$/.test(last) || full === 'Promise.reject') {
          failure();
          context ??= `${full}()`;
        } else if (full === 'toast.error') {
          failure();
          context ??= 'toast.error()';
        } else if (full === 'toast' || full.startsWith('toast.')) {
          context ??= `${full}()`;
        } else {
          context ??= `${last || 'call'}() argument`;
        }
        continue;
      }
      if (ts.isThrowStatement(current)) {
        failure();
        context ??= 'throw';
        thrown = true;
        continue;
      }
      if (ts.isReturnStatement(current)) {
        context ??= 'return';
        continue;
      }
      if (ts.isConditionalExpression(current)) {
        if (child === current.condition) return null;
        if (child === current.whenTrue && FAILURE_NAME_RE.test(current.condition.getText(file))) failure();
        continue;
      }
      if (ts.isBinaryExpression(current)) {
        const op = current.operatorToken.kind;
        if (
          op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken ||
          op === ts.SyntaxKind.InKeyword || op === ts.SyntaxKind.InstanceOfKeyword
        ) {
          return null;
        }
        if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
          if (child === current.left) return null;
          if (FAILURE_NAME_RE.test(current.left.getText(file))) failure();
        }
        continue;
      }
      if (ts.isIfStatement(current)) {
        if (child === current.expression) return null;
        if (child === current.thenStatement && FAILURE_NAME_RE.test(current.expression.getText(file))) failure();
        continue;
      }
      if (ts.isJsxElement(current) || ts.isJsxSelfClosingElement(current)) {
        const tag = tagName(current);
        if (DISCLOSURE_TAGS.has(tag)) disclosure ??= tag;
        if (isSrOnly(current) && !anchored) {
          anchored = true;
          kind = 'accessible';
          context ??= 'sr-only text';
        }
        if (elementSaysFailure(current)) failure();
        continue;
      }
      if (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current) || ts.isFunctionExpression(current)) {
        const name = nameOf(current);
        if (name && CLASS_NAME_RE.test(name) && !anchored) return null;
        if (name && FAILURE_NAME_RE.test(name)) failure();
        continue;
      }
    }
    return { kind, context: context ?? 'string', disclosure };
  };

  const record = (node, rawText, verdict, startNode = node, endNode = node) => {
    const text = collapse(rawText);
    if (!hasLetters(text)) return;
    if (looksLikeClassList(text) || looksLikeSql(text) || looksLikeGraphql(text)) return;
    const where = verdict.disclosure && !verdict.context.startsWith(`<${verdict.disclosure}>`)
      ? `${verdict.context} inside <${verdict.disclosure}>`
      : verdict.context;
    found.push({
      line: lineOf(startNode),
      start: startNode.getStart(file),
      end: endNode.getEnd(),
      text,
      words: countWords(text),
      kind: verdict.kind,
      context: where,
    });
  };

  const hasOwnText = (children) =>
    children.some((child) => {
      if (ts.isJsxText(child)) return hasLetters(child.text);
      if (ts.isJsxExpression(child) && child.expression) {
        return (stringLeaves(child.expression) ?? []).some((leaf) => hasLetters(leaf.text));
      }
      return false;
    });

  const paragraphs = (label, children) => {
    let parts = [];
    let first = null;
    let last = null;
    const flush = () => {
      if (parts.length && first) {
        const verdict = judge(first, label);
        if (verdict) record(first, parts.join(''), verdict, first, last);
      }
      parts = [];
      first = null;
      last = null;
    };
    const push = (node, text) => {
      parts.push(text);
      first ??= node;
      last = node;
    };
    const walk = (list) => {
      for (const child of list) {
        if (ts.isJsxText(child)) {
          if (child.containsOnlyTriviaWhiteSpaces) continue;
          push(child, decodeEntities(child.text));
          continue;
        }
        if (ts.isJsxExpression(child)) {
          if (!child.expression) continue;
          const leaves = stringLeaves(child.expression);
          if (leaves) {
            consumeString(child.expression);
            push(child, longestLeaf(leaves).text);
          } else if (containsJsx(child.expression)) {
            flush();
          } else {
            push(child, ` ${PLACEHOLDER} `);
          }
          continue;
        }
        if (ts.isJsxSelfClosingElement(child)) {
          push(child, BREAK_TAGS.has(tagName(child)) ? ' ' : ` ${PLACEHOLDER} `);
          continue;
        }
        if (ts.isJsxFragment(child)) {
          consumed.add(child);
          walk(child.children);
          continue;
        }
        if (ts.isJsxElement(child)) {
          const tag = tagName(child);
          if (isSrOnly(child)) continue;
          if (INLINE_TAGS.has(tag)) {
            consumed.add(child);
            push(child, ' ');
            walk(child.children);
            push(child, ' ');
            continue;
          }
          flush();
        }
      }
    };
    walk(children);
    flush();
  };

  const visitJsx = (node) => {
    if ((ts.isJsxElement(node) || ts.isJsxFragment(node)) && !consumed.has(node) && hasOwnText(node.children)) {
      paragraphs(ts.isJsxFragment(node) ? '<> text' : `<${tagName(node)}> text`, node.children);
    }
    ts.forEachChild(node, visitJsx);
  };
  visitJsx(file);

  const visitLiterals = (node) => {
    if (isPlus(node) && !consumed.has(node)) {
      const [chain] = stringLeaves(node) ?? [];
      if (chain) {
        consumeString(node);
        if (countWords(chain.text) > 0) {
          const verdict = judge(node);
          if (verdict?.kind === 'label' && chain.chosen.some((piece) => judge(piece)?.kind === 'failure')) verdict.kind = 'failure';
          if (verdict) record(node, chain.text, verdict);
        }
      }
    }
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) &&
      !consumed.has(node)
    ) {
      const text = ts.isTemplateExpression(node)
        ? node.head.text + node.templateSpans.map((span) => PLACEHOLDER + span.literal.text).join('')
        : node.text;
      if (countWords(text) > 0) {
        const verdict = judge(node);
        if (verdict) record(node, text, verdict);
      }
    }
    if (ts.isTaggedTemplateExpression(node)) return;
    ts.forEachChild(node, visitLiterals);
  };
  visitLiterals(file);

  return found.sort((a, b) => a.start - b.start);
}
