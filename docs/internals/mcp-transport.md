# Local MCP transport

The [transport qualifier](../../probes/transport.mjs) defaults to stdio MCP over
an owner-only Unix socket using a [token-free forwarder](../../probes/socket-forwarder.mjs).
On Agy CLI 1.5.25, retiring HTTP workers reconnected to their old endpoint during
hard shutdown, even though resumed sessions used the replacement endpoint. HTTP
therefore failed the zero-stale-dials lifecycle gate; the private-socket route
passed two descriptor rotations and immediate crash/restart without those dials.

Keep the HTTP comparison available for retesting a later runtime. Do not switch
the default based only on a successful tool call after resume: shutdown traffic
and process ownership are part of the contract. This transport result does not
establish native permission-rule enforcement or background-completion routing.
