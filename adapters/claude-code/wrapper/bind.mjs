#!/usr/bin/env node
// Hosts the session binding for one Claude Code process.
//
// Launcher mode (from prepareLaunch): runs claude as this process's child, which owns the
// terminal directly.
//   bind --socket PATH --session ID --generation N --cwd DIR --state-dir DIR [--capabilities a,b] -- claude [ARGS...]
// Sidecar mode (started by the plugin's hook for a claude nobody launched through the Bridge):
// a detached, self-hosted binding that watches an existing claude process.
//   bind --sidecar --harness-pid PID --cwd DIR
//
// Hooks and the receive_message MCP server reach this process over a private hook socket.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { BindingRuntime, alive } from "harness-bridge/binding";
import { ClaudeSession, PLUGIN_TOOL } from "../lib/session.mjs";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const own = sep >= 0 ? argv.slice(0, sep) : argv;
const opt = (name) => { const i = own.indexOf(name); return i >= 0 ? own[i + 1] : undefined; };
const sidecar = own.includes("--sidecar");
const cwd = opt("--cwd") ?? process.cwd();

let hookServer;
let claude = null;
let runtime;
let child = null;
let harnessPid;

if (sidecar) {
  harnessPid = Number(opt("--harness-pid"));
  if (!alive(harnessPid)) process.exit(0);
} else {
  const [harness, ...harnessArgs] = argv.slice(sep + 1);
  const session = { id: opt("--session"), generation: Number(opt("--generation")) };
  const socketPath = opt("--socket");
  const hookSocket = path.join(opt("--state-dir"), "hooks.sock");
  await listenHooks(hookSocket);
  const env = { ...process.env, HB_CLAUDE_HOOK_SOCKET: hookSocket, HARNESS_BRIDGE_SOCKET: socketPath, HARNESS_BRIDGE_SESSION: session.id };
  child = spawn(harness, harnessArgs, { stdio: "inherit", env });
  harnessPid = child.pid;
  runtime = new BindingRuntime({
    adapterId: "claude-code", adapterRevision: 1, capabilities: (opt("--capabilities") ?? "launch,observe,attention,deliver,observeInput,injectContext,injectContext.nextAction").split(","),
    harnessPid, session, socketPath, cwd, profile: process.env.CLAUDE_CONFIG_DIR ?? null,
    driver: { dispatch: (d) => claude.dispatch(d), observeInput: (data) => claude.observeInput(data) },
  });
  claude = new ClaudeSession(runtime);
  await runtime.start();
  // Ctrl-C and window changes reach Claude Code directly through the terminal.
  process.on("SIGINT", () => {});
  for (const sig of ["SIGTERM", "SIGHUP"]) process.on(sig, () => child.kill(sig));
  child.on("exit", async (code, signal) => {
    await shutdown(signal ? "signal" : "exit", code, signal, hookSocket);
    process.exit(code ?? 1);
  });
}

if (sidecar) {
  runtime = new BindingRuntime({
    adapterId: "claude-code", adapterRevision: 1, capabilities: ["observe", "attention", "deliver", "injectContext", "injectContext.nextAction"],
    harnessPid, cwd, profile: process.env.CLAUDE_CONFIG_DIR ?? null,
    driver: { dispatch: (d) => claude.dispatch(d) },
  });
  claude = new ClaudeSession(runtime, PLUGIN_TOOL);
  const hookSocket = runtime.socketPath.replace(/\.sock$/, ".hooks.sock");
  await listenHooks(hookSocket);
  await runtime.start();
  for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(sig, async () => { await shutdown("unknown", null, null, hookSocket); process.exit(0); });
  // Not our child: notice its exit by polling.
  const timer = setInterval(async () => {
    if (alive(harnessPid)) return;
    clearInterval(timer);
    await shutdown("unknown", null, null, hookSocket);
    process.exit(0);
  }, 2000);
}

function listenHooks(file) {
  hookServer = net.createServer((sock) => {
    let buf = "";
    let replied = false;
    const reply = (r) => { if (!replied && !sock.destroyed) { replied = true; sock.end(JSON.stringify(r) + "\n"); } };
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    sock.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0 || replied) return;
      let req;
      try { req = JSON.parse(buf.slice(0, nl)); } catch { return reply({ exit: 0 }); }
      if (!claude) return reply({ exit: 0 });
      if (req.kind === "listen") claude.listen(reply, (fn) => sock.on("close", fn));
      else if (req.kind === "content") reply({ content: claude.content(req.id) });
      else if (req.kind === "event") { try { Promise.resolve(claude.event(req.event ?? {})).then(reply, () => reply({ exit: 0 })); } catch { reply({ exit: 0 }); } }
      else reply({ exit: 0 });
    });
  });
  rmSync(file, { force: true });
  return new Promise((r) => hookServer.listen(file, r));
}

async function shutdown(reason, code, signal, hookSocket) {
  hookServer?.close();
  rmSync(hookSocket, { force: true });
  await runtime.end(reason, code ?? null, signal ?? null);
}
