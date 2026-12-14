---
title: "Portfolio"
description: "Compare your products, review decisions and open a product’s own reports and settings."
---

# Portfolio

The **Products** tab in **Portfolio** compares the websites and apps you added to Notice. Select a name to open that product. Some settings refer to a product as an **asset**. Use the [**Money** tab](financials.md) for revenue, costs and net.

Choose a **Product type** when adding a product. Notice supports **Website (marketing/landing)**, **Web app (SaaS)** and **Mobile app**. The default is **Website (marketing/landing)**. Each type requires a domain. To change the type later, open **Settings** → **Identity**.


![An asset's own page in the synthetic demo: Weeknight Pantry's Overview, with ad revenue, visitors, search clicks and recipe saves over 28 days and the ad revenue chart with a logged change marked.](../images/tower-site.webp)

## What you see

Open **Review** for a pending decision. Notice shows the first request for a listed product from the latest task report when that report is current and you have permission to act. If a product is **Off track**, the problem takes priority. Select its name to investigate.

With two or more products listed, the summary shows how many need attention. The bar shows **Off track** in red, **At risk** in amber and the other states in grey. The table compares products side by side.

| Column | What it holds |
|---|---|
| **Product** | Its name and current health. Select the name to open its page. |
| **Daily visitors** | The latest finished day's count and up to four weeks of history. With only one or two readings, the row shows each date and count. **still counting** marks an unfinished day. |
| **Revenue yesterday** | Yesterday's revenue and its change from the same day a week before. |
| **Share of month** | The product’s share of this month’s revenue to date. |
| **Sources** | A mark for each data source and the count of live sources. **None** means no sources are listed for use. |
| **Delivery** | Work in progress, any blocked tasks and recent completions, when a task report is available. |

**Daily visitors** counts visitors whether or not they signed in. **Signed-in users** counts distinct accounts active while signed in during the product’s 24-hour report. These counts can overlap. When a product reports both, the row pairs the latest finished visitor day with the matching report date. A missing count stays blank and a measured zero appears as **0**.

On a phone, visitor history and any available share and work figures appear below the product name. Yesterday’s revenue stays on the right.

The summary and filters cover products with **Home and Portfolio** turned on. **6 shown · 2 hidden** means two products are left out. Monthly revenue and yesterday’s visitors cover the whole portfolio.

**A product's page** shows its name, domain and current status. The tab bar always includes **Overview**, **Growth**, **Money**, **Tasks** and **Results**. Open alerts and late or failed data sources bring their tabs into view.

Choose **All sections** (**All** on a phone) to see all 12 sections, grouped under **Performance**, **Operations** and **Setup**. Each section has its own address. The period selector applies to the figures and charts inside its outline. The selection carries over between tabs that use it.

**Overview** summarizes the product’s performance and the decisions that need you. Select a figure to see its history, earlier values and recorded changes. Monthly net and the latest report keep their own dates. **Data sources** shows the last 30 days of reporting for connected sources. Choose **Manage** to review setup. **Open alerts** lists issues the charts and source history haven’t covered.

**Outcome checks** lists open checks first. Expand a row to see what the check measures and any linked tasks. Choose **Results** to review progress and verdicts.

When a check has a final reading and a numerical goal, the result shows both percentages. Green means the change reached the goal. Amber means it moved toward the goal but fell short, such as +4% against a +10% goal. Red means it moved the other way. Zero change stays neutral. For a goal of −10%, a decrease of 4% is partial progress. The comparison describes what changed. The evidence in the expanded row helps you judge why.

**The other tabs:**

- **Growth** compares audience, search and engagement with the preceding period. Tracked searches and product use each show their own reporting dates.
- **Money**: the month as one sum, revenue minus cost equals net. Beside it, the month's daily ad revenue against a usual day and the month so far against last month, both marked as estimates. Then daily revenue over the chosen range and the asset's ledger, as on the Money page.
- **Search**: **Queries that moved**, each drawn at its position on the results page now and before; the tracked terms, each with its rank over time; then **Search context**: links, AI mentions, competitors and opportunities.
- **Codebase**: one sentence on how the code changed in 30 days, beside the asset's visitors; five figures, **Lines of code**, **Repeated code**, **Unused code**, **Hard-to-change functions** and **Test coverage by size**, each with its change and its last 90 days; under them a row of three checks the asset's own workflow sends, **Build** and **Tests** (**Passed** or **Failed**, in red when failed, with how many of the last 30 days' reports passed, such as **4 of 5 reports passed in 30 days**) and **Vulnerable packages** (a count with its change); lines of code over time with deploys marked; the languages; and the findings, **Repeated blocks**, **Hard-to-change functions**, **Unused** and **Vulnerable packages** (one row, such as **3 packages have a known vulnerability**), each row with **Make a task**. Before the first report it lists the ways to send one. See [Measure your codebase](/guides/measure-your-codebase).
- **Health**: whether the asset is up, fast, free of errors, easy to find in search and built on steady code, as five words. See [The Health tab](#the-health-tab).
- **Alerts**: the last 30 days as a timeline, one row per condition, then **Open** with each reading against its normal range, **Snoozed**, **No longer current** and **History**.
- **Tasks**: how many open tasks the asset's project has and how many wait on you, with **Decide** and **Open in Tasks**, which open the Tasks board on that project. See [Tasks](/tower/tasks).
- **Results** shows how many results are pending or, when none are pending, the latest verdict if one exists. **Outcome checks** appears above **Timeline** when a check has been registered. Open checks show progress and the next scheduled date when available. Late checks are marked overdue. Closed checks show the verdict. The chart appears when there are at least two events in the last 90 days. It shows changes, check registrations and verdicts. Select a mark with a linked task to open it. Existing `/activity` links open **Results**, and `#timeline` takes you to the recorded changes.
- **Data sources** shows one row per source, with its current status and available action. A source's info button shows details such as historical gaps or when uptime was checked. **More sources** lists other connections, including revenue. **Product health** shows the asset's daily checks for its home page, crawler access, sitemap, security headers and page speed.
- **Settings**: one column of cards: **Identity**, **Lifecycle**, **Where it shows**, **Automation**, **Data collection**, **Card totals**, **Alert rules in force**, **Tracked search terms**, **Archive** and **Remove**. **Identity** holds the asset's **Display name**, **Owning entity**, **Domain**, **Product type** and **Product ID**, then **Icons**: what Notice found the last time it read the asset's home page (**Icons declared**, **Nothing declared**, **Page unreachable** or **Not read yet**), when that was, such as **Read 2h ago**, and **Read again**. Under them, **Light icon** and **Dark icon** each show one icon on a white square and on a black square, its address, and a field for an address of your own. An asset with no domain, a retired asset and the System have no **Icons**: the daily read does not cover them. **Where it shows** holds the asset's place in your order, such as **3rd of 8**, with **Move up** and **Move down**, its three switches, and **Arrange products**, which opens Arrange.

## The Health tab

The **Health** tab shows the same five facts as the dots in **Product health** on the TV, as one row of five buttons. Each button shows the fact's name, its word in large type, its problem when it has one, and **as of** the date of the reading behind it. The word is red when the asset is down, amber when the fact is worth a look and grey when it is fine; a fact that is not measured yet has a dashed border.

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

- **Add a product** opens the same dialog Home uses.
- Select a health count such as **2 at risk** to show only those products. Select it again to clear the filter.
- **Find a product** searches by name or domain. Use **Sort by** to put products needing attention first or compare revenue, visitors and blocked work. **Your order** restores the saved order. Choose a stage to narrow the results further. On a phone, open **Order & stage** to sort or change the stage.
- **Arrange** shows every product in your saved order, including hidden ones. Drag a product by its handle or use its up and down arrows. Its switches control where it appears. Changes save immediately with an **Undo** option. **Done** returns to the filtered list. You can also open **Arrange** from the hidden count.
- **Clear** removes search and filters and keeps your sort order. Copy the address to share the same view.
- Select a product name for its reports. Select the domain on that page to visit the product.
- Press a figure on the Overview to draw it on the chart; arrow keys step through its days.
- Hover, focus or tap a mark on the Overview chart to read the change or outcome check behind it.
- On **Results**, select **Log a change** in **Timeline**. Choose **Something happened** to record a change or **Watch an outcome** to register an outcome check.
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
- With no products the page shows **No products yet**. A single product has its own row without comparison filters.
- **Every product is hidden** means the list has no visible products. Use **Arrange** to check which products are shown.
- An asset with no numbers yet opens on **Data sources** instead of an empty Overview.
- When **Read again** reads nothing, the line beside it says why: **Schedule paused** (the **Search accessibility checks** job is paused on **Settings**), **Not read for this asset** (the asset was retired after the page opened), **Needs a database update** (the store has no table for icon reads yet), **No network · nothing read** (Notice itself could not reach the network) or **Read failed · try again**.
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
