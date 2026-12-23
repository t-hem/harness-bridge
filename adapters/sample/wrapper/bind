#!/usr/bin/env node
// Hosts the session binding and runs the harness as its child, passing the terminal through.
// Usage: bind --socket PATH --session ID --generation N [--cwd DIR] -- HARNESS [ARGS...]
import { spawn } from "node:child_process";
import readline from "node:readline";
import { BindingRuntime } from "harness-bridge/binding";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const own = argv.slice(0, sep);
const [harness, ...harnessArgs] = argv.slice(sep + 1);
const opt = (name) => { const i = own.indexOf(name); return i >= 0 ? own[i + 1] : undefined; };
const session = { id: opt("--session"), generation: Number(opt("--generation")) };
const socketPath = opt("--socket");
const manifest = { id: "sample", revision: 1 };
const capabilities = ["launch", "resume", "observe", "attention", "deliver"];

const env = { ...process.env, HARNESS_BRIDGE_SOCKET: socketPath, HARNESS_BRIDGE_SESSION: session.id };
const child = spawn(harness, [...harnessArgs, "--events-fd", "3", "--input-fd", "4"], { stdio: ["inherit", "inherit", "inherit", "pipe", "pipe"], env });
const input = child.stdio[4];

const runtime = new BindingRuntime({
  adapterId: manifest.id, adapterRevision: manifest.revision, capabilities, harnessPid: child.pid, session, socketPath,
  cwd: opt("--cwd") ?? process.cwd(),
  driver: {
    async dispatch(d) {
      input.write(JSON.stringify({ text: d.content, id: d.deliveryId }) + "\n");
      return "dispatched";
    },
  },
});
await runtime.start();

readline.createInterface({ input: child.stdio[3] }).on("line", (line) => {
  let e;
  try { e = JSON.parse(line); } catch { return; }
  switch (e.type) {
    case "ready": runtime.setReady(true); runtime.setIdle(); break;
    case "conversation": runtime.setConversation(e.id, e.reason); break;
    case "turn_start":
      runtime.turnStarted(e.origin, e.id);
      if (e.origin === "delivery" && e.id) runtime.acknowledge(e.id);
      break;
    case "turn_end": runtime.turnCompleted(); break;
    case "turn_failed": runtime.turnFailed({ code: "adapter_error", message: e.message, retryable: true }); break;
    case "ask": runtime.attentionRequested(e.key, e.kind); break;
    case "answered": runtime.attentionResolved(e.key); break;
  }
});

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => child.kill(sig));
child.on("exit", async (code, signal) => {
  await runtime.end(signal ? "signal" : "exit", code, signal);
  process.exit(code ?? 1);
});
