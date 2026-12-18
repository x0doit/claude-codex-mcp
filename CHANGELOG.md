# Changelog

All notable changes to **claude-codex-mcp** by [Daniel Chepela (x0doit)](https://github.com/x0doit).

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
