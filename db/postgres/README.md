# Postgres operational store

*Postgres is the operational store. Applying migrations to an
existing installation requires explicit operator approval. `pnpm os:migrate` is operator-only
([Applying it to an installation's own database](#applying-it-to-an-installations-own-database)).
The approved exception for a provably new, empty installation is
[`pnpm os:setup`](host/README.md#a-new-installation), using the same helpers.*

| File | What it is |
|---|---|
| [`migrations/`](migrations/) | The store's schema, in numbered migrations; [`0001_baseline.sql`](migrations/0001_baseline.sql) is the approved model |
| [`frozen-migrations.sha256`](frozen-migrations.sha256) | The migrations that may never change again, with their hashes, and the only ones a real database may apply ([Changing the schema](#changing-the-schema)) |
| [`roles.sql`](roles.sql) | Owner, application, maintenance, identity, platform and task-directory roles, created once per cluster before the first migration |
| [`host/`](host/README.md) | The installation's Postgres as a Compose service, its secrets made by `pnpm db:create-secrets` |
| [`model.json`](model.json) | Application revision rules, NULL identities, retention windows, maintenance privileges and shared reference catalogs |
| [`constraints.md`](constraints.md) | The constraint matrix: every table's types, required columns, checks, keys, links and triggers (generated from Postgres) |
| [`tests/`](tests/) | A synthetic fixture for every table, the cross-workspace denial proof and the edge cases with their accepted outcomes |
| [`consumers.md`](consumers.md) | How to read current SQL consumers directly from source |

The frozen migrations retain their original comments, hash and all; current
operational rules live in `model.json`.

## Hosted identity storage

[`0002_identity.sql`](migrations/0002_identity.sql) adds the maintained identity
schema. Its `noticeos_identity` runtime role owns nothing, has no
other role memberships, cannot create tables and cannot access the operational
schema. Organizations use the exact canonical workspace UUID through a foreign
key; workspace display and lifecycle remain NoticeOS-owned. Identity records
are global control-plane data, outside the operational model's forced row
security. The generated operational matrices and consumer inventory cover
`noticeos` and `noticeos_ref`; the identity schema's generated-DDL, permissions
and runtime contract are checked by `scripts/postgres-identity.test.mjs`.

The `@noticeos/postgres/identity` export returns fresh session and explicitly
selected membership facts. It exposes no HTTP handler or administrator API,
never applies migrations, and grants no workspace capabilities. Standalone
operation does not require it. Applying additive migrations and activating
hosted entry wiring and delivery remain operator steps.

Canonical workspace lifecycle is added by
[`0003_workspace_lifecycle.sql`](migrations/0003_workspace_lifecycle.sql).
Existing workspaces stay `active`; new rows default to `provisioning`, and
fresh standalone bootstrap explicitly creates an `active` workspace. Only
platform setup changes this state. The identity role can read one canonical
UUID, display name and status through a narrowly granted function; it cannot
read operational tables or write lifecycle. Admission membership reads combine
current session, membership and canonical state in one SQL observation. The
older membership method remains compatible with the identity-only schema;
rolling back to old standalone code does not prove hosted suspension safety.

[`0040_workspace_addresses.sql`](migrations/0040_workspace_addresses.sql) adds
an identity-only lookup for the permanent address in `noticeos.workspaces.slug`.
Browser sessions read that address for each membership and the selected
workspace. An earlier schema still supports explicit selection by UUID and
omits the address. The existing summary function is unchanged.

Changing the display name leaves the address intact. The private
`workspace_address_claims` table reserves the canonical address and known
identity aliases, including after removal. If an existing address identifies
two workspaces, the migration fails. Review the conflict before activation.

[`0041_allow_watch_create_audit.sql`](migrations/0041_allow_watch_create_audit.sql)
lets the change record name the person who opened an outcome check. It adds one
allowed event, `watch.create`, and changes no row; an earlier app release keeps
writing its own events. Opening an outcome check fails on a database that has
not applied it, so apply it before updating the app.

[`0046_person_return_state.sql`](migrations/0046_person_return_state.sql)
lets a hosted person's preferences hold a second value, `return`: when they last
read Home and which decisions they asked to see later. It changes the allowed
names and no row, and an earlier app release keeps reading and saving `view`.
An app updated before the database shows no recap on Home and refuses to save a
reminder. A standalone installation keeps this in the browser and never writes
the value.

[`0047_tower_created_workspaces.sql`](migrations/0047_tower_created_workspaces.sql)
lets the installation's operator create a customer workspace from the Tower. The
identity role may call one function, `noticeos_identity.create_workspace`, which
adds one new, empty, active workspace with the released default settings and its
one-year schedule grant. It needs the open sign-in of a person with a verified
address and refuses an address that any workspace has or had. It cannot change,
adopt or delete a workspace, and it makes nobody a member. Asked again for the
same address and name, it answers with the workspace it made. The
`created_workspaces` table records who created each workspace and which
invitation the mail service accepted; the identity role reads it and can change
only that second fact. Who counts as the operator is decided by the server's
configuration before the function is called, not by the database. The migration
is additive, and an earlier app release keeps running until somebody creates a
second workspace. After that, an earlier release refuses to start, because it
accepts exactly one. Without the migration, the Tower's page
answers that the database needs this update, and
[deleting a customer](../../deploy/cloud/delete-a-customer.md) refuses to start.

[`0004_email_code.sql`](migrations/0004_email_code.sql) adds the maintained
database rate-limit schema and one non-revoked platform enrollment per canonical
workspace. Login can update only the paired verified-person/time columns;
it cannot create, revoke or redirect an enrollment. The
`@noticeos/postgres/email-code` entry exposes only code request, verification
and logout. It checks the original browser request before identity I/O, uses
an outer server's trusted peer, and releases cookies and captured delivery only
after its transaction commits. A delivery failure leaves committed protocol
state intact. No sender, route or workspace capability is activated by this
module. The facts-only reader retains its earlier schema requirements.
When Origin is absent, the maintained first-login middleware additionally
requires the original same-origin Referer; Fetch Metadata alone is insufficient.
The entry never synthesizes an Origin to satisfy that check.

Login locks rate bucket, mailbox, organization, canonical workspace and then
invitation/enrollment, in that order. Later provisioning, invitation, activation
and suspension operations must preserve the corresponding organization →
workspace → invitation/enrollment order. The identity-only canonical row-lock
function temporarily scopes the owner through the existing forced row policy
and restores the prior setting (an originally absent custom setting may return
as an empty string). It returns only status and grants no operational table
access. `scripts/postgres-email-code.test.mjs` checks maintained schema parity,
grants, native/Worker transactions and concurrency with generated credentials
and captured mail; it does not validate live delivery or proxy peer extraction.

[`0014_agent_sign_in.sql`](migrations/0014_agent_sign_in.sql) adds the
maintained tables of Better Auth's JWT plugin and `@better-auth/oauth-provider`
for agent sign-in: signing keys, OAuth clients, MCP
resources and their client links, refresh and access tokens, consents and
client assertions, all in `noticeos_identity` under `auth_` snake_case names.
Refresh tokens and codes are stored hashed and signing keys encrypted with the
session secret. A consent names no workspace (`reference_id` stays null): it
covers every workspace its person belongs to, and each call is admitted by the
person's role there. `scripts/postgres-agent-sign-in.test.mjs` checks the generated-DDL
parity and the whole protocol against it. Applying 0014 to an existing store and
activating agent sign-in remain operator steps.

## Hosted task directory

[`0005_task_project_directory.sql`](migrations/0005_task_project_directory.sql)
adds global control-plane ownership mappings outside the operational RLS model.
The platform role may insert immutable workspace/project/executor/credential/
database ownership and revoke a mapping. The separate task-directory role may
execute only the exact workspace/project resolver; it has no table privileges.
Customer application and identity roles cannot read the directory. These grants
create no task executor, provisioning activation or hosted deployment. Existing
clusters must explicitly prepare both new roles before applying the additive
migration; migration tooling refuses partial role bootstrap. The operational
constraint matrix excludes this schema; its native/Worker grants and lookup
contract are checked by `scripts/postgres-task-directory.test.mjs`.

## Erase history

[`0042_erase_removed_asset.sql`](migrations/0042_erase_removed_asset.sql) adds
the one delete of recorded history the application may ask for: **Erase
history**, on a removed asset's Settings tab. The application calls
`noticeos.erase_removed_asset(asset_id)` in its own transaction and workspace.
The function runs with its owner's rights and deletes every row that asset
recorded: reports, alerts and their notices, revenue and cost records, ledger
entries, readings, raw archive runs, insight snapshots, outcome checks,
changes and notes. Past portfolio totals drop by the asset's amounts.

It is allowed because the operator asked for a way to drop a product they no
longer own, for good, and the product is already out of every list:

- **Removed assets only.** It runs only for a removed asset: archived, and the
  saved asset list (`integrations`) in force without an entry for it. A
  monitored or archived asset, the System row and an unknown id each get an
  outcome and lose nothing.
- **One transaction.** The asset row stays locked for the whole erase, so a
  Restore saved at the same time waits until the erase ends.
- **The history guards allow that asset's rows only.** While the function
  runs, the retention, insight-snapshot and ledger triggers let rows of that
  one asset be deleted. Every other row is still checked, and a ledger entry
  still never changes.
- **No new direct delete.** Migration 0042 gives the application and
  maintenance roles no `DELETE` on these tables. Setting `noticeos.erasing_asset` themselves
  changes nothing: `noticeos.erasing_asset()` returns it only to the schema
  owner.

It keeps:

- the `assets` row (so adding the domain again finds it at Restore) and its icon;
- `workspace_mutation_audit`, which records the erase as `asset.erase`;
- what the asset spent on paid data in the current UTC month, so the monthly
  data cap still counts it. The application reads the amount before the delete
  and, in the same transaction, adds it to `research_log` with no asset, dated
  to the start of the month. A purchase whose price is not confirmed counts at
  the amount reserved for it, and calls without a price stay counted as calls;
- the settings history (`config_changes`), analysis workflows that named the
  asset, and stored secrets;
- `archive_objects`, the list of files the raw archive held, whose names contain
  the asset's id;
- the archived tables in a data panel history folder. They are the only copy of
  rows the move to PostgreSQL left out because they were older than the database
  keeps, for every asset in the workspace together. They stay whole, with the
  erased asset's own rows, also when they lie in the erased asset's folder.

The asset's files are not rows, so they are deleted afterwards, in passes that
repeat until one finds nothing left. What a pass owes is read from the
`asset.erase` change record (`packages/contract/src/erased-history.ts`), never
from memory, so a pass that failed or stopped half way is due again after 10
minutes. One pass:

1. deletes again, for 24 hours after the erase, any row that work already
   running wrote later, such as the failed report of a paid request. Spend
   recorded that way is kept without a name too;
2. deletes the asset's raw archive files, paid-request checkpoints, refused
   paid answers and queue tickets (`workers/ingest/src/erased-files.ts`). A file
   goes only when it is stored under this workspace and this asset, its own label
   does not say otherwise and no stored record names it. A file from before each
   workspace had its own folder goes only when its label or, without one, the
   report inside names the asset. One that names no asset in either place stays.
   The ingest log counts the files a pass kept;
3. deletes the asset's data panel folders on disk (`scripts/asset-folders.mjs`),
   under the lock a panel refresh takes. A history folder that holds archived
   tables keeps those tables and nothing else. The log and the asset's **Erase
   history** card say when such tables stay in any asset's folder or, on a
   self-hosted installation, in any folder of its `installation/` directory. A
   history folder stays whole, and the pass is due again, when it cannot be
   read, names another asset or lists none of the tables it holds.

The pass that finishes an erase began at least 30 minutes after it, because work
that started before the erase can still write for that long. The progress is one
`integration_leases` row, `erased-files:<asset>`; losing it only makes the passes
run again. An asset that was restored keeps every row and archive file it
collected since, and the panel folders it filled since. An erase from before a
release that deletes files is picked up by that release's first pass.

Copies in backups leave when the backup expires, and exports of an asset's own
Cloudflare D1 database are kept under their own backup setting.

`scripts/postgres-erase.test.mjs` proves on a throwaway database that only
the erased asset's rows go and that the other totals stay the same;
`apps/tower/test/asset-erase-spend.test.ts` proves that the cap still counts
the month's spend and that nothing left names the asset.

Erase history fails on a database that has not applied 0042. Apply it before
updating the app.

## The decided model

1. **Two roles.** `noticeos_owner` owns every object and runs migrations;
   `noticeos_app` is what Workers and scripts connect as, owns nothing and
   cannot bypass row security. [`roles.sql`](roles.sql) creates both without a
   login; giving each a login on a real host is the operator's step. A third,
   `noticeos_maint`, is below.
2. **Forced row security on every table**, keyed on the per-transaction
   setting `noticeos.workspace_id` (`SET LOCAL`), the OS's own job runs and
   internet checks included. With no workspace named, every table reads empty
   and refuses writes.
3. **Stored secrets are connections with secret versions**
   (`integration_connections`, `connection_secrets`); see
   [credential custody](../../docs/06-operations.md#bootstrap-secrets-vs-integration-credentials).
4. **Existing installations are operator-only.** The development profile
   accepts disposable targets only. The approved
   [new, empty installation path](host/README.md#a-new-installation) uses
   the same frozen-schema and bootstrap helpers.
5. **The application cannot rewrite history.** A same-day report retry is a
   new revision (`current_pulses` shows the newest); a still-open alert that
   fires again appends to `flag_evidence`; a booked ledger entry never
   changes, for the owner too, and a correction is a new entry. The one
   delete is Erase history, which removes everything a removed asset
   recorded ([Erase history](#erase-history)).
6. **An unknown provider price stays unknown**, never free.
7. **Revenue coverage is data**, held in `coverage_start`, `coverage_end` and
   `coverage_complete`; missing coverage is never guessed.
8. **The text asset id (`example.com`-style) stays the key.**
9. **Each asset's two newest insight snapshots stay; older ones move** to the
   analytical store and are never simply deleted. Two, because the asset page
   reads the newest and the Wall's feed compares it with the one before. A
   mover, as
   `noticeos_maint`, must record the move in `asset_insight_snapshot_moves` (where
   the snapshot now lives) before the row may leave, and the store refuses to
   move or remove either of an asset's two newest, or to remove one whose move
   is not recorded.
10. **New raw-archive objects carry the workspace in their key**; existing keys
    stay, since they are evidence named by their hashes. A writer's rule, not a
    constraint.
11. **Names distinguish their records:** `item_dispositions`,
    `asset_insight_snapshots`, `ledger_entries`, `archive_runs`,
    `archive_objects`, `task_*`, connections and secret versions.

A shipped change is the ledger's third kind, every money entry names its
currency, and a change entry freezes the prediction it shipped with; see
[The ledger's three kinds](#the-ledgers-three-kinds).

## Vocabulary, identities and maintenance

1. **Providers, metrics and checks are data.** Schema `noticeos_ref` holds
   `integrations` (the value rows store, like `ga4`, and the provider whose
   connection serves it), `metric_kinds` (an integration's metric and its
   unit) and `check_kinds`. `measurement_series`, `signal_runs`,
   `archive_runs`, `research_log`, `watch_windows` and `hygiene_checks`
   reference them by foreign key; the CHECK lists and the repeated
   metric→unit rule are gone, and the series takes its unit from its metric
   kind. The table is `integrations`, not `providers`, because the columns
   that reference it hold `ga4`/`gsc` while *provider* already names the
   connected account (`google`). `revenue_sources` names each revenue
   source a revenue observation may name ([The revenue ledger](#the-revenue-ledger)).
   The vocabulary has no workspace and
   no row security; the application and maintenance only read it, and adding a
   source is a migration that inserts its rows. Closed product sets
   (severity, status, outcome, unit, booking state) stay CHECKs.
2. **Facts reference bigint identities.** `signal_runs` and `archive_runs`
   (`run_seq`), `archive_objects` (`object_seq`) and `mediavine_runs`
   (`run_seq`) key on an identity; observations, archive runs and Mediavine's
   daily facts refer to it, and each parent's text id stays a unique
   column for lookups and imports. A revenue observation names the run that
   reported it by the collector's own run id (`run_ref`), since each
   collector keeps its runs in its own table. `capability_targets` names each monitored
   provider, revision, capability, asset, target and family once; state and
   events refer to it by `target_seq`. Connections keep their uuid key (few
   rows, no text key).
3. **`noticeos_maint`** ([`roles.sql`](roles.sql)): `BYPASSRLS`, `NOLOGIN`,
   owns nothing, creates nothing, updates nothing. It reads every table,
   removes rows only where a retention rule lets them go (and the triggers
   still hold there), and records moves and exports. A job that spans
   workspaces runs as it; a job that works one workspace at a time runs as
   `noticeos_app` and names it with `SET LOCAL`. No role is a member of
   another, so the application can never become it
   ([`tests/rls-denial.sql`](tests/rls-denial.sql) proves it). Creating a
   `BYPASSRLS` role needs a superuser: a constraint on the host choice.
4. **A bounded operational store:** see [What stays in Postgres](#what-stays-in-postgres).
5. **Assets are retired, never deleted.** The application has no `DELETE` on
   `assets`; `retired` is the only exit, matching the immutable history that
   references an asset. The Tower follows it: Archive and Remove both set
   `retired`, Remove also deletes the asset's entries in the settings
   documents, and neither deletes a row. Erase history, offered only once an
   asset is removed, deletes the rows it recorded and keeps the asset row.
6. **The table is `assets`.** *Asset* is the word a person reads; *asset*
   stays in code, URLs, tables and APIs so that nothing stored or linked
   changes. The APIs (`/api/assets`), task labels (`asset:`), config documents
   and every Worker say *asset*, so renaming only these tables would give one
   concept two names at the store boundary, and collide `site_id` with
   Mediavine's own `site_id`.
7. **One asset per domain.** `UNIQUE (workspace_id, domain) WHERE domain IS
   NOT NULL`; the edge case "a second asset on a domain another has" is
   refused.
8. **`financial_ledger` is a view, never materialized**, with one edge case
   per branch of its WHERE ([`tests/edge-cases.sql`](tests/edge-cases.sql)),
   and maintenance, reading every workspace at once, keeps each workspace's
   months apart.
9. **Query statistics.** Every throwaway cluster loads `pg_stat_statements`
   where the server build has it, and a hosted database must offer it. The
   capacity readback scans workspace rows as `noticeos_app`; its catalog
   [`tables.json`](tables.json) names each table's shape and arrival stamp.
   It uses `pg_column_size` for stored values and exposes physical database
   and relation sizes only for a single-workspace store
   ([doc 26](../../docs/26-storage-capacity.md)).
10. **Leases are a table, not row locks.** A lease (`integration_leases`)
    must outlive a transaction: a Worker holds it through provider calls that
    take minutes, and renews it. A row lock lasts one transaction and an
    advisory lock one session, and holding either through a provider call
    pins a pooled connection under Hyperdrive's transaction pooling. The table
    also keeps each provider's cooldown, cached asset list and blocked-sign-in
    state; the edge case "a lease has one holder at a time" proves the
    Workers' one-statement take.
11. **No partitioning.** `signal_observations` stays near 660,000 rows under
    its 13-month window; nothing links to that table, so partitioning it later
    is one migration.

## The model in one page

- **Every table carries `workspace_id`**, and it leads every primary key,
  unique key and foreign key between tables. A row cannot point at another
  workspace's row, because the parent it names does not exist in its own
  workspace. Foreign-key checks skip row security in Postgres, so this is the
  guard that holds even there.
- **Forced row security** on every table: the owner obeys it too, except
  that it may read the list of workspaces (below). Views run with the
  caller's rights (`security_invoker`), so they filter the same way.
- **One self-hosted install is one workspace**, created at bootstrap. The
  private installation imports into one workspace the operator creates first.
  The store names it: `noticeos.only_workspace()` returns its id while
  exactly one workspace exists, and NULL while there are none or several. It
  runs with its owner's rights, as only `noticeos.erase_removed_asset` (Erase
  history) also does, and the owner reads the list through one read-only
  policy, `owner_lists_workspaces`: the application cannot, since a
  transaction that names no workspace sees none.
- **Types say what a value is:** instants are `timestamptz`, provider and
  reporting days are `date`, an accounting month is its first day, money is
  `bigint` minor units with a currency, provider prices are exact six-decimal
  dollars with a known/unknown state, metric values are finite doubles whose
  unit their metric kind names. Report envelopes, insight payloads and config
  documents are `json` (kept byte for byte); everything the store queries is
  `jsonb`.
- **New tables** make hidden structure explicit: `workspaces`,
  `measurement_series` (an asset's metric from one provider resource under one
  reporting zone), `flag_evidence`, `watch_window_readings`
  (one row per evaluated offset, instead of a growing JSON array),
  `archive_objects` (each stored object once, however many runs reuse it),
  `capability_targets`, `connection_secrets`, `asset_insight_snapshot_moves`
  and `analytical_exports`.
- **A child names its parent by a bigint identity**; a parent's text id is a
  unique attribute. Two unique keys look redundant and are not:
  `pulses (workspace_id, asset_id, pulse_id)` and
  `mediavine_runs (workspace_id, run_seq, asset_id, site_id)` are what let a
  flag or a daily fact name its parent *and* that parent's asset, so the two
  cannot disagree. Do not drop them as duplicates.
- **An asset is never deleted by the application**; it is retired. Erase
  history deletes what a removed asset recorded, never its row.
- **Each asset stores its place in the list** (`assets.list_position`), and
  every list of assets is ordered by it
  ([below](#numbers-a-workspace-hands-out)).
- **Readers show a workspace's own numbers**, never the bigint identities
  ([below](#numbers-a-workspace-hands-out)).

## Numbers a workspace hands out

A hosted customer who saw alert 1000 and then alert 1030 would learn that 29
alerts fired for someone else, if the number came from a sequence every
workspace shares. So the identities (`flag_id`,
`pulse_id`, …) stay the store's own keys, used by every link between rows,
and **never leave it**. Every row that people or other systems name carries
a second number, its workspace's own: 1, 2, 3 … within one workspace, unique
there, never handed out twice.

**What the readers show.** Wherever a
row's id leaves the store — an API response or route (`PATCH /api/flags/:id`),
the Wall and its feed, task-hub labels (`key:`, `noticeos_key`), MCP answers —
it is this number. So is a pointer another row stores as text:
`watch_windows.ref` naming an annotation, `notification_events.source_ref` naming
an alert. A route that receives one finds its row by `(workspace_id, number)`,
a unique key.

| Table | Number readers show | Internal identity |
|---|---|---|
| `flags` | `flag_number` | `flag_id` |
| `pulses` (and `current_pulses`) | `pulse_number` | `pulse_id` |
| `annotations` | `annotation_number` | `annotation_id` |
| `ledger_entries` | `entry_number` | `entry_id` |
| `financial_ledger` (view) | `entry_number`; a month of a source's daily figures shows minus its first `observation_number` | `entry_id` |
| `mediavine_daily` | `daily_number` | `daily_id` |
| `revenue_observations` | `observation_number`; a Mediavine day moved from `mediavine_daily` keeps its `daily_number` | `observation_id` |
| `codebase_reports` (and `current_codebase_reports`) | `report_number`; a day's report shows its first revision's number (`day_number`) | `report_id` |
| `reclamation_targets` | `target_number` | `target_id` |
| `research_log` | `research_number` | `research_id` |
| `config_changes` | `change_number` | `change_id` |
| `hygiene_checks` | `reading_number` | `reading_id` |
| `job_runs` | `job_run_number` | `job_run_id` |

Other tables' identities (`tune_id`, `series_id`, `observation_id`, the
`run_seq`s, …) name nothing outside the store; runs and snapshots are named
by their text ids. A table whose rows start being named outside gets a number
the same way, in the migration that says so.

**How they are handed out.** One mechanism for all of them: a counter row per
workspace and number column (`workspace_counters`), advanced by the trigger
`number_in_workspace` inside the inserting transaction. The row lock that
takes makes a second writer of the same workspace's same number wait until
the first commits or rolls back, so two stored rows never share one number.
A rolled-back insert, including a statement rejected by a constraint, rolls
back its counter change too. Another workspace's counter is another row,
which neither waits nor counts. A counter
never moves back (`workspace_counter_never_moves_back`), so a number whose row
left under retention is still never reused. `ON CONFLICT DO NOTHING` skips a
conflicting row after the numbering trigger has advanced the counter. If the
transaction commits, that number stays consumed. For example, a competing
ledger correction skipped by the one-successor unique index leaves a gap; the
next booked entry gets the following number. A gap does not imply a missing
ledger entry or a change to the money total, and reflects only that workspace's
own writes.

**Who picks a number.** The application never does: a row it inserts with
one is refused, and it cannot change one. Only the owner may supply a
number during explicit provisioning or recovery; the counter advances past
the largest by itself, preserving the numbers existing links name.

**An asset's place in the list** (`assets.list_position`) comes from the same
counter. The operator reads the TV by position, so the
order of assets is a stored fact, never an accident of when or under what id a
asset was written:

- A new asset takes the next place, at the end; two added at once take two
  places, one after the other.
- Retiring or restoring an asset keeps its place. A place is unique in its
  workspace and never below 1.
- The application changes a place only by a move: the asset takes the place
  of the asset it is moved onto, and the assets between move one place toward
  the place it left. The move locks the counter row, as a create does, and
  deals the places it spans out again, never a new one.

## The ledger's three kinds

`ledger_entries` holds revenue, cost and change, as
[docs/00](../../docs/00-objective-and-roi.md#the-ledger) lists them.

| Columns | Revenue and cost | Change |
|---|---|---|
| `asset_id`, `period_month`, `family` | Required | Required: the month it shipped, and its change class (`content-data`, `copy`, `template`, `feature`, `infra`) |
| `currency` | Required: its amount's | Required: its prediction's |
| `amount_minor`, `booking_state` | Required | Empty: a change books no money |
| `predicted_monthly_value_minor`, `predicted_success_chance`, `predicted_cost_minor`, `predicted_days_to_signal` | Empty: money predicts nothing | Required: the prediction it shipped with |
| `ref` | Optional; a cost's names the change or run it was spent on | Required: the change's own id |
| `coverage_start`, `coverage_end`, `coverage_complete` | Optional | Empty |

- **A change is booked once, when it ships**: one first entry per change id
  (`ledger_entries_one_per_change`). A cost names the change it was spent on
  by the same id.
- **A change freezes the prediction it shipped with**:
  the value per month and the full cost in integer minor units of its
  currency, the chance of success (0 to 1) and the days until a signal can be
  read (at least 1). Nothing edits it: no entry takes an update, and a
  correction of the change must repeat it. Its kill criterion is its watch
  window's (`watch_windows.thresholds` and `check_offsets`), not a column here.
- **A change has no amount.** When it ships it has no realized value, and a
  closed watch window does not give it one: docs/03 books a realized value
  only through its methods, shrunk and with an interval. That value, its
  interval and its method will arrive as an entry superseding the change's,
  through the correction chain below; the lane is not built, so no column
  holds them yet.
- **A correction is a new entry**, as for money: the same asset, month, kind,
  class and change, the same prediction, and one successor per entry. The
  chain's newest entry is the change's current record; its class, month and
  prediction are fixed when it is booked.
- **The financial view never counts a change**: `financial_ledger` reads
  revenue and cost only, since the revenue a change earns is already booked.

## The revenue ledger

Every revenue collector writes what its source reports to one table,
`revenue_observations`, and each source is named by one row of
`noticeos_ref.revenue_sources`
([0015_revenue_ledger.sql](migrations/0015_revenue_ledger.sql)):

| `revenue_sources` column | What it holds |
|---|---|
| `source` | The id rows name, such as `mediavine-journey` |
| `provider` | The connected provider that reports it, as `integration_connections` names it |
| `family` | Its revenue family: `ads`, `affiliate`, `subs` or `licensing` |
| `display_name` | The name readers show, such as "Mediavine Journey ad revenue" |
| `time_zone`, `time_zone_label`, `ready_after_minute` | The clock its days are counted on, the name shown for that clock, and the minute after midnight there from which yesterday's report is complete |

- **An observation is one reported figure for one asset:** an account's total
  for a day (`item_ref` NULL), or one sale or refund on that day (`item_ref`
  is the source's own id for it). It names the account it was earned in
  (`account_ref`) and the run that reported it (`run_ref`).
- **A figure reported again is a new row.** `current_revenue` shows the newest
  per asset, source, account, day and item; nothing is updated or removed.
- **One month rule for every source.** `financial_ledger` sums each asset's
  current figures per source, currency and month into one estimate. That
  month replaces an imported estimate from a source of the same provider and
  family when it covers more, and never replaces a reconciled figure; the
  edge cases below state each condition.
- **Adding a source is a migration that inserts its row**, shipped with its
  collector; no reader changes. 0015 adds `mediavine-journey` and
  `mediavine`, and moves every saved `mediavine_daily` day into the ledger in
  the order it was written, keeping its number. `mediavine_daily` stays while
  a release that writes it can still run: a trigger copies each day it gains
  into the ledger.

## Constraints: what the store itself refuses

The full per-table matrix is [`constraints.md`](constraints.md), generated
from what Postgres builds. Beyond types, required columns and the
per-workspace keys, the baseline guards:

- **JSON shapes.** Malformed JSON never enters (`json`/`jsonb`). A document
  its writer always builds as an object is checked to be one: report
  envelopes, insight payloads, check details, task photographs, watch
  scopes, thresholds and readings; a settings document is an object or, for
  a register that is a list (`config/pull.json`), a list. Lists stay lists
  (capabilities, change operations, secret field names, closed task ids).
- **Ranges and finite numbers.** Counts and costs are never negative; no
  fractional number is ever NaN or infinite (a metric value, a hygiene
  reading, a watch delta, a tune's values, a provider cost, an alert's median
  open age), and `scripts/postgres-model.test.mjs` proves it for every such
  column Postgres builds; a split never exceeds its whole
  (`errors + warnings <= open`).
- **Dates and windows.** A collection window never ends before it starts; its
  first provisional day never follows its end (it may precede the start: GA4
  settles back from the end); a run never finishes before it starts; a
  watch's baseline ends by its registration day; an accounting month is its
  first day.
- **Shared vocabulary.** An integration, metric, check or revenue source a
  row names must be in `noticeos_ref`, and a series or a watch must name a
  metric its integration reports.
- **Same owner.** Every link carries the workspace. A flag cites only its own
  asset's report; a daily revenue fact belongs to its own asset's run; an
  observation belongs to the series its own successful run measured (same
  asset, provider, asset and zone — two parents that exist but disagree are
  refused, by trigger).
- **Non-empty identifiers.** A run, snapshot, window, lease, event or document
  id is never `''`.
- **NULL identity, decided per column.** Every nullable column in a unique key
  or a link says what its NULL means in [`model.json`](model.json)
  `nullIdentity`: one value (`NULLS NOT DISTINCT`: the whole-workspace alert
  count, an account-level capability, a series with no zone), many (a
  hand-booked ledger entry has no external id), excluded (only corrections
  take part in the one-successor rule), or no parent (an alert raised without
  a report, research about no one asset). The model's test compares the list
  with what Postgres built.

Left unconstrained on purpose: references into the task hub
(`watch_windows.readback_bead`, `flags.hypothesis_ref`, `flags.incident_ref`),
which is another store; research object keys, which may name a
checkpoint rather than an archive object; a notification's `subject_ref`,
which names a flag or a provider; a settings change, which outlives its
document; and `flags.rule_inputs`, which may hold any JSON because legacy rows
do and readers treat a non-object as absent.

## What stays in Postgres

The operational store keeps what the Tower reads live; history past its
window lives in the analytical store (Parquet read with DuckDB).
[`model.json`](model.json) `retention` states each window and the destination
of older records. These schema rules do not run the export and snapshot-move
jobs.

| Table | Postgres keeps | Past that |
|---|---|---|
| `signal_observations`, `signal_runs`, `archive_runs`, `archive_objects`, `hygiene_checks`, `egress_checks` | 13 months | Its analytical dataset |
| `asset_insight_snapshots` | Each asset's two newest | The insight dataset, one recorded move per snapshot |
| `job_runs` | 30 days | Dropped; the runner's own log is the record. Customer mode keeps failed runs and each job's newest |
| `hosted_job_occurrences`, `hosted_job_attempts` | 30 days, and for good a run that did not succeed, each job's newest success and a run whose name gives no due time | One `hosted_job_days` line per job and UTC day: its run count, skipped count and last outcome |
| `task_snapshots` | 2 days | Dropped; the task hub is the authority |
| `realtime_traffic_readings` | 9 days; a customer server neither adds nor removes rows | Dropped; the **Today** chart reads only today and the same day last week |
| `live_traffic_readings` | 2 days | Dropped; Google's processed minutes cover those hours |
| `task_daily_counts`, `connection_daily_counts`, `connection_status_daily_counts`, `alert_daily_counts` | 400 days | Dropped, as today |
| Everything else (reports, alerts, money, settings, assets, notifications, research, watches) | Every row | — |

A standalone installation's minute visitor readings leave through the
application too: [`0045_realtime_traffic_trim.sql`](migrations/0045_realtime_traffic_trim.sql)
lets it delete from `realtime_traffic_readings`, and the job that adds the
readings removes those older than nine days. Applying the migration deletes
nothing. Until it is applied, the job keeps collecting, removes nothing and
logs `ga4_realtime_readings_unswept`.

A customer workspace's scheduled job runs leave differently: only the
application removes them, one workspace at a time, from the runner after each
run, and maintenance holds no `DELETE` on them. The triggers on the two job
tables refuse any other removal, keep a finished run's outcome fixed, and add
each removed run to its day line. A new run named for a time a day line
already covers is refused, so a run that left cannot run again.

Moved history is never simply deleted. The export job records, per workspace
and table, the last day its dataset covers (`analytical_exports`), and the
trigger `history_leaves_only_when_exported` refuses to remove a row that is
inside its window or after that day, for maintenance too. Its arguments are
the same column and window `retention` states; the model's test compares them.

History outside Postgres needs its own backup custody; a database dump contains
only rows still in the operational store. The installation can declare its
analytical history source for both native and container backups through
[`host-backup.json`](../../config/host-backup.README.md#analytical-history).
Published manifests and their complete Parquet closure travel together; rotation
preserves held-table files until another verified retained set covers them.
Backup completeness does not replace approved export and restore readback before
operational deletion.

## Application revision rules

The complete table and view list comes from [`model.json`](model.json).
Its revision rules are compared with the application's actual grants, column
by column; retention and maintenance privileges are checked separately. Erase
history is the one exception to the rules below: it deletes a removed asset's
rows through `noticeos.erase_removed_asset`, and grants no `DELETE`.

<!-- matrix:start (generated by pnpm generate) -->
| Postgres table or view | What the application may do | Rule |
|---|---|---|
| `alert_daily_counts` | insert, update, delete | One row per asset per day, upserted; swept after 400 days. |
| `analysis_workflow_assignments` | insert; update only delivery_started_at, task_id, linked_at | Each run reserves one project assignment, begins delivery once and links a verified task once. |
| `analysis_workflow_runs` | insert; update only result, completed_by, completed_client_id, completed_at | Inputs and retry links are immutable. An accepted result and its completing actor can be recorded once. |
| `analysis_workflows` | insert; update only enabled, version, updated_at | A customer names a template, asset list and schedule on creation. Later changes only pause or resume new runs. |
| `analytical_exports` | read-only | Read-only for the application: the export job records, as noticeos_maint, the last day each dataset covers. |
| `annotations` | append-only | Append-only. |
| `archive_objects` | append-only | Append-only; objects are immutable. |
| `archive_runs` | append-only | Append-only. |
| `asset_icons` | append-only | Append-only; each read of an asset's home page is a new row, and an asset's card shows the newest read that reached the page. |
| `asset_insight_snapshot_moves` | read-only | Read-only for the application: the mover records moves as noticeos_maint. A move names a stored snapshot by its asset and hash, never one of the asset's two newest. |
| `asset_insight_snapshots` | append-only | Append-only for the application; republishing identical content is a no-op. Older snapshots move as maintenance. |
| `assets` | insert; update only status, sense_only, display_name, list_position, updated_at | Identity never changes; an asset is retired, never deleted, since history references it. A new asset takes the next place in the list from the workspace's counter; a move deals the places of the assets it spans out again. |
| `capability_targets` | append-only | A monitored target, once named, is permanent; state and events refer to it by target_seq. |
| `codebase_reports` | append-only | Append-only; a same-day resend of an asset's codebase report is a new revision. |
| `config_changes` | append-only | Append-only. |
| `config_documents` | insert; update only body, version, updated_at, updated_by | Versioned; every change also appends config_changes. |
| `connection_daily_counts` | insert, update, delete | One row per source per day, upserted; swept after 400 days. |
| `connection_secrets` | insert, delete | A rotation writes the next version and removes the old one; ciphertext is never rewritten in place. |
| `connection_status_daily_counts` | insert, update, delete | One row per day, upserted; swept after 400 days. |
| `counter_readings` | insert, update | Current state, replaced in place. |
| `current_codebase_reports` (view) | read-only view | The newest revision of each asset's codebase report per day, numbered by the day's first revision (day_number). |
| `current_flags` (view) | read-only view | Every alert a retry did not replace, with its severity, message and inputs from its newest flag_evidence reading. |
| `current_pulses` (view) | read-only view | The newest revision of each day's report, numbered by the day's first revision (day_number). |
| `current_revenue` (view) | read-only view | The newest figure per asset, source, account, day and item. |
| `dataforseo_request_charges` | insert; update only provider_cost_usd, provider_completed | One durable reservation per attempted paid DataForSEO call. One settlement can record the known cost and whether the provider reported completion. An unsettled call keeps its reserve in its original UTC month. |
| `egress_checks` | append-only | Append-only. |
| `financial_ledger` (view) | read-only view | What financial readers read: money only, never a change entry, with a month of a source's daily figures in place of an imported estimate from the same provider that covers less. |
| `flag_evidence` | append-only | Append-only. |
| `flag_tunes` | append-only | Append-only. |
| `flags` | insert; update only disposition, disposition_at, disposition_note, snooze_until, ack_expiry, hypothesis_ref, incident_ref, resolved_at, replaced_by_pulse_id | The occurrence is fixed; only its disposition and resolution move, or, untouched, a same-day report retry replaces it. |
| `hosted_job_attempts` | insert; update only state, finished_at; delete | Attempt identity and start are fixed; terminal result is recorded once, after execution. An attempt leaves only with its run. |
| `hosted_job_days` | read-only | Read-only for the application: the trigger that removes a run writes its job and day's line. A new run named for a time a line covers is refused. |
| `hosted_job_occurrences` | insert; update only state, attempt, lease_id, lease_expires_at, effect_step, steps, updated_at; delete | Workspace job identity and input digests are fixed; fenced execution state and bounded checkpoints evolve. A finished run's outcome never changes. A successful run may leave after 30 days, and its removal adds it to its day line (hosted_job_days); a trigger refuses any other removal. |
| `hosted_scheduler_status` | insert; update only service_id, session_id, observed_at, running, payload | Workspace-owned current scheduler observation and timer lease; execution ownership remains in the fenced job journal. |
| `hygiene_checks` | insert; update only observed_at, status, value_num, detail | A same-day re-run replaces that day's reading; earlier days never change. |
| `integration_capability_state` | insert, update | Current state per target, rewritten in place. |
| `integration_connections` | insert; update only scope, updated_at, last_used_at, last_ok_at, last_error, account, scopes, connected_at, expires_at, expiry_source, balance_usd, balance_seen_at; delete | A disconnect removes the connection and its secrets. Its non-secret facts (whose account, when it expires, the last credit seen) change in place, never the secret. |
| `integration_health_events` | append-only | Append-only. |
| `integration_leases` | insert, update, delete | Coordination state. `erased-files:<asset>` holds how far deleting an erased asset's files has come. |
| `item_dispositions` | insert; update only status, updated_at, note; delete | Display state; an undo removes it. |
| `job_runs` | insert, delete | Written once; swept after 30 days (retention). Customer mode removes only the runs that ran or skipped, never a job's newest run or newest run that ran. |
| `ledger_entries` | append-only | Immutable; a correction is a new entry. Three kinds, each naming its currency: revenue and cost name money and its booking state; a change names a shipped change by its id and class and the prediction it shipped with (value per month, chance of success, full cost, days to signal), is booked once, books no money, and a correction of it repeats that prediction. |
| `live_traffic_readings` | insert, delete | A customer server's live minutes: written once; swept after 2 days (retention). |
| `measurement_series` | append-only | A series, once named, is permanent. |
| `mediavine_current_daily` (view) | read-only view | The newest daily fact per asset and day. |
| `mediavine_daily` | append-only | Append-only. No current release writes it; a row an older release writes reaches revenue_observations too. |
| `mediavine_runs` | append-only | Append-only. |
| `mediavine_sites` | insert, delete | A fixed mapping, replaced by delete and insert. |
| `mediavine_state` | insert, update, delete | Retry state. |
| `mercury_readings` | append-only | Append-only complete bank observations, scoped to the connection and its edit time; never booked as revenue or cost. |
| `notification_events` | insert; update only state, attempts, next_attempt_at, lease_id, lease_until, finished_at, legacy_condition | The type, source and payload stay fixed. A delivery updates the same row from pending to sent or cancelled. |
| `notification_outbox` (view) | insert; update only state, attempts, next_attempt_at, lease_id, lease_until, finished_at | Previous app versions enqueue and update delivery state through this view. |
| `notifications` (view) | append-only | Previous app versions read and record successful deliveries through this view. |
| `person_preferences` | append-only | Append-only; each save of a person's own preference is a new row, the newest per person and name is the current value, and a reset saves the default. |
| `portfolio_briefings` | append-only | Append-only. The newest row per review scope contains the saved briefing and its latest attempt state. |
| `pulses` | append-only | A retry is a new revision. |
| `realtime_traffic_readings` | insert, delete | Realtime readings, each written once; overlapping minutes use the newest provider observation; the job that writes them removes readings older than 9 days (retention). A customer server neither writes nor removes them. |
| `reclamation_targets` | insert; update only status, status_at, outcome_note, last_verified_at, updated_at | What the research found is fixed; the funnel status moves. |
| `research_log` | append-only | Append-only. |
| `revenue_observations` | append-only | Append-only; every revenue source's reported figures, a day's total or one sale per row, each naming its source, account and the run that reported it. Stripe receipts retain their occurrence time, and zero markers retain the interval collected. The newest per asset, source, account, day and item is current. |
| `signal_observations` | append-only | Append-only; a revised value is a new row under a later run. |
| `signal_runs` | append-only | Append-only. |
| `stripe_subscription_snapshots` | append-only | Append-only observed subscription state. Reports expose customer aggregates. |
| `task_daily_counts` | insert, update, delete | One row per project per day, upserted; swept after 400 days. |
| `task_operation_receipts` | insert; update only state, attempt, result, started_at, finished_at; delete | A task write's idempotency key, bound request and operation identity are fixed; its attempt state and recorded outcome evolve; swept seven days after its last attempt (retention). |
| `task_snapshots` | insert; update only captured_at, payload; delete | An unchanged board re-stamps its photograph; a replaced one keeps only what the Wall feed reads; swept after 2 days. |
| `tempo_mpp_payments` | append-only | Append-only deliveries with a matching Tempo MPP realm, including transfers awaiting a sale record. |
| `tempo_mpp_sale_records` | append-only | Append-only sale evidence submitted by the asset that served the purchase. |
| `tempo_mpp_scans` | insert; update only scope, next_block, next_log_index, completed_at, last_attempt_at, failed | Next block and memo log index to scan, with the collection result for the workspace's configured Tempo wallet. |
| `traffic_comparison_reports` | append-only | Append-only processed activity reports; successful backfills remain available through failed refreshes. |
| `watch_window_readings` | append-only | Append-only, one per offset. |
| `watch_windows` | insert; update only status, outcome, closed_at, outcome_note, last_checked_at, readback_bead, readback_posted_at | The registration is fixed; the close is one-way. |
| `workspace_counters` | insert; update only last_number | The last number each workspace handed out per numbered table, and the last place in its list of assets, started and advanced by the numbering trigger in the inserting transaction; it never moves back. |
| `workspace_mutation_audit` | append-only | Append-only actor evidence recorded in the same transaction as an asset or finding effect. Historical and standalone authors stay explicitly unknown; no free-form values or notes are copied. |
| `workspaces` | read-only | Provisioned by the owner role; new hosted workspaces start provisioning, and only platform setup activates or suspends them. Fresh standalone bootstrap creates active. The application only reads its own. |
<!-- matrix:end -->

## Edge cases and the outcome each one gets

[`tests/edge-cases.sql`](tests/edge-cases.sql) runs each of these against the
real schema, as the application role unless the case says maintenance:

| Case | Outcome |
|---|---|
| A correction of the same asset, month, kind, family and currency | Accepted; exactly one current entry per chain |
| A second correction of one entry, or one that changes month | Refused |
| The same export booked twice | Refused by its external id |
| Amounts past 2^53 cents, negative adjustments | Exact; accepted |
| A lower-case currency, a mid-month period | Refused |
| A provider price below a cent; an unknown price | Exact; unknown is NULL and excluded from the known subtotal |
| An unknown price stored as 0 | Refused |
| A 20-day imported estimate beside 30 days of daily estimates | The daily month is shown instead |
| A month of daily estimates with nothing booked | One estimate with a negative id |
| Daily estimates short of an import's coverage end (or of the month's end, coverage unknown), missing the 1st, or missing a day | The import stays |
| A reconciled figure from the daily source's provider; a payment under another source correcting that provider's estimate | Shown; no daily stand-in |
| Other ad revenue beside a provider's estimate; a day fetched twice | Kept beside the daily month; counted once, at its newest amount |
| Sales reported one per item, one of them restated | Each item's newest figure is current |
| Another provider's daily month beside a Mediavine import | Both shown, each under its own source and family |
| A day a release before the ledger writes to `mediavine_daily` | Reaches the ledger under `mediavine-journey`, naming its run |
| A revenue source the vocabulary does not name; an observation with no account; rewriting or removing an observation; the application adding a source | Refused |
| Maintenance reading every workspace's ledger at once | Each workspace's months stay its own |
| A change entry with its class, id and prediction, and no money; a cost naming the change it was spent on | Accepted |
| A change entry without its prediction or any part of it, or with a chance outside 0 to 1 (NaN included), a negative cost or a signal on the day it ships | Refused |
| Revenue or cost carrying any part of a prediction | Refused |
| A change entry naming an amount, a booking state or a coverage, or naming no change or no currency; a change under a money family; a cost under a change class; revenue or cost with no amount, currency or booking state | Refused |
| The same change booked twice; a correction of a change naming another change, class or month, or stating another prediction; a second successor | Refused |
| A correction of a change entry with the same asset, month, class, change and prediction | Accepted; one current entry per change |
| The application or the owner editing a booked change's class or prediction | Refused |
| The financial view beside a change entry | Money only: the change is never counted |
| Taking a held lease, renewing or releasing another holder's | Refused; an expired lease is taken over |
| Credential rotation for the same asset | Same series |
| A new asset or reporting zone, even with equal values | A new series; both values kept |
| A same-day report retry | Revision 2; the newest is current, under the day's one number |
| The earlier revision's alerts nobody touched | Replaced by the retry: in no list, count or action; the ones the operator touched stay |
| Replacing a touched alert; resolving or dispositioning a replaced one; an alert replaced by its own report | Refused |
| A still-open alert read after later readings | Its newest reading's severity, message and inputs; its row keeps the first |
| Malformed report JSON, an impossible date, an envelope that is not an object | Refused |
| A settings document that is not JSON, or neither an object nor a list; a change filed under a file path | Refused |
| A settings document that is a list (`config/pull.json`) | Accepted |
| A lease flag of 7, an insight payload that is a list, an upper-case hash | Refused |
| A window that ends before it starts; a provisional day after the window | Refused |
| A one-day GA4 window whose provisional day precedes its start | Accepted |
| An observation under another asset's series, or under a failed run | Refused |
| An alert citing another asset's report; revenue under another asset's run | Refused |
| "No page" written as NULL in the reclamation list | Refused; `''` means no page |
| A reading that was not taken; a quiet night | NULL, never zero |
| NaN or an infinity (a reading, a provider cost, a median open age), a negative count, more errors than open alerts | Refused |
| A watch offset read twice | Refused |
| An asset icon read that found a dark icon only, found none, or reached nothing | Accepted |
| An asset icon read naming no icon; an icon on a read that found none; an icon that is not a web address | Refused |
| Each writer's own change: acknowledging and resolving an alert, a same-day hygiene re-run, closing a watch, saving settings, upserting a day's counts (the whole-workspace row included), upserting an account-level capability, replacing counters, leases and retry state, re-stamping and sweeping task photographs, undoing a mark, retiring an asset | Accepted |
| A metric an integration does not report, an unknown integration, a watch on a metric its integration does not report, an unknown check | Refused by the shared vocabulary |
| The application adding to the shared vocabulary | Refused |
| The application deleting an asset, even one with no history; a second asset on a domain another has | Refused |
| The application moving or removing an insight snapshot, or removing an observation | Refused |
| Maintenance moving or removing either of an asset's two newest insight snapshots, a move with the wrong hash, removing an unmoved snapshot | Refused |
| Maintenance removing the next-older snapshot once its move is recorded; the former second-newest, once a newer one arrives and its move is recorded | Accepted |
| Maintenance removing an observation inside its 13-month window, even one already exported | Refused |
| Maintenance removing an old run the export has not covered; the same run once its export is recorded | Refused; then accepted |
| Maintenance changing any row, adding one, removing an asset or money | Refused |
| Each workspace's first row of every numbered table; B's first alert, whose shared identity is not 1 | Number 1 |
| Rows written in A; B's next number | A's numbers run on; B's is unchanged, and B sees only its own counters |
| An insert rejected by a constraint after it was numbered | Its counter change rolls back; the next insert can use that number |
| A ledger correction skipped by `ON CONFLICT DO NOTHING` | No row or money is booked; its number is consumed, and the next entry remains unique |
| The application bringing its own number, changing one, moving a counter back or advancing another workspace's | Refused |
| The owner supplying a number during recovery; the same number again; the store's next | Accepted; refused; past it |
| The owner bringing an asset's place; the next new asset; retiring an asset | Accepted; the place after it; the place kept |
| The application choosing a new asset's place; two assets at one place; a place below 1 | Refused |
| A move: the assets it spans above the counter, then each at its new place | Accepted; the counter unchanged |

## Applying it: the development profile

`pnpm db:try-migrations` ([`scripts/postgres-migrate.mjs`](../../scripts/postgres-migrate.mjs))
applies these migrations to a development database and to nothing else. It is
not the live store's tool (that is the operator-only `pnpm os:migrate`,
[below](#applying-it-to-an-installations-own-database)), and nothing runs it
but this command: no runtime, restart
or update loads it, so a restart never applies schema.

```sh
pnpm db:try-migrations status --dir /tmp/noticeos-dev   # applied, pending or changed; only reads
pnpm db:try-migrations apply  --dir /tmp/noticeos-dev   # every pending migration, in one transaction
pnpm db:try-migrations bootstrap --dir /tmp/noticeos-dev --slug main --name "My portfolio"   # the one workspace, once
pnpm db:new-migration add_example_table            # the next numbered file, from a template
```

| Target | What happens |
|---|---|
| `--dir` naming a missing or empty folder | A throwaway cluster is created there; each command starts it on a private unix socket (no TCP port) and stops it again |
| A test run's cluster (`scripts/postgres-test-cluster.mts`) | Also listens on 127.0.0.1 at one port, for `noticeos_app` alone, by a password made at its start and held only in memory: the way a Worker's Hyperdrive binding reaches it (a local Hyperdrive binding is a plain TCP pipe, and workerd opens no unix socket) |
| `--dir` naming a folder this profile made | Reused |
| `--dir` naming any other non-empty folder | Refused untouched |
| `--url` on this machine (localhost, a loopback address or `?host=/socket/folder`), database name ending in `_dev`, marked for development | Used |
| `--url` naming another host, a password, a parameter other than `host=` and `user=`, or a name not ending in `_dev` | Refused before connecting |
| `--url` naming a database not marked for development | Refused before any write. To mark a throwaway database: `ALTER DATABASE noticeos_dev SET noticeos.profile = 'development'` |

**A run.** `status` reads in a read-only transaction. `apply` takes the
runner's advisory lock (a second runner is refused, not queued), checks the
applied set is the one it planned against, creates the three roles if this
development database has none of them, applies each pending file as
`noticeos_owner` and records its SHA-256 in `noticeos_migrations.applied` —
all in one transaction, so a failure anywhere leaves the database exactly as
it was and names the migration that failed. With nothing pending it changes
nothing. A recorded migration whose file changed, a recorded one whose file is
gone, or a pending one older than the newest applied stops the run before it
starts: a correction is the next migration, never an edit.

**Bootstrap.** A new install has one workspace, created once after the first
apply: `bootstrap` counts existing workspaces as `noticeos_owner` (through
its one read policy on the list, `owner_lists_workspaces`) and, if there are
none, inserts the new one inside its own id, under an advisory lock so two
bootstraps cannot both create one. A second bootstrap creates nothing and
names the first. It needs no other role, so the same bootstrap runs on an
installation's own database, where the session is the owner's own login
([below](#applying-it-to-an-installations-own-database)). Nothing is copied from its output: the Workers and scripts
ask the store for the one workspace (`store.onlyWorkspace()` in
[`packages/postgres`](../../packages/postgres/README.md#using-it), through
`noticeos.only_workspace()`), so a new install needs no id in a file or a
binding. Until the bootstrap runs, or once a second workspace exists, the
store names none and no transaction opens.

**Writes on the application's behalf** go through `inWorkspace` in
[`scripts/postgres-dev.mjs`](../../scripts/postgres-dev.mjs): one explicit
transaction that sets `ROLE noticeos_app` (the owner only to provision a
workspace), `noticeos.workspace_id` and `TimeZone = UTC` with `SET LOCAL`,
runs the SQL and an optional read, and commits, or rolls back whole on any
error. Values cross as text and are cast in SQL, and a read comes back as the
server's own text through COPY, so money past 2^53, six-decimal prices,
microsecond times and doubles read back exactly and NULL stays apart from the
empty string; a JavaScript number that is not a safe integer is refused
before anything is sent.

**Credential custody.** The profile holds no secret. A throwaway cluster
trusts only its owner's private socket; a URL carrying a password is refused
(use a local trust or peer login). Every psql child runs with the `PG*`
environment and `DATABASE_URL` removed and with no password or service file,
so only the checked command line decides where it connects. Nothing here reads
`.dev.vars`, `.dev.secrets.json`, the bootstrap secrets or Wrangler, and the
OS's own login and credential handling are unchanged. The runner's
connections are its own, never the application's pool.

## Applying it to an installation's own database

***Operator-only.** DB migrations for existing installations remain
operator-only forever ([AGENTS.md](../../AGENTS.md)). The approved
[`pnpm os:setup` exception](host/README.md#a-new-installation) uses the same helpers
only for a provably new, empty installation; it never applies to an existing one.*

`pnpm os:migrate` ([`scripts/os-migrate.mjs`](../../scripts/os-migrate.mjs), over
the engine in [`scripts/postgres-apply.mjs`](../../scripts/postgres-apply.mjs))
is the development runner pointed at the installation's database. It calls the
same code, so every guarantee of [a run](#applying-it-the-development-profile)
holds: the lock, one transaction, a hash per file, the refusal of a changed,
missing or out-of-order migration, and the bootstrap's lock. It finds the
database from the stack selector `.local/stack.json` (or `--config <file>`):
the owner's address is `owner.url` beside the `noticeos_owner` secret file
the stack's resolved Compose declaration names, or in the folder
`--secrets <folder>` names. From the stack, it connects on the port Compose
publishes Postgres on, so a port moved with `pnpm os:apply` keeps working;
`owner.url` keeps the port it was first written with.

```sh
pnpm os:migrate                                                  # only reads
pnpm os:migrate -- --apply                                       # prints the plan, asks for the name, applies
pnpm os:migrate -- --bootstrap --slug main --name "My portfolio"     # the one workspace, once
```

On an existing installation the order is: `pnpm os:status`, a backup you can
restore (`pnpm os:backup`), `pnpm os:migrate`, `pnpm os:migrate -- --apply`,
then `pnpm os:update`. The app keeps running during the apply: migrations are
additive unless the release's own instructions say otherwise
([below](#changing-the-schema)).

Without a terminal, `--confirm <name>` stands in for the typed name.

| It | How |
|---|---|
| Reads before it writes | `status` reads and prints each migration as applied, pending or changed, the workspaces, and what stops an apply. `apply` and `bootstrap` print the same plan first |
| Needs the database named | At a terminal it asks for the name; otherwise `--confirm` with the database's name. Without it, or with another name, nothing changes |
| Refuses a development database | A name ending in `_dev`, before connecting; a database marked `noticeos.profile = 'development'`, before any write. It names `pnpm db:try-migrations` instead |
| Runs as `noticeos_owner` | The session must be the owner's own login. The roles and the database come first, from the Postgres service's first start ([step 2](host/README.md#the-steps)); it never creates a role or a database, and refuses where one is missing or the owner may not create schemas |
| Applies only frozen migrations | A pending migration [`frozen-migrations.sha256`](frozen-migrations.sha256) does not list stops the run, and so does a frozen file that changed ([below](#changing-the-schema)) |

**Connecting.** It needs psql alone on the machine, not a Postgres server:
the database may run in a container or at a provider.
The installation's Compose service ([`host/`](host/README.md)) needs a
password: `pnpm os:migrate` reads
`postgresql://noticeos_owner:<password>@<host>:<port>/<name>` from `owner.url`
in the stack's Postgres secrets folder (`pnpm db:create-secrets` writes it)
and hands it to the engine as `--url-from NOTICEOS_OWNER_URL`, a variable in
psql's environment only, with at most `sslmode`, `sslrootcert` and
`channel_binding` besides. A server
installed on the machine itself can instead admit the owner on its local
socket by a peer login with no password: nothing more for psql's own socket,
or `--socket <folder>` and `--port <n>` for another. The command reads no
other variable (never `DATABASE_URL` by itself), refuses a URL naming another
login or database, passes the password to psql only in its environment, and
prints `***` wherever it would repeat it. Every psql child otherwise runs with
the development profile's clean environment.

**The one workspace.** A new installation needs exactly one workspace
before its first use. `bootstrap` creates it once with the development
bootstrap's own code. The application resolves it from the store, never from
an id copied into a file or binding.

**Exit codes:** 0 done (for `status`: nothing stops an apply), 1 failed and
rolled back (for `status`: something stops an apply), 2 refused, nothing
changed, 3 no Postgres tools on this machine.

The runner, restart and update cannot load the schema helper.
Only explicit operator tools, tests and the approved
[new, empty installation setup](host/README.md#a-new-installation) may use it.
The import-graph guard in
[`scripts/postgres-migrate.test.mjs`](../../scripts/postgres-migrate.test.mjs)
checks those boundaries and catches planted runtime entrypoints.
`pnpm os:update` holds an image that opens this store against the database's
record: when `main` changes the schema it refuses a migration the database has
not applied, naming `pnpm os:migrate`, and it treats a change to
[`roles.sql`](roles.sql) as operator maintenance. It reads the record in a
READ ONLY transaction as the application login and loads neither this command
nor the runner
([Merging is not deploying](../../scripts/README.md#merging-is-not-deploying-osupdate)).

## Changing the schema

`0001_baseline.sql` is frozen:
[`frozen-migrations.sha256`](frozen-migrations.sha256) records its hash, and
it never changes again. Every later change is the next numbered migration
(`pnpm db:new-migration <name>`), frozen the same way once a kept database
applies it: whoever applies it first runs, from this folder,
`shasum -a 256 migrations/<file>.sql >> frozen-migrations.sha256` and commits
the line. `scripts/postgres-model.test.mjs`
fails while a listed file's hash differs, and it checks the operational model
against the schema the whole set of migrations builds, however many there
are.

**Before a real database applies a migration, it is frozen.**
`pnpm os:migrate` refuses a pending migration the list does not hold,
and prints the line to run. The order is: freeze the pending migration
(the `shasum` line above), commit and verify it, then explicitly apply. The
command never writes the list itself: the freeze is a commit, reviewed and tested
like any other, and a command that edited the repository would leave every
installation's checkout changed.

**A migration keeps every app version eligible for rollback working.** The
previous code runs on the new schema from the apply until the update
(`pnpm os:migrate -- --apply` → `pnpm os:update`), while the app keeps
running. So a change that would break it, such as a
dropped or renamed column, is split: add in one migration, remove in a later
one, once no release an installation could still run uses it.
`pnpm os:rollback` is refused across a schema change. App rollback retains
the updated database; it never reverses a migration. This compatibility rule
does not authorize applying a migration.

## How it is proved

The [index purposes and plan proofs](indexes.md) explain the explicit indexes
and the nonduplicated observation keys against the current PostgreSQL readers.

`pnpm test:scripts` runs the proofs of the model, the runner and the
operator's command (below), and
[`scripts/postgres-test-cluster.test.mjs`](../../scripts/postgres-test-cluster.test.mjs)
proves a test run's loopback cluster: over TCP only `noticeos_app` gets in, and
its password is in no file. A machine that cannot start a Postgres 15+ server
skips their live parts with the reason; `NOTICEOS_REQUIRE_POSTGRES=1` makes
them required. CI puts PostgreSQL 18's server binaries on PATH before
`pnpm -r test` and sets it for that and for `pnpm test:scripts`, so there they
always run (`scripts/ci-contract.test.mjs` keeps both in the workflow).

PostgreSQL 18 is the only supported major: CI, the Compose host profile and
the cloud development setup run it, and no other major is installed or
qualified. Fresh throwaway clusters on PostgreSQL 17 or later use the builtin
`C.UTF-8` locale, matching the pinned fresh-install host. The runner proof
reads the database's locale provider and locale, then checks default ordering
of non-ASCII text. On a developer's machine the throwaway helpers also start
PostgreSQL 15 or 16, without the newer initdb flags; CI never runs those.
Local customer workspaces refuse to start on anything but 18.

[`scripts/host-backup-postgres.test.mjs`](../../scripts/host-backup-postgres.test.mjs)
dumps a synthetic store and restores it into a new, empty PostgreSQL 18
cluster. It compares every row, sequence, constraint, policy, function and
migration record, then checks workspace isolation, immutable ledger entries,
an amount past 2^53, non-ASCII text and the next workspace number after
restore.

**Shared memory.** Each running server holds one
System V shared-memory segment, and a machine has few (macOS: 32). A
throwaway start therefore refuses where this process may not list segments,
as in an agent's sandbox, which lets a server make one and then refuses it
to the server, leaving it behind; the proofs skip there. Before it starts,
it removes the segments dead servers left: this user's, attached by nobody,
made by a process that has exited, of a server's size and mode, logging
each. Every server is stopped by its own `close()`, and on exit, SIGINT,
SIGTERM or SIGHUP. SIGKILL lets a process run nothing, so the process that
starts a server also starts a watchdog beside it
([`scripts/postgres-watchdog.mjs`](../../scripts/postgres-watchdog.mjs)):
detached, reading from a pipe only that
process holds one line per server, written before `pg_ctl start` runs, and
another once the start returns. When the pipe closes, however the process
ended, the watchdog gives each of its servers still running an immediate
shutdown (the SIGQUIT `pg_ctl stop -m immediate` sends), on which the server
removes its segment. A server counts as its own only while the folder's
`postmaster.pid` names it as listening in the private socket folder that
process made for it, so a server started again in that folder is left
running. A server whose start had not returned yet may not have written that
file, so the watchdog waits for it, up to 30 seconds, while its socket folder
is still there. The sweep above stays the second line.

[`scripts/postgres-model.test.mjs`](../../scripts/postgres-model.test.mjs), the model:

- **Always:** every table and view the migrations build has a revision rule
  in `model.json`, over real columns. The whole migration set is read in order
  through each later `ALTER`, `RENAME` and `DROP`. Migrations are numbered
  without gaps, hold plain SQL and preserve every frozen hash. Retention and
  NULL identity rules name real columns, the capacity catalog covers every
  operational table, generated schema docs match their sources, and the SQL
  consumer reader distinguishes qualified names. No legacy schema or
  installation folder is required.
- **On a throwaway cluster:** the runner applies the migrations and the
  roles; the tables and views Postgres built are exactly the static reading's
  (and again with a synthetic later migration that alters, renames and drops);
  the fixture fills every table for two workspaces; then
  [`tests/rls-denial.sql`](tests/rls-denial.sql) (no table shows, accepts,
  changes, removes or lets you reference another workspace's rows; nothing is
  visible with no workspace named; the owner is held too, beyond reading the
  list of workspaces; `noticeos.only_workspace()` is the one function that
  runs with its owner's rights, and names none of two) and the edge cases
  run; finally the app role's privileges are compared with `model.json`
  column by column, the maintenance role's with `retention` and
  `maintenance` (and that it reads every table's size and row estimate), the
  shared vocabulary's (read-only for both), the retention
  trigger's arguments with `retention`, `nullIdentity` with the keys and links
  Postgres built, and [`constraints.md`](constraints.md) with the catalog.
- **On a cluster of its own, the numbers**: two
  workspaces writing in turn through the application's transaction each count
  from 1 while the identity underneath counts both; two transactions numbering
  in one workspace at once — before its counter exists, and again once it
  does — make the second wait, then take the next number, or the first's own
  when the first rolled back; three sessions of ten transactions each, all at
  once, hand out every number once and skip none.

[`scripts/postgres-migrate.test.mjs`](../../scripts/postgres-migrate.test.mjs), the runner:

- **Always:** the connection strings it refuses before connecting, what a psql
  child inherits, that no number passes through floating point, that the
  freeze guard catches an edited frozen migration, and that nothing at runtime
  can load it outside the approved new-installation setup; the operator's
  `pnpm os:migrate` remains explicit. The same guard, run on a planted
  checkout, catches each forbidden way in. Every case holds however many
  migrations follow the baseline.
  The segment listing reads alike on macOS and Linux, only a dead server's
  segment is removed, and a refused listing starts no server. The watchdog
  stops only a server its folder names as listening in its owner's socket
  folder, and waits, bounded, for one still starting.
- **On throwaway clusters:** status only reads; apply records each file's
  hash; a second apply is a no-op; a failing migration rolls the whole run
  back; an edited migration stops the next run; a second runner is refused
  while one holds the lock; a workspace transaction commits exactly or not at
  all, as the application role; bootstrap creates the one workspace once; a
  throwaway cluster records query statistics; a URL reaches only a database
  marked for development; a server killed with SIGKILL leaves its segment and
  the next start removes it; a command stopped by SIGTERM or SIGINT, or
  exiting before `close()`, stops its server and leaves no segment; a command
  killed with SIGKILL has its server stopped by its watchdog within 10
  seconds, with no segment left and nothing for the next start in that folder
  to sweep, and so does one killed while its server is still starting; and
  that watchdog leaves running a server someone started again in its folder.

[`scripts/postgres-apply.test.mjs`](../../scripts/postgres-apply.test.mjs), the operator's
command for an installation's own database:

- **Always:** the target is checked before anything connects (a development
  database, `--dir` or `--url`, a relative socket, an unset variable, a URL
  naming another login, database, host list or parameter), and no refusal
  repeats a password; a password reaches psql only in its environment, never
  its command line, and no output repeats it, even where psql would.
- **On a throwaway cluster that imitates a server on the machine itself:**
  the three roles with logins, databases owned by `noticeos_owner` with
  CONNECT taken from PUBLIC, and a peer-login `pg_hba.conf` with its map
  ([`scripts/fixture-postgres-peer-host/`](../../scripts/fixture-postgres-peer-host/pg_hba.conf)),
  so the owner gets in over the private socket by a peer login and the
  application cannot. There: status only reads; apply prints
  its plan first and changes nothing until the database is named again; it
  refuses a migration that is not frozen, a frozen one that changed, a
  recorded one that changed or is gone, a development database and one the
  owner may not build in; it applies as the owner, records each file's hash
  and leaves the database's own grants as they were; a second apply changes
  nothing; a failing migration leaves the database exactly as it was; a
  second run is refused while one holds the lock; bootstrap creates the one
  workspace once, and two at once in separate processes cannot both create
  one. With psql alone on the machine, no `initdb` or `pg_ctl`, status
  reaches the server and prints its plan, while a
  throwaway cluster still needs the server binaries. On a second cluster, a
  host that needs a password: the owner's URL comes from the variable named,
  works over TCP, and neither it nor a wrong one is repeated.

[`scripts/postgres-host-profile.test.mjs`](../../scripts/postgres-host-profile.test.mjs)
and [`scripts/postgres-secrets.test.mjs`](../../scripts/postgres-secrets.test.mjs),
the Compose profile ([`host/`](host/README.md)) where no container app is
needed:

- **Always:** `compose.yaml` publishes one port, on 127.0.0.1 alone; runs the
  pinned multi-architecture PostgreSQL 18 with query statistics and the
  builtin `C.UTF-8` order; keeps the data on a named volume whose name follows
  the project; comes back by itself; takes every secret as a file and none as
  a value; names no path of one machine. `pg_hba.conf` admits the superuser
  on the container's own socket only and the three logins over TCP only to
  `noticeos`, by password. `first-start.sh` refuses a secret that is not a
  verifier before it creates anything. `pnpm db:create-secrets` writes each
  file with the right mode, a verifier that checks its own login's password
  and no other, URLs that pass `pnpm os:migrate`'s own check, prints no
  password and never replaces a file.
- **On a throwaway cluster:** `first-start.sh` builds the roles, logins,
  database and query statistics; the profile's `pg_hba.conf` then decides who
  gets in and what is refused; `pnpm os:migrate` runs with psql alone by
  the owner's URL; `DATABASE_URL` reaches the one workspace through the
  Workers' store helper; and no password is in the query statistics, their
  text file or the server's log.

The rerunnable container fixtures are
[the application Compose proof](../../scripts/container-compose.test.mjs)
and [the container backup/restore proof](../../scripts/container-backup-compose.test.mjs).
Read their explicit opt-ins and fixture requirements before running them;
they create disposable resources and are not checks against an installation.

Read the current [SQL consumers](consumers.md) with `pnpm db:consumers`;
it scans source files and needs no database. There is no saved inventory to update.

`pnpm generate` writes the matrix above, and `pnpm generate -- --check` fails
while it is stale. Regenerate it together with [`constraints.md`](constraints.md)
with `node scripts/postgres-docs.mjs --write`; the model's test fails while either
disagrees. constraints.md needs Postgres, so that command starts its own
throwaway one. Where none can start, it writes the matrix and exits 3.
