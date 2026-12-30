"""Two transports for one protocol: a binding's Unix socket, or a host service's WebSocket proxy.

Frames are JSON objects, one per line. A WebSocket message carries one or more complete frames.
"""

from __future__ import annotations

import asyncio
import json
from collections import deque
from typing import Any, Protocol

MAX_FRAME = 4 * 1024 * 1024


class Transport(Protocol):
    async def send(self, frame: dict[str, Any]) -> None: ...
    async def recv(self) -> dict[str, Any] | None:
        """The next frame, or None once the other side has closed."""
        ...
    async def close(self) -> None: ...


class UnixTransport:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self._reader, self._writer = reader, writer

    @classmethod
    async def connect(cls, path: str) -> UnixTransport:
        reader, writer = await asyncio.open_unix_connection(path, limit=MAX_FRAME + 1)
        return cls(reader, writer)

    async def send(self, frame: dict[str, Any]) -> None:
        self._writer.write(json.dumps(frame, separators=(",", ":")).encode() + b"\n")
        await self._writer.drain()

    async def recv(self) -> dict[str, Any] | None:
        while True:
            try:
                line = await self._reader.readline()
            except (asyncio.LimitOverrunError, ValueError) as e:
                raise ValueError(f"frame over {MAX_FRAME} bytes") from e
            if not line:
                return None
            if line.strip():
                return json.loads(line)

    async def close(self) -> None:
        self._writer.close()
        try:
            await self._writer.wait_closed()
        except (ConnectionError, OSError):
            pass


class WebSocketTransport:
    def __init__(self, ws: Any):
        self._ws = ws
        self._lines: deque[str] = deque()  # the rest of the last message

    @classmethod
    async def connect(cls, url: str, headers: dict[str, str] | None = None) -> WebSocketTransport:
        try:
            import websockets
        except ImportError as e:  # pragma: no cover
            raise RuntimeError("install harness-bridge[ws] for ws:// and wss:// bindings") from e
        ws = await websockets.connect(url, additional_headers=headers or {}, max_size=MAX_FRAME)
        return cls(ws)

    async def send(self, frame: dict[str, Any]) -> None:
        await self._ws.send(json.dumps(frame, separators=(",", ":")))

    async def recv(self) -> dict[str, Any] | None:
        import websockets

        while not self._lines:
            try:
                msg = await self._ws.recv()
            except websockets.ConnectionClosed:
                return None
            text = msg if isinstance(msg, str) else msg.decode()
            self._lines.extend(line for line in text.split("\n") if line.strip())
        return json.loads(self._lines.popleft())

    async def close(self) -> None:
        await self._ws.close()


async def connect(target: str, headers: dict[str, str] | None = None) -> Transport:
    """A Unix socket path, or a ws:// or wss:// URL."""
    if target.startswith(("ws://", "wss://")):
        return await WebSocketTransport.connect(target, headers)
    return await UnixTransport.connect(target)
