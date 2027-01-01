---
title: "Alerts"
description: "What fired, how serious it is, what kind of thing it is, and what you did about it."
---

# Alerts

An **alert** is a record Notice raises when a number on an asset, or in Notice's own collection, is unlikely to be normal, with the evidence attached. The **Alerts** page lists every open alert until it is fixed, snoozed or marked read. Why one fires is in [Alerts](/concepts/alerts).

The Alerts page shows what needs attention right now, and how serious it is.

![The Alerts page in the synthetic demo: three open alerts, the first one named at the top. Two stand under their products with their usual range, and the third is folded under Open for over a week. Below, the last seven days have one row per product.](../images/tower-alerts.webp)

## What you see

The page starts with a one-line summary and a severity dot: **2 open alerts, both warnings**, or **All clear.** Beside it, **Oldest** shows how long the oldest open alert has been open and **Settled in 7 days** counts what was resolved or acknowledged in the last seven days. The line under it names the first alert on the list, and **Review alert** opens it.

Below the selected list, **Last 7 days** draws the same alerts on a time axis that ends at **Now**: one row per asset, every open alert a bar from when it was first detected to now, and what settled this week a pale closed bar with a green tick. A bar that started more than a week ago is cut at the left edge with its age on it (**since 37d**). Every bar is named: inside it where the name fits, otherwise beside it or on a line above it. The newest open error has a faint red glow. Press an open bar to expand its row. Press a closed bar to see that asset’s settled alerts. Like the summary, the chart covers every asset: the filters narrow the list, not the chart.

**Open alerts by day** charts the stored warning and error counts by UTC date. It excludes informational notices. **Now** repeats the current total and its observation time from the page heading. Each historical count records the individual alerts open at that daily observation; the current total groups repeats and includes later resolutions. Missing days remain gaps; an observed zero means no warnings or errors were open. **View data** lists every date, its count and the recorded observation time. An empty history and a failed read have separate messages. The chart covers every asset, independently of the list filters.

Two tabs follow: **Open** and **History**. Open lists the alerts still open; History lists every settled alert.

Use **Filters** to choose a product and severity. Choose **All products** to see the full portfolio again. In **Open**, you can also narrow the list to anomalies or opportunities. When a filter is active, the list shows how many alerts match, such as **3 of 10 open**.

The Open list is one board, grouped by asset, the asset with the worst and newest alert first; each asset's heading names it and counts its errors and warnings. Each row describes what happened, and its verb shows which direction is good, with a shape for severity (a circle for an error, a triangle for a warning) and how long ago it was first detected. Where the rule that fired has a normal range, the row draws the reading against it: the usual range as a shaded band, the reading as a dot, **Below normal** or **Above normal** in words, and the figures under it (**19 in 24h**, **usual 41–77**). A metric's usual range is the counts its own rule would not have fired on; a late nightly report is shown against the hours the rule allows, its age counted to the time you open the page; a GA4 quota against the share below which the rule fires. A rule with no range (a failed fetch, a sitemap check) has none drawn. The statistics are under **Evidence** in the expanded row, and a condition checked on several nights is drawn as one bar per night against its usual level. When an outcome check's verdict fires, **Watched change** names what it watched; a task there is a link to its page.

Percentage-drop and home-page HTML-depth alerts show one lower limit derived from their stored inputs. The row shows the reading, **limit** and **problem below**, with a single dashed limit marker. It adds no upper bound. Closed and expanded row titles and captions wrap in full.

Alerts open for over a week are collapsed under **Open for over a week**, one line naming each and its asset, so an old fault is never shown as prominently as a new one. When they are all that is open, they are listed under that heading, not collapsed.

The list ends with **That's every open alert.** and the age of the data. Under it, a **Snoozed** panel lists alerts you snoozed, each with when it comes back.

Repeated alerts for the same recurring condition that settled together share one bar in **Last 7 days**. The bar shows their count and earliest detection time. **Settled in 7 days** counts these groups once. Separate settlement times remain separate, and History retains every recorded alert.

History lists settled alerts, newest first, each with its asset, what was decided (**Acknowledged**, **resolved 2d ago**) and how long it stayed open, 25 to a page with **Newer** and **Older**.

Every alert has two separate fields. **Severity** is how urgent: **error**, **warn** or **info**; only these three use the attention colours. **Kind** is what sort of thing it is: an **anomaly** (something moved when it should not have), an **opportunity** (something worth acting on) or a **milestone** (a win). A milestone is always info-severity, so it never appears in the Open queue; it shows on Home and in History. A green card marks a win; it does not mean that all is well.

## What you can do

Each action is on the row it applies to. On a computer with a mouse, **Snooze** and **Resolve** (or **This was intended**) appear at the end of a row when you point at it or move to it with the keyboard. On a phone, expand the row to see both actions.

- **Snooze** moves the alert to the Snoozed panel for a few days or until a date (**Snooze until date**). It returns to the Open list automatically.
- **Unsnooze**, in the Snoozed panel, returns a snoozed alert to the Open list early.
- **Resolve** closes it. If the next check finds the same fault, it raises a new alert.
- **This was intended** takes the place of **Resolve** on an alert about a lasting change: a sitemap with far fewer URLs, a home page with far fewer words, a security header no longer sent, or a page removed, hidden from search or closed to crawlers. It closes the alert and accepts the value on the row. Later checks compare with the accepted version, so a further loss raises a new alert. If a check has changed the alert since the row was loaded, Notice refuses the press and shows the new value. A page hidden from search raises two alerts, one for the page and one for crawler directives, and one press closes both. Until you accept such a change, its alert stays open, however long that takes. A page that is missing or hidden while the sitemap still lists it keeps **Resolve**: take it out of the sitemap or repair the page.
- **Mark read**, after opening the row for the evidence, acknowledges it without closing it.
- **Tune** adjusts the rule that fired it. Tuning opens the same two settings as **Settings** > **Alert rules** (**Anomaly sensitivity** and **Longest window**), with a replay of what the new value would have fired.
- **File task**, in the opened row, files a task about the condition; the alert stays open until the condition clears.
- **Open** the asset, from the opened row or from the asset's heading.
- The filters narrow the list by product, severity and kind.

A metric is tested against the mean of its four matching prior weekdays, so a Saturday is compared with Saturdays. A metric averaging 4.6 or more a day is tested one day at a time; a quieter one is tested over the fewest whole days in which a run of zeros could fire, up to **Longest window**, against four earlier windows of the same length. It fires only when the count is improbable against that baseline. A new metric raises no alert until four matching weekdays exist, which takes at least 28 days. An alert that persists stays one alert; a new reading resolves the previous open alert for that metric before the new day is tested.

## Alerts about bots

Notice raises a warning when likely bots make a large part of a product's visits, such as **A bot made 40% of the visits on Dec 29 — 1,751 of 4,310**. The row says how sure Notice is and which days Google Analytics is still counting, and it leads to the product's Bot Detector page.

- It is raised on the first day on which new bots make at least one visit in five and at least 50 visits. It does not wait until Google Analytics has finished the day, because people read the numbers before that. Later numbers update the same alert.
- A bot that comes every day raises one alert, which lasts until the bot has stayed below these numbers for five finished days. So a closed alert does not mean that the bot is gone: it can still make a few visits. A bot that was always there raises none, and neither does one below these numbers.
- Unclear visits, busy days with real people, and days without device details raise none. Neither does a night on which Bot Detector itself failed, and open alerts then stay as they are.
- **These are real people** on the Bot Detector page closes the alert, and it does not come back for that group while [your answer holds](/tower/bot-detector#how-long-an-answer-holds). It never covers the visits of a group that you saw beside it. When all visits of the alert are real people by your answer, or can be, the alert closes too, as **Visits that can be real people**. **Undo** brings the alert back when the bot was last large at most five days ago. A closed alert says what you said about its own days, whatever you say about later visits.
- When you call a busy time, a campaign or another group a bot, the alert about the same days shows those visits as **Other bots**, so it agrees with the page.
- Your answer is about the report you saw. When a newer report shows something else, Notice does not save the answer and asks you to look again. When the newest check failed, it asks you to answer after the next one.
- **Resolve** closes it for that burst. The next report does not raise it again.

## States and labels

- **All clear.** means no open alert.
- **Confirmed 3h ago** means the alert's source checked it recently; **Last known** means nothing has re-checked it since, and it stays open until something does.
- In History, a row's caption is its disposition: **Acknowledged**, **Snoozed**, or **Verdict recorded**. A settled alert with no recorded decision shows **no decision recorded**.
- A row whose evidence could not be read shows a message in its place.
- A comparison the data cannot support shows **not comparable** instead of an uncoloured percentage.

## Related guides

- [Alerts](/concepts/alerts), the concept
- [Send your own report](/guides/send-your-own-report)
- [Settings](/tower/settings)
- Flags, severity and kind in [doc 02, Signal contract](../02-signal-contract.md)
