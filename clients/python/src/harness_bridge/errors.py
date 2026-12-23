"""Errors a binding returns, as exceptions. Codes and retry rules: contracts/README.md."""

from __future__ import annotations

from typing import Any

# Codes after which the same request may be sent again.
RETRYABLE = frozenset({"busy", "timeout"})


class BridgeError(Exception):
    """A binding refused or failed a request (`ok: false`)."""

    def __init__(self, code: str, message: str = "", retryable: bool | None = None, diagnostic_ref: str | None = None):
        super().__init__(f"{code}: {message}" if message else code)
        self.code = code
        self.message = message
        self.retryable = code in RETRYABLE if retryable is None else retryable
        self.diagnostic_ref = diagnostic_ref

    @classmethod
    def from_frame(cls, error: dict[str, Any]) -> BridgeError:
        return cls(
            str(error.get("code", "adapter_error")),
            str(error.get("message", "")),
            error.get("retryable"),
            error.get("diagnosticRef"),
        )


class ConnectionClosed(BridgeError):
    """The binding closed the connection, for example because the session ended."""

    def __init__(self, message: str = "the binding closed the connection"):
        super().__init__("not_found", message, retryable=False)


class GapDetected(Exception):
    """Events were missed: a subscribe answered gap, or seq skipped a number. Take a snapshot."""

    def __init__(self, expected: int, got: int):
        super().__init__(f"expected event seq {expected}, got {got}: take a snapshot")
        self.expected = expected
        self.got = got
