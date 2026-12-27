---
title: "Record your releases"
description: "Add one step to a product's release so that Notice records what went live and opens the outcome check of the task it shipped."
---

# Record your releases

This page shows how a product tells Notice that a release went live. The release then shows on the product's charts and timeline. When it ships a task that Google clicks for one page or one search can judge, Notice also opens that task's outcome check, and you type nothing.

## Before you begin

- The asset's id. Open the asset's **Settings** tab. Under **Identity**, copy the **Product ID**, such as `example.com`.
- The asset's token, the one its daily report uses. In a customer workspace, choose **Create token** under **Daily reports** on the asset's **Settings** tab, or use the token the daily report already has. A standalone installation keeps it under `ASSET_TOKENS` in `workers/ingest/.dev.secrets.json`. See [the bootstrap secrets](/operate/secrets-and-credentials#four-bootstrap-secrets-stay-in-the-environment).
- The address that receives reports. The release must be able to reach it.
  - In a customer workspace, it is the address you sign in at, such as `https://cloud.example.com`. The server's administrator must have turned on `siteReports`, as for [daily reports](/guides/send-your-own-report#before-you-begin).
  - In a standalone installation, it is the ingest address, such as `https://ingest.example.com`, and not the Tower's address.
  - An installation that runs on one computer has no address a release elsewhere can reach. Record those releases with **Log a change** on the asset's **Results** tab.
- Node 20 or newer and Git where the release runs.

## Add the step

1. Copy [`record-deploy.mjs`](https://github.com/notice-cx/NoticeOS/blob/main/deploy/record-deploy/record-deploy.mjs) into the product's repository, for example into `scripts/`. It is one file and installs nothing.
2. Where the release runs, set two environment variables from your secrets: `NOTICEOS_INGEST_URL` with that address and `NOTICEOS_ASSET_TOKEN` with the asset's token. Never write the token into a file of the repository or into a command.
3. Run the file after the release has succeeded, for production releases only:

   ```sh
   node scripts/record-deploy.mjs --asset example.com --task-prefix shop --since "$PREVIOUS_COMMIT"
   ```

In a GitHub workflow, that is one last step of the job that deploys. Put the workflow's own file name in place of `deploy.yml`, and your production branch in place of `main`:

```yaml
- name: Record the release in Notice
  run: |
    live=$(gh run list --workflow deploy.yml --branch main --event push --status success --limit 1 --json headSha --jq '.[0].headSha' || true)
    node scripts/record-deploy.mjs --asset example.com --task-prefix shop --since "$live"
  env:
    GH_TOKEN: ${{ github.token }}
    NOTICEOS_INGEST_URL: ${{ secrets.NOTICEOS_INGEST_URL }}
    NOTICEOS_ASSET_TOKEN: ${{ secrets.NOTICEOS_ASSET_TOKEN }}
```

`live` is the commit of the last push whose run succeeded, so the tasks of a release that failed in between are named too. A run that succeeded without deploying counts as well. `github.event.before` is not the same: it is the previous push, whether or not that push went live. The job needs two things for this:

- `actions: read` and `contents: read`. Add them to the `permissions` the job already has: a `permissions` block switches off every permission it does not name.
- The earlier commits: check the repository out with `fetch-depth: 0`. Without them, the step reads the released commit alone and says so.

| Option | What it does |
| --- | --- |
| `--asset` | The asset's id. Required. |
| `--task` | Names the task this release ships. Then no commit is read for tasks. |
| `--task-prefix` | Reads task ids with this prefix, such as `shop-a1b`, from commit titles. `Refs: <task-id>` lines in commit messages are always read. |
| `--since` | The commit that was live before. Every commit after it is read for tasks. Without it, only the released commit is read. |
| `--commit` | The commit that went live. Without it, the checked-out one. |

## What Notice records

One deploy, with the commit, its title and the tasks it names. A release that names no task is recorded too, with **No task named**.

The same commit sent again is one record while no other deploy or imported release has come after it, so a repeated step does no harm. The first record stays as it is, also when the repeated step names other tasks. Going back to an older commit is a new record.

A release that names one task opens that task's outcome check when Google clicks for one page or one search can judge the finding behind it. [Doc 03](../03-attribution.md#a-check-registered-from-a-deploy) has the rule. Other tasks, such as a fix for a Bing, page error or page speed finding, are listed on the asset's **Results** tab under **Deploys with no outcome check**, where **Watch the outcome** opens the form. A release that names several tasks opens none, because nothing says which of them the numbers belong to. To measure one of them, choose **Log a change** on the asset's **Results** tab and record a **Deploy** with that task under **Which task**. Its check then opens, and starts from the release that shipped it.

## Verify

- The step prints one line, such as `Notice recorded this deploy of example.com, commit a1b2c3d4e5f6. Tasks: shop-a1b. The outcome check for shop-a1b is open.`
- The asset's **Results** tab shows the deploy on its timeline. Its note ends with **Recorded with the key of example.com**, which tells it apart from one recorded by hand.

## If it didn't work

A deploy that cannot be recorded never fails the release. The step ends normally and prints `Notice did not record this deploy`, with the reason. On GitHub, the same line shows as a warning on the run's page. A passing failure is tried three times. After a fix, run the step again for the same commit.

- **Notice did not accept the key**: the token belongs to another asset, or it was replaced. Use the exact asset id and its current token.
- **Notice answered 429**: a customer workspace refused ten requests with this token and asset id, or sixty from one network address, within 15 minutes. Correct the token or the asset id; the right pair works at once. With the right pair, it means that 200 releases of this asset were recorded with its token in the last 24 hours. Run the step again later.
- **Notice answered 503**: the server was busy or could not reach its database, also when the step tried again. Run the step again later.
- **NOTICEOS_INGEST_URL has no deploy records**: the address is not the one that receives reports, or the customer workspace's server does not have `siteReports` turned on.
- **NOTICEOS_INGEST_URL leads to another page**: a sign-in page stands in front of the address, or the address is not the exact one. The step does not follow it, so the token goes nowhere else.
- **NOTICEOS_INGEST_URL answered, but not as Notice does**: the address is another site.
- **That record stays as it is**: Notice already had this commit, without every task the step names now. An earlier run may have left out `--task-prefix`, or somebody recorded the commit by hand. Running the step again adds no task. Choose **Log a change** on the asset's **Results** tab and record a **Deploy** with the task under **Which task**. Its outcome check then opens.
- **No outcome check opened**: the asset has no finding behind that task that Google clicks for one page or one search can judge. If the task is about something else, such as Bing or page speed, open its check on the asset's **Results** tab with **Watch the outcome**. Notice gives the same answer for a task of another asset and for an id that does not exist.

## Replace the key

Replace the token as soon as it may have leaked.

### In a customer workspace

The token sends the daily report of its one asset and records that asset's deploys. It cannot read Notice, change or remove a stored deploy, or do anything for another asset or workspace. Somebody who has it can add false reports and deploys for that asset until you replace it.

1. On the asset's **Settings** tab, choose **Replace token** under **Daily reports**, then confirm. From then on the old token is refused.
2. Put the new token in every place the product uses it: `NOTICEOS_ASSET_TOKEN` where the release runs, and the server that sends the daily report.
3. Run the step again and read its line.
4. On the asset's **Results** tab, read the deploys on the timeline that say **Recorded with the key of example.com**. Notice keeps its history, so a false one stays; choose **Log a change** and record an event beside it that says so.

### In a standalone installation

For its one asset, the token sends the daily report, the codebase report and its history, records deploys, reports a sale made to a paying agent, and reads the metrics endpoint. It cannot read Notice, change or remove a stored deploy, or do anything for another asset. Somebody who has it can add false reports, sales and deploys for that asset. A deploy sent the way this page describes is dated when it arrives, and a false one can open the outcome check of one of its tasks too early. When the newest release was imported without a deployment time, a false deploy of its commit shows as that deployment. A release sent as codebase history can have any past date, but it names no task, so it opens, moves and closes no check. It can take the place of another imported release on the page: one it lists as replaced, or an earlier one of the same commit. That one stays stored.

1. Make a new token with `openssl rand -hex 32`.
2. Put it under the asset's id in `ASSET_TOKENS`, then run `pnpm os:restart`. From then on the old token is refused.
3. Put the same token in every place the product uses it: `NOTICEOS_ASSET_TOKEN` where the release and the codebase report run, and `ASSET_TOKEN` on the product's own server.
4. Run the step again and read its line.
5. On the asset's **Results** tab, read the deploys on the timeline that say **Recorded with the key of example.com**, and those with a **Source** and a commit you did not import, at any date. Notice keeps its history, so a false one stays; record an event beside it that says so. When a false one has a **Source** and says **Replaces**, or has the commit of a real release, that real release may no longer show. Record it again with **Log a change**, on its own date.

The reason for one key per asset is in [doc 11](../11-integrations.md#credential-naming-—-the-asset-token-convention). How a deploy opens a check: [doc 03](../03-attribution.md#a-check-registered-from-a-deploy).

## Next steps

- [Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks)
- [Send your own report](/guides/send-your-own-report)
- [Measure your codebase](/guides/measure-your-codebase)
