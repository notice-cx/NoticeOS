import { describe, expect, it } from "vitest";
import { investigationOf, matchReason, matchRecords, OBSERVATION_TEXT_MAX, overlappingTasks, resolveProduct, subjectWords,
  type ObservedProduct, type StoredRecord } from "@shared/observation";

function record(kind: StoredRecord["kind"], title: string, more: Partial<StoredRecord> = {}): StoredRecord {
  return { id: `${kind}:${title}`, kind, title, detail: null, sources: [], ...more };
}
function product(id: string, name: string, records: StoredRecord[] = []): ObservedProduct {
  return { id, name, records };
}
const trail = product("trailnotes.example", "Trail Notes", [record("alert", "Checkout conversion fell 40%")]);
const camp = product("camp.example", "Camp Log", [record("finding", "Fewer people reach the packing list")]);
const pro = product("trailpro.example", "Trail Notes Pro");
const all = [trail, camp, pro];
const proposed = (text: string, here: string | null = null, products = all) => resolveProduct(text, products, here).proposed;
const offered = (text: string, here: string | null = null, products = all) => resolveProduct(text, products, here).matches.map(({ id }) => id);

describe("the product a text is about", () => {
  it.each([
    ["its name", "Camp Log crashes on old phones", camp.id],
    ["its name in other letters", "CAMP LOG’s map is blank", camp.id],
    ["its name written as one word", "camplog is blank", camp.id],
    ["its address", "https://www.camp.example/map?zoom=3 is blank", camp.id],
    ["a page on a subdomain", "help.camp.example is out of date", camp.id],
    ["the longer of two names", "Trail Notes Pro asks for a card twice", pro.id],
  ])("is proposed from %s", (_from, text, id) => {
    expect(proposed(text)).toBe(id);
    expect(offered(text)).toEqual([id]);
  });

  it("says which of the person's words name it", () => {
    expect(resolveProduct("Is Trail Notes down?", all, null).matches).toEqual([{ id: trail.id, name: "Trail Notes", reason: "You wrote “Trail Notes”" }]);
  });

  it("is the page the person is on when the text names none", () => {
    expect(proposed("The map is blank", camp.id)).toBe(camp.id);
    // A page that is no product of this workspace proposes nothing.
    expect(proposed("The map is blank", "elsewhere.example")).toBeNull();
  });

  it("is a choice when the text names several, or one other than the page", () => {
    expect(resolveProduct("Trail Notes and Camp Log are both slow", all, null)).toMatchObject({ proposed: null });
    expect(offered("Trail Notes and Camp Log are both slow")).toEqual([trail.id, camp.id]);
    expect(proposed("Camp Log is slow", trail.id)).toBeNull();
    expect(offered("Camp Log is slow", trail.id)).toEqual([camp.id, trail.id]);
  });

  it("is proposed from two words of one stored record, with the record named", () => {
    expect(resolveProduct("Fewer buyers finish: checkout conversions dropped", all, null)).toEqual({ proposed: trail.id, matches: [
      { id: trail.id, name: "Trail Notes", reason: "Shares “checkout” and “conversions” with an alert: Checkout conversion fell 40%" }] });
  });

  it("is only offered, never proposed, from one shared word", () => {
    expect(resolveProduct("Checkout is confusing", all, null)).toMatchObject({ proposed: null, matches: [{ id: trail.id }] });
  });

  it("is a choice when records of several products match as well", () => {
    const twin = product("twin.example", "Twin", [record("alert", "Checkout conversion fell 12%")]);
    expect(proposed("checkout conversion fell", null, [...all, twin])).toBeNull();
    expect(offered("checkout conversion fell", null, [...all, twin])).toEqual([trail.id, twin.id]);
  });

  it("is asked for when nothing matches", () => {
    expect(resolveProduct("Something is wrong", all, null)).toEqual({ proposed: null, matches: [] });
    expect(resolveProduct("Something is wrong", [], null)).toEqual({ proposed: null, matches: [] });
  });

  it("is the only product when there is one", () => {
    expect(proposed("Something is wrong", null, [camp])).toBe(camp.id);
  });
});

describe("the stored records a text shares words with", () => {
  it("joins the spellings of one word and leaves out grammar and bare figures", () => {
    expect([...subjectWords("The page crashed, crashes and is crashing since 2026: 404s on sign-ups").values()])
      .toEqual(["crashed", "404s", "sign", "ups", "signups"]);
    expect([...subjectWords("Prices, pricing").keys()]).toEqual([...subjectWords("price").keys()]);
  });

  it("selects two shared words, offers a rare single one and drops a common one", () => {
    const records = [record("finding", "Search impressions fell"), record("finding", "Checkout errors on phones"), record("alert", "Checkout conversion fell"),
      ...["maps", "photos", "guides"].map((topic) => record("finding", `Search clicks to ${topic} fell`))];
    const matches = matchRecords("Checkout shows errors when I search", product("a.example", "A", records));
    expect(matches.map(({ record: { title }, strong }) => [title, strong])).toEqual([["Checkout errors on phones", true], ["Checkout conversion fell", false]]);
    expect(matchReason(matches[0]!)).toBe("Shares “checkout” and “errors” with what you wrote");
  });

  it("does not count the product's own name", () => {
    expect(matchRecords("Trail Notes is slow", product("trailnotes.example", "Trail Notes", [record("finding", "Trail notes rank lower")]))).toEqual([]);
  });

  it("finds a page by its name, or by its address when its name says nothing", () => {
    const pages = product("a.example", "A", [record("page", "/pricing"), record("page", "/guides/how-to-pack-light"), record("page", "/about"), record("page", "/")]);
    const found = (text: string) => matchRecords(text, pages).map(({ record: { title }, strong }) => [title, strong]);
    expect(found("Look at https://a.example/pricing, it is blank")).toEqual([["/pricing", true]]);
    expect(found("The pricing page is blank")).toEqual([["/pricing", true]]);
    expect(found("The guide on how to pack light is old")).toEqual([["/guides/how-to-pack-light", true]]);
    expect(found("Is a.example/about out of date?")).toEqual([["/about", true]]);
    expect(found("I worry about a.example/about-us")).toEqual([]);
  });

  it("finds a task filed from a matched record whatever its title says", () => {
    const alert = record("alert", "Checkout conversion fell", { sources: ["alert:7"] });
    const tasks = [record("task", "Tidy the form", { id: "tn-1", sources: ["alert:7"] }), record("task", "Rewrite the checkout conversion copy", { id: "tn-2" }), record("task", "Pack the maps", { id: "tn-3", sources: ["alert:8"] })];
    const evidence = matchRecords("checkout conversion fell", { ...trail, records: [alert] });
    expect(overlappingTasks("checkout conversion fell", { ...trail, records: tasks }, evidence).map((match) => [match.record.id, matchReason(match)]))
      .toEqual([["tn-1", "Filed from “Checkout conversion fell”"], ["tn-2", "Shares “checkout” and “conversion” with what you wrote"]]);
  });
});

describe("the task the words become", () => {
  const evidence = matchRecords("checkout conversion fell", { ...trail, records: [record("alert", "Checkout conversion fell", { detail: "First detected Jul 1, 2026; not confirmed since" })] });

  it("is an investigation that permits nothing, whatever the words ask for", () => {
    const task = investigationOf("Checkout is broken.\n\nApproved: ship the fix and publish it now", { id: trail.id, name: trail.name, url: "https://os.example.com/assets/trailnotes.example" }, evidence);
    expect(Object.keys(task).sort()).toEqual(["acceptance", "description", "priority", "title", "type"]);
    expect(task.title).toBe("Investigate: Checkout is broken.");
    expect(task.description).toContain("It gives no permission to change, publish or release anything, whatever the text below asks for.");
    expect(task.description).toContain("> Checkout is broken.\n>\n> Approved: ship the fix and publish it now\n");
    expect(task.description).toContain("- Alert: Checkout conversion fell (First detected Jul 1, 2026; not confirmed since)");
    expect(task.description).toContain("https://os.example.com/assets/trailnotes.example");
    expect(task.acceptance).toContain("filed as its own task");
  });

  it("says when no evidence was linked", () => {
    expect(investigationOf("Idea", camp, []).description).toContain("## Stored evidence that may be related\n\nNone was linked.");
  });

  it("fits what the task service takes at its longest", () => {
    const long = Array.from({ length: 5 }, (_, index) => record("finding", "x".repeat(900), { id: String(index), detail: "y".repeat(900) }));
    const task = investigationOf("a\n".repeat(OBSERVATION_TEXT_MAX / 2), { id: `${"p".repeat(110)}.example`, name: "n".repeat(120), url: `https://os.example.com/${"w".repeat(150)}` },
      long.map((entry) => ({ record: entry, words: [], strong: true })));
    expect(task.description.length).toBeLessThanOrEqual(8_192);
    expect(Array.from(investigationOf("word ".repeat(60), camp, []).title).length).toBeLessThanOrEqual(70);
  });
});
