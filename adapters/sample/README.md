# Sample adapter

A synthetic harness (`fake-harness/sample-harness`) and an adapter for it. It needs no model, no
network and no credentials. It exists to exercise the runtime, discovery, control operations and
checks, and as the smallest complete example of an adapter.

| Part | File |
| --- | --- |
| Manifest | `manifest.json` |
| Control entry (`describe`, `probe`, `prepareLaunch`, `prepareResume`, `cleanup`) | `adapter` |
| In-session component hosting the binding | `wrapper/bind` |
| Delivery check | `checks/delivery` |

The wrapper runs the harness as its child and passes the terminal through. It reads the harness's
event stream (`--events-fd`) and injects deliveries (`--input-fd`). Real harnesses offer other
mechanisms, such as hooks, app-servers or extensions, and their adapters translate those into
the same runtime calls.

Capabilities: launch, resume (exact conversation ID), observe, attention, deliver. It refuses MCP
servers, tool policies and instructions.

Try it:

```sh
npm run build                       # from the repo root
echo '{"executable":"'$PWD'/adapters/sample/fake-harness/sample-harness","workdir":"'$(mktemp -d)'","timeoutMs":10000}' \
  | adapters/sample/checks/delivery
```
