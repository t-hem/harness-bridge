#!/usr/bin/env node
// Every Claude Code hook event goes to the wrapper, which answers with this process's exit code
// and output. `--listen` is the asyncRewake listener: it waits until the wrapper has a delivery,
// then exits 2 so Claude Code wakes the conversation with the message on stderr.
// Prints nothing unless the wrapper says so: SessionStart stdout would enter the model's context.
// `--plugin` is the form installed as a Claude Code plugin: it serves claude processes nobody
// launched through the Bridge, starting a self-hosted binding for its claude when needed, and
// stays silent where a launcher's wrapper already serves the session.
import { ask, readStdin } from "../lib/hookproto.mjs";

const listen = process.argv.includes("--listen");
const plugin = process.argv.includes("--plugin");
let event;
try { event = JSON.parse(await readStdin()); } catch { process.exit(0); }
let socket;
if (plugin) {
  const { pluginHookSocket } = await import("../lib/locate.mjs");
  try { socket = await pluginHookSocket(); } catch { socket = null; }
} else socket = process.env.HB_CLAUDE_HOOK_SOCKET;
if (!socket) process.exit(0);
try {
  const reply = await ask(socket, { kind: listen ? "listen" : "event", event }, listen ? 0 : 8000);
  if (reply.stdout) process.stdout.write(reply.stdout);
  if (reply.stderr) process.stderr.write(reply.stderr);
  process.exit(reply.exit ?? 0);
} catch {
  process.exit(0);
}
