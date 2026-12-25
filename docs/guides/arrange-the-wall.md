---
title: "Set up the TV dashboard"
description: "Choose what the TV dashboard shows, put your products in order, set a countdown, and check the result fits the screen."
---

# Set up the TV dashboard

This page shows how to choose what the TV view shows and in what order it lists your products.

The **TV dashboard**, also called the Wall, is the Tower's TV view at `/wall`: one screen that shows how every product is doing to anyone across the room. See [TV dashboard](/tower/wall) for what each widget shows. The TV view itself has no layout controls. Everything here is in **Settings** > **TV dashboard**, at `/settings/tv-dashboard`.

## Choose a layout {#start-from-a-wall-preset}

Under **Layout**, open **What the TV shows** and pick one:

| Layout | What it places |
|---|---|
| **Portfolio overview** | **Top strip**, then **Work**, **Attention ticker** and **Portfolio** on the left, beside **Revenue** and **Live feed** on the right. The TV shows this until another layout is saved |
| **Revenue and visitors** | **Top strip**, then **Revenue** over **Visitors by channel** on the left, beside **Portfolio** over **Work** on the right |
| **Health and decisions** | **Top strip**, then **Next up** across the TV, then **Product health** over **Revenue** on the left, beside **Attention ticker** over **The agents** on the right |
| **Your layout** | the layout this installation saved for itself. It is listed only when one is saved |

The choice saves as you pick it, with **Saved** and **Undo** beside the field. The line under the field names the widgets the layout places. The TV shows the new layout the next time it refreshes its data, within about a minute.

Choosing a layout changes the arrangement only. The weather, tile appearance and row backgrounds stay. **Your layout** stays in the list after you choose another one, so you can go back to it. It is the newest layout of this installation's own; older ones cannot be brought back here.

Personal views and workspace defaults never change the TV dashboard, including in the demo.

## Put your products in order

**Products** lists the same products as **Arrange** on the Portfolio page. Drag a product, or use **Move example.com up** and **Move example.com down**. The order is used everywhere: Home, Portfolio, the sidebar and the TV.

Each product's **TV** switch chooses whether it has a row on the TV, and **Work in TV Portfolio** whether that row has a Work tile. See [Where each asset shows](/tower/sites#where-each-asset-shows).

## Set a countdown

Under **Countdown**, select **Set a countdown**, then enter an emoji, a label and a date. The countdown shows in the **Top strip**.

## The weather

On a standalone installation the **Top strip** shows the current temperature, a condition icon and today's low–high band to the left of the date. It uses Fahrenheit and the approximate city of the TV's public IP address, unless the saved layout names another unit or city. Hosted workspaces and the demo show no weather.

The **Weather** switch under **Layout** turns it **On** or **Off**, with **Saved** and **Undo** beside it. It starts on. While it is off the TV asks neither service below, and it stays off whichever layout you choose.

Weather data comes from [Open-Meteo](https://open-meteo.com/), with approximate network location from [FreeIPAPI](https://freeipapi.com/). No API key is required. Open-Meteo's free service permits personal home automation and excludes commercial use. Forecasts refresh every 15 minutes while the TV view is visible. Location detection refreshes every six hours. Browser location permission is not required.

## Check the fit

The TV view has a fixed height and nobody at the TV can scroll. Look at the TV after you add a product or change the layout. If you run Notice from source, `pnpm audit:wall-fit` measures the live view at the TV's size and reports anything that does not fit, including text that overflows its box.

On a landscape laptop the TV view is scaled down. On a portrait tablet or a phone the widgets are stacked in one column.

## Verify

- **What the TV shows** names the layout you picked, with **Saved** beside it.
- The TV shows the new layout within about a minute.

## If it didn't work

- **Saved layout is invalid** above the field: the Tower cannot read the layout in the store, so the TV shows **Portfolio overview** in its place. Point at the label for the reason, then choose a layout to replace it.
- **Old layout retired, new default shown** above the field: the saved layout uses a widget the TV view no longer has, so the TV shows **Portfolio overview** in its place. Choose a layout to replace it.
- A lock beside **What the TV shows** means saves are paused. **Saves paused** at the top of Settings gives the reason.
- The TV still shows the old layout: it keeps the last one until its next refresh. See [Troubleshooting](/operate/troubleshooting).

The TV view's design is in [doc 14, Design](../14-design.md#the-wall). The fit check: https://github.com/notice-cx/NoticeOS/blob/main/scripts/README.md#auditwall-fit--does-the-wall-still-fit-the-tv.

## Next steps

- [TV dashboard](/tower/wall)
- [Settings](/tower/settings)
- [Home](/tower/home)
