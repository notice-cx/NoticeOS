---
layout: home
title: Notice documentation
description: Install the self-hosted Notice Product Harness, connect your products and agents, and check the results of a release.

hero:
  name: Notice
  text: Product Harness
  tagline: Connect your products and AI agents. See what needs your decision and check whether a change helped.
  image:
    light: /notice-mark.svg
    dark: /notice-mark-light.svg
    alt: The Notice mark
  actions:
    - theme: brand
      text: Install in five minutes
      link: /start/quickstart
    - theme: alt
      text: What is Notice?
      link: /start/what-is-noticeos
    - theme: alt
      text: GitHub
      link: https://github.com/notice-cx/NoticeOS

features:
  - title: Decide what's next
    details: Start on Home to see the most urgent problem or decision across your products.
    link: /tower/home
    linkText: Home
  - title: See what makes money
    details: Compare revenue and costs for each product. See which dates the figures cover.
    link: /tower/financials
    linkText: Money
  - title: Keep work moving
    details: Connect Ntasks to share tasks, decisions and evidence with your agents.
    link: /tower/tasks
    linkText: Tasks
  - title: Check the result
    details: Choose a target and a date for a follow-up check. Compare the result with what you expected.
    link: /concepts/attribution-and-measurement
    linkText: Attribution
---

## How Notice works {#how-noticeos-works}

![Notice collects reports in Postgres and displays them in the Tower and Wall. Agents read reports through Notice and work on tasks through a separate Ntasks connection.](./images/noticeos-how-it-works.svg)

Every reading is stored by asset and by day. A day a source has not reported stays unknown and is never counted as zero. [How Notice works](/concepts/how-noticeos-thinks) describes the loop that uses these readings.
