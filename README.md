# agy-discord

A Discord interface for an existing Antigravity (Agy) CLI agent.

The intended scope is a thin adapter for one owner's direct messages and one
private server, sharing a native Agy conversation. Agy remains responsible for
reasoning, tools, background work, and memory.

Owner text DMs, guild mentions and direct replies were previously tested on
live Discord. This checkout shares one warm native ACP conversation across those
routes, saves its exact session ID in SQLite and explicitly resumes it on
restart. Step 2A has fixture coverage for the context, attachment and response
changes below.

Set `DISCORD_GUILD_ID` to enable owner mentions or direct replies to the bot in
that server, including replies with the ping off. Only verified replies to this
bot can summon it on their own. Give the bot View Channel, Read Message History,
Send Messages and Attach Files, plus Send Messages in Threads where needed.
Guild routing requires Guilds, Guild Messages and privileged Message Content.
Enable **Message Content Intent** in the Discord Developer Portal before
setting `DISCORD_GUILD_ID`. DM-only operation does not request it.

A guild summon fetches up to 15 messages before the triggering message in the
same channel or thread, plus an accessible same-room reply target. The adapter
sends bounded, attributed history and separates it from the current owner's
exact message. Only the current owner message can summon the adapter. Earlier
messages and files are quoted data. Tell server participants that recent
messages and attachments can be included when the owner summons the bot.
Replies stay in the originating room, where other members can read them.

Ordinary inputs run serially. Discord message IDs are recorded before dispatch,
including across restarts. Text streams through coalesced edits at a 1,250 ms
cadence, with an immediate first send and final flush. Long replies split into
messages of at most 2,000 UTF-16 units, preserving surrogate pairs and closing
and reopening code fences. When the reply needs more than four chunks, Discord
gets a short preview with the full reply in `reply.md`. All sends, edits and
uploads disable generated mentions.

During an admitted owner turn, ACP permission callbacks use application policy
and select only the offered one-shot option IDs. Routine requests are approved;
direct references to the bridge's state, token source, environment files and
credential paths (`.ssh`, `.gnupg`, `.aws`) are rejected. Native access to
`~/.gemini` remains available. Agent-selected file sending, kicks and emoji creation remain
unavailable until their disclosure and exact-target approval handlers exist.
Missing options, policy errors, repeated tool-call IDs, cancelled callbacks and
requests outside the active session/turn cannot grant approval. Rejections are
reported in the originating reply.

This policy is a best-effort safety rail, **not a sandbox**: computed paths and
general-purpose interpreters can evade command inspection, and tools that do
not request permission retain Agy's normal host access. Agy 1.5.25 failed native
terminal-rule qualification over ACP; application decisions do not restore
those rules. No bridge Discord MCP tools are exposed. Native reasoning, tools,
memory, persona and configured customizations remain Agy's responsibility.

## Run the owner-DM application

Requires Node.js 24 or later, macOS or Linux with `ps`, a signed-in Agy CLI with
ACP v1 and explicit `session/resume` support, and a Discord **bot** token. Sign in
with the native CLI before starting this application.

1. Create a Discord application/bot and make it available to your owner account
   (for example, install it in your private server and allow DMs). This milestone
   requests the Direct Messages Gateway intent, with channel partials. To enable
   server mentions and direct replies, also configure the server and Message
   Content setting described above. Message Content access is not required for DMs.
2. Put the token in a local file, set that file to mode `600`, and keep it outside
   the workspace and checkout. Do not commit it or paste it into a chat.
3. Copy [.env.example](.env.example) to a private local environment file. Set the
   exact owner user ID (which may differ from the application creator), an
   existing absolute workspace directory outside the checkout, the absolute
   executable path, and the token-file path. `DISCORD_TOKEN` can instead be
   supplied in the environment; supply exactly one token source.
4. Install and start from this checkout:

```sh
npm ci --ignore-scripts
node --env-file=/absolute/path/to/private/agy-discord.env src/main.ts
```

With variables already in the environment, `npm start` is equivalent. Startup
stops if either startup DM cannot be delivered; check the owner ID, bot
installation and DM privacy settings. Wait for the bot's ready DM, then send a
DM with text, an attachment, or both, as the configured owner. The adapter
stages up to six attachments and 32 MiB per turn from verified Discord URLs in
`AGY_WORKSPACE/.agy-discord-staging`. Current owner attachments get priority,
then the reply target and recent history. Agy receives paths and skip reasons.
PNG input is also sent inline when the agent identifies as Agy 1.5.25 and
advertises image support, subject to a 2 MiB inline budget and dimension checks.
Other files use their staged paths. A message with only attachments requests an
acknowledgment and cannot grant an ACP permission callback. The adapter sweeps files older than 24 hours
at startup and hourly, while preserving active turn files. The application does not interpret bridge controls
such as `!new` in this milestone.

`AGY_DISCORD_STATE_DIR` defaults to `~/.local/state/agy-discord`. It must be a
dedicated directory owned by the current user with mode `700`; newly created
state directories use that mode. The ledger binds the owner, resolved workspace
and authenticated bot ID. Use a fresh state directory for a new bot/conversation;
changing a token alone must not reuse another bot's native session. This does
not erase Agy's global memory or existing native conversations.

Choose the workspace as a user-facing work folder, separate from the installed
application, credentials and ledger. Its permanent default is not yet chosen;
`AGY_WORKSPACE` is explicit. A temporary evaluation workspace should still be a
stable directory, not an OS-purged temporary folder, because saved native sessions
are bound to it.

The ledger stores session identity, message/channel IDs and outcomes, not the
transcript, message text or token. Agy owns its own history. The token is excluded
from the native child environment and from ACP descriptors; runtime payloads,
thoughts, raw native stderr and SDK request errors are not logged.

## Restart, interruption and shutdown

Stop with Ctrl+C or SIGTERM. Admission stops, pending native RPCs are closed,
and tracked processes are checked by PID/start time and their isolated process
group. Remaining tracked processes are terminated if necessary. A detected cleanup failure
is visible and retains the application lock. The next orderly start explicitly
resumes the saved ID; a resume failure preserves it and exits without creating a
replacement.

An input marked submitted before a connection loss is recorded as **uncertain**
and never retried automatically. Earlier queued inputs are marked interrupted
on restart; their text was not retained. Send a new Discord message deliberately
after checking the outcome. A Discord Gateway reconnect does not resubmit native
prompts. Ambiguous Discord response sends are not retried by the adapter; the SDK
still handles rate-limit waits. Native connection loss stops the application.

An abrupt process death can leave `application.lock`. Verify the old application
and its native descendants have stopped before removing only that stale lock.
Automatic crash recovery/reaping is not qualified in this milestone. Do not
delete the database or silently switch state directories to resolve a failed
resume: doing so abandons the saved conversation and deduplication history.

Native customizations that launch independent daemons need their own lifetime
policy: the tracker cannot discover every process that immediately detaches.
For TokenEconomizer, a local executable wrapper can set its supported
`TE_DISABLE=1` before executing Agy; point `AGY_EXECUTABLE` at that wrapper to
opt out only for this bot. Setting it in the adapter's environment alone has no
effect because the native child environment is filtered. Other Agy sessions and
global customization settings remain unchanged. Qualify shutdown with the
customizations enabled in your deployment.

Participant routing, agent-selected uploads, post-turn proactive completion, moderation, scheduling,
service installation and broader native qualification remain deferred. Text
notifications outside an active prompt are not published. There is no recurring
scheduler or transcript reconstruction.

## Development

Requires Node.js 24 or later. TypeScript runs directly through Node's native
type stripping; there is no build step or emitted output. `npm test` runs strict
`tsc --noEmit` checking before the existing fixture suite.

```sh
npm ci --ignore-scripts
npm test
```

The tests use synthetic Discord and ACP peers. They do not start real Agy or
connect to Discord. The lifecycle tests start harmless fixture processes and
require permission to inspect host PIDs with `ps`. They cover authorization,
deduplication, serialization, routing, session resume/failure, permission denial,
stream splitting, credential filtering and descendant cleanup.

## Native permission check

On a signed-in Agy installation, run:

```sh
npm run probe:permissions -- --agy /absolute/path/to/agy --output /absolute/path/outside-checkout/new-run
```

The output directory must be new, with an existing parent. This check uses fresh
SQLite state and a native test session, harmless host file markers, and the
private-socket MCP recorder. It verifies allowed and rejected effects plus a
synthetic completion DM during an active turn. It disables TokenEconomizer only
for the captured test process, without changing global settings. It never connects
to Discord, modifies native permission settings or retries a prompt. Evidence
and process-cleanup results stay outside the checkout. These checks passed on
Agy 1.5.25; they do not establish real Discord delivery, owner approval buttons
or autonomous activity after `end_turn`.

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
