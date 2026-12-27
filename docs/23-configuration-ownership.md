---
status: accepted contract v1; local hosted composition implemented; remote activation unqualified
---

# 23 — Workspace ownership and authorized execution

**A workspace owns a portfolio and is the tenant isolation boundary.** People
may belong to several workspaces. Assets, evidence, integration connections,
tasks and workflow activity stay with their owning workspace in every request,
background job and export. A deployment can serve one workspace or many.

Hosted tenancy follows comparative research of hosted tenancy models:
invitation-only customer onboarding and an open, read-only public demo. The
shared Postgres schema remains, and tasks live in Ntasks
([Ntasks is the task authority](#ntasks-is-the-task-authority)). The
[glossary](../CONTEXT.md) defines the product terms.

This is the accepted implementation contract, not evidence of hosted safety.
Existing deployments keep their current access boundary until an explicitly
approved activation.

## Current source

The source establishes the starting point:

- The [Postgres schema](../db/postgres/migrations/0001_baseline.sql) already has
  workspace-leading keys and relationships, forced row security, and a
  non-owner application role without row-security bypass. The
  [store](../packages/postgres/src/store.mts) sets workspace context per
  transaction. Retain this implementation.
- At that baseline, Tower and ingest discovered the installation's **only** workspace;
  discovering more than one fails. They did not authenticate customer membership.
  [Configuration caching](../workers/ingest/src/config-store.ts) already includes
  workspace identity. Configuration documents and credentials are workspace
  rows; credentials currently allow one record per provider per workspace.
- Tasks live in Ntasks. Each site maps to the Ntasks project with its task
  prefix, and the installation reaches Ntasks with one service credential
  ([Keep tasks in Ntasks](guides/keep-tasks-in-ntasks.md)).
- Browser state, native job dispatch, some private caches and object paths
  assumed one installation at that baseline. Environment credential fallback
  was not yet restricted to an explicit standalone owner.
- The local [demo seeder](../scripts/demo-seed.mjs) fills a fresh isolated
  installation with synthetic records. It is neither a hosted membership
  implementation nor an ongoing simulator.

Current source has explicit hosted/demo admission, invitation-only identity,
workspace-bound Tasks, scheduler journals/status and scoped archive readers.
The [operator runtime instructions](../scripts/README.md#hosted-runtime-composition-and-recovery)
map those compositions to their modules and disposable tests. These are local
implementation facts, not an activated public service or a qualified remote
network, delivery or recovery configuration.

## Identity, membership and roles

A person has one Notice identity and zero or more workspace memberships.
External login identities use the provider's stable issuer and subject;
matching email strings alone cannot merge accounts. Provider-connection OAuth
is separate from signing in to Notice. Authenticated sessions and identity
validation use a maintained authentication component or standard identity
provider; Notice itself handles workspace membership and action authorization. The
component is selected through a bounded runtime and lifecycle proof, without
requiring a paid identity vendor or inventing password/session cryptography.

**Initial hosted sign-in uses an email one-time code.** Invited people prove control of their email;
creating a new identity requires a valid invitation. Sign-in does not create a
workspace or grant membership. Codes and sessions use the maintained component,
with a replaceable mail delivery adapter and no mandatory identity vendor.
Google login and password login are not part of this initial experience. Local
implementation uses captured fixture mail; real sending and auth activation
remain separately approved operations.

The hosted Tower exposes only the three fixed email-code paths in
[`identity-protocol.mts`](../scripts/identity-protocol.mts), not the auth
library's general handler. Enrollment links contain a mailbox-bound enrollment
ID; the browser entry must remove that selector before requesting a code.

A code works only for what it was requested for: ordinary sign-in, or one
enrollment or invitation. Entered anywhere else it is refused, the same way as
a wrong code. Each use counts its own wrong tries, so a refused try never uses
up another code. A code also stops working after five minutes, after three
wrong tries and once it has been used. An expired or revoked enrollment opens
nothing: no code is sent for it, and a code sent earlier no longer enrolls
anyone. An enrollment never makes someone an owner on its own. That
takes a code from the invited mailbox and then the operator's `activate`, with
a check of the Ntasks project. The operator can
[replace an expired enrollment](../scripts/README.md#replace-an-expired-enrollment).

Sign-out checks the tab's captured session and revokes that server session. It
does not expire the shared browser cookie, because a delayed response could
otherwise erase a newer login from another tab. The revoked cookie grants no
access and a successful sign-in replaces it.

**A sign-in ends 7 days after the person last used Notice in that browser.**
There is no upper limit. The page reports use with a `POST` to `/api/session`,
at most once an hour: when a person opens Notice or comes back to its tab, and
when they click, tap, type or scroll. It never reports a use that is more than an
hour old. Nothing else renews a sign-in. Reading it does not, so a page that
refreshes itself, a reload and a connected agent keep nobody signed in. The TV
dashboard and the page that connects an agent can open with nobody there, so on
those two only a person's action counts.

The server renews only the sign-in that the tab names, while it is still open
and its person is still a member of the workspace on the page. A sign-in that was
ended or has run out is never renewed. The answer sets the same cookie with a
later end. The page waits at most ten seconds for that answer and drops it when
the person signs out, to keep it from replacing a newer login in another tab.

The Cloudflare HTTP adapter requires a server-declared Cloudflare edge profile,
Cloudflare request metadata and a valid `CF-Connecting-IP`; it rejects Worker
subrequests and ignores arbitrary forwarded-address headers. This follows
[Cloudflare's documented header behavior](https://developers.cloudflare.com/fundamentals/reference/http-headers/).
The [local customer runner](../scripts/README.md#run-local-customer-workspaces)
uses a server-declared loopback profile. Its gateway verifies the socket peer
and supplies an in-memory proof that a browser cannot set. A Compose tunnel
can specify one public HTTPS origin with a loopback-only published port.
It uses the native gateway proof and the immediate socket peer for rate
limits. The gateway checks the Host and strips forwarded client addresses.
Refused reports and releases that sites send with their own tokens are counted by
that same peer. The count changes only what a refused request is told, so it
never refuses a token that is right. The gateway limits how many of these
requests are at work at once.
Delivery uses the configured
`NOTICEOS_IDENTITY_EMAIL` binding and server-selected sender after the code
transaction commits. No real sender or hosted auth profile is enabled by the
checked-in standalone configuration. The actual Tower proof in
[`workspace-auth-worker.test.mjs`](../scripts/workspace-auth-worker.test.mjs)
uses synthetic edge metadata and captured mail; it does not certify a deployed
proxy or live delivery.

Customer workspaces are **invitation-only initially**. Platform-authorized
provisioning creates a workspace and its first owner; an owner can invite people
to that workspace. An invitation has a workspace, intended recipient, role,
expiry and single-use acceptance. Signing in without an accepted invitation
does not create a customer workspace. The public demo requires no membership.

A customer server can name its operator: the `installationOperators` list in the
host's private settings holds the sign-in emails of the people who run it. The
Tower compares that list with the verified email of the captured session, on the
session answer and again on every request of the operator's page. A role in a
workspace, an address in a request or a header never makes anyone the operator,
and without the list the page and its route do not exist. The operator can
create an empty workspace, invite its first owner, and repeat, cancel or replace
that invitation. Creating a workspace adds no membership, so the operator reads
nothing in it. The database accepts the write through one function for the
identity login (`noticeos_identity.create_workspace`, migration 0047), which can
only add a new workspace with the released defaults and its yearly
`workflows.run` grant. Platform maintenance, such as deletion, suspension and
renewal, is not part of the page.

An operator can prepare first-owner enrollment for an existing standalone
workspace after applying the handoff migration. Verified email and a live
project-scoped Ntasks check are required before first ownership and the
workflow service grant commit. Preparation and activation preserve the
workspace's lifecycle, settings and stored evidence.

For a first owner using a separate Ntasks service, the platform verifier checks
the deployment's exact project mapping and current project-scoped write grant
before activation. Verification reads the service identity and project catalog.
The first owner verifies the enrollment email through the ordinary sign-in
flow. A complete standalone database restore preserves the workspace ID but
does not create hosted membership. First-owner preparation and activation
both require a single workspace in the database. On a new host, restore the
standalone backup and finish enrollment before provisioning the demo or any
other workspace. Fresh customer workspaces use the invitation flow.

The hosted Tower's fixed membership route accepts owner commands and bounded
member or invitation listings. It checks the tab's captured session and current
owner authority under the membership transaction's locks. Recipient acceptance
uses a separate route: the stored invitation selects the workspace, and the
verified email, expiry and pending state must match. Both routes reject demo
and standalone requests. Invitation mail uses the same configured delivery
adapter after commit; delivery failure returns the saved invitation ID for
resending. Membership responses never replace session cookies.

**A lost mailbox gives nobody access by itself.** An owner who is still signed
in, or a second owner, invites the new address. For an only owner who is signed
out everywhere, the server's operator decides after a video call and approves
that one case. A request, an email from any address, an invoice or an ID scan
never grants access, and the person who asks is not told whether a workspace
exists.
[`hand-over-owner.sh`](../deploy/cloud/lost-mailbox.md) writes to the old address
and every member and waits two days. An objection ends it, and so does any
sign-in of the old owner after the message, also one they signed out of again.
Six days after the message it can no longer be finished. The new address joins
as a viewer through its own emailed code. One step then makes it the owner,
takes the old owner out of the workspace, signs them out everywhere and ends the
access of the agents they allowed. When the handover ends without that step, the
new address is out again, with everything it gave to others. Each step is a
record in the workspace's configuration history with who decided it, when and
why.

| Authority | Allowed scope |
| --- | --- |
| Owner | Ordinary workspace operation, measurement settings, plus membership and role administration, the download of a product's figures (`figures.export`), the answer to a request for extra agent work (`spending.allow`), and which sources the schedule collects from (`collection.choose`). Cannot give away the last owner or administer another workspace. |
| Operator | Workspace evidence, assets, integrations, tasks, settings, measurement settings and ordinary workflow operation; no membership administration and, in a hosted workspace, no figures download. The operator of a standalone installation can download them. |
| Installation operator | Named in the host's settings, never by a role. Creates customer workspaces and invites their first owner. Reads no workspace it is not a member of. |
| Viewer | Approved evidence, charts, revenue, costs, task details and sanitized settings/provider summaries; no account balances (`balances.read`), mutation, secret access or external execution. |
| Demo reader | An anonymous reader bound by the server to the configured demo workspace and the narrower public-demo policy below. |
| Workspace service principal | Explicit named actions for a particular job or integration; no implicit owner role. |
| Platform maintenance | Deployment provisioning, physical stores, backup and recovery. Not granted by owning a workspace. |

A person's agents hold no role of their own. Each call is checked against the
permission the person gave the agent and the person's current role in the
workspace the call names. **Settings** > **Connected agents** lists a person's
own agents and ends one: its permission, its stored tokens and any unused
sign-in code are deleted together, for every workspace. A person's removal, a
lower role and a disconnected agent all apply from the next check. A panel query
is checked when it is asked, when its turn comes and before its answer leaves,
so a waiting or running query answers nobody who lost access meanwhile. An
access token from before a disconnect stays refused after the person allows the
agent again. The owner handover above ends agent access with the same
statements (`scripts/end-agent-access.mts`).

Account balances (`balances.read`) are what a bank account holds, the payments
in and out of it, and the prepaid credit left with a data provider. The address
of a Tempo payment wallet and the single payments into it count too, because
anyone who has them can look up what the wallet holds. Owners, operators and a
standalone installation read them. The server leaves them out of every answer to
a viewer, and no agent scope or service grant carries them;
revenue and costs, including the monthly totals, stay visible to a viewer. The
public demo shows its invented balances.

Roles map to named actions at one authorization boundary; handlers do not
independently reinterpret role strings. Protected operations in
[AGENTS.md](../AGENTS.md) remain operator-directed. Measurement settings
(`measurement.write`) are alert thresholds, watch windows, the monthly data
budget, conversion events and journeys, PostHog funnels and a new site's first
data sources. A signed-in owner or operator may save them by hand in a hosted
workspace; viewers, agents, scheduled jobs, service principals and the demo
may not. Each save records the person
and time: settings in `config_changes`, watch windows in
`workspace_mutation_audit` (`watch.create`, migration 0041). A role, workflow or
service credential cannot promote auth, billing, migrations, consent, measurement
controls or other forbidden operations into agent autonomy. No billing,
custom-role editor or public customer signup is implied by this contract.

Product-use stages are presentation selections over already saved event
aggregates. Exact `product-use-stages` register operations use ordinary settings
admission, including a validated stages-only insert into an absent asset
holder. They do not change collection, conversion/value-event declarations or
measurement rules. Whole-holder replacement/deletion, ancestor writes and
neighboring measurement fields cannot use that exception.

A human response, choice, dismissal, approval or dispute on a task is recorded
by Ntasks only for a person signed in to Ntasks, with the `tasks:decide` scope
the Tower asks for when the person signs in. The installation's service
credential cannot record one, and demo readers cannot decide. Ordinary task
closure or removal of the human marker cannot substitute for this action.
Recording a decision may unblock work; it does not execute or authorize a
protected operation.

## Authorized execution context v1

Before resolving workspace data or execution capabilities, every HTTP, private
RPC, native task and scheduled-job entry establishes:

| Field | Meaning |
| --- | --- |
| `workspaceId` | The one workspace authorized for this operation. |
| `principalId`, `principalKind` | Authenticated person, workspace service, explicit standalone operator or demo reader. |
| Authorized action | A named operation checked against current membership/service authority and workspace state. |
| Request or run ID | Stable correlation for audit, retries and effect attribution; never an authorization credential. |
| Entry profile | Explicit hosted, standalone or public-demo admission; cannot be selected by an untrusted request field. |

Login, identity linking, invitation acceptance and platform provisioning are
separate identity/control-plane entries. Their narrow policies admit only the
identity or invitation operation in question, including a person with no
memberships. Login validates its protocol state before establishing a session;
linking and invitation acceptance validate the intended authenticated identity.
These entries may access their identity store, never inherit workspace-store,
task or provider capabilities merely because membership has not yet been created.

The server constructs this context. A URL, header, cookie selection or body may
request a workspace, but cannot grant it. Validate session signatures, expiry,
issuer/audience where applicable, current membership and workspace status before
building context. Auth/session queries require fresh authoritative reads;
membership revocation applies to new requests and to resumed execution. Browser
mutations also require the session mechanism's origin/CSRF protection.

Private Tower → ingest calls carry the bounded original request proof for a
fixed receiver method. The receiver reconstructs fresh admission; a live context
brand does not cross Worker realms. Service binding access alone is not
end-user authority. A network caller cannot submit
a serialized context or audit actor and have it accepted. Native middleware
and tool APIs use the same authorization decision before acquiring
capabilities. Object ownership is checked within the context;
denials expose neither foreign data nor whether the requested object exists.

Context is immutable for the operation. Store transactions use its workspace;
repositories need not repeat identity discovery. Hosted entries fail closed
when context is absent; `onlyWorkspace()` is never their fallback. An explicit
standalone adapter may resolve the sole provisioned workspace and operator
behind the existing trusted access boundary. It must reject ambiguous stores.

The shared implementation is
[`workspace-admission.mts`](../scripts/workspace-admission.mts). Its awaited
operation keeps an immutable context live only within its creating admission
module instance. Serialized, copied, escaped or differently authorized contexts
are rejected. Composite reads keep the original semantic action while reading
required settings. Each entry fixes its profile and fresh authority reader on
the server; request data cannot select a profile or assert verified authority.
Stored reads, provider reads and effects are distinct named actions: a POST
backtest can read, while a GET provider call can spend or record. Demo read
admission is explicit per action; a future stored read is not automatically
public. Effectful browser admission checks exact trusted origin or positive
same-origin Fetch Metadata and the trusted request target; missing evidence
never becomes standalone or service admission. Protocol callbacks retain their
separate state/nonce obligations.

Canonical `workspaces.status` is `provisioning`, `active` or `suspended`.
Existing rows become active; future rows start provisioning. Platform setup
activates a hosted workspace only after provisioning, while fresh standalone
bootstrap explicitly creates active. Ordinary runtime roles cannot change this
state. Admission requires active and a current membership or scoped service
grant; organization metadata does not supply lifecycle. A narrow identity-only
function reads one canonical summary without operational table access. Old
standalone rollback compatibility does not imply old code enforces hosted
suspension.

The private [`service-grant.mts`](../packages/postgres/src/service-grant.mts)
reader binds one deployment-owned service and workspace before connecting.
`facts()` reloads current named actions, expiry/revocation and canonical lifecycle
in one observation through a separate function-only role. It accepts no caller
principal selector or bearer secret. Central admission validates those stored
names and rejects unknown, protected or membership grants entirely. The
[service reader qualification](../scripts/postgres-service-grant.test.mjs) uses
disposable native and Worker fixtures. Scheduler composition uses this reader;
remote provisioning or activation remains a separate operator step.

Queued work persists workspace, initiating principal, service identity, action
and payload/definition references. It does not persist a bearer token as lasting
permission. On dispatch and retry, reload authority and workspace state, then
resolve current capabilities. Revocation or suspension prevents new effects;
already completed external effects remain recorded. Long steps recheck before
each external effect. Approvals pin workspace, run, step, definition version,
approver and exact action/payload so changed work cannot reuse an old approval.

The native [`hosted-job-runner.mts`](../scripts/hosted-job-runner.mts) binds a
deployment-owned registry, workspace and service. PostgreSQL stores occurrence
and attempt identities, definition/input digests and projected workflow output;
raw inputs, errors and bearer credentials are not persisted. Database effects
commit with their checkpoints. Outside effects record their start first and
remain uncertain after interrupted execution or acknowledgement; retries never
repeat them. Each step obtains fresh central admission. Registered adapters must
stop on cancellation and await cleanup. The
[hosted scheduler](../scripts/hosted-scheduler.mts) supplies workspace-owned
cron dispatch, and the Tower reads persisted attempts and scheduler status for
Workflows. The [scheduler qualification](../scripts/hosted-scheduler.test.mjs)
exercises the timer, journal and tenant read path. Publication refreshes within
15 seconds; a status older than 45 seconds is stale. A deployment may name
registered jobs to run once as it starts, at that minute and through the same
journal, when their saved schedule is enabled; nothing else is caught up. A
checked-in Worker cron does not instantiate this native scheduler or enable a
remote deployment.

## Ownership and storage

| Resource | Owner and boundary |
| --- | --- |
| Defaults | Versioned generic code; no installation's assets, paths, accounts or credentials. |
| People, login identities, sessions | Identity service; global identifiers do not permit enumerating people or memberships across workspaces. |
| Memberships and invitations | Workspace plus person or intended recipient; authorized membership operations. |
| Assets, ledger, signals, findings, decisions | Workspace-owned records, including authenticated actor and provenance where relevant. |
| Configuration and TV layout | Workspace; the existing document format remains behind the scoped store. Measurement protection is unchanged. |
| Integration connection | Workspace plus opaque connection identity and revision; provider/account labels do not grant ownership. Encrypted secrets remain server-only. |
| Task project and task history | Ntasks. A site maps to the Ntasks project with its task prefix; the installation's service credential fixes which projects it reaches. |
| Workflow definition, schedule, run, step, approval | Workspace; a run pins its definition and initiating principal across retries. Execution success is not business outcome. |
| Personal preference | Person; workspace-specific preferences additionally name workspace. A hosted person's view is stored in `noticeos.person_preferences` (workspace, person, name; one row per save, the newest is current), read and saved through `/api/me/preferences/view`. The time they last read Home and their reminders are kept the same way under the name `return`, through `/api/me/preferences/return`; a reminder hides a decision from that person only and changes no task. A standalone installation keeps both in the browser. Browser caches use the same ownership. |
| Device state and unsaved UI | Device/browser or memory: viewport, reduced motion, fullscreen, menus, drafts. Saved reporting timezone remains workspace data. |
| Objects, attachments, exports and tenant audit | Workspace plus object identity and authorized access; no raw host path accepted. |
| Host configuration and maintenance | Deployment adapter: ports, checkout paths, database provisioning, physical backup inventory and maintenance credentials. Never tenant-selectable capabilities. |

The current one-connection-per-provider schema remains the compatibility model.
Trusted context and cache interfaces carry an opaque connection identity/revision
without requiring a provider to be a globally unique key. Supporting multiple
connections for the same provider requires an explicit schema and product
change; this contract does not migrate credentials.

### Keys, caches and files

Workspace prefixes alone are not authorization, but every shared identifier
must preserve ownership:

| State | Required partition |
| --- | --- |
| SQL records, joins, uniqueness and foreign keys | Workspace + local record identity, enforced by composite keys and forced row security. |
| Credential/token/resource caches and refresh leases | Workspace + connection identity/revision + actual grant/scope where relevant. Rotation cannot reuse another grant's token. |
| Config/query cache | Workspace + data identity + authorization-relevant principal scope + backing store identity. Public reference data may be shared only when it contains no tenant inputs. |
| Job deduplication, overlap and retry IDs | Workspace + job/run/step identity and the logical occurrence. Identical customer job names do not share locks. |
| Native files, logs, object keys and downloads | Workspace-owned namespace/manifest; authorization also checked when reading, signing a URL or exporting. Secrets stay redacted. |
| Browser query, preferences, pending writes and undo | Person/session generation + workspace + resource/action. |

Shared deployment diagnostics and physical backups may contain several
workspaces and are platform-only. A customer export or restore cannot inherit
that authority. Tenant restore preserves ownership, validates the destination
and cannot overwrite a different workspace through copied identifiers.

Signal archives and paid-request checkpoints use `workspaces/<workspace UUID>/`
keys. Archive reads also require the selected workspace's stored manifest.
Standalone installations can read legacy archives through that same manifest.
An old DataForSEO checkpoint is considered only when its namespaced counterpart
is absent and the database proves the selected workspace is its sole workspace;
invalid objects or failed reads never trigger that fallback. Hosted and demo
profiles never use unscoped checkpoints.

## Postgres and transport

**One shared Postgres database and schema.** Retain workspace-leading
keys, forced row security, the non-owner/no-bypass application role and
transaction-local context. Do not introduce per-customer schemas or databases
as an alternative. Identity/control-plane storage needs an explicit separately
reviewed schema and narrow access path; a global identity lookup is not a reason
to bypass row security on customer data.

The current hosted profile selects **direct PostgreSQL**, with no SQL-result
cache between the runtime and the workspace or identity store. The
[`postgres-hosted-transport.test.mjs`](../scripts/postgres-hosted-transport.test.mjs)
qualification uses generated low-privilege PostgreSQL with the native driver
and an ordinary Worker bundle. It checks concurrent identical-query workspace
reuse, rollback context reset, fresh signed-session and membership revocation,
read-after-write, and conflicting advisory locks released on commit or rollback.
This establishes local runtime compatibility, not a deployed endpoint, TLS,
capacity or remote network qualification.

The current source requires advisory transaction locks, which
[Hyperdrive does not support](https://developers.cloudflare.com/hyperdrive/reference/supported-databases-and-features/).
Its default [query cache](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/)
also cannot provide authoritative auth or read-after-write facts. Hyperdrive
is not the supported hosted profile. Do not split one transaction across
transports or remove concurrency guarantees to fit a proxy. Worker deployment
must satisfy the documented [outbound TCP restrictions](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/);
local loopback success does not prove remote connectivity. The explicit
standalone transport path remains separate and unchanged.

Versioned panel evidence and remote agent review of it are not built yet. One
MCP endpoint for every Notice tool in every workspace a person belongs to,
and agent sign-in (OAuth 2.1 through the authentication component's maintained
provider), exist locally; their activation and any public service remain
unqualified.

## Ntasks is the task authority

An installation's tasks live in [Ntasks](https://github.com/notice-cx/Ntasks),
a Cloudflare Worker over one D1 database. Notice keeps no task store of its
own; it is one of Ntasks's clients, over outbound HTTPS. Ntasks authenticates
every call.

- Each workspace keeps one encrypted Ntasks service credential. The ingest
  Worker opens it for that workspace after admitting the original request.
  The Tower's task routes and the standalone runner reach Ntasks through the
  ingest Worker. Each ordinary write names who it is for, and Ntasks records it as
  `service:<credential name>/<name>`.
- The credential fixes which Ntasks projects the workspace reaches. A site
  maps to the Ntasks project with its task prefix; a project the credential does
  not reach does not exist for the installation.
- A person's decisions use their own Ntasks sign-in. The hosted Tower forwards
  the short-lived access token only after checking the current workspace and
  connected app. The refresh token stays in the browser. The
  [identity and roles section](#identity-membership-and-roles) lists the
  operations that require a person.
- Agents connect to Ntasks's own MCP endpoint and sign in to Ntasks. While
  Ntasks holds the tasks, Notice's MCP server lists no task tools.

Ntasks enforces the task rules on its server: one successful claimant, a write
carries the revision it relied on, an idempotency key replays the original
result, state and history commit together, and readiness, gates and epic rules
are derived there. Notice does not repeat them.

In the shared customer runtime, the host sets `NOTICEOS_NTASKS_ORIGIN`. Under
**Settings** > **Task projects**, a workspace operator saves that address, the
Ntasks workspace ID and a service credential. Each request checks the current
grant. Owners and operators read every project the credential reaches,
including projects no site maps by task prefix. Viewers read only the mapped
projects: a request that names an unmapped project or one of its tasks is
refused. While the credential reaches an unmapped project, a viewer's
workspace-wide reads are refused unless they name a mapped project: Home,
search, wins, the burndown and model statistics. The task templates are refused
even then, because they name the Areas they are for. The Area list and the
change list leave the unmapped projects out. A mapped task's links and history leave
out the tasks of unmapped projects, and the ID a task had before it moved to an
unmapped project is refused. The saved task summary is one copy for the whole
workspace, so it leaves out those links for owners and operators too.
Standalone installations continue to use their existing Ntasks connection.

The hosted Wall and Work pages return the saved task summary, which counts only
the mapped projects. Each read also
requests a background refresh for its selected workspace. A visible hosted
Wall or Home checks for completed reports every five minutes and when the
viewer returns to the tab. Home, **Portfolio** and **Agents** read the saved
task summary at the same times, and every 30 seconds while Ntasks has not
answered. Hidden tabs skip these checks. Ingest limits Ntasks
change-feed reads to one per minute per workspace in each running Worker. It reads the project
boards again after a relevant change, when the mapping changes, or after 15
minutes to account for date-based changes such as the end of a deferral. It
stores the dated summary and cursor together and preserves the last complete
read and its date during an outage. A confirmed loss of access removes the
current summary, including one copied from a standalone installation, and
preserves its dated history. The Task database row then shows **Unavailable**. A workspace with no Wall or
Work reads performs no scheduled summary refresh.

## Public demo and simulator

The demo uses the same released application and Postgres schema as an ordinary
workspace. The public entry verifies the configured demo workspace and grants
only demo-reader authority, even when the browser holds a customer session.
A selector cannot turn a demo request into a customer request. The UI labels
the sample data and simulated agents.

The [Cloud preview](../deploy/cloud/README.md) loads the workspace catalog,
reports generated in an isolated database at build time and an embedded
Ntasks board scoped to one browser tab. A visitor can try answers and see
their effect on sample work. Those changes never reach a server. The
[legacy demo stack](../deploy/demo/README.md) runs its own read-only Ntasks
service.

Visitors may explore approved views, filters, charts, task details and sanitized
settings/provider summaries. They cannot edit stored settings or tasks, reveal
secrets, approve real work, run arbitrary queries, trigger collection or perform outward
actions. Enforce capabilities at the service/executor boundary, not only in the
UI or by HTTP method: a POST may be a read; a GET may trigger an external call.
External realtime/calendar/discovery reads must use persisted synthetic evidence
or be unavailable; they never contact a real provider.

In the legacy stack, a demo service supplies simulated observations and
scenario task transitions through ordinary writers. Ordinary jobs and the
evaluator derive alerts, financial views and outcomes. The simulator cannot
access customer credentials, provision workspaces or invoke real deployment,
email or payment capabilities; provider/execution adapters enforce the same
restriction. Synthetic provenance survives exports. A simulated integration is
never evidence that real OAuth, billing or external delivery worked.

Use a versioned deterministic portfolio and idempotent dated events. Preserve
relationships among usage, revenue, costs, tasks and observed outcomes, including
missing data, failures and recoveries. The display is not kept current by
deleting history on a schedule or by fabricating causal lift. Reseeding is an explicit
versioned operation respecting append-only history. Apply finite query windows,
export size, concurrency and simulator work budgets before public exposure;
public demand cannot consume unbounded customer capacity. Existing collection
and publishing caps are not relaxed for the demo.

The native [demo runtime](../scripts/hosted-demo-runtime.mts) composes an
already seeded, explicitly bound workspace with the released ordinary input
writers, the stack's own Ntasks through the demo's credential, and its journal.
It does not provision or migrate.
Its one-minute timer has one in-flight tick and catches up at most seven owed
dates per tick, oldest first. A busy, blocked or uncertain occurrence stops that
batch; it cannot skip missing evidence to make the display look current.
`status()` reports activity failure rather than presenting a timer as healthy.
The runtime is a server-composition API, not a public route or a checked-in
remote simulator activation command. See the
[operator recovery boundary](../scripts/README.md#hosted-runtime-composition-and-recovery)
before restarting halted activity.

## Standalone compatibility and browser switching

A fresh standalone installation still starts without a hosted identity provider.
It uses the same schema and explicit single-workspace adapter behind its
documented access boundary. A hosted profile must be explicitly provisioned;
adding a second workspace does not turn a standalone admin into an
all-workspace operator. Ordinary fresh workspaces start with empty assets,
connections and customer schedules plus generic defaults. Only the explicitly
selected demo workspace receives fictional content.

Legacy environment credentials belong only to the explicitly assigned
standalone workspace. Hosted requests/jobs cannot fall back to them after a
missing, revoked or unreadable connection. The one environment credential a
hosted server reads is the host's own Google sign-in app, for a workspace that
stores no app; a stored app that cannot be read is not replaced by it
([doc 06](06-operations.md#bootstrap-secrets-vs-integration-credentials)).
Missing configuration is unknown or an explicit empty initial state, never the
original operator's compiled files.
The bootstrap-secret distinction remains defined once in
[Operations](06-operations.md#bootstrap-secrets-vs-integration-credentials).

The credential resolver enforces that profile boundary, including legacy Google
service-account binding names. Captured credentials and health observations carry
the selected store's workspace and connection identities; another workspace or a
replaced connection cannot use their results. Hosted health revisions include
both identities. Standalone revisions retain their existing form so historical
monitoring evidence remains usable.

On logout or workspace switch, cancel outstanding operations, advance the
client session generation, clear/remount scoped queries and drafts, and discard
late responses. Pending writes and Undo keep their original workspace; a failed
Save cannot replay into the next one. Cancellation does not undo an already
committed write. Each tab keeps its own selected workspace; an auth library's
session-wide active-organization field cannot change which workspace another tab
uses.
The server checks every write independently.

User preference caches include person identity and, where relevant, workspace.
Legacy unscoped browser preferences are not proof of ownership. Importing old
finding decisions requires an explicit legacy-owner destination, preview and
completion marker; a new customer on the same browser never inherits them.

## Rollout, approval and compatibility

Local implementation of this design and tests on disposable synthetic
installations are authorized. This is an explicit task authorization, not a
promotion of auth or migrations into autonomous operations. Existing installations and
remote services keep their current behavior until a concrete release package
has passed isolation proof and the owner approves its activation scope.

Schema changes are append-only numbered migrations recorded in Postgres; never
edit the frozen baseline. Preserve compatibility with eligible app rollback
versions. An older single-workspace release must reject a multi-workspace
store instead of selecting an arbitrary customer. A release cannot list as a
rollback target a version that cannot serve its active hosted identities. The
activation package lists compatible releases, legacy workspace assignment, schema/backfill
and credential transitions, recovery procedure and exact verification scope.
No migration, auth activation, public hosting or DNS change is authorized by
this document alone.

## Required isolation proof

Use **two ordinary synthetic workspaces plus the demo**, with overlapping asset
slugs, provider/account labels, document names, task prefixes and workflow names.
Include a multi-workspace person, a person belonging to only one workspace,
viewers, revoked memberships, separate service principals and anonymous readers.
Tests run through public APIs, private calls and background work, not just SQL.

| Exercise | Required evidence |
| --- | --- |
| Forge workspace/object/actor/context fields; replay expired sessions or keys | Rejection before effects; no foreign existence disclosure or forged audit actor. |
| Invite, accept twice, change role, revoke membership, remove last owner | Current authority enforced; single-use invitation; last-owner invariant; no uninvited workspace creation. |
| Cross-origin session mutation and forged private service context | CSRF/origin and internal authentication checks reject the request before acquiring capabilities. |
| Interleave successful and failed transactions on reused pooled connections | Each operation reads only its own workspace's data; state does not leak after commit/rollback. |
| Concurrent saves and warm cache reuse; failed reads; credential rotation | Ownership remains correct; stale save is rejected atomically; no legacy or foreign fallback. |
| Retry jobs after revocation/suspension; collide names and occurrence times | Authority rechecked, effects rejected when revoked, deduplication remains workspace-bound. |
| Read or change a task project the installation's credential does not reach; record a decision with that credential | Ntasks stops the request; nothing is read or changed. |
| Switch/logout during reads, optimistic Saves and Undo; use two tabs | Late data/rollback cannot enter the new context; pending writes keep their owner. |
| Invoke demo mutations through HTTP, RPC, tasks and tool APIs, including GET side effects | Server rejection independent of UI and HTTP verb, including a signed-in customer visiting demo. |
| Run simulator beside customer activity; exceed public budgets | Only synthetic workspace inputs/tasks change; no real outward effect or unbounded shared work. |
| Read exports, objects, task history, logs and backup metadata | Access is workspace-bound; physical platform backups never become customer downloads. |
| Start fresh standalone; upgrade and exercise declared rollback versions | Existing simple install remains usable; migrations and compatible identity/store behavior have executable proof. |

Independent verification re-executes the relevant tests and records source,
fixture, runtime and schema versions. Native fixtures establish native behavior;
hosted proof names the actual supported transport and task service. A green
demo does not substitute for tests of real provider OAuth or delivery.
