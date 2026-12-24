# Claude Code adapter

Ported from Switchboard's `claude_delivery.py`, `claude-attention.mjs` and its hook wiring.

| Part | File |
| --- | --- |
| Control entry | `adapter` |
| Binding host: runs `claude` as its child, which owns the terminal directly | `wrapper/bind` |
| Hook-event translation and wake delivery | `lib/session.mjs` |
| Hook command for every event, plus the `--listen` asyncRewake listener | `hooks/hook.mjs` |
| stdio MCP server with one tool, `receive_message` | `mcp/server.mjs` |
| Delivery check: real `claude`, fake Messages API, private tmux | `checks/delivery` |

## How it works

`prepareLaunch` writes a settings file (hooks) and an MCP config into the launch's `stateDir`,
then returns a plan that runs `wrapper/bind -- claude --settings … --mcp-config …`. The hooks and
the MCP server reach the wrapper over `stateDir/hooks.sock`. That channel is internal to this
adapter.

- **Conversation:** `SessionStart` names the session. A `startup` or `clear` session is reported
  only once a turn uses it, so an empty startup thread is never reported. A `resume` is reported
  at once. `compact` changes nothing.
- **Turns:** `UserPromptSubmit` → `turn.started` (origin `user`), `Stop` → `turn.completed`,
  `StopFailure` → `turn.failed`. The process stays open.
- **Attention:** `PermissionRequest` (an `AskUserQuestion` request is a question, anything else
  an approval), elicitation notifications, and resolution by `PostToolUse`, `PostToolUseFailure`,
  `PermissionDenied`, `SubagentStop` or a turn boundary. Answering with Esc or "No" fires no
  hook, so the owner forwards terminal input (`observeInput`). Enter, a lone Esc or a digit
  clears attention. Subagents have their own keys.
- **Delivery:** an `asyncRewake` listener hook is armed on `SessionStart`, `Stop` and
  `StopFailure`. While one waits, the binding is ready. Dispatching releases it with exit 2 and a
  message telling the model to call `mcp__harness_bridge__receive_message` with the delivery ID.
  The content travels in the tool result. A `PostToolUse` whose returned text hashes to the
  delivered content acknowledges it. If the model skips the tool, the receipt stays `uncertain`.

## Requirements and limits

- Claude Code 2.1.0 or later. Checked on 2.1.357.
- Hooks need **workspace trust** for the session's directory.
- `mcp`: http and stdio servers. `{"env": NAME}` header and env values are written as `${NAME}`,
  which Claude Code expands itself, so secrets never land in files. `managed` mode adds
  `--strict-mcp-config`.
- `toolPolicy.allow`: built-in names become `--tools`, `server.tool` becomes `mcp__server__tool`,
  and `--permission-mode dontAsk` denies everything else.
- Not yet: title detection, and a self-hosted binding for `claude` started outside a launch plan
  (a plugin).
- `injectContext`: slots go into the model's context as hook `additionalContext`: `everyTurn` and
  `nextTurn` at SessionStart (also after compaction) and UserPromptSubmit, `nextAction` after the
  main conversation's next tool call (PostToolUse) or turn, whichever comes first. Subagents' tool
  calls don't take it. A brand-new conversation is announced at its first prompt, so context a
  subscriber sets in reaction to that `conversation.changed` arrives from the first tool call on.
