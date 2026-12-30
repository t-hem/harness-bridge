import asyncio
import json
import os

import pytest

from harness_bridge import BindingClient, BridgeError, ConnectionClosed, GapDetected, list_bindings


async def serve(path, script):
    """A tiny binding on a real Unix socket: answers each request with script(frame)."""
    async def handle(reader, writer):
        while line := await reader.readline():
            frame = json.loads(line)
            for out in script(frame):
                writer.write((json.dumps(out) + "\n").encode())
            await writer.drain()
        writer.close()
    return await asyncio.start_unix_server(handle, path)


def hello_ok(frame):
    return {"requestId": frame["requestId"], "ok": True, "result": {
        "adapterId": "sample", "adapterRevision": 1, "bridgeVersion": "1.0.0",
        "session": {"id": "s1", "generation": 0}, "capabilities": ["deliver", "injectContext.nextAction"]}}


def event(seq, type_="turn.started"):
    return {"event": {"id": f"e{seq}", "seq": seq, "type": type_, "session": {"id": "s1", "generation": 0},
                      "conversationId": "c1", "at": "2026-12-23T20:00:00Z", "data": {}}}


async def test_unix_socket_round_trip_events_and_dedup(tmp_path):
    path = str(tmp_path / "s1.sock")

    def script(frame):
        if frame["op"] == "hello":
            return [hello_ok(frame)]
        if frame["op"] == "subscribe":
            # A duplicate (e2 twice) and an event replayed from before afterSeq are dropped.
            return [{"requestId": frame["requestId"], "ok": True, "result": {"seq": 1, "gap": False}},
                    event(1), event(2), event(2), event(3, "turn.completed")]
        if frame["op"] == "injectContext":
            assert frame["sessionId"] == "s1" and frame["generation"] == 0
            return [{"requestId": frame["requestId"], "ok": True, "result": {"accepted": True}}]
        return [{"requestId": frame["requestId"], "ok": False, "error": {"code": "unsupported", "message": "no"}}]

    server = await serve(path, script)
    async with await BindingClient.connect(path) as b:
        await b.hello("relay")
        assert "injectContext.nextAction" in b.capabilities
        await b.subscribe(after_seq=1)
        assert (await b.inject_context("relay.inbox", "1 unread", "nextAction")) == {"accepted": True}
        with pytest.raises(BridgeError) as err:
            await b.whoami()
        assert err.value.code == "unsupported" and not err.value.retryable
        await asyncio.sleep(0.05)
        assert [b.next_event_nowait()["id"] for _ in range(2)] == ["e2", "e3"]
        assert b.next_event_nowait() is None
    server.close()


async def test_a_hole_in_seq_raises_gap(tmp_path):
    path = str(tmp_path / "s1.sock")
    server = await serve(path, lambda f: [hello_ok(f)] if f["op"] == "hello" else [
        {"requestId": f["requestId"], "ok": True, "result": {"seq": 4, "gap": False}}, event(5), event(7)])
    async with await BindingClient.connect(path) as b:
        await b.hello("relay")
        await b.subscribe(after_seq=4)
        events = b.events()
        assert (await anext(events))["seq"] == 5
        with pytest.raises(GapDetected) as gap:
            await anext(events)
        assert (gap.value.expected, gap.value.got) == (6, 7)
    server.close()


def recovery_script(snapshot_seq):
    """Events 3 and 4 are lost, 5 and 6 arrive. A second subscription replays what follows the snapshot."""
    def script(f):
        def reply(result):
            return {"requestId": f["requestId"], "ok": True, "result": result}
        if f["op"] == "hello":
            return [hello_ok(f)]
        if f["op"] == "snapshot":
            return [reply({"seq": snapshot_seq, "turn": "idle"})]
        if f["args"]["afterSeq"] == 1:
            return [reply({"seq": 6, "gap": False}), event(2), event(5), event(6)]
        return [reply({"seq": 6, "gap": False}), *(event(s) for s in range(snapshot_seq + 1, 9))]
    return script


@pytest.mark.parametrize("snapshot_seq,after", [(6, [7, 8]), (5, [6, 7, 8])])
async def test_the_snapshot_after_a_gap_replaces_the_events_it_covers(tmp_path, snapshot_seq, after):
    path = str(tmp_path / "s1.sock")
    server = await serve(path, recovery_script(snapshot_seq))
    async with await BindingClient.connect(path) as b:
        await b.hello("relay")
        await b.subscribe(after_seq=1)
        events = b.events()
        assert (await anext(events))["seq"] == 2
        with pytest.raises(GapDetected):
            await anext(events)
        await b.subscribe(after_seq=(await b.snapshot())["seq"])
        async with asyncio.timeout(5):
            events = b.events()
            assert [(await anext(events))["seq"] for _ in after] == after  # and no second gap
        assert b.next_event_nowait() is None and b.last_seq == 8
    server.close()


async def test_a_snapshot_for_another_reason_drops_no_events_and_hides_no_gap(tmp_path):
    path = str(tmp_path / "s1.sock")
    server = await serve(path, recovery_script(6))
    async with await BindingClient.connect(path) as b:
        await b.hello("relay")
        await b.subscribe(after_seq=1)
        await b.snapshot()
        assert b.next_event_nowait()["seq"] == 2
        with pytest.raises(GapDetected):
            b.next_event_nowait()
        assert [b.next_event_nowait()["seq"] for _ in range(2)] == [5, 6]
    server.close()


async def test_a_websocket_message_may_carry_several_frames():
    from websockets.asyncio.server import serve as ws_serve

    async def handle(ws):
        async for msg in ws:
            f = json.loads(msg)
            if f["op"] == "hello":
                await ws.send(json.dumps(hello_ok(f)))
            else:
                frames = [{"requestId": f["requestId"], "ok": True, "result": {"seq": 0, "gap": False}}, event(1), event(2)]
                await ws.send("\n\n".join(json.dumps(x) for x in frames) + "\n")
                await ws.send((json.dumps(event(3)) + "\n").encode())
                await ws.close()

    async with ws_serve(handle, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        async with await BindingClient.connect(f"ws://127.0.0.1:{port}/") as b:
            await b.hello("relay")
            await b.subscribe(after_seq=0)
            async with asyncio.timeout(5):
                assert [e["seq"] async for e in b.events()] == [1, 2, 3]


async def test_pending_requests_fail_when_the_connection_closes(tmp_path):
    path = str(tmp_path / "s1.sock")
    server = await serve(path, lambda f: [hello_ok(f)] if f["op"] == "hello" else [])
    b = await BindingClient.connect(path)
    await b.hello("relay")
    pending = asyncio.ensure_future(b.snapshot())
    await asyncio.sleep(0.05)
    await b.close()
    with pytest.raises(ConnectionClosed):
        await asyncio.wait_for(pending, 2)
    server.close()


async def test_request_before_hello_is_refused(tmp_path):
    path = str(tmp_path / "s1.sock")
    server = await serve(path, lambda f: [])
    async with await BindingClient.connect(path) as b:
        with pytest.raises(BridgeError) as err:
            await b.snapshot()
        assert err.value.code == "invalid_input"
    server.close()


def test_registry_lists_only_live_bindings(tmp_path):
    live = {"session": {"id": "a", "generation": 0}, "adapterId": "claude-code", "socket": "/x/a.sock",
            "harnessPid": os.getpid(), "bindingPid": os.getpid(), "started": "2026-12-23T20:00:00Z", "launchedBy": "self"}
    dead = {**live, "session": {"id": "b", "generation": 0}, "bindingPid": 2 ** 22 + 12345}
    (tmp_path / "a.json").write_text(json.dumps(live))
    (tmp_path / "b.json").write_text(json.dumps(dead))
    (tmp_path / "junk.json").write_text("{not json")
    assert [r["session"]["id"] for r in list_bindings(tmp_path)] == ["a"]
