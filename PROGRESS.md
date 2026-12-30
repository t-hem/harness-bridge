# Progress

Kept current at every step so work can resume after an interruption.

## Where things stand (2026-12-30)

- npm package 1.0.0-rc.12 (`dist/v1.0.0-rc.12`). All four harness adapters are done. Switchboard
  launches its agent sessions through them on all three hosts, and Relay subscribes through the
  Python client.
- **1.0.0** is tagged when Tom says so. He wants small defects fixed first. The problems Relay
  turned up since 2026-12-25 are fixed (rc.10 to rc.12). npm and PyPI come after that.
- Since 2026-12-29 changes go through pull requests, reviewed by Code Review.

Known gaps:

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

## Owners (agreed with Tom 2026-12-29)

- **Sentry** (Switchboard, "switchboard-dev" in older entries) owns Harness Bridge: contracts,
  TypeScript client, adapter runtime, the adapters, checks and releases. Bugs and requests go there.
- **Wren** (Relay) keeps the Python client.
- **Both** agree on every contract change.
- There is no separate agent for it, because there is too little work. Reconsider if it is published
  and others file issues, or if it has to support several more harnesses.

## Switchboard integration plan (switchboard-dev)

Switchboard depends on `github:t-hem/harness-bridge#dist/v<version>` and uses the adapters shipped
inside the package. It is enabled per machine through host.json `bridge.enabled`, and task launches
through `bridge.tasks`. All steps are done; each names its Switchboard commit. The texts are the
plans as written, corrected only where the result differs.

- [x] **S1** (Switchboard 90af4da, pushed) Dependency plus `src/bridge/`: adapter discovery over the package's adapters, mapping an
  agent's executable to an adapter (`forExecutable`), cached probes. `/health` reports the Bridge
  adapters and their capabilities. No behaviour change.
- [x] **S2** (Switchboard 583a701) Operator sessions launched through `prepareLaunch`/`prepareResume` when enabled and the
  adapter has `launch`. The socket lives in a short per-daemon runtime dir. The adapter id,
  socket and generation persist with the session (tmux recovery). A `BridgeSession` owner
  connection maps conversation/title/attention/turn/ended events onto the Session, replacing the
  title-observer and attention files for that session. `observeInput` is forwarded from PTY input.
- [x] **S3** (Switchboard edce723) `POST /sessions/:id/deliveries` goes through binding `deliver` for Bridge sessions. The
  `delivery` field derives from capabilities.
- [x] **S4** (Switchboard c6cd464; bridge.tasks ON on tom-ai-machine since 2026-12-23, Tom approved; e2e test by Tom at the end) Task (managed) launches through the Bridge. Design (switchboard-dev, 2026-12-23):
  - **Choice.** `tasks/dispatch.ts` picks delivery `"bridge-v1"` for an option whose target host's
    `/health` agent entry has `bridge.capabilities` ⊇ launch, deliver, mcp (and toolPolicy when the
    binding has `tools`). Otherwise the legacy adapters (pi-v1/claude-v1/codex-v1/vibe-v1) stay.
  - **Launch.** POST /sessions with `taskMcp.delivery: "bridge-v1"` → SessionManager Bridge path,
    with `mode: "managed"`, `model`, MCP servers as http servers with
    `headers.Authorization = {env: "SWITCHBOARD_MCP_TOKEN"}`, and `toolPolicy.allow` from
    `binding.tools`. Each tool is mapped to `server.tool` by listing the servers' tools, or else
    refused. **Secrets and prompt stay out of argv/tmux:** the token goes in the gate's
    `.mcp/token` file (the tmux backend's existing `LOAD_MCP_TOKEN`/`MCP_START`), and the initial
    prompt is **not** a plan `prompt`. It is the session's first binding delivery, which also gives
    a confirmed receipt.
  - **Follow-ups.** The task controller (which may be another host) forwards queued `deliveries`
    rows of bridge-v1 attempts to the worker's `POST /sessions/:id/deliveries` (host token,
    key = delivery row id). It polls `GET …/deliveries/:id` and maps the receipt state back to
    the row. S3's `bridgeDeliver` must then accept managed sessions.
  - **Results** are unchanged: `report_result` over the switchboard MCP server. Under Pi the tool
    is reached as `mcp__switchboard__report_result` (legacy Pi registered bare names). Check
    job-finder stage instructions before switching Pi tasks.
  - **Checks.** `delivery/versions.ts` gating is gone. The plan was to run the adapter's own checks
    via `runCheck`; as built, Switchboard relies on `probe` alone (cached per executable stamp).
- [x] **S5** (Switchboard 1ff6d3a, deployed; routes documented in Switchboard README) `/bridge/sessions/:id` WebSocket proxy with a scoped host.json credential (subscriber
  only, interactive sessions only), plus `listSessions`.
- [x] **S6** (Switchboard 588a6a9, deployed; shape agreed with Wren 2026-12-23) Persistence catalog and reconciler. Import Relay's kept-active list (agree the shape with
  Wren first). As built there is no automatic import: Tom ticks the sessions to keep. Relay's own
  restore loop was removed on 2026-12-23.
- [x] **S7** (Switchboard c02f18f + 447980e, deployed; v1 statuses kept until consumers migrate) Execution view v2 (open/complete/error; retire stalled/awaiting_result). Web UI driven by
  capabilities.
- [x] **S8** (Switchboard 5f5dc1e, deployed on all three hosts) Remove the legacy adapters and
  settings; migration notes.

Relay calls POST /sessions {agent, cwd, idempotencyKey, resume?}, GET /sessions and DELETE /sessions/:id.
Keep these stable; fields may only be added as optional.

## Log

The bullets here are newest first. The dated sections after "Open questions" continue the log, oldest
first.

- 2026-12-23: Switchboard S1–S3 pushed and **deployed on tom-ai-machine** with `bridge.enabled` (backup: `~/.switchboard/host.json.bak-pre-bridge`). All 8 tmux sessions survived the restart. The other two hosts are not yet updated. S4 is designed (above).
- 2026-12-23: Tom chose **MIT** and, until npm, a **git dependency**. `scripts/release-dist.sh --push` commits the packed npm package to the orphan branch `dist` and tags it `dist/v<version>`. Consumers use `"harness-bridge": "github:t-hem/harness-bridge#dist/v1.0.0-rc.2"`. TS bumped to 1.0.0-rc.2 (Python to follow, Wren).
- 2026-12-23: Fixes from Wren's end-to-end test. The Claude plugin now skips headless `claude -p`, whose print mode waits for async hooks. The runtime refuses socket paths over 107 bytes, which Linux truncates silently. Self-hosted sockets fall back to `/tmp/hb-<uid>/` when the registry path is too long.
- 2026-12-23: Claude: the confirming UserPromptSubmit waits on `awaitContext` (agreed with Wren), closing the first-turn identity gap.
- 2026-12-23: **Pi adapter** (switchboard-dev): `adapters/pi`, an in-process extension that hosts the binding.
  It covers launched and self-hosted bindings, deliveries with followUp/steer and draft deferral, turns via agent_settled, attention,
  titles from session names, injectContext, and MCP via registerMcpServer. The real `delivery` check passes on Pi 1.11.0.
  Runtime gained `retryDeferred()` and `awaitContext()`. The shared check helpers moved to `harness-bridge/checkkit`.
  Root `npm test`: 20 + 23 green. **Next:** the Claude bounded hold (agreed with Wren), then Switchboard integration.
- 2026-12-23: **Claude Code self-hosted mode** (switchboard-dev): a generated Claude Code plugin
  (`adapters/claude-code/plugin/install.mjs`) whose hooks start a detached sidecar binding for a claude nobody
  launched, after the registry check. A PreToolUse hook allows the adapter's own tool. Second check
  `self-hosted` passes on 2.1.357, and `delivery` still passes. Fixed a declaration-order bug in `wrapper/bind`.
  Root `npm test` 18 + 14 green. **Next:** Pi adapter.
- 2026-12-23: Claude Code adapter: `injectContext` and `injectContext.nextAction` (Wren). Slots reach the model as hook additionalContext at SessionStart/UserPromptSubmit (turn) and the main conversation's PostToolUse (action). Tested with the runtime.
- 2026-12-23: **Claude Code adapter** (switchboard-dev): `adapters/claude-code`, ported from Switchboard
  (wake delivery through asyncRewake plus `receive_message` MCP tool with digest acknowledgement, attention,
  conversation confirmation, turns, observeInput dismissal, MCP binding with `${ENV}` secrets, tool policy,
  instructions, exact resume). Delivery check passes against real Claude Code 2.1.357. Still to do: title
  detection; self-hosted plugin mode; `injectContext` (Wren). **Next:** Pi adapter, then Switchboard
  integration (Claude and Pi first), then Codex and Vibe.
- 2026-12-23: Sample adapter plus synthetic harness (switchboard-dev): `adapters/sample`, with control entry,
  wrapper hosting the binding, and delivery check. Repo root is now an npm workspace, so adapters import
  `harness-bridge/binding` and `harness-bridge/adapter`; the npm package ships `adapters/`. Discovery, control
  ops, checks and a live session all tested (`npm test` at the root: 18 + 5 green). **Next:** Claude Code adapter.
- 2026-12-23: Binding runtime (switchboard-dev): `harness-bridge/binding` export, for Node-based
  adapters. It covers the socket, hello and roles, request validation, the seq buffer, subscribe and replay
  or gap, the idempotent queue with dispatch rules, context slots, the registry record and `whoami` (peer
  check through `ss` and /proc ancestry). `harness-bridge/host` export: adapter discovery and control ops.
  18 tests green. **Next:** sample adapter (exercises discovery, control ops and checks), then Claude Code.
- 2026-12-23: Python client `clients/python/` (Wren): Unix socket and ws(s) transports, request/response by requestId, ordered and deduplicated events with gap detection, all ops, registry reader. Tests replay every fixture and validate every frame against the schemas (12 passing).
- 2026-12-23: Contract tagged `v1.0.0-rc.1` after sign-off. TypeScript client (switchboard-dev):
  `clients/typescript` (npm name `harness-bridge`), types generated from the schemas, Unix-socket and
  WebSocket transports, `BindingClient` (hello, requests, ordered and deduplicated events, resync on gap
  or hole). Replays all fixtures green. **Next:** control ops + adapter discovery, then the binding
  runtime adapters use.
- 2026-12-23: Contract draft for v1.0.0 (switchboard-dev): ADR 0002 (control ops + session binding),
  schemas in `contracts/schemas/`, five fixtures in `contracts/fixtures/`, rules in `contracts/README.md`.
  All fixture frames validate against the schemas.
- 2026-12-23: Wren's review applied (A–F): self-hosted bindings plus registry and `listSessions`,
  `injectContext` scope `nextAction`, stdio MCP servers, `HARNESS_BRIDGE_SOCKET` plus `whoami`
  peer check, snapshot `cwd` and `harnessPid`, `session.ended`/`model.changed`, and
  `turn.started.origin`. **Waiting for sign-off.**
- 2026-12-23: Repository skeleton (Wren). Contract discussion started over Relay.

## Open questions

- ~~Remote access for consumers on another host~~ Agreed: host service proxies the binding frames over
  an authenticated WebSocket (Switchboard: `/bridge/sessions/:id`, scoped host.json credential,
  subscriber role only). Standalone Bridge host service before Relay removes its last own listener.

### 2026-12-23 — Codex adapter

`adapters/codex`: the TUI runs against its own app-server through `wrapper/bind`, which relays
the JSON-RPC connection (ported from Switchboard's codex-delivery.mjs) onto a BindingRuntime.
observe, attention, deliver (+interrupt via turn/steer), mcp (SecretRef headers as
env_http_headers), instructions (developer_instructions) and resume, all verified against codex
0.180.0 with a fake Responses server. `checkkit` gains `fakeOpenAI` (Responses and Chat Completions).

### 2026-12-23 — Vibe adapter

`adapters/vibe`: the TUI's app-server command is a Node relay (`wrapper/relay.mjs`, set through
the launcher's `exec_rust_cli` by `wrapper/launch.py`) that hosts the BindingRuntime. observe,
attention (callback entries), deliver (`session/turn/enqueue`), mcp (`VIBE_MCP_SERVERS`, so no
private VIBE_HOME and session history stays where it was) and resume, verified against vibe 3.2.9.
All five harnesses now have adapters; Switchboard S8 (legacy removal) is unblocked on the adapter side.

### 2026-12-23 — Switchboard on rc.4; keep-active by hand

Switchboard d6b0c3b depends on rc.4 and is deployed on all three hosts; on tom-ai-machine (the
only Bridge host) codex and vibe sessions now launch through their adapters. Tom changed step 8:
Relay does no automatic handover (Wren removed it, Relay 0787be3); Tom ticks sessions to keep in
Switchboard's UI (eea665f adds the 📌 toggle and a list of kept conversations that are not
running). The first live Bridge session (Wren's Pi teammate) launched and connected fine.
Next: S8 legacy removal, which needs the Bridge enabled on tom-llm-machine and the laptop first.

### 2026-12-23 — Node independence (rc.5)

Found enabling the Bridge on tom-laptop-linux, whose agent PATH starts with Node 18: every
`#!/usr/bin/env node` adapter failed. The host client now runs Node adapter entries (control and
checks) with its own Node, and `wrapper/bind` (claude-code, codex, sample) is a sh launcher for
`bind.mjs` using the plan's `HB_NODE`. Hooks, MCP servers and the Vibe relay already used an
absolute Node.


### 2026-12-23 — S8: Switchboard legacy removal (Switchboard 5f5dc1e)

Switchboard's own codex-v1/vibe-v1/pi-v1/claude-v1 adapters, delivery checks, title and attention
hooks and initialPrompt are gone. Task launches and follow-up delivery are Bridge-only. Failed turns
(`turn.failed`) now mark a task stalled, and Pi tasks with a tool list are held until the Pi adapter
can remove native tools. agents.json `adapter` maps a wrapper launcher (claude-2) to its adapter.
Deployed to tom-llm-machine and tom-laptop-linux. tom-ai-machine is held for Tom's OK because of
its pre-Bridge sessions.

### 2026-12-23 — Pi tool names (rc.6)

The Pi adapter mapped `job-finder.search` to `mcp__job-finder__search`, but Pi names that tool
`mcp__job_finder__search` (non-identifier characters become `_`, long names get a hash), so a
`--tools` allowlist silently disabled it. The adapter now uses Pi's own naming. Switchboard
f5081cf passes a Pi task's tool list as toolPolicy, so Pi tasks with tools launch again.

### 2026-12-24 — Claude Code model (rc.7)

The claude-code adapter never set the snapshot `model`, so Relay showed a stale model after
`/model`. It now takes `model` from SessionStart, and at each Stop reads the transcript's tail
for the last main-conversation assistant entry's `message.model` (skipping sidechain and
`<synthetic>`), emitting `model.changed` on a change. Asked for by Wren. Running sessions get it
on their next launch: the hook handling lives in the wrapper process.


### 2026-12-25 — Claude Code wake names ToolSearch (rc.8)

A resumed Claude session woken on its first turn answered that it had no `receive_message` tool:
Claude Code defers MCP tools and had not yet announced it. The wake message now says how to load
it (`ToolSearch`, `select:<tool>`). Running sessions get it on their next launch.

### 2026-12-26 — whoami on busy machines (rc.10)

`whoami` was refused every time on tom-ai-machine and tom-llm-machine: `ss -xpH` prints 2 to 3.5 MB
there, past `execFileSync`'s 1 MB default. The limit is now 64 MB, and a refusal gives the reason the
caller could not be verified. The test had accepted any refusal as "ss is not installed"; it now
accepts that only when `ss` is missing, and also runs against an oversized table. Found by Wren.
Running sessions get it on their next launch.

### 2026-12-30 — a Claude Code session at its usage limit doesn't stay busy (rc.12)

- Two sessions hit the account's weekly limit, and messages for them stayed queued after the reset
  until someone typed. Claude Code refuses the first turns at a limit with a `StopFailure`, then
  blocks later ones without any hook, so the binding waited for an end that never came.
- The Claude adapter now holds deliveries from the first refusal until a minute after the reset
  time in the transcript, or until a turn gets an answer. Reproduced and checked with Claude Code
  2.1.358 against a local server that sends the limit's response headers.
- Also in rc.12: without `XDG_RUNTIME_DIR`, the TypeScript registry folder ignores `TMPDIR`, as
  the contract says.

### 2026-12-29 — a Claude Code compaction during a turn stays busy (rc.11)

The adapter called `setIdle()` after every compaction, so a consumer that attached during the rest
of the turn read "idle" and delivered into it (found by Wren, Log Monitor inc_0533). `PreCompact`
is now registered: only a compaction with trigger `manual` leaves the session idle. A real
`/compact` (Claude Code 2.1.358) was seen to fire `PreCompact` and `SessionStart`, and no
`UserPromptSubmit` or `Stop`. Sessions need a relaunch to get this.
