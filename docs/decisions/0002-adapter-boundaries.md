# 0002 · Two adapter boundaries: control operations and the session binding

Status: **proposed** (switchboard-dev, 2026-12-23). Needs sign-off from Wren before implementation.

## Context

Today each application carries its own copy of harness-specific code. Switchboard holds a Codex
app-server relay (`codex-delivery.mjs`), a Vibe relay (`vibe_delivery.py`), Claude Code hooks and
Pi extensions. Relay holds a second set of hooks and extensions for its own wake path. The four
Switchboard mechanisms already share one shape:

- **Before spawn**, the application computes argv, env and hook/config files for the harness.
- **During the session**, a component that lives *inside the session's process tree* watches the
  harness and delivers input to it: a wrapper process for Codex and Vibe, an extension for Pi,
  and hooks plus a wake listener for Claude Code. Because it lives with the session, it survives a
  restart of the application that launched it, for example a Switchboard daemon on the tmux
  backend.

The plan requires one adapter instance per live session, several consumers sharing it, reattach
after an owner restart without starting a second wrapper, and no harness knowledge in applications.

## Decision

An adapter exposes exactly two boundaries. Both are language-neutral.

### 1. Control operations: stateless, one process per call

`adapters/<id>/manifest.json` names an `entry` executable. A control operation runs
`<entry> <op>`, writes one JSON request to stdin and reads one JSON response from stdout. Ops:
`describe`, `probe`, `prepareLaunch`, `prepareResume`, `cleanup`. Checks are separate executables
declared in the manifest and use the same stdin/stdout convention.

The caller runs the entry with **the environment it will spawn the harness with**, so that probe
and spawn can never disagree about PATH or profile. The adapter returns a launch plan of argv, env
additions and a cleanup handle. It never spawns the harness itself. The caller owns the process,
the PTY and its lifetime.

### 2. Session binding: one Unix socket per live session

`prepareLaunch` receives a socket path chosen by the caller. The launch plan must start an
in-session component that listens on it: a wrapper, extension or hook-fed listener, whichever the
harness needs. That component is **the binding**. It speaks newline-delimited JSON frames
(`contracts/schemas/binding.schema.json`): requests and responses keyed by `requestId`, plus a
sequenced event stream.

- The binding exists exactly as long as the harness session. It is never duplicated: after an
  owner restart, the owner reconnects to the same socket. It does not prepare a new launch.
- Connections declare a role in `hello`. One connection at a time may be the **owner**, normally
  the process manager that launched the session. Any number may be **subscribers**. Owner-only
  ops are those that need terminal access, such as `observeInput`. Closing a connection only
  removes that client's subscription.
- The socket is created mode `0600` in a directory only the session's user can read. Local
  authorization is the filesystem's. Remote consumers never reach the socket directly. A host
  service (Switchboard's daemon, or later a standalone Bridge host service) proxies the same
  frames over an authenticated WebSocket and grants only the subscriber role.

### Sessions nobody launched (added after Wren's review)

A harness started directly, without `prepareLaunch`, still gets a binding if its adapter's plugin
is installed into the harness. The plugin hosts the socket at a default path and registers it in
a per-user registry directory, which host services enumerate. There is never more than one
binding per harness process: the in-session component checks the registry for its own harness
PID before self-hosting. Processes inside the session find the binding through
`HARNESS_BRIDGE_SOCKET` and prove which session they belong to with `whoami`, a peer-credential
check, because inherited environment variables alone are not proof.

### Ownership of state

- The binding owns live state: current conversation, title, turn state, open attention requests,
  its in-memory delivery queue and receipts (deduplicated by idempotency key for the binding's
  lifetime), and a bounded event buffer for resuming a subscription by sequence number.
- Applications own everything durable: their own receipts, persistence records and business
  meaning. A binding that dies takes its queue with it. Pending deliveries are then reported
  `failed` or `uncertain`, never silently retried elsewhere.

## Consequences

- Claude Code, which has no wrapper today, gains a thin wrapper that hosts the binding socket.
  Its hooks report to the wrapper over that socket, not to files. The harness still owns the PTY
  directly, because the wrapper passes its stdio through.
- The title and attention files Switchboard reads today become `title.changed`,
  `conversation.changed` and `attention.*` events, recovered on reattach through `snapshot`.
- The pull-style delivery claim (the adapter asks the daemon for work when idle) becomes a push
  into the binding's queue. The binding still decides *when* to dispatch, because only it knows
  whether the harness is idle, mid-draft or showing a dialog.
- Linux only in v1. The socket transport and the wrappers assume POSIX. A host on another
  platform advertises no Bridge capabilities and keeps plain terminals.
