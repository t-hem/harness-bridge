# Mistral Vibe adapter

Vibe's Rust TUI runs the app-server command its Python launcher gives it. A launch runs
`wrapper/launch`, which runs `wrapper/launch.py` with the installed launcher's Python (from the
`vibe` script's shebang; `vibe-app-server` must sit beside it). That sets the app-server command
to `wrapper/relay.mjs`, which starts the real `vibe-app-server`, relays JSON lines between it and
the TUI, and hosts the session binding. The TUI is the relay's parent and the binding's harness.

| Capability | How |
| --- | --- |
| observe | The session the TUI opens (`session/start`, `resume`, `continue`, `fork`, `history/clear` replies) is the conversation. Titles and the model come from `session/updated` patches. |
| attention | Callback history entries (`approval`, `user_input`) while open. |
| deliver | `session/turn/enqueue` with the delivery id as entry id, acknowledged by the user history entry with that id. |
| mcp | `VIBE_MCP_SERVERS` in the plan's environment (Vibe's environment config layer), which replaces the configured MCP servers for that session. One header per server may come from the environment (`api_key_env` with format `{token}`). |
| resume | `--resume ID`. `--model` is passed for new sessions only, because Vibe refuses it with `--resume`. |

Not offered: `instructions` (Vibe takes a system prompt file only in headless mode) and
`deliver.interrupt`.

Vibe writes read-only plugin package directories under `VIBE_HOME`; the delivery check restores
write permission on its workdir before returning so callers can remove it.

The known startup defect where Vibe starts with terminal-identification text typed into its
prompt under tmux (Switchboard `known_defects.md`) is unrelated to this adapter.

The TUI starts the relay, so the relay cannot set the TUI's environment: `HARNESS_BRIDGE_SOCKET` is
not available inside a Vibe session. Set `HB_VIBE_TRACE=FILE` to append every relayed frame to a
file. It holds conversation content, so use it for debugging only.

Needs Vibe 3.2.1 or later. Checked on 3.2.9. The delivery check runs the installed vibe in a private tmux server against a local stand-in for
Chat Completions (`fakeOpenAI` in `harness-bridge/checkkit`), with an isolated `VIBE_HOME`.
