"""Finding live bindings on this host through their registry records.

Every binding writes `<registryDir>/<sessionId>.json` (a BindingRecord) and removes it when the
session ends. A record whose binding process is gone is stale and is skipped.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any


def registry_dir() -> Path:
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    return Path(runtime) / "harness-bridge" if runtime else Path(f"/tmp/harness-bridge-{os.getuid()}")


def _alive(pid: Any) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def list_bindings(directory: Path | None = None) -> list[dict[str, Any]]:
    """Live BindingRecords, oldest first. Unreadable or stale records are skipped."""
    d = directory or registry_dir()
    out = []
    try:
        files = sorted(d.glob("*.json"))
    except OSError:
        return []
    for f in files:
        try:
            record = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        if not isinstance(record, dict) or "socket" not in record:
            continue
        if not _alive(record.get("bindingPid", record.get("harnessPid"))):
            continue
        out.append(record)
    return sorted(out, key=lambda r: str(r.get("started", "")))


def binding_for_harness(harness_pid: int, directory: Path | None = None) -> dict[str, Any] | None:
    """The live binding serving one harness process, if there is one (at most one per process)."""
    return next((r for r in list_bindings(directory) if r.get("harnessPid") == harness_pid), None)
