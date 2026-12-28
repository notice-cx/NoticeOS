import { replacedCheckSql } from "@noticeos/contract/deploy-checks";
import { deployReferences } from "@noticeos/contract/deploy-references";
import { effectiveReleaseAnnotations, releaseFromNote } from "@noticeos/contract/release-annotations";
import { admitsRecoveryStep, changeSuspension, ownerStep, readRecoveryCases, readRecoveryStep, readRecoverySubject, releaseRecovery,
  uncheckedDecline, type RecordedRelease, type RecoveryCase, type RecoveryFacts, type RecoveryStatus } from "@noticeos/contract/release-recovery";
import { javascriptInstant, type Transaction, type WorkspaceStore } from "@noticeos/postgres";
import type { RecoveryItem, ReleaseRecoveryView } from "../shared/release-recovery";
import { narrowForFailedUndo } from "./delegation";
import { crossOrigin, isJsonRequest, JSON_HEADERS, jsonError } from "./http";
import { assetDocumentKey, lockCurrentAsset, readWorkspaceDocument, saveWorkspaceDocument, type AssetIdentity } from "./workspace-document";

const KIND = "release-recovery";
/** How long a decline nobody has checked keeps asking. */
const DECLINE_MS = 28 * 86_400_000;
const MAX_CASES = 100;

interface Evidence {
  /** Newest first. */
  releases: RecordedRelease[];
  /** When an outcome check on a release closed past its agreed decline. */
  declines: Map<number, number>;
}

async function readEvidence(tx: Transaction, asset: string): Promise<Evidence> {
  const deploys = (await tx.query<{ id: number; at: string; kind: string; ref: string | null; note: string | null }>(
    `SELECT annotation_number::int AS id, at, kind, ref, note FROM noticeos.annotations
      WHERE asset_id = $1 AND kind = 'deploy' ORDER BY at DESC, annotation_number DESC LIMIT 60`, [asset]))
    .map(row => ({ ...row, at: javascriptInstant(row.at) }));
  const declines = await tx.query<{ id: number; closedAt: string }>(
    `SELECT ref::int AS id, closed_at AS "closedAt" FROM noticeos.watch_windows w
      WHERE asset_id = $1 AND ref_kind = 'annotation' AND ref ~ '^[1-9][0-9]{0,8}$' AND status = 'closed'
        AND outcome = 'kill_confirmed' AND closed_at IS NOT NULL AND NOT ${replacedCheckSql("w")}`, [asset]);
  return {
    releases: effectiveReleaseAnnotations(deploys).map(row => {
      const imported = releaseFromNote(row.note);
      return { id: row.id, version: imported?.commit ?? deployReferences(row).commit, at: row.at,
        title: imported ? null : row.note?.trim().split("\n")[0]?.slice(0, 160) || null };
    }),
    declines: new Map(declines.map(row => [row.id, Date.parse(row.closedAt)])),
  };
}

/** The release that ran before the newest. A release that was undone is never
 * the one to return to, and a repeated deploy of one version is one release. */
function before(releases: readonly RecordedRelease[], cases: readonly RecoveryCase[]): RecordedRelease | null {
  const undone = new Set(cases.filter(item => item.events.some(event => event.type === "result")).map(item => item.release.id));
  const [newest, ...older] = releases;
  return older.find(({ id, version }) => !undone.has(id) && (version === null || version !== newest!.version)) ?? null;
}

const checkedSince = (cases: readonly RecoveryCase[], at: number) =>
  cases.some(item => item.events.some(event => event.type === "check" && event.at >= at));

const RANK: Record<RecoveryStatus["state"], number> = { failed: 0, unverified: 1, ask: 2, ready: 3, restored: 4, kept: 5, recovered: 6, closed: 6, working: 6 };

function statusOf(item: RecoveryCase, { releases, declines }: Evidence, cases: readonly RecoveryCase[]): RecoveryStatus {
  const newest = releases[0] ?? null;
  const facts: RecoveryFacts = { newest, newestChecked: cases.some(({ release }) => release.id === newest?.id),
    declined: declines.has(item.release.id) };
  return releaseRecovery(item, facts);
}

function view(cases: readonly RecoveryCase[] | null, version: number, evidence: Evidence, now: number): ReleaseRecoveryView {
  const { releases, declines } = evidence, latest = releases[0] ?? null, saved = cases ?? [];
  const items = saved.map((item): RecoveryItem => ({ release: item.release, previous: item.previous, action: item.action, kind: item.kind,
    check: item.events.filter(event => event.type === "check").at(-1) ?? null, status: statusOf(item, evidence, saved) }));
  const decline = releases.find(({ id }) => {
    const at = declines.get(id);
    return at !== undefined && at > now - DECLINE_MS && !checkedSince(saved, at)
      && !saved.some(item => item.release.id === id || item.release.id === latest!.id);
  });
  if (decline) items.push({ release: decline, previous: before(releases, saved), action: null, kind: null, check: null, status: uncheckedDecline(decline.id === latest?.id) });
  items.sort((a, b) => RANK[a.status.state] - RANK[b.status.state] || b.release.id - a.release.id);
  // Checking the live release answers for every earlier one, so ask once.
  const newer = items.findIndex(({ status }) => status.ask === "newer" && !status.undo?.allowed);
  const asked = items.filter(({ status }, index) => status.ask !== "newer" || status.undo?.allowed || index === newer);
  const open = asked.filter(({ status }) => RANK[status.state] < RANK.closed);
  const settled = asked.find(({ release, status }) => RANK[status.state] === RANK.closed && release.id === latest?.id);
  return {
    version, latest, previous: latest && before(releases, saved),
    items: settled ? [...open, settled] : open,
    suspension: changeSuspension(cases), mayPublish: false,
  };
}

/** The page's read, and the server's way to ask whether a kind of change is held. */
export async function loadReleaseRecovery(store: WorkspaceStore, asset: AssetIdentity, now: number): Promise<ReleaseRecoveryView> {
  const key = await assetDocumentKey(KIND, asset);
  return store.read(async tx => {
    const row = await readWorkspaceDocument(tx, key);
    return view(row?.body ? readRecoveryCases(row.body) : [], row?.version ?? 0, await readEvidence(tx, asset.id), now);
  });
}

/** Records one observation or answer. Notice changes nothing on the product.
 * `person` comes from the admitted session, and the clock and the releases are
 * the server's. */
export async function writeReleaseRecovery(request: Request, store: WorkspaceStore, id: string, person: { id: string; owner: boolean }): Promise<Response> {
  const body = await request.json() as Record<string, unknown>;
  const { createdAt, expect, release } = body;
  const step = readRecoveryStep(body.step), subject = body.subject === undefined ? undefined : readRecoverySubject(body.subject);
  if (typeof createdAt !== "string" || createdAt.length > 40 || typeof expect !== "number" || !Number.isSafeInteger(expect) || expect < 0 ||
      !Number.isSafeInteger(release) || !step || subject === null || (subject && step.type !== "check")) {
    return jsonError("invalid_recovery", 422);
  }
  if (ownerStep(step) && !person.owner) return jsonError("owner_required", 403);
  const key = await assetDocumentKey(KIND, { id, createdAt });
  return store.write(async tx => {
    if (!await lockCurrentAsset(tx, { id, createdAt })) return jsonError("asset_not_found", 404);
    const row = await readWorkspaceDocument(tx, key), cases = row?.body ? readRecoveryCases(row.body) : [];
    if (!cases) return jsonError("recovery_unreadable", 409);
    if ((row?.version ?? 0) !== expect) return jsonError("recovery_changed", 409);
    const evidence = await readEvidence(tx, id), latest = evidence.releases[0], now = Date.now();
    const event = { ...step, at: now, by: person.id };
    const index = cases.findIndex(item => item.release.id === release), current = cases[index];
    // A check describes what is live, so it belongs to the newest release only.
    if (step.type === "check" && latest?.id !== release) return jsonError("recovery_changed", 409);
    if (current) {
      if (subject) return jsonError("invalid_recovery", 422);
      if (!admitsRecoveryStep(statusOf(current, evidence, cases), step, now)) return jsonError("recovery_changed", 409);
      cases[index] = { ...current, events: [...current.events, event] };
    } else {
      if (step.type !== "check") return jsonError("recovery_changed", 409);
      if (!subject) return jsonError("invalid_recovery", 422);
      cases.push({ release: latest!, previous: before(evidence.releases, cases), ...subject, events: [event] });
      const settled = cases.findIndex(item => ["working", "recovered", "closed"].includes(statusOf(item, evidence, cases).state));
      if (cases.length > MAX_CASES && settled >= 0) cases.splice(settled, 1);
    }
    if (!await saveWorkspaceDocument(tx, key, { cases }, expect, person.id)) return jsonError("recovery_changed", 409);
    if (step.type === "result" && statusOf(cases[index]!, evidence, cases).state === "failed") {
      await narrowForFailedUndo(tx, { id, createdAt }, cases[index]!.kind, now, person.id);
    }
    return Response.json(view(cases, expect + 1, evidence, now), { headers: JSON_HEADERS });
  });
}

/** The standalone installation's route: its one operator is the owner. */
export async function handleReleaseRecoveryRequest(request: Request, url: URL, store: WorkspaceStore, id: string, operator: string): Promise<Response> {
  if (request.method !== "POST") return jsonError("method_not_allowed", 405);
  if (crossOrigin(request, url)) return jsonError("forbidden", 403);
  if (!isJsonRequest(request)) return jsonError("unsupported_media_type", 415);
  let body: unknown;
  try { body = await request.clone().json(); } catch { return jsonError("bad_request", 400); }
  const allowed = ["createdAt", "expect", "release", "subject", "step"];
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(name => !allowed.includes(name))) {
    return jsonError("invalid_recovery", 422);
  }
  return writeReleaseRecovery(request, store, id, { id: operator, owner: true });
}
