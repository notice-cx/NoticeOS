---
title: "Portfolio"
description: "Which assets need your attention, and one asset's own page: its status, its numbers and its tabs."
---

# Portfolio

An **asset** is one website or product you added to Notice. The **Assets** tab in **Portfolio** compares them side by side. Select an asset's name to open its own page. Use the [**Money** tab](financials.md) for the portfolio's revenue, costs and net.

The Portfolio page shows which assets need your attention.

Each Asset has an **Asset type**: **Website (marketing/landing)**, **Web app (SaaS)**, or **Mobile app**. Website is the default for new and existing assets. Choose the type when adding an asset, or change it in **Settings** → **Identity**. Adding any type currently requires a domain. Types currently share the same integrations, widgets, screens, tabs, and features; the saved type is available for future availability rules.


![An asset's own page in the synthetic demo: Weeknight Pantry's Overview, with ad revenue, visitors, search clicks and recipe saves over 28 days and the ad revenue chart with a logged change marked.](../images/tower-site.webp)

## What you see

**The Portfolio page** starts with a one-line summary: **2 of 6 assets need attention**, with their names, or the count of assets that are fine, beside the month's pace and yesterday's visitors against the same day a week before. **Add an asset** is in the header. Under the summary, one bar splits the assets by status, worst first: **Off track** in red, **At risk** in amber, the other statuses in grey. Then the assets compared, one row per asset:

| Column | What it holds |
|---|---|
| **Asset** | its name, and under it its status: **On track**, **Monitor only**, **At risk**, **Off track**, **Retired**, coloured only when it is a problem |
| **People a day** | The latest finished day's count and up to four weeks of history. With only one or two readings, the row shows each date and count. **still counting** marks an unfinished day. |
| **Revenue yesterday** | Yesterday's revenue and its change from the same day a week before. |
| **Share of month** | the asset's part of the month's revenue so far |
| **Sources** | one mark per data source, coloured by its state, and how many are live of the ones the asset uses |

An asset's tasks, search clicks and ledger are on its own tabs. Columns are hidden as the window narrows, the name last: on a phone each row shows the asset, its status and yesterday's revenue.

The page lists the assets whose **Home and Portfolio** switch is on. The summary, the status bar and the stage counts count only those; the month's pace and yesterday's visitors stay the whole portfolio's. When an asset is left out, the line above the rows counts it: **6 assets · 2 hidden**.

**An asset's page** has a header with the asset's name, its domain as a link, and its status, which on hover shows how many alerts are open. Under the header are the tabs: **Overview**, **Growth**, **Journeys**, **Money**, **Search**, **Codebase**, **Health**, **Alerts**, **Tasks**, **Activity**, **Data sources** and **Settings**. The tab is in the address, so a link opens the right one.

Choose **All sections** (**All** on a phone) to jump directly to any tab. The menu groups the tabs under **Performance**, **Operations** and **Setup**. Your selected date range carries over to the next tab.

**Overview** shows the most important figures on the first screen. A row of figures for money, people, search and the asset's one product figure, each with its window, its change against the days before, its recent days as bars with their dates, and one line of context. Press a figure to draw it on the chart: bars with a dashed line at the level of the days before, the best and lowest day labelled, every shipped change a labelled mark, and shaded spans for an open alert (with the rule's normal range), an outcome check or days not reported. Then **Data sources · last 30 days**, one row per source and one square per day, with the source that failed most recently or missed the most days first, and **Open alerts** for anything the chart does not already show. Under them: **Needs attention**, **What matters**, **Bets** (the asset's outcome checks, open ones first with the days left to their verdict; an opened row names what it watches and, once read, **Readback** and its readback task, each task a link to its page), **Search movers**, **Product use** and the asset's totals. A provider's name appears only as a chart key beside its own line.

**The other tabs:**

- **Growth**: what changed against the days before, one row per series, above the **Audience** and search charts; then the tracked search terms and product use.
- **Money**: the month as one sum, revenue minus cost equals net. Beside it, the month's daily ad revenue against a usual day and the month so far against last month, both marked as estimates. Then daily revenue over the chosen range and the asset's ledger, as on the Money page.
- **Search**: **Queries that moved**, each drawn at its position on the results page now and before; the tracked terms, each with its rank over time; then **Search context**: links, AI mentions, competitors and opportunities.
- **Codebase**: one sentence on how the code changed in 30 days, beside the asset's visitors; five figures, **Lines of code**, **Repeated code**, **Unused code**, **Hard-to-change functions** and **Test coverage by size**, each with its change and its last 90 days; under them a row of three checks the asset's own workflow sends, **Build** and **Tests** (**Passed** or **Failed**, in red when failed, with how many of the last 30 days' reports passed, such as **4 of 5 reports passed in 30 days**) and **Vulnerable packages** (a count with its change); lines of code over time with deploys marked; the languages; and the findings, **Repeated blocks**, **Hard-to-change functions**, **Unused** and **Vulnerable packages** (one row, such as **3 packages have a known vulnerability**), each row with **Make a task**. Before the first report it lists the ways to send one. See [Measure your codebase](/guides/measure-your-codebase).
- **Health**: whether the asset is up, fast, free of errors, easy to find in search and built on steady code, as five words. See [The Health tab](#the-health-tab).
- **Alerts**: the last 30 days as a timeline, one row per condition, then **Open** with each reading against its normal range, **Snoozed**, **No longer current** and **History**.
- **Tasks**: how many open tasks the asset's project has and how many wait on you, with **Decide** and **Open in Tasks**, which open the Tasks board on that project. See [Tasks](/tower/tasks).
- **Activity**: the last 90 days of changes and bets on one timeline, a bet marked where it was registered and again where its verdict was recorded. A mark whose record names a task opens that task's page: a change by the task id it records, a bet by the task it watches, a verdict by its readback task. Under it, the **Timeline** of recorded changes and the bets still being measured; a task id a change or a bet records is a link to the task's page. Under the timeline, the line for the asset's weekly review ends with the review task's id, a link to its page.
- **Data sources** shows one row per source, with its current status and available action. A source's info button shows details such as historical gaps or when uptime was checked. **More sources** lists other connections, including revenue. **Asset health** shows the asset's daily checks for its home page, crawler access, sitemap, security headers and page speed.
- **Settings**: one column of cards: **Identity**, **Lifecycle**, **Where it shows**, **Automation**, **Data collection**, **Card totals**, **Alert rules in force**, **Tracked search terms**, **Archive** and **Remove**. **Identity** holds the asset's **Display name**, **Owning entity**, **Domain**, **Asset type** and **Asset id**, then **Icons**: what Notice found the last time it read the asset's home page (**Icons declared**, **Nothing declared**, **Page unreachable** or **Not read yet**), when that was, such as **Read 2h ago**, and **Read again**. Under them, **Light icon** and **Dark icon** each show one icon on a white square and on a black square, its address, and a field for an address of your own. An asset with no domain, a retired asset and the System have no **Icons**: the daily read does not cover them. **Where it shows** holds the asset's place in your order, such as **3rd of 8**, with **Move up** and **Move down**, its three switches, and **Arrange the assets**, which opens Arrange.

## The Health tab

The **Health** tab shows the same five facts as the dots in **Asset health** on the TV, as one row of five buttons. Each button shows the fact's name, its word in large type, its problem when it has one, and **as of** the date of the reading behind it. The word is red when the asset is down, amber when the fact is worth a look and grey when it is fine; a fact that is not measured yet has a dashed border.

![The Health tab of Pinwell in the synthetic demo: five buttons, Up, Speed Slow for 1 in 4 visitors, Errors Some with 122 people who hit an error, Search Steady and Code Steady, then one panel per fact with the readings behind it.](../images/tower-site-health.webp)

| Button | What it reads | Words |
|---|---|---|
| **Up** | the hourly uptime check of the home page, and the open alert when the home page did not load | **Up**, **Down** (red), **Not checked lately** when the hourly check has not run lately |
| **Speed** | the page-speed readings visitors' browsers recorded, from the asset's product analytics | **Fast**, **OK**, **Slow** when one visitor in four or more waits, or when the slowest group is rated poor |
| **Errors** | the errors visitors hit, from the asset's product analytics | **None**, **Few**, **Some** when the error rule fires or the reading found JavaScript errors |
| **Search** | visits from search over the last four weeks against the four before, and the sitemap check | **Steady**, **Growing** at a 10% rise, **Falling** at a 10% drop, **Sitemap failing** while the sitemap alert is open |
| **Code** | the asset's newest code report against the one about a month before | **Steady**, **Growing fast** when the code grew 25% or more |

Under the row, every fact has a panel with the readings behind it, titled with the fact and its word, in the same order. Pressing a button scrolls to its panel and outlines it; pressing it again removes the outline. When the asset's nightly report is late, a line over the buttons names it, such as **No report for 2 days · the readings below may be older**. The panels list:

- **Up**: **Checked every hour**, or **The hourly check has not run lately**; the latest home page check and its date, such as **Home page: fine on Oct 14**; and how many security headers the home page sends, such as **4 of 6 security headers sent**.
- **Speed**: the slowest group of visitors (**fast**, **OK** or **slow**), then up to three groups, each with its page, how long the main content took to show, such as **main content in 2.4 s**, and its rating.
- **Errors**: how many people hit an error, or **People who hit an error: not counted**, then up to three errors, each with how many people hit it.
- **Search**: visits from search a day over the last four weeks as bars, with a dashed line at the daily average of the four weeks before; then visits from search in the last four weeks with the four before and the change, such as **1,240 visits from search in the last 4 weeks, 1,100 the 4 before (+13%)**; the latest sitemap check with how many addresses it lists; and how many AI crawlers are allowed, naming the blocked ones.
- **Code**: a line of lines of code over the last 90 days once there are three reports, then the lines of code on the newest report's date and how much they grew or shrank in about 30 days, or **Too early to compare with a month before**.

A fact that is not measured yet shows **Not measured yet** in its panel with the link that connects it.

A fact with no reading shows **Not measured yet** with a link: **Connect a data feed →** opens the asset's **Data sources**, and for **Code**, **Set up the code report →** opens the setup on the **Codebase** tab. A retired asset and an asset not launched yet have every fact **not measured yet**.

## What you can do

- **Add an asset** opens the same dialog Home uses.
- The legend of the bar that splits the assets by status is the **Health** filter: press **2 at risk** to show only those assets, press it again to show them all.
- **Order** puts the assets in **Your order** (the saved order Home and the TV use), **Needs attention** first, by **Money** this month, by **People** or **A–Z**. The stage list narrows to one lifecycle stage. On a phone both are behind **Order & stage**.
- **Arrange**, beside the stage list, lists every asset in **Your order**, hidden ones included. Drag an asset by its grip to a new place: a line and a label such as **Above Northwind** show where it lands before you let go. **Move Northwind up** and **Move Northwind down** on each row make the same move with a keyboard or on a phone. Each row has the asset's three switches, **Home and Portfolio**, **TV** and **Work in TV Portfolio**. A move and a switch save at once, each with **Undo** in its message: **Asset order saved**, **Saved — Northwind hidden on the TV**. **Done** returns to the list in the order you chose, with the hidden assets left out and counted. **2 hidden** beside the count also opens Arrange, and so does **Arrange the assets** in the command palette.
- A filtered list shows how many assets it includes, with **Clear**. Every choice is in the address, so a link includes it.
- An asset's name opens its page; the domain link on that page opens the asset itself.
- Press a figure on the Overview to draw it on the chart; arrow keys step through its days.
- Hover, focus or tap a mark on the Overview chart to read the change or outcome check behind it.
- On **Activity**, **Log a change** opens one form with two choices: **Something happened** records a change, and **Watch an outcome** registers an outcome check against one.
- On **Health**, press one of the five buttons to show its readings; press it again to hide them.
- On **Codebase**, **Make a task** under **Vulnerable packages** opens the task form with a title such as **Fix 3 vulnerable packages in Northwind** filled in.
- On **Data sources**, **Connect** opens the connect panel and **Not using** records a reason for skipping a source.
- On **Settings**, the cards hold everything that applies to this one asset.
- On **Identity**, **Read again** reads the asset's home page now, the same read the **Search accessibility checks** job makes once a day, and shows what it found and when.
- On **Identity**, type an image address in **Light icon** or **Dark icon** and press **Save** to draw that image in place of the icon the page declares: **Light icon** on light screens, **Dark icon** on dark screens and the TV. The message names the change, such as **Saved — Light icon for Northwind**, with **Undo**, and the icon reads **Set here** with the page's own address under it as **From the page**. Save an empty field to draw the page's icon again.

## Where each asset shows

Each asset has three switches:

| Switch | When it is on, the asset shows |
|---|---|
| **Home and Portfolio** | as a row on Home, in **Recent activity** and on the Portfolio page |
| **TV** | in asset rows and counts on the TV |
| **Work in TV Portfolio** | as a Work tile in the asset’s TV Portfolio row, when its **TV** switch is on |

The switches are on every row of **Arrange** on the Portfolio page, on the **Assets** card of **Settings** > **TV dashboard**, and on the asset's own **Where it shows** card. A switch with a tick is on; one with a crossed-out eye is off.

A switch nobody has set is on for an active asset. Saved preferences survive a lifecycle change. An archived asset stays hidden regardless of its switches; restoring it applies those preferences again.

Archive removes an asset from the sidebar, search navigation, Home, the Portfolio list and the TV. Its alerts, tasks and activity are excluded from portfolio lists and counts. **Arrange** and **Settings** > **TV dashboard** still list it with a **Retired** chip and a **Restore** link. Its visibility switches stay off and disabled until Restore. Stored records and financial history are preserved.

**Remove asset…** on the **Remove** card is for an asset you no longer want. Its confirmation lists what it does: it stops data collection and alerts, stops the asset's tracked search terms and shows their weekly cost, clears the asset's settings and takes the asset off every list. **Remove asset** archives the asset if it is not archived and deletes its settings. The asset then appears in no list: not on **Portfolio**, under **Arrange**, **Settings** > **TV dashboard** or **Settings** > **AI** > **AI portfolio review**, where a saved selection no longer holds it, and `list_properties` no longer returns it to an agent. Its own page still opens at its address and shows **Identity** and **Restore**. Stored records and financial history are preserved, and the asset's money stays in the month's figures. The toast's **Undo** puts the settings back. Later, adding the asset's domain again opens it at **Restore**, which starts its settings again as a new asset's and resumes monitoring. Cost rows recorded for the asset, a provider's product mapping and the asset's task project stay until you change them.

An asset that is not retired and has its switches off still collects data, raises alerts and files tasks. Its problems are still counted on Home and listed under **Problems** and on Alerts, its tasks stay on the Tasks board, and its money and visitors stay in the month's figures. **Revenue this month** on the TV counts every asset's money. **Live feed** shows tasks and other stored activity from all assets that have not been archived, even when their **TV** switches are off.

The switches are stored in `config/tower.json` at `sites`, by asset id, and are exported with the rest of the configuration. The **Light icon** and **Dark icon** addresses are stored in the same asset entry.

## States and labels

- **no visitors reported** means the visitor history is empty. **Not reported** means yesterday’s revenue is missing. A reported zero appears as **$0.00**. The **Share of month** column shows **Unavailable** when there is no share to calculate.
- With no assets the page shows **No assets yet**; with one, it is that asset's row.
- **2 hidden** beside the count is how many assets have their **Home and Portfolio** switch off. **Every asset is hidden** means every asset's switch is off.
- An asset with no numbers yet opens on **Data sources** instead of an empty Overview.
- When **Read again** reads nothing, the line beside it says why: **Schedule paused** (the **Search accessibility checks** job is paused on **Settings**), **Not read for this asset** (the asset was retired after the page opened), **Needs a database update** (the store has no table for icon reads yet), **No network · nothing read** (Notice itself could not reach the network) or **Read failed · try again**.
- **Page unreachable** keeps the icons from the last read that reached the page.
- A **hollow point** is a day still being counted; it fills in once the day is complete.
- A **dashed line** is a projection or last week's comparison, never a measurement.
- A **bracketed day** on the axis is a day that cannot be compared with others, such as a day a reporting time zone changed; it is not coloured as better or worse.
- A **dash** in a figure marks a missing value. Hover over it for the reason.
- **unknown** means there is not enough data for a figure. A measured zero is different: it is drawn as zero.

## Related guides

- [Add your first asset](/guides/add-your-first-site)
- [Connect data sources](/guides/connect-data-sources)
- [Attribution and measurement](/concepts/attribution-and-measurement)
- The design in [doc 14, Design](../14-design.md#surfaces-as-built)

Lifecycle is computed from collection history: **Onboarding** before any data is recorded, then **Live**. Old Onboarding, Baselining or Live assignments do not override this calculation. Missing recent reports affect health, not the recorded start of collection. **Pre-launch** is an explicit launch hold; **Begin monitoring** releases it. **Archive** and **Restore** record the decision to stop or resume monitoring. Restore preserves a recorded launch hold and otherwise computes the active stage from data, without a stage picker.
