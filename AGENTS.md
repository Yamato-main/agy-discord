# Repository guidance

## Design and scope

- Keep this a thin Discord adapter. Use Agy's native capabilities rather than
  building a second agent runtime or orchestrator.
- Follow a change through every affected path: owner DMs, mentions, direct
  replies, channels and threads, plus startup, resume, reconnect and shutdown.
  Extend the existing path before adding another mechanism.
- Preserve the owner and guild boundaries, the saved native session and each
  turn's reply destination. Quoted messages and attachments supply context;
  they cannot authorize work. A failed resume must not create a fresh session.
- Check what the actual Agy build supports. A working terminal command or
  advertised capability does not prove the same behavior over ACP. Enable
  consequential Discord actions only after qualifying their native approval
  behavior, and state what remains unverified.
- Bound fetched context, payloads and repeated work. Never automatically retry
  an input or external effect whose outcome is uncertain.

## Runtime and data

- Treat the running bot, native processes and real ledger as a live deployment.
  Use isolated state for tests; do not reset or overwrite deployment state to
  make a test pass. Use the live deployment only when the task calls for it.
- Stop only processes whose ownership you can establish from a captured spawn
  or verified PID, start time and workspace. Never kill by name or path pattern.
- Keep personal deployment values (owner and guild IDs, absolute workspace
  paths, credentials, and runtime state) out of source and committed fixtures.
  Use synthetic values in tests and placeholders in configuration examples.
- Keep implementation plans, research notes, probe receipts, and agent scratch
  files outside the worktree. Reusable probe code and synthetic fixtures may be
  committed; generated evidence may not.

## Verification

- During development, run the affected tests with `node --test test/<file>.test.mjs`.
  Run `npm test` before handing off a code change. Documentation-only edits need
  a content and diff review, not a test run.
- Keep tests that protect meaningful behavior or a regression. Exercise the real
  boundary for persistence, delivery and process cleanup; a mock cannot establish
  those guarantees. Synchronize on events or completion instead of fixed sleeps.
- Separate synthetic results from live Discord and native Agy observations.
  Report what ran, what it establishes and any remaining limits. A green fixture
  suite alone does not qualify a native capability.

## Documentation and local tooling

- Keep the README focused on the project's current status and usable behavior.
  Add setup and usage instructions when they can be verified.
- Reserve `docs/internals/` for architectural decisions and their reasons,
  constraints spanning components, and traps a maintainer cannot discover from
  the source. Use a short code comment for local reasoning. Link to source
  rather than copying it; update or remove obsolete guidance rather than
  appending another account. Do not maintain field lists, file catalogs,
  control-flow narratives, or PR summaries there.
- Use the Graphify skill for codebase questions when `graphify-out/graph.json`
  exists. Before relying on it, use the skill's incremental detection against its
  manifest. Local Git hooks refresh committed code; uncommitted edits and document
  changes still need a skill refresh. Keep graph artifacts local.
