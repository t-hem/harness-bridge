"""Replays every contract fixture against the client (contracts/README.md, "Fixtures").

The client's methods must send the fixture's client frames, and must handle each binding frame
the way the fixture implies: a result, an error code, an event in order, or a gap. Request IDs are
the client's own, so they are matched by position rather than by value.
"""

import asyncio
import json

import pytest

from harness_bridge import BindingClient, BridgeError, GapDetected

from conftest import fixtures


class FakeTransport:
    def __init__(self):
        self.sent: asyncio.Queue = asyncio.Queue()
        self.incoming: asyncio.Queue = asyncio.Queue()

    async def send(self, frame):
        self.sent.put_nowait(json.loads(json.dumps(frame)))

    async def recv(self):
        return await self.incoming.get()

    async def close(self):
        self.incoming.put_nowait(None)


def matches(expected, actual):
    if expected == "<any>":
        return actual is not None
    if isinstance(expected, dict):
        return isinstance(actual, dict) and expected.keys() == actual.keys() and all(
            matches(v, actual[k]) for k, v in expected.items())
    if isinstance(expected, list):
        return isinstance(actual, list) and len(expected) == len(actual) and all(
            matches(e, a) for e, a in zip(expected, actual))
    return expected == actual


def call_for(client, frame):
    """The client method call that should produce this client frame."""
    a = frame.get("args", {})
    gen = frame.get("generation")
    stale = gen if client.session and gen != client.session["generation"] else None
    match frame["op"]:
        case "hello":
            return client.hello(a["client"], role=a["role"], bridge_major=a["bridgeMajor"])
        case "snapshot":
            return client.snapshot()
        case "subscribe":
            return client.subscribe(after_seq=a.get("afterSeq"), types=a.get("types"))
        case "unsubscribe":
            return client.unsubscribe()
        case "deliver":
            return client.deliver(a["content"], a["idempotencyKey"], mode=a.get("mode"), interrupt=a.get("interrupt"),
                                  conversation_id=frame.get("conversationId"), generation=stale)
        case "deliveryStatus":
            return client.delivery_status(a["deliveryId"])
        case "injectContext":
            return client.inject_context(a["key"], a.get("content"), a["scope"])
        case "whoami":
            return client.whoami()
    raise AssertionError(f"no client call for op {frame['op']}")


@pytest.mark.parametrize("path", fixtures(), ids=lambda p: p.stem)
async def test_fixture(path, binding_validator):
    lines = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    transport = FakeTransport()
    client = BindingClient(transport)
    calls = {}  # fixture requestId -> (actual requestId, task)
    expected_events = []

    for line in lines:
        frame = line["frame"]
        binding_validator.validate(frame)
        if line["from"] == "client":
            task = asyncio.ensure_future(call_for(client, frame))
            sent = await asyncio.wait_for(transport.sent.get(), 2)
            binding_validator.validate(sent)
            expected = {k: v for k, v in frame.items() if k != "requestId"}
            assert matches(expected, {k: v for k, v in sent.items() if k != "requestId"}), (sent, frame)
            calls[frame["requestId"]] = (sent["requestId"], task)
        elif "event" in frame:
            expected_events.append(frame["event"])
            transport.incoming.put_nowait(frame)
        else:
            actual_id, task = calls.pop(frame["requestId"])
            transport.incoming.put_nowait({**frame, "requestId": actual_id})
            if frame["ok"]:
                assert matches(frame["result"], await asyncio.wait_for(task, 2))
            else:
                with pytest.raises(BridgeError) as err:
                    await asyncio.wait_for(task, 2)
                assert err.value.code == frame["error"]["code"]
                assert err.value.retryable == frame["error"]["retryable"]
    assert not calls, f"requests the fixture never answered: {list(calls)}"

    await asyncio.sleep(0)
    got = []
    while True:
        try:
            event = client.next_event_nowait()
        except GapDetected:
            got.append("gap")
            continue
        if event is None:
            break
        got.append(event)
    gap_expected = any(l["frame"].get("result", {}).get("gap") for l in lines if l["from"] == "binding" and "result" in l["frame"])
    assert got == (["gap"] if gap_expected else []) + expected_events
    await client.close()
