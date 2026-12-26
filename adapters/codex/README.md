# Codex CLI adapter

Launches the Codex TUI with `--remote` against its own `codex app-server`, through
`wrapper/bind`. The wrapper relays the TUI's JSON-RPC connection (a WebSocket on a private Unix
socket in the state directory) and hosts the session binding, so it sees the TUI's traffic and
can start delivery turns on the same app-server.

| Capability | How |
| --- | --- |
| observe | The thread the TUI selects (`thread/start`, `thread/resume`, `thread/fork` replies) is the conversation: `start` for the first, then `clear`, `resume` or `fork`. Ephemeral threads are ignored. Titles come from the thread name and `thread/name/updated`. |
| attention | Approval and user-input server requests, until answered, resolved or their turn ends. |
| deliver | `turn/start` on the selected thread with `clientUserMessageId` set to the delivery id, acknowledged by the `userMessage` item with that client id. |
| deliver.interrupt | `turn/steer` into the active turn. |
| mcp | `-c mcp_servers.NAME={...}` overrides. A header SecretRef becomes `env_http_headers`; a stdio env SecretRef must name the same variable (`env_vars`). |
| instructions | `-c developer_instructions=...` |
| resume | `codex ... resume ID` |

Config overrides (`-c`, `--profile`) reach both the TUI and the app-server. `extraArgs` may not
contain subcommands or `--remote`/`--cd`; the adapter manages them.

Codex creates a thread at startup, before anything is typed, and reports it as the conversation
at once. Such a thread cannot be resumed until it holds a turn.

The TUI's composer is invisible over the protocol, so a delivery does not wait for an operator's
unsent draft; the draft stays in the composer while the delivered turn runs.

MCP servers and shell commands are started by the app-server, which is not a child of the TUI. They
do not inherit `HARNESS_BRIDGE_SOCKET`, and `whoami` answers them `forbidden`.

Needs Codex 0.174.0 or later. Checked on 0.180.0. The delivery check runs the installed codex in a private tmux server against a local stand-in
for the Responses API (`fakeOpenAI` in `harness-bridge/checkkit`), with an isolated `CODEX_HOME`.
