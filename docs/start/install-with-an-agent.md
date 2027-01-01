---
title: "Install with an agent"
description: "Paste one prompt into Claude Code, Codex or Gemini CLI; the agent sets up Notice with Docker and connects itself to it."
---

# Install with an agent

An AI coding agent, such as Claude Code, Codex CLI or Gemini CLI, can set up Notice on this machine by following this page. Paste this prompt into the agent:

```text
Install Notice for me by following https://docs.notice.cx/start/install-with-an-agent
```

The rest of this page is written for that agent. The agent runs the commands. The person adds products and connects data sources in the browser, since those steps use their own accounts.

## Check Docker

```sh
docker info --format '{{.ServerVersion}}'
```

It prints a version when Docker is running and this account can use it. When it fails, ask the person to start Docker Desktop or Docker Engine, or to install it. Notice runs on `linux/amd64` and `linux/arm64`.

## Check for an installation

```sh
ls -d ~/notice ~/noticeos
```

When one of the folders exists, Notice is probably installed already. Run `~/notice/notice status`, or `~/noticeos/noticeos status` when the folder is `~/noticeos`, show the person the result and skip to [Connect the agent](#connect-the-agent). Set up a second installation only when the person asks for one: it needs its own folder and Compose project, given after `setup` as `--dir ~/notice-2 --project notice-2`. It takes the next free port unless `--tower-port <n>` names one.

## Set up Notice

```sh
docker run --rm ghcr.io/notice-cx/notice:main launcher | sh -s -- setup
```

Setup fetches the image, makes the folder `~/notice` with its own secrets, applies the database schema and starts Postgres, the app and its backup worker. Its last lines give Notice's address, such as `http://127.0.0.1:5173/`. When port 5173 is taken, setup uses the next free port and prints that one.

When setup stops before making anything, its message names the folder, container or volume in the way. When it stops after it started, it lists what it made, and a new attempt needs another `--dir` and `--project`. [If it didn't work](/start/install-with-docker#if-it-didn-t-work) covers each case.

Notice has no login on this kind of installation and listens only on `127.0.0.1`. Leave it that way unless the person asks to [open it to their network](/start/run-with-docker#open-the-tower-to-your-network).

## Check the installation

```sh
~/notice/notice status
```

With `--dir`, run the `notice` launcher in that folder instead; setup prints its path. `postgres`, `backup` and `noticeos` are running and healthy, and the database line reads `database: has every migration this code carries`. Notice's address answers HTTP 200. The page builds **Home** in the browser, where it shows **Add your first product**.

## Connect the agent

Register Notice's MCP endpoint, `/api/mcp` at Notice's address, with the port setup printed. For Claude Code:

```sh
claude mcp add --scope user --transport http notice http://127.0.0.1:5173/api/mcp --header 'X-NoticeOS-Actor: claude'
```

For a second installation, use another server name, such as `notice-2`, so the first installation's entry stays. Another client registers the same address, with the header `X-NoticeOS-Actor` set to the agent's name ([Connect an agent](/guides/connect-an-agent)). Run the registration yourself: `~/notice/notice mcp` starts the server over standard input when no terminal is attached, and waits there.

A new session loads the server: its `list_workspaces` tool returns the installation's one workspace.

## Hand over to the person

Give the person Notice's address and ask them to:

1. On **Home**, select **Add your first product**, type its domain and select **Add product**.
2. On the product's **Data sources** tab, select **Connect** on a source, paste what the provider issued, select **Connect**, then select **Start collecting**. For Google, they sign in with their Google account instead of pasting a key.
3. Open the product's **Overview** to see its first readings.

[Add your first product](/guides/add-your-first-site) describes each step. To keep tasks with the agents' work, connect Ntasks next: [Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks).
