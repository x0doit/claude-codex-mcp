# Privacy Policy — claude-codex-mcp

Effective date: 2026-12-21 · Author and maintainer: [Daniel Chepela (x0doit)](https://github.com/x0doit) · Source: https://github.com/x0doit/claude-codex-mcp

`claude-codex-mcp` is a local program. It runs on your computer as an MCP server started by your MCP client (Claude Code, Claude Desktop or another client). The author runs no servers for it and receives no data from it.

## What the bridge does with your data

- **Sends your requests to Codex.** When Claude calls a tool, the bridge passes the message, image prompt, attached file paths and options to the OpenAI Codex binary already installed on your computer (the Codex desktop app or the Codex CLI). Codex then sends them to OpenAI under **your own** ChatGPT/Codex account, as it does for any Codex chat. That processing is covered by [OpenAI's privacy policy](https://openai.com/policies/privacy-policy/) and the terms of your OpenAI account, not by this policy.
- **Stores chats in Codex's own chat store** (`~/.codex`), so every chat shows up in the Codex app, where you can read, archive or delete it.
- **Writes the files you ask for**: generated images, animations and previews go to the folder you name (`save_to`, `writable_dirs`) or to Codex's own `~/.codex/generated_images`.
- **Keeps a local log** (`bridge.log` next to the server, or the path in `CODEX_BRIDGE_LOG`): tool names, timings, errors and the first 300 characters of each call's arguments. It is rotated at 1 MB and never leaves your computer. Delete it at any time.

## What the bridge does not do

- No analytics, telemetry, tracking or crash reporting.
- No network connections of its own. The only process that talks to the internet is Codex, under your account.
- No accounts, no API keys, no data sold or shared with the author or anyone else.
- It does not read files you did not pass to it, except Codex's own configuration and chat store in `~/.codex`.

## Retention and deletion

Everything the bridge keeps is on your computer: the log file and the chats and pictures in your Codex folders. Delete them like any other file, or archive and delete chats in the Codex app. Data held by OpenAI is managed in your OpenAI account settings.

## Children

The bridge is a developer tool and is not directed at children.

## Changes

Changes to this policy are published in this file and noted in the [changelog](CHANGELOG.md).

## Contact

Questions or concerns: [open an issue](https://github.com/x0doit/claude-codex-mcp/issues). Author's site: https://x0do.it.
