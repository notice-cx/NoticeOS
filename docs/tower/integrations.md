---
title: "Integrations"
description: "What you are connected with, whether each connection works, and where to connect something new."
---

# Integrations

An **integration** is your account with a provider, such as Google or an ad network, connected so Notice can collect from it, usually once for every asset it covers. Credentials are entered here, encrypted in the store, and never written in a file. An asset's own **Data sources** tab shows the same connections for that one asset.

The Integrations page shows what you are connected with, and what else you can connect.

## What you see

The page starts with the number of connected services. If a connection is failing or overdue, the page leads with the problem and puts the service at the top of its group.

The catalog groups integrations by what they provide. **Traffic & search** includes Google, Bing Webmaster Tools, DataForSEO, PostHog and Microsoft Clarity. **Revenue** includes AdSense, Mediavine and Stripe. Mercury is in **Banking**. Google Calendar and Discord are in **Coordination**. The remaining integrations are in **Other**.

Search by name, category or what you want to measure. Use **Needs attention** (**Issues** on small screens) to show only connections with a problem. The summary always covers the whole workspace.

An available provider lists what it offers next to **Connect**. Existing connections show their status. Some providers open a separate page with **All integrations** to go back.

A banner at the top names anything that blocks connecting on this installation, with the one command that fixes it. The connect panel does not repeat it.

**Integrations** and **System health** are next to each other in the sidebar, and separate on purpose. Integrations is where you make and change a connection, from the credential store. System health shows what each source is producing, from the collectors' own evidence, grouped by where a failure comes from: this machine's network, a provider, or an asset's own setup.

## What you can do

The button is the row's only control:

- **Connect**, when nothing is connected, opens the connect panel: paste the credential, select **Connect**, tick the assets, select **Start collecting**.
- **Reconnect**, when the key is failing, opens the key field again.
- **Manage** opens the connection and its available settings. Edit Google and PostHog **Product mappings** here, assign Mediavine assets or map Stripe products. **Collection schedule** shows when collection runs. On a customer server, **Not running on this server** under a schedule means that the job does not run yet: the server's administrator has not turned the source on, or the connection has nothing to collect. **Replace API key** tests a key before saving it. **Disconnect** shows what stops before deleting the credential.
- **Sale record tokens**, on the **Tempo MPP** page of a customer server, holds the token each product accepts when Notice asks it to confirm a sale. **Save token** adds or replaces one, and **Remove** deletes it.
- **Import from this machine**, on a card marked **Legacy env**, moves the whole secrets file into the store.

## States and labels

The statuses are the same on every screen: **Not connected**, **Not checked**, **Key accepted**, **Signed in**, **URL accepted**, **Collecting**, **Working**, **Reconnecting**, **Overdue**, **Failing**, **Not using**, **Unknown**. Every status is explained in [Connect data sources](/guides/connect-data-sources).

- Small chips beside a status count assets failing or reports missing.
- **Expires in 7d** or **Key expired** appears when a credential has a recorded expiry.
- **Unknown** means the monitoring read is older than ninety seconds or failed, so the page does not mark a connection as working or failing.
- **Not checked** means a saved credential nobody has tested. A green status requires a stored successful attempt; the page never shows green before one exists.
- **Legacy env** marks a provider whose credential still comes from the environment file.

## Related guides

- [Connect data sources](/guides/connect-data-sources)
- [Connect Google](/guides/connect-google)
- [Secrets and credentials](/operate/secrets-and-credentials)
- Every provider, what it provides, and how its test behaves, in [doc 11, Integrations & economics](../11-integrations.md)
