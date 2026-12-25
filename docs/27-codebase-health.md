# 27 — Codebase health

*This doc describes why NoticeOS measures each asset's code, which measures it
keeps and how a measurement reaches the store.
The operator's guide is [Measure your codebase](guides/measure-your-codebase.md);
the envelope is in [doc 02](02-signal-contract.md#codebase-report).*

## Why measure the code

Many assets in a portfolio are built quickly, often with AI coding tools, by
people who then have to keep them running. The cost of that upkeep is in the
code: every copy of a component is fixed separately, every unused file is still
read, built and updated, and a function with many branches breaks in one place
when it is changed in another. None of this shows in traffic or revenue until a
change takes a week instead of an hour.

A report records the code's size, four of its costs and three checks the
asset's own workflow runs: whether the build passed, whether the tests passed
and how many packages have a known vulnerability. It records counts and passes.
It gives no score and no grade.

The Tower shows the size and its change in about 30 days as **Code** on the
asset's **Health** tab and as **Product health** on the TV, and the build and
test results as **Code checks** under **Your goal** on the asset's **Overview**. No page draws the
other measures or the findings; the store keeps them.

## The measures, and why these

One report holds up to twenty-three measures (`CODEBASE_MEASURES` in
`packages/contract/src/codebase-measures.ts`, which also holds the label and
one-sentence meaning of each). Five kinds are counted from the files, and
three checks are passed in by the sender.

| Kind | Measures | Tool |
|---|---|---|
| **Lines of code** | `code_lines`, with `comment_lines`, `files` and `languages` | scc |
| **Repeated code** | `duplication_percent`, with `duplicated_lines` and `duplicate_blocks` | jscpd |
| **Unused code** | `unused_files` + `unused_exports` + `unused_dependencies`, whichever were measured | jscpd `--dead-code` |
| **Hard-to-change functions** | `complex_functions` (cyclomatic complexity above 15), with `functions`, `max_function_complexity` and `mean_function_complexity` | lizard |
| **Test coverage by size** | `test_ratio` = `test_lines` ÷ `code_lines` | scc |

The report also counts the last 30 days of change from git (`commits_30d`,
`files_touched_30d`, `large_commits_30d`, the last being commits that touched
20 files or more) and the packages a project installs by name
(`dependencies_direct`).

These were chosen because each one:

- **is counted from the files alone**, by a widely used tool, without
  installing, building or running the project. A measure that needs the code to
  run, such as test coverage by executed lines, would need the project's own
  toolchain and secrets, and would run code the installation did not write.
- **matches a cost an operator recognises** in plain words: more to read,
  copies to fix separately, files kept for nothing, functions that break when
  touched, tests that catch mistakes.
- **reads the same on any asset** where its tool applies. Lint warnings depend
  on each repository's own configuration and cannot be compared across assets;
  a combined maintainability score hides which of its parts moved.

Tests are measured apart from the code: `code_lines` excludes test files, so a
week of new tests does not read as growth, and `test_ratio` can exceed 1.

### The three checks the sender passes in

| Check | Measure | Unit | Where it comes from |
|---|---|---|---|
| **Build** | `build_passed` | `pass`: 1 passed, 0 failed | the outcome of the workflow's build step |
| **Tests** | `tests_passed` | `pass`: 1 passed, 0 failed | the outcome of the workflow's test step |
| **Vulnerable packages** | `vulnerable_dependencies` | `count` | the count from the workflow's package audit, such as `npm audit` |

These are the exception to the first reason above: a build, a test run and an audit
need the project's own toolchain, so the image never runs them. The sender runs
them in its own workflow and passes each result to the image, as the action's
`build-passed`, `tests-passed` and `vulnerable-dependencies` inputs or as
`--measure key=value` on `measure.mjs` and `pnpm os:codebase-report`. A step
that was skipped or cancelled sends nothing, and its figure is unmeasured.

### The test checks the sender names

The report can also carry `checks`: the names of the automated test checks the
sender's workflow runs on a change, such as `unit tests` or `browser journeys`,
up to 30. The sender lists them, as the action's `checks` input or as
`--check <name>` on `measure.mjs`; the image does not read them from the
repository's workflow files. `checks: []` (the action's `checks: none` or
`--no-checks`) states that the sender runs no test checks. A report with no
`checks` says nothing about them, which is unknown, not none;
`pnpm os:codebase-report` sends no checks.

## Absent means unmeasured

Every measure in the envelope is optional. A measure a tool did not produce is
left out, never written as 0: jscpd's unused-code check covers JavaScript,
TypeScript and Python only, unused packages are not measured by any tool in the
image, a shallow checkout has no 30-day history, and the three checks are
absent unless the sender supplies results or reconstruction recovers exact-revision
build/test evidence from a recorded release gate. The report lists each
absent measure under `unmeasured` with a sentence that says why.

The rule holds at every step:

- The contract accepts a report with any measure missing
  (`packages/contract/src/codebase.ts`).
- The Tower reads a stored measure only when it is a number the contract accepts
  for that key (`apps/tower/worker/codebase-history.ts`); anything else is
  unmeasured.
- A findings list a tool did not produce is left out of the envelope, which
  differs from an empty list: the first is unmeasured, the second found nothing.

## Tool versions and the pinned image

The measurement runs in one image, `deploy/codebase-report`, which pins scc,
jscpd and lizard by version and SHA-256 digest; the release workflow publishes
it as `ghcr.io/notice-cx/noticeos-codebase-report`. A new tool version can count
the same code differently, so:

- a tool version changes only in a commit that changes the Dockerfile;
- every report records the versions that produced it under `tools`, with the
  image digest when the run knew it and a profile hash of the measuring program
  and its path/exclusion settings.

Historical reconstruction requires a digest-pinned image. Comparisons require
matching tools, image, profile and measured paths, so no change is calculated
from incompatible measurements.

## Reconstructed reports and release history

`scripts/codebase-history.mjs` prepares a local Git sampling plan and isolated
static measurements. The [operator guide](guides/measure-your-codebase.md#reconstruct-earlier-history)
describes preview, measurement and import. Historical reports keep their cutoff
under `history.effectiveAt`, actual measurement time under `generatedAt`, commit
time under `repository.committedAt`, and import time in the stored `received_at`.
Their 30-day change counts end at the cutoff.

`POST /api/codebase-history` accepts bounded, asset-authenticated batches. It
previews unless `apply=true`, skips existing report days, preserves the newest
report, and changes no alert. A later normal report can use an
imported compatible baseline. Reports sent through the normal endpoint cannot
carry reconstruction metadata.

Release registry records use the existing append-only annotation store. Readers
collapse superseded attempts and retries, retain existing confirmed deployments,
and distinguish a pre-push `recordedAt` from a confirmed `deployedAt`. Growth and
Overview draw the releases on their own reporting calendar, and **Timeline** keeps
the exact source times, commit and available change counts.

## The comparison

A change "in 30 days" compares the latest report with the asset's report
nearest 30 days earlier, between 28 and 45 days earlier, the older of two at the
same distance. Outside that span there is no comparison, and **Health** shows
**No comparable report from a month before**. `pickComparisonReport` makes that
choice.

A codebase report raises no alert. The nightly asset check closes the alerts
that earlier releases raised from these reports. The rules that raised them and
their thresholds (`evaluateCodebaseRules`) remain only for the demo's sample
history.

## What is not stored

A report never carries source text. Findings are repository-relative paths,
line numbers and function names; a path is at most 512 characters, relative,
with no `..` segment, backslash or control character. Every list is bounded
(20 repeated blocks of at most 10 files, 20 functions, 50 unused items, 10
largest files, 12 languages) and the body is at most 256 KiB.

Findings name where to look and hold none of the code itself. Keeping code
out of the store means a report from a private repository puts no source in the
installation's database, its backups or the demo, and a report's size stays
bounded however large the repository is.

## Two ways to send a report

The same image produces the same envelope in each case; only the way it
reaches the store differs. Each sends it to `POST /api/codebase-report` with the
asset's token from `ASSET_TOKENS`, the same token and route checks as the nightly
report ([doc 11](11-integrations.md#credential-naming-—-the-asset-token-convention)).

| Way | Runs where | How it reaches the store |
|---|---|---|
| GitHub Action (`.github/actions/codebase-report`) | the asset's repository, on push to `main`, weekly and on demand | posts to the installation's ingest address when both the address and the token are set as repository secrets; otherwise keeps the report as a workflow artifact |
| `pnpm os:codebase-report` (`scripts/codebase-report.mjs`) | the computer that runs the installation | runs the image through the installation's Docker in the app container's network and posts to the ingest on that container's loopback |

The Tower does not receive reports at its own address. A standalone installation
receives `POST /api/pulse` and `POST /api/codebase-report` only on the app
container's loopback, so a GitHub Action can reach it only when the installation
publishes an ingest address of its own; otherwise the local command sends the
report. The workflow therefore reads the address from a repository secret.

## Where it lives

| Part | Path |
|---|---|
| Envelope and limits | `packages/contract/src/codebase.ts` |
| Measures, labels, comparison | `packages/contract/src/codebase-measures.ts` |
| Measurement image | `deploy/codebase-report/` |
| GitHub Action | `.github/actions/codebase-report/` |
| Local command | `scripts/codebase-report.mjs` (`--measure` passes the three checks to the image) |
| Route, store write | `workers/ingest/src/routes/codebase-report.ts`, `workers/ingest/src/codebase.ts` |
| Table and current view | `db/postgres/migrations/0016_codebase_reports.sql` (`noticeos.codebase_reports`, `noticeos.current_codebase_reports`) |
| Tower read | `apps/tower/worker/codebase-history.ts` (lines per day, newest build and test results), `apps/tower/worker/card-readings.ts` (the newest report against the one about a month before) |
| Screen | `apps/tower/src/routes/asset-detail/HealthTab.tsx` |
