# Contributing to NoticeOS

Start with the [domain model](CONTEXT.md), [report contract](docs/02-signal-contract.md)
and [repository instructions](AGENTS.md). Keep a change focused on the behavior
it improves, and include a regression test that reproduces the problem when one
is needed.

## Find the code to change

| Path | Responsibility |
| --- | --- |
| `apps/tower/src/` | Browser UI, queries, forms and navigation |
| `apps/tower/shared/` | Tower payloads and portable UI contracts |
| `apps/tower/worker/` | Tower HTTP reads and request routing |
| `apps/tower/vite/` | Native-only task, configuration and host adapters |
| `workers/ingest/src/` | Stored writes, collectors, scheduled jobs and private RPC |
| `packages/contract/src/` | Shared report types, validation and signal rules |
| `packages/postgres/src/` | Workspace-scoped store and identity helpers |
| `packages/mediavine/src/` | The publisher-portal client |
| `scripts/` | Node commands, runner, installation tools and safety checks |
| `db/postgres/` | Operational schema, permissions and model proofs |
| `config/` | Generic defaults for a new installation |

Search [`apps/tower/src/components/`](apps/tower/src/components/) before
adding UI; prefer reusing a component. Use the existing store and request boundaries; browser UI does not
receive provider credentials or select host paths. The
[configuration ownership contract](docs/23-configuration-ownership.md) defines
workspace and deployment ownership.

For committed generated files (compiled `.mts` pairs, the config docs blocks
and the command index), edit the source, then run:

```sh
pnpm generate
pnpm generate -- --check
```

The generator's two TypeScript projects declare which sources produce `.mjs`
and `.d.mts` siblings. Do not hand-edit those generated siblings. Database
migrations follow the separate [schema procedure](db/postgres/README.md#changing-the-schema):
frozen migrations are immutable, and corrections use a new migration.

## Prepare an isolated test environment

Use the source prerequisites in the [README](README.md#run-from-source).
Install the locked dependencies with `pnpm install --frozen-lockfile`.
The CI reference is [`.github/workflows/ci.yml`](.github/workflows/ci.yml),
using the Node version in [`.node-version`](.node-version), pnpm 12.30.1 and
PostgreSQL 18 server binaries.
Put PostgreSQL's `initdb`, `pg_ctl` and `psql` on `PATH` for database tests.

Tests create disposable stores and use synthetic configuration. Never point
them at an existing installation, provider account, task database or other database.
Do not pass installation selectors or real credentials into a test run.
Keep the fixture guards enabled and use the shared test helpers for servers
and browsers. [`scripts/README.md`](scripts/README.md#notes) describes the
configuration and secret isolation; the
[journey guide](apps/tower/e2e/README.md) describes browser isolation.
Operational commands such as deployment, restoration and provider collection
are not test setup. Authorization, migrations, credentials and measurement-rule
changes need explicit review; passing tests are not approval to turn them on.

Install the pinned test browser once for this checkout:

```sh
pnpm --filter @noticeos/tower run journey:install
```

Linux CI adds `--with-deps`. This uses the checkout's test-browser cache and
fresh browser profiles, not a personal Chrome profile.

For a disposable Linux cloud host, [the cloud development setup](dev/cloud/README.md)
provides explicit preparation and a toolchain-activating test launcher. By
default it prepares the toolchain and the frozen dependencies only; the test
browser is a separate opt-in. Its optional Codex
adapter keeps host permissions and runtime credentials separate.

## Local verification

For each feature or fix, identify the observable behavior or regression risk,
check existing coverage, and add only tests that provide distinct protection.
Apply the [test design and pruning rules](docs/reference/agent-workflow.md#test-design-and-pruning)
when creating or reviewing cases, and keep fixture cost proportional to value.

Choose checks from the diff and the critical paths it affects. The merge queue
runs the full suite before a change reaches `main`. Avoid duplicating that run
locally by default. Target at least 80% less local execution time and CPU
work than a full pass, while retaining the checks needed to assess the change.

- Prose or images: check links, formatting, inclusion in the public source and
  the affected preview. Runtime suites are unnecessary.
- UI: run related rendering/interaction tests and affected flow checks. Use a
  focused browser journey when the changed behavior needs a real browser. Follow
  the [behavior-focused testing rule](AGENTS.md#conventions); copy review does not
  require assertions that freeze authored wording.
- Worker or script logic: run its tests and affected callers' critical paths.
  Include rejection, timeout and cleanup behavior where those paths change.
- Store, tenancy or backups: keep the relevant isolated database, ownership,
  failure-preservation and restore proofs. Never substitute production reads.
- Shared types/configuration: typecheck the changed package and its affected
  consumers. Build only when bundling or generated output is part of the change.

Test commands report their results through their exit status and generated
reports. CI combines the required jobs into the `build` check and uploads
browser reports and failure traces. Keep generated logs, screenshots, hashes
and verification writeups out of version control; passing tests need no
documentation update or separate receipt.

Reuse passing checks when their code, tests, dependencies/configuration,
runtime and fixture inputs are unchanged. A prose edit does not invalidate a
runtime check. After a relevant edit or failure, rerun only the affected checks;
add checks for a specific unresolved risk. A change spanning most of the system
can justify wider coverage.

From the repository root, these examples run existing suites through their
usual isolated harnesses:

```sh
NOTICEOS_REQUIRE_POSTGRES=1 pnpm --filter @noticeos/tower exec vitest run test/answer-queue.test.ts
NOTICEOS_REQUIRE_POSTGRES=1 pnpm --filter @noticeos/ingest exec vitest run test/calendar.test.ts
NOTICEOS_REQUIRE_POSTGRES=1 node --import ./scripts/script-tests-setup.mjs --test scripts/postgres-model.test.mjs
```

Keep the root suite's `--import` preload when running one script test. A
recursive workspace test does not run `scripts/*.test.mjs`.

### Merging into main

The [merge queue](https://github.com/notice-cx/NoticeOS/queue/main) is required
for `main`. Resolve review threads and use GitHub's auto-merge or queue action.
GitHub requires the `build` and `CodeRabbit` checks and squashes each pull
request when it merges.

1. On the pull request, CI selects jobs by changed paths and uses the
   `@pull-request` browser subset when browser tests apply. A new push cancels
   the previous run. If GitHub cannot confirm that the target branch requires
   both the queue and `build`, CI runs the full suite instead.
2. In the queue, the `merge_group` run tests the change together with the
   latest `main` and any earlier queued changes. The full suite includes
   typechecks, unit tests, the root script suite, builds, every browser
   journey, the journey harness and the demo tests with their own Ntasks.
3. After merge, CI repeats the suite unless it finds a passing queue run for
   that exact commit. Nightly and manual runs always run the full suite.

Release acceptance still requires passing CI:

```sh
pnpm -r typecheck
NOTICEOS_REQUIRE_POSTGRES=1 pnpm -r test
NOTICEOS_REQUIRE_POSTGRES=1 pnpm test:scripts
pnpm -r build
pnpm test:journeys
```

Compose qualifications are explicit opt-ins with their own generated
resources; an ordinary test pass does not prove those skipped paths.
The test runner reports counts and skips. `pnpm test:journeys` includes journey
types, harness checks and browser journeys.

UI copy and installation-neutral code are checked by the normal
commit hooks and CI. Fix the underlying flow or source instead of disabling
the checks or changing their budgets.

## Commit messages and pull request titles

Use [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/)
for commits and pull request titles:

```text
type(scope): describe the change
```

- Choose `feat` for a new capability, `fix` for a bug, `perf` for performance,
  `refactor` for restructuring without changing behavior, `docs` for documentation,
  `test` for tests, `build` for dependencies or build tooling, `ci` for automation,
  `chore` for other maintenance, or `revert` for a reversal.
- Use a scope when it helps locate the change, such as `tower`, `wall`, `ingest`,
  `postgres` or `compose`. Omit it for a change spanning the product.
- Keep the subject at most 72 characters, including the prefix. Start the
  description with a lowercase imperative verb: “add”, “fix”, “preserve”.
  Use no trailing period, emoji or task ID in the subject.
- Keep one coherent change per commit. Add a body when the reason, tradeoff or
  validation needs explanation; do not repeat the subject.
- Put issue references in the footer (`Fixes: #123`). Maintainer work tracked
  in Ntasks uses `Refs: <task-id>`; public contributors do not need a task ID.
- Mark a breaking change with `!` before the colon and a `BREAKING CHANGE:`
  footer explaining its impact and upgrade steps. This does not replace the
  repository's migration and compatibility requirements.

```text
fix(compose): restore dashboard rendering
feat(wall): add configurable metrics
docs: clarify the first-run setup
```

A pull request's description fills the three sections of
[its template](.github/pull_request_template.md): what changes, as the behavior
before and after; why; and how it was checked, with the commands run, what they
showed and what was not run.

Give the PR title the same format so it can serve as the final commit title
when squash merging. Apply this standard to new commits; do not amend existing
commits or rewrite published history to make them conform.

## Submit a reviewable change

Explain the concrete before/after behavior, the source paths changed and the
checks you ran. Link the CI run and its generated artifacts when available;
state any skipped qualification. Keep installation files, private archives,
backups, credentials and actual task records out of patches and test output.

NoticeOS tracks its work in Ntasks. You do not need access to the
maintainers' Ntasks to contribute. Use the public repository's
issue and pull request mechanisms when they are available. Report
vulnerabilities privately through the [security policy](SECURITY.md).

Contributions are licensed under the project's licence,
[AGPL-3.0-only](LICENSE). There is no separate agreement to sign.

See the [release policy](docs/reference/release-policy.md) for installation, upgrade and
publication rules.
