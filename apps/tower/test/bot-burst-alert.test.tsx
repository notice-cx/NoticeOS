import type { BotAlertFacts } from "@noticeos/contract/bot-alert";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { AlertRow } from "@/components/AlertRow";
import { deriveAlertEvidence } from "@shared/alert-evidence";
import { translateAlert } from "@shared/alert-language";
import type { FlagRecord } from "@shared/asset-detail";
import { fireEvent, render, screen } from "./render";

const FIRED = "2026-07-14T06:00:00.000Z";
const NOW = Date.parse("2026-07-14T09:00:00Z");
const FACTS: BotAlertFacts = {
  from: "2026-07-13", to: "2026-07-13", bots: 160, visits: 360, peak: 160, others: 0, groups: [{ id: "device:chrome:1366x1366", name: "Chrome on a Mac" }],
  certainty: "high", why: "Nobody stayed to read.", counting: ["2026-07-13"], leftOut: [], people: false, canBePeople: false, ended: null,
};
const inputs = { ...FACTS, lastObservedAt: FIRED, evaluatedAt: FIRED };
const facts = { ruleId: "bot-burst", ruleInputs: inputs as Record<string, unknown> | null, metric: null, message: "The stored sentence." };

describe("the alert about many bot visits", () => {
  it("says what happened, how much of the day it was, how sure Notice is, and where to look", () => {
    const { headline, hint, evidence, page } = translateAlert(facts);
    expect(headline).toBe("A bot made 44% of the visits on Jul\u00a013 — 160 of 360");
    expect(hint).toMatch(/^Notice is very sure\. .*still counting Jul\u00a013/);
    expect(evidence).toEqual([{ polarity: "supporting", source: "Who", detail: "Chrome on a Mac. Nobody stayed to read.", at: null }]);
    expect(page?.place).toBe("/bot-detector");
    // A reading this version cannot take apart still shows its own words.
    expect(translateAlert({ ...facts, ruleInputs: { from: 1 } }).headline).toBe("The stored sentence.");
  });

  it("links to the site's Bot Detector page", () => {
    const flag = {
      id: 7, asset: "meadow.example", firedAt: FIRED, firstFiredAt: FIRED, occurrences: 1, severity: "warn", kind: "anomaly", ...facts,
      disposition: null, dispositionAt: null, dispositionNote: null, snoozeUntil: null, ackExpiry: null, resolvedAt: null, notifiedAt: null,
      correlatedChanges: [], liveness: { state: "live" }, verification: undefined,
    } as unknown as FlagRecord;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><AlertRow flag={flag} nowMs={NOW} assetId="meadow.example" /></MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /A bot made 44%/ }));
    expect(screen.getByRole("link", { name: "Open Bot Detector" }).getAttribute("href")).toBe("/assets/meadow.example/bot-detector");
  });

  it("is confirmed by the newest analysis, for as long as that is recent", () => {
    const evidence = (nowMs: number, lastObservedAt: string, ruleId = "bot-burst") => deriveAlertEvidence({
      asset: "meadow.example", ruleId, kind: "anomaly", severity: "warn", metric: null, firedAt: FIRED, ruleInputs: { ...inputs, lastObservedAt },
    }, nowMs).verification;
    // The analysis that raised it was made before the alert.
    const made = "2026-07-14T05:59:00.000Z";
    expect(evidence(NOW, made)).toMatchObject({ state: "confirmed", source: "Bot Detector", lastConfirmedAt: made });
    expect(evidence(NOW + 10 * 86_400_000, made)).toMatchObject({ state: "unverified", reason: "confirmation-stale" });
    // An old one that was published late is no recent look at the visits.
    expect(evidence(NOW, "2026-07-10T06:00:00.000Z")).toMatchObject({ state: "unverified", reason: "confirmation-stale" });
    expect(evidence(NOW, made, "hygiene-sitemap")).toMatchObject({ state: "unverified", reason: "no-check-after-onset" });
  });
});
