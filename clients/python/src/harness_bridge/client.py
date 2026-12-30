"""A connection to one session binding: requests, responses and the event stream.

    async with await BindingClient.connect("/run/user/1000/harness-bridge/s4.sock") as b:
        hello = await b.hello("relay", role="subscriber")
        snap = await b.snapshot()
        await b.subscribe(after_seq=snap["seq"])
        async for event in b.events():
            ...

Rules from contracts/README.md the client enforces or exposes:
- every request after hello carries the session ID and generation hello returned;
- responses are matched by requestId, in any order;
- events are numbered without holes: a hole, or a subscribe answered `gap: true`, raises
  GapDetected from events(), after which the caller takes a snapshot and resubscribes;
- that snapshot supersedes the queued events it covers: events() no longer gives them;
- events are deduplicated on their id.
"""

from __future__ import annotations

import asyncio
import itertools
from collections import OrderedDict
from collections.abc import AsyncIterator
from typing import Any

from .errors import BridgeError, ConnectionClosed, GapDetected
from .transport import Transport, connect

BRIDGE_MAJOR = 1
SEEN_EVENTS = 4096  # event ids remembered for deduplication


class BindingClient:
    def __init__(self, transport: Transport):
        self._transport = transport
        self._ids = itertools.count(1)
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._events: asyncio.Queue[dict[str, Any] | Exception | None] = asyncio.Queue()
        self._seen: OrderedDict[str, None] = OrderedDict()
        # Subscribe requests in flight, by requestId: their afterSeq. Their results are applied by
        # the reader, in stream order, so events that follow a result are judged against it.
        self._subscribing: dict[str, int | None] = {}
        self._gap_raised = False  # the caller was told of a gap and has no snapshot since
        self._recovering: set[str] = set()  # requestIds of the snapshots taken because of a gap
        self._reader = asyncio.ensure_future(self._read())
        self.session: dict[str, Any] | None = None  # {"id", "generation"} from hello
        self.capabilities: frozenset[str] = frozenset()
        self.last_seq: int | None = None  # the last event seq seen, or a snapshot's seq

    @classmethod
    async def connect(cls, target: str, headers: dict[str, str] | None = None) -> BindingClient:
        """A binding's Unix socket path, or a host service's ws:// or wss:// proxy URL."""
        return cls(await connect(target, headers))

    async def __aenter__(self) -> BindingClient:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.close()

    async def close(self) -> None:
        self._reader.cancel()
        await self._transport.close()
        self._fail_pending(ConnectionClosed())

    # -- frames ---------------------------------------------------------------------------------

    async def _read(self) -> None:
        try:
            while True:
                frame = await self._transport.recv()
                if frame is None:
                    break
                if "event" in frame:
                    self._on_event(frame["event"])
                elif "requestId" in frame and ("ok" in frame):
                    rid = str(frame["requestId"])
                    if rid in self._subscribing:
                        self._on_subscribed(self._subscribing.pop(rid), frame)
                    if rid in self._recovering:
                        self._recovering.discard(rid)
                        self._on_recovered(frame)
                    fut = self._pending.pop(rid, None)
                    if fut is not None and not fut.done():
                        fut.set_result(frame)
                # Anything else is a frame this release doesn't know: ignored, as the contract says.
        except asyncio.CancelledError:
            raise
        except Exception as e:  # a broken frame or transport
            self._fail_pending(ConnectionClosed(f"connection failed: {e}"))
            self._events.put_nowait(ConnectionClosed(f"connection failed: {e}"))
            return
        self._fail_pending(ConnectionClosed())
        self._events.put_nowait(None)

    def _fail_pending(self, error: Exception) -> None:
        for fut in self._pending.values():
            if not fut.done():
                fut.set_exception(error)
        self._pending.clear()

    def _on_subscribed(self, after_seq: int | None, frame: dict[str, Any]) -> None:
        if not frame.get("ok"):
            return
        result = frame.get("result") or {}
        if result.get("gap"):
            self._events.put_nowait(GapDetected((after_seq or 0) + 1, result.get("seq", 0)))
            self.last_seq = result.get("seq")
        elif after_seq is not None:
            self.last_seq = after_seq
        elif self.last_seq is None:
            self.last_seq = result.get("seq")

    def _on_recovered(self, frame: dict[str, Any]) -> None:
        """Drops what the snapshot after a gap covers from the queue. Other snapshots drop nothing:
        their caller wasn't told of a gap and still expects every event."""
        covered = (frame.get("result") or {}).get("seq")
        if not frame.get("ok") or not isinstance(covered, int):
            return
        self._gap_raised = False
        queued = [self._events.get_nowait() for _ in range(self._events.qsize())]
        for item in queued:
            if isinstance(item, GapDetected):
                keep = item.got > covered + 1
            else:
                seq = item.get("seq") if isinstance(item, dict) else None
                keep = not isinstance(seq, int) or seq > covered
            if keep:
                self._events.put_nowait(item)

    def _on_event(self, event: dict[str, Any]) -> None:
        eid = str(event.get("id"))
        if eid in self._seen:
            # Replayed by a new subscription: nothing new, but the stream has come this far.
            if self.last_seq is not None and event.get("seq") == self.last_seq + 1:
                self.last_seq += 1
            return
        self._seen[eid] = None
        if len(self._seen) > SEEN_EVENTS:
            self._seen.popitem(last=False)
        seq = event.get("seq")
        if isinstance(seq, int):
            if self.last_seq is not None and seq <= self.last_seq:
                return  # replayed before what we already have
            if self.last_seq is not None and seq != self.last_seq + 1:
                self._events.put_nowait(GapDetected(self.last_seq + 1, seq))
            self.last_seq = seq
        self._events.put_nowait(event)

    async def request(
        self,
        op: str,
        args: dict[str, Any] | None = None,
        *,
        conversation_id: str | None = None,
        generation: int | None = None,
        timeout: float | None = 30.0,
    ) -> dict[str, Any]:
        """Send one request and return its result, or raise BridgeError."""
        rid = str(next(self._ids))
        frame: dict[str, Any] = {"requestId": rid, "op": op}
        if op != "hello":
            if self.session is None:
                raise BridgeError("invalid_input", "send hello first")
            frame["sessionId"] = self.session["id"]
            frame["generation"] = self.session["generation"] if generation is None else generation
        if conversation_id is not None:
            frame["conversationId"] = conversation_id
        frame["args"] = args or {}
        fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[rid] = fut
        if op == "subscribe":
            self._subscribing[rid] = (args or {}).get("afterSeq")
        if op == "snapshot" and self._gap_raised:
            self._recovering.add(rid)
        try:
            await self._transport.send(frame)
            reply = await asyncio.wait_for(fut, timeout)
        except TimeoutError:
            self._pending.pop(rid, None)
            raise BridgeError("timeout", f"no answer to {op} within {timeout}s", retryable=op != "deliver") from None
        if not reply.get("ok"):
            raise BridgeError.from_frame(reply.get("error") or {})
        return reply.get("result") or {}

    # -- operations -----------------------------------------------------------------------------

    async def hello(self, client: str, role: str = "subscriber", bridge_major: int = BRIDGE_MAJOR) -> dict[str, Any]:
        result = await self.request("hello", {"client": client, "role": role, "bridgeMajor": bridge_major})
        self.session = dict(result["session"])
        self.capabilities = frozenset(result.get("capabilities", []))
        return result

    async def snapshot(self) -> dict[str, Any]:
        result = await self.request("snapshot")
        # Events that came right behind the answer may be further along already.
        self.last_seq = max((s for s in (self.last_seq, result.get("seq")) if s is not None), default=None)
        return result

    async def subscribe(self, after_seq: int | None = None, types: list[str] | None = None) -> dict[str, Any]:
        """Start (or resume after `after_seq`) the event stream. A `gap` result means events were
        lost: events() raises GapDetected first, and the caller takes a snapshot."""
        args: dict[str, Any] = {}
        if after_seq is not None:
            args["afterSeq"] = after_seq
        if types is not None:
            args["types"] = types
        return await self.request("subscribe", args)

    async def unsubscribe(self) -> dict[str, Any]:
        return await self.request("unsubscribe")

    async def deliver(
        self,
        content: str,
        idempotency_key: str,
        *,
        mode: str | None = None,
        interrupt: bool | None = None,
        conversation_id: str | None = None,
        generation: int | None = None,
    ) -> dict[str, Any]:
        """Queue `content` as one user turn. Returns the receipt. Never retry an `uncertain`
        receipt or a timeout through another path: reconcile with delivery_status()."""
        args: dict[str, Any] = {}
        if mode is not None:
            args["mode"] = mode
        args["content"] = content
        args["idempotencyKey"] = idempotency_key
        if interrupt is not None:
            args["interrupt"] = interrupt
        return await self.request("deliver", args, conversation_id=conversation_id, generation=generation)

    async def delivery_status(self, delivery_id: str) -> dict[str, Any]:
        return await self.request("deliveryStatus", {"deliveryId": delivery_id})

    async def inject_context(self, key: str, content: str | None, scope: str = "everyTurn") -> dict[str, Any]:
        """Set (or clear, with None) one context slot: nextTurn, everyTurn or nextAction."""
        return await self.request("injectContext", {"key": key, "content": content, "scope": scope})

    async def whoami(self) -> dict[str, Any]:
        """Which session and conversation the calling process belongs to. Only answered to the
        harness process and its descendants."""
        return await self.request("whoami")

    async def events(self) -> AsyncIterator[dict[str, Any]]:
        """Events in order, deduplicated. Raises GapDetected when events were lost and
        ConnectionClosed if the connection fails; ends when the binding closes normally."""
        while True:
            item = await self._events.get()
            if item is None:
                return
            yield self._given(item)

    def next_event_nowait(self) -> dict[str, Any] | None:
        """The next queued event, if any (raises like events())."""
        try:
            item = self._events.get_nowait()
        except asyncio.QueueEmpty:
            return None
        return None if item is None else self._given(item)

    def _given(self, item: dict[str, Any] | Exception) -> dict[str, Any]:
        if isinstance(item, Exception):
            self._gap_raised = self._gap_raised or isinstance(item, GapDetected)
            raise item
        return item
