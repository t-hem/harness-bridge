# Contracts

Status: **draft for v1.0.0**. Not frozen until switchboard-dev and Wren both sign off (see
[PROGRESS.md](../PROGRESS.md)). The why is in
[docs/decisions/0002](../docs/decisions/0002-adapter-boundaries.md).

| File | What it defines |
| --- | --- |
| `schemas/common.schema.json` | Capabilities, session reference, errors, MCP server descriptor, receipts, attention |
| `schemas/manifest.schema.json` | `adapters/<id>/manifest.json` |
| `schemas/control.schema.json` | Control operations: `describe`, `probe`, `prepareLaunch`, `prepareResume`, `cleanup`, and checks |
| `schemas/binding.schema.json` | Frames on the session binding socket: requests, responses, events |
| `fixtures/*.jsonl` | Exchanges that every client and the reference binding must replay identically |

The JSON Schemas are the source of truth. The TypeScript types are generated from them, and the
Python client validates against them. The schemas cannot express everything, so the rules below
are part of the contract too.

## Control operations

- Run as `<entry> <op>` with one JSON request on stdin. Expect one `Response` line on stdout and
  exit status 0. Stderr is diagnostics only. Default deadlines: `probe` 15 s, `prepare*` 15 s,
  `cleanup` 10 s. A missed deadline is `timeout`.
- The caller resolves the executable and runs the entry under the exact environment it will spawn
  with, then validates the plan: `argv[0]` must be the requested executable or a file inside the
  adapter directory, and `env` keys must be valid names. The caller spawns, never the adapter.
- `required` capabilities are checked before anything is spawned. Missing support is
  `unsupported`. Support without a passing check for the installed version is `unverified`. A
  required MCP server or tool policy is never silently dropped.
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

### Events and recovery

- Each binding numbers its events `seq = 1, 2, 3…` with no holes, and keeps at least the last
  1000 events or 10 minutes of them, whichever is more.
- `subscribe {afterSeq}` replays everything after `afterSeq` if it is still buffered and then
  streams live. If it is not buffered, the result says `gap: true` and nothing older is replayed.
  The client must call `snapshot`, which reports the `seq` it reflects.
- Consumers deduplicate on `event.id`. On an observed hole in `seq` they take a snapshot.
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
- Idempotency: within one binding, the same `idempotencyKey` with the same `content`, `mode` and
  `interrupt` returns the original receipt. A difference in any of them is `conflict`.
- The binding holds its queue in memory only. When the session ends, `queued` receipts become
  `failed` with `not_found` ("session ended") and dispatched-but-unacknowledged ones stay
  `uncertain`. Applications keep their own durable records.

### Context injection

- `injectContext` sets one slot per `key`. `nextTurn` content is added to the next model turn and
  then cleared. `everyTurn` content is added to each turn until replaced or cleared with
  `content: null`. The harness decides the placement, for example a hook's additional context or
  a developer message. Multiple slots are added in key order.
- Injected context is not a delivery. It never starts a turn by itself.

## Errors

| Code | Retry? | Meaning |
| --- | --- | --- |
| `unsupported` | no | This adapter or binding cannot do it |
| `unverified` | after a check passes | It could, but no passing check exists for this harness version |
| `invalid_input` | no | Request does not match the schema or rules |
| `wrong_conversation`, `wrong_generation` | no, retarget | The target changed |
| `busy` | yes | Try later, for example a second owner |
| `timeout` | yes | No result before the deadline. Not known to have started |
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
