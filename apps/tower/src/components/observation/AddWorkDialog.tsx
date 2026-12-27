import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { Link, matchPath, useLocation, useNavigate } from "react-router-dom";
import { TASK_SERVICE_NOT_CONNECTED } from "@shared/tasks";
import { investigationOf, OBSERVATION_TEXT_MAX, resolveProduct, type ObservedProduct, type ProductChoice, type RecordMatch, type StoredRecord } from "@shared/observation";
import { ASSETS_ROUTE } from "@/components/nav-items";
import { filedTaskPath } from "@/components/TaskComposer";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { Sheet } from "@/components/ui/sheet";
import { useInvestigationProject } from "@/hooks/useInvestigationProject";
import { useCreateTask } from "@/hooks/useTasks";
import { useWall } from "@/hooks/useWall";
import { useWork } from "@/hooks/useWork";
import { ApiError, type NewTask } from "@/lib/api";
import { useOwnerToast } from "@/lib/browser-context";
import { newObservationDraft, useObservationDraft } from "@/lib/observation-draft";
import { productsToMatch } from "@/lib/observation-records";
import { findingEvidenceUrl } from "@/lib/task-handoff";
import { cn } from "@/lib/utils";
import { Blocked, Review } from "./Review";

export interface AddWorkDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** The last outcome stays on screen until the person closes it, so there is one
 * at a time: the next takes its place. */
const OUTCOME = { id: "add-work", duration: Infinity, closeButton: true,
  classNames: { actionButton: "max-sm:h-11! max-sm:px-3.5!", closeButton: "max-sm:before:absolute max-sm:before:-inset-3 max-sm:before:content-['']" } };

/** Whether Ntasks may hold the task although no answer said so. */
function mayBeSaved(error: unknown): boolean {
  return !(error instanceof ApiError) || (error.status >= 500 && error.status !== 501 && error.code !== TASK_SERVICE_NOT_CONNECTED);
}

function failureText(error: unknown): string {
  return error instanceof ApiError ? error.message
    : "No answer arrived, so the task may already be saved. Send it again unchanged; Ntasks saves it only once.";
}

/** The product whose page is on screen, or null. */
function productHere(pathname: string): string | null {
  return matchPath(`${ASSETS_ROUTE}/:id/*`, pathname)?.params.id ?? null;
}

/**
 * Add work: a person's own words, then the product, open tasks and stored
 * evidence they match, then one task. The product and the evidence are
 * settled when the person asks to see them and do not change under their
 * hands; nothing is sent before they press File investigation.
 */
export function AddWorkDialog({ open, onOpenChange }: AddWorkDialogProps) {
  const titleId = useId(), textId = useId();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const client = useQueryClient();
  const toast = useOwnerToast();
  const { draft, save } = useObservationDraft();
  const [review, setReview] = useState<{ products: ObservedProduct[]; choice: ProductChoice } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const shown = useRef(open);
  shown.current = open;
  const wall = useWall();
  const work = useWork({ enabled: open });
  const { project, namesProject, retry } = useInvestigationProject(null);
  const createTask = useCreateTask();
  const reading = (!wall.data && wall.isPending) || work.isPending;
  const ready = !reading && draft.text.trim() !== "" && Boolean(wall.data?.assets.length);

  function close() {
    onOpenChange(false);
    setReview(null);
    setProblem(null);
  }

  function showReview() {
    if (!ready || !wall.data) return;
    const products = productsToMatch(wall.data, work.data, Date.now());
    setProblem(null);
    setReview({ products, choice: resolveProduct(draft.text, products, productHere(pathname)) });
  }

  /** One request at a time, and the same one until its answer is known. */
  async function send(input: NewTask) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setProblem(null);
    const request = { ...draft, sent: input };
    // Kept before it is sent: a reload during the request must not lose it.
    save(request);
    try {
      const created = await createTask.mutateAsync({ ...input, idempotencyKey: request.key });
      save(newObservationDraft());
      if (shown.current) close();
      toast.success(`Filed ${created.id}`, {
        ...OUTCOME, description: input.title,
        action: { label: "Open task", onClick: () => navigate(filedTaskPath(created.id, namesProject ? created.project : undefined)) },
      });
    } catch (error) {
      // Refused, so nothing is under the key: the words can change again.
      if (!mayBeSaved(error)) save(newObservationDraft(request.text));
      else setReview(null);
      setProblem(failureText(error));
      if (!shown.current) toast.error("Not filed yet", { ...OUTCOME, description: "Open Add work to see why. What you wrote is kept." });
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  function file(product: ObservedProduct, key: string, evidence: readonly RecordMatch[]) {
    void send({ project: key, ...investigationOf(draft.text, { id: product.id, name: product.name, url: findingEvidenceUrl(product.id) }, evidence) });
  }

  /** The words again, as a new task. The open tasks are read afresh, because
   * the first one may be among them. */
  function startOver() {
    void client.resetQueries({ queryKey: ["tasks"] });
    save(newObservationDraft(draft.text));
    setProblem(null);
  }

  function useExisting(task: StoredRecord, key: string) {
    save(newObservationDraft());
    close();
    toast.success(`Using ${task.id}`, {
      ...OUTCOME, description: `${task.title}. Nothing new was filed.`,
      action: { label: "Open task", onClick: () => navigate(filedTaskPath(task.id, namesProject ? key : undefined)) },
    });
  }

  if (!open) return null;

  const header = <h2 id={titleId} className="text-base font-semibold">Add work</h2>;
  return (
    <Sheet labelledBy={titleId} header={header} onClose={close} data={{ "data-add-work-dialog": "" }} className="md:max-w-[480px]">
      {draft.sent && !(sending && review) ? (
        <Unanswered title={draft.sent.title} problem={problem} sending={sending} onSend={() => void send(draft.sent!)} onDiscard={startOver} />
      ) : review ? (
        <Review text={draft.text} products={review.products} choice={review.choice} problem={problem} sending={sending}
          onEdit={() => { setReview(null); setProblem(null); }} onFile={file} onUse={useExisting} onLeave={close} />
      ) : (
        <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); showReview(); }}>
          {project.state === "blocked" ? <Blocked {...project} onRetry={retry} onLeave={close} /> : null}
          <div className="flex flex-col gap-1.5">
            <label htmlFor={textId} className="text-sm font-medium">Describe an idea or a problem in your own words</label>
            <textarea id={textId} data-autofocus rows={6} maxLength={OBSERVATION_TEXT_MAX} value={draft.text}
              aria-describedby={`${textId}-hint`} placeholder="Checkout feels slower on phones since Monday"
              className={cn(fieldClass, "w-full resize-y text-sm")}
              onChange={(event) => save({ ...draft, text: event.target.value })}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
                event.preventDefault();
                showReview();
              }} />
            <p id={`${textId}-hint`} className="text-xs text-muted-foreground">
              Next you see the product, stored evidence and open tasks that share your words. Nothing is sent until you file it.
              {draft.text.length > OBSERVATION_TEXT_MAX - 300 ? ` ${OBSERVATION_TEXT_MAX - draft.text.length} characters left.` : null}
            </p>
          </div>
          {problem ? <p role="alert" className="text-sm text-error wrap-anywhere">{problem}</p> : null}
          {wall.data?.assets.length === 0 ? (
            <p className="text-sm">No products yet. <Link to={`${ASSETS_ROUTE}/new`} onClick={close} className="font-medium underline underline-offset-4">Add a product</Link> first; what you write is kept.</p>
          ) : null}
          {!wall.data && wall.isError ? <Blocked reason="Notice could not read your products." to={null} onRetry={() => void wall.refetch()} onLeave={close} /> : null}
          <Button type="submit" disabled={!ready} className="self-end">
            {reading ? "Reading products…" : "Continue"}
          </Button>
        </form>
      )}
    </Sheet>
  );
}

/** A request whose answer never came. Only the same request can go again, so
 * the words are not editable until the person gives it up. */
function Unanswered({ title, problem, sending, onSend, onDiscard }: {
  title: string; problem: string | null; sending: boolean; onSend: () => void; onDiscard: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <section className="flex flex-col gap-4" data-add-work-unanswered>
      <h3 ref={heading} tabIndex={-1} className="text-sm font-medium wrap-anywhere outline-none">{title}</h3>
      {sending ? <p role="status" className="text-sm text-muted-foreground">Filing…</p>
        : <p role="alert" className="text-sm">{problem ?? "Ntasks has not confirmed this task. It may already be saved. Send it again unchanged; Ntasks saves it only once."}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" disabled={sending} onClick={onDiscard}>Edit it as a new task</Button>
        <Button type="button" disabled={sending} onClick={onSend}>Send again</Button>
      </div>
      {sending ? null : <p className="text-xs text-muted-foreground">Editing starts a separate task. If the first one was saved, look for it under open tasks before you file again.</p>}
    </section>
  );
}
