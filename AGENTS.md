---
reviewed: 2026-12-09
---

# AGENTS.md — Notice repo context pack

Standing invariants, conventions and approval rules for this repository. Detailed
Git, CI, CodeRabbit, temporary-storage and local Compose recovery procedures live
in [agent workflow reference](docs/reference/agent-workflow.md).

## What this repo is

Notice is a closed loop around a ledger — Sense → Attribute → Decide → Act →
Learn — for improving the return on a portfolio of websites and software
products, and reduces operator oversight for each class of change only as far as
that class's record of outcomes allows. It observes each asset, attributes
outcomes without inventing lift ("unmeasured" where holdouts or cohorts are
absent), ranks work with a dollar-denominated policy, acts under a graduated
autonomy ladder, and compares predictions with realized outcomes. This repo is
the OS and its Control Tower; it is asset #0 and sends the same report it
requires from every asset.

## Monorepo layout

| Path | Owns |
|---|---|
| `db/postgres/`, `packages/postgres/` | Postgres operational store and the helper the OS uses to reach it |
| `packages/contract/` | Shared report envelope, config schemas and volume-aware alert rules (zod) |
| `packages/mediavine/` | Mediavine publisher-portal client |
| `workers/ingest/` | Ingest Worker: report endpoint, collectors, scheduled jobs, store write routes |
| `apps/tower/` | Control Tower (Vite + React + TS + Tailwind v4 + shadcn): operator pages, TV Wall and Worker |
| `docs/` | Documentation site (VitePress): guides, screens, operations and numbered design library |
| `config/` | Generic clone defaults (no assets, no task projects, UTC); runtime settings live in the store |
| `installation/` | Installation-owned files via `scripts/installation.mts` (`NOTICEOS_INSTALLATION_DIR`); excluded from public release |

Workspaces glob from `apps/*`, `workers/*`, `packages/*`, plus `docs`. Root
`typecheck` / `test` / `build` scripts stay green with zero workspaces present.

## Conventions

- **TypeScript strict & ESM only.** Workspaces extend `tsconfig.base.json` (no new `any`); root `"type": "module"`, no CommonJS. In a `.mts` source use only syntax Node can remove, and import it as `./x.mts` unless a generated `./x.mjs` is committed beside it ([how sources are loaded](scripts/README.md#shared-configuration-code)).
- **Credentials live in the store.** Provider secrets belong on `/integrations` (encrypted); bootstrap secrets stay in env ([doc 06](docs/06-operations.md#bootstrap-secrets-vs-integration-credentials)). Never put secrets in logs, responses or fixtures.
- **Tests:** `vitest` in workspaces, `node --test` for `scripts/*.test.mjs`. Test behavior, not static copy or frozen prose; never commit generated reports, screenshots or logs. See [test design & pruning](docs/reference/agent-workflow.md#test-design-and-pruning).
- **Comments & literal docs.** Comments state non-obvious why or invariants (no task ids, dates or histories). In `docs/`, READMEs and this file, state literally what a thing shows or does: no metaphors, anthropomorphism or unbackticked internal vocabulary (`lane`, `bead`, `pulse`, `knob`); quote UI labels verbatim.
- **Derived state & SQL.** Derive statuses from observed facts; manual states record human decisions only. SQL is `snake_case` with numbered append-only migrations; never truncate history.
- **Design:** [doc 14](docs/14-design.md) ([screen composition](docs/14-design.md#screen-composition)). Reuse `apps/tower/src/components/`; keep tokens in CSS (`tabular-nums` in stat components); `scripts/ui-lexicon.test.mjs` and `scripts/ui-noun.test.mjs` enforce plain nouns.
- **Product name.** Write Notice in everything a person reads. `noticeos` stays only in names that machines use, such as the repository, packages, images, commands and stored data ([list](docs/06-operations.md#legacy-names)).
- **Neutral code (`pnpm check:neutral`).** Product code names no installation assets, accounts, paths or non-UTC time zones; fixtures use `example.com`.
- **Generated docs (`pnpm generate`, `pnpm generate -- --check`).** Regenerate command/config blocks (`scripts/README.md`, `docs/reference/commands.md`, `config/*.README.md`, `docs/reference/configuration.md`) and Postgres revision matrices from source.
- **Flags & attribution.** Flags carry `severity` (`info|warn|error`) × `kind` (`anomaly|opportunity|milestone`, milestone always `info`); business-count rules require 8 aligned historical periods, interval + noise filter, unknown stays unknown and measured zero stays zero (doc 02). Surfaces under an open measurement window stay unchanged until readback (doc 03).
- **Evidence.** Completion claims carry a checkable pointer (commit, command, artifact, URL); deferred work lives in Ntasks.

## Hard invariants

Operator-only forever, never changed automatically or promoted on the autonomy
ladder: auth, billing, security headers, DB migrations (except fresh-install
setup), consent surfaces, analytics and tracking pipelines, holdout assignments,
and guardrail thresholds.

Standing limits: publishing-velocity and per-surface churn caps (doc 04);
automated asset execution uses the one fine-grained GitHub App (never a PAT)
and requires a one-action kill switch and proven drill before enablement
(doc 06); in this release, asset agent execution is manual and the kill switch
is not built. Assets push reports to central without querying external
analytics about themselves.

- **Fresh-install exception.** `pnpm os:setup` may apply the frozen Postgres
  schema and bootstrap one workspace only for a provably new, empty installation
  (new folder, no existing containers, volumes it creates itself).
- **Hosted tenancy.** Local implementation and disposable synthetic tests of
  hosted auth, tenant isolation and the public demo are authorized under
  [doc 23](docs/23-configuration-ownership.md). Existing-store migrations, live
  auth activation, public hosting and remote production changes require explicit
  operator approval. Keep standalone and rollback compatibility.

## Local OS health and recovery

Existing credentials, passing tests or this file never authorize production
access: obtain explicit owner approval for the specific environment, action,
impact and verification, reads included (`installation/agent-authorizations.md`
when present). Automated tests use isolated fixtures only. Development Compose
stacks require `.local/stack-development/authorization.json`.

Agent Compose verbs: `pnpm os:status`, `pnpm os:logs`, `pnpm os:capacity`,
`pnpm os:restart` (and `:noticeos` / `:backup` / `:postgres`), `pnpm os:mcp`,
and after a verified merge `pnpm os:update`. Never run `pnpm os:migrate` or
operator-directed collection/apply verbs without approval. Full recovery, CI
`lane`s and temp-storage rules: [agent workflow](docs/reference/agent-workflow.md).

## Open work lives in Ntasks

Open work is tracked only in [Ntasks](https://github.com/notice-cx/Ntasks) via
the `ntasks` MCP server (`list_workspaces`, `get_task_guide`, `list_projects`)
plus the `notice` MCP server's `get_task_guide` ([Keep tasks in Ntasks](docs/guides/keep-tasks-in-ntasks.md)).
Never run `bd`, `bv` or `br`. Use `reconcile_task` only per the guide; a
recorded answer never grants production, spending, external-message, destructive
or policy approvals.

## Git policy

Keep the primary checkout on `main`; make changes in a separate Git worktree,
push a branch and open a PR; never commit to or push `main` directly. Stage only
intended changes, follow [Conventional Commits](CONTRIBUTING.md#commit-messages-and-pull-request-titles)
with `Refs: <task-id>` in the footer, and never amend or force-push shared
branches. A rate-limited CodeRabbit check passes without a review, but the merge
still needs an approval: [get the change reviewed](docs/reference/agent-workflow.md#when-coderabbit-did-not-review-the-final-commit).
Dismiss a [stale CodeRabbit change request](docs/reference/agent-workflow.md#clear-a-stale-coderabbit-change-request)
without asking the owner. Full PR, CodeRabbit and CI workflow: [agent workflow](docs/reference/agent-workflow.md).

## State

- **Toolchain:** Node 26.15.1 (`.node-version`) and the pnpm version in `package.json`'s `packageManager`.
- **CI:** `pr` and `full` `lane`s; PostgreSQL 18 only (`NOTICEOS_REQUIRE_POSTGRES=1`).
- **Installations:** `pnpm os:setup`, image launcher, `pnpm os:convert-legacy`, and [demo profile](deploy/demo/README.md); customer hosting is outside preview ([release policy](docs/reference/release-policy.md)).
- **Outcomes:** Passing CI and tests do not establish doc 07 business outcomes.
