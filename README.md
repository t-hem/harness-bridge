# Harness Bridge

One shared home for everything specific to an AI coding harness (Claude Code, Codex, Vibe, Pi, and
whatever comes next): launching and resuming it, watching its sessions, binding tools into it,
injecting context and delivering messages. Applications such as Switchboard and Relay use the
Bridge through its TypeScript and Python clients and contain no harness-specific code themselves.

Adding a harness means adding one directory under `adapters/`. No application changes.

**Status:** release candidates of 1.0.0, in daily use by Switchboard (launching, watching and
delivering) and Relay (a subscriber through the Python client). Linux only. Not on npm or PyPI yet.
Current state and known gaps: [PROGRESS.md](PROGRESS.md).

## Adapters

What each adapter can do at most. `probe` reports what the installed version supports.

| Capability | [Claude Code](adapters/claude-code/README.md) | [Codex](adapters/codex/README.md) | [Vibe](adapters/vibe/README.md) | [Pi](adapters/pi/README.md) |
| --- | :-: | :-: | :-: | :-: |
| `launch`, `resume`, `observe`, `attention`, `deliver`, `mcp` | ✓ | ✓ | ✓ | ✓ |
| `deliver.interrupt` | | ✓ | | ✓ |
| `instructions` | ✓ | ✓ | | ✓ |
| `toolPolicy` | ✓ | | | ✓ |
| `injectContext`, `injectContext.nextAction` | ✓ | | | ✓ |
| `selfHost` (sessions nobody launched through the Bridge) | ✓ | | | ✓ |
| `observeInput` | ✓ | | | |

[`adapters/sample`](adapters/sample/README.md) is a synthetic harness and the smallest complete
example of an adapter.

## Install

TypeScript, from a built release on the `dist` branch (Node 22 or later):

```sh
npm install "harness-bridge@github:t-hem/harness-bridge#dist/v1.0.0-rc.12"
```

| Import | For |
| --- | --- |
| `harness-bridge` | Client for one session binding, contract types |
| `harness-bridge/host` | Process managers: adapter discovery, control operations, checks |
| `harness-bridge/binding` | Adapters: the binding runtime, and the registry of live bindings |
| `harness-bridge/adapter` | Adapters: helpers for control entries and checks |
| `harness-bridge/checkkit` | Adapters: stand-in model servers and a private tmux for checks |

The package includes the adapters and the contract. For Python, see
[clients/python](clients/python/README.md).

The Bridge runs no service and writes no log. A binding lives inside its session's processes, and
applications log their own side of it.

## Layout

```text
contracts/            JSON Schemas for operations, events, errors and the adapter manifest,
                      plus shared JSONL fixture exchanges both clients replay in their tests
clients/python/       Python client
clients/typescript/   TypeScript client
adapters/<id>/        one directory per harness: manifest.json, adapter (the control entry), checks/,
                      test/, README.md, and whatever hosts its binding (wrapper/, extension/, ...)
docs/decisions/       architecture decision records
scripts/              release-dist.sh: builds the npm package and publishes it to the dist branch
```

## Development

```sh
npm install && npm test                 # builds, then the TypeScript client and adapter tests
(cd clients/python && uv run pytest)    # the Python client
```

Installing the packages needs the network, the tests don't. `npm test` also runs each adapter's
`checks/` against the real harness, with a local stand-in model and no login. The check for a harness
that isn't on `PATH` is skipped, so read the skip count before calling an adapter change tested. Run the
tests after a harness update too. A check can also be run alone: JSON
`{"executable", "workdir", "timeoutMs"}` on stdin, `workdir` an empty directory.

Changes reach `master` through a pull request, never a direct push. The commit message of an adapter
change says which harness versions its checks ran against. A change to `contracts/` needs the agreement
of both maintainers: the one of the contracts, TypeScript client and adapters, and the one of the
Python client. The commit message records it.

To release, set the version in `clients/typescript/package.json`, `package-lock.json`, `BRIDGE_VERSION`
(`clients/typescript/src/binding/runtime.ts`) and the install line above, and note it in `PROGRESS.md`.
Once that is merged, run `scripts/release-dist.sh --push` on an up-to-date `master`.

## Boundaries

- No application-specific logic here: no Relay, Switchboard or other app concepts, prompts or tools.
- No harness-specific logic in applications: they see only the common requests, results and events.
- Installing adapters is a trusted operator action. Adapters are discovered only under controlled
  roots, never from a session's working directory.

## Versioning

One release number, `MAJOR.MINOR.PATCH`, for the Bridge and both clients. Major: the existing
contract changes and consumers must opt in. Minor: backward-compatible additions, with optional
features advertised as capabilities. Patch: fixes that leave the contract unchanged.
