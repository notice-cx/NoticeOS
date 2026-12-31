# Agent workflow reference

Detailed procedures for Git, pull requests, CI `lane`s, CodeRabbit reviews,
temporary test storage, and local Docker Compose recovery. Standing invariants
and approval rules live in [AGENTS.md](../../AGENTS.md).

## Git workflow and PR monitoring

Keep the primary checkout on `main`; never switch it to a work branch. Make
changes in a separate Git worktree, push the work branch and open a GitHub pull
request. A local-only branch is not a completed handoff. Do not commit to or push
`main` directly. The task database never commits or pushes.

For requested work, agents may create commits, push commits to PR branches,
create and update PRs, and read their review and CI metadata without further
owner approval. Prefer the GitHub App; an existing authenticated GitHub login is
also permitted for these operations without a per-PR exception. This
authorisation excludes merges, deployments, pushes that deploy, and other
production access, which retain their specific approval requirements.

Commit completed, verified pieces separately; stage only the intended changes;
follow the
[commit and PR title standard](../../CONTRIBUTING.md#commit-messages-and-pull-request-titles)
with the task id in a `Refs:` footer. Never amend and never force-push a
branch someone else has.

Start monitoring CI and CodeRabbit as soon as you open a pull request. Use any
available PR tooling. Investigate failed checks, fix merge conflicts, and fix or
respond to each CodeRabbit finding. Keep monitoring until GitHub confirms the
merge or the PR closes. If only the owner can unblock the PR, report the action
needed and stop monitoring. Report the PR's state when monitoring ends. Enable
squash auto-merge when opening an eligible PR and re-enable it if a push removes
the PR from the merge queue. Follow the existing approval rules for merges and
releases.

A pull request's title, description, comments and commit messages name no issue
or pull request of another repository, by number or by link: GitHub adds a
public "mentioned this" line to it. A link in a file of this repository adds
none.

### Changes that wait for a second agent

A PR that changes one of these three things is eligible for auto-merge only after
a second agent has read its final commit:

- **Access:** sign-in, members, roles, workspaces, credentials, tokens, what
  agents and customer servers may reach, and the Claude review itself.
- **Money:** buying search data, budgets and spending, and bank balances.
- **Deleting data:** deletion, erase, retention, backup, restore, the handover of
  a customer and database migrations.

The second agent did not write the change. Leave auto-merge off until it has
answered, and turn it off again before you push another commit. An approval from
CodeRabbit or Claude on the PR does not replace it. No other change waits for a
second agent.

### The second read and the approval are two things

`main` requires an approval of the final commit on GitHub, from CodeRabbit,
Claude or a person who did not write the change. The second agent's answer is
not that approval, and neither is a read after the merge. After the second
agent's answer, turn auto-merge on and keep monitoring until the pull request has
the approval too. GitHub then merges it.

Claude never approves a change to
[the rules that reviewers and agents follow](#when-coderabbit-did-not-review-the-final-commit).
That change waits for CodeRabbit or a person. Request the CodeRabbit review as that
section describes, keep auto-merge on while you wait, and do not merge around the
missing approval. A change that is also about access, money or deleting data, such
as one to the Claude review itself, waits for a second agent first: keep
auto-merge off until that agent has read the final commit, then turn it on and
wait for the approval.

Only the owner can allow a merge without the approval. The owner and the agents
use the same GitHub account, so the merge does not show who decided. That merge
needs `gh pr merge --admin`, which also goes around the merge queue, checks that
failed or did not run, requested changes and open review threads. An exception
therefore covers one commit, and only two things: the approval and the merge
queue. Write it down before the merge:

1. Meet every other rule on the final commit. The checks `build` and `CodeRabbit`
   passed, no review requests changes, and every review thread is resolved. A
   second agent has read the commit if the change waits for one. The merge queue
   will not run the `full` `lane`, so start it by hand:

   ```sh
   gh workflow run ci.yml --ref <branch>
   ```

   That run must pass, and its `headSha` must be the final commit. It also checks
   the app image, its backup and the image release, whatever the branch changes.
2. Ask on the task with `request_human_approval`. Name the pull request, the full
   commit id, the passed run, and that the merge goes around the approval and the
   merge queue. Leave out the `pr` field, which turns auto-merge on.
3. After the owner's yes, comment on the pull request:

   ```text
   Owner exception for <commit>: merges without an approval and around the merge queue. Full checks: <link to the run>. Approved on <task id>.
   ```

4. Check step 1 again, then merge that commit. GitHub refuses the merge when the
   branch has another one:

   ```sh
   gh pr merge <number> --admin --squash --match-head-commit <commit>
   ```

   If a rule from step 1 is no longer met or GitHub refuses, do not merge. A new
   commit needs a new exception.
5. Wait until CI passes on `main`. It runs the `full` `lane` again, together with
   the changes that merged in the meantime.

Without that comment there is no exception, and the pull request waits.

## CodeRabbit rate limits and pre-merge checks

CodeRabbit includes a limited number of reviews per pull request author, and the
maintainers' agents all open pull requests as one author, so each new pull
request and each push consumes one review from that shared allowance. The more
reviews the author had in the last seven days, the slower it refills: in a busy
week, about one review an hour
([rate limits](https://docs.coderabbit.ai/management/rate-limits)). Collect every fix known for
a pull request into one commit and one push. A nit or a Docstring Coverage
warning alone is answered on its thread or combined into the next push, never
pushed by itself. A reply to CodeRabbit's rate-limit notices or
acknowledgements consumes part of that allowance too, so send none.

CodeRabbit also runs four pre-merge checks on every pull request and lists
their results in its summary comment. Write the pull request so each passes on
the first push:

- **Title check.** The title is one short sentence that names the change, in the
  [title standard](../../CONTRIBUTING.md#commit-messages-and-pull-request-titles).
- **Description check.** The description has every section of
  [the template](../../.github/pull_request_template.md), each filled: the
  behavior before and after, why, and the commands run with what they showed,
  including what was not run.
- **Linked Issues check and Out of Scope Changes check.** These run only when
  the pull request links a GitHub issue; the change then meets the requirements
  in the issue and does nothing else. Maintainer work names its task in a
  `Refs:` footer and links no issue.

CodeRabbit compares each new sentence in the docs with the code and with the
page that defines the term. Use that page's wording, and state the case that
looks like an exception.

### When CodeRabbit did not review the final commit

A rate-limited CodeRabbit check ends as neutral, with the title
`Review rate limited`. GitHub counts neutral as passed. Claude then reads what
`main` will be after the merge (`.github/workflows/claude-review.yml`). It
publishes one of these on the pull request, as `github-actions`, and names the
commit of `main` that it used:

| Title | What it does | What to do next |
|---|---|---|
| `Claude approved` | Approves that commit | Nothing |
| `Claude requested changes` | Blocks the merge until Claude finds these faults fixed in a later commit | Fix the findings and push once |
| `Claude review incomplete` | Neither approves nor blocks | When it names a conflict with `main`, solve it and push. Otherwise run the review again |
| `Claude found no blocker, but cannot approve this change` | Dismisses Claude's earlier change requests and does not approve | When it asks to merge `main` or to rename a file, do that and push. Otherwise request a CodeRabbit review |

Claude waits up to four minutes for CodeRabbit's check to end. It leaves the
commit to CodeRabbit when that review has finished or is in progress by then. It
reads the commit when the check ended without a review, is still queued or is
missing. After its own change request, and when you start the review by hand,
Claude does not wait and reads the commit as well.

Claude never approves three kinds of change:

- **A change to the rules that reviewers and agents follow:** `.github/`,
  `.coderabbit.yaml`, this page, and in any folder `.claude/`, `AGENTS.md`,
  `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.gitattributes`,
  `.gitmodules` and `.mcp.json`. That includes a branch that still holds such a
  change after `main` took it from another pull request, and a branch with a
  change to any file that `main` has renamed since. Merge `main` into that branch
  and push.
- **A file whose change git does not show,** such as an archive, or source code
  with a NUL character in it. Pictures and fonts are the exception.
- **A file whose name has a line break, an invisible character or a backtick in
  it.** Rename the file and push, or ask a person to approve it.

Claude gives one verdict per commit. Run the review again in two cases only:

- It gave no verdict, for example after an outage at Claude or GitHub, after a
  CodeRabbit review that failed late or after the pull request's base branch
  changed to `main`.
- GitHub removed its approval without a push, for example because a related pull
  request merged and changed what this one still adds.

```sh
gh workflow run claude-review.yml -f pull=<number>
```

When another merge has settled a finding, merge `main` into the branch and push.
Claude then reads the new commit.

Claude reads neither pull requests from forks nor those that a bot opened, such
as Dependabot's. A maintainer reviews those.

The review runs on a maintainer's Claude plan. Its credential is the secret
`CLAUDE_CODE_OAUTH_TOKEN` of the `claude-review` environment, which accepts `main`
only. `claude setup-token` prints a new one, valid for one year. The repository
setting **Allow GitHub Actions to create and approve pull requests** must be on,
or GitHub refuses the approval. With it on, any workflow of this repository can
approve as `github-actions`, so `pnpm prs:unreviewed` does not count that
approval on a change to the rules above.

GitHub blocks the event that starts the review, `pull_request_target`, in public
repositories. An Actions policy of this repository (**Settings** → **Actions** →
**Policies**) allows it for this one workflow file. Without the policy no review
starts by itself.

`pnpm prs:unreviewed` lists the open pull requests, and those merged in the last
seven days, whose final commit nobody but the author has reviewed. The session
that owns a listed pull request gets it reviewed:

1. **While it is open.** Run the Claude review again. When the change needs
   CodeRabbit, the command shows when a review can be requested. From then on,
   post one new comment, `@coderabbitai review`; do not reply to the rate-limit
   notice. One request uses one review of the shared allowance, so request one at
   a time, for the riskiest change first. Do not turn auto-merge off to wait for
   it, and do not push to get a review.
2. **After it merged.** CodeRabbit and Claude review open pull requests only. An
   agent or a person who did not write the change reads the merged diff, then
   comments on the pull request: `Reviewed after merge at <commit>. <what was
   checked and found>`. Each fault found is an Ntasks task or a new pull request.
   The comment takes the pull request off the list.

When a batch of pull requests has merged, its last session runs
`pnpm prs:unreviewed` and files one Ntasks task for the merged changes it lists.

### Clear a stale CodeRabbit change request

A CodeRabbit review that requested changes blocks the merge until CodeRabbit
reviews again or the review is dismissed, even after its findings are fixed. The
owner has given agents standing permission to dismiss a stale one without asking
again. It is stale when all of these are true:

- The review names an older commit than the pull request's newest one. Both are
  in `gh pr view <number> --json headRefOid,reviews`.
- In the code at the newest commit, each of its findings is fixed, or its thread
  says why it does not apply. Every review thread is resolved.
- CI passed on the newest commit.
- The newest commit has every approval that the branch rules require, from
  someone other than the author.

Dismiss that one review and give the reason:

```sh
gh api repos/{owner}/{repo}/pulls/<number>/reviews --jq '.[] | select(.state == "CHANGES_REQUESTED") | [.id, .user.login, .commit_id] | @tsv'
gh api -X PUT repos/{owner}/{repo}/pulls/<number>/reviews/<review id>/dismissals -f event=DISMISS \
  -f message='Stale: it reviewed <old commit>. Its findings are fixed in <commit>, the threads are resolved and CI passed.'
```

Then confirm with `gh pr view <number> --json reviewDecision,mergeStateStatus,autoMergeRequest`
that nothing requests changes and, for an eligible pull request, that auto-merge
is on and it goes through the merge queue. Turn auto-merge on again if it is off
and the pull request is eligible for it.

If a finding still applies, fix it. If a required approval is missing, get that
approval. In both cases the review stays. This permission covers CodeRabbit's
stale change requests only: it does not cover another reviewer's review, a change
to the branch rules, a merge around the queue, or CodeRabbit's approve and
resolve commands on your own pull request. A change request from Claude is
cleared by its review of a later commit. When that review cannot run, or repeats a
finding that is wrong, only the owner dismisses the request. Paid reviews stay off. Do not spend
the shared allowance on repeated quota checks, repeated review requests or
pushes made only to get a review.

## CI and local verification

CI ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)) runs one of
two `lane`s, chosen by `scripts/ci-scope.mjs`. Pull requests default to the
full suite. They use the reduced suite only when GitHub's active rules for
the base branch require both a merge queue and the `build` check. If the
lookup fails, the full suite runs. Every suite job (excluding
`scope` and the verdict `build` job) starts with `pnpm install --frozen-lockfile`
and installs only what its suites start (PostgreSQL 18, Chromium in the browser
jobs, and the demo's pinned Ntasks in the `demo-ntasks` job).

- **`pr` `lane`**, only on those queue-protected pull requests: the Tower's typecheck and unit tests;
  the other workspaces'; `pnpm test:scripts`; and `pnpm -r build`, the journey
  harness and the browser journeys tagged `@pull-request`. A job runs only
  when a changed file reaches its code: a folder it
  tests, or a `scripts/` module it imports or names. Tower and package unit
  test files do not start the browser smoke job unless browser code imports
  them. Dependency files (`pnpm-lock.yaml`, `pnpm-workspace.yaml`), `.npmrc`,
  `.github/workflows/ci.yml`, non-Markdown `db/` files and unknown paths run
  every `pr`-`lane` job; a PR that changes only documentation no runtime suite
  reads (`docs/` and root Markdown) runs the root suite alone. A newer push to
  a PR cancels that PR's running CI.
- **`full` `lane`**, on other pull requests, in the merge queue, on a push to `main`, nightly and when
  started by hand (`gh workflow run ci.yml --ref <branch>`): the same suites,
  the browser journeys split across three shards (excluding `@layout-review`
  checks run locally as described in `apps/tower/e2e/README.md`), the journey
  harness, the journeys tagged `@dev-server` (they need Vite's dev server), and
  `pnpm test:demo-ntasks` against the public demo's own Ntasks. A push to
  `main` whose commit passed the `full` `lane` in the merge queue skips the
  suite jobs when `queuedRun` finds that passing `merge_group` run via the
  GitHub API; if the API lookup fails or no matching run is found, the push
  runs the `full` `lane` again.

Browser checks cover desktop and phone by default. For journeys tagged
`@phone-nightly`, pull requests, merge groups and pushes run the desktop
case. Scheduled and manually started runs include the phone case too.
Isolated browser journeys (`smoke` and `browser`) run against the built Tower
(`JOURNEY_BUILT_CLIENT`). The two `smoke` runners split the workspace access
test and the journey harness. In the full suite, `flow-gate` runs both checks
and the `@dev-server` journeys. CI excludes those journeys before dividing the
built-app tests evenly across three runners for merges.

Playwright's `PWTEST_SHARD_WEIGHTS` sets each runner's share of the selected
tests. The first `smoke` runner takes fewer journeys to allow for the workspace
test's separate build. Scheduled and manual runs give the last `browser`
runner more of the shorter phone cases. When adjusting the shares, compare
the journey step and the standalone checks across several runs. Use
`--list` with each shard's CI options to check that the combined list matches
the unsharded suite by test and device.

When both unit suites run, the Tower typecheck runner also checks types in
the other workspaces while the ingest tests run in parallel. If a PR needs
only the ingest suite, its runner checks those types before testing.
The Tower's unit tests run on two runners, the root suite on three and the
demo's Ntasks suites on two.
CI assigns each root script test to a runner by filename.
Each runner builds the standard hosted customer app on first use and gives
each test runtime a private copy. The run's teardown removes the build.
To reproduce a root job on Linux, run
`NOTICEOS_REQUIRE_POSTGRES=1 pnpm exec node scripts/test/script-shard.mjs 1 scripts/*.test.mjs`
with the runner number from 1 to 3. `pnpm test:scripts` still runs every file.
The `build` job is the required verdict in both
`lane`s. It fails when a job the scope needed did not pass. Changes to the
image release workflow or its scripts and the nightly run also test publication
of two synthetic platform images to a temporary local registry.
A pull request that must pass the merge queue does not build the app image: the
queue checks it, and a broken image fails `build` there and stops the merge.
Outside the PR `lane`, changes to how the app image installs, starts, publishes or
updates (`deploy/compose/`, the workspace file, the lockfile, the runner's start,
the setup and update commands, the release scripts) and the nightly run also build
the image, publish it to a temporary local registry, and check what Docker pulls
from there with `scripts/ci-start-release-image.sh`: a new installation starts
from it, and an existing one updates to it. That existing one runs the same
version under another image ID.
Changes to `deploy/compose/` or to a script with `backup` in its name, and the
nightly run, restart an installation of that image
(`scripts/container-compose.test.mjs`), then back one up and restore it on Linux
(`scripts/container-backup-compose.test.mjs`).
A run started by hand makes all these image checks too, as the nightly run does,
because it sees only the last commit of a branch.
The `docs` workflow builds the asset whenever `docs/` changes and a
push to `main` publishes it. Once CI passes on a push to `main`, the
`Release image` workflow builds that commit's app image and pushes it under a
name no installation pulls. On each platform it runs the same script on the
pushed image, and the existing installation there runs the image `main` names
until then. It also sets up an installation with that older image's own launcher,
as with Docker alone, which updates to the new image and rolls back with its own
command and must keep a row in its database. It skips the rollback when the new
version changes the database, because a rollback then refuses. The commit and
`main` tags name the new image only if all of this succeeds. `os:setup` and `os:update` fetch it
(`RELEASE_REPOSITORY` in `scripts/published-image.mts`).

The full gates run in CI; they are not a mandatory local pre-merge run. Locally,
test the changed logic and the affected critical paths with the smallest
relevant typecheck, build or browser check; reuse passing checks when their
inputs are unchanged. Include the affected root-script checks when a change
reaches those contracts: recursive pnpm commands visit workspaces, not
`scripts/*.test.mjs`, where the runner, migration, collector, backup and task-database
contracts are tested. Passing CI does not make a change safe: CI checks that
the code builds and its tests pass, while the failures that cost money are bad
outcomes after shipping, which only the post-ship outcome checks catch.

### Failures on main and in the merge queue

`pnpm ci:failures` reads the `CI` and `Release image` runs of the last 14 days
(`-- --days N` for more) and lists each failing case once, however many runs it
failed. Cases that started to fail, and cases that failed again after passing,
come first. Each entry links its first and most recent failure, the last run
that passed before it, and the first run that passed after it. A commit whose
image was skipped because CI failed on it is listed under the last published
image, not as a failure of its own.

The command changes nothing: a failed check stays failed until a run passes. An
agent with the `ntasks` tools keeps the tasks in step with the list:

1. **A case fails for the first time.** Search the open and recently closed tasks
   for the case's name (`list_tasks` with `query`). If none has it, file one bug
   with the case's name in its description and the links of the first failure and
   the last passing run, and claim it if you fix it now.
2. **It fails again.** Comment on that task only when something changed: another
   cause, another case, or a fix that did not hold. File no second task.
3. **It passes.** Close the task with the fix's commit and the link of the first
   run that passed after it. A case that passes with no fix is a random failure:
   its task stays open until the cause is fixed.
4. **It comes back after the task closed.** File a new bug that names the closed
   one as related.

GitHub keeps a run's logs for 90 days; an older failure shows only its failed
step. Reading the logs needs a `gh` login, and GitHub Actions has no Ntasks
credential, so an agent runs these steps and no workflow does.

### Parallel batches and verification

Once implementation is authorized and a batch is ready, begin the fixes. Keep
independent workers implementing while another task waits on investigation,
verification or approval. A preparation-only request does not authorize
building.

Heavy verification follows the completed batch rather than interrupting each
fix. Use quick checks for immediate implementation questions, then coordinate the
required checks over the combined changes and reuse unchanged results. Block
only work that actually depends on a blocker; retain the blocker's evidence and
continue other ready work without claiming the blocked acceptance passed.

Reuse existing coverage for low-risk changes and add tests only for distinct
behavior or failure risk, with proportionate recurring CI cost. Keep task
updates to claims, meaningful outcomes or decisions, and evidence-backed
closures; repeated coordination summaries must not displace implementation.

### Test design and pruning

- Identify the observable behavior and regression risks before adding tests;
  check existing coverage and add only cases with distinct, lasting protection.
- Merge only equivalent business preconditions and outcomes; keep distinct
  states, transitions, edge cases and failures separate.
- Prefer structured results and persisted evidence over presentation wording or
  implementation shape; verify type-only constraints through `typecheck`.
- Preserve unique authorization, tenancy, money, measurement, recovery and
  compatibility coverage. Concurrency tests must establish a competing operation
  and ordering boundary; rejected operations must leave data unchanged.
- Prefer real internal collaborators when practical; mock external boundaries,
  expensive effects or impractical fault injection while exercising the real
  application path and serialization.
- Use the lightest environment that supports the contract; keep pure tests out
  of stateful fixture hooks and keep fresh state for mutating scenarios.
- Make time-dependent tests deterministic; release and await owned work on
  failure, and prove resources are inactive before removing storage.
- Follow references and registrations after removals or renames, regenerate
  derived files, and verify dependent contracts.

## Temporary test storage

- Before a large copy, dependency or browser preparation, or a heavy test phase,
  check free space; refuse unless at least 8 GiB stays free.
- Sequential verifiers reuse one source copy bound to an exact commit, one
  lock-matched dependency set and one browser binary per version, each with its
  own `HOME`, XDG directories, `TMPDIR` and fixture ports. Prepare an offline
  install with a lockfile-based `pnpm fetch` into its own virtual store before
  replacing working modules; use `--ignore-scripts --no-runtime`.
- Record owned temporary paths, child processes, servers and fixture ids as they
  are acquired; await their closure in `finally`; remove only what is proven
  inactive and owned. No blanket home, temp or browser cleanup.
- Use the testing browser (the installed Playwright Chromium), never a user's
  Chrome or its profile.
- Postgres will not start as root (`initdb: cannot be run as root`); as root
  every database test fails or skips as "no Postgres in this run", which is
  evidence of nothing. Where the shell is root, run the suites as `nobody`
  (`runuser -u nobody -- env HOME=<own> TMPDIR=<own> …`) from a source copy
  `nobody` owns, since vitest and the Tower write caches into the checkout, with
  the Node version in `.node-version` and without variables naming root-only
  files (such as `NODE_EXTRA_CA_CERTS`). Call the runners through `node`: `pnpm`
  as another user first fetches its pinned version, and the few tests that
  start a real Tower need that version where `nobody` can run it.

## Local OS health and recovery

Notice runs as one Docker Compose stack of the app (`noticeos`: Tower, ingest
and the runner), `postgres` and an optional `backup` worker; its tasks live in
Ntasks. The ignored `.local/stack.json` selects it, and every `pnpm os:*`
command acts on that stack ([Docker guide](../../deploy/compose/README.md)).
Every installation runs from the one definition `deploy/compose/stack.yaml` and
its folder's `installation.env`; `pnpm os:setup` makes one and
`pnpm os:convert-legacy` moves a legacy one in, and nobody writes a Compose
file. A development stack's app runs this checkout's live source; a production
stack's app runs a prepared image. An installation without a checkout runs the
same commands through its folder's `noticeos` launcher (`<folder>/noticeos
status`, `logs`, `restart`, `update`), with no `--`. Do not guess from a port,
inspect containers by hand or read `.local/` by hand:

```sh
pnpm os:status                 # each service's health, the database's migrations, the app's commit, whether main is ahead
pnpm os:logs -- --lines 200    # recent logs; -- --follow, -- <service>
pnpm os:capacity               # store size and growth per table, read-only
pnpm os:restart                # the whole stack, in dependency order, waiting for health
pnpm os:restart:noticeos       # only the app; :backup and :postgres name the other services
pnpm os:update                 # move the app to main's image (published, or built here), show the plan, apply it after you type `update`
```

Merging is not deploying: a production app runs a fixed image that a merge never
touches; `pnpm os:update` is the step after a verified merge and replaces only
the app container (`pnpm os:rollback` goes back). The app is `healthy` when its
runner is supervised with a fresh heartbeat, the scheduler is armed, the Tower
and ingest answer and a configured backup worker is available. After downtime,
startup runs at most one latest missed obligation per allowlisted `lane`
([bounded catch-up](../../scripts/README.md#bounded-catch-up-after-downtime)); a
migration, restore, config apply, update, kill switch or measurement-rule edit
is never caught up by hand.

A restart or an update never applies migrations; `pnpm os:update` stops and names
`pnpm os:migrate` when main carries one the database lacks. Applying a migration
is operator-only: `pnpm os:status` → a backup you can restore
(`pnpm os:backup`) → `pnpm os:migrate` → `pnpm os:migrate -- --apply` →
`pnpm os:update`
([database migrations](../../scripts/README.md#database-migrations)). `os:start`,
`os:stop`, `os:dev`, `os:prod`, `os:migrate`, `os:rollback`, `os:convert-legacy`,
`os:apply`, `os:refresh-anomalies` (preview reads stored reports; apply changes
count alerts), `os:collect` (it asks providers and can spend) and
`os:refresh-comparison` (it asks Google) are operator-directed. An agent's verbs
are `os:status`, `os:logs`, `os:capacity`, `os:restart` and its one-service
forms, `os:mcp` and, after a verified merge, `os:update`; never `os:migrate`.

`pnpm os:setup` on a machine that already runs an installation stops when it
finds that installation's selector; an agent runs it only with a throwaway
`--dir`, `--project` and `--config`, and deletes the temporary installation it created.
`pnpm db:try-tower` is not an installation: the Tower on a throwaway development
database, for screens with invented data.
