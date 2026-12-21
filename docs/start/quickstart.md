---
title: "Install in five minutes"
description: "Go from a machine with Docker to the first number on an asset's Overview, with one command and no checkout."
---

# Install in five minutes

Use Docker to run Notice on your machine, connect a product and see its first report.

In your browser, add a website or app and connect a **data source** such as Google Analytics. Its first figures appear on the product's **Overview** tab. See the [Glossary](/concepts/glossary) for other terms.

## Before you begin

You need one thing on the machine:

- Docker: Docker Desktop or Docker Engine, running

To work on Notice itself or build its image yourself, [install from source](/start/install-from-source) instead.

## Install with your agent

Paste this prompt into Claude Code, Codex or Gemini CLI. The agent follows [Install with an agent](/start/install-with-an-agent): it sets up Notice, connects itself to it and hands you the steps that need your accounts.

```text
Install Notice for me by following https://docs.notice.cx/start/install-with-an-agent
```

To run the steps yourself, continue below.

## Steps

1. Set up the installation, then open **http://127.0.0.1:5173/**:

   ```sh
   docker run --rm ghcr.io/notice-cx/noticeos:main launcher | sh -s -- setup
   ```

2. On **Home**, select **Add your first product**. In the **Add a product** dialog, type the domain in the **Domain** field and select **Add product**. The new product's **Data sources** tab opens.
3. On the **Data sources** tab, select **Connect** on a source, paste what the provider issued, select **Connect**, then select **Start collecting**. For Google, you sign in with your Google account instead of pasting a key.
4. Open **Overview** to check for data.

Setup puts the installation in `~/noticeos`; `~/noticeos/noticeos status` shows its state. [Install with Docker](/start/install-with-docker) covers the options, the daily commands and updates.

## Verify

- **Home** shows setup progress until the first measurement arrives.
- On the **Data sources** tab, the source's row changes from **Collecting** to **Working** when its first result arrives.
- The product's **Overview** shows the first readings.

## Next steps

- [Add your first product](/guides/add-your-first-site), the full guide
- [Connect data sources](/guides/connect-data-sources)
- [Connect Google](/guides/connect-google)
