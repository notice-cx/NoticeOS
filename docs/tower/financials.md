---
title: "Money"
description: "The month's net, where revenue and cost come from, and the costs you declare."
---

# Money

Open **Portfolio → Money** to see this month's net, revenue and costs. The tab opens at `/financials`. A link with `?period=YYYY-MM` opens that accounting month.

![The Money tab shows December’s revenue, cost and net, daily revenue, and each product’s margin, revenue, direct cost and net.](../images/tower-money.webp)

## What you see

The page starts with the month as one equation: **Revenue − Cost = Net**, with the net as the largest figure. Under it, **Projected** the month's projected revenue and the days left while the month is open, and how much of the month is **confirmed**: backed by a reconciled payment or receipt, the rest estimated. A **Month to date** chip marks an open month. **Accounting period** picks another month.

Beside the month, **through Dec 23** is the last day every source has published. When a source fails, or skipped a day it has since reported past, **Revenue** and **Net** are a dash and the line under them names the product and source, such as **Northwind Mediavine missing for Dec 4**. Select it to open that product's data sources. **waiting for Google AdSense** means that the total holds no day from AdSense yet, or that AdSense was read again after it; then the total follows within five minutes. Confirmed amounts stay. **Could not check estimated revenue for missing days** means that Notice read the amounts but not which days are missing, so estimated revenue is a dash until the next read. An earlier month short of a day has a dash for **Revenue** and **Net** in **Every month**, and only its costs in **Month by month**.

Beside the equation:

- **The month's days** as bars, the newest in the revenue colour, with the usual day as a dashed line. A day no source reported is hatched, never a zero.
- **The month against last month**: the month's revenue as a filled bar on a track that ends at last month's whole total, with an open month's projected total as a dashed line past the fill.
- **Where the month came from** shows how much each product earned and its share of the total.

Then:

- **Where the cost goes** — each cost line, largest first: what it is, its amount, its share of the month's cost, its family in words (**Hosting and infrastructure**, **Running Notice**, **Search data**, **People's time** or **Model usage**), and where the figure comes from (**Subscription**, **Usage**, **Prepaid yearly**, **No source**). **Compare with previous month** opens recorded costs for the immediately preceding calendar month, loaded only when opened and retained in the normal month cache. Each exact source, family and currency identity shows **Previous**, **Current** and **Difference**, largest absolute supported difference first, with cents retained. Totals stay separate by currency. An added or absent source shows **No record** and an **Unavailable** difference; missing history or a failed read also leaves differences unavailable. A recorded zero remains zero. An open month compares month-to-date costs with the complete previous calendar month; a lower amount does not establish savings or improved performance.
- **By source** — the month's revenue by source, largest first, with each amount and share of the month's revenue. Sources with a single revenue family show that family. **Stripe revenue** includes one-time and recurring payments. A row booked with no source is named by its family. The panel is not drawn for a month with no revenue.
- **By product** ranks products by revenue. **Includes estimates** appears when the month’s figures contain unconfirmed amounts. Each row shows **Revenue**, **Share of month**, **Direct cost**, **Net** and the net trend. Phones show the product, revenue and net. Changes compare the selected month with the previous one. For an open month, **pace vs Aug** compares projected revenue with the previous total. A product has no change when the previous month is short of a day, and its net trend leaves that month out. **Overhead** covers shared costs. **Total net** deducts them once.
- **Month by month** — revenue, cost and net for every month to the shown one, the open month marked. Each source has its own colour. When there are more sources than colours, the smallest are drawn together as **Other revenue** or **Other costs**.

**Mercury · Deposit accounts** shows the latest collected bank balances and their
collection time, with the available balance summed across active deposit
accounts. **Recent bank activity** opens up to 25 transactions created in the
last 35 days, including pending and reversed statuses. Bank data is independent
of the selected accounting month and does not add to revenue or costs. Connect
a Read Only token through **Integrations**; see [Mercury](../11-integrations.md#mercury).
In a customer workspace, owners and operators see this panel. A viewer sees
revenue and costs, and in its place **Bank balances and payments are visible to
workspace owners and operators.** Customer workspaces do not collect bank data
yet.
The synthetic demo seeds operating and tax reserve accounts with 35 days of
payments and refreshes them hourly without a Mercury token or API request.

Four panels open under the month:

- **Day by day** — the month's daily revenue to inspect, with partial days outlined and each source's reported days.
- **Every month** — **Revenue**, **Cost**, **Net**, **Reconciled** and **Net to date** for every month.
- **What Notice cost and achieved** — the month's charges, results and work, read when you open it. See [What Notice cost and achieved](#what-notice-cost-and-achieved).
- **Declared costs** — **Recurring costs** and **Domain orders**, the two tables you edit. Over them, **Declared, by product** shows each product's declared run rate per month.

Revenue is collected daily from Mediavine and Stripe and stays an estimate until reconciled. Costs are the rows you declare plus metered spend the product records itself, such as DataForSEO reports. A booked month is never rewritten; a correction is a new row.

## What Notice cost and achieved

The panel counts what Notice itself cost: model usage, search data, operator time and everything booked to the System. A product's own hosting and domains are left out. It also opens before any money is recorded. Months run in UTC.

Each charge has one of three states:

- **Billed**: a reconciled ledger entry, or a price the provider returned for a request.
- **Expected**: an amount that no bill has confirmed. This covers estimated ledger entries, a declared subscription the monthly import has not booked yet, and a search data request without a confirmed price, which counts at the most it can cost.
- **Not available**: something was used and no amount is known. **Partial total** then says how many charges are missing. They are never counted as zero.

Every charge counts once. A request that is on a confirmed bill counts through the bill, and a corrected entry replaces the one before it. A cost that names no product is under **Not assigned to a product** and is never divided between products.

**By product** and **By source** show the same charges with their results and work. **No result** beside an amount means that the month had spending and no check closed.

**Measured results** lists each change once, however many checks it has. A change with one check that improved and another that got worse counts as worse.

- **Improvement confirmed**: a closed check reached the improvement agreed when it was set up. It is a before-and-after comparison, so something else in the same days can explain it ([doc 03](../03-attribution.md)).
- **Goal not met**: neither the agreed improvement nor the agreed decline was reached.
- **Decline confirmed**, **No clear result** and **Could not be measured** are the other endings of a check.
- A released change without a check is counted separately, because its effect is unknown. A result that repeats an earlier month's is listed and not counted again.

**Work and failed attempts** lists each workflow run, with failed runs and the run that worked after them, and counts search data requests and closed tasks. A request that was cancelled before it was sent counts as failed, at $0. A closed task is recorded work, not a result. Scheduled collection jobs are not listed. Notice does not measure saved time, avoided losses or the money an improvement earned, so it shows none.

Notice does not meter model usage by run. **Not split by run** means that the month's model usage is recorded as one amount. **Not available** means that no model usage is recorded for the month. A cost whose `ref` is a run's id is that run's own cost; the [inference cost import](/guides/record-revenue-and-costs#import-inference-costs) keeps a `ref` only when all of a product's lines from one provider in the month name the same one. On **Workflows**, **What this run cost** explains one run.

## What you can do

- **Accounting period** changes the month shown.
- A product's name opens that product's own money.
- **Add** and **Remove** act on whole rows in **Recurring costs** and **Domain orders**; every cell is saved on its own, with **Undo** beside it.
- **Connect a revenue source →**, before any money is recorded, opens Integrations.

## States and labels

- **Month to date** marks an open month.
- **Nothing recorded for** appears for a month the ledger does not hold, with a list of the months it holds.
- **No money recorded yet** before any money is recorded.
- **No revenue or costs recorded yet** when a Mercury reading exists and the ledger holds no revenue or cost rows.
- **Cost — none recorded** means no cost line exists for the month; it is not a zero cost, and the net then shows **revenue only**.
- **none confirmed yet** means nothing in the month has been matched to a receipt.
- **none reported** means the product has no revenue report for this month. A measured zero appears as **$0**.
- **Reconciled —** in **Every month** means nothing in that month has been matched to a receipt yet.
- A **No trend** dash on a product row shows why the month-by-month line cannot be drawn, usually because the product has fewer than three months.
- **Unavailable** means the month mixes currencies, so no single total exists.
- A new cost appears in **Declared, by product** first and in **Direct cost** after the monthly cost import.

## Related guides

- [Record revenue and costs](/guides/record-revenue-and-costs)
- [Connect data sources](/guides/connect-data-sources)
- [How Notice works](/concepts/how-noticeos-thinks)
- The ledger's rules in [doc 02, Signal contract](../02-signal-contract.md#revenue-cost-the-ledger-feeds-—-required); recurring costs and domain orders: https://github.com/notice-cx/NoticeOS/blob/main/config/recurring-costs.README.md, https://github.com/notice-cx/NoticeOS/blob/main/config/domain-costs.README.md
