---
title: "Portfolio"
description: "Compare your products, review decisions and open a product’s own reports and settings."
---

# Portfolio

The **Products** tab in **Portfolio** compares the websites and apps you added to Notice. Select a name to open that product. Some settings refer to a product as an **asset**. Use the [**Money** tab](financials.md) for revenue, costs and net.

Choose a **Product type** when adding a product. Notice supports **Website (marketing/landing)**, **Web app (SaaS)** and **Mobile app**. The default is **Website (marketing/landing)**. Each type requires a domain. To change the type later, open **Settings** → **Identity**.


![A product's own page in the synthetic demo: Weeknight Pantry's Overview, with an approval that waits, the month's booked net, revenue per 1,000 page views and per session, the change in ad revenue with its two parts, recipe saves, and 28 days of ad revenue, visitors and search clicks, each with its own days.](../images/tower-site.webp)

## What you see

Open **Review** for a pending decision. Notice shows the first request for a listed product from the latest task report when that report is current and you have permission to act. If a product is **Off track**, the problem takes priority. Select its name to investigate.

With two or more products listed, the summary shows how many need attention. The bar shows **Off track** in red, **At risk** in amber and the other states in grey. The table compares products side by side.

| Column | What it holds |
|---|---|
| **Product** | Its name and current health. Select the name to open its page. |
| **Daily visitors** | The latest finished day's count and up to four weeks of history, ending on the last finished day. With only one or two readings, the row shows each date and count. **still counting** marks an unfinished day. |
| **Revenue yesterday** | Yesterday's revenue and its change from the same day a week before. |
| **Sources** | A mark for each data source the product uses, how many are live, and the names of any that are **late** or **failing**. Select it to open the product’s **Data sources**. **None** means no sources are listed for use. |
| **Delivery** | Work in progress, any blocked tasks and the tasks finished since Monday (**done this week**), when a task report is available. Without a weekly count it shows the last seven days (**done in 7 days**). |

**Daily visitors** counts visitors whether or not they signed in. **Signed-in users** counts distinct accounts active while signed in during the product’s 24-hour report. These counts can overlap. When a product reports both, the row pairs the latest finished visitor day with the matching report date. A missing count stays blank and a measured zero appears as **0**.

On a phone, visitor history and any available work figures appear below the product name. Yesterday’s revenue stays on the right.

The summary and filters cover products with **Home and Portfolio** turned on. **6 shown · 2 hidden** means two products are left out. Monthly revenue and yesterday’s visitors cover the whole portfolio. When a source failed, the figure is a dash and the line beside it names the product and the source. **1 of 2 products** beside yesterday’s visitors means the other product has not reported that day yet. The change compares the same weekday a week before, and leaves out a product without a figure for it.

### What to work on next

With two or more products listed, Notice compares every product you haven't retired, including products hidden from this page, and shows one piece of work to do next. It says why that goes first, what evidence it uses and what to do. **Waiting** lists the other products, the reason each one waits and when it is reconsidered. A date appears only when a check, a parked task or your own choice has one.

The order is the same every time for the same reports and tasks:

1. **Customer problem**: a serious open alert, or a top-priority bug in Ntasks.
2. **Possible problem**: a warning, failed checks or negative feedback that nobody has confirmed yet.
3. **Upkeep**: other bugs and maintenance tasks. A low-priority one moves up here after 28 days.
4. **Improvement**: ideas from tasks and reports, the highest estimated return first.

Between two problems, the product that earned more this month goes first. Notice keeps an improvement waiting while another improvement is underway on that product or a result is being measured there. An idea stays out while its finding is dismissed. After its task closes without being done, it stays out until later reports support it. An idea whose last result made too little difference stays out until somebody files a new task for it, and an improvement stays out while [similar changes are on hold](/04-decision-policy#how-past-results-change-the-next-step). A task that [your correction](../guides/add-your-first-site.md#tasks-a-correction-pauses) has paused waits until the correction ends or you undo it. A product set to monitor only gets problems and upkeep, never improvements.

**Medium confidence** means one piece of evidence is missing and **Low confidence** means two or more are. The text beside it names them, such as **Nobody has estimated its value**. A missing estimate is not counted as zero. When a product's reports can't be read, the list says so.

A focus, hold or stop saved in [Weekly review](/tower/home) changes the order of improvements here, or holds them, until the week ends. It never holds back a problem or necessary upkeep.

This section only suggests work. It doesn't assign anyone, set a budget, start a task or publish a change.

**A product's page** shows its name, domain and current status. The tab bar always includes **Overview**, **Growth**, **Money**, **Tasks** and **Results**. Open alerts and late or failed data sources bring their tabs into view.

Choose **All sections** (**All** on a phone) to see every section, grouped under **Performance**, **Operations** and **Setup**. **Journeys** joins them when the product has a journey, and **Search** when it has a search source or a tracked term. Each section has its own address. The period selector applies to the figures and charts inside its outline. The selection carries over between tabs that use it.

**Overview** summarizes the product’s performance and the decisions that need you. Each figure carries its own recent days. Select it to open the tab that draws it in full: **Money** for revenue, **Growth** for visitors and search clicks and **Data sources** for the product’s own counts. When an alert about one of those counts is less than a week old, Overview draws its days against the normal range. Monthly net and the latest report keep their own dates. The **booked net so far** counts confirmed amounts only and states the estimated revenue and cost it leaves out; **Money** in Portfolio includes both.

A product with a source that reports revenue by day also shows **Revenue per 1,000 page views** and **Revenue per session**. Both are estimates: the revenue its sources reported over 28 days, divided by the Google Analytics page views or sessions of the same days. The period is printed under each figure and ends on the newest day whose revenue report is due and whose traffic Google Analytics has finished counting, so today and usually yesterday are left out. The period selector doesn’t change it. A dash means a day of revenue or traffic is missing, the sources report in different currencies, or the period had no page views or sessions; the line under the dash says which. Reported revenue of zero shows as **$0.00**. A product with no such source shows neither figure.

Beside them, **Ad revenue change** compares the same 28 days with the 28 days before. It is an estimate too. A bar splits the change into two parts that add up to it: **Visits**, the revenue gained or lost because there were more or fewer sessions, and **Per visit**, the revenue gained or lost because each session earned more or less. When one part is a gain and the other a loss, the loss runs left from a middle line and the gain runs right. It is named **Revenue change** when a source other than ads reports revenue. A dash means a day of revenue or sessions is missing from either period, the sources report in different currencies, or a period had no sessions; the line under the dash says which. When a revenue source first reported inside those 56 days, a line under the bar names it and its first day, because its revenue otherwise reads as each session earning more.

The totals over the selected period, such as **Ad revenue** and **Search clicks**, are a dash when a source failed or skipped a day, and the line under the dash names the source and the day. **through Dec 23** is the last day of a total whose newest days are not published yet, and **since Dec 10** the first day of a new source. **Search clicks** adds Google alone for a product that the connected Bing account does not list; **Bing collection failing** stays in the product's problems. **Daily visitors** is an average, so it stays and says how many days it covers, such as **27-day average**.

**Open alerts** lists up to three alerts, the most serious first, and says how many more are open, such as **Showing 3 of 5 open alerts**. **All alerts** opens the **Alerts** tab.

**What matters** lists the findings in the product’s saved reports, the largest estimated change first. A search finding whose reports allow it shows what a fix could add in a month: half of the difference between the visits it brings now and what the product already gets elsewhere, times **Revenue per session**. It reads **≈ $38 a month, estimated**; expand the row for the visits and the rate behind it. A busy landing page whose visits view fewer pages than this product’s usual landing page is valued the same way, in page views times **Revenue per 1,000 page views**. A product with no revenue source, or whose 28 days of revenue come to zero or less after refunds, shows the visits or page views instead, and the order is by those. A finding with no estimate keeps its own figure and follows the others. **All findings** opens the whole list with the evidence.

A finding estimated under the amount in **Settings** > **General** > **Smallest finding to show** is left out of both lists. One line below them, such as **2 findings under $25 a month**, says how many there are and opens them. A finding you marked stays listed, and so does every finding with no estimate in US dollars, so a product with no revenue source hides none. Open alerts, including outages and failed page checks, are always shown.

**Outcome checks** lists open checks first. Each shows its next check date and how many days away it is, or **No date set**. A check whose date passed without a reading has an amber **!** and says how late it is, such as **final check 3 days overdue**; the count beside the heading says the same. The **Results** tab carries an amber triangle while a check is overdue. Checks on an archived product are not read and say **not read while archived**. Expand a row to see what the check measures and any linked tasks. Choose **Results** to review progress and verdicts.

When a check has a final reading and a numerical goal, the result shows both percentages. Green means the change reached the goal. Amber means it moved toward the goal but fell short, such as +4% against a +10% goal. Red means it moved the other way. Zero change stays neutral. For a goal of −10%, a decrease of 4% is partial progress. The comparison describes what changed. The evidence in the expanded row helps you judge why.

When the idea under **Your goal** was tried before, the last result decides the next step, and the text names the check’s date and figures. **See past results** opens **Results**, which lists that check. An idea that made too little difference is not suggested again until somebody files a new task for it; a line starting **Not repeating** names it. After three or more changes of one kind fall short of their predictions, the panel says so and lists that kind later. See [how past results change the next step](/04-decision-policy#how-past-results-change-the-next-step).

### Other tabs

- **Growth** compares audience, search and engagement with the preceding period. Tracked searches and product use each show their own reporting dates.
- **Journeys** shows how many people reach each step and where they leave. Select a step for weekly history. The chart identifies whether percentages use all visitors or only people who entered the journey.
- **Money** separates the current month’s revenue, cost and net from the daily chart. Change **Revenue period** to adjust the chart. A mark on the chart shows each recorded change. Estimates stay separate from booked amounts.
- **Search**: **Queries that moved**, each drawn at its position on the results page now and before; the tracked terms, each with its rank over time; then **Search context**: links, AI mentions, competitors and opportunities. **Terms competitors rank for** and **Questions where AI names a competitor** show what to write next, six lines each. The tables below them hold up to 15 each, and the asset’s data panel holds every row. The terms leave out those that share no word with what the asset already ranks for; short and common words do not count. If the asset ranks for no other words yet, no term is left out for that reason. AI mentions, competitors and opportunities are read every four weeks, and these two lists [every four weeks at most](/08-seo-geo-signals#paid-reports-about-competitors). Each shows the date of its reading and how many days ago it was.
- **Health** puts problems first. Expand a check to see the readings behind it. **Page checks** follows, with the nightly checks of the home page and sitemap. See [The Health tab](#the-health-tab).
- **Alerts**: the last 30 days as a timeline, one row per condition, then **Open** with each reading against its normal range, **Snoozed**, **No longer current** and **History**.
- **Tasks** groups work under **Waiting for you**, **In progress**, **Blocked** and **Ready**. Select a task to open it or choose **Open in Tasks** for the project. See [Tasks](/tower/tasks).
- **Results** highlights overdue checks before pending ones. When none are pending, it shows the latest verdict if available. **Outcome checks** appears above **Timeline** when a check has been registered. Open checks show progress and the next scheduled date when available. Late checks are marked overdue. Closed checks show the verdict. **Planned changes** lists each prediction saved for a change that has not shipped, with **Record the deploy**. Once the change is measured, its row under **Outcome checks** shows the measured effect beside the prediction and expands to the range, the method and the totals. **Effect not proven** marks a result with no comparison, and **Not measured** one with missing days. **Deploys with no outcome check** lists the last 90 days' deploys that name one of the product's tasks when that task has no check, each task once. **Watch the outcome** opens the form with the deploy, its date and the task filled in. The chart appears when there are at least two events in the last 90 days. It shows changes, check registrations and verdicts. Select a mark with a linked task to open it. **Release recovery** comes first when a release needs a check, an owner's answer or an undo. See [If a release breaks something](/guides/record-your-releases#if-a-release-breaks-something). Existing `/activity` links open **Results**, and `#timeline` takes you to the recorded changes.
- **Data sources** groups working connections and lists setup actions and problems separately. The last 30 days of reporting follow, one row per source. Open a source’s info button for reporting gaps and check times. Expand **Sources turned off** to see recorded reasons.
- **Settings**: one column of cards: **Identity**, **Lifecycle**, **Where it shows**, **Automation**, [**How far Notice may go**](#how-far-notice-may-go) in a hosted workspace, **Data collection**, **Card totals**, **Alert rules in force**, **Tracked search terms**, **More sections**, **Figures**, **Archive** and **Remove**. **More sections** lists the sections the product does not have yet, each with the step that adds it. **Identity** holds the asset's **Display name**, **Owner**, **Domain**, **Product type** and **Product ID**. Eligible products also show [cover choices](#product-covers) and previews of the **Light icon** and **Dark icon** on white and black backgrounds. Each icon has a field for a custom address. **Where it shows** holds the asset's place in your order, such as **3rd of 8**, with **Move up** and **Move down**, its three switches, and **Arrange products**, which opens Arrange.

## The Health tab

**Health** uses the same five checks as **Product health** on the TV. Problems appear first. **Missing or incomplete readings** groups the checks that lack enough evidence. A warning above the checks shows when the latest report is late.

![The Health tab of Pinwell in the synthetic demo: Speed, Slow for 1 in 4 visitors; Errors, Some with 125 people who hit an error; Availability, Up; Search and Code, Steady; then the page checks: 605 words on the home page, eight AI crawlers allowed and four addresses in the sitemap.](../images/tower-site-health.webp)

| Button | What it reads | Words |
|---|---|---|
| **Up** | the latest verified home page check and any open outage alert | **Up** after a recent successful check, **Down** for an outage, **Not checked lately** for a failed or delayed check |
| **Speed** | the page-speed readings visitors' browsers recorded, from the asset's product analytics | **Fast**, **OK**, **Slow** when one visitor in four or more waits, or when the slowest group is rated poor |
| **Errors** | the errors visitors hit, from the asset's product analytics | **None**, **Few**, **Some** when the error rule fires or the reading found JavaScript errors |
| **Search** | visits from search over the last four weeks against the four before, and the sitemap check | **Steady**, **Growing** at a 10% rise, **Falling** at a 10% drop, **Sitemap failing** while the sitemap alert is open |
| **Code** | the asset's newest code report against the one about a month before | **Steady**, **Growing fast** when the code grew 25% or more |

Select a check to expand its readings in place. Select it again to collapse them.

- **Up** shows the check schedule, the latest home page reading and the number of security headers sent, when available. **No recent uptime check confirmed** means the last result cannot establish current availability.
- **Speed**: the slowest group of visitors (**fast**, **OK** or **slow**), then up to three groups, each with its page, how long the main content took to show, such as **main content in 2.4 s**, and its rating.
- **Errors**: how many people hit an error, or **People who hit an error: not counted**, then up to three errors, each with how many people hit it.
- **Search**: visits from search a day over the last four weeks as bars, with a dashed line at the daily average of the four weeks before; then visits from search in the last four weeks with the four before and the change, such as **1,240 visits from search in the last 4 weeks, 1,100 the 4 before (+13%)**, or a dash and the day when Google Search Console skipped one; the latest sitemap check with how many addresses it lists; and how many AI crawlers are allowed, naming the blocked ones.
- **Code**: a line of lines of code over the last 90 days once there are three reports, then the lines of code on the newest report's date and how much they grew or shrank in about 30 days, or **No comparable report from a month before**.

If a reading is missing, expand it and choose **Review data sources →**. For **Code**, choose **Set up the code report →**, which opens [Measure your codebase](/guides/measure-your-codebase). Retired products and products that haven’t launched have no current readings.

## What you can do

- **Add a product** opens the same dialog Home uses.
- Select a health count such as **2 at risk** to show only those products. Select it again to clear the filter.
- **Find a product** searches by name or domain. Use **Sort by** to put products needing attention first or compare revenue, visitors and blocked work. **Your order** restores the saved order. Choose a stage to narrow the results further. On a phone, open **Order & stage** to sort or change the stage.
- **Arrange** shows every product in your saved order, including hidden ones. Drag a product by its handle or use its up and down arrows. Its switches control where it appears. Changes save immediately with an **Undo** option. **Done** returns to the filtered list. You can also open **Arrange** from the hidden count.
- **Clear** removes search and filters and keeps your sort order. Copy the address to share the same view.
- Select a product name for its reports. Select the domain on that page to visit the product.
- Select a figure on **Overview** to open the tab that draws it in full. Arrow keys step through the days of a chart there.
- Hover, focus or tap a mark on a **Growth** or **Money** chart to read the change behind it.
- On **Results**, select **Log a change** in **Timeline**. Choose **Something happened** to record a change, **Watch an outcome** to register an outcome check, or **Plan a change** to [save a prediction before the change ships](/concepts/attribution-and-measurement#save-the-prediction-before-the-change-ships).
- On **Results**, select **Check this release** to record whether the latest deploy works.
- On **Health**, press one of the five buttons to show its readings; press it again to hide them.
- On **Data sources**, **Connect** opens the connect panel and **Not using** records a reason for skipping a source.
- On **Settings**, the cards hold everything that applies to this one asset.
- On **Identity**, **Read again** reads the asset's home page now, the same read the **Search accessibility checks** job makes once a day, and shows what it found and when.
- On **Identity**, type an image address in **Light icon** or **Dark icon** and press **Save** to draw that image in place of the icon the page declares: **Light icon** on light screens, **Dark icon** on dark screens and the TV. The message names the change, such as **Saved — Light icon for Northwind**, with **Undo**, and the icon reads **Set here** with the page's own address under it as **From the page**. Save an empty field to draw the page's icon again.

## Product covers

A product’s cover follows its website’s social preview by default. **Settings** → **Identity** → **Cover and icons** shows when Notice last checked the home page. **Read again** requests a fresh check where the installation allows it.

- **Keep this image** keeps the current cover even when the website changes. When a new preview arrives, **Keep new image** replaces the saved cover with the one shown beside the button.
- **Use pattern** keeps the patterned design. This works well for a social image that repeats the product name or contains a lot of text.
- **Follow website** restores automatic updates. **Undo** reverses the last saved choice.

The daily home page check reads `og:image` and its URL variants. It tries one HTTPS image on the registered domain or its `www` counterpart, subject to the workspace’s permitted origins. Images on a separate CDN and redirects are skipped. A static landscape PNG, JPEG or WebP must be at least 480 × 240 pixels, at most 4,096 pixels wide, no more than 8 million pixels and no more than 1 MiB.

Notice serves the saved copy from the product’s workspace. A temporary outage of the page or image leaves the previous cover in place. Removing the preview from the page clears the automatic cover. If no suitable cover is available, the product shows its pattern. Trail Notes and Pinwell keep their built-in illustrations in the demo.

## Tracked search terms

The **Tracked search terms** card on an asset's **Settings** tab lists the Google searches whose result pages Notice collects every week, on a phone and on a desktop. Its header shows how many terms are tracked, the limit of 31 and the estimated weekly cost.

A term can have an **End date**, the last day it is tracked. After that day the term shows **Ended**: Notice stops paying for it, and it no longer counts toward the limit or the cost. **Keep** removes the end date and tracks the term again.

An agent can propose terms ([Connect an agent](/guides/connect-an-agent#what-the-agent-can-do)). Each proposal shows its terms, the agent's reason, the end date and the estimated weekly and monthly cost. An asset's first tracked term also starts a monthly keyword ideas report, about $0.02 a month, which the proposal lists separately.

- **Accept** adds the terms. A term you started tracking in the meantime is marked **Already tracked** and is not added twice.
- **Decline** adds nothing.
- Nothing is collected or billed while a proposal waits. Both choices can be undone from the message that confirms them.
- **Accept** is disabled when the end date has passed, every term is already tracked, or the terms would go over the limit. The proposal shows which.

## How far Notice may go

In a hosted workspace, an owner sets this on the product's **Settings** tab, for each kind of change: **Content data**, **Copy**, **Template**, **Feature** and **Infrastructure**. Every kind starts at **Observe**.

| Choice | What it means | What it allows today |
| --- | --- | --- |
| **Observe** | Read reports and say what needs attention | The same |
| **Prepare** | Draft a change for you to review; nothing goes live | The same |
| **Ship approved changes** | Publish a change after you approve that exact change | **Prepare** |
| **Maintain** | Repeat this kind of change without asking each time | **Prepare** |

Today the choice is only a record. Saving one starts no agent and publishes nothing. You start and stop every agent in the tool that runs it, and the control that would stop one from Notice is [not built](/operate/budgets-and-the-kill-switch#the-kill-switch). A coding agent you run yourself is not limited by the choice.

- A choice above **Observe** ends after 30, 90 or 180 days. The kind of change then returns to **Observe**.
- Logging an **Incident** on **Results** limits every kind of change to **Observe** at once. An owner chooses again for each kind to end the limit. Operators can log an incident; they cannot end the limit.
- Recording that an undo failed, on **Results**, limits that kind of change to **Prepare** when an owner has saved any choice for the product. Clearing the failed undo does not end the limit; an owner chooses again here.
- **Monitor only**, under **Automation**, limits every kind to **Observe** while it is on.
- Choices that cannot be read, including ones put back from a backup, count as **Observe** until an owner chooses again.
- No choice covers sign-in, billing, security headers, database migrations, consent, analytics and tracking, holdouts or guardrail thresholds.
- Good results never widen a choice. Only an owner does. Operators, viewers and demo readers see the choices without **Change**.

**Earlier choices** lists the 20 latest changes, incidents included. A standalone installation does not show this card, because it has no signed-in owner to record.

## Where each asset shows

Each asset has three switches:

| Switch | When it is on, the asset shows |
|---|---|
| **Home and Portfolio** | as a row on Home, in **Recent activity** and on the Portfolio page |
| **TV** | in asset rows and counts on the TV |
| **Work in TV Portfolio** | as a Work tile in the asset’s TV Portfolio row, when its **TV** switch is on |

The switches are on every row of **Arrange** on the Portfolio page, on the **Assets** card of **Settings** > **TV dashboard**, and on the asset's own **Where it shows** card. A switch with a tick is on; one with a crossed-out eye is off.

A switch nobody has set is on for an active asset. Saved preferences survive a lifecycle change. An archived asset stays hidden regardless of its switches; restoring it applies those preferences again.

Archive removes an asset from the sidebar, search navigation, Home, the Portfolio list and the TV. Its alerts, tasks and activity are excluded from portfolio lists and counts. Archive also stops its data collection: Notice reads none of its sources, refuses its nightly report, sends no Discord notice about it, refreshes none of its search reports and files no review task for them. Its open alerts stay recorded. Restore resumes collection and notices from then on; a notice cancelled while the asset was archived is not sent later. **Arrange** and **Settings** > **TV dashboard** still list it with a **Retired** chip and a **Restore** link. Its visibility switches stay off and disabled until Restore. Stored records and financial history are preserved.

**Remove product…** on the **Remove** card is for an asset you no longer want. Its confirmation lists what it does: it stops data collection and alerts, stops the asset's tracked search terms and shows their weekly cost, clears the asset's settings and takes the asset off every list. **Remove product** archives the asset if it is not archived and deletes its settings. The asset then appears in no list: not on **Portfolio**, under **Arrange**, **Settings** > **TV dashboard** or **Settings** > **AI** > **AI portfolio review**, where a saved selection no longer holds it, and `list_properties` no longer returns it to an agent. Its own page still opens at its address and shows **Identity** and **Restore**. Stored records and financial history are preserved, and the asset's money stays in the month's figures. The toast's **Undo** puts the settings back. Later, adding the asset's domain again opens it at **Restore**, which starts its settings again as a new asset's and resumes monitoring. Cost rows recorded for the asset, a provider's product mapping and the asset's task project stay until you change them: the confirmation names each one still booking or linked, under *Remove leaves these as they are*, with a link to the page where you change it. When the asset has saved keys, such as a Microsoft Clarity token, tick **Also delete its saved keys** to delete them with the removal; **Undo** does not bring them back. An agent's `list_panels` no longer lists the asset's panel.

**Erase history…** appears on a removed asset's **Erase history** card, after **Restore**. Its confirmation lists what it deletes: the asset's reports and readings, its report files and data panels, its alerts, its revenue and cost records, its changes and notes, and its release recovery steps. On a hosted workspace it also clears the asset's goal, corrections, source answers, first checks and delegation; a standalone installation keeps the goal and its corrections in your browser. Its places in past weekly plans and the tasks already filed in Ntasks stay. Past portfolio totals drop by the asset's amounts, and the erase cannot be undone. What the asset spent on paid data this month still counts toward the **Monthly data cap**: Notice keeps the amount and the month, not the asset's name or its searches. Type the asset's name, then press **Erase history**. The asset keeps its name and domain, and **Restore** still starts it again as a new asset. Erase history needs migration 0042 on the installation's database.

The asset's files are deleted after its records: every report file Notice downloaded for it, Google Analytics and Search Console files included, and its data panels. This takes up to an hour. Until then the card shows **History erased, deleting its files**, and afterwards **History and files deleted** with the day. If some files could not be deleted within the hour, it shows **History erased, some files are left**, and Notice tries again until they are gone, also after a restart. An old report file that names no asset, such as a damaged one, stays, and only the log counts it. An installation moved to PostgreSQL can hold an archive of older records from all its assets. It has no other copy, so it stays whole, with the erased asset's own older records. When Notice finds one, the card says *One archive of older records from all your products stays. It can include this product's.* Backups keep their copies until each backup is removed, after 30 days or by the [retention you set](/operate/backups-and-restore#set-where-it-goes-and-how-long-it-is-kept). Exports of the asset's own Cloudflare D1 database are backups with their own setting, and the erase does not delete them. An asset you restore after the erase keeps what it has collected since.

An asset that is not retired and has its switches off still collects data, raises alerts and files tasks. Its problems are still counted on Home and listed under **Problems** and on Alerts, its tasks stay on the Tasks board, and its money and visitors stay in the month's figures. **Revenue this month** on the TV counts every asset's money. **Live feed** shows tasks and other stored activity from all assets that have not been archived, even when their **TV** switches are off.

The switches are stored in `config/tower.json` at `sites`, by asset id, and are exported with the rest of the configuration. The **Light icon** and **Dark icon** addresses are stored in the same asset entry.

## Download the figures

**Download CSV** on the **Figures** card saves the asset's daily traffic, search and revenue, and its monthly revenue and costs, as one file for a spreadsheet. It starts at the first day Notice keeps. In a hosted workspace only an owner sees the card; an operator, a viewer, an agent and the public demo cannot take the file. Each row is one figure for one day, or for one month when the money is kept by month. The columns are:

| Column | What it holds |
| --- | --- |
| **Product** | The asset's display name. |
| **Date** | The day, as `2026-10-01`. A monthly figure has the first day of its month. |
| **Type** | **Traffic**, **Search**, **Daily revenue**, **Monthly revenue** or **Monthly cost**. |
| **Figure** | What is counted, such as **Sessions**, **Clicks**, **Click rate (%)**, **Ads** or **Hosting and infrastructure**. |
| **Value** | The number; 0 is a measured zero. A day with no record between a figure's first and last day has a row with no value. Days before the first and after the last have no row. The cell is also empty when **Status** is **Unknown currency**. |
| **Currency** | The currency of an amount, such as `USD`. Nothing is converted. |
| **Source** | Where the figure comes from, such as **Google Analytics 4** or a subscription's name. |
| **Time zone** | The time zone a day is counted in, when the source states one. |
| **Status** | **Recorded**, **Estimated**, **May still change**, **Part of the day**, **No record** or **Unknown currency**; for a monthly figure, **Booked** or **Forecast**. |

Costs are kept by month, so the file has no daily cost. Do not add daily revenue to monthly revenue: a month already includes the money of its days. A **Booked** month is confirmed and can differ from the sum of its days. A **Forecast** month is still an estimate, so total it apart from the booked ones. Traffic and search come from the property connected now, as on the asset's own page. A cell that a spreadsheet would run as a formula starts with an apostrophe.

## States and labels

- **no visitors reported** means the visitor history is empty. **Not reported** means yesterday’s revenue is missing. A reported zero appears as **$0.00**.
- With no products the page shows **No products yet**. A single product has its own row without comparison filters.
- **Every product is hidden** means the list has no visible products. Use **Arrange** to check which products are shown.
- An asset with no numbers yet opens on **Data sources** instead of an empty Overview.
- When **Read again** reads nothing, the line beside it says why: **Schedule paused** (the **Search accessibility checks** job is paused on **Settings**), **Not read for this product** (the asset was retired after the page opened), **Needs a database update** (the store has no table for icon reads yet), **No network · nothing read** (Notice itself could not reach the network) or **Read failed · try again**.
- **Page unreachable** keeps the icons from the last read that reached the page.
- A **hollow point** is a day still being counted; it fills in once the day is complete.
- A **dashed line** is a projection or last week's comparison, never a measurement.
- A **bracketed day** on the axis is a day that cannot be compared with others, such as a day a reporting time zone changed; it is not coloured as better or worse.
- A **dash** in a figure marks a missing value. Hover over it for the reason.
- **unknown** means there is not enough data for a figure. A measured zero is different: it is drawn as zero.

## Related guides

- [Add your first product](/guides/add-your-first-site)
- [Connect data sources](/guides/connect-data-sources)
- [Attribution and measurement](/concepts/attribution-and-measurement)
- The design in [doc 14, Design](../14-design.md#surfaces-as-built)

Lifecycle is computed from collection history: **Onboarding** before any data is recorded, then **Live**. Old Onboarding, Baselining or Live assignments do not override this calculation. Missing recent reports affect health, not the recorded start of collection. **Pre-launch** is an explicit launch hold; **Begin monitoring** releases it. **Archive** and **Restore** record the decision to stop or resume monitoring. Restore preserves a recorded launch hold and otherwise computes the active stage from data, without a stage picker.
