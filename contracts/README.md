# Contracts

Status: **release candidate for 1.0.0**, agreed by switchboard-dev and Wren on 2026-12-23 (tag
`v1.0.0-rc.1`) and in use since. It is frozen when 1.0.0 is tagged. The why is in
[docs/decisions/0002](../docs/decisions/0002-adapter-boundaries.md).

| File | What it defines |
| --- | --- |
| `schemas/common.schema.json` | Capabilities, session reference, errors, MCP server descriptor, receipts, attention |
| `schemas/manifest.schema.json` | `adapters/<id>/manifest.json` |
| `schemas/control.schema.json` | Control operations: `describe`, `probe`, `prepareLaunch`, `prepareResume`, `cleanup`, and checks |
| `schemas/binding.schema.json` | Frames on the session binding socket: requests, responses, events |
| `fixtures/*.jsonl` | Exchanges that every client and the reference binding must replay identically |

The JSON Schemas are the source of truth. The TypeScript types are generated from them, the binding
runtime validates requests against them, and the Python client's tests validate its frames. The schemas cannot express everything, so the rules below
are part of the contract too.

## Control operations

- Run as `<entry> <op>` with one JSON request on stdin. Expect one `Response` line on stdout and
  exit status 0. Stderr is diagnostics only. Default deadlines: `probe` 15 s, `prepare*` 15 s,
  `cleanup` 10 s. A missed deadline is `timeout`.
- The caller resolves the executable and runs the entry under the exact environment it will spawn
  with, then validates the plan: `argv[0]` must be the requested executable or a file inside the
  adapter directory, and `env` keys must be valid names. The caller spawns, never the adapter.
- `required` capabilities are checked before anything is spawned. Missing support is
  `unsupported`. Support without a passing check for the installed version is `unverified`. Check
  evidence belongs to the caller: `probe` does not consider it, so a caller that runs no checks
  relies on `probe` alone. A required MCP server or tool policy is never silently dropped.
- `cleanup` is called exactly once per plan after the session's process has exited, even if it
  crashed. It must be idempotent anyway.

## Session binding

### Connection

1. Connect to the socket path the caller passed to `prepareLaunch`. Send `hello`. Every later
   request carries `sessionId` and `generation`.
2. `role: owner` is exclusive: a second owner gets `busy` until the first disconnects. Only the
   owner may call `observeInput`. Everything else is open to subscribers.
3. Disconnecting removes only that connection's subscription. Nothing a client queued is
   cancelled by its disconnect.

### Discovery, and sessions nobody launched

- Every live binding writes a `BindingRecord` (`common.schema.json`) to
  `<registryDir>/<sessionId>.json` and removes it when the session ends. `registryDir` is
  `$XDG_RUNTIME_DIR/harness-bridge`, or `/tmp/harness-bridge-<uid>` without `XDG_RUNTIME_DIR`,
  mode `0700`. A record whose `bindingPid` is dead is stale, and readers ignore it.
- **Self-hosted bindings.** When a harness is started directly, for example `claude` typed in a
  plain terminal, an adapter whose plugin is installed into the harness hosts the binding itself
  at `<registryDir>/<sessionId>.sock` with `launchedBy: "self"`, a generated `sessionId` and
  `generation: 0`. Which adapters can do this is listed in each adapter's README.
- **At most one binding per harness process.** Before self-hosting, the in-session component
  looks for a live record with its own `harnessPid`. If one exists, as in a session launched
  through `prepareLaunch`, it joins that binding and does not start another. Inherited
  environment variables are not used for this decision, because a harness started from another
  harness's shell inherits them.
- A host service lists local bindings to remote consumers through its own API; the binding
  protocol has no operation for it. Switchboard's `GET /bridge/sessions` returns the interactive
  sessions it launched and the self-hosted bindings in the registry, not managed task sessions.

### Inside the session

- Where the binding starts the harness or runs inside it, it exports `HARNESS_BRIDGE_SOCKET` and
  `HARNESS_BRIDGE_SESSION` into the harness's environment, so hooks and the harness's MCP servers
  can find it. They are absent under Vibe, in self-hosted Claude Code sessions, and in processes
  started by Codex's app-server, including its MCP servers. The registry record is always there.
- `whoami` returns the session, confirmed conversation and harness PID, but only to a caller
  that is the harness process or one of its descendants, checked by peer credentials
  (`SO_PEERCRED`, or the peer socket's inode in `/proc`). Anyone else gets `forbidden`. This is
  how an MCP server process learns which conversation it serves without guessing from process
  ancestry or trusting inherited environment. Codex MCP servers get `forbidden`: they descend from
  the app-server, not from the TUI that is the binding's harness process.

### Events and recovery

- Each binding numbers its events `seq = 1, 2, 3…` with no holes, and keeps at least the last
  1000 events or 10 minutes of them, whichever is more.
- `subscribe {afterSeq}` replays everything after `afterSeq` if it is still buffered and then
  streams live. If it is not buffered, the result says `gap: true` and nothing older is replayed.
  The client must call `snapshot`, which reports the `seq` it reflects.
- Consumers deduplicate on `event.id`. On an observed hole in `seq` they take a snapshot.
- Apply a `subscribe` result in stream order: the events that follow it on the wire, possibly in
  the same read, are judged against its `afterSeq` and `gap`, so an event at or before `afterSeq`
  is dropped. Do not wait for the awaiting caller to resume before updating the client's position.
- `session.ended` is the last event before the socket closes. `hadActivity: false` means no
  user or delivered turn ever ran, so the session can be treated as an empty startup thread.
- `model.changed` is emitted when the adapter can see a mid-session model switch. Consumers that
  need the model must also refresh it from `snapshot` after a gap.
- `turn.started` may say what started the turn: `origin` is `user`, `delivery` (with
  `deliveryId`) or `unknown`.
- After an owner restart the owner reconnects to the same socket and resubscribes from its last
  seen `seq`. It must not prepare a new launch while the socket answers.

### Conversations

- `conversationId` is reported only once the harness has confirmed it. A thread created at
  startup but never used is not reported, so it cannot be persisted by accident.
- `conversation.changed` is emitted only when the active identity actually changes. A cancelled
  picker, compaction, or a fork that leaves the parent active emits nothing.
- When the conversation changes, every queued delivery that named the old conversation fails with
  `wrong_conversation`. Deliveries that named no conversation stay queued for the new one: they
  were bound to the session generation, not to a conversation.

### Delivery

- `deliver` returns a `Receipt` immediately, normally `queued`. The binding dispatches when the
  harness is ready and idle, never into an unfinished draft or an open dialog. Later states arrive
  as `delivery.updated` events and through `deliveryStatus`.
- `delivered` means the harness acknowledged this exact content as a user turn in the expected
  conversation. Dispatched without that acknowledgement means `uncertain`. Never retry an
  uncertain delivery, here or through any other transport. Reconcile it instead.
- `delivery.updated` goes to every subscriber, for every client's deliveries. The receipt always
  precedes the delivery's first update on the wire, but a client that reads events in one task and
  awaits `deliver` in another can handle the update first. Keep updates for delivery IDs you do not
  know yet, and apply them when the receipt arrives.
- Idempotency: within one binding, the same `idempotencyKey` with the same `content`, `mode` and
  `interrupt` returns the original receipt. A difference in any of them is `conflict`.
- The binding holds its queue in memory only. When the session ends, `queued` receipts become
  `failed` with `not_found` ("session ended") and dispatched-but-unacknowledged ones stay
  `uncertain`. Applications keep their own durable records.

### Context injection

- `injectContext` sets one slot per `key`. `nextTurn` content is added to the next model turn and
  then cleared. `nextAction` content is added at the next tool result or turn start, whichever
  comes first, and then cleared. It needs `injectContext.nextAction`, so a consumer that gets
  `unsupported` can fall back to `nextTurn`. `everyTurn` content is added to each turn until replaced or cleared with
  `content: null`. The harness decides the placement, for example a hook's additional context or
  a developer message. Multiple slots are added in key order.
- Slots live in the binding's memory. Consumers re-set theirs after every attach and every
  `conversation.changed`.
- Injected context is not a delivery. It never starts a turn by itself.

## Errors

| Code | Retry? | Meaning |
| --- | --- | --- |
| `unsupported` | no | This adapter or binding cannot do it |
| `unverified` | after a check passes | It could, but no passing check exists for this harness version |
| `invalid_input` | no | Request does not match the schema or rules |
| `wrong_conversation`, `wrong_generation` | no, retarget | The target changed |
| `busy` | yes | Try later, for example a second owner |
| `timeout` | yes, except `deliver` | No result before the deadline. Not known to have started. A `deliver` may have been queued: reconcile, or repeat it to the same binding with the same `idempotencyKey`, which returns the original receipt. Never send it another way |
| `unknown_outcome` | no, reconcile | It may have taken effect |
| `conflict` | no | Same idempotency key, different payload |
| `not_found` | no | Unknown delivery, or the session ended |
| `forbidden` | no | Role or scope does not allow it |
| `adapter_error` | depends on `retryable` | The adapter failed in some other way |

## Remote access

A host service may proxy the binding protocol over an authenticated WebSocket, for example
Switchboard's `/bridge/sessions/:id`. The frames are identical. The proxy authenticates the
caller, allows only `role: subscriber`, refuses `observeInput`, and fills in nothing on the
caller's behalf. Clients treat a Unix socket path and a `ws(s)://` URL as two transports for one
protocol.

## Fixtures

Each line of a fixture is `{"from": "client" | "binding", "frame": {...}}`, in order. A client
test replays the `binding` lines against the client and asserts it sends the `client` lines. A
binding test does the reverse. Fields whose value is `"<any>"` match any value of the right type.
`requestId` belongs to the client: a replayer matches client frames by position, ignoring
`requestId`, and a binding-side replayer answers under the ID the client actually sent. The IDs
in the fixtures only pair each response with its request.
