import { ExternalLink } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { EVIDENCE_LIMIT, matchReason, matchRecords, overlappingTasks, type ObservedProduct, type ProductChoice, type RecordMatch, type StoredRecord } from "@shared/observation";
import { filedTaskPath } from "@/components/TaskComposer";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { fieldClass } from "@/components/ui/field";
import { useAssetDetail } from "@/hooks/useAssetDetail";
import { useCopyFlash } from "@/hooks/useCopyFlash";
import { useInvestigationProject } from "@/hooks/useInvestigationProject";
import { useTasks } from "@/hooks/useTasks";
import { copyText } from "@/lib/clipboard";
import { formatTimestamp } from "@/lib/format";
import { openTaskRecords, storedEvidence } from "@/lib/observation-records";
import { cn } from "@/lib/utils";

const ROW = "flex min-h-11 items-start gap-3 rounded-control px-3 py-2.5 ring-1 ring-inset ring-border";
/** Drawn, not native: a native one follows the device's colors, not the theme. */
const RADIO = "mt-0.5 size-4 shrink-0 cursor-pointer appearance-none rounded-full border border-muted-foreground bg-background checked:border-5 checked:border-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring forced-colors:appearance-auto";
const NOTE = "text-xs text-muted-foreground wrap-anywhere";

/** Why nothing can be filed yet, and the one thing that changes it. */
export function Blocked({ reason, to, onRetry, onLeave }: { reason: string; to: string | null; onRetry: () => void; onLeave: () => void }) {
  return (
    <div role="status" data-add-work-blocked className="flex flex-col items-start gap-2 rounded-control bg-muted px-3 py-2.5 text-sm">
      <p className="wrap-anywhere">{reason} What you write is kept in this tab.</p>
      {to === null ? <Button type="button" variant="outline" size="sm" onClick={onRetry}>Try again</Button>
        : <Button asChild variant="outline" size="sm"><Link to={to} onClick={onLeave}>Open Task projects</Link></Button>}
    </div>
  );
}

function Group({ title, note, children }: { title: string; note?: string; children?: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h3 id={id} className="text-sm font-medium">{title}</h3>
      {note ? <p className={NOTE}>{note}</p> : null}
      {children}
    </section>
  );
}

interface FilingProps {
  text: string;
  problem: string | null;
  sending: boolean;
  onFile: (product: ObservedProduct, projectKey: string, evidence: readonly RecordMatch[]) => void;
  onUse: (task: StoredRecord, projectKey: string) => void;
  onLeave: () => void;
}

/** What the words were matched to. The person settles the product, sees the
 * open tasks that may already be this work, and chooses the evidence. */
export function Review({ products, choice, onEdit, ...filing }: FilingProps & { products: readonly ObservedProduct[]; choice: ProductChoice; onEdit: () => void }) {
  const name = useId(), selectId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [chosen, setChosen] = useState(choice.proposed);
  const [copied, flash] = useCopyFlash();
  const product = products.find(({ id }) => id === chosen);
  const others = products.filter(({ id }) => !choice.matches.some((match) => match.id === id));
  useEffect(() => heading.current?.focus(), []);

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-1">
        <h3 ref={heading} tabIndex={-1} className="text-sm font-medium outline-none">You wrote</h3>
        <p className="line-clamp-4 border-l-2 border-border pl-3 text-sm whitespace-pre-wrap wrap-anywhere text-secondary-foreground">{filing.text.trim()}</p>
        <div className="-ml-2.5 flex gap-1">
          <Button type="button" variant="ghost" size="sm" disabled={filing.sending} onClick={onEdit}>Edit</Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => void copyText(filing.text).then(flash, () => {})}>{copied ? "Copied" : "Copy text"}</Button>
        </div>
      </section>

      <fieldset disabled={filing.sending} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0" data-add-work-product>
        <legend className="mb-2 p-0 text-sm font-medium">{choice.proposed !== null ? "Product" : "Which product is this about?"}</legend>
        {choice.matches.map((match) => (
          <label key={match.id} className={cn(ROW, "cursor-pointer hover:bg-muted", chosen === match.id && "bg-accent-soft ring-primary/30")}>
            <input type="radio" name={name} checked={chosen === match.id} onChange={() => setChosen(match.id)} className={RADIO} />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium wrap-anywhere">{match.name}</span>
              <span className={NOTE}>{match.reason}</span>
            </span>
          </label>
        ))}
        {others.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={selectId} className={NOTE}>{choice.matches.length > 0 ? "Another product" : "No product, alert, finding or open task shares your words."}</label>
            <select id={selectId} className={cn(fieldClass, "w-full")} value={others.some(({ id }) => id === chosen) ? chosen! : ""} onChange={(event) => setChosen(event.target.value || null)}>
              <option value="">Choose a product…</option>
              {others.map(({ id, name: label }) => <option key={id} value={id}>{label}</option>)}
            </select>
          </div>
        ) : null}
      </fieldset>

      {product ? <ProductReview key={product.id} product={product} {...filing} /> : null}
    </div>
  );
}

function ProductReview({ product, text, problem, sending, onFile, onUse, onLeave }: FilingProps & { product: ObservedProduct }) {
  const { project, namesProject, retry } = useInvestigationProject(product);
  const key = project.state === "ready" ? project.key : null;
  const detail = useAssetDetail(product.id, "health", { watch: false });
  const board = useTasks(key);
  const [readAt] = useState(() => Date.now());
  const [changed, setChanged] = useState<ReadonlyMap<string, boolean>>(new Map());

  const stored = useMemo(() => (detail.data ? storedEvidence(detail.data, readAt) : null), [detail.data, readAt]);
  const evidence = useMemo(() => (stored ? matchRecords(text, { ...product, records: stored }).slice(0, EVIDENCE_LIMIT) : null), [stored, text, product]);
  const tasks = useMemo(() => (board.data ? overlappingTasks(text, { ...product, records: openTaskRecords(board.data) }, evidence ?? []) : null), [board.data, text, product, evidence]);
  const kept = (match: RecordMatch) => changed.get(match.record.id) ?? match.strong;
  const evidenceSettled = evidence !== null || detail.isError;

  if (project.state === "loading" || project.state === "open") return <p role="status" className={NOTE}>Checking where this is filed…</p>;
  if (project.state === "blocked") return <Blocked {...project} onRetry={retry} onLeave={onLeave} />;
  if (board.isError && !board.data) {
    return <Blocked reason={`Notice could not read the open tasks of ${project.name}, so it cannot say whether this is already filed. Nothing was sent.`}
      to={null} onRetry={() => void board.refetch()} onLeave={onLeave} />;
  }
  if (!tasks || !evidenceSettled) return <p role="status" className={NOTE}>Reading open tasks and stored evidence…</p>;

  return (
    <>
      <Group title="Open tasks that may cover this" note={tasks.length === 0 ? `No open task in ${project.name} shares your words.`
        : `Use one of these and nothing new is filed.${tasks.length > EVIDENCE_LIMIT ? ` Showing ${EVIDENCE_LIMIT} of ${tasks.length}.` : ""}`}>
        {board.data?.cached ? <p className={NOTE}>Ntasks did not answer just now. This list is from {formatTimestamp(board.data.readAt)}; a newer task is not in it.</p> : null}
        {tasks.length > 0 ? (
          <ul className="flex flex-col gap-2">
            {tasks.slice(0, EVIDENCE_LIMIT).map((match) => (
              <li key={match.record.id} data-add-work-task={match.record.id} className={cn(ROW, "flex-col gap-1.5")}>
                <span className="text-sm wrap-anywhere">{match.record.title}</span>
                <span className={NOTE}>{match.record.id} · {match.record.detail} · {matchReason(match)}</span>
                <span className="-ml-2.5 flex flex-wrap gap-1">
                  <Button type="button" variant="ghost" size="sm" disabled={sending} aria-label={`Use this task: ${match.record.title}`} onClick={() => onUse(match.record, project.key)}>Use this task</Button>
                  <Button asChild variant="ghost" size="sm">
                    <Link to={filedTaskPath(match.record.id, namesProject ? project.key : undefined)} target="_blank" rel="noreferrer" aria-label={`Read ${match.record.id} in a new tab`}>
                      Read it <ExternalLink aria-hidden />
                    </Link>
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </Group>

      <Group title="Stored evidence to include" note={evidence === null ? "Stored evidence could not be read. The task will say that none was linked."
        : evidence.length === 0 ? "No stored alert, finding or page shares your words."
          : "Matched by shared words. This does not show a cause."}>
        {evidence?.map((match) => (
          <label key={match.record.id} data-add-work-evidence={match.record.id} className={cn(ROW, "cursor-pointer hover:bg-muted")}>
            <Checkbox checked={kept(match)} disabled={sending} onChange={(event) => { const { checked } = event.target; setChanged((current) => new Map(current).set(match.record.id, checked)); }} />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm wrap-anywhere">{match.record.title}</span>
              {match.record.detail ? <span className={NOTE}>{match.record.detail}</span> : null}
              <span className={NOTE}>{matchReason(match)}</span>
            </span>
          </label>
        ))}
      </Group>

      <div className="sticky bottom-0 -mx-5 -mb-5 flex flex-col gap-2 border-t border-border bg-card px-5 py-4">
        {problem ? <p role="alert" className="text-sm text-error wrap-anywhere">{problem}</p> : null}
        <p className={NOTE}>Files one task in the {project.name} project, for investigation only. It gives no permission to change, publish or release anything.</p>
        <Button type="button" disabled={sending} onClick={() => onFile(product, project.key, (evidence ?? []).filter(kept))}>
          {sending ? "Filing…" : "File investigation"}
        </Button>
      </div>
    </>
  );
}
