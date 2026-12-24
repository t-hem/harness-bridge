#!/usr/bin/env node
// A minimal stdio MCP server with one tool, receive_message. The wake message asks Claude to call
// it with a delivery ID; the content travels in the tool result, and the PostToolUse hook confirms
// the exact content reached the model.
import readline from "node:readline";
import { ask } from "../lib/hookproto.mjs";

const plugin = process.argv.includes("--plugin");
let socket = plugin ? null : process.env.HB_CLAUDE_HOOK_SOCKET;
async function hookSocket() {
  if (socket || !plugin) return socket;
  const { pluginHookSocket } = await import("../lib/locate.mjs");
  socket = await pluginHookSocket({ start: false });
  return socket;
}
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const tool = {
  name: "receive_message",
  description: "Read a message that is waiting for you in this terminal session. Call it when told a message is waiting, with the id you were given, and respond to the message it returns.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  annotations: { readOnlyHint: true },
};

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "harness-bridge", version: "1" } } });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: [tool] } });
  } else if (method === "tools/call" && params?.name === "receive_message") {
    let text;
    try {
      const r = await ask(await hookSocket(), { kind: "content", id: String(params.arguments?.id ?? "") });
      text = r.content ?? null;
    } catch { text = null; }
    if (text === null) send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "No message with that id is waiting." }] } });
    else send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
  } else if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
});
