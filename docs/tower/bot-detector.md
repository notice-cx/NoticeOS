---
title: "Bot Detector"
description: "How many visits look like people, how many look automated, and what you can do about a bot."
---

# Bot Detector

The **Bot Detector** tab on a product's page says how many of the visits in Google Analytics look like people, how many look automated, and for how many Notice cannot tell. Open it from the product's tab bar, or from the same answer at the top of the product's **Overview**.

![The Bot Detector tab of Weeknight Pantry in the synthetic demo: the share of visits that look automated, the sentence that counts every visit, the line that says whether the bot still comes, the Fix this button, the four numbers under one bar, and the visits of each day.](../images/tower-bot-detector.webp)

Notice only reads the visits. It never blocks a visitor, and it never changes your website or Google Analytics.

## What you see

### The answer

The largest line is the answer, such as **At least 4.1% of visits look automated**, and the days it covers stand above it. The sentence below counts every visit once: **25,033 of 43,484 visits look like people, at least 1,789 look automated, and Notice cannot tell for the other 16,662.**

When Notice cannot tell for more than half of the visits, the page says so at the top, such as **At least 3.2% of visits look automated, but Notice cannot tell for over half**. A small part of likely bots is not good news then.

When bots made one day stand out, the next sentence says what happened, such as **On Jun 29, one bot made 980 of that day's 2,448 visits**. The small chart beside it draws the share of likely bots on each day, in the same color as **Likely bots** in the large bar, and marks the same day. When no day stands out, it marks none and says how the days compare, such as **About the same every day: 3.1% to 6.4%**. What other bots made on a marked day is in **Visits a day** further down.

The line below says whether it is over:

| The line says | What it means |
|---|---|
| **Still coming** | The bot made visits on the newest day. The line says how many. |
| **Almost gone** | The bot still made visits on the newest day, but at most one for every 20 on its largest day. The line has both numbers, such as **3 visits on Jul 4, after 980 on Jun 29**. It has not stopped, and it can grow again. When Google Analytics lists only part of the newest day, Notice says **Still coming**. |
| **Stopped** | The bot has been away for at least three finished days, and for longer than it ever paused before. It can come back. |
| **Too early to tell if it stopped** | The bot is missing, but for too few finished days, or it has paused that long before. |
| **Not known if it still comes** | Google Analytics may still count it without listing it, or it may go on with another browser version. |

When the bot is almost gone or not on the newest day, and others are, the line adds them with their visits, such as **Another bot still comes, with 22 visits on Jul 4**.

The numbers at the top are all about the days above the answer. A bot that began earlier made more visits than they show. The sentence then says when it first came, and the opened row has all its visits.

Google Analytics needs a few days to finish counting. The page names the days that can still change, and the days that are missing or incomplete. An incomplete day is part of no percentage, and it cannot show that a bot stopped.

### The four numbers

Every visit is in one of four numbers, and the four add up to all visits. Each percentage is rounded by itself, so the four can add up to a little less or more than 100%. The one of **Likely bots** is rounded down, because it is a minimum. Under 10%, it has one decimal. When fewer than one visit in a thousand is a likely bot, it says **under 0.1%**, and when none is, it shows no percentage.

| Number | What it holds |
|---|---|
| **Look like people** | Visits without any sign of a bot. |
| **No device details** | Visits that Google Analytics counted without saying which browser, system or screen they came from. It adds rare devices together in one line, so on a busy website this number can be large. Notice has nothing to check here. |
| **Odd, but unclear** | Visits with device details where something is odd and people could still be the reason. Examples are a group of iPhones that Google Analytics counted almost without page views, and a computer with an old browser that nobody updated. Small bots are here too, and so are busy days on which almost nobody stayed and [visits from one source that read nothing](#visits-from-one-source-that-read-nothing). |
| **Likely bots** | Visits that behave like a program. An example is 980 visits in one day from a Mac with a square screen, which is rare, each to another page and almost none long enough to read it. |

### What makes a bot

Calling real people a bot is worse than missing one. So Notice says **Likely bots** only when all three are true:

1. **Nobody stays.** The visits last a few seconds and end on the page where they began.
2. **They are too many for your visitors.** On one day at least, this one device makes more visits than all visitors together who come from a known place, such as Google or a link on another website.
3. **The device does not fit.** It is one phone screen that says it is a Windows computer, an iPhone and a Mac in the same week, or a computer with a square or extremely tall screen that your other visitors do not have, and with a browser that hides its full version.

An old browser on such a screen is not enough. Some streaming programs show a website at any size that the streamer types, often with an older browser, and that browser states its full version.

A bot that makes only a few visits cannot meet the second point. Notice lists it under **Odd, but unclear**, together with people who look like it.

### When many visits are odd

On some products a large part of the visits is **Odd, but unclear**. From one visit in five, the largest line says so, such as **32% of visits look odd, and Notice cannot tell who made them**. Above half, it says **Most visits look odd**. When likely bots made even more visits, the line is about the bots.

Then do two things:

- **Read the visit numbers with care.** They can hold many more bots than the page counts, or none.
- **Look at the odd groups.** The button beside the answer leads to them, the largest first. If you know who one is, say so there. An example is the screen in your own shop, or a tool that checks your website.

One group can be so large that Notice always puts it into the largest line, however small its part of the visits is: **4,200 visits look odd, and Notice cannot tell who made them**. This happens when almost nobody in it stays and it makes more visits than all visitors together who come from a known place. Its row then starts with its size. It is still a hint and no verdict, because people can have such a device too.

One in five is where the odd visits start to decide what your totals say. Notice uses the same size for its [alert about bots](/tower/alerts#alerts-about-bots).

### Why it says "at least"

Notice counts a visit as a likely bot only on signs that people are not known to leave together. Other bots can be among the visits without device details and among the unclear ones, so there can be more bots than the page shows. The same visits can also be people, so there can be more people too.

### How sure Notice is

| Level | What it means |
|---|---|
| **Very sure** | There is one more sign, which Notice knows from no real device, and Google Analytics has finished counting. An example is an iPhone that states a browser version which no iPhone sends. Only for these bots does Notice offer a fix by itself. Your answer [can bring one for others](#fix-a-bot). |
| **Fairly sure** | It is a likely bot, but that last sign is missing: a few people could have such a device, or Google Analytics is still counting. |
| **Unclear** | Something is odd, and people could be the reason. |

### "Maybe a bot" is a hint

Beside **Unclear** the row can say **maybe a bot** or **maybe people**. This is the side that a few weak signs point to, and it is often wrong: in Notice's own tests, about one in three invented groups of real people got **maybe a bot** as well. So none of these visits is counted as a bot, and the row states both sides:

- **Could be a bot**: what is odd about the visits.
- **Could be people**: how people could leave the same signs.

You may know which one is true. [Tell Notice](#correct-notice), and the numbers follow.

### Read the evidence

Open a row to read the evidence. Each fact names the report it comes from. Facts under **Good to know, but no proof** did not count, and **What Notice cannot see** lists what is missing. **Technical details** holds the browsers, systems and screens.

### Why a busy day is not a bot

Many visits at once, one popular page, an old browser, the same kind of computer and a shared network are never enough to call visits a bot, not even together. Say 900 students open one page of `example.com` from Google Classroom, all on the same model of Chromebook. They came from a known place and stayed to read, so Notice counts them as people. Such days are listed under **Unusual, but people**, each with its reason.

When almost nobody stayed, a busy day is no proof of people either. Its row then says **Almost none of them stayed. Notice cannot tell who they were.** It stands under **Odd, but unclear** without a hint, and says how many of its visits look odd, such as **4,842 of the 5,823 look odd**. For the others, Google Analytics gave no device details.

The number in the row of a busy time counts only the visits **on top of the usual** ones, and the row says how many are usual. When some of those visits belong to a bot or another group, they are in that row and not in this one. The opened row then says so, for example: **12 more visits on top of the usual number have rows of their own. An answer here does not decide them.** So each visit is in one row at most, and your answer decides only the visits of its own row.

### Visits from one source that read nothing

A row such as **Visits from example.net that read nothing** holds the visits from one source, on all kinds of devices, when almost nobody of them stayed. It can be a program, because a program can name any source. It can also be people who tapped a link or an ad inside an app. Notice cannot tell the two apart, so this row is always **Unclear**, without a hint, until you answer. When the sources are small, one row adds them together and names the kind of place, such as **Visits from Referral that read nothing**.

Google Analytics may give no device details for a part of these visits. The row then says so, such as **No device details for 2,945 of the 8,259**. At the top of the page, that part is in **No device details** and the rest in **Odd, but unclear**.

**This is a bot** counts only for the visits that the row had when you said it: on each day at most as many as it had then. A program can open the links of a newsletter in the morning, and its readers can follow on the same day or on the next ones. So visits that come on top are unclear, and you can answer once more.

Such visits never get a fix, also not after you say **This is a bot**: they use the same devices as people, and a rule about the source would leave out the people who follow the same link.

## What you can do

### Correct Notice

You may know something that the reports do not show.

- **These are real people** is on every likely bot, every unclear group and every busy time that Notice cannot tell.
- **This is a bot** is on every unclear group and every busy time. On a likely bot it is in the opened row.

The numbers on this page, on **Overview** and under **People only** follow your answer at once, and Notice remembers it for this product. **Undo** in the same row takes it back. When one press takes back more than one answer, the button [says how many](#when-the-visits-are-in-another-row-later). The row stays where it is until you open the page again. After that it is listed under what you said.

An answer counts for the visits as you saw them. Notice can finish a new report while the page is open. When these visits are missing from it or look different there, Notice does not save the answer, says so, and shows the new report. Look at the visits again, and then answer. They look different when Notice now says something else about them, when clearly more or fewer of them stay, or when they have another browser version or open other pages. More visits alone are a reason only when there are many more: on the busiest day at least three times as many, and at least 50 more.

When the newest check for bots failed, Notice does not save an answer either, because it cannot tell whether the visits still look the same. The page then says **The last check for bots failed**. Answer again after the next check.

A row shows the visits of the days that the numbers at the top are about. When the row also has visits on other days, the line beside the buttons says how many of those your answer also counts for.

An answer changes nothing in Google Analytics. Somebody who may only view the workspace sees the answers and cannot change them.

### How long an answer holds

An answer is about what Google Analytics names in the row, and about the days on which you saw it. In a row about a device, that is the kind of device: the browser, the system, the screen and the language. In a row about a source, it is the source. In a busy time, it is the busy page, source or day. Notice keeps no profiles of visitors, so an answer is never about one person.

For visits that come on later days the two answers differ, so that real people are not counted as a bot by mistake.

| You said | It goes on | It ends |
|---|---|---|
| **These are real people** | when more of them come, when their browser is updated, and when Notice lists the same kind of device in another row within five days | when the visits of later days do what those people did not: nobody stays any more, or each visit opens a page of its own. Notice needs 50 such visits to see it |
| **This is a bot**, on a device that people do not use, such as one with a square screen, or one screen that names several systems | while the visits come without a pause of more than five days and stay about the same | when they pause longer or change |
| **This is a bot**, on any other row | not to visits that come later | with the visits that the row had: on each day at most as many as it had then |

The other rows are ordinary computers and phones, also those with an old or a hidden browser version, visits from one source, visits to many rarely visited pages, and a busy time. Real people can look just like the bot there, on the same day or a few days later. So when such a bot goes on, its row asks you again.

Visits that your answer does not cover count as unclear. Only those of a busy time stay where they were. The row says how many there are and when the first of them came, and a new answer covers them too. When the row has more sources or days than [a saved answer has room for](#what-is-saved-with-an-answer), a new answer leaves some out too. The row says how many visits these are, and when they are all that is left, it offers just **Undo**. After **This is a bot** on one of these other rows, fewer than 20 such visits are not mentioned.

When you answer about the same row again, the new answer decides the visits that the row has now. An earlier **These are real people** still decides the visits that have moved to another row since. **Undo** takes back the new answer, and the earlier one holds again for this row too. When you change your answer before Notice has checked the visits again, the new one takes the place of the earlier one. **Undo** then takes back both. An answer that you gave at an earlier check holds again, and without one the row has no answer.

When you answer about a day that Google Analytics is still counting, more visits can be added to that day later. After **This is a bot** on one of these other rows, your answer does not cover them, so the row can ask you again. After **These are real people**, and after **This is a bot** on a device that people do not use, they count as you said while they are in the same row, and the row does not ask again. So look at the row once more when the day is finished, and press **Undo** if its visits look different by then.

Two kinds of row have no device by which Notice could tell later visits apart. **These are real people** about visits to many rarely visited pages goes on only from one day to the next. About a busy time, it holds as long as that busy time lasts.

When the day before a busy time turns out to be busy too, both answers keep their days, and the row asks you about the day that was added. When two busy times that you answered differently become one row, each answer keeps its own days. The row follows your newest answer and names the older one. When two answers about one row are about the same day, only the newest counts on that day, so a day that you last called real people is never counted as a bot. People that you confirmed earlier stay people when the newest answer did not have their device, source or page.

#### When the visits are in another row later

Notice sorts the visits into rows again for each report. For example, a small source that was listed together with others grows and gets a row of its own. Or one screen names one more system, and Notice then lists all its systems in one row. Your two answers then do different things:

- **These are real people** is about the kind of device, the source or the page, in whatever row it is on the days that you saw. The visits count as people there too. The row says how many they are and when you answered, for example **You called 200 of these visits real people on Jul 4, and they count as people.** This number has only visits that you answered about. When more of the same kind came since, the row adds for example **So do 300 others that Notice cannot tell apart from them.** When your answer covers the whole other row, that row says **Counted as real people, as in your answer about another row on Jul 4.** The rest of the row counts as what Notice says about it. When that is a likely bot, Notice is at most **Fairly sure**, and there is no **Fix this**, because a rule would leave out these people too.
- **This is a bot** counts only in the row that you gave it about, on each day for at most as many visits of each kind of device, source or page as you saw there. Visits that move to another row count there as what Notice says about that row, or as people when you called the same kind of device, source or page real people in another row. So Notice can miss a bot that you know. Press **This is a bot** in the other row too.

As long as another row that you saw beside the first one keeps its name, **These are real people** never decides the visits that it had then, only what came to it since. The same holds on later days: when two rows had the same kind of device, your answer about one of them does not go on in the other one. Answer there too.

The visits of the other row can be in a row with a new name later. Or they can be in the row that you called real people, because Notice lists both as one now. Notice then does not tell them apart from the people that you confirmed. So they count as people, also when you called the other row a bot. A row with a new name says how many of its visits you called real people, or that it follows your answer about another row. The row that you called real people says for example **On the days that you saw, this row now has 60 more visits than then. They count as people too, because Notice cannot tell them apart.** It says this from 20 such visits, and only about the days that you saw when you answered. On later days all visits of the same kind in this row count as people, and the row does not say that some of them can come from the row that you called a bot. To change what the visits count as, answer about the row that has them now.

Notice works out each answer by itself, from the report and from what it saved with the answer. In a row, the newest answer that covers a visit decides it, except that visits which **This is a bot** covers without a saved device, source or page, or which came to the row later, go to an earlier **These are real people** first.

So when you answer, no visit of another row becomes a bot, and the people that you confirmed there stay people. The same holds for two busy times on different days, also when both are about the same page or source: an answer about one changes nothing in the other. It also means that **These are real people** still counts in other rows after you call its first row a bot. Press **Undo** in the other row, or answer about that row.

You can call two busy pages or days real people, and later the visits of both are in one other row. When both rows were in the report on which you answered about one of them, Notice knows that these are different visits and counts all of them as people. Otherwise both answers can be about the same visits. Notice then counts only the larger number as people, and the others are unclear until you answer about that row.

**Undo** in the other row takes your answer back everywhere. An answer about the other row itself decides all of it. **Undo** then takes back that answer first, and the row names the earlier one again.

Two or more earlier **These are real people** can decide visits of one row. When you have not answered about the row itself, one press takes back all of them, here and in every other row. The button then says how many, for example **Undo 2 answers**, and the line beside it says what they were and when you gave them. To keep one of them, give it again afterwards in the row that it was about. When these answers together cover the whole row, the row follows the newest one, and **Undo** takes back that one alone. Press it again for the next one.

#### What Notice cannot know

**The reports do not say which device opened which page, or which source a device came from.** You may have called the readers of a page real people, and in a later report some of them are in no row about that page. When the row of a likely bot has more visits on the same day than before, these can be the missing readers. Notice cannot tell. So as many visits in the bot's row count as unclear, and not as a bot, until you answer about that row. The row says for example **150 of these visits can be ones that you called real people on Jul 3.**

This works only for the visits that the bot's row has more than before. When some of the bot's own visits left that row on the same day, Notice cannot see that as many confirmed readers came in. These readers then count as a bot until you answer about that row. For example, 50 visits of the bot leave its row and 100 confirmed readers come. The row has 50 more visits than before, so 50 readers are unclear and 50 count as a bot. The same can happen in a row that you called a bot, when confirmed people with the same kind of device come into it.

It is also true of the number of visits that a row says you called real people. When some of them are in no row any more, and as many others of the same kind came on the same day, Notice takes the others for them.

**People that you confirmed can leave a row and come back.** When you call the rest of that row a bot in between, this newer answer decides the row, and the people who come back do not count as people there. They are unclear, or a bot when Notice itself calls the row a likely bot. For example, 30 of 38 confirmed visits leave a row, and you call the other 8 a bot. Later all 38 are in that row again. Then 8 count as a bot and 30 are unclear. Answer about that row again.

**A bot and real people can have the same kind of device.** A bot with the same browser, system, screen and language as people you confirmed can be counted with them. Somebody who comes within five days after a bot you confirmed, on the same unusual device and with the same behavior, can be counted with the bot.

#### What is saved with an answer

Notice saves the days, how many visits each had, and short codes for the kinds of device, the sources and the pages. It saves no names. It leaves out the code of every kind of device, source or page that had fewer than five visits, because one person can make as many. The report has no code for them either, unless another row has at least five visits of the same kind. Your answer covers those visits only while they are in the same row. When a kind that you answered about has fewer than five visits in every row later, Notice cannot tell them from other small ones. **This is a bot** then does not cover them. If you called a kind of device real people, up to four visits a day for each such kind count as unclear in the row of a likely bot, when that row can have such a device. Visits that were in that row already when you answered still count as the bot's. In another row than the one that you answered about, this ends when no such visit came for more than five days.

A saved answer has room for 2,000 characters. When a row needs more, the answer covers less, and never more. First Notice leaves out how many visits each of the smallest kinds of device, sources or pages had. **These are real people** then covers their visits only in this row, and the row says how many they are. **This is a bot** does not cover them, because nobody could tell later how many of them you saw. Only for a device that people do not use, it needs no such numbers. When that is not enough, your answer does not cover the oldest days. The row says for how many visits there was no room.

### Read your visits without bots

On **Growth**, the **Sessions** chart has a switch. **People only** leaves the likely bots out. A line above the chart says that it is on, how many visits it leaves out, and how many visits without device details and how many unclear ones stay in. A dot above each bar still shows all visits. **All visits** turns it off. Days on which Google Analytics does not list every visit by device are left out, and the line names them. The switch is not there when no day has those details.

These numbers come from Google Analytics' report about devices. That report counts more visits than the daily total, so the two do not have to match.

### Fix a bot

**Fix this** prepares a task for whoever works on the website: keep one bot out of Google Analytics. The text beside the button says which bot. The button first shows you:

- the exact rule, such as "the browser is Chrome, the system is Mac and the screen is exactly 1366 × 1366"
- who the rule could wrongly affect
- how to test it on a copy of the website, and what to block first, so that no test adds a visit to your numbers in Google Analytics or in another counter on the page

**Create task** then opens the task form, filled in. Nothing is created until you confirm it there. **Copy the text** gives you the same task for somebody who does not use Ntasks.

| The fix does | The fix does not |
|---|---|
| stop your website from sending this bot's visits to Google Analytics, from the day the change is published | block anybody, or show anybody another page |
| leave visitors who do not match the rule counted | remove visits that Google Analytics already counted |
| wait for your approval before it is published | publish anything by itself |

Sometimes a rule can keep out only a part of a bot, because on its other systems people have the same screen. The text beside the button then says how large that part is, such as **25% of its visits**. The others still come, and **After a fix** looks only at the visits that the rule matches. That is the rule as Notice would write it today. When the bot names another system after the fix, and a rule can match that one too, **Fix this** offers the wider rule. The result is then **Still coming**, or **Not known** when the report has no such visits from before the fix.

Notice offers a fix by itself only for a bot that it is very sure of. For a bot that it is less sure of, and for an unclear group, your answer **This is a bot** can bring the fix, because then you are the one who is sure. Before you create the task, read **Who it could wrongly affect**: real people with the same device are left out of Google Analytics too.

When you say **These are real people** about a bot whose task is still open, the task stays in the row, and the row tells you to close it. Close it as **Won't do**, because the finished task would leave these people out. When the rule is published already, closing the task does not take it back. The row then says so: these people count again only after somebody takes the rule out of the product.

When a likely bot has no fix, the page says why:

- **Too early for a fix.** Google Analytics is still counting the bot's days. The page names them. If the numbers hold, Notice offers a fix then.
- **The bot has no fix.** People could have the same browser, system and screen, and a rule would leave them out too, or Notice is not sure enough to offer a rule by itself, or it does not know the name of the browser or system. The opened row says which, and who a rule could leave out.

**Hide likely bots** then opens the **Sessions** chart without them. Visits that Notice cannot tell stay in. This only changes what you see.

### When a bot stops coming

When a bot has been away for at least three finished days, and for longer than it ever paused before, the line under the answer says **Stopped** and the day it was last seen. It no longer needs a fix first, so the page tells you what the visits since then look like. When many of them are odd, the button leads to those groups. **Fix this** stays in the bot's row until Notice calls the bot gone.

Notice calls a bot gone after five finished days without it, or after twice its longest pause so far. From then on, its row has no **Fix this**. The button returns when the bot does. A large bot that is gone is no longer part of the numbers at the top. It is listed under **Seen earlier**. When the numbers then hold no likely bot, the line says **An earlier bot stopped**.

### See whether the fix worked

Once the task is finished, **After a fix** compares the days before and after.

| Result | What it means |
|---|---|
| **Fixed on Jun 24** | The bot is gone, or almost none of its visits are left. |
| **Partly fixed on Jun 24** | The visits that the rule matches are gone, or almost none of them are left. Others of the same bot still come, and Notice has no rule for them. |
| **Still coming** | The bot still makes visits, or it came back after quiet weeks. **Fix this** is offered again. |
| **Too early to tell** | There are fewer than five finished days since the change, or fewer than twice the bot's longest pause. It can take a week or more. |
| **Not known** | There is nothing from before the change to compare with, or Notice cannot see whether the bot still comes. The row says why. |

Notice takes the day from the release that names the task, and otherwise from the day the task was closed as done. A task closed for another reason, such as **Won't do**, gives no day. So the task asks for its ID in the commit or the release note before the change is published. See [Record your releases](/guides/record-your-releases).

## When there is no answer

| The page says | Why |
|---|---|
| **Nothing to check yet** | Google Analytics is not connected, or Notice has not analyzed its visits yet. Bot Detector has no other source, so there are no numbers, no chart and no line on **Overview** until then. The page links to the next step. See [Connect Google](/guides/connect-google). |
| **The last check for bots failed** | Bot Detector stopped with an error. This says nothing about bots: there can be some or none. **Overview** says so too, and open alerts stay open. Notice tries again with the next analysis. |
| **Too few visits to tell** | There were fewer than 100 visits. |
| **Not known yet** | No day is whole, finished and has device details yet. |
| **No bots found** | No visit shows clear signs of a bot. The sentence below says for how many visits Notice cannot tell. With a few unclear groups, it says **No clear bots found**, and with many [it opens with them](#when-many-visits-are-odd). When Notice cannot tell for more than half, the line itself adds **but Notice cannot tell for over half of the visits**. |

## The alert

Notice raises an alert when a new bot makes a large part of a day's visits. The alert leads to this page, and both state the same days and numbers. **These are real people** closes the alert. **Undo** opens it again when the bot was last large at most five days ago. See [Alerts about bots](/tower/alerts#alerts-about-bots).

## Related guides

- [Portfolio](/tower/sites): the other tabs of a product
- [Connect Google](/guides/connect-google): where the visits come from
- [Bot Detector's rules](/20-signal-panels#bot-detector): the exact limits behind each verdict
