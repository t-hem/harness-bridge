# harness-bridge (Python client)

Python client for Harness Bridge session bindings: connect to a binding's Unix socket, or to a
host service's WebSocket proxy of it, and use the protocol in `contracts/` with plain method calls.

```python
from harness_bridge import BindingClient, ConnectionClosed, GapDetected, list_bindings

record = list_bindings()[0]                    # live bindings on this host
async with await BindingClient.connect(record["socket"]) as b:
    await b.hello("my-app", role="subscriber")
    snap = await b.snapshot()
    await b.subscribe(after_seq=snap["seq"])
    receipt = await b.deliver("Rendered message", "msg-42", mode="immediate",
                              conversation_id=snap["conversationId"])
    try:
        async for event in b.events():
            ...
    except GapDetected:
        ...  # take a snapshot and subscribe again
    except ConnectionClosed:
        ...  # the connection failed; reconnect if the binding is still listed
```

- `events()` ends without an exception when the binding closes normally, for example at session end.
- `binding_for_harness(pid)` finds the binding that serves one harness process.
- `delivery_status(id)` returns a delivery's current receipt. A `deliver` that times out is raised
  with `retryable=False`, because the message may have been queued: reconcile it, never send it
  another way.
- If one task reads events while another awaits `deliver()`, the first can see a `delivery.updated`
  before the second has its receipt. Keep updates for delivery IDs you don't know yet.

Not on PyPI yet. Install it from the repository, or use a path dependency on a checkout's
`clients/python`:

```sh
pip install "harness-bridge[ws] @ git+https://github.com/t-hem/harness-bridge#subdirectory=clients/python"
```

The `ws` extra adds `ws://` and `wss://` support. Linux only in v1. The package version (1.0.0rc2)
trails the npm package's until the 1.0.0 release; both speak the same contract.

Tests replay every fixture in `contracts/fixtures/` and validate each frame against
`contracts/schemas/`: `uv run pytest`.
