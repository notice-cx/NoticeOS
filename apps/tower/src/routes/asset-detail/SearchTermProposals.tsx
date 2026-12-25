import {
  acceptSearchTermsChange,
  declineSearchTermsChange,
  KEYWORD_IDEAS_REPORT_USD,
  keepSearchTermChange,
  searchTermCost,
  searchTermEnded,
  searchTermKey,
  searchTermOf,
  searchTermUntil,
  type PendingSearchTerms,
  type SearchTermChange,
} from "@noticeos/contract/search-terms";
import { useState } from "react";
import { changesetSlug, type FileOp, type JsonValue } from "@shared/changeset";
import { StateChip } from "@/components/StateChip";
import { Button } from "@/components/ui/button";
import { useStructuralSave } from "@/hooks/useConfigSave";
import { useConfigWritable } from "@/hooks/useConfigWritable";
import { useCanEditWorkspace } from "@/lib/browser-context";
import { formatCalendarDate, formatUsd } from "@/lib/format";

/** The builders name the settings document by its path; every op they make is a
 * file op. */
const fileOps = (change: SearchTermChange) => ({ ops: change.ops as FileOp[], undo: change.undo as FileOp[] });

const termCount = (count: number) => `${count} search ${count === 1 ? "term" : "terms"}`;

/**
 * The search terms agents have proposed for this asset, each with what
 * tracking it would cost. Accept adds the terms to the tracked list and
 * Decline adds nothing; either way the proposal is answered, with Undo.
 */
export function SearchTermProposals({ proposals, tracked, today }: {
  proposals: readonly PendingSearchTerms[];
  /** The asset's stored list; null when it tracks nothing yet. */
  tracked: readonly JsonValue[] | null;
  today: string;
}) {
  if (proposals.length === 0) return null;
  return (
    <ul className="m-0 flex list-none flex-col divide-y divide-border rounded-md border border-border p-0" aria-label="Proposed search terms">
      {proposals.map((proposal) => (
        <Proposal key={proposal.id} proposal={proposal} tracked={tracked} today={today} />
      ))}
    </ul>
  );
}

function Proposal({ proposal, tracked, today }: {
  proposal: PendingSearchTerms;
  tracked: readonly JsonValue[] | null;
  today: string;
}) {
  const save = useStructuralSave();
  const canEdit = useCanEditWorkspace();
  const { writable, reason } = useConfigWritable();
  const [saving, setSaving] = useState(false);
  const accepted = acceptSearchTermsChange(proposal, tracked, today);
  // Priced for what Accept would add now, not for a term tracked since.
  const cost = searchTermCost(accepted.ok ? accepted.change.added.length : proposal.terms.length);
  const already = new Set((tracked ?? []).filter((row) => !searchTermEnded(row, today)).map((row) => searchTermKey(searchTermOf(row) ?? "")));
  const first = accepted.ok && already.size === 0;
  const answer = async (change: SearchTermChange, label: string, slug: string) => {
    setSaving(true);
    try {
      await save({ ...fileOps(change), label, slug: changesetSlug(slug, proposal.asset) });
    } finally {
      setSaving(false);
    }
  };
  return (
    <li className="flex flex-col gap-3 p-4" data-search-term-proposal={proposal.id}>
      <div className="flex flex-wrap items-center gap-2">
        <StateChip tone="caution" label="Proposed" subject={`search-term-proposal:${proposal.id}`} />
        <span className="text-xs text-muted-foreground tabular-nums" data-proposal-cost>
          ≈ {formatUsd(cost.weeklyUsd, { cents: true })} a week · {formatUsd(cost.monthlyUsd, { cents: true })} a month
        </span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {proposal.until === undefined ? "No end date" : `Until ${formatCalendarDate(proposal.until)}`}
        </span>
      </div>
      {first ? (
        <p className="m-0 text-xs text-muted-foreground tabular-nums" data-proposal-first-term>
          The first tracked term also starts a monthly keyword ideas report, ≈ {formatUsd(KEYWORD_IDEAS_REPORT_USD, { cents: true })} a month.
        </p>
      ) : null}
      <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
        {proposal.terms.map((term) => (
          <li key={term} className="rounded border border-border px-2 py-1 text-sm">
            {term}
            {already.has(searchTermKey(term)) ? <span className="text-xs text-muted-foreground"> · Already tracked</span> : null}
          </li>
        ))}
      </ul>
      <p className="m-0 max-w-prose text-sm whitespace-pre-wrap text-muted-foreground">{proposal.reason}</p>
      {canEdit ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={!accepted.ok || !writable || saving}
            title={writable ? undefined : (reason ?? undefined)}
            onClick={() => {
              if (accepted.ok) void answer(accepted.change, `Tracking ${termCount(accepted.change.added.length)}`, "accept-search-terms");
            }}
          >
            Accept
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!writable || saving}
            title={writable ? undefined : (reason ?? undefined)}
            onClick={() => void answer(declineSearchTermsChange(proposal), `Declined ${termCount(proposal.terms.length)}`, "decline-search-terms")}
          >
            Decline
          </Button>
          {accepted.ok ? null : (
            <span className="text-xs text-warn" data-proposal-refusal>{accepted.detail}</span>
          )}
        </div>
      ) : null}
    </li>
  );
}

/** Keeps a term with an end date tracked after it: takes the date away. */
export function KeepSearchTerm({ asset, index, row, today, disabled }: {
  asset: string;
  /** The row's place in the stored list. */
  index: number;
  row: JsonValue;
  today: string;
  disabled: boolean;
}) {
  const save = useStructuralSave();
  const [saving, setSaving] = useState(false);
  const until = searchTermUntil(row);
  if (until === null) return null;
  const term = searchTermOf(row) ?? "";
  return (
    <span className="inline-flex items-center gap-2">
      {searchTermEnded(row, today) ? <StateChip tone="neutral" label="Ended" subject={`search-term:${asset}:${term}`} /> : null}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={disabled || saving}
        aria-label={`Keep tracking ${term}`}
        onClick={() => {
          setSaving(true);
          void save({ ...fileOps(keepSearchTermChange(asset, index, row)), label: `Tracking ${term} with no end date`, slug: changesetSlug("keep-search-term", asset) })
            .finally(() => setSaving(false));
        }}
      >
        Keep
      </Button>
    </span>
  );
}
