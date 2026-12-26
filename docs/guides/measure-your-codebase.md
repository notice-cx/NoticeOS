---
title: "Measure your codebase"
description: "Send a weekly measurement of an asset's code to Notice, and see its size over time and whether its build and tests pass."
---

# Measure your codebase

This page shows how to have Notice measure an asset's code each week and where Notice shows the result. It is written for the person who runs the asset, not only for the person who writes its code.

A product built quickly, often with AI coding tools, can grow faster than anyone reads it. Notice shows how fast the code grows beside the rest of the asset's health.

## Where Notice shows it

- **Portfolio**, then the asset's **Health** tab, then **Code**: the lines of code on the newest report's date, how much they grew or shrank in about 30 days, and a line of the last 90 days once there are three reports. The word is **Steady**, or **Growing fast** when the code grew 25% or more. Lines of code are lines that hold code, not counting blank lines, comments or tests.
- **Product health** on the TV: the same word.
- The asset's **Overview**, under **Your goal**, then **Why this check?**: **Code checks**, with **Build** and **Tests** as **passed**, **failed** or **unknown**, when the report carries them.
- **Home**, under **Worth a look**: an asset that has sent no report.

Notice stores the rest of each report without drawing it: repeated code, unused code, hard-to-change functions, the size of the tests, vulnerable packages, languages and the findings behind them.

## Before you begin

You need three things. Whoever runs your Notice installation has the last two.

- **The asset id.** Open the product’s **Settings** tab. Under **Identity**, copy the **Product ID**, such as `example.com`.
- **The asset's token.** Each asset has one secret that the installation checks on every report the asset sends; the nightly report and the codebase report use the same one. The installation keeps it in its bootstrap secrets as the asset's entry in `ASSET_TOKENS` ([Secrets and credentials](/operate/secrets-and-credentials)). The Tower never shows its value.
- **For the GitHub Action only, the ingest address.** The address at which the installation receives reports, such as `https://ingest.example.com`. It is not the Tower's address. An installation that runs on one computer and is not reachable from the internet has no such address; use the local command instead.

## Send a report

There are two ways, and both run the same measurement: it reads the files and the git history, and never installs, builds or runs the code.

### From GitHub, on every push

1. In the GitHub repository, open **Settings**, then **Secrets and variables**, then **Actions**.
2. Select **New repository secret**. Name it `NOTICEOS_ASSET_TOKEN` and paste the asset's token.
3. Select **New repository secret** again. Name it `NOTICEOS_INGEST_URL` and paste the ingest address.
4. Save this workflow file in the repository as `.github/workflows/codebase-report.yml`, with your asset id in place of `example.com`:

   ```yaml
   name: Codebase report
   on:
     push:
       branches: [main]
     schedule:
       - cron: "17 4 * * 1"
     workflow_dispatch:
   permissions:
     contents: read
   jobs:
     codebase-report:
       runs-on: ubuntu-latest
       steps:
         - uses: actions/checkout@v4
           with:
             fetch-depth: 0
         - uses: notice-cx/NoticeOS/.github/actions/codebase-report@main
           with:
             asset: "example.com"
             ingest-url: ${{ secrets.NOTICEOS_INGEST_URL }}
             token: ${{ secrets.NOTICEOS_ASSET_TOKEN }}
   ```

5. Commit the file to `main`.

The workflow runs on every push to `main`, every Monday at 04:17 UTC, and when you select **Run workflow** on the repository's **Actions** tab. `fetch-depth: 0` checks out the whole history; without it the three counts of changes in the last 30 days are not measured. When either secret is missing, as on a pull request from a fork, the report is not sent: it is kept on the workflow run as the artifact `noticeos-codebase-report` for 30 days. The action's own page lists its other inputs: [the codebase report action](https://github.com/notice-cx/NoticeOS/tree/main/.github/actions/codebase-report).

### Send build, test and package-audit results

The measurement reads files and never builds the code, runs its tests or audits its packages, so the build, the tests and the count of vulnerable packages come from steps your workflow already runs. Each is optional; a result the workflow does not send is stored as not measured. Give each step an `id`, give the report step <span v-pre>`if: ${{ !cancelled() }}`</span> so it still runs after a failed build or test, and pass the action three inputs: `build-passed` and `tests-passed` take the step's outcome (`success` or `failure`), and `vulnerable-dependencies` takes a count, for example the number of entries under `vulnerabilities` in `npm audit --json`. A step that was skipped, such as the tests after a failed build, leaves its figure not measured.

```yaml
      - run: npm ci
      - id: build
        run: npm run build
      - id: test
        run: npm test
      - id: audit
        if: ${{ !cancelled() }}
        run: |
          npm audit --json > audit.json || true
          echo "count=$(jq '.vulnerabilities | length' audit.json)" >> "$GITHUB_OUTPUT"
      - if: ${{ !cancelled() }}
        uses: notice-cx/NoticeOS/.github/actions/codebase-report@main
        with:
          asset: "example.com"
          ingest-url: ${{ secrets.NOTICEOS_INGEST_URL }}
          token: ${{ secrets.NOTICEOS_ASSET_TOKEN }}
          build-passed: ${{ steps.build.outcome }}
          tests-passed: ${{ steps.test.outcome }}
          vulnerable-dependencies: ${{ steps.audit.outputs.count }}
```

### From the computer that runs Notice {#from-the-computer-that-runs-noticeos}

1. Check that the installation is running: `pnpm os:status`.
2. In your Notice checkout, run, with the asset id and the folder that holds the asset's code:

   ```sh
   pnpm os:codebase-report -- --asset example.com --repo /path/to/your/code
   ```

The command reads the asset's token from the installation's own secrets, so you do not type it. For a repository that holds more than one product, add `--paths apps/site` with the folders to measure, separated by commas. Run it again whenever you want a new report; a second report on the same day is kept as that day's newer version.

The command does not build the code, run its tests or audit its packages. To send those results, run the steps yourself first and add one `--measure` for each: `build_passed` and `tests_passed` take `success` or `failure`, and `vulnerable_dependencies` takes a count.

```sh
pnpm os:codebase-report -- --asset example.com --repo /path/to/your/code \
  --measure build_passed=success --measure tests_passed=failure --measure vulnerable_dependencies=3
```

## Reconstruct earlier history

`os:codebase-history` prepares older source snapshots and release markers locally.
Its default mode reads local Git history and writes a preview. It does not read
the running installation, fetch Git history, execute asset code or contact providers.

Use a complete local clone and a measurement image pinned to its published digest.
Use that same image and these Notice scripts for the current report and the
historical measurements. Keep `--paths` identical. The preview freezes the
exclusion and test patterns from `.noticeos-codebase.json` at the selected ref.

```sh
pnpm os:codebase-history -- --asset example.com --repo /path/to/your/code \
  --image ghcr.io/example/measure@sha256:<64-hex-digest> --out /tmp/codebase-history \
  --from 2026-08-04 --to 2026-11-01 --step-days 7 \
  --releases _releases/releases.jsonl
```

Review `/tmp/codebase-history/plan.json`. It lists each cutoff, selected commit,
commit date, release record, rejected registry line and recovered gate evidence.
The default range is 90 days ending yesterday, sampled weekly, plus a cutoff
30 days before the end. Release days between samples add the last effective
recorded release revision for that day. Unchanged days can select the same
commit at different cutoffs. `--revision <full-sha>` selects one reachable
revision for the chosen dates. Missing history appears as a missing point;
a shallow clone stops reconstruction. The command never fetches automatically.

Run the same command with `--measure` to prepare `bundle.json`. The local Docker
daemon must already have the pinned image. Each measurement runs with networking
disabled against an isolated, read-only checkout, a separate immutable Git index
for that snapshot, and the same measuring program and settings. Its 30-day Git
counts end at the snapshot cutoff. The command leaves the source repository's
working files, index and configuration unchanged. Plans allow at most 100 snapshots
over 366 days and 500 release records.

To continue an interrupted run, use the existing output folder with `--resume`:

```sh
pnpm os:codebase-history -- --asset example.com --repo /path/to/your/code \
  --image ghcr.io/example/measure@sha256:<64-hex-digest> \
  --out /tmp/codebase-history --resume --measure
```

Resume uses the saved commits, cutoffs, paths, exclusions, release records and
verification evidence, even if the source repository has newer commits. It keeps
the saved plan and valid completed reports and measures only missing reports.
Omit date, ref, revision, path, release and gate-policy options: those selections
are already in the plan. The asset, image and measuring program must still match.
To change the plan, choose a new output folder.

The existing detached-worktree pre-push convention is recognized from versioned
`.husky/pre-push`, `scripts/git-hooks/pre-push`, `package.json` and its release
verification scripts. A matching release-registry entry recovers passing builds
and tests only for that exact gated commit. The preview records the source blob
hashes and command. No new passing-check file is required. Unknown hook versions,
intermediate commits and missing audit records stay not measured. For another
workflow, `--gate-policy` accepts reviewed source fingerprints and their covered
checks; it never runs the declared command.

After preparing and verifying the files locally, obtain approval for the specific
installation read and import before an agent runs either command below:

```sh
pnpm os:codebase-history -- --import /tmp/codebase-history/bundle.json \
  --config /absolute/path/to/stack.json
pnpm os:codebase-history -- --import /tmp/codebase-history/bundle.json \
  --config /absolute/path/to/stack.json --apply
```

The first command previews against the selected store. The second applies the
same bounded batches. Both require the updated installation. The import skips
existing report days, and preserves the newest report and its revisions. A retry
skips completed records. A later normal report can be compared with a
compatible imported baseline.

Snapshot date, commit date, actual measurement time and import time remain
separate. Tool image,
program and path/exclusion settings must match for comparisons. An initial report
without this provenance remains visible, but cannot silently compare with the
new instrument; send a current report with the same pinned image and settings
after approval. The comparison still requires a baseline 28–45 days earlier.

Release markers retain their registry source, commit, branch and page-change
counts. `recordedAt` means **Release recorded**, after the local gate and before
the push; it does not confirm a deployment. `deployedAt`, when supplied by a
confirmed deployment record, uses the confirmed time. Superseded attempts and
same-commit retries collapse on read, and an entry lists the commits it replaced.
Existing deploy annotations remain visible. One of the same commit stands for the
imported release, unless another release or deploy came in between: going back to
an older commit is a deploy of its own, and both keep their dates.
The release marks show on the Overview and Growth charts and in the asset's
**Timeline**; releases on one day share a mark that names each. The charts support inspection of timing
associations; they do not measure a causal effect.

## Leave folders out

The measurement already leaves out dependencies, build output, lockfiles, minified and generated files, documentation and images. To leave out more, or to mark more files as tests, add a file named `.noticeos-codebase.json` at the root of the repository:

```json
{ "exclude": ["legacy/", "src/generated"], "tests": ["qa/**"] }
```

- `exclude` lists folders and files to leave out of every measure.
- `tests` lists files to count as tests: they leave the lines of code and count toward the size of the tests.
- A pattern without a slash matches a file or folder name anywhere; a pattern with a slash starts at the repository root. `*` matches within one folder and `**` across folders.

Any other key, or a value that is not a list, stops the measurement with a message. The full list of files left out by default is in [the measurement image's README](https://github.com/notice-cx/NoticeOS/tree/main/deploy/codebase-report#which-files-are-measured).

## "Not measured"

A figure the report did not measure is left out with its reason, such as "Unused code is checked in JavaScript, TypeScript and Python only." It is never stored as 0. The common reasons:

- **Unused code** is checked only in JavaScript, TypeScript and Python. Unused packages are not measured yet.
- The three counts of changes in the last 30 days need the whole history; a GitHub checkout without `fetch-depth: 0` has only the latest commit.
- The build and the tests come from workflow inputs, the local command's `--measure`, or exact-revision recorded gate evidence during reconstruction. The count of vulnerable packages requires an actual audit result.
- **Code** shows **No comparable report from a month before** until there is a report 28 to 45 days older than the latest, measured by the same tools over the same folders.

## Verify

- The workflow run, or the command, ends with the report stored, and **Code** on the asset's **Health** tab shows the lines of code instead of **Set up the code report →**.
- After a second report at least 28 days later, it shows how much the code grew or shrank.

## If it didn't work

- `The ingest refused the report (401)` means the token does not match the asset id. Check `asset` against **Product ID** in the product’s **Settings** tab. Confirm the token with whoever runs the installation.
- `The ingest refused the report (422)`: the installation does not accept this report's shape, usually because it runs an older version. Whoever runs it updates it with `pnpm os:update`.
- The workflow run succeeds but nothing arrives: one of the two secrets is missing, and the report was kept as the artifact `noticeos-codebase-report` on the run.
- The local command stops with `The app is not running`: start the installation, then run the command again.

Why Notice measures these figures: [doc 27, Codebase health](../27-codebase-health.md). The report's exact shape: [doc 02, Signal contract](../02-signal-contract.md#codebase-report).

## Next steps

- [Portfolio](/tower/sites)
- [Alerts](/tower/alerts)
- [Send your own report](/guides/send-your-own-report)
