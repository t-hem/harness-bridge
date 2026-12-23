# Harness Bridge

One shared home for everything specific to an AI coding harness (Claude Code, Codex, Vibe, Pi, and
whatever comes next): launching and resuming it, watching its sessions, binding tools into it,
injecting context and delivering messages. Applications such as Switchboard and Relay use the
Bridge through its TypeScript and Python clients and contain no harness-specific code themselves.

Adding a harness means adding one directory under `adapters/`. No application changes.

**Status:** being designed. Nothing here is usable yet. See [PROGRESS.md](PROGRESS.md).

## Layout

```text
contracts/            JSON Schemas for operations, events, errors and the adapter manifest,
                      plus shared JSONL fixture exchanges both clients replay in their tests
clients/python/       Python client
clients/typescript/   TypeScript client
adapters/<id>/        one directory per harness: manifest.json, adapter, plugin/, wrapper/,
                      checks/, README.md
docs/decisions/       architecture decision records
```

## Boundaries

- No application-specific logic here: no Relay, Switchboard or other app concepts, prompts or tools.
- No harness-specific logic in applications: they see only the common requests, results and events.
- Installing adapters is a trusted operator action. Adapters are discovered only under controlled
  roots, never from a session's working directory.

## Versioning

One release number, `MAJOR.MINOR.PATCH`, for the Bridge and both clients. Major: the existing
contract changes and consumers must opt in. Minor: backward-compatible additions, with optional
features advertised as capabilities. Patch: fixes that leave the contract unchanged.
