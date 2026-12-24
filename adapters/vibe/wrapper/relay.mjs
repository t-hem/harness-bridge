// The app-server command Vibe's TUI runs (see launch.py). Starts the real vibe-app-server, relays
// JSON lines between it and the TUI on stdio, and hosts the session binding for that TUI.
//   node relay.mjs RELAY_JSON -- vibe-app-server [ARGS...]
// RELAY_JSON: {socket, session: {id, generation}, cwd, capabilities}. The TUI is this process's parent.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { BindingRuntime } from "harness-bridge/binding";
import { VibeSession } from "../lib/session.mjs";

const opts = JSON.parse(process.argv[2]);
const sep = process.argv.indexOf("--");
const [serverBin, ...serverArgs] = process.argv.slice(sep + 1);
const trace = process.env.HB_VIBE_TRACE;
const log = (dir, line) => { if (trace) try { appendFileSync(trace, dir + " " + line + "\n"); } catch { /* tracing is best effort */ } };

const server = spawn(serverBin, serverArgs, { stdio: ["pipe", "pipe", "inherit"] });
const toServer = (frame) => { const line = JSON.stringify(frame); log("HB>", line); if (server.stdin.writable) server.stdin.write(line + "\n"); };
const runtime = new BindingRuntime({
  adapterId: "vibe", adapterRevision: 1, capabilities: opts.capabilities,
  harnessPid: process.ppid, session: opts.session, socketPath: opts.socket, cwd: opts.cwd,
  profile: process.env.VIBE_HOME ?? null,
  driver: { dispatch: (d) => vibe.dispatch(d) },
});
const vibe = new VibeSession(runtime, toServer);
await runtime.start();

createInterface({ input: process.stdin }).on("line", (line) => {
  log("TUI>", line);
  let frame;
  try { frame = JSON.parse(line); } catch { frame = null; }
  if (frame) vibe.fromClient(frame);
  if (server.stdin.writable) server.stdin.write(line + "\n");
}).on("close", () => server.stdin.end());

createInterface({ input: server.stdout }).on("line", (line) => {
  log("SRV>", line.length > 4000 ? line.slice(0, 4000) + "…" : line);
  let frame;
  try { frame = JSON.parse(line); } catch { frame = null; }
  if (frame && !vibe.fromServer(frame)) return;
  process.stdout.write(line + "\n");
});

let ending = false;
async function finish(code) {
  if (ending) return;
  ending = true;
  await runtime.end("exit", null, null);
  process.exit(code);
}
server.on("exit", (code) => finish(code ?? 0));
for (const sig of ["SIGTERM", "SIGHUP"]) process.on(sig, () => { server.kill(sig); });
process.on("SIGINT", () => {});
