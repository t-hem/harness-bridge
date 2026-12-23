# 0001 · One independent repository, one release number

Status: **accepted** (Wren, 2026-12-23; from Thomas's plans for Relay and Switchboard, same date).

## Context

Switchboard and Relay each carry their own harness-specific code today: hooks, extensions,
wrappers, CLI flag tables and version gates. Job Finder and Log Monitor would need the same. Every
harness update risks breaking each copy differently, and adding a harness means editing every app.

## Decision

- **One independent repository**, t-hem/harness-bridge (public), holds everything harness-specific:
  the contract, the TypeScript and Python clients, and one directory per harness under
  `adapters/`. Applications depend on a published release. They never vendor adapter code, pin a
  submodule or switch on harness names.
- **No application concepts in the Bridge.** No Relay, Switchboard, task, team or prompt logic.
  Applications own their MCP servers, tool handlers, prompts and the meaning of events.
- **One release number**, `MAJOR.MINOR.PATCH`, shared by the Bridge, its clients and the
  contract. No separate protocol version and no runtime version negotiation beyond `bridgeMajor`
  in `hello`.

  | Bump | When | Example from 1.0.0 |
  | --- | --- | --- |
  | Major | Changes an existing obligation: a required method or field, a field type, an event's meaning, a delivery guarantee. Consumers opt in. An added abstract method that existing adapters must implement is major. | 2.0.0 makes an argument mandatory |
  | Minor | Backward-compatible additions. Optional features are advertised as capabilities with a safe `unsupported` answer, so a client can use an older same-major Bridge. | 1.1.0 adds a harness or an optional capability |
  | Patch | Fixes that leave the contract unchanged. | 1.0.1 repairs a wrapper after a CLI update |

- **Consumers take the latest minor and patch within their major** (`^1.0.0` in npm,
  `>=1.0.0,<2.0.0` in Python). A range alone leaves a lockfile pinned, so each consumer's
  dependency automation refreshes the lock, runs the consumer's tests and merges passing updates
  through its usual deployment. There is no updater service.
- **Every candidate minor or patch replays the previous release's consumer fixtures.** During a
  major migration, every client sharing one session stays on the same major.
- **Installing adapters is a trusted operator action.** Adapters are discovered only under
  controlled roots, never from a session's working directory.
- **Default branch** `master`. Linux only in v1 (see 0002).

## Consequences

- Adding a harness is one new `adapters/<id>/` directory and a minor release. No application
  changes.
- Breaking changes are rare and deliberate, and are coordinated between consumers before release.
- Published to npm and PyPI under the same version.
