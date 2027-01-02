import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter } from "react-router-dom";
import { Toaster, toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyBotCorrections, botAnswer as seenAnswer, type BotMark, type BotReport } from "@noticeos/contract/bot-detector";
import type { AssetDetailPayload } from "@shared/asset-detail";
import type { AssetDetailFor } from "@shared/asset-detail-views";
import { botAnswerKey, botCode, botCorrections, botDecisionKey, botMarkNote, readBotSeries, writeBotSeries } from "@noticeos/contract/bot-corrections";
import { readBotAnswer, readBotDays } from "@shared/bot-detector";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { formatSeriesDate } from "@/lib/format";
import { BotAnswerLine } from "@/routes/asset-detail/BotAnswerLine";
import { BotDetectorTab } from "@/routes/asset-detail/BotDetectorTab";
import { Reply } from "@/routes/asset-detail/BotReply";
import { GroupRow } from "@/routes/asset-detail/BotRows";
import { SessionsPanel } from "@/routes/asset-detail/PeopleOnly";
import { peopleOnlyPath } from "@/routes/asset-detail/bot-figures";
import { exampleBotReport, exampleDays, exampleSite, exampleVisitors, type ExampleVisitor, type ExampleVisits } from "../../../scripts/demo-bot-visits.mts";
import { everyTabPayload } from "./asset-detail-fixture";

const END = "2026-07-04";
const NOW = Date.parse("2026-07-05T14:00:00Z");
const ID = "11111111-1111-4111-8111-111111111111";
const report = (over: Partial<ExampleVisits> = {}) => exampleBotReport({ ...exampleSite(END), ...over });
const site = report();
const failed: BotReport = {
  ...site, state: "failed", window: null, days: [], groups: [], crowds: [], notes: [],
  detail: "Bot Detector stopped with an error, so Notice does not know whether bots came.", missing: ["Notice tries again with the next analysis."],
};
const burst = site.groups.find((group) => group.technical.screens.some((screen) => screen.startsWith("1366x1366")))!;
const unclear = site.groups.find((group) => group.verdict === "unclear")!;
const crowd = site.crowds.find((entry) => entry.verdict === "people")!;

const runtimes: ReturnType<typeof createBrowserRuntime>[] = [];
beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(NOW); });
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.retire();
  toast.dismiss();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

function detail(from: BotReport | null, over: Partial<AssetDetailPayload> = {}): AssetDetailFor<"bot-detector"> {
  const decisions = over.decisions ?? [];
  return {
    ...everyTabPayload(), decisions, handoffTasks: [], ...over,
    botReading: from && { id: "insight:shown", analyzedAt: "2026-07-05T09:00:00.000Z", report: from },
  } as unknown as AssetDetailFor<"bot-detector">;
}

const frame = () => new Promise((done) => { requestAnimationFrame(done); });

/** The tab in a workspace whose server answers every write with `status`. */
function open(data: AssetDetailFor<"bot-detector">, { role = "owner", status = 200, refusal = {}, next = data }: {
  role?: "owner" | "viewer"; status?: number; refusal?: object;
  /** What the server sends when the page reads it again. */
  next?: AssetDetailFor<"bot-detector">;
} = {}) {
  const reads: Record<string, unknown> = {
    "/api/tasks/capabilities": { live: true, writable: true, projectSelection: true, operations: ["create"], reason: null },
    "/api/tasks/projects": { projects: [{ projectId: ID, logicalKey: "meadow.example", displayName: "Meadow Board", prefix: "med", deploys: false, disabled: false, websiteUrl: null, icon: null, darkIcon: null }] },
    "/api/tasks/service": { connected: true, origin: "https://ntasks.example.com", projects: [], required: true },
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => (init?.method ?? "GET") === "GET"
    ? Response.json(reads[new URL(String(url), window.location.origin).pathname] ?? {}) : frame().then(() => Response.json(refusal, { status })));
  const runtime = createBrowserRuntime<(keepalive: boolean) => Promise<void>>(
    { mode: "hosted", principalId: ID, sessionId: ID, workspaceId: ID, clientGeneration: 1 },
    { origin: window.location.origin, fetch, storage: window.localStorage, sendAnswer: async () => {} },
  );
  runtimes.push(runtime);
  const reading = vi.fn(async () => next);
  const queryKey = ["asset-detail", data.asset.id, "bot-detector"];
  let shown: unknown;
  const Page = () => {
    const { data: read } = useQuery({ queryKey, queryFn: reading, initialData: data, staleTime: Infinity });
    useEffect(() => { shown = read; }, [read]);
    return <BotDetectorTab data={read} nowMs={NOW} />;
  };
  const view = render(
    <BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Workspace", workspaceRole: role }}>
      <QueryClientProvider client={runtime.queries}>
        <MemoryRouter><Page /></MemoryRouter>
        <Toaster />
      </QueryClientProvider>
    </BrowserRuntimeProvider>,
  );
  const writes = () => fetch.mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET")
    .map(([url, init]) => ({ url: String(url), method: init!.method, body: JSON.parse(String(init!.body)) as unknown }));
  /** The page reads something newer by itself. */
  const read = async (newer: AssetDetailFor<"bot-detector">) => {
    act(() => { runtime.queries.setQueryData(queryKey, newer); });
    await waitFor(() => expect(shown).toBe(runtime.queries.getQueryData(queryKey)));
  };
  return { ...view, writes, reading, read };
}

const answer = () => document.getElementById("bot-answer")!.textContent!;
const row = (name: string) => document.querySelector<HTMLElement>(`[data-bot-row="${name}"]`)!;
const figure = (part: string) => document.querySelector(`[data-bot-figure="${part}"]`)!.textContent!;
const press = (name: string | RegExp, within_: HTMLElement = document.body) => fireEvent.click(within(within_).getByRole("button", { name }));
const count = (text: string) => Number(/([\d,]+)/.exec(text.replace(/^\D+/, ""))![1]!.replaceAll(",", ""));

describe("each state has its own answer", () => {
  it.each([
    ["no analysis yet", null, /Nothing to check yet/, /has not analyzed any/],
    ["too few visits", exampleBotReport({ days: exampleDays(END, 45, 2), visitors: [] }), /Too few visits to tell/, /Notice needs 100/],
    ["no device data", report({ devicesFrom: "2027-01-01", visitors: [] }), /Not known yet/, /has not described the devices/],
    ["a failed check", failed, /^The last check for bots failed$/, /stopped with an error, so Notice does not know whether bots came\. Notice tries again with the next analysis\./],
    ["no bots", report({ visitors: [], crowds: [] }), /No bots found|No clear bots found/, /look like people\. Notice cannot tell for the other [\d,]+, so bots could still be among them/],
  ])("%s", (_name, from, headline, text) => {
    open(detail(from));
    expect(answer()).toMatch(headline);
    expect(document.body.textContent).toMatch(text);
    expect(screen.queryByRole("button", { name: /^Fix this/ })).toBeNull();
    // Only a site that was checked has figures: the others would show zero bots.
    expect(document.querySelectorAll("[data-bot-figure]")).toHaveLength(headline.source.startsWith("No bots") ? 4 : 0);
  });

  it("never shows none or a share of nothing beside bots that were found", () => {
    const only = report({ crowds: [], visitors: exampleVisitors(END, 1400).slice(0, 1).map((visitor) => ({ ...visitor, visits: (date) => (date > "2026-07-01" ? 800 : 0) })) });
    for (const day of only.days.slice(-3)) day.truncated = true;
    open(detail(only));
    expect(answer()).toBe("At least 2,400 visits look automated");
    expect(figure("bots")).toContain("None on these days");
    expect(figure("bots")).toContain("The 2,400 above came on days that are in none of these four numbers.");
    expect(document.querySelector("[data-bot-detector]")!.textContent).not.toMatch(/\b0%|None found/);
    expect(document.querySelector("[data-bot-gaps]")).toHaveTextContent("Jul 2 to Jul 4 are left out");
    // It is there now, so it is not among those seen earlier.
    expect(document.querySelector("[data-bot-section='Seen earlier']")).toBeNull();
  });

  it("says that there is nothing to do when most groups are unclear, and leads to them", () => {
    const unsure = structuredClone(site);
    for (const group of unsure.groups) Object.assign(group, { verdict: "unclear", certainty: null, leaning: "bot" });
    for (const day of unsure.days) { day.unclear = day.unclear === null ? null : day.unclear + (day.bots ?? 0); day.bots = day.bots === null ? null : 0; }
    open(detail(unsure));
    expect(answer()).toBe("No clear bots found");
    expect(document.querySelector("[data-bot-advice]")).toHaveTextContent(`Nothing to do. ${unsure.groups.length} groups of visits look odd. If you know who they are, tell Notice, and the numbers follow your answer.`);
    press("Show them");
    expect(document.activeElement!.closest("[data-bot-section]")).toHaveAttribute("data-bot-section", "Odd, but unclear");
  });

  it("never says that there is nothing to do while most visits are odd", () => {
    const odd = report({ crowds: [], visitors: [{ ...exampleVisitors(END, 1400)[3]!, visits: () => 2000 }, { ...exampleVisitors(END, 1400)[4]!, visits: () => 40 }] });
    open(detail(odd));
    expect(answer()).toBe("Most visits look odd, and Notice cannot tell who made them");
    expect(document.querySelector("[data-bot-advice]")).toHaveTextContent(
      `Read these visit numbers with care. 2 groups of visits look odd, and the largest is "${odd.groups[0]!.name}" with 56,000 visits. If you know who they are, tell Notice, and the numbers follow your answer.`);
    expect(document.body.textContent).not.toContain("Nothing to do");
    press("See the 2 odd groups");
    expect(document.activeElement!.closest("[data-bot-section]")).toHaveAttribute("data-bot-section", "Odd, but unclear");
    // The answer is the person's to give, and everything follows it.
    press(`This is a bot: ${odd.groups[0]!.name}`);
    expect(answer()).toMatch(/^At least \d+% of visits look automated$/);
  });

  it("names the largest odd group, with what stands out about one larger than all known visitors", () => {
    const wave = { ...exampleVisitors(END, 1400)[2]!, versions: [118, 124, 130, 136, 142, 148].map((version) => `${version}.0.0.0`), visits: () => 150, engaged: 0.01, pagesPerVisit: 1, seconds: 0.2 };
    const from = report({ crowds: [], notChecked: 0.9, visitors: [wave] });
    open(detail(from));
    expect(answer()).toBe("4,200 visits look odd, and Notice cannot tell who made them");
    expect(document.querySelector("[data-bot-advice]")).toHaveTextContent(
      `Read these visit numbers with care. One group of visits looks odd: "${from.groups[0]!.name}" with 4,200 visits. Almost nobody stayed to read. If you know who it is, tell Notice`);
    expect(document.body.textContent).not.toMatch(/No (?:clear )?bots found|None found|Nothing to do/);
    // Its sentence and an answer are about all days of the report, and the row
    // about those shown.
    const own = row(from.groups[0]!.name);
    expect(own).toHaveTextContent(/It made 5,250 visits.*Every day, 150 visitsMostly.*An answer also counts for 1,050 visits on other days, May 31 to Jun 6\./);
    expect(within(own).getByRole("button", { name: /^These are real people/ })).toHaveAccessibleDescription("An answer also counts for 1,050 visits on other days, May 31 to Jun 6.");
    press(/^This is a bot/, own);
    expect(row(from.groups[0]!.name)).toHaveTextContent(/Every day, 150 visits\. 1,050 visits came on other days/);
    expect(document.querySelector("[data-bot-answer-also]")).toBeNull();
  });

  it("counts of a busy time without people only the visits that look odd", () => {
    const empty = structuredClone(site);
    empty.groups = [];
    empty.crowds = [{ ...crowd, verdict: "unclear", certainty: null, leaning: null, why: "Almost none of them stayed. Notice cannot tell who they were.", visits: 60_000,
      days: [{ date: "2026-06-15", extra: 20_000, unclear: 19_000 }, { date: "2026-06-16", extra: 20_000, unclear: 18_000 }] }];
    for (const day of empty.days) Object.assign(day, { bots: day.bots === null ? null : 0, unclear: day.unclear === null ? null : 0 });
    for (const { date, unclear: odd } of empty.crowds[0]!.days) Object.assign(empty.days.find((day) => day.date === date)!, { visits: 60_000, unclear: odd });
    open(detail(empty));
    expect(document.querySelector("[data-bot-advice]")).toHaveTextContent(`"${crowd.title}" with 37,000 visits.`);
    expect(row(crowd.title)).toHaveTextContent(/37,000 of the 60,000 look odd/);
    const mark = row(crowd.title).querySelector("[data-certainty]")!;
    expect(mark.textContent).toBe("How sure: Unclear");
  });

  it("shows both sides of a group it cannot tell, and no leaning as a verdict", () => {
    open(detail(site));
    const maybe = site.groups.find((group) => group.verdict === "unclear" && group.leaning === "bot")!;
    expect(row(maybe.name).closest("[data-bot-section]")).toHaveTextContent("None of these visits is counted as a bot");
    expect(row(maybe.name).querySelector("[data-bot-sides]")).toHaveTextContent(`Could be a bot: ${maybe.couldBeBot!} Could be people: ${maybe.couldBePeople!}`.replace(" Could be people", "Could be people"));
    const mark = row(maybe.name).querySelector("[data-certainty]")!;
    expect(mark).toHaveAttribute("data-certainty", "none");
    expect(mark).toHaveTextContent("How sure: Unclear, maybe a bot");
  });

  it("explains what it cannot tell only where there are such visits", () => {
    open(detail(report({ notChecked: 0, visitors: [], crowds: [] })));
    for (const part of ["notChecked", "unclear"]) {
      expect(count(figure(part))).toBe(0);
      expect(figure(part)).not.toContain("Notice cannot tell");
    }
  });

  it("puts every visit in one of four numbers that add up, as their bar does", () => {
    open(detail(site));
    const { parts } = readBotAnswer(site, [])!;
    const all = ["people", "notChecked", "unclear", "bots"] as const;
    expect(all.map((part) => count(figure(part)))).toEqual(all.map((part) => parts![part]));
    expect(all.reduce((sum, part) => sum + count(figure(part)), 0)).toBe(parts!.visits);
    const percent = (part: (typeof all)[number]) => (parts![part] * 100) / parts!.visits;
    expect(all.map((part) => Number(/([\d.]+)%/.exec(figure(part))![1]))).toEqual([...all.slice(0, 3).map((part) => Math.round(percent(part))), Math.floor(percent("bots") * 10) / 10]);
    expect(document.body.textContent).not.toMatch(/up to [\d,]+/i);
    expect(screen.getByLabelText(/^Visits a day on Meadow Board, split into “Look like people”, “No device details”, “Odd, but unclear”, “Likely bots”/)).toBeInTheDocument();
  });

  it("tells at the top about one bot, and on the chart also about the others of that day", async () => {
    const { container } = open(detail(site));
    expect(container.querySelector("[data-surface-hero]")).toHaveTextContent(/On Jun 29, one bot made 980 of that day's 2,448 visits, .*Almost gone:/);
    expect(container.querySelector("[data-surface-hero]")).not.toHaveTextContent("Other bots");
    const chart = container.querySelector<HTMLElement>('[data-bot-section="Visits a day"]')!;
    expect(chart).toHaveTextContent(/Jun 29: One bot made 980 .* Other bots made 22 that day\./);
    fireEvent.click(within(chart).getByText("View data"));
    expect(await within(chart).findByRole("table")).toHaveTextContent(/On Jun 29, one bot made 980 .* Other bots made 22 that day\./);
  });

  it("draws likely bots in one colour, in the large bar and on every day of the small chart", () => {
    const { container } = open(detail(site));
    const ink = (mark: Element) => [...mark.classList].filter((name) => name.startsWith("text-"));
    const days = [...container.querySelectorAll("[data-bar-strip] [data-bar] > span")];
    expect(days).toHaveLength(28);
    expect(new Set(days.map((day) => ink(day).join()))).toEqual(new Set([ink(container.querySelector('[data-part="bots"]')!).join()]));
  });

  it("keeps one period and one bot on the first screen, and tells of an earlier one below", () => {
    const left = report({ crowds: [], visitors: [
      { ...exampleVisitors(END, 1400)[1]!, visits: (date) => (date < "2026-06-24" ? 900 : 0) },
      { ...exampleVisitors(END, 1400)[0]!, visits: (date) => (date === "2026-06-10" ? 800 : 60), page: (index, date) => `/recipes/${date}-${index}` },
    ] });
    const gone = left.groups.find((group) => group.status.state === "gone")!;
    open(detail(left));
    const opening = document.querySelector("[data-surface-hero]")!;
    expect(opening.textContent).toContain("Jun 24 to Jul 4");
    expect(opening.textContent).not.toContain(gone.name);
    expect(opening.textContent).not.toMatch(/on Jun (?:1\d|2[0-3])\b/);
    expect(within(document.querySelector<HTMLElement>("[data-bot-section='Seen earlier']")!).getByRole("heading", { name: gone.name })).toBeInTheDocument();
    expect(screen.getByText(/^The numbers at the top start on Jun 24\./)).toBeInTheDocument();
  });
});

describe("a person's correction", () => {
  const key = (id: string) => botAnswerKey(id, "insight:shown");

  it("follows the press in the row, the numbers and the actions, and Undo brings all of it back", async () => {
    const { writes } = open(detail(site));
    const before = { bots: figure("bots"), headline: answer() };
    // In the row, without opening it.
    press(`These are real people: ${burst.name}`);

    expect(within(row(burst.name)).getByText("Marked as real people")).toBeInTheDocument();
    // The pressed button is gone, and the keyboard stays with the row.
    expect(screen.getByRole("button", { name: `Undo the answer about ${burst.name}` })).toHaveFocus();
    expect(count(figure("bots"))).toBeLessThan(count(before.bots));
    expect(screen.queryByRole("button", { name: `Fix this: ${burst.name}` })).toBeNull();
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ method: "POST", body: { kind: "finding", key: key(burst.id), status: "dismissed", report: "insight:shown" } });
    expect(writes()[0]!.url).toContain("/api/assets/meadow.example/");

    press(`Undo the answer about ${burst.name}`);
    expect(screen.getByRole("button", { name: `These are real people: ${burst.name}` })).toHaveFocus();
    expect(figure("bots")).toBe(before.bots);
    expect(answer()).toBe(before.headline);
    expect(screen.getByRole("button", { name: `Fix this: ${burst.name}` })).toBeInTheDocument();
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toMatchObject({ method: "DELETE", body: { kind: "finding", key: key(burst.id) } });
  });

  it("can call an unclear group or a busy day a bot", async () => {
    const { writes } = open(detail(site));
    const before = count(figure("bots"));
    press(`This is a bot: ${unclear.name}`);
    const withGroup = count(figure("bots"));
    expect(withGroup).toBeGreaterThan(before);
    press(`This is a bot: ${crowd.title}`);
    expect(count(figure("bots"))).toBeGreaterThan(withGroup);
    await waitFor(() => expect(writes()).toHaveLength(2));
  });

  it("keeps an answered row in its place until the page is opened again, and then under what the person said", () => {
    const sections = (name: string) => row(name).closest("[data-bot-section]")!.getAttribute("data-bot-section");
    const { unmount } = open(detail(site));
    press(`These are real people: ${burst.name}`);
    press(`This is a bot: ${crowd.title}`);
    expect([sections(burst.name), sections(crowd.title)]).toEqual(["Likely bots", "Unusual, but people"]);
    // The opening follows at once: it is about the day that the small chart marks.
    const hero = document.querySelector("[data-surface-hero]")!.textContent!;
    expect(hero).not.toContain("Jun 29");
    expect(hero).toContain("marked as a bot");
    unmount();

    const at = "2026-07-04T10:00:00.000Z";
    open(detail(site, { decisions: [
      { kind: "finding", key: key(burst.id), status: "dismissed", decidedAt: at, updatedAt: at },
      { kind: "finding", key: key(crowd.id), status: "marked", decidedAt: at, updatedAt: at },
    ] }));
    expect([sections(burst.name), sections(crowd.title)]).toEqual(["Unusual, but people", "Likely bots"]);
    expect(screen.getByRole("button", { name: `Undo the answer about ${burst.name}` })).toBeInTheDocument();
  });

  it("keeps the row of a group whose answer moves the first day of the numbers past it", () => {
    const odd = { ...exampleVisitors(END, 1400)[3]!, visits: (date: string) => (date > "2026-06-10" && date < "2026-06-21" ? 1500 : 0) };
    const gone = report({ crowds: [], visitors: [odd] });
    const [group] = gone.groups;
    expect(group).toMatchObject({ verdict: "unclear", lastSeen: "2026-06-20" });
    open(detail(gone));
    const headline = () => document.querySelector("[data-surface-hero]")!.textContent!;
    expect(headline()).toContain("Jun 7 to Jul 4");
    press(`This is a bot: ${group!.name}`);
    expect(headline()).toContain("Jun 21 to Jul 4");
    expect(row(group!.name)).toHaveTextContent(/15,000.*On 10 of 28 days/);
    press(`Undo the answer about ${group!.name}`);
    expect(headline()).toContain("Jun 7 to Jul 4");
    expect(screen.getByRole("button", { name: `This is a bot: ${group!.name}` })).toBeInTheDocument();
  });

  it("never folds an earlier answer away, so it can be taken back", () => {
    const at = "2026-07-04T10:00:00.000Z";
    const busy = structuredClone(site);
    // Larger than the answered group, which alone would be behind "3 more".
    for (const index of [1, 2, 3, 4]) busy.crowds.push({ ...structuredClone(crowd), id: `${crowd.id}:${index}`, title: `Busy day ${index}` });
    open(detail(busy, { decisions: [{ kind: "finding", key: key(burst.id), status: "dismissed", decidedAt: at, updatedAt: at }] }));
    expect(screen.getByText(/^3 more$/)).toBeInTheDocument();
    press(`Undo the answer about ${burst.name}`);
    // It stays where the person pressed.
    expect(screen.getByRole("button", { name: `These are real people: ${burst.name}` })).toHaveFocus();
  });

  it("takes the answer back when it could not be saved", async () => {
    open(detail(site), { status: 500 });
    const before = figure("bots");
    press(`This is a bot: ${unclear.name}`);
    expect(figure("bots")).not.toBe(before);
    await waitFor(() => expect(figure("bots")).toBe(before));
    expect(screen.getByRole("button", { name: `This is a bot: ${unclear.name}` })).toBeInTheDocument();
  });

  describe("when the newest report no longer shows what the person saw", () => {
    const newest = (over: Partial<BotReport>) => ({ ...detail({ ...site, ...over }), botReading: { id: "insight:newest", analyzedAt: "2026-07-06T09:00:00.000Z", report: { ...site, ...over } } });
    const messages = () => [...document.querySelectorAll("[data-sonner-toast]")].filter((entry) => entry.getAttribute("data-removed") !== "true");
    const frames = () => new Promise((done) => { setTimeout(done, 60); });
    const refuse = (reason: string) => ({ status: 409, refusal: { error: "bot_answer_outdated", reason, message: `The server's words for ${reason}. Reload the page.` } });

    it("takes the answer back, says why, shows the newest report, and saves the next answer with that one", async () => {
      const people = { ...burst, verdict: "people" as const, certainty: null };
      const { writes, reading } = open(detail(site), { ...refuse("changed"), next: newest({ groups: site.groups.map((group) => (group.id === burst.id ? people : group)) }) });
      press(`These are real people: ${burst.name}`);
      expect(await screen.findByText("Your answer was not saved: these visits look different in the newest report. Look at them again, and then answer.")).toBeInTheDocument();
      await waitFor(() => expect(row(burst.name).closest("[data-bot-section]")).toHaveAttribute("data-bot-section", "Unusual, but people"));
      expect(reading).toHaveBeenCalledTimes(1);
      expect(document.querySelector("[data-bot-answered]")).toBeNull();
      // Undo went with the answer, and the keyboard is still in the row.
      expect(document.activeElement!.closest("[data-bot-row]")).toBe(row(burst.name));
      // It stays, also when the answer came while an earlier message was closing.
      await frames();
      expect(messages()).toHaveLength(1);
      const [first] = messages();
      press(`This is a bot: ${burst.name}`);
      await waitFor(() => expect(writes()).toHaveLength(2));
      // The first message gives way to the second one, which then stays.
      const isSecondAlone = () => { expect(messages()).toHaveLength(1); expect(messages()[0]).not.toBe(first); };
      await waitFor(isSecondAlone);
      await frames();
      isSecondAlone();
      expect(writes().map(({ body }) => (body as { report: string }).report)).toEqual(["insight:shown", "insight:newest"]);
    });

    it("keeps the row in view that the person has to look at again, also among larger ones", async () => {
      const phone = site.groups.find((group) => group.id.endsWith("many-systems"))!;
      const odd = { ...phone, verdict: "unclear" as const, certainty: null };
      open(detail(site), { ...refuse("changed"), next: newest({ groups: site.groups.map((group) => (group.id === phone.id ? odd : group)) }) });
      press(`These are real people: ${phone.name}`);
      await waitFor(() => expect(row(phone.name)?.closest("[data-bot-section]")).toHaveAttribute("data-bot-section", "Odd, but unclear"));
      expect(document.activeElement!.closest("[data-bot-row]")).toBe(row(phone.name));
    });

    it("leads back to the answer when the visits are not there any more", async () => {
      open(detail(site), { ...refuse("gone"), next: newest({ groups: site.groups.filter((group) => group.id !== burst.id) }) });
      press(`These are real people: ${burst.name}`);
      expect(await screen.findByText("Your answer was not saved: the newest report does not have these visits any more.")).toBeInTheDocument();
      await waitFor(() => expect(row(burst.name)).toBeNull());
      expect(document.getElementById("bot-answer")).toHaveFocus();
    });

    it("says so when the newest check failed, and leads to what the page says then", async () => {
      open(detail(site), { ...refuse("check-failed"), next: { ...detail(failed), decisions: [] } });
      press(`These are real people: ${burst.name}`);
      expect(await screen.findByText(/^Your answer was not saved: the newest check for bots failed, .* Answer again after the next check\.$/)).toBeInTheDocument();
      await waitFor(() => expect(answer()).toBe("The last check for bots failed"));
      await waitFor(() => expect(document.getElementById("bot-answer")).toHaveFocus());
    });

    it("uses the server's sentence for a reason it does not know", async () => {
      open(detail(site), refuse("something-new"));
      press(`These are real people: ${burst.name}`);
      expect(await screen.findByText("The server's words for something-new. Reload the page.")).toBeInTheDocument();
    });
  });

  it("keeps an answer that covers only some of the visits, says which not, and takes a new one for all", async () => {
    const daily = site.groups.find((group) => group.technical.screens.some((entry) => entry.startsWith("1280x1200")))!;
    const at = "2026-06-20T10:00:00.000Z";
    const note = botMarkNote({ from: daily.firstSeen, to: "2026-06-20", busiest: 60, engaged: 0.9, version: null, spread: null });
    const decisions = [{ kind: "finding" as const, key: key(daily.id), status: "dismissed" as const, decidedAt: at, updatedAt: at, note }];
    const { writes } = open(detail(site, { decisions: decisions as never }));
    const later = applyBotCorrections(site, botCorrections(decisions)).groups.find((group) => group.id === daily.id)!.outdatedCorrection!.visits;
    expect(later).toBeGreaterThan(500);
    expect(document.querySelector("[data-bot-answer-outdated]")).toHaveTextContent(
      `Marked as real people on Jun 20. It does not cover ${later} visits, the first on Jun 21: they can be others than the visits you saw, so they count as unclear. A new answer covers them too.`);
    expect(screen.getByRole("button", { name: `Undo the answer about ${daily.name}` })).toBeInTheDocument();
    const before = count(figure("unclear"));
    press(`These are real people: ${daily.name}`);
    expect(count(figure("unclear"))).toBe(before - later);
    expect(within(row(daily.name)).getByText(/The numbers on this page follow this answer/)).toBeInTheDocument();
    await waitFor(() => expect(writes()).toMatchObject([{ method: "POST", body: { key: key(daily.id), status: "dismissed" } }]));
  });

  it("finds and takes back an answer that was given under an earlier id", async () => {
    // The person answered when the same device was odd in another way.
    const earlier = `${burst.id}:old-version`;
    const at = "2026-07-04T10:00:00.000Z";
    const note = botMarkNote({ from: "2026-06-01", to: END, busiest: 900, engaged: null, version: null, spread: null, kinds: burst.kinds });
    const { writes } = open(detail(site, { decisions: [{ kind: "finding", key: key(earlier), status: "dismissed", decidedAt: at, updatedAt: at, note } as never] }));
    expect(row(burst.name)).toHaveTextContent("Counted as real people, as in your answer about another row on Jul 4. The numbers on this page follow this answer.");
    expect(row(burst.name)).not.toHaveTextContent("Marked as real people");
    press(`Undo the answer about ${burst.name}`);
    expect(screen.getByRole("button", { name: `These are real people: ${burst.name}` })).toHaveFocus();
    await waitFor(() => expect(writes()).toMatchObject([{ method: "DELETE", body: { key: key(earlier) } }]));
    // A new answer is about the visits as they are named now.
    press(`These are real people: ${burst.name}`);
    await waitFor(() => expect(writes()[1]).toMatchObject({ method: "POST", body: { key: key(burst.id) } }));
  });

  it("asks again, and shows what Notice says, once the detection no longer applies the answer", async () => {
    // The detection leaves out an answer about a group that changed since.
    const changed = { ...burst, id: `${burst.id}:changed` };
    const at = "2026-07-03T10:00:00.000Z";
    const props = { group: changed, from: "2026-06-07", to: END, reportDays: 28, visits: changed.visits };
    const answered = vi.fn();
    const { rerender } = render(<ul><GroupRow {...props} answering={{ given: "dismissed", on: "2026-07-03", answer: answered }} /></ul>);
    expect(document.querySelector("[data-bot-answer-outdated]")).toHaveTextContent("Marked as real people on Jul 3. It does not cover these visits: they can be others than the visits you saw, so Notice shows its own answer again.");
    expect(document.querySelector("[data-bot-answered]")).toBeNull();
    expect(document.querySelector("[data-certainty]")).toHaveAttribute("data-certainty", burst.certainty!);
    press(`This is a bot: ${changed.name}`);
    expect(answered).toHaveBeenCalledWith("marked");
    rerender(<ul><GroupRow {...props} answering={{ given: "dismissed", on: at.slice(0, 10) }} /></ul>);
    expect(document.querySelector("[data-bot-answer-outdated]")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^This is a bot/ })).toBeNull();
  });

  it("shows a stored answer with its day, and a viewer cannot change it", () => {
    const at = "2026-07-03T10:00:00.000Z";
    const decisions = [{ kind: "finding" as const, key: key(burst.id), status: "dismissed" as const, decidedAt: at, updatedAt: at }];
    const { writes } = open(detail(site, { decisions }), { role: "viewer" });
    expect(within(row(burst.name)).getByText(/on Jul 3/)).toBeInTheDocument();
    for (const name of [/^Undo/, /^These are real people/, /^This is a bot/]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(writes()).toEqual([]);
  });
});

describe("a campaign: visits from one source that read nothing", () => {
  const from = report({ crowds: [{ from: "2026-07-02", to: END, visits: 600, source: "news.example.net", unread: true }] });
  const campaign = from.groups.find((group) => group.kind === "campaign")!;
  // Google Analytics described no visit of its first day.
  Object.assign(campaign.days[0]!, { unclear: 0, notChecked: 600 });
  const first = from.days.find((day) => day.date === "2026-07-02")!;
  Object.assign(first, { basis: "pages", bots: null, people: null, unclear: 0, notChecked: first.visits });
  const at = "2026-07-04T10:00:00.000Z";

  it("is a row that Notice cannot tell, with both sides, no device of its own, and every day it came", () => {
    open(detail(from));
    const own = row(campaign.name);
    expect(own.closest("[data-bot-section]")).toHaveAttribute("data-bot-section", "Odd, but unclear");
    expect(own.querySelector("[data-certainty]")!.textContent).toBe("How sure: Unclear");
    expect(own.querySelector("[data-bot-sides]")).toHaveTextContent(/^Could be a bot: .*Could be people: /);
    expect(own).toHaveTextContent(/On 3 of 28 days.*No device details for 600 of the 1,800/);
    press(`Evidence: ${campaign.name}`);
    expect(own).toHaveTextContent(/They came from news\.example\.net\. ?The page report counts 1,800 visits from Referral on these days\./);
    expect(within(own).queryByText("Not known")).toBeNull();
    expect(within(own).queryByText("The rule that would leave it out")).toBeNull();
  });

  it("leaves out the technical details when the reports have none", () => {
    const bare = structuredClone(from);
    Object.assign(bare.groups.find((group) => group.id === campaign.id)!, { technical: {
      browsers: [], versions: [], operatingSystems: [], screens: [], languages: [], channels: [], pagesPerVisit: null, engagedShare: null, secondsPerVisit: null } });
    open(detail(bare));
    press(`Evidence: ${campaign.name}`);
    expect(within(row(campaign.name)).queryByText("Technical details")).toBeNull();
  });

  it("takes both answers and gives the numbers back with Undo", async () => {
    const { writes } = open(detail(from));
    const all = ["people", "notChecked", "unclear", "bots"];
    const before = all.map(figure);
    press(`This is a bot: ${campaign.name}`);
    // The first day is part of no share.
    expect(count(figure("bots")) - count(before[3]!)).toBe(1200);
    expect(document.querySelector("[data-surface-hero]")).toHaveTextContent("Another 600 visits look automated on days that Google Analytics did not report in full.");
    expect(row(campaign.name)).not.toHaveTextContent("No device details");
    press(`Evidence: ${campaign.name}`);
    expect(row(campaign.name)).toHaveTextContent(/Why Notice offers no rule.*people use the same devices/);
    expect(screen.queryByRole("button", { name: `Fix this: ${campaign.name}` })).toBeNull();
    press(`Undo the answer about ${campaign.name}`);
    expect(all.map(figure)).toEqual(before);
    press(`These are real people: ${campaign.name}`);
    expect(count(figure("people")) - count(before[0]!)).toBe(1200);
    press(`Undo the answer about ${campaign.name}`);
    expect(all.map(figure)).toEqual(before);
    await waitFor(() => expect(writes().map(({ method, body }) => [method, (body as { key: string }).key])).toEqual(
      ["POST", "DELETE", "POST", "DELETE"].map((method) => [method, botAnswerKey(campaign.id, "insight:shown")])));
  });

  it("finds and takes back an answer that was given to the busy days of its source", async () => {
    const earlier = botDecisionKey("source:news.example.net:2026-07-02");
    const note = botMarkNote({ from: "2026-07-02", to: END, busiest: 600, engaged: 0.1, version: null, spread: null, shown: [600, 600, 600], kinds: campaign.kinds });
    const { writes } = open(detail(from, { decisions: [{ kind: "finding", key: earlier, status: "dismissed", decidedAt: at, updatedAt: at, note } as never] }));
    expect(row(campaign.name).closest("[data-bot-section]")).toHaveAttribute("data-bot-section", "Unusual, but people");
    press(`Undo the answer about ${campaign.name}`);
    expect(screen.getByRole("button", { name: `These are real people: ${campaign.name}` })).toHaveFocus();
    await waitFor(() => expect(writes()).toMatchObject([{ method: "DELETE", body: { key: earlier } }]));
  });

  it("leaves the row to Notice when the busy days of its source were called a bot, and asks", () => {
    const earlier = botDecisionKey("source:news.example.net:2026-07-02");
    const note = botMarkNote({ from: "2026-07-02", to: "2026-07-03", busiest: 600, engaged: 0, version: null, spread: null, shown: [600, 600], kinds: campaign.kinds });
    open(detail(from));
    const before = figure("bots");
    cleanup();
    open(detail(from, { decisions: [{ kind: "finding", key: earlier, status: "marked", decidedAt: at, updatedAt: at, note } as never] }));
    expect(figure("bots")).toBe(before);
    expect(row(campaign.name).querySelector("[data-bot-earlier]")).toBeNull();
    expect(within(row(campaign.name)).queryByRole("button", { name: /^Undo/ })).toBeNull();
    for (const ask of ["These are real people", "This is a bot"]) expect(screen.getByRole("button", { name: `${ask}: ${campaign.name}` })).toBeInTheDocument();
  });
});

describe("a row of an ordinary device", () => {
  const laptop = { browser: "Chrome", versions: ["143.0.7499.110"], systems: ["Windows"], screen: "1600x900" };
  const from = report({ visitors: [...exampleSite(END).visitors ?? [], { ...laptop, visits: (date) => ({ "2026-07-01": 300, "2026-07-02": 300, "2026-07-03": 800, [END]: 800 })[date] ?? 0 }] });
  const { id, name } = from.groups.find((group) => group.id.endsWith(":unread"))!;
  const at = "2026-07-03T10:00:00.000Z";
  const note = botMarkNote({ from: "2026-07-01", to: "2026-07-02", busiest: 300, engaged: 0, version: 143, spread: 0.01, shown: [300, 300] });

  it("counts as a bot only the visits that an answer covers, and asks about the other ones", () => {
    open(detail(from));
    const before = count(figure("bots"));
    cleanup();
    open(detail(from, { decisions: [{ kind: "finding", key: botDecisionKey(id), status: "marked", decidedAt: at, updatedAt: at, note } as never] }));
    expect(count(figure("bots")) - before).toBe(600);
    expect(within(row(name)).getByText(/^Marked as a bot/).closest("p")).toHaveTextContent(
      "It does not cover 1,600 visits, the first on Jul 3: they can be others than the visits you saw, so they count as unclear. A new answer covers them too.");
    for (const ask of [`These are real people: ${name}`, `This is a bot: ${name}`, `Undo the answer about ${name}`]) {
      expect(screen.getByRole("button", { name: ask })).toBeInTheDocument();
    }
  });
});

describe("an answer given while the page is open", () => {
  const source = (to: string) => report({ crowds: [{ from: "2026-07-02", to, visits: 600, source: "news.example.net", unread: true }] });
  const [before, after] = [source("2026-07-03"), source(END)];
  const { id, name } = before.groups.find((group) => group.kind === "campaign")!;
  const stored = (at: string, shown: readonly number[], to: string, on = "insight:shown") => ({
    kind: "finding" as const, key: botAnswerKey(id, on), status: "marked" as const, decidedAt: at, updatedAt: at,
    note: botMarkNote({ from: "2026-07-02", to, busiest: 600, engaged: 0, version: null, spread: null, shown: [...shown] }),
  });
  const SAW = ["2026-07-05T14:00:00.000Z", [600, 600], "2026-07-03"] as const;

  it("covers what the person saw also when a newer report comes with the saved answer", async () => {
    const { reading } = open(detail(before), { next: detail(after, { decisions: [stored(...SAW)] }) });
    const bots = count(figure("bots"));
    press(`This is a bot: ${name}`);
    await waitFor(() => expect(reading).toHaveBeenCalled());
    expect(await screen.findByText(/It does not cover 600 visits, the first on Jul 4/)).toBeInTheDocument();
    expect(count(figure("bots")) - bots).toBe(1200);
  });

  it("holds for all visits until the store has the new answer, and not for the one before it", async () => {
    const first = stored(...SAW, "insight:before");
    const newer = stored("2026-07-05T15:00:00.000Z", [600, 600, 600], END);
    const { reading } = open(detail(after, { decisions: [first] }), { next: detail(after, { decisions: [newer, first] }) });
    const bots = count(figure("bots"));
    press(`This is a bot: ${name}`);
    expect(count(figure("bots")) - bots).toBe(600);
    expect(document.querySelector("[data-bot-answer-outdated]")).toBeNull();
    await waitFor(() => expect(reading).toHaveBeenCalled());
    await frame();
    expect(count(figure("bots")) - bots).toBe(600);
    expect(document.querySelector("[data-bot-answer-outdated]")).toBeNull();
  });
});

describe("an answer about small sources that is given again", () => {
  const two = report({ crowds: ["news.example.net", "partner.example.net"].map((source) => ({ from: "2026-07-02", to: END, visits: 600, source, unread: true })) });
  const [grown, shared] = ["news", "partner"].map((name) => two.groups.find(({ id }) => id === `campaign:${name}.example.net`)!);
  const [news, partner] = [grown!.kinds![0]!.code, shared!.kinds![0]!.code];
  // The first had left the row with the others when a third one came into it on July 4.
  Object.assign(shared!, { id: "campaign-of-channel:referral", name: "Visits from small sites",
    kinds: [{ code: partner, visits: writeBotSeries([600, 600, 0]) }, { code: "third", visits: writeBotSeries([0, 0, 600]) }] });
  const days = [600, 600];
  const first = (status: "marked" | "dismissed") => ({
    kind: "finding" as const, key: botAnswerKey(shared!.id, "insight:before"), status, decidedAt: "2026-07-03T10:00:00.000Z", updatedAt: "2026-07-03T10:00:00.000Z",
    note: botMarkNote({ from: "2026-07-02", to: "2026-07-03", busiest: 1200, engaged: 0, version: null, spread: null, shown: [1200, 1200], kinds: [news, partner].map((code) => ({ code, shown: days })) }),
  });

  it.each([["dismissed", "These are real people", "people"], ["marked", "This is a bot", "bots"]] as const)("keeps what the earlier one (%s) says about the source that is still here, and Undo brings that one back", async (status, ask, part) => {
    // Only "real people" is also about the source that has a row of its own by now.
    const moved = status === "dismissed" ? 1200 : 0;
    open(detail(two));
    const before = count(figure(part));
    cleanup();
    const { writes } = open(detail(two, { decisions: [first(status)] }));
    const decided = () => count(figure(part)) - before;
    const isOutdated = () => within(row(shared!.name)).queryByText(/It does not cover 600 visits, the first on Jul 4/) !== null;
    expect([decided(), isOutdated()]).toEqual([moved + 1200, true]);
    press(`${ask}: ${shared!.name}`);
    expect([decided(), isOutdated()]).toEqual([moved + 1800, false]);
    press(`Undo the answer about ${shared!.name}`);
    expect([decided(), isOutdated()]).toEqual([moved + 1200, true]);
    const key = botAnswerKey(shared!.id, "insight:shown");
    await waitFor(() => expect(writes()).toMatchObject([{ method: "POST", body: { key, status } }, { method: "DELETE", body: { key } }]));
    press(`Undo the answer about ${shared!.name}`);
    expect([decided(), isOutdated()]).toEqual([0, false]);
    await waitFor(() => expect(writes().at(-1)).toMatchObject({ method: "DELETE", body: { key: first(status).key } }));
  });
});

describe("a busy time", () => {
  it("tells apart what an answer covers, and does not call the rest unclear", () => {
    const [monday, tuesday] = crowd.days;
    const at = "2026-07-04T10:00:00.000Z";
    const note = botMarkNote({ from: monday!.date, to: tuesday!.date, busiest: 1, engaged: 0, version: null, spread: null, shown: [monday!.extra, tuesday!.extra - 50] });
    open(detail(site, { decisions: [{ kind: "finding", key: botDecisionKey(crowd.id), status: "marked", decidedAt: at, updatedAt: at, note } as never] }));
    expect(row(crowd.title)).toHaveTextContent(
      `It does not cover ${(crowd.visits - monday!.extra - tuesday!.extra + 50).toLocaleString("en-US")} visits, the first on Jun 16: they can be others than the visits you saw. A new answer covers them too.`);
  });

  it("keeps an answer when the day before turns out to be busy too, asks about that day, and takes the answer back", async () => {
    const [monday, ...answered] = crowd.days;
    const at = "2026-07-04T10:00:00.000Z";
    const key = botDecisionKey(crowd.id.replace(monday!.date, answered[0]!.date));
    const note = botMarkNote({ from: answered[0]!.date, to: answered.at(-1)!.date, busiest: 900, engaged: 0, version: null, spread: null, shown: answered.map((day) => day.extra) });
    open(detail(site));
    const before = count(figure("bots"));
    cleanup();
    const { writes } = open(detail(site, { decisions: [{ kind: "finding", key, status: "marked", decidedAt: at, updatedAt: at, note } as never] }));
    expect(count(figure("bots")) - before).toBe(crowd.visits - monday!.extra);
    expect(row(crowd.title)).toHaveTextContent(`It does not cover ${monday!.extra.toLocaleString("en-US")} visits, the first on Jun 15`);
    press(`This is a bot: ${crowd.title}`);
    expect(count(figure("bots")) - before).toBe(crowd.visits);
    press(`Undo the answer about ${crowd.title}`);
    // The new answer is kept for the row as it is called now, and the other one stays.
    expect(count(figure("bots")) - before).toBe(crowd.visits - monday!.extra);
    const own = botAnswerKey(crowd.id, "insight:shown");
    await waitFor(() => expect(writes()).toMatchObject([{ method: "POST", body: { key: own } }, { method: "DELETE", body: { key: own } }]));
    press(`Undo the answer about ${crowd.title}`);
    expect(count(figure("bots"))).toBe(before);
    await waitFor(() => expect(writes().at(-1)).toMatchObject({ method: "DELETE", body: { key } }));
  });

  it("says that its visits are on top of the usual ones, and which an answer does not decide", () => {
    const fact = "12 more visits on top of the usual number have rows of their own. An answer here does not decide them.";
    const busy = structuredClone(site);
    busy.crowds = [{ ...crowd, usual: 40, evidence: [...crowd.evidence, { sign: "in-other-rows", weight: "context", text: fact, detail: null, reports: ["Google Analytics visitors by device"], concluded: true }] }];
    open(detail(busy));
    expect(row(crowd.title)).toHaveTextContent("On top of the usual 40 visits");
    press(`Evidence: ${crowd.title}`);
    expect(screen.getByText(fact).closest("div")).toHaveTextContent(/^Good to know, but no proof/);
  });

  it("explains a day on the chart also when its visits have no row", () => {
    const text = "Many visits to /, Jun 15 to Jun 17. Almost none of them stayed. Notice cannot tell who they were.";
    const hidden = { ...site, crowds: [], notes: [{ date: "2026-06-15", to: "2026-06-17", kind: "crowd" as const, ref: null, alert: false, text }] };
    open(detail(hidden));
    expect(screen.getAllByText(/Many visits to \/, Jun 15 to Jun 17\./).length).toBeGreaterThan(0);
  });
});

describe("an answer about visits that are in another row now", () => {
  const [busiest] = [...burst.days].sort((a, b) => b.visits - a.visits);
  const { date } = busiest!;
  const on = (group: BotReport["groups"][number], day = date) => group.days.find((entry) => entry.date === day)?.visits ?? 0;
  const SOUP = { id: `page:/recipes/soup:${date}`, at: "2026-07-03T10:00:00.000Z" };
  const STEW = { id: `page:/recipes/stew:${date}`, at: "2026-07-04T10:00:00.000Z" };
  const PHONE = { id: "device:chrome:windows:375x812:en-us", at: SOUP.at };
  const stored = ({ id, at }: typeof SOUP, status: "marked" | "dismissed", visits: number, mark: Partial<BotMark> = {}) => ({
    kind: "finding", key: botDecisionKey(id), status, decidedAt: at, updatedAt: at,
    note: botMarkNote({ from: date, to: date, busiest: visits, engaged: 0, version: null, spread: null, shown: [visits], ...mark }),
  }) as never;
  /** The readers of a page, whose devices no report named when somebody answered. The
   * other rows had their visits of that day already. */
  const readers = (page: typeof SOUP, status: "marked" | "dismissed", visits: number, fresh = burst.id) => stored(page, status, visits, {
    kinds: [{ code: botCode(page.id.slice(0, page.id.lastIndexOf(":"))) }],
    near: site.groups.filter(({ id }) => id !== fresh).map((group) => ({ code: botCode(group.id), shown: [on(group)] })),
  });
  const earlier = (name: string) => row(name).querySelector("[data-bot-earlier]");
  /** The site, where Notice cannot tell about these bots. */
  const unsureOf = (...names: string[]) => {
    const odd = structuredClone(site);
    for (const fresh of odd.groups.filter(({ name, verdict }) => verdict === "bot" && names.includes(name))) {
      Object.assign(fresh, { verdict: "unclear", certainty: null, leaning: "bot" });
      for (const { date, visits } of fresh.days) { const day = odd.days.find((entry) => entry.date === date)!; day.unclear = (day.unclear ?? 0) + visits; day.bots = (day.bots ?? 0) - visits; }
    }
    return odd;
  };

  it("counts as unclear what can be confirmed readers in a bot's row, says why, and asks", async () => {
    open(detail(site));
    const before = { bots: count(figure("bots")), unclear: count(figure("unclear")) };
    cleanup();
    const { writes } = open(detail(site, { decisions: [readers(SOUP, "dismissed", 150)] }));
    expect([before.bots - count(figure("bots")), count(figure("unclear")) - before.unclear]).toEqual([150, 150]);
    expect(row(burst.name).closest("[data-bot-section]")).toHaveAttribute("data-bot-section", "Likely bots");
    expect(row(burst.name).querySelector("[data-certainty]")).toHaveTextContent("Fairly sure");
    expect(earlier(burst.name)).toHaveTextContent(
      /^150 of these visits can be ones that you called real people on Jul 3\. Google Analytics does not say which device opened which page or came from which source, so they count as unclear until you answer\.$/);
    for (const ask of ["These are real people", "This is a bot"]) expect(within(row(burst.name)).getByRole("button", { name: `${ask}: ${burst.name}` })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Fix this: ${burst.name}` })).toBeNull();
    press(`Evidence: ${burst.name}`);
    expect(row(burst.name)).toHaveTextContent(/Why Notice offers no rule ?Notice offers no rule, because some of these visits were called real people, or can be theirs\./);

    // Undo takes back the answer that the sentence is about.
    press(`Undo the earlier answer about ${burst.name}`);
    expect(count(figure("bots"))).toBe(before.bots);
    expect(earlier(burst.name)).toBeNull();
    expect(document.activeElement!.closest("[data-bot-row]")).toHaveAttribute("data-bot-row", burst.name);
    expect(screen.getByRole("button", { name: `Fix this: ${burst.name}` })).toBeInTheDocument();
    await waitFor(() => expect(writes()).toMatchObject([{ method: "DELETE", body: { key: botDecisionKey(SOUP.id) } }]));
    cleanup();
    // Somebody who may only read the page is not asked.
    open(detail(site, { decisions: [readers(SOUP, "dismissed", 150)] }), { role: "viewer" });
    expect(earlier(burst.name)).toHaveTextContent(/so they count as unclear\.$/);
    expect(within(row(burst.name)).queryByRole("button", { name: /^(Undo|This is|These are)/ })).toBeNull();
  });

  it("calls a bot's row unclear when all of it can be confirmed readers", () => {
    const [from, to] = [burst.firstSeen, burst.lastSeen];
    const shown = Array.from({ length: (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 }, () => 9000);
    open(detail(site, { decisions: [stored(SOUP, "dismissed", 9000, { from, to, shown, kinds: [{ code: "page" }] })] }));
    const all = burst.visits;
    expect(row(burst.name).closest("[data-bot-section]")).toHaveAttribute("data-bot-section", "Odd, but unclear");
    expect(row(burst.name)).toHaveTextContent("Could be people: Somebody called as many visits of these days real people, and no report says which device those had.");
    expect(earlier(burst.name)).toHaveTextContent(`${all.toLocaleString("en-US")} of these visits can be ones that you called real people on Jul 3.`);
  });

  it("shows a row that was out of view once an answer is about some of its visits", () => {
    const odd = unsureOf(...site.groups.map(({ name }) => name));
    open(detail(odd));
    const small = odd.groups.find(({ name }) => !document.querySelector(`[data-bot-row="${name}"]`))!;
    cleanup();
    const [last] = small.days.slice(-1);
    open(detail(odd, { decisions: [stored({ ...PHONE, id: "device:chrome:windows:800x800:en-us" }, "dismissed", 1, { from: last!.date, to: last!.date, kinds: small.kinds!.slice(0, 1).map(({ code }) => ({ code })) })] }));
    expect(earlier(small.name)).toHaveTextContent(/, you called 1 real people on Jul 3, and it counts as people\. So do [\d,]+ others that Notice cannot tell apart from it\.$/);
  });

  it("keeps a confirmed system people in the row of a whole screen, also on later days", () => {
    const joined = site.groups.find(({ id }) => id.endsWith(":many-systems"))!;
    const [system] = joined.kinds!;
    const series = readBotSeries(system!.visits)!;
    const known = joined.days.reduce((all, day, index) => all + (day.date >= joined.days[0]!.date ? series[index]! : 0), 0);
    const first = joined.days[0]!.date;
    expect(known).toBeGreaterThan(0);
    const phone = stored(PHONE, "dismissed", 10, { from: first, to: first, kinds: [{ code: system!.code }] });
    open(detail(site));
    const before = { bots: count(figure("bots")), people: count(figure("people")) };
    cleanup();
    open(detail(site, { decisions: [phone] }));
    expect(before.bots - count(figure("bots"))).toBeGreaterThan(0);
    expect(count(figure("people")) - before.people).toBe(before.bots - count(figure("bots")));
    expect(row(joined.name).closest("[data-bot-section]")).toHaveAttribute("data-bot-section", "Likely bots");
    // The row shows the visits of 28 days. All of this system count as people, and the person saw ten.
    expect(earlier(joined.name)).toHaveTextContent(`Of its ${joined.visits.toLocaleString("en-US")} visits since Jun 4, you called 10 real people on Jul 3, and they count as people. So do ${(known - 10).toLocaleString("en-US")} others that Notice cannot tell apart from them.`);
    // Notice has said what the others are, so the row asks for no more than a correction.
    expect(within(row(joined.name)).getByRole("button", { name: `These are real people: ${joined.name}` })).toBeInTheDocument();
    expect(within(row(joined.name)).queryByRole("button", { name: `This is a bot: ${joined.name}` })).toBeNull();
    // The other answer stands below the evidence, without a second copy of that sentence.
    press(`Evidence: ${joined.name}`);
    expect(within(row(joined.name)).getByRole("button", { name: `This is a bot: ${joined.name}` })).toBeInTheDocument();
    expect(row(joined.name).querySelectorAll("[data-bot-earlier]")).toHaveLength(1);
    cleanup();
    // Each sentence has the day of its own answer.
    open(detail(site, { decisions: [phone, readers({ ...SOUP, at: STEW.at }, "dismissed", 9000, joined.id)] }));
    expect(earlier(joined.name)).toHaveTextContent(/, you called [\d,]+ real people on Jul 3, and they count as people\. So do .* can be ones that you called real people on Jul 4\./);
  });

  it("counts as people what two answers about other rows say, asks about the rest, and takes both back", async () => {
    const odd = unsureOf(burst.name);
    const fresh = odd.groups.find((group) => group.id === burst.id)!;
    open(detail(odd));
    const before = { bots: figure("bots"), people: figure("people") };
    cleanup();
    const kinds = fresh.kinds!.map(({ code }) => ({ code }));
    // The thirty of the second page can be among the hundred of the first one.
    const decisions = [stored(SOUP, "dismissed", 100, { kinds }), stored(STEW, "dismissed", 30, { kinds })];
    const { writes } = open(detail(odd, { decisions }));
    expect(count(figure("people")) - count(before.people)).toBe(100);
    expect(earlier(fresh.name)).toHaveTextContent(/^You called 100 of these visits real people on Jul 3 and Jul 4, and they count as people\.$/);
    expect(screen.getByRole("button", { name: `These are real people: ${fresh.name}` })).toBeInTheDocument();
    press(`This is a bot: ${fresh.name}`);
    expect(earlier(fresh.name)).toBeNull();
    expect(count(figure("bots")) - count(before.bots)).toBe(fresh.visits);
    press(`Undo the answer about ${fresh.name}`);
    expect(earlier(fresh.name)).toBeInTheDocument();
    // One press takes back both, so the button and the line beside it say so.
    const undo = screen.getByRole("button", { name: `Undo 2 answers about ${fresh.name}` });
    expect(undo).toHaveTextContent(/^Undo 2 answers$/);
    const takesBack = "Undo takes back “These are real people” (2 times, on Jul 3 and Jul 4), here and in every other row.";
    expect(row(fresh.name).querySelector("[data-bot-takes-back]")).toHaveTextContent(takesBack);
    expect(undo).toHaveAccessibleDescription(`${earlier(fresh.name)!.textContent} ${takesBack}`);
    press(`Undo 2 answers about ${fresh.name}`);
    expect(earlier(fresh.name)).toBeNull();
    expect(row(fresh.name).querySelector("[data-bot-takes-back]")).toBeNull();
    await waitFor(() => expect(writes().map(({ method, body }) => `${method} ${(body as { key: string }).key}`).sort()).toEqual(
      [...["POST", "DELETE"].map((method) => `${method} ${botAnswerKey(fresh.id, "insight:shown")}`), ...[SOUP, STEW].map(({ id }) => `DELETE ${botDecisionKey(id)}`)].sort()));
    cleanup();
    // One alone.
    open(detail(odd, { decisions: decisions.slice(0, 1) }));
    expect(screen.getByRole("button", { name: `Undo the earlier answer about ${fresh.name}` })).toHaveTextContent(/^Undo$/);
    expect(row(fresh.name).querySelector("[data-bot-takes-back]")).toBeNull();
  });

  it("takes back only the row's own answer first, however many earlier ones the row names", () => {
    const answer = vi.fn();
    const earlier = [40, 30].map((visits, index) => ({ verdict: "people" as const, visits, on: `2026-07-0${index + 2}` }));
    render(<Reply name="Example" settled offer={["dismissed"]} answering={{ given: "marked", on: "2026-07-04", earlier, answer }} />);
    expect(screen.getByText(/You called 70 of these visits real people on Jul 2 and Jul 3/)).toBeInTheDocument();
    expect(document.querySelector("[data-bot-takes-back]")).toBeNull();
    expect(screen.getByRole("button", { name: "Undo the answer about Example" })).toHaveTextContent(/^Undo$/);
    press("Undo the answer about Example");
    expect(answer).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("says that the person called visits people only of those that they answered about", () => {
    const told = (...earlier: { visits: number; unseen?: number; on: string }[]) => {
      render(<Reply name="Example" settled={false} offer={["dismissed"]} answering={{ given: null, on: null, earlier: earlier.map((one) => ({ verdict: "people", ...one })) }} />);
      const text = document.querySelector("[data-bot-earlier]")!.textContent;
      cleanup();
      return text;
    };
    const [third, fourth] = ["2026-07-03", "2026-07-04"];
    expect(told({ visits: 100, on: third })).toBe("You called 100 of these visits real people on Jul 3, and they count as people.");
    expect(told({ visits: 101, unseen: 1, on: third })).toBe("You called 100 of these visits real people on Jul 3, and they count as people. So does 1 other that Notice cannot tell apart from them.");
    // On later days nobody has called any of them real people.
    expect(told({ visits: 320, unseen: 320, on: third })).toBe("320 of these visits count as people, because Notice cannot tell them apart from visits that you called real people on Jul 3.");
    expect(told({ visits: 320, unseen: 320, on: third }, { visits: 50, unseen: 10, on: fourth })).toBe(
      "You called 40 of these visits real people on Jul 4, and they count as people. So do 330 others that Notice cannot tell apart from them.");
  });

  it("says how many visits the row has got since the person answered", () => {
    const shown = unclear.days.map(({ visits }) => visits - 10);
    open(detail(site, { decisions: [stored({ id: unclear.id, at: SOUP.at }, "dismissed", 0, { from: unclear.firstSeen, to: unclear.lastSeen, shown, kinds: unclear.kinds!.slice(0, 1).map(({ code }) => ({ code })) })] }));
    expect(row(unclear.name)).toHaveTextContent(new RegExp(`The numbers on this page follow this answer\\. On the days that you saw, this row now has ${shown.length * 10} more visits than then\\. They count as people too, because Notice cannot tell them apart\\.`));
  });

  it("names an earlier answer about other days of the same busy time", () => {
    const [monday, ...others] = crowd.days;
    const bot = stored({ id: crowd.id, at: SOUP.at }, "marked", monday!.extra, { from: monday!.date, to: monday!.date });
    const people = stored({ id: crowd.id.replace(monday!.date, others[0]!.date), at: STEW.at }, "dismissed", 1, { from: others[0]!.date, to: others.at(-1)!.date, shown: others.map(({ extra }) => extra) });
    open(detail(site, { decisions: [bot, people] }));
    expect(row(crowd.title)).toHaveTextContent("Marked as real people on Jul 4. The numbers on this page follow this answer.");
    expect(earlier(crowd.title)).toHaveTextContent(new RegExp(`^You called ${monday!.extra.toLocaleString("en-US")} of these visits a bot on Jul 3, and they count as a bot\\.$`));
  });

  it("says which visits \"real people\" covers in its own row only", () => {
    const shown = unclear.days.map(({ visits }) => visits);
    expect(shown.length).toBe((Date.parse(unclear.lastSeen) - Date.parse(unclear.firstSeen)) / 86_400_000 + 1);
    open(detail(site, { decisions: [stored({ id: unclear.id, at: SOUP.at }, "dismissed", 0, { from: unclear.firstSeen, to: unclear.lastSeen, shown, kinds: [], rest: shown, unnamed: 1200 })] }));
    expect(row(unclear.name)).toHaveTextContent(/The numbers on this page follow this answer\. If 1,200 of these visits come into another row later, it does not cover them there/);
  });

  it("asks again about visits that a saved answer had no room for, when a new one has room", () => {
    const at = "2026-07-04T10:00:00.000Z";
    const key = botDecisionKey(crowd.id);
    const [last] = crowd.days.slice(-1);
    const left = crowd.visits - last!.extra;
    const note = botMarkNote({ from: crowd.from, to: crowd.to, busiest: 1, engaged: null, version: null, spread: null, shown: [last!.extra], kinds: [], rest: [last!.extra], unnamed: crowd.visits });
    open(detail(site, { decisions: [{ kind: "finding", key, status: "marked", decidedAt: at, updatedAt: at, note } as never] }));
    expect(row(crowd.title)).toHaveTextContent(`It does not cover ${left.toLocaleString("en-US")} visits, the first on Jun 15: they can be others than the visits you saw. A new answer covers them too.`);
    // "A bot" covers nothing in another row, so the row does not single out these visits.
    expect(row(crowd.title)).not.toHaveTextContent("come into another row later");
    expect(within(row(crowd.title)).getAllByRole("button").map((button) => button.textContent)).toEqual(["", "This is a bot", "Undo"]);
  });

  it("tells the visits that no answer has room for from those that a new one covers", () => {
    // Eighty sources, more than a saved answer can have a number for.
    const wide = (fewer = 0) => {
      const shared = structuredClone(site);
      const group = shared.groups.find(({ id }) => id === unclear.id)!;
      const sources = Array.from({ length: 80 }, (_, source) => group.days.map((_, day) => 11 + ((day + source) % 7)));
      const visits = group.days.map((_, day) => sources.reduce((sum, source) => sum + source[day]!, 1000 - fewer));
      group.days = group.days.map((day, index) => ({ ...day, visits: visits[index]! }));
      group.visits = visits.reduce((sum, count) => sum + count, 0);
      group.kinds = [visits.map((count, day) => count - sources.reduce((sum, source) => sum + source[day]!, 0)), ...sources].map((shown, source) => ({ code: botCode(`source ${source}`), visits: writeBotSeries(shown) }));
      return { shared, group };
    };
    const saved = (seen: BotReport) => {
      const given = seenAnswer(seen, seen, unclear.id, "bot");
      if (!("mark" in given)) throw new Error("no such row");
      return { kind: "finding", key: botDecisionKey(unclear.id), status: "marked", decidedAt: SOUP.at, updatedAt: SOUP.at, note: botMarkNote(given.mark) } as never;
    };
    const { shared, group } = wide();
    const decision = saved(shared);
    const unnumbered = botCorrections([decision])[0]!.mark!.kinds!.filter(({ shown }) => !shown).map(({ code }) => code);
    expect(unnumbered.length).toBeGreaterThan(20);
    const noRoom = group.kinds!.filter(({ code }) => unnumbered.includes(code)).flatMap(({ visits }) => readBotSeries(visits)!).reduce((sum, count) => sum + count, 0);
    open(detail(shared, { decisions: [decision] }));
    expect(row(group.name)).toHaveTextContent(`It does not cover ${noRoom.toLocaleString("en-US")} visits, the first on ${formatSeriesDate(group.firstSeen)}: a saved answer has no room for them, so they count as unclear.`);
    expect(row(group.name)).not.toHaveTextContent("A new answer covers them too");
    const buttons = () => within(row(group.name)).getAllByRole("button").map((button) => button.textContent);
    expect(buttons()).not.toContain("This is a bot");
    cleanup();
    // The largest source has five more visits a day now.
    open(detail(shared, { decisions: [saved(wide(5).shared)] }));
    expect(row(group.name)).toHaveTextContent(`It does not cover ${(noRoom + 5 * group.days.length).toLocaleString("en-US")} visits, the first on ${formatSeriesDate(group.firstSeen)}, so they count as unclear. A saved answer has no room for ${noRoom.toLocaleString("en-US")} of them. The rest can be others than the visits you saw, and a new answer covers those.`);
    expect(buttons()).toEqual(expect.arrayContaining(["These are real people", "This is a bot"]));
  });

  it("lets a person take back an answer whose saved days the row does not have any more", async () => {
    const at = "2026-07-04T10:00:00.000Z";
    const key = botAnswerKey(crowd.id, "insight:before");
    // The day after the last one of the row is the only one that had room.
    const to = new Date(Date.parse(crowd.to) + 86_400_000).toISOString().slice(0, 10);
    const note = botMarkNote({ from: crowd.from, to, busiest: 600, engaged: null, version: null, spread: null, shown: [600], kinds: crowd.kinds!.map(({ code }) => ({ code, shown: [600] })) });
    const { writes } = open(detail(site, { decisions: [{ kind: "finding", key, status: "marked", decidedAt: at, updatedAt: at, note } as never] }));
    expect(row(crowd.title)).toHaveTextContent("It does not cover");
    press(`Undo the answer about ${crowd.title}`);
    expect(row(crowd.title)).not.toHaveTextContent("It does not cover");
    await waitFor(() => expect(writes()).toMatchObject([{ method: "DELETE", body: { key } }]));
  });
});

describe("Fix this", () => {
  it("shows the rule, who it could affect and the tests, and creates nothing before the person confirms", async () => {
    const { writes } = open(detail(site));
    // The button says which bot it means, and what the press does and does not do.
    expect(document.querySelector("[data-bot-fix-this]")).toHaveAccessibleDescription(
      "Prepares a task for whoever works on Meadow Board: keep the Jun 29 bot out of Google Analytics. Nobody is blocked, and past numbers do not change.");
    fireEvent.click(document.querySelector("[data-bot-fix-this]")!);
    const sheet = screen.getByRole("dialog");
    for (const heading of ["The exact rule", "Who it could wrongly affect", "How to test it"]) {
      expect(within(sheet).getByRole("heading", { name: heading })).toBeInTheDocument();
    }
    expect(sheet.textContent).toContain("The browser version is not in the rule");
    await waitFor(() => expect(within(sheet).getByRole("button", { name: "Create task" })).toBeEnabled());
    press("Create task", sheet);
    // The form that files every task takes the sheet's place, filled in.
    await waitFor(() => expect(screen.getByRole("dialog")).not.toHaveTextContent("The exact rule"));
    expect(screen.getByRole("dialog").textContent).toContain("File a task");
    expect([...screen.getByRole("dialog").querySelectorAll<HTMLInputElement>("input, textarea")].map((field) => field.value).join(" ")).toContain(burst.name);
    expect(writes()).toEqual([]);
  });

  it("says why no fix is offered, and offers the numbers without the bots instead", () => {
    const refused = structuredClone(report({ visitors: exampleVisitors(END, 1400).slice(0, 1), crowds: [] }));
    const bot = refused.groups.find((group) => group.verdict === "bot")!;
    Object.assign(bot.fix, { text: "People use this device too.", conditions: null });
    open(detail(refused));
    expect(document.querySelector("[data-bot-advice]")).toHaveTextContent(/^The Jun 29 bot has no fix\. People use this device too\.$/);
    expect(document.body.textContent).not.toContain("Nothing to do");
    const people = screen.getByRole("link", { name: /^Hide likely bots/ });
    expect(people).toHaveAttribute("href", "/assets/meadow.example/growth?visits=people#sessions");
    expect(people).toHaveAccessibleDescription("Opens your visits without them. Visits that Notice cannot tell stay in. This only changes what you see.");
    expect(screen.queryByRole("button", { name: /^Fix this/ })).toBeNull();
    press(`Evidence: ${bot.name}`);
    expect(within(row(bot.name)).getByRole("heading", { name: "Why Notice offers no rule" })).toBeInTheDocument();
  });

  it("says that a fix can follow while Google Analytics is still counting the bot's day", () => {
    const counting = report({ crowds: [], visitors: [{ ...exampleVisitors(END, 1400)[0]!, visits: (date) => (date === "2026-07-03" ? 900 : 0) }] });
    const bot = counting.groups[0]!;
    open(detail(counting));
    expect(document.querySelector("[data-bot-advice]")).toHaveTextContent(
      /^Too early for a fix: Google Analytics is still counting Jul 3\. If the numbers hold, Notice offers one then\.$/);
    expect(screen.queryByRole("button", { name: /^Fix this/ })).toBeNull();
    press(`Evidence: ${bot.name}`);
    expect(within(row(bot.name)).getByRole("heading", { name: "A rule can still follow" })).toBeInTheDocument();
    expect(row(bot.name)).toHaveTextContent(bot.fix.affected);
  });

  it("names the days that Google Analytics is still counting once, where the fix waits for all of them", () => {
    const { container } = open(detail(report({ crowds: [], visitors: [{ ...exampleVisitors(END, 1400)[0]!, visits: (date) => (date >= "2026-07-02" ? 900 : 0) }] })));
    expect(container.querySelector("[data-surface-hero]")!.textContent!.match(/Google Analytics is still counting Jul 2 to Jul 4\./g)).toHaveLength(1);
  });

  describe("for a bot that has not come for several days", () => {
    const [square, , , odd] = exampleVisitors(END, 1400);
    const stopped = (others: ExampleVisits["visitors"] = []) =>
      report({ crowds: [], visitors: [{ ...square!, visits: (date) => (date === "2026-06-27" ? 980 : 0) }, ...others] });
    const advice = () => document.querySelector("[data-bot-advice]")!;
    const line = () => document.querySelector("[data-bot-coming]")!;

    it("says so first and leads to the odd visits since, with the fix left in the bot's row", () => {
      const from = stopped([{ ...odd!, visits: () => 900 }]);
      open(detail(from));
      expect(line()).toHaveTextContent(/^Stopped: last seen on Jun 27\.$/);
      expect(advice()).toHaveTextContent(
        /^Since Jun 28, 6,300 of [\d,]+ visits look odd, and Notice cannot tell who made them\. If you know who they are, tell Notice\.$/);
      expect(document.querySelector("[data-bot-fix-this]")).toBeNull();
      press("See the odd group");
      expect(document.activeElement!.closest("[data-bot-section]")).toHaveAttribute("data-bot-section", "Odd, but unclear");
      expect(screen.getByRole("button", { name: /^Fix this: / })).toBeInTheDocument();
      // When Notice calls it gone is in the row.
      const bot = from.groups.find((group) => group.verdict === "bot")!;
      press(`Evidence: ${bot.name}`);
      expect(row(bot.name)).toHaveTextContent(`${bot.status.text}Notice calls a bot gone after 5 finished days without it`);
    });

    it("offers the numbers without the bot when nothing else stands out since", () => {
      open(detail(stopped()));
      expect(advice()).toHaveTextContent(/^Since Jun 28, Notice has found no clear bot\.$/);
      expect(screen.getByRole("link", { name: /^Hide likely bots/ })).toBeInTheDocument();
    });

    it("offers the fix of another bot that still comes", () => {
      const from = stopped([exampleVisitors(END, 1400)[1]!]);
      open(detail(from));
      expect(line()).toHaveTextContent(/^Stopped: last seen on Jun 27\. Another bot still comes, with \d+ visits on Jul 4\.$/);
      expect(advice()).toBeNull();
      expect(document.querySelector("[data-bot-fix-this]")).toHaveAccessibleDescription(/keep a part of the bot "Phone screen/);
    });
  });

  it("says how much of the bot a rule keeps out, and is done only once that part is gone", () => {
    const visitor = exampleVisitors(END, 1400)[1]!;
    const phone = report({ crowds: [], visitors: [visitor] });
    const bot = phone.groups[0]!;
    const { unmount } = open(detail(phone));
    // A percentage: the visits are those of the whole report, and the figures
    // beside it are about fewer days.
    expect(document.querySelector("[data-bot-fix-this]")).toHaveAccessibleDescription(
      new RegExp(`keep a part of .* out of Google Analytics, ${Math.round((bot.fix.catches * 100) / bot.visits)}% of its visits\\.`));
    unmount();
    const id = botDecisionKey(bot.id);
    const fixed = { handoffTasks: [{ kind: "finding" as const, key: id, rule: id, taskId: "med-12", status: "closed" as const, closedAt: "2026-06-25T18:00:00Z" }], annotations: { items: [], olderCount: 0 } };
    // The change did nothing: the bot needs a fix as much as before.
    const unchanged = open(detail(phone, fixed));
    expect(document.querySelector("[data-bot-fixed]")).toHaveTextContent(`Still coming${bot.name}The rule matches ${bot.fix.catches} of its ${bot.visits.toLocaleString("en-US")} visits`);
    expect(document.querySelector("[data-bot-fix-this]")).toBeInTheDocument();
    unchanged.unmount();

    const { conditions } = bot.fix;
    const until = (day: string, systems: string[], from = ""): ExampleVisitor => ({ ...visitor, systems, visits: (date) => (date >= from && date <= day ? visitor.visits(date) * 10 : 0) });
    const worked = report({ crowds: [], visitors: [until("2026-06-25", visitor.systems),
      until(END, visitor.systems.filter((system) => !conditions!.operatingSystems.includes(system)), "2026-06-26")] });
    expect(worked.groups[0]!.id).toBe(bot.id);
    open(detail(worked, fixed));
    expect(document.querySelector("[data-bot-fixed]")).toHaveTextContent(/^Partly fixed on Jun 25.* The others still come\./);
    expect(screen.queryByRole("button", { name: /^Fix this/ })).toBeNull();
    expect(document.querySelector("[data-bot-advice]")).toHaveTextContent(/^Notice has no further fix\. The fix for .* keeps out the part that a rule can match\./);
  });

  it("keeps the open task in view when the person says that these are real people", () => {
    const daily = site.groups.find((group) => group.fix.conditions && group.id.endsWith("many-systems"))!;
    const key = botDecisionKey(daily.id);
    const handoff = { kind: "finding" as const, key, rule: key, taskId: "med-12", status: "open" as const, closedAt: null };
    open(detail(site, { handoffTasks: [handoff] }));
    expect(row(daily.name)).not.toHaveTextContent("so that these people stay counted");
    press(`These are real people: ${daily.name}`);
    expect(row(daily.name)).toHaveTextContent("med-12");
    expect(row(daily.name)).toHaveTextContent('Close it as "Won\'t do", so that these people stay counted.');
  });

  it("says what a live rule does to visitors whom the person calls real people", () => {
    const daily = site.groups.find((group) => group.fix.conditions && group.id.endsWith("many-systems"))!;
    const key = botDecisionKey(daily.id);
    open(detail(site, { handoffTasks: [{ kind: "finding", key, rule: key, taskId: "med-12", status: "closed", closedAt: "2026-06-25T18:00:00Z" }], annotations: { items: [], olderCount: 0 } }));
    expect(document.querySelector("[data-bot-fixed]")).not.toHaveTextContent("real people");
    press(`These are real people: ${daily.name}`);
    expect(document.querySelector("[data-bot-fixed]")).toHaveTextContent("While the rule is in place, Google Analytics does not count them.");
    expect(row(daily.name)).toHaveTextContent("A fix for these visits went live on Jun 25. To count these people again, take its rule out of the product.");
  });

  it("does not say that closing the task is enough once its rule is published", () => {
    const daily = site.groups.find((group) => group.fix.conditions && group.id.endsWith("many-systems"))!;
    const key = botDecisionKey(daily.id);
    open(detail(site, { handoffTasks: [{ kind: "finding", key, rule: key, taskId: "med-12", status: "open", closedAt: null }],
      annotations: { items: [{ id: 1, at: "2026-06-25T15:00:00Z", kind: "deploy", ref: null, note: "Refs: med-12" }], olderCount: 0 } }));
    press(`These are real people: ${daily.name}`);
    expect(row(daily.name)).toHaveTextContent("A fix for these visits went live on Jun 25.");
    expect(row(daily.name)).toHaveTextContent("med-12");
    expect(row(daily.name)).not.toHaveTextContent("Won't do");
  });

  it("calls a bot gone only when the detection does", () => {
    // Three finished days without it are too few for both.
    const left = report({ crowds: [], visitors: [{ ...exampleVisitors(END, 1400)[0]!, visits: (date) => (date > "2026-06-20" && date < "2026-06-29" ? 800 : 0) }] });
    const bot = left.groups[0]!;
    expect(bot.status.state).toBe("quiet");
    const id = botDecisionKey(bot.id);
    open(detail(left, { handoffTasks: [{ kind: "finding", key: id, rule: id, taskId: "med-12", status: "closed", closedAt: "2026-06-28T18:00:00Z" }], annotations: { items: [], olderCount: 0 } }));
    expect(document.querySelector("[data-bot-fixed]")).toHaveAttribute("data-bot-fixed", "too-early");
  });

  it("shows the open task in place of the button, and the result once it is closed", () => {
    const handoff = (closedAt: string | null) => ({
      kind: "finding" as const, key: botDecisionKey(burst.id), rule: botDecisionKey(burst.id), taskId: "med-12",
      status: closedAt ? "closed" as const : "open" as const, closedAt,
    });
    const { unmount } = open(detail(site, { handoffTasks: [handoff(null)] }));
    expect(screen.queryByRole("button", { name: `Fix this: ${burst.name}` })).toBeNull();
    expect(document.querySelector("[data-bot-fixed]")).toBeNull();
    unmount();

    open(detail(site, { handoffTasks: [handoff("2026-07-03T18:00:00Z")], annotations: { items: [], olderCount: 0 } }));
    const fixed = document.querySelector("[data-bot-fixed]")!;
    expect(fixed).toHaveAttribute("data-bot-fixed", "too-early");
    expect(fixed.textContent).toContain("The task was finished on Jul 3.");
  });
});

describe("a task created on the page", () => {
  it("is shown as the task list has it once that names the task", async () => {
    const daily = site.groups.find((group) => group.fix.conditions && group.id.endsWith("many-systems"))!;
    const { read, writes } = open(detail(site), { refusal: { id: "med-12", project: "meadow.example" } });
    press(`Fix this: ${daily.name}`);
    await waitFor(() => expect(screen.getByRole("button", { name: "Create task" })).toBeEnabled());
    press("Create task");
    const file = await screen.findByRole("button", { name: "File task" });
    await screen.findByRole("option", { name: "Meadow Board (med-)" });
    fireEvent.change(screen.getByLabelText("Project"), { target: { value: "meadow.example" } });
    fireEvent.click(file);
    expect(await within(row(daily.name)).findByText("Task med-12 created")).toBeInTheDocument();
    expect(writes()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: `Fix this: ${daily.name}` })).toBeNull();

    const handoff = { kind: "finding" as const, key: botDecisionKey(daily.id), rule: botDecisionKey(daily.id), taskId: "med-12", status: "open" as const, closedAt: null };
    await read(detail(site, { handoffTasks: [handoff] }));
    expect(screen.queryByText("Task med-12 created")).toBeNull();
    expect(screen.queryByRole("button", { name: `Fix this: ${daily.name}` })).toBeNull();
    // Nothing shipped, so the bot can get a fix again.
    await read(detail(site, { handoffTasks: [{ ...handoff, status: "closed", closedAt: "2026-07-05T13:00:00Z", resolution: "wont-do" }] }));
    expect(document.querySelector("[data-bot-fixed]")).toBeNull();
    expect(screen.getByRole("button", { name: `Fix this: ${daily.name}` })).toBeInTheDocument();
  });
});

describe("notes above the chart", () => {
  it("are told apart also when two have the same days and the same first words", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const note = { date: "2026-06-29", to: "2026-06-29", kind: "bot-burst" as const, alert: true, text: "Many visits came. Nobody stayed." };
    open(detail({ ...site, crowds: [], notes: [{ ...note, ref: "device:one" }, { ...note, ref: "device:two" }] }));
    expect(within(screen.getByRole("list", { name: "Notes about these days" })).getAllByRole("listitem")).toHaveLength(2);
    expect(logged.mock.calls.join()).not.toContain("same key");
  });
});

describe("People only on the sessions chart", () => {
  const trend = { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };
  const panel = (from: BotReport | null, address = "/assets/med/growth") => render(
    <MemoryRouter initialEntries={[address]}>
      <SessionsPanel botDays={readBotDays(from, [])} title="Sessions" asset="Meadow Board" trends={[{ label: "Google Analytics", trend }] as never}
        days={28} aggregate="sum" unit="sessions" format={String} timeline={[]} />
    </MemoryRouter>,
  );

  it("is on when a link asks for it", () => {
    panel(site, peopleOnlyPath("/assets/med/growth"));
    expect(screen.getByRole("status")).toHaveTextContent("People only is on.");
  });

  it("says so whenever it is on, keeps the original numbers beside it, and turns off again", () => {
    panel(site);
    expect(document.querySelector("[data-people-only]")).toBeNull();
    press("People only");
    expect(screen.getByRole("status")).toHaveTextContent(/People only is on\. [\d,]+ likely bot visits are left out of [\d,]+\./);
    expect(document.body.textContent).toContain("All visits");
    press("All visits", screen.getByRole("group", { name: "Which visits" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector("[data-people-only]")).toBeNull();
  });

  it("says which days are not in its total, and which it still counts", () => {
    const days = site.days.filter((day) => day.date !== "2026-06-20").map((day) => ({
      ...day, truncated: day.date === "2026-06-24", provisional: day.date === "2026-06-26",
    }));
    panel({ ...site, days }, peopleOnlyPath("/assets/med/growth"));
    expect(document.querySelector("[data-people-only]")).toHaveTextContent("Jun 7 to Jul 4, 26 of these 28 days");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Notice has no report for Jun 20. Jun 24 is left out: Google Analytics does not list every visit of that day by device. Google Analytics is still counting Jun 26.");
  });

  it("offers no switch where the report cannot tell bots from people", () => {
    panel(null);
    expect(screen.queryByRole("button", { name: "People only" })).toBeNull();
  });
});

describe("the line on Overview", () => {
  const line = (from: BotReport | null) => render(<MemoryRouter><BotAnswerLine answer={readBotAnswer(from, [])} to="/assets/med/bot-detector" /></MemoryRouter>);

  it("gives the answer and the way to the page, and says nothing without an answer", () => {
    const { container, unmount } = line(site);
    expect(container.querySelector("[data-bot-answer='bots']")).toBeTruthy();
    expect(container.querySelector("[data-bot-coming]")).toHaveTextContent("Almost gone: 3 visits on Jul 4, after 980 on Jun 29. Another bot still comes, with 22 visits on Jul 4.");
    expect(screen.getByRole("link", { name: /See what to do/ })).toHaveAttribute("href", "/assets/med/bot-detector");
    unmount();
    expect(line(null).container).toBeEmptyDOMElement();
  });

  it("has the same share of likely bots as the page, with one decimal in both", () => {
    const shares = () => [...document.querySelectorAll("[data-bot-shares] [title]")].map((bar) => bar.getAttribute("title")!);
    open(detail(site));
    expect(answer()).toBe("At least 4.1% of visits look automated");
    expect(figure("bots")).toMatch(/At least 1,789\s*4\.1%/);
    expect(document.querySelector("[data-bot-shares] [role='img']")!.getAttribute("aria-label")).toMatch(/; Jun 29 at least 40%$/);
    const onPage = shares();
    expect(onPage).toContainEqual(expect.stringMatching(/^Jul 4 · at least \d\.\d%$/));
    cleanup();
    line(site);
    expect(document.querySelector("[data-bot-answer]")).toHaveTextContent("At least 4.1% of visits look automated");
    expect(shares()).toEqual(onPage);
  });

  it("says that the check failed, and not that nothing was found", () => {
    const { container } = line(failed);
    expect(container.querySelector("[data-bot-answer='failed']")).toHaveTextContent("The last check for bots failed. Notice does not know whether bots came. It tries again with the next analysis.");
  });

  it("says so when most visits are odd", () => {
    line(report({ crowds: [], visitors: [{ ...exampleVisitors(END, 1400)[3]!, visits: () => 2000 }] }));
    expect(document.body.textContent).toContain("Most visits look odd, and Notice cannot tell who made them");
    expect(screen.getByRole("link", { name: /See what to do/ })).toBeInTheDocument();
  });
});
