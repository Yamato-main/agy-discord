# agy-discord

A Discord interface for an existing Antigravity (Agy) CLI agent.

The intended scope is a thin adapter for one owner's direct messages and one
private server, sharing a native Agy conversation. Agy remains responsible for
reasoning, tools, background work, memory, and permissions.

**Status: native runtime validation in progress.** The repository contains an ACP
probe client and synthetic MCP recorder fixtures. There is no runnable Discord
bridge yet; installation and usage instructions will follow working functionality.

## Development

Requires Node.js 22 or later.

```sh
npm ci --ignore-scripts
npm test
```

The tests use synthetic actions. They do not start Agy or connect to Discord.

## Live transport check

On macOS with a signed-in Agy CLI, run:

```sh
npm run probe:transport -- --transport stdio --agy /absolute/path/to/agy --output /absolute/path/outside-checkout/new-run
```

The output directory must be new, with an existing parent. The check creates two
native test sessions and sends three small Gemini 4 Hydrogen prompts at Low
effort. It rotates the local MCP endpoint twice, checks orderly shutdown, and
kills its own test client to check immediate restart. It records session IDs,
synthetic effects, and process ownership outside the checkout. It does not connect
to Discord or change normal Agy settings. A failure retains its evidence and
exits nonzero; no uncertain prompt is retried. The stdio route uses a token-free
forwarder over a private Unix socket. Use `--transport http` to exercise the
authenticated loopback HTTP alternative against the same checks.

## Local code graph

Graphify is optional development tooling. Initialize the graph with the Graphify
skill, then enable automatic updates for each clone:

```sh
graphify hook install
graphify hook status
```

Query it with `graphify query "your codebase question"`. Generated files live in
the ignored `graphify-out/` directory. Hooks refresh committed code without model
calls; refresh document changes with the Graphify skill. Agent freshness guidance
is in [AGENTS.md](AGENTS.md).
