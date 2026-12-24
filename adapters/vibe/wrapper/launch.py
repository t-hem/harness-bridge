"""Start the installed Vibe TUI with its app-server behind this adapter's relay.

    python -I launch.py RELAY_JSON -- [VIBE ARGS...]

Run by the Python interpreter that runs the installed `vibe`, so the launcher is importable.
The TUI starts the app-server command it is given; that command is the relay
(wrapper/relay.mjs), which starts the real vibe-app-server and hosts the session binding.
"""
import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True
relay = json.loads(sys.argv[1])
args = sys.argv[3:] if sys.argv[2:3] == ["--"] else sys.argv[2:]
server = Path(sys.executable).with_name("vibe-app-server")
if not server.exists():
    sys.exit(f"harness-bridge: no vibe-app-server beside {sys.executable}")
from vibe.cli.launcher import exec_rust_cli  # noqa: E402

exec_rust_cli(args, app_server_cmd=[relay["node"], relay["script"], sys.argv[1], "--", str(server)])
