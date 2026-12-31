# Progress

What works now, what is missing, and what changed in recent releases. Git history has the rest.

## Status

- Current release: npm package 1.0.0-rc.12 (`dist/v1.0.0-rc.12`), installed from Git. npm and PyPI
  follow 1.0.0.
- All four harness adapters are done: Claude Code, Codex, Vibe and Pi.
- Switchboard launches its sessions and tasks through them, and Relay subscribes through the Python
  client.
- Tagging 1.0.0 freezes the contract.

## Known gaps

- The Python package still says 1.0.0rc2. Decision 0001 promises one number: align it at the next
  release that touches it, at the latest 1.0.0.
- Every manifest still has `revision: 1`, although the adapters have changed behaviour since. It is
  meant to key check evidence, which no application stores yet.
- Switchboard runs no adapter checks, so it never treats a capability as `unverified`. Run the
  checks by hand after a harness update.
- A `deliver` timeout is `retryable: true` in the TypeScript client and `False` in the Python one.
- Codex's MCP servers cannot use `whoami`, and Vibe sessions have no `HARNESS_BRIDGE_SOCKET`
  (see [contracts](contracts/README.md#inside-the-session)).
- `injectContext` is missing for Codex and Vibe, `selfHost` too, and titles for Claude Code.

## Recent releases

An adapter fix reaches a session when it is next launched, because the adapter runs in the
session's own processes.

| Release | Changes |
| --- | --- |
| rc.12 | A Claude Code session at its usage limit holds deliveries until a minute after the reset, or until a turn gets an answer. Before, it stayed busy until someone typed. Without `XDG_RUNTIME_DIR`, the TypeScript registry folder ignores `TMPDIR`, as the contract says. |
| rc.11 | A Claude Code compaction during a turn keeps the session busy. Only a manual `/compact` leaves it idle. |
| rc.10 | `whoami` works on machines with many sockets, and a refusal says why the caller could not be verified. |
| rc.9 | An image pasted into Pi shows as `[Image #1]` and goes with the prompt. |
| rc.8 | The Claude Code wake message says how to load the deferred `receive_message` tool. |
| rc.7 | The Claude Code adapter reports the model and follows `/model`. |
| rc.6 | The Pi adapter uses Pi's own MCP tool names, so a tool list no longer disables a server with a `-` in its name. |
| rc.5 | Adapters run with the host's own Node instead of the first one on `PATH`. |
