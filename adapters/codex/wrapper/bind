#!/usr/bin/env node
// Hosts the session binding for one Codex TUI.
//   bind --socket PATH --session ID --generation N --cwd DIR --state-dir DIR [--capabilities a,b] -- codex [ARGS...]
// The TUI connects with --remote to a WebSocket on a private Unix socket here; this process
// starts the app-server for that connection and relays frames both ways, which lets it observe the
// selected thread, turns and prompts, and start delivery turns on the same app-server.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { WebSocketServer } from "ws";
import { BindingRuntime } from "harness-bridge/binding";
import { CodexSession } from "../lib/session.mjs";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const own = argv.slice(0, sep);
const opt = (name) => { const i = own.indexOf(name); return i >= 0 ? own[i + 1] : undefined; };
const [codex, ...args] = argv.slice(sep + 1);
const cwd = opt("--cwd") ?? process.cwd();
const session = { id: opt("--session"), generation: Number(opt("--generation")) };
const socketPath = opt("--socket");
const rpc = path.join(opt("--state-dir"), "rpc.sock");

// Configuration the app-server needs as well as the TUI: overrides and the profile.
const serverFlags = [];
for (let i = 0; i < args.length; i++) {
  if ((args[i] === "-c" || args[i] === "--config") && args[i + 1] !== undefined) serverFlags.push("-c", args[++i]);
  else if ((args[i] === "-p" || args[i] === "--profile") && args[i + 1] !== undefined) serverFlags.push("-c", "profile=" + JSON.stringify(args[++i]));
}

let server = null;
let tui = null;
let codexSession = null;
const send = (frame) => server?.stdin.writable && server.stdin.write(JSON.stringify(frame) + "\n");

const listener = http.createServer();
const wss = new WebSocketServer({ server: listener, path: "/rpc", maxPayload: 128 * 1024 * 1024 });
wss.on("connection", (client) => {
  if (server) return client.close();
  server = spawn(codex, ["app-server", "--stdio", ...serverFlags], { stdio: ["pipe", "pipe", "inherit"], cwd });
  codexSession.connected(true);
  client.on("message", (data) => {
    let frame;
    try { frame = JSON.parse(String(data)); } catch { return; }
    send(codexSession.fromClient(frame));
  });
  createInterface({ input: server.stdout }).on("line", (line) => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (codexSession.fromServer(frame) && client.readyState === 1) client.send(line);
  });
  server.on("exit", () => { codexSession.connected(false); client.close(); });
  server.stdin.on("error", () => client.close());
  client.on("close", () => { codexSession.connected(false); server?.kill("SIGTERM"); });
});

rmSync(rpc, { force: true });
await new Promise((r) => listener.listen(rpc, r));
const env = { ...process.env, HARNESS_BRIDGE_SOCKET: socketPath, HARNESS_BRIDGE_SESSION: session.id };
tui = spawn(codex, ["--remote", "unix://" + rpc, "--cd", cwd, ...args], { stdio: "inherit", env, cwd });
// Synchronous from the spawn: the TUI cannot connect before the session exists.
const runtime = new BindingRuntime({
  adapterId: "codex", adapterRevision: 1, capabilities: (opt("--capabilities") ?? "launch,observe,attention,deliver").split(","),
  harnessPid: tui.pid, session, socketPath, cwd, profile: process.env.CODEX_HOME ?? null,
  driver: { dispatch: (d) => codexSession.dispatch(d) },
});
codexSession = new CodexSession(runtime, send);
await runtime.start();

process.on("SIGINT", () => {});
for (const sig of ["SIGTERM", "SIGHUP"]) process.on(sig, () => tui.kill(sig));
tui.on("exit", async (code, signal) => {
  server?.kill("SIGTERM");
  listener.close();
  rmSync(rpc, { force: true });
  await runtime.end(signal ? "signal" : "exit", code ?? null, signal ?? null);
  process.exit(code ?? 1);
});
tui.on("error", async () => { await runtime.end("exit", 1, null); process.exit(1); });
