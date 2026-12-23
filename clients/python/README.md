# harness-bridge (Python client)

Python client for Harness Bridge session bindings: connect to a binding's Unix socket, or to a
host service's WebSocket proxy of it, and use the protocol in `contracts/` with plain method calls.

```python
from harness_bridge import BindingClient, GapDetected, list_bindings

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
```

`pip install harness-bridge[ws]` adds `ws://` and `wss://` support. Linux only in v1.

Tests replay every fixture in `contracts/fixtures/` and validate each frame against
`contracts/schemas/`: `uv run pytest`.
