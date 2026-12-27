# 28 — Founder attention

*This doc defines how to tell whether Notice saves a founder's attention while
their products still improve, and holds the plan for a pilot that would measure
it. The rules are in `packages/contract/src/founder-attention.ts`; the command
that applies them is `pnpm attention:evaluate`.*

**There is no pilot evidence yet.** No founder has been asked for consent and
nobody's time has been measured. The target below is a proposal. It is not an
agreed goal, and no setting or Ntasks Goal holds its numbers.

## The proposal

> At least 80% of pilot founders with two to five live products spend at most
> 15 minutes in a typical week directing Notice, and get a verified improvement
> every four weeks.

Both parts must hold for the same founder. Little time with no improvement does
not meet it, because a founder who ignores Notice also spends little time.

## What can be said today

The proposal **cannot be decided**, for three separate reasons:

- **Time.** There is no measurement and no baseline. The release rehearsals took
  6 to 14 seconds of scripted clicks. They show that a script can finish the
  steps. They say nothing about how long a founder reads, thinks or follows up.
- **Improvements.** The second part is likely to fail before the first. A
  comparison usually runs for four to eight weeks, and most single changes on a
  site with 10,000 to 100,000 page views a month can't be measured at all
  ([doc 03](03-attribution.md)). The Trail Notes example needs 6,000 visitors
  over 84 days for one answer. If one comparison in three confirmed an
  improvement, which is an assumption, a founder would need about seven of them
  to finish every four weeks for an 80% chance of one improvement in each of
  three periods.
- **Founders.** Fewer than 17 founders can't support an 80% claim, even if
  every one of them meets it ([Pilot size](#pilot-size)).

No alternative target is suggested. The evaluator only suggests one from a
baseline in the records, and there is none.

## Definitions

### Time directing Notice

Time directing Notice is time a founder spends choosing what Notice works on,
answering it, checking what it did and following up on its work. It counts
wherever it happens: in Notice, in Ntasks, in a chat with an agent, in email or
on a call.

| Question | Rule |
|---|---|
| When does it start? | At the first interaction on a device, or at the start time the founder wrote down. |
| When does it stop? | One minute after the last interaction before a pause of more than five minutes, or at the end time the founder wrote down. A pause of five minutes or less counts in full. |
| Two devices at once? | Overlapping time counts once. |
| Which week? | Monday 00:00 to the next Monday 00:00 in the time zone the founder gave at enrolment. It stays the same when they travel. Time across midnight on Monday is split between the two weeks. |
| A typical week? | The middle week by minutes; with an even number of weeks, halfway between the two middle ones. Exactly 15 minutes meets the target. |
| Setup? | Connecting products before the first pilot week is not counted. Reconnecting or repairing anything after that is. |
| The TV Wall or an open tab? | Not counted without an interaction. |

Two other kinds of time are recorded apart:

- **Other improvement work** is the same work on the same products done without
  Notice, including doing it by hand. It is never part of the 15 minutes. It is
  added when a founder's weeks with Notice are compared with their weeks before.
- **Time on the pilot itself**, such as filling in the diary, is left out and
  reported.

Customer support, sales, bookkeeping and work Notice does not offer to do are
not recorded.

### Interventions

An intervention is one action by the founder that changes what Notice does. It
is **required** when work or safe operation was waiting and only the founder
could release it. It is **chosen** when agents would have carried on without it.

| Required | Chosen |
|---|---|
| `approval`: a change waited for permission | `goal`: set or changed a product's goal |
| `answer`: an agent's question blocked its work | `priority`: changed what comes first |
| `reconnect`: a connection only the founder can renew | `correction`: corrected something Notice had learned |
| `recovery`: a failure Notice could not restore itself | `pause`: paused or resumed work |
| | `finding`: marked or dismissed a finding |
| | `alert`: read, snoozed or tuned an alert |
| | `review`: opened a review that asked for nothing |

Interventions are reported beside the answer and do not change it. A count of
actions is not a measure of time: twelve dismissed findings can take a minute,
and one approval can take an hour of reading.

### Verified improvement

A result counts when all of these hold:

- A comparison with a group that did not get the change confirmed it, against a
  threshold set before the numbers existed.
- Notice did the work.
- The change was not reversed afterwards.
- The final result is dated inside the four weeks it is counted in, whenever the
  change shipped.

A confirmed before-and-after outcome check does not count, because other changes
could explain it. Neither does a restored failure, an agent's own report or an
unclear result. The report shows how many such results there were. The evaluator
takes results as given and computes none.

### Who is in the count

| Standing | Meaning |
|---|---|
| Met, or not met | Two to five products at enrolment, consent given, and time and results complete for every pilot week. |
| Missing evidence | Any week lacks time in Notice, time outside Notice or results, or the number of products was not recorded. The report names each week and part. |
| No consent | Consent was never asked, declined or withdrawn. No figure is worked out from any record of theirs. |
| Outside the proposal | Fewer than two or more than five products at enrolment. |

The report names every enrolled founder, by code, with their standing. A founder
with missing evidence or no consent is never counted as meeting the proposal or
failing it. A week that was recorded in full without any time is zero minutes. A
week that was not recorded is unknown.

## How the answer is reached

1. **Best and worst case.** The missing evidence is taken to have turned out
   well, then badly, as far as the recorded part allows. A founder whose
   recorded minutes are already over the limit can't be rescued by the rest.
2. **Range.** The exact 95% range (Clopper-Pearson) runs from the low end of the
   worst case to the high end of the best case.
3. **Answer.** `supported` when the whole range is at 80% or more, `not
   supported` when it is all below 80%, and `cannot be decided` otherwise. The
   reason says whether missing evidence or the number of founders prevents an
   answer.

The words of the proposal allow other readings, so the report also shows two
without changing the answer: at most 15 minutes in *every* week, and confirmed
before-and-after checks counted as verified.

**Alternative target.** Each founder is compared with their own weeks before
Notice, over all improvement work. The report shows how many founders were
already at 15 minutes or less, since a target they met before Notice shows no
saving. It suggests a percentage cut only when enough founders reached it, with
at least one verified improvement and no fewer than before, for the same 95%
range to clear 80%. A founder without a complete comparison counts as not
reaching it. The suggestion is a starting point to test on other founders. It
does not show that Notice caused the change, because there is no group without
Notice.

**Rehearsals.** Every founder and record is marked `pilot` or `rehearsal`.
Rehearsal timings are printed in their own section and never enter a count, a
range or a baseline.

## What Notice already records

Nothing Notice stores today measures time. It stores moments:

| Stored | Who and when | Why it is not time |
|---|---|---|
| A finding marked or dismissed (`item_dispositions`) | First and latest time. The person is only in the change audit. | One moment, with no start and no reading time. |
| An alert read, resolved, snoozed or tuned (`flags`) | When. One action can close several alerts. | One moment. The number of rows is not the number of actions. |
| The change audit (`workspace_mutation_audit`) | When, and the signed-in person. In a standalone installation the person is `unknown`. | It covers product, finding, alert, logged change and outcome check edits. It has no reads, task answers or settings. |
| Settings changes (`config_changes`) | When, and the named actor. | One moment. |
| Outcome checks (`watch_windows`) | When registered and closed, and the verdict. | Before-and-after results, so not verified improvements. |
| Approvals and answers in Ntasks | Who and when, in the task's history. | One moment, in another service. |
| Sign-in sessions | When a sign-in began, was renewed and ends. | An open sign-in is not use. |
| `reviewMinutes` on a task card | An estimate made before the work. | A prediction. |
| `operator` costs in the ledger | An amount for a month. | A person enters it, with no minutes. |

These rows could fill in some interventions, but reading a founder's workspace
for this needs their consent, so the pilot below uses the diary alone. They
can't give minutes: the time between two moments may be reading or may be lunch. [Doc 02](02-signal-contract.md)
names review timestamps as the source of operator minutes; no code does that,
and this doc is why it should not.

## Pilot plan

This is a plan for the owner to approve, change or reject. Nothing in it has
started.

### Who

- Two to five live products, connected to Notice, not counting demo products or
  Notice itself.
- One person directs Notice. If several do, the founder's minutes would miss
  the others' time.
- New to Notice, so the weeks before it are a real baseline.
- Products with enough visitors for at least one comparison every four weeks.
  Without that, the improvement part fails whatever Notice does. The answer then
  covers only founders like these, and the report has to say so.

Founders who decline before enrolling are not in the records. Founders who
enrol and later withdraw stay in the denominator as a code with no data.

### What is recorded

The first pilot needs **no change to Notice**. Each founder keeps a diary and the
owner's team copies it into the records file.

| Recorded | Not recorded |
|---|---|
| A code such as `founder-01`, the number of live products and a time zone | Names, email addresses, company or product names |
| Start and end of each session, and whether it was directing Notice, other improvement work or the pilot itself | What was read, typed or said; screens, pages, clicks, location |
| Time and kind of each intervention | The question, the answer or the task's text |
| Date, result and basis of each finished change | Revenue, traffic or customer data |
| Which parts of each week were recorded in full | What the founder did the rest of the time |

The list that links codes to people is kept by the owner, apart from the file.
The file stays on the owner's machine. The command reads it, sends nothing and
writes nothing.

A diary relies on people noticing their own short sessions, so it probably misses
some and makes the time look shorter. Each founder confirms every Monday that
last week is complete, or says which part is not. A week without that
confirmation is missing.

### Consent wording

Draft for the owner. It has not been approved or shown to anyone.

> We want to know whether Notice saves you time while your products still
> improve. If you agree, you will write down when you start and stop working on
> improving your products, for 4 weeks before you use Notice and 12 weeks after.
> It takes about [5] minutes a week.
>
> We keep: a code instead of your name, how many products you run, your time
> zone, the start and end of each session, whether it was about Notice, when
> Notice needed something from you, and whether each change worked.
>
> We don't keep what you read, write or say, your product names, or anything
> about your customers. Notice itself does not track you for this.
>
> Only [name] can link your code to you. The records stay on [name]'s computer.
> We delete them [90] days after the report. The report shows results by code to
> [who], and only totals to anyone else.
>
> You can stop at any time, without a reason, by writing to [address]. We then
> delete your records and keep only the fact that one founder left. Saying no,
> or stopping, changes nothing about your access to Notice or what you pay.
>
> [ ] I agree to this from [date].

Agreeing to use Notice is not consent to this. Records dated before the agreed
date are never used, and the report asks for them to be deleted.

### Baseline

Four full weeks before Notice is connected, for the same founder, products, diary
and definitions. All improvement work is recorded as other improvement work, and
results are judged by the same rule. Setup happens between the baseline and the
first pilot week. A baseline that contains time in Notice is refused.

### Length

Twelve pilot weeks, which is three four-week periods. One period would give a
single comparison barely enough time to finish.

### Pilot size

With complete evidence for everyone:

| Founders | Supports the proposal | Counts against it |
|---:|---|---|
| 5 | Never | 1 or fewer meet both parts |
| 10 | Never | 4 or fewer |
| 17 | All 17 meet both parts | 9 or fewer |
| 30 | 29 or more | 18 or fewer |
| 50 | 46 or more | 33 or fewer |

For an 80% chance of an answer, the pilot needs 48 founders if 95% of founders
really meet both parts, 113 if 90% do, 44 if 60% do and 24 if 50% do. The closer
the truth is to 80%, the more founders it takes. Missing evidence raises these
numbers.

Recommended order:

1. **10 founders.** This can show that the proposal is wrong, that the diary
   works and what the baseline looks like. It can't support the proposal.
2. **Set the goal.** The owner agrees, changes or drops the target with that
   baseline in hand.
3. **48 other founders or more**, only if the target still matters. Judge them
   on their own; adding the first ten would count the evidence that shaped the
   target.

### Stopping

- Fix the number of founders and weeks before the first one starts. Read the
  answer once, after the last founder's last week. Checking every week and
  stopping at a good moment would make chance look like support.
- A founder can stop at any time. Do not replace them.
- Stop early when the proposal can no longer be supported: of 48 founders, that
  is when 5 are certain not to meet it. This can only count against it.
- Stop at once if records hold something the consent does not name, or reach
  someone it does not name.
- Pause a founder's changes if one harms a product and is not restored. Their
  weeks still count.

### Needs the owner's approval

- The target, the reading of "typical week" and what counts as verified.
- Contacting founders, who they are, and any payment or free use offered.
- The consent wording, who holds the list of codes and how long records are kept.
- Starting the diary.
- Any change to Notice that records time. That is a tracking change, which stays
  [owner-only](../AGENTS.md#hard-invariants) and needs its own consent wording.

## What a later change would have to record

No screen, event or timer records time today, and this doc adds none. If the
owner later approves measuring in Notice instead of by diary, the change would
have to record exactly this, only for founders who agreed to it:

1. **Interactions**: the workspace, the founder's code, a random code for the
   device and the time of a key press, click, tap or scroll in Notice, at most
   one every 30 seconds. No page, text, target or address.
2. **Whether recording worked**: for each device and day, that recording was on
   and that nothing was lost. Without this, a blocked recorder looks like zero
   minutes.
3. **Interventions**: time, kind from the table above and whether something was
   waiting at that moment. Existing rows hold the time and most kinds. None
   holds whether something was waiting.
4. **Consent**: the version of the wording, when it was given and when it was
   withdrawn. Recording stops at withdrawal and the rows are deleted.

It would need a table, so a database migration; a notice on screen while
recording is on; deletion after the agreed time; and storage in the workspace's
own store, never an outside analytics service. Time outside Notice would still
come from the diary.

## Run it

```sh
pnpm attention:evaluate
pnpm attention:evaluate -- --records records.json
pnpm attention:evaluate -- --records records.json --json
```

Without a file, it says that there is no pilot evidence and prints the pilot
sizes. [`scripts/founder-attention.example.json`](../scripts/founder-attention.example.json)
shows every kind of record. It is invented and marked `rehearsal`, so it never
counts. Copy it to try the diary and the file before a pilot starts.

- `coverage` lists what was recorded in full for a founder and week:
  `notice-time`, `outside-time`, `interventions` and `results`. A part that is
  not listed is missing.
- A session is either `stated`, with a start and an end, or from a `device`, with
  the time of each interaction. `work` is `notice`, `other` or `study`.
- An improvement has a `result` (`improved`, `unclear`, `worse`, `unmeasured` or
  `reversed`) and a `basis` (`comparison`, `before-after` or `stated`).

The command refuses a file that contradicts itself: an unknown founder, a name
or email address in place of a code, two versions of one record, a week that
does not start on a Monday, or anything dated after the file was gathered.
