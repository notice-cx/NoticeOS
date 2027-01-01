---
title: "Bot Detector"
description: "How many visits look like people, how many look automated, and what you can do about a bot."
---

# Bot Detector

The **Bot Detector** tab on a product's page says how many of the visits in Google Analytics look like people, how many look automated, and for how many Notice cannot tell. Open it from the product's tab bar, or from the same answer at the top of the product's **Overview**.

![The Bot Detector tab of Weeknight Pantry in the synthetic demo: the share of visits that look automated, the sentence that counts every visit, the Fix this button, the four numbers under one bar, and the visits of each day.](../images/tower-bot-detector.webp)

Notice only reads the visits. It never blocks a visitor, and it never changes your website or Google Analytics.

## What you see

### The answer

The largest line is the answer, such as **At least 8% of visits look automated**, and the days it covers stand above it. The sentence below counts every visit once: **25,033 of 43,649 visits look like people, at least 3,590 look automated, and Notice cannot tell for the other 15,026.**

When bots made one day stand out, the next sentence says what happened, such as **Jun 29: One bot made 980 of 2,459 visits**. The small chart beside it draws the share of likely bots on each day and marks the same day. When no day stands out, it marks none and says how the days compare, such as **About the same every day: 3% to 6%**.

Google Analytics needs a few days to finish counting. The page names the days that can still change, and the days that are missing or incomplete.

### The four numbers

Every visit is in one of four numbers, and the four add up to all visits.

| Number | What it holds |
|---|---|
| **Look like people** | Visits without any sign of a bot. |
| **No device details** | Visits that Google Analytics counted without saying which browser, system or screen they came from. It adds rare devices together in one line, so on a busy website this number can be large. Notice has nothing to check here. |
| **Odd, but unclear** | Visits with device details where something is odd and people could still be the reason. Examples are a group of iPhones that Google Analytics counted almost without page views, and a computer with an old browser that nobody updated. |
| **Likely bots** | Visits that behave like a program. An example is 980 visits in one day from a Mac with a square screen, which is rare, each to another page and almost none long enough to read it. |

### When many visits are odd

On some products a large part of the visits is **Odd, but unclear**. From one visit in five, the largest line says so, such as **32% of visits look odd, and Notice cannot tell who made them**. Above half, it says **Most visits look odd**. When likely bots made even more visits, the line is about the bots.

Then do two things:

- **Read the visit numbers with care.** They can hold many more bots than the page counts, or none.
- **Look at the odd groups.** The button beside the answer leads to them, the largest first. If you know who one is, say so there. An example is the screen in your own shop, or a tool that checks your website.

One in five is where the odd visits start to decide what your totals say. Notice uses the same size for its [alert about bots](/tower/alerts#alerts-about-bots).

### Why it says "at least"

Notice counts a visit as a likely bot only on signs that people do not leave. Other bots can be among the visits without device details and among the unclear ones, so there can be more bots than the page shows. The same visits can also be people, so there can be more people too.

### How sure Notice is

| Level | What it means |
|---|---|
| **Very sure** | The visits do something that people do not do, and Google Analytics has finished counting them. An example is one phone screen that says it is a Windows computer, a Mac and a Linux computer in the same week, always with an old browser. Only these bots can get a fix. |
| **Fairly sure** | The signs are the same kind, but something is missing: there are few visits, people use such a device too, or Google Analytics is still counting. |

An unclear group says **Maybe a bot**, **Maybe people** or **Unclear** instead.

Open a row to read the evidence. Each fact names the report it comes from. Facts under **Good to know, but no proof** did not count, and **What Notice cannot see** lists what is missing. **Technical details** holds the browsers, systems and screens.

### Why a busy day is not a bot

Many visits at once, one popular page, an old browser, the same kind of computer and a shared network are never enough to call visits a bot, not even together. Say 900 students open one page of `example.com` from Google Classroom, all on the same model of Chromebook. They came from a known place and stayed to read, so Notice counts them as people. Such days are listed under **Unusual, but people**, each with its reason.

## What you can do

### Correct Notice

You may know something that the reports do not show.

- **These are real people** is on every likely bot and every unclear group.
- **This is a bot** is on every unclear group and every busy time. On a likely bot it is in the opened row.

The numbers on this page, on **Overview** and under **People only** follow your answer at once, and Notice remembers it for this product. **Undo** in the same row takes it back. The row stays where it is until you open the page again. After that it is listed under what you said.

When the visits of a group change after your answer, Notice shows its own answer again and asks you once more. An answer changes nothing in Google Analytics. Somebody who may only view the workspace sees the answers and cannot change them.

### Read your visits without bots

On **Growth**, the **Sessions** chart has a switch. **People only** leaves the likely bots out. A line above the chart says that it is on, how many visits it leaves out, and how many visits without device details and how many unclear ones stay in. A dot above each bar still shows all visits. **All visits** turns it off.

These numbers come from Google Analytics' report about devices. That report counts more visits than the daily total, so the two do not have to match.

### Fix a bot

**Fix this** prepares a task for whoever works on the website: keep one bot out of Google Analytics. The text beside the button says which bot. The button first shows you:

- the exact rule, such as "the browser is Chrome, the system is Mac and the screen is exactly 1366 × 1366"
- who the rule could wrongly affect
- how to test it

**Create task** then opens the task form, filled in. Nothing is created until you confirm it there. **Copy the text** gives you the same task for somebody who does not use Ntasks.

| The fix does | The fix does not |
|---|---|
| stop your website from sending this bot's visits to Google Analytics, from the day the change is published | block anybody, or show anybody another page |
| leave every other visitor counted | remove visits that Google Analytics already counted |
| wait for your approval before it is published | publish anything by itself |

Sometimes a rule can keep out only a part of a bot, because on its other systems people have the same screen. The page then says how many of the visits it covers, such as **140 of its 552 visits**. The others still come.

Notice offers a fix only for a bot that it is very sure of. For any other bot the page names the bot, says how Notice knows it, and says why there is no fix. Two reasons are common:

- **Google Analytics is still counting the bot's days.** A fix can follow when it has finished, if the numbers confirm the bot. The page says which days it waits for.
- **People use the same browser, system and screen.** A rule would leave them out too, so no fix follows.

**Show people only** then opens the **Sessions** chart without the likely bots. This only changes what you see.

### See whether the fix worked

Once the task is finished, **After a fix** compares the days before and after.

| Result | What it means |
|---|---|
| **Fixed on Jun 24** | The bot is gone, or almost none of its visits are left. |
| **Still coming** | The bot still makes visits. **Fix this** is offered again. |
| **Too early to tell** | There are too few finished days since the change. It can take a week. |
| **Not known** | There is nothing from before the change to compare with, or the bot was always too small to see it leave. |

Notice takes the day from the release that names the task, and otherwise from the day the task was closed. See [Record your releases](/guides/record-your-releases).

## When there is no answer

| The page says | Why |
|---|---|
| **Nothing to check yet** | Google Analytics is not connected, or Notice has not analyzed its visits yet. Bot Detector has no other source, so there are no numbers, no chart and no line on **Overview** until then. The page links to the next step. See [Connect Google](/guides/connect-google). |
| **Too few visits to tell** | There were fewer than 100 visits. |
| **Not known yet** | No day is whole, finished and has device details yet. |
| **No bots found** | No visit shows clear signs of a bot. The sentence below says for how many visits Notice cannot tell. With a few unclear groups, it says **No clear bots found**, and with many [it opens with them](#when-many-visits-are-odd). |

## The alert

Notice raises an alert when a new bot makes a large part of a day's visits. The alert leads to this page, and both state the same days and numbers. **These are real people** closes the alert, and **Undo** opens it again while the bot is recent. See [Alerts about bots](/tower/alerts#alerts-about-bots).

## Related guides

- [Portfolio](/tower/sites): the other tabs of a product
- [Connect Google](/guides/connect-google): where the visits come from
- [Bot Detector's rules](/20-signal-panels#bot-detector): the exact limits behind each verdict
