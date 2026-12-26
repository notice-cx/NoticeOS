---
title: "Attribution and measurement"
description: "Why shipping a change is not a result, how an outcome check works, and why \"could not be measured\" is an accurate result you will see often."
---

# Attribution and measurement

This page covers how Notice measures whether a change had any effect, and what you need to do to make that measurement possible.

## A change shipped is not a result

Suppose you rewrite the titles on 200 recipe pages on `example.com` on the 3rd. On the 20th, clicks from Google are up 8%. Did the titles do that?

Maybe. Or Google shipped an update on the 10th. Or it is the week before a holiday. An 8% move on an asset this size is within normal day-to-day variation, and the chart does not show which cause it was.

Notice does not record "the titles earned 8%" based on a chart. A change is credited with an effect only when the comparison was set before the numbers existed, and the numbers then passed it. Everything else is recorded as shipped, with the result unmeasured.

This is stricter than most tools, on purpose. A system that credits every change with whatever happened next records wrong results and bases later decisions on them. The reasoning is in [doc 03, Attribution](../03-attribution.md).

## The outcome check

On the product’s **Results** tab, choose **Log a change** and then **Watch an outcome**. Register the check before or just after the change ships. Notice reads the metric on the days you set.

An outcome check records:

- **The change** can be an event logged on **Results** or a short name you enter.
- **The metric**: a series from Google Analytics, Search Console or Bing, such as Search Console clicks.
- **The scope**: the whole asset, one search query, or one page. An average such as search position must be scoped, because an asset-wide average moves whenever the mix of queries moves.
- **The baseline**: how many days before the change to compare against.
- **The check days**: when to read it, for example 7, 14 and 28 days after.
- **The thresholds**: what counts as an improvement and what counts as a decline, as a percent change in a stated direction.
- **The task** that receives the verdict.

On the final check day, Notice compares the days after the change with the baseline and closes the check with one of four verdicts:

- **Improvement confirmed**: the improvement threshold was met.
- **Decline confirmed**: the decline threshold was met. This one raises a warning alert.
- **No clear result**: neither threshold was met, or no thresholds were set. The numbers are shown.
- **Could not be measured**: the baseline was empty, too many days were missing, or the archive has no data for the scope.

The checks before the final one are interim readings. They show the numbers and close nothing.

![A line chart of daily Search Console clicks: 28 baseline days, titles rewritten on day 0, interim readings on days 7 and 14, and a final reading on day 28 above the +5% threshold set in advance, which closes the check as Improvement confirmed.](../images/outcome-check.svg)

The verdict is posted as a comment on the task you named, so the result is recorded on the task that caused the change.

## What a measurement window is

The baseline days plus the check days are the measurement window. While a window is open, the surfaces it measures should stay unchanged. If you rewrite those same 200 titles again on day 12, the check on day 14 can no longer separate the effect of one rewrite from the other. Log the second change and register a fresh check instead.

## Choosing a threshold

A threshold is a prediction you set in advance. If it is too low, normal variation is recorded as an improvement. When you register a check, the composer shows the asset's typical day-to-day movement for that metric over the recent past, excluding days that cross a change you logged, so you can set the threshold above that variation. If there is not enough history to calibrate, the composer shows that, and a starting value of 10% is marked as uncalibrated.

## Holdouts

A holdout is a slice you deliberately leave unchanged so you have something to compare against. If you change the titles on 180 of the 200 recipe pages and leave 20 alone, the 20 are the holdout. If the 180 go up and the 20 do not, you have a reason to credit the titles; if all 200 go up together, something else caused the rise.

Notice does not pick a holdout for you today, and no automated process may change which pages are held out. You choose the slice, change the rest, and register scoped outcome checks on each.

## Cohorts

A cohort is a group of comparable pages treated as one unit, so that a change applied to the whole group can be measured against another group like it. On `example.com`, the 200 recipe pages might be split into two groups of 100 with similar traffic, one changed and one not. This is the strongest evidence an asset can produce for a template-level change, and it needs hundreds of similar pages and a fair amount of traffic.

Notice does not assign cohorts today. If you split pages yourself, register one outcome check per group and read them side by side.

## Compare a release in the local Trail Notes example

Run the example from the repository root with the project’s Node version.
It uses fictional visitors and disposable files. An outcome check on
**Results** compares the observed metric with its baseline.

```sh
node scripts/trail-notes-impact.mjs
```

In three trials, 660 of 6,000 hikers save a route. Each trial reaches 11%.
The two randomly assigned groups tell different stories. When 390 hikers
save with the original layout and 270 with the new one, the new layout is
four percentage points behind. Notice recommends holding the rollout.

The plan sets a minimum difference of two percentage points. After 84 days
and one day for final saves, the example checks whether the approximate
95% range for the difference clears that minimum in either direction.
Missing days or changed groups leave the effect unknown.

A broken Directions link can stop the trial earlier. Two failed checks
can trigger a previously authorized restoration on the local copy.
The example checks the running version before replacing it and verifies
the destination again afterward. A failed check keeps releases paused.

## Why some things stay unmeasured

Most single changes on an asset under 100,000 visits a month are too small to measure on their own. A new paragraph, a fixed link, a nicer button: each may help, and none will move a chart beyond its normal variation. Notice records these as shipped and unmeasured, with no value claimed.

The effect of each such change is smaller than the normal variation in the numbers. Small changes can be credited as a group, over a quarter, when their combined effect is measurable. A precise figure for each change would be invented.

A verdict of "could not be measured" means the data was not enough to reach a result; it does not mean the change did nothing.

## Your part in it

1. Log the change on **Results** with the date it shipped and a reference such as the task ID.
2. Register the metric, scope, baseline, check days and thresholds. A task's deploy registers its own check when Google clicks for one search or one page can judge the finding behind the task, and the result goes to the task. For other deploys of a task, such as a fix for a Bing, page error or page speed finding, choose **Watch the outcome** under **Deploys with no outcome check** when the change ships.
3. Leave the measured part of the product unchanged through the final check.
4. On **Results**, look above **Timeline** for **Outcome checks**. Notice reads a check on its check date, in UTC. Without a reading, the check is due through the end of that date and overdue from the next day, when it is marked in amber as an overdue interim or final check. An overdue check stays open and has no verdict yet. Once the check closes, review its verdict. A confirmed decline also appears in **Alerts**.

Without the logged change there is nothing to attribute to; Notice does not add a cause after the fact.

## Related

- [Portfolio](/tower/sites), where you can open a product’s **Results**
- [Tasks and agents](/concepts/tasks-and-agents)
- [How Notice works](/concepts/how-noticeos-thinks)
- [Alerts](/concepts/alerts)
