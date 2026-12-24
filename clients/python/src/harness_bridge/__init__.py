"""Python client for Harness Bridge session bindings. See contracts/README.md for the protocol."""

from .client import BRIDGE_MAJOR, BindingClient
from .errors import BridgeError, ConnectionClosed, GapDetected
from .registry import binding_for_harness, list_bindings, registry_dir
from .transport import UnixTransport, WebSocketTransport, connect

__version__ = "1.0.0rc2"
__all__ = [
    "BRIDGE_MAJOR", "BindingClient", "BridgeError", "ConnectionClosed", "GapDetected",
    "UnixTransport", "WebSocketTransport", "binding_for_harness", "connect", "list_bindings", "registry_dir",
]
