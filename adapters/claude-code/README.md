# Claude Code adapter

| Part | File |
| --- | --- |
| Control entry | `adapter` |
| Binding host: runs `claude` as its child, which owns the terminal directly | `wrapper/bind` |
| Hook-event translation and wake delivery | `lib/session.mjs` |
| Hook command for every event, plus the `--listen` asyncRewake listener | `hooks/hook.mjs` |
| stdio MCP server with one tool, `receive_message` | `mcp/server.mjs` |
| Delivery check: real `claude`, fake Messages API, private tmux | `checks/delivery` |
| Self-hosted check: real `claude` with only the plugin, no launcher | `checks/self-hosted` |
| Plugin generator for sessions nobody launched through the Bridge | `plugin/install.mjs` |
| Finding the claude process and its binding in plugin mode | `lib/locate.mjs` |

## How it works

`prepareLaunch` writes a settings file (hooks) and an MCP config into the launch's `stateDir`,
then returns a plan that runs `wrapper/bind -- claude --settings … --mcp-config …`. The hooks and
the MCP server reach the wrapper over `stateDir/hooks.sock`. That channel is internal to this
adapter.

- **Conversation:** `SessionStart` names the session. A `startup` or `clear` session is reported
  only once a turn uses it, so an empty startup thread is never reported. A `resume` is reported
  at once. `compact` changes nothing.
- **Turns:** `UserPromptSubmit` → `turn.started` (origin `user`), `Stop` → `turn.completed`,
  `StopFailure` → `turn.failed`. The process stays open. An automatic compaction happens during a
  turn and leaves it busy; `PreCompact` tells it from `/compact`, which leaves the session idle.
- **Attention:** `PermissionRequest` (an `AskUserQuestion` request is a question, anything else
  an approval), elicitation notifications, and resolution by `PostToolUse`, `PostToolUseFailure`,
  `PermissionDenied`, `SubagentStop` or a turn boundary. Answering with Esc or "No" fires no
  hook, so the owner forwards terminal input (`observeInput`). Enter, a lone Esc or a digit
  clears attention. Subagents have their own keys.
- **Delivery:** an `asyncRewake` listener hook is armed on `SessionStart`, `Stop` and
  `StopFailure`. While one waits, the binding is ready. Dispatching releases it with exit 2 and a
  message telling the model to call `mcp__harness_bridge__receive_message` with the delivery ID,
  and to load it with ToolSearch if it isn't listed (MCP tools are deferred, and the first turn
  after a resume can start before Claude Code has announced them).
  The content travels in the tool result. A `PostToolUse` whose returned text hashes to the
  delivered content acknowledges it. If the model skips the tool, the receipt stays `uncertain`.
- **Usage limit:** at an account's usage limit, Claude Code refuses each turn, and after the first
  refusals it does so without firing a hook. So a `rate_limit` `StopFailure` makes the binding not
  ready until a minute after the reset time, which is in the transcript's error entry, or until a
  turn gets an answer. Deliveries stay queued meanwhile. An ordinary 429 has no such entry and
  holds them for about three seconds.

## Sessions nobody launched (plugin, `selfHost`)

A `claude` typed into a plain terminal has no wrapper. The plugin's hooks find their claude process
by walking up the process tree, and look in the registry for a live binding with that
`harnessPid`:

- **Launched by a caller:** do nothing, because the wrapper's own hooks handle the session.
- **Self-hosted:** send the event to its hook socket (`<registry>/<id>.hooks.sock`).
- **None:** start one. `wrapper/bind --sidecar --harness-pid PID` runs detached, hosts the
  binding with `launchedBy: "self"`, and polls the pid to notice the exit. A lock file per claude
  pid keeps the hooks of one event from starting two.

Headless runs (`-p`/`--print` in the claude's argv) get no binding: print mode waits for async
hooks, so a listener would keep the run open forever.

Environment variables are never used for this decision, because a claude started from another
session's shell inherits them. Under the plugin the tool is
`mcp__plugin_harness-bridge_bridge__receive_message`. A `PreToolUse` hook allows that one tool,
because a plugin cannot pass `--allowedTools`, and auto mode's server-side check is not always
available.

Install (per Claude account / `CLAUDE_CONFIG_DIR`):

```sh
node adapters/claude-code/plugin/install.mjs      # writes ~/.local/share/harness-bridge/claude-code-plugin
claude plugin marketplace add ~/.local/share/harness-bridge/claude-code-plugin
claude plugin install harness-bridge@harness-bridge
```

The generated files hold absolute paths to this adapter and to the current `node`, so re-run the
generator after moving or upgrading the Bridge. With the plugin installed, launched sessions keep
working unchanged: their plugin hooks see the caller's record and stay out of the way.

## Requirements and limits

- Claude Code 2.1.0 or later. Checked on 2.1.358.
- Hooks need **workspace trust** for the session's directory.
- `mcp`: http and stdio servers. `{"env": NAME}` header and env values are written as `${NAME}`,
  which Claude Code expands itself, so secrets never land in files. `managed` mode adds
  `--strict-mcp-config`.
- `toolPolicy.allow`: built-in names become `--tools`, `server.tool` becomes `mcp__server__tool`,
  and `--permission-mode dontAsk` denies everything else.
- `model`: from the SessionStart hook, then at each Stop from the transcript's last main assistant
  entry (subagent and `<synthetic>` entries are skipped). Claude Code has no hook for `/model`, so
  a switch shows up once the new model has answered a turn.
- Not yet: title detection.
- `injectContext`: slots go into the model's context as hook `additionalContext`: `everyTurn` and
  `nextTurn` at SessionStart (also after compaction) and UserPromptSubmit, `nextAction` after the
  main conversation's next tool call (PostToolUse) or turn, whichever comes first. Subagents' tool
  calls don't take it. A brand-new conversation is announced at its first prompt, so context a
  subscriber sets in reaction to that `conversation.changed` arrives from the first tool call on.
