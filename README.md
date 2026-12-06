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
