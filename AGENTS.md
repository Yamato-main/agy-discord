# Repository guidance

- Keep this a thin Discord adapter. Use Agy's native capabilities rather than
  building a second agent runtime or orchestrator.
- Keep personal deployment values (owner and guild IDs, absolute workspace
  paths, credentials, and runtime state) out of source and committed fixtures.
  Use synthetic values in tests and placeholders in configuration examples.
- Keep implementation plans, research notes, probe receipts, and agent scratch
  files outside the worktree. Reusable probe code and synthetic fixtures may be
  committed; generated evidence may not.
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
