# Changelog

All notable changes to **claude-codex-mcp** by [Daniel Chepela (x0doit)](https://github.com/x0doit).

## 1.3.1 — 2026-12-21

- Plugin: removed the root `.mcp.json`. Claude Code loads it automatically, so installing the plugin started a second copy of the server through `npx`.

## 1.3.0 — 2026-12-21

- **Claude Code plugin.** The repository is now also a plugin marketplace: `/plugin install codex-bridge --marketplace x0doit/claude-codex-mcp`. Same server, same tools.
- [Privacy policy](PRIVACY.md): what the bridge sends to Codex, what it keeps on your computer, no telemetry. Linked from the README, the .mcpb manifest (`privacy_policies`) and the plugin manifest.
- README: Privacy and Support sections.

## 1.2.2 — 2026-12-20

- All 7 tools declare MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).
- Clearer tool descriptions: what each tool returns, when to use another one, what happens when nothing is running, and that `save_to` overwrites an existing file.
- Fixed hints in results that called the tools `codex_wait`, `codex_read` and `codex_stop` instead of `wait`, `read` and `stop`.

## 1.2.1 — 2026-12-20

- Server instructions now describe the tools neutrally: they no longer tell the client to call the server without being asked.
- Server instructions now say that turns past the weekly plan limit can spend paid Codex credits, instead of saying that cost does not count.
- Removed the "star the repo" note from tool results, together with `CODEX_BRIDGE_NO_STAR_TIP` and the `.star-tip-shown` marker file.

## 1.2.0 — 2026-12-18

- **macOS and Linux support.** The bridge finds the Codex binary inside `Codex.app` on macOS and the desktop app's binary on Linux, talks to the app over its Unix socket, and falls back to the Codex CLI on `PATH` when there is no desktop app.
- Smoke test on Windows, macOS and Linux in CI on every push.
- One-time note after the first successful `image` or `send`, asking the user to star the repo (opt out with `CODEX_BRIDGE_NO_STAR_TIP=1`).
- README: install steps for AI agents.

## 1.1.0 — 2026-12-18
First public release.

- 7 MCP tools: `image`, `send`, `wait`, `read`, `chats`, `archive`, `stop`.
- `image`: checked mode (Codex inspects the result and regenerates only on a real fault), transparency verification, alpha clean-up, trim, checkerboard preview.
- Live sync with the Codex desktop app: chats appear in its sidebar; messages to an open chat are sent through the app.
- Long-running calls report MCP progress notifications; `wait` resumes a call that outlived its timeout.
- Zero dependencies, Node.js ≥ 18.
- Apache-2.0 license with a NOTICE file: forks and copies must credit the author and link the original repository.
