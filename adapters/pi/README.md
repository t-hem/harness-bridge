# Pi adapter

Hosts the session binding **inside the Pi process** as a Pi extension. There is no wrapper: the
launch plan is `pi -e extension/index.mjs …` plus one private environment variable.

| Piece | File |
|---|---|
| Control ops (probe, prepareLaunch, prepareResume, cleanup) | `adapter` |
| Extension entry: chooses launched or self-hosted, starts the runtime, registers MCP servers | `extension/index.mjs` |
| Event mapping (pure, tested with a fake `pi`) | `extension/session.mjs` |
| Pasted images: `[Image #1]` in the prompt, the image attached on sending | `extension/images.mjs` |
| Global install for sessions nobody launched (`selfHost`) | `extension/install.mjs` |
| Delivery check: real `pi`, isolated agent dir, fake Messages API, private tmux | `checks/delivery` |

## How it maps

- **Process vs. extension instance.** Pi replaces extension instances on `/new`, `/resume`,
  `/fork` and `/reload`, but the process and its binding stay. The runtime lives on `globalThis`
  (one per process), and each instance attaches its `pi`. If the extension loads twice in one
  cycle (installed globally *and* passed with `-e`), only the first copy attaches.
- **Launched or self-hosted.** The plan sets `HB_PI_LAUNCH` (socket, session, MCP file). The
  extension reads it and **deletes it from the environment** at load, so a pi started from this
  pi's tools self-hosts instead of claiming the caller's socket. Without it, the binding is
  self-hosted (`launchedBy: "self"`, socket in the registry directory).
- **Conversations.** `session_start` gives the id. Pi writes a new session to disk only once it
  holds a user or assistant message, so a `startup`/`new` session stays pending. It is confirmed by
  the first prompt (`before_agent_start`), by a delivery being dispatched into it, or by the first
  user/assistant `message_end`. `resume` and `fork` are confirmed at once. Reasons:
  startup→`start`, new→`clear`, resume→`resume`, fork→`fork`.
- **First prompt of a new session.** After confirming, `before_agent_start` waits for
  `runtime.awaitContext()`: up to 300 ms, only while a subscriber is attached, and ending early
  at the first `injectContext`. This lets a subscriber react to `conversation.changed` in time
  for its context to reach that very turn.
- **Delivery.** The content goes in as `pi.sendMessage({customType: "harness-bridge", …},
  {triggerTurn: true, deliverAs: "followUp"})`; an interrupt uses `"steer"`. It is deferred
  while a UI prompt is open, the editor holds a draft, Pi has queued messages, or (unless it is
  an interrupt) the agent is running. A 1 s tick retries, since Pi has no event for an emptied
  editor. The custom message's `message_end` acknowledges it.
- **Turns.** `agent_start` starts a turn, with origin `delivery` when our custom message started
  the run. It ends at `agent_settled` (not `agent_end`, which retries and queued follow-ups can
  continue). A settled run whose last assistant message stopped with `error` is `turn.failed`.
- **Pasted images.** A paste that is only the absolute path of an image file (how Switchboard
  pastes a screenshot) shows as `[Image #1]`, and the prompt's `input` event attaches the image.
  Pi alone leaves the path as text.
- **Attention.** Question tools (`ask_user`, `ask_question`, `AskUserQuestion`, `question`)
  while they execute, plus extension UI prompts (`confirm` counts as approval, anything else as
  a question).
- **Titles and model.** The session name (`/name`, `session_info_changed`) is the native title.
  The model is reported as `provider/id`.
- **injectContext.** `nextTurn`/`everyTurn` go in as a hidden custom message from
  `before_agent_start`. `nextAction` is appended to the next main-agent tool result (subagent
  results, which have `parentToolCallId`, are skipped).
- **MCP.** `pi.registerMcpServer(name, {…, exposure: "direct"})` on every load, so the tools
  are `mcp__<server>__<tool>`. A SecretRef becomes `${NAME}`, which Pi expands itself, so the
  secret never lands in a file. A server of the same name in the user's `mcp.json` takes
  precedence: that is Pi's rule. With `--no-extensions` in `extraArgs`, the plan adds
  `-e builtin:mcp`, because that flag also removes Pi's built-in MCP support.
- **Flags.** `--model`, `--append-system-prompt`, `--tools` (toolPolicy: built-ins by Pi's
  names, `server.tool` → Pi's `mcp__server__tool` name, with `-` and other non-identifier
  characters as `_`), `--session <id>` to resume, the prompt as the last positional argument
  (refused if it starts with `-`). `extraArgs` may not manage the session or
  the output mode.
- **Session end.** `session_shutdown` with reason `quit` ends the binding (`exit`, no exit code:
  the caller that spawned the process has the real one).

## Self-hosted install

```sh
node adapters/pi/extension/install.mjs            # writes ~/.pi/agent/extensions/harness-bridge.js
node adapters/pi/extension/install.mjs --remove
```

The loader holds an absolute path to this adapter, so re-run it after moving the Bridge.

## Requirements and limits

- Pi 1.11.0 or later. Checked on 1.11.0.
- Exit codes and signals are not visible from inside Pi.
- `managed` mode cannot hide the user's own `mcp.json` servers; use `toolPolicy` to restrict tools.
- Not `observeInput`: Pi reports UI prompts itself, so keystrokes are not needed.
