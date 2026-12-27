// One product's brief, kept as numbered versions.
//
//   GET  /api/assets/:id/brief             the brief as the stored facts read
//                                          now, the newest saved version and
//                                          how the two differ. Saves nothing.
//   GET  /api/assets/:id/brief?version=n   one saved version, as it was saved
//   POST /api/assets/:id/brief             a person saves the brief, states or
//                                          withdraws an instruction, or removes
//                                          a conclusion whose source is gone
//
// Two kinds of document per product. `product-brief-<product>` holds the newest
// version and its row version is the brief's number, so two people who save at
// once cannot both succeed. `product-brief-<product>-v<n>` holds version n, is
// inserted once and is never updated. Both are written in one transaction. No
// version is dropped: the store never truncates history.

import { type Transaction, type WorkspaceStore, javascriptInstant } from "@noticeos/postgres";
import {
  briefChanges, BUSINESS_MODELS, MAX_STATEMENT, reviseBrief, STATED_SECTIONS,
  type Brief, type BriefCause, type BriefChange, type BriefVersion, type BusinessModel, type FounderStatement,
  type ProductBriefView, type SavedBrief, type StatedSection,
} from "../shared/product-brief";
import type { WorkspaceActor } from "@noticeos/postgres/identity";
import { crossOrigin, isJsonRequest, JSON_HEADERS, jsonError } from "./http";
import { readBriefFacts } from "./product-brief-facts";
import { shownName } from "./task-people";
import { assetDocumentKey, lockCurrentAsset, readWorkspaceDocument, saveWorkspaceDocument, type AssetIdentity } from "./workspace-document";

const KIND = "product-brief";
const LISTED_VERSIONS = 20;
/** Who a version is recorded under when no person saved it. */
const SCHEDULE = "schedule";
const ERASED = "erase";
/** The one owner of a standalone installation, which records no accounts. */
const STANDALONE_OWNER = "owner";

/** The product a brief's path names, or null for any other path. */
export function briefAsset(pathname: string): string | null {
  const match = /^\/api\/assets\/([^/]+)\/brief$/u.exec(pathname);
  try { return match && decodeURIComponent(match[1]!); } catch { return null; }
}

type Stored = { savedAt: string; cause: BriefCause; by: string; changes: BriefChange[]; brief: Brief; statements: FounderStatement[] };
type Named = (principal: string) => string;

const versionKey = (head: string, version: number) => `${head}-v${version}`;

/** A body an earlier or damaged release wrote is refused, never repaired. */
function stored(body: unknown): Stored {
  const value = body as Partial<Stored> | null;
  if (!value || typeof value !== "object" || !Array.isArray(value.brief?.beliefs) || !Array.isArray(value.statements)
      || !Array.isArray(value.changes) || typeof value.savedAt !== "string") throw new Error("Invalid product brief.");
  return value as Stored;
}

async function readHead(tx: Transaction, key: string): Promise<(Stored & { version: number }) | null> {
  const row = await readWorkspaceDocument(tx, key);
  return row && { ...stored(row.body), version: row.version };
}

/** The product at this address now. One that was archived, or is NoticeOS
 * itself, has no brief to read or save. */
async function currentAsset(store: WorkspaceStore, id: string): Promise<AssetIdentity | null> {
  const [row] = await store.read(tx => tx.query<{ createdAt: string }>(
    `SELECT created_at AS "createdAt" FROM noticeos.assets WHERE workspace_id = $1 AND asset_id = $2 AND status <> 'retired' AND NOT is_os`,
    [tx.workspaceId, id]));
  return row ? { id, createdAt: javascriptInstant(row.createdAt) } : null;
}

const summary = ({ savedAt, cause, by, changes }: Omit<BriefVersion, "version">, version: number, named: Named): BriefVersion =>
  ({ version, savedAt, cause, by: named(by), changes });

function withNames(brief: Brief, named: Named): Brief {
  return { ...brief, beliefs: brief.beliefs.map(({ by, ...belief }) => by ? { ...belief, by: named(by) } : belief) };
}

async function readView(store: WorkspaceStore, asset: AssetIdentity, now: Date, named: Named): Promise<ProductBriefView> {
  const key = await assetDocumentKey(KIND, asset);
  const [head, facts] = await Promise.all([store.read(tx => readHead(tx, key)), readBriefFacts(store, asset, now)]);
  const current = reviseBrief(head?.brief ?? null, facts, head?.statements ?? []);
  const version = head?.version ?? 0;
  const keys = Array.from({ length: Math.min(version, LISTED_VERSIONS) }, (_, index) => versionKey(key, version - index));
  const rows = keys.length ? await store.read(tx => tx.query<{ key: string; entry: string }>(
    `SELECT document_key AS key, json_build_object('savedAt', body->'savedAt', 'cause', body->'cause', 'by', body->'by', 'changes', body->'changes')::text AS entry
       FROM noticeos.config_documents WHERE workspace_id = $1 AND document_key = ANY($2::text[])`, [tx.workspaceId, keys])) : [];
  const entries = new Map(rows.map(row => [row.key, JSON.parse(row.entry) as Omit<BriefVersion, "version">]));
  return { version, saved: head && summary(head, version, named), current: withNames(current, named),
    changes: head ? briefChanges(head.brief, current) : [],
    versions: keys.flatMap((entry, index) => entries.has(entry) ? [summary(entries.get(entry)!, version - index, named)] : []) };
}

/** Saves the next version, or says which of the two reasons stopped it. */
async function saveNext(store: WorkspaceStore, asset: AssetIdentity, expect: number, next: Stored): Promise<"saved" | "changed" | "gone"> {
  const key = await assetDocumentKey(KIND, asset);
  return store.write(async tx => {
    if (!await lockCurrentAsset(tx, asset)) return "gone";
    if (!await saveWorkspaceDocument(tx, key, next, expect, next.by)) return "changed";
    if (!await saveWorkspaceDocument(tx, versionKey(key, expect + 1), next, 0, next.by)) throw new Error("This brief version already exists.");
    return "saved";
  });
}

type Change =
  | { kind: "save" }
  | { kind: "state"; statement: Pick<FounderStatement, "section" | "text" | "models"> }
  | { kind: "withdraw"; section: StatedSection }
  | { kind: "remove"; key: string };

const isSection = (value: unknown): value is StatedSection => (STATED_SECTIONS as readonly unknown[]).includes(value);

function statement(value: unknown): Pick<FounderStatement, "section" | "text" | "models"> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { section, text, models, ...rest } = value as Record<string, unknown>;
  const words = typeof text === "string" ? text.trim().replace(/\s+/gu, " ") : "";
  if (Object.keys(rest).length || !isSection(section) || !words || words.length > MAX_STATEMENT || /\p{Cc}/u.test(words)) return null;
  if (models === undefined) return { section, text: words };
  if (section !== "business" || !Array.isArray(models) || new Set(models).size !== models.length
      || !models.every((model): model is BusinessModel => typeof model === "string" && Object.hasOwn(BUSINESS_MODELS, model))
      || (models.includes("none") && models.length > 1)) return null;
  return { section, text: words, ...(models.length ? { models } : {}) };
}

function requested(body: unknown): { createdAt: string; expect: number; change: Change } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { createdAt, expect, ...asked } = body as Record<string, unknown>;
  if (typeof createdAt !== "string" || createdAt.length > 40 || !Number.isSafeInteger(expect) || (expect as number) < 0
      || Object.keys(asked).length !== 1) return null;
  const said = asked.statement === undefined ? null : statement(asked.statement);
  const change: Change | null = asked.save === true ? { kind: "save" }
    : said ? { kind: "state", statement: said }
    : isSection(asked.withdraw) ? { kind: "withdraw", section: asked.withdraw }
    : typeof asked.remove === "string" && asked.remove.length <= 500 ? { kind: "remove", key: asked.remove } : null;
  return change && { createdAt, expect: expect as number, change };
}

/** A person's change to a brief. The person, the clock and every stored fact
 * are the server's: a request names only what it asks for. */
async function write(request: Request, store: WorkspaceStore, id: string, principal: string, now: Date, named: Named): Promise<Response> {
  if (request.method !== "POST") return jsonError("method_not_allowed", 405);
  if (crossOrigin(request, new URL(request.url))) return jsonError("forbidden", 403);
  if (!isJsonRequest(request)) return jsonError("unsupported_media_type", 415);
  let body: unknown;
  try { body = await request.json(); } catch { return jsonError("bad_request", 400); }
  const input = requested(body);
  if (!input) return jsonError("invalid_brief", 422);
  const { createdAt, expect, change } = input;
  const asset = await currentAsset(store, id);
  if (asset?.createdAt !== createdAt) return jsonError("asset_not_found", 404);
  const key = await assetDocumentKey(KIND, asset);
  const head = await store.read(tx => readHead(tx, key));
  if ((head?.version ?? 0) !== expect) return jsonError("brief_changed", 409, { version: head?.version ?? 0 });

  const facts = await readBriefFacts(store, asset, now);
  let statements = head?.statements ?? [], prior = head?.brief ?? null;
  if (change.kind === "state") {
    statements = [...statements.filter(row => row.section !== change.statement.section), { ...change.statement, at: now.toISOString(), by: principal }];
  } else if (change.kind === "withdraw") {
    if (!statements.some(row => row.section === change.section)) return jsonError("nothing_to_withdraw", 409);
    statements = statements.filter(row => row.section !== change.section);
  } else if (change.kind === "remove") {
    const belief = prior?.beliefs.find(row => row.key === change.key);
    // Only a conclusion carried over from before can be removed: the next
    // check would draw any other one again from the facts it rests on.
    if (!prior || !belief || reviseBrief(null, facts, statements).beliefs.some(row => row.key === change.key)) return jsonError("not_removable", 409);
    prior = { ...prior, beliefs: prior.beliefs.filter(row => row !== belief) };
  }
  const brief = reviseBrief(prior, facts, statements);
  const changes = briefChanges(head?.brief ?? null, brief);
  if (head && !changes.length && change.kind === "save") return Response.json(await readView(store, asset, now, named), { headers: JSON_HEADERS });
  const outcome = await saveNext(store, asset, expect, { savedAt: now.toISOString(), cause: "person", by: principal, changes, brief, statements });
  if (outcome === "gone") return jsonError("asset_not_found", 404);
  if (outcome === "changed") return jsonError("brief_changed", 409);
  return Response.json(await readView(store, asset, now, named), { headers: JSON_HEADERS });
}

/** Both reads. Neither writes, whatever the brief says. */
async function read(request: Request, store: WorkspaceStore, id: string, now: Date, named: Named): Promise<Response> {
  const url = new URL(request.url);
  const asked = url.searchParams.getAll("version");
  if ([...url.searchParams.keys()].some(name => name !== "version") || asked.length > 1
      || (asked.length === 1 && !/^[1-9]\d{0,8}$/u.test(asked[0]!))) return jsonError("invalid_brief_read", 400);
  const asset = await currentAsset(store, id);
  if (!asset) return jsonError("asset_not_found", 404);
  if (!asked.length) return Response.json(await readView(store, asset, now, named), { headers: JSON_HEADERS });
  const version = Number(asked[0]), key = versionKey(await assetDocumentKey(KIND, asset), version);
  const row = await store.read(tx => readWorkspaceDocument(tx, key));
  if (!row) return jsonError("version_not_found", 404);
  const saved = stored(row.body);
  const answer: SavedBrief = { ...summary(saved, version, named), brief: withNames(saved.brief, named) };
  return Response.json(answer, { headers: JSON_HEADERS });
}

/** Every brief request, once it is admitted. `principal` is the signed-in
 * person's account, and `members` reads the people of the workspace that
 * request was admitted to; a standalone installation has neither. */
export async function answerProductBrief(request: Request, store: WorkspaceStore, id: string, principal: string | null = null,
  members?: () => Promise<readonly WorkspaceActor[]>, now = new Date()): Promise<Response> {
  try {
    const people = members && new Map((await members()).map(member => [member.principalId, member]));
    const named: Named = account => account === SCHEDULE ? "Hourly check" : account === ERASED ? "Erase history" : people ? shownName(people.get(account)) : "Owner";
    return request.method === "GET" ? await read(request, store, id, now, named)
      : await write(request, store, id, principal ?? STANDALONE_OWNER, now, named);
  } catch {
    // A failed read or save exposes no query or connection detail.
    return jsonError("brief_unavailable", 500);
  }
}

/** Empties every version of a product's brief inside the transaction that
 * erases its history: a brief quotes the revenue, the reports and the notes
 * that erase deletes. The store lets nobody delete a document, so each version
 * keeps its number and nothing else. */
export async function eraseProductBrief(tx: Transaction, id: string, now = new Date()): Promise<void> {
  const [asset] = await tx.query<{ createdAt: string }>(
    `SELECT created_at AS "createdAt" FROM noticeos.assets WHERE workspace_id = $1 AND asset_id = $2`, [tx.workspaceId, id]);
  if (!asset) return;
  const key = await assetDocumentKey(KIND, { id, createdAt: javascriptInstant(asset.createdAt) }), at = now.toISOString();
  const empty: Stored = { savedAt: at, cause: "schedule", by: ERASED, changes: [], statements: [],
    brief: { asOf: at, beliefs: [], conflicts: [], unknown: [] } };
  await tx.execute(`UPDATE noticeos.config_documents SET body = $3::json, updated_at = $4::timestamptz, updated_by = $5
     WHERE workspace_id = $1 AND (document_key = $2 OR document_key LIKE $2 || '-v%')`, [tx.workspaceId, key, JSON.stringify(empty), at, ERASED]);
}

/** Saves a new version of every brief whose conclusions a release, a changed
 * source or newer evidence moved. A product nobody saved a brief for has none
 * to revisit, and one whose conclusions still hold is left as it is. */
export async function recordBriefChanges(store: WorkspaceStore, now: Date): Promise<{ attempted: number; saved: number; failed: string[] }> {
  const products = (await store.read(tx => tx.query<{ id: string; createdAt: string }>(
    `SELECT asset_id AS id, created_at AS "createdAt" FROM noticeos.assets
      WHERE workspace_id = $1 AND status <> 'retired' AND NOT is_os ORDER BY asset_id COLLATE "C"`, [tx.workspaceId])))
    .map(row => ({ id: row.id, createdAt: javascriptInstant(row.createdAt) }));
  const keys = new Map(await Promise.all(products.map(async product => [await assetDocumentKey(KIND, product), product] as const)));
  const heads = keys.size ? await store.read(tx => tx.query<{ key: string }>(
    `SELECT document_key AS key FROM noticeos.config_documents WHERE workspace_id = $1 AND document_key = ANY($2::text[]) ORDER BY document_key`,
    [tx.workspaceId, [...keys.keys()]])) : [];
  let saved = 0;
  const failed: string[] = [];
  for (const { key } of heads) {
    const asset = keys.get(key)!;
    try {
      const [head, facts] = [await store.read(tx => readHead(tx, key)), await readBriefFacts(store, asset, now)];
      if (!head) continue;
      const brief = reviseBrief(head.brief, facts, head.statements);
      const changes = briefChanges(head.brief, brief);
      // A person who saves in the same moment wins; the next hour reads theirs.
      if (changes.length && await saveNext(store, asset, head.version,
        { savedAt: now.toISOString(), cause: "schedule", by: SCHEDULE, changes, brief, statements: head.statements }) === "saved") saved++;
    } catch { failed.push(asset.id); }
  }
  return { attempted: heads.length, saved, failed };
}
